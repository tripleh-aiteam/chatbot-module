/**
 * Conversation data lifecycle: export, deletion, file clean-up, retention, restore. Every scenario runs against the
 * memory store and, when TEST_DATABASE_URL is set, against PostgreSQL in an ISOLATED database
 * (chatbot_lifecycle_test, dropped and re-created for this file). All data is fictional.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ConversationEvent, ConversationExport, QueueSnapshot } from "@triple-h/chatbot/protocol";
import { ChatClient } from "@triple-h/chatbot/client";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalDiskAttachmentStorage, type AttachmentStorage } from "../src/attachments/index.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrator.js";
import { CleanupWorker, resolveLifecycleOptions } from "../src/lifecycle/service.js";
import type { LedgerEntry } from "../src/lifecycle/types.js";
import { ProjectRegistry, type ProjectConfig } from "../src/projects.js";
import type { ChatProvider } from "../src/providers/index.js";
import { createMemoryStorage, type MemoryConversationStore } from "../src/storage/memory.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import type { Storage } from "../src/storage/types.js";
import { AUDIENCE, ISSUER, USERS, bearer, makeKey, signToken } from "./auth-helpers.js";
import { ORIGIN, project, seedShared, testApp } from "./helpers.js";

const BASE_URL = process.env.TEST_DATABASE_URL;
let pgUrl: string | undefined;
let pool: pg.Pool | undefined;

beforeAll(async () => {
  if (!BASE_URL) return;
  const name = "chatbot_lifecycle_test";
  const admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(BASE_URL);
  u.pathname = `/${name}`;
  pgUrl = u.toString();
  await migrate(pgUrl, () => {});
  pool = new pg.Pool({ connectionString: pgUrl, max: 3 });
}, 60_000);

afterAll(async () => {
  await pool?.end();
});

const STORES: [string, () => Storage][] = [["memory", () => createMemoryStorage()]];
if (BASE_URL) STORES.push(["postgres", () => createPostgresStorage(pgUrl!).storage]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | Promise<T>, what: string, ms = 8_000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A provider whose answers wait until released (or aborted), so tests decide when generation ends. */
function gated() {
  const calls: { query: string; release: () => void; aborted: () => boolean }[] = [];
  const provider: ChatProvider = {
    kind: "gated",
    async *stream(input, signal) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      calls.push({ query: input.query, release, aborted: () => signal.aborted });
      yield { type: "text", delta: `answer(${input.query}) part1 ` };
      await Promise.race([gate, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
      if (signal.aborted) return;
      yield { type: "text", delta: "part2" };
    },
  };
  return { provider, calls };
}

/** Counts file deletions (to prove each clean-up job deletes its file exactly once). */
class CountingStorage extends LocalDiskAttachmentStorage {
  deletes: string[] = [];
  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    await super.delete(key);
  }
}

function multipart(name: string, type: string, content: string) {
  const boundary = "----lifecycleboundary";
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n${content}\r\n--${boundary}--\r\n`;
  return { payload: body, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

type Res = { status: number; body: any; headers: Record<string, unknown>; text: string };
function api(app: FastifyInstance, pid: string, headers: Record<string, string>) {
  const j = async (method: string, p: string, payload?: object): Promise<Res> => {
    const r = await app.inject({ method: method as never, url: `/v1/projects/${pid}${p}`, payload, headers });
    let body: unknown;
    try {
      body = r.body ? r.json() : undefined;
    } catch {
      body = undefined;
    }
    return { status: r.statusCode, body, headers: r.headers, text: r.body };
  };
  const q = (cid: string) => `/conversations/${cid}/queue`;
  return {
    raw: j,
    newConversation: async (title = ""): Promise<string> => (await j("POST", "/conversations", { title })).body.id,
    submit: (cid: string, message: string, extra: object = {}) => j("POST", q(cid), { clientSubmissionId: randomUUID(), message, ...extra }),
    snapshot: async (cid: string): Promise<QueueSnapshot> => (await j("GET", q(cid))).body,
    messages: (cid: string) => j("GET", `/conversations/${cid}/messages`),
    list: async (): Promise<{ id: string; updatedAt: string }[]> => (await j("GET", "/conversations")).body.conversations,
    exportAs: (cid: string, format = "json") => j("GET", `/conversations/${cid}/export?format=${format}`),
    del: (cid: string) => j("DELETE", `/conversations/${cid}`),
    upload: async (name: string, content: string): Promise<string> => {
      const r = await app.inject({ method: "POST", url: `/v1/projects/${pid}/attachments`, ...multipart(name, "text/plain", content), headers: { ...multipart(name, "text/plain", content).headers, ...headers } });
      if (r.statusCode !== 201) throw new Error(`upload ${r.statusCode} ${r.body}`);
      return r.json().id;
    },
  };
}
const settled = (s: QueueSnapshot) => s.state === "idle" && !s.active && s.pending.length === 0;

describe.each(STORES)("conversation data lifecycle (%s store)", (kind, makeStorage) => {
  async function setup(o: { project?: Partial<ProjectConfig>; provider?: ChatProvider; storage?: Storage; lifecycle?: object; files?: (dir: string) => AttachmentStorage } = {}) {
    const pid = `lc-${randomUUID().slice(0, 8)}`;
    const p = project({ id: pid, devLifecycleControls: true, ...o.project });
    const storage = o.storage ?? makeStorage();
    const { app, dir } = await testApp({
      projects: [p],
      storage,
      providerFor: o.provider ? () => o.provider! : undefined,
      lifecycle: { cleanupBaseBackoffMs: 20, cleanupMaxBackoffMs: 50, ...o.lifecycle },
      attachments: o.files,
    });
    await app.ready();
    const alice = api(app, pid, { "x-chatbot-user": "alice" });
    const bob = api(app, pid, { "x-chatbot-user": "bob" });
    const file = (attId: string) => path.join(dir, pid, attId);
    const wait = (cid: string) => until(async () => settled(await alice.snapshot(cid)), "the queue to settle");
    const close = async () => {
      await app.close();
      if (kind === "postgres") await storage.conversations.close();
    };
    return { app, pid, p, storage, dir, alice, bob, file, wait, close };
  }

  // --- export ----------------------------------------------------------------------------------------------------------
  it("exports JSON and Markdown with metadata, statuses, attachment metadata, inert actions, and nothing secret", async () => {
    const s = await setup();
    const att = await s.alice.upload("notes.txt", "SECRET-FILE-CONTENT-4711 fictional");
    const doc = await seedShared(s.storage, s.p, { sourceId: "lumen", title: "Lumen kettle warranty", text: "The Lumen kettle warranty lasts three years. Fictional." });
    const cid = await s.alice.newConversation("Kettle <b>questions</b>");
    await s.alice.submit(cid, "How long is the Lumen kettle warranty?", { attachmentIds: [att] });
    await s.wait(cid);
    await s.alice.submit(cid, "run command refresh_dashboard");
    await s.wait(cid);
    // the source becomes inaccessible after it was cited
    await s.storage.knowledge.deleteDocument("demo", s.pid, doc.documentId);

    const r = await s.alice.exportAs(cid, "json");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^application\/json/);
    expect(r.headers["content-disposition"]).toMatch(new RegExp(`^attachment; filename="chatbot-conversation-\\d{4}-\\d{2}-\\d{2}-${cid.slice(0, 8)}\\.json"$`));
    expect(r.headers["cache-control"]).toBe("no-store");
    const x = r.body as ConversationExport;
    expect(x.format).toBe("triple-h-chatbot.conversation-export");
    expect(x.conversation).toMatchObject({ id: cid, projectId: s.pid, title: "Kettle <b>questions</b>" });
    expect(x.messages.map((m) => [m.role, m.status])).toEqual([
      ["user", "complete"],
      ["assistant", "complete"],
      ["user", "complete"],
      ["assistant", "complete"],
    ]);
    expect(x.messages[0].attachments).toEqual([{ id: att, name: "notes.txt", contentType: "text/plain", sizeBytes: expect.any(Number), contentIncluded: false }]);
    const cite = x.messages[1].citations![0];
    expect(cite).toMatchObject({ title: "Lumen kettle warranty", available: false });
    expect(cite.snippet).toBeUndefined();
    expect(x.messages[3].recordedActions).toEqual([{ inert: true, action: { type: "ui_command", command: "refresh_dashboard", label: "Run refresh_dashboard" } }]);
    expect(x.notices.attachments).toMatch(/not included/);
    expect(x.notices.modelInput).toMatch(/does not make this text available/);
    // nothing secret or internal
    for (const forbidden of ["SECRET-FILE-CONTENT", `${s.pid}/${att}`, s.dir, "storageKey", "extractedText", "provenance", "sourceRefs", "x-chatbot-user", "Bearer"]) {
      expect(r.text).not.toContain(forbidden);
    }

    const md = await s.alice.exportAs(cid, "markdown");
    expect(md.status).toBe(200);
    expect(md.headers["content-type"]).toMatch(/^text\/markdown/);
    expect(md.headers["content-disposition"]).toMatch(/\.md"$/);
    expect(md.text).toContain("# Kettle &lt;b&gt;questions&lt;/b&gt;"); // HTML is neutralized in the transcript
    expect(md.text).toContain("Lumen kettle warranty — no longer available to you (excerpt removed)");
    expect(md.text).toContain("Recorded actions (inert history; not run):");
    expect(md.text).toContain("notes.txt (text/plain");
    expect(md.text).not.toContain("SECRET-FILE-CONTENT");

    expect((await s.alice.exportAs(cid, "pdf")).status).toBe(400);
    await s.close();
  });

  it("exports unanswered submissions and cancelled/failed states; other users and unknown ids get 404; size is bounded", async () => {
    const g = gated();
    const s = await setup({ provider: g.provider, lifecycle: { exportMaxMessages: 3 } });
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => g.calls.length === 1, "A to start");
    const b = (await s.alice.submit(cid, "B waits")).body.item;
    await s.alice.raw("POST", `/conversations/${cid}/queue/stop`, {});
    await until(async () => (await s.alice.messages(cid)).body.messages.at(-1)?.status === "cancelled", "A to be cancelled");
    const x = (await s.alice.exportAs(cid)).body as ConversationExport;
    expect(x.messages.map((m) => m.status)).toEqual(["complete", "cancelled"]);
    expect(x.queue).toMatchObject({ state: "paused", pauseReason: "stopped" });
    expect(x.unansweredSubmissions).toEqual([expect.objectContaining({ position: b.position, state: "queued", content: "B waits" })]);

    expect((await s.bob.exportAs(cid)).status).toBe(404);
    expect((await s.alice.exportAs(randomUUID())).status).toBe(404);
    expect((await s.alice.exportAs("not-a-uuid")).status).toBe(404);

    await s.alice.raw("POST", `/conversations/${cid}/queue/resume`, {});
    await until(() => g.calls.length === 2, "B to start");
    g.calls[1].release();
    await s.wait(cid);
    const tooBig = await s.alice.exportAs(cid); // 4 messages > exportMaxMessages 3: refused, never cut
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error.code).toBe("export_too_large");
    await s.close();
  });

  // --- deletion ----------------------------------------------------------------------------------------------------------
  it("deletes messages, queue, runs and conversation-owned attachments; keeps shared attachments, unlinked uploads and knowledge", async () => {
    const s = await setup();
    const doc = await seedShared(s.storage, s.p, { sourceId: "kb", title: "Kept knowledge", text: "The Orion office opens at nine. Fictional." });
    const own = await s.alice.upload("own.txt", "only in A");
    const shared = await s.alice.upload("shared.txt", "used by A and B");
    const loose = await s.alice.upload("loose.txt", "never linked");
    const a = await s.alice.newConversation("A");
    const b = await s.alice.newConversation("B");
    await s.alice.submit(a, "When does the Orion office open?", { attachmentIds: [own, shared] });
    await s.alice.submit(b, "keep this", { attachmentIds: [shared] });
    await s.wait(a);
    await s.wait(b);
    expect((await s.bob.del(a)).status).toBe(404); // another user: same answer as "does not exist"

    const r = await s.alice.del(a);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ conversationId: a, deleted: true, alreadyDeleted: false, stoppedAnswers: 0, attachmentsDeleted: 1, attachmentsKept: 1 });
    // unavailable everywhere at once
    expect((await s.alice.messages(a)).status).toBe(404);
    expect((await s.alice.raw("GET", `/conversations/${a}/queue`)).status).toBe(404);
    expect((await s.alice.exportAs(a)).status).toBe(404);
    expect((await s.alice.submit(a, "late")).status).toBe(404);
    expect((await s.alice.list()).map((c) => c.id)).toEqual([b]);
    // repeated by the owner: success, nothing more; another user still learns nothing
    expect((await s.alice.del(a)).body).toMatchObject({ deleted: true, alreadyDeleted: true, attachmentsDeleted: 0 });
    expect((await s.bob.del(a)).status).toBe(404);

    // files: removed by the clean-up job, not by the request
    expect(existsSync(s.file(own))).toBe(true);
    expect(await s.app.lifecycle.cleanup.runOnce()).toEqual({ done: 1, failed: 0 });
    expect(existsSync(s.file(own))).toBe(false);
    expect(existsSync(s.file(shared))).toBe(true);
    expect(existsSync(s.file(loose))).toBe(true);
    expect((await s.storage.conversations.getAttachments({ tenantId: "demo", projectId: s.pid, subject: "demo:alice" }, [own, shared, loose])).map((x) => x.id).sort()).toEqual([shared, loose].sort());
    // the other conversation and the knowledge are untouched
    expect((await s.alice.messages(b)).body.messages).toHaveLength(2);
    expect((await s.alice.raw("GET", `/documents/${doc.documentId}`)).status).toBe(200);
    // the ledger holds ids only
    const ledger = await s.storage.lifecycle.ledger({ projectIds: [s.pid] });
    expect(ledger).toEqual([expect.objectContaining({ conversationId: a, reason: "user", attachmentIds: [own] })]);
    expect(JSON.stringify(ledger)).not.toMatch(/Orion|alice|own\.txt/);
    await s.close();
  });

  it("deleting a conversation with queued messages: the running answer is stopped, queued ones never run, nothing is written back", async () => {
    const g = gated();
    const s = await setup({ provider: g.provider });
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => g.calls.length === 1, "A to start");
    await s.alice.submit(cid, "B");
    await s.alice.submit(cid, "C");
    const r = await s.alice.del(cid);
    expect(r.body).toMatchObject({ deleted: true, stoppedAnswers: 1 });
    await until(() => g.calls[0].aborted(), "the running answer to be aborted");
    g.calls[0].release();
    await s.app.queue.worker.idle();
    await sleep(150); // several worker ticks
    expect(g.calls).toHaveLength(1); // B and C never started
    expect((await s.alice.messages(cid)).status).toBe(404);
    expect(await s.storage.conversations.listMessages(cid)).toEqual([]);
    await s.close();
  });

  it("a late worker cannot write after deletion (heartbeat, checkpoint, finish all fenced)", async () => {
    const storage = makeStorage();
    const pid = `lc-${randomUUID().slice(0, 8)}`;
    const owner = { tenantId: "acme", projectId: pid, subject: "alice" };
    const conv = await storage.conversations.createConversation(owner, "late worker");
    const auth = { snapshot: { subject: "alice", tenantId: "acme", projectId: pid, roles: [], groups: [], method: "jwt" as const, demo: false }, validUntil: new Date(Date.now() + 60_000) };
    await storage.queue.submit(owner, conv.id, { clientSubmissionId: "k1", fingerprint: "f", content: "hello", attachmentIds: [], options: {} }, auth, { maxPending: 10 });
    const { claim } = await storage.queue.claim("w1", 30_000, 3, [pid]);
    expect(claim).not.toBeNull();
    expect(await storage.queue.startRun(claim!.runId, "w1")).not.toBeNull();
    expect(await storage.queue.heartbeat(claim!.runId, "w1", 30_000, "partial")).toEqual({ owned: true, cancelRequested: false });

    const r = await storage.lifecycle.deleteConversation(owner, conv.id);
    expect(r).toMatchObject({ deleted: true, runIds: [claim!.runId] });

    expect(await storage.queue.heartbeat(claim!.runId, "w1", 30_000, "more text")).toEqual({ owned: false, cancelRequested: false });
    expect(await storage.queue.markProviderStarted(claim!.runId, "w1")).toBe(false);
    expect(await storage.queue.finish(claim!.runId, "w1", { state: "completed", text: "resurrected?", citations: [], provenance: "none", sourceRefs: [] })).toBe(false);
    expect(await storage.queue.recoverExpired([pid])).toEqual([]);
    expect(await storage.conversations.getConversation(owner, conv.id)).toBeNull();
    expect(await storage.conversations.listMessages(conv.id)).toEqual([]);
    expect((await storage.queue.claim("w2", 30_000, 3, [pid])).claim).toBeNull();
    await storage.conversations.close();
  });

  it("delete racing a queue claim: either the claim loses, or its run can never start or save", async () => {
    const storage = makeStorage();
    const pid = `lc-${randomUUID().slice(0, 8)}`;
    const owner = { tenantId: "acme", projectId: pid, subject: "alice" };
    const auth = { snapshot: { subject: "alice", tenantId: "acme", projectId: pid, roles: [], groups: [], method: "jwt" as const, demo: false }, validUntil: new Date(Date.now() + 60_000) };
    for (let i = 0; i < 15; i++) {
      const conv = await storage.conversations.createConversation(owner, `race ${i}`);
      await storage.queue.submit(owner, conv.id, { clientSubmissionId: `k${i}`, fingerprint: "f", content: "hi", attachmentIds: [], options: {} }, auth, { maxPending: 10 });
      const [c] = await Promise.all([storage.queue.claim(`w${i}`, 30_000, 3, [pid]), storage.lifecycle.deleteConversation(owner, conv.id)]);
      if (c.claim) {
        expect(await storage.queue.startRun(c.claim.runId, `w${i}`)).toBeNull();
        expect(await storage.queue.finish(c.claim.runId, `w${i}`, { state: "completed", text: "x", citations: [], provenance: "none", sourceRefs: [] })).toBe(false);
      }
      expect(await storage.conversations.getConversation(owner, conv.id)).toBeNull();
      expect(await storage.conversations.listMessages(conv.id)).toEqual([]);
    }
    await storage.conversations.close();
  });

  it("delete racing attachment linking: a shared attachment is kept exactly when another conversation links it", async () => {
    const s = await setup({ provider: gated().provider, project: { rateLimitPerMinute: 1000 } });
    const owner = { tenantId: "demo", projectId: s.pid, subject: "demo:alice" };
    let kept = 0;
    let refused = 0;
    for (let i = 0; i < 12; i++) {
      const att = await s.alice.upload(`r${i}.txt`, `race ${i}`);
      const a = await s.alice.newConversation();
      const b = await s.alice.newConversation();
      await s.alice.raw("POST", `/conversations/${a}/queue/stop`, {}); // A's item waits, linked to the attachment
      await s.alice.submit(a, "link", { attachmentIds: [att] });
      const [, sub] = await Promise.all([s.alice.del(a), s.alice.submit(b, "link too", { attachmentIds: [att] })]);
      const exists = (await s.storage.conversations.getAttachments(owner, [att])).length === 1;
      if (sub.status === 201) {
        expect(exists).toBe(true); // linked by B, so the deletion of A kept it
        kept++;
      } else {
        expect(sub.status).toBe(400);
        expect(sub.body.error.code).toBe("attachment_not_found");
        expect(exists).toBe(false);
        refused++;
      }
    }
    expect(kept + refused).toBe(12);
    await s.close();
  });

  it("concurrent repeated deletes: exactly one deletes; the rest report alreadyDeleted; one ledger entry, one clean-up job", async () => {
    const s = await setup();
    const att = await s.alice.upload("x.txt", "x");
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "hi", { attachmentIds: [att] });
    await s.wait(cid);
    const rs = await Promise.all(Array.from({ length: 6 }, () => s.alice.del(cid)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.alreadyDeleted === false)).toHaveLength(1);
    expect(await s.storage.lifecycle.ledger({ projectIds: [s.pid] })).toHaveLength(1);
    expect(await s.storage.lifecycle.cleanupStatus([s.pid])).toMatchObject({ pending: 1 });
    await s.close();
  });

  it("event streams end with conversation.deleted (no reconnect); an export racing the delete is complete or 404, never partial", async () => {
    const s = await setup();
    const base = await s.app.listen({ port: 0, host: "127.0.0.1" });
    const cid = await s.alice.newConversation();
    for (const m of ["one", "two", "three"]) {
      await s.alice.submit(cid, m);
      await s.wait(cid);
    }
    const client = new ChatClient({ baseUrl: base, projectId: s.pid, userId: "alice" });
    const events: ConversationEvent[] = [];
    const statuses: string[] = [];
    client.watch(cid, { onEvent: (e) => events.push(e), onStatus: (st) => statuses.push(st) });
    await until(() => events.some((e) => e.event === "snapshot"), "the first snapshot");
    const [exp] = await Promise.all([s.alice.exportAs(cid), s.alice.del(cid)]);
    if (exp.status === 200) expect((exp.body as ConversationExport).messages).toHaveLength(6);
    else expect(exp.status).toBe(404);
    await until(() => statuses.includes("closed"), "the stream to close");
    expect(events.at(-1)).toEqual({ event: "conversation.deleted", data: { conversationId: cid } });
    await sleep(700); // longer than the first reconnect delay
    expect(statuses.filter((x) => x === "connecting")).toHaveLength(1); // never reconnected
    // a reconnect attempt (another tab opening it later) gets 404
    expect((await s.alice.raw("GET", `/conversations/${cid}/events`)).status).toBe(404);
    await s.close();
  });

  // --- clean-up retry ------------------------------------------------------------------------------------------------
  it("file clean-up survives failures: retried with backoff, idempotent, records only an error code", async () => {
    const s = await setup({ lifecycle: { cleanupBaseBackoffMs: 1000, cleanupMaxBackoffMs: 2000 } });
    const att = await s.alice.upload("retry.txt", "RETRY-FILE-TEXT fictional");
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "MESSAGE-TEXT-THAT-MUST-NOT-LEAK", { attachmentIds: [att] });
    await s.wait(cid);
    s.app.lifecycle.faults!.failNextDeletes(2);
    await s.alice.del(cid);
    expect(await s.app.lifecycle.cleanup.runOnce()).toEqual({ done: 0, failed: 1 });
    expect(await s.storage.lifecycle.cleanupStatus([s.pid])).toEqual({ pending: 1, failing: 1, done: 0, lastErrorCode: "EBUSY" });
    expect(await s.app.lifecycle.cleanup.runOnce()).toEqual({ done: 0, failed: 0 }); // backoff: not due yet
    expect(existsSync(s.file(att))).toBe(true);
    await sleep(1200);
    expect(await s.app.lifecycle.cleanup.runOnce()).toEqual({ done: 0, failed: 1 });
    await sleep(2200);
    expect(await s.app.lifecycle.cleanup.runOnce()).toEqual({ done: 1, failed: 0 });
    expect(existsSync(s.file(att))).toBe(false);
    expect(await s.storage.lifecycle.cleanupStatus([s.pid])).toMatchObject({ pending: 0, done: 1 });
    if (kind === "postgres") {
      const rows = (await pool!.query("SELECT * FROM cleanup_jobs WHERE project_id = $1", [s.pid])).rows;
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toMatch(/MESSAGE-TEXT|RETRY-FILE-TEXT|retry\.txt|\\\\|[A-Z]:\//);
      expect(rows[0]).toMatchObject({ attempts: 3, last_error_code: "EBUSY", state: "done" });
    }
    await s.close();
  });

  // --- retention ------------------------------------------------------------------------------------------------------
  it("retention: dry run is exact at the boundary, reads do not extend it, nothing runs until activated with the shown count", async () => {
    const s = await setup({ project: { retention: { conversations: { enabled: true, maxAgeDays: 30 } } } });
    const owner = { tenantId: "demo", projectId: s.pid, subject: "demo:alice" };
    const day = 86_400_000;
    const make = async (ageMs: number) => {
      const cid = await s.alice.newConversation();
      await s.alice.submit(cid, "hello");
      await s.wait(cid);
      await s.storage.lifecycle.setActivity(owner, cid, new Date(Date.now() - ageMs));
      return cid;
    };
    const old1 = await make(31 * day);
    const old2 = await make(30 * day + 60_000); // just past the cutoff
    const young = await make(30 * day - 60_000); // just inside it
    const fresh = await make(0);
    const r = s.app.lifecycle.retention;

    // reads (poll, list, messages, export, event stream) are not activity
    for (const cid of [old1, old2]) {
      await s.alice.snapshot(cid);
      await s.alice.messages(cid);
      await s.alice.exportAs(cid);
    }
    await s.alice.list();
    let plan = await r.plan(s.p);
    expect(plan.status).toBe("not_activated");
    expect(plan.counts).toMatchObject({ conversations: 2, messages: 4, queueItems: 2, deferredActive: 0 });
    expect(plan.total).toBe(2);

    expect(await r.sweep(s.p)).toMatchObject({ status: "not_activated", conversationsDeleted: 0 });
    await expect(r.activate(s.p, 3, "test")).rejects.toMatchObject({ code: "count_mismatch" });
    expect((await r.plan(s.p)).status).toBe("not_activated");
    plan = await r.activate(s.p, 2, "test");
    expect(plan.status).toBe("active");

    // a write is meaningful activity: it restarts the clock
    await s.alice.submit(old2, "still here");
    await s.wait(old2);
    const res = await r.sweep(s.p);
    expect(res).toMatchObject({ status: "done", conversationsDeleted: 1 });
    expect((await s.alice.list()).map((c) => c.id).sort()).toEqual([old2, young, fresh].sort());
    expect((await s.storage.lifecycle.ledger({ projectIds: [s.pid] })).map((e) => [e.conversationId, e.reason])).toEqual([[old1, "retention"]]);
    expect((await r.plan(s.p)).lastRuns[0]).toMatchObject({ conversationsDeleted: 1, uploadsDeleted: 0 });
    await s.close();
  });

  it("retention: a changed policy stops until re-activated; sweeps are bounded batches", async () => {
    const storage = makeStorage();
    const s = await setup({ storage, project: { retention: { conversations: { enabled: true, maxAgeDays: 30 } } } });
    const owner = { tenantId: "demo", projectId: s.pid, subject: "demo:alice" };
    for (let i = 0; i < 5; i++) {
      const cid = await s.alice.newConversation();
      await s.storage.lifecycle.setActivity(owner, cid, new Date(Date.now() - 40 * 86_400_000));
    }
    const r = s.app.lifecycle.retention;
    await r.activate(s.p, 5, "test");
    // the operator edits projects.json (30 -> 10 days): the old activation does not cover it
    const changed = { ...s.p, retention: { conversations: { enabled: true, maxAgeDays: 10 } } };
    expect((await r.plan(changed)).status).toBe("policy_changed");
    expect(await r.sweep(changed)).toMatchObject({ status: "policy_changed", conversationsDeleted: 0 });
    expect(await r.sweep(s.p, { batch: 2, maxBatches: 2 })).toMatchObject({ status: "done", conversationsDeleted: 4, batches: 2 });
    expect(await r.sweep(s.p, { batch: 2, maxBatches: 2 })).toMatchObject({ conversationsDeleted: 1 });
    expect((await r.plan(s.p)).counts.conversations).toBe(0);
    // disabled explicitly: no automatic expiry at all
    expect((await r.plan({ ...s.p, retention: { conversations: { enabled: false } } })).status).toBe("disabled");
    await s.close();
  });

  it("retention: an answering conversation is deferred within the grace period, deleted after it (run cancelled)", async () => {
    const g = gated();
    const s = await setup({ provider: g.provider, project: { retention: { conversations: { enabled: true, maxAgeDays: 30 } } }, lifecycle: { activeGraceMs: 3_600_000 } });
    const owner = { tenantId: "demo", projectId: s.pid, subject: "demo:alice" };
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "long answer");
    await until(() => g.calls.length === 1, "the answer to start");
    await s.storage.lifecycle.setActivity(owner, cid, new Date(Date.now() - 30 * 86_400_000 - 60_000)); // expired, inside the grace
    const r = s.app.lifecycle.retention;
    let plan = await r.plan(s.p);
    expect(plan.counts).toMatchObject({ conversations: 0, deferredActive: 1 });
    await r.activate(s.p, 0, "test");
    expect(await r.sweep(s.p)).toMatchObject({ conversationsDeleted: 0, deferredActive: 1 });
    await s.storage.lifecycle.setActivity(owner, cid, new Date(Date.now() - 30 * 86_400_000 - 2 * 3_600_000)); // past the grace
    plan = await r.plan(s.p);
    expect(plan.counts).toMatchObject({ conversations: 1, deferredActive: 0 });
    expect(plan.status).toBe("active"); // same policy: no re-activation needed for new data
    expect(await r.sweep(s.p)).toMatchObject({ conversationsDeleted: 1 });
    await until(() => g.calls[0].aborted(), "the running answer to be aborted");
    expect((await s.alice.messages(cid)).status).toBe(404);
    await s.close();
  });

  it("retention: unlinked uploads expire separately; linked ones never", async () => {
    const s = await setup({ project: { retention: { unattachedUploads: { enabled: true, maxAgeHours: 24 } } } });
    const old = await s.alice.upload("old.txt", "old");
    const linked = await s.alice.upload("linked.txt", "linked");
    const recent = await s.alice.upload("recent.txt", "recent");
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "with file", { attachmentIds: [linked] });
    await s.wait(cid);
    const past = Date.now() - 48 * 3_600_000;
    for (const id of [old, linked]) {
      if (kind === "memory") (s.storage.conversations as MemoryConversationStore).setAttachmentCreatedSync(id, past);
      else await pool!.query("UPDATE attachments SET created_at = $2 WHERE id = $1", [id, new Date(past)]);
    }
    const r = s.app.lifecycle.retention;
    const plan = await r.plan(s.p);
    expect(plan.counts).toMatchObject({ conversations: 0, unattachedUploads: 1 });
    await r.activate(s.p, 1, "test");
    expect(await r.sweep(s.p)).toMatchObject({ uploadsDeleted: 1 });
    await s.app.lifecycle.cleanup.runOnce();
    expect([old, linked, recent].map((id) => existsSync(s.file(id)))).toEqual([false, true, true]);
    await s.close();
  });

  // --- restore --------------------------------------------------------------------------------------------------------
  it("reapplying the ledger is idempotent and stores no content", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation("LEDGER-TITLE");
    await s.alice.submit(cid, "LEDGER-CONTENT");
    await s.wait(cid);
    await s.alice.del(cid);
    const ledger = await s.storage.lifecycle.ledger({ projectIds: [s.pid] });
    expect(JSON.stringify(ledger)).not.toMatch(/LEDGER-|alice/);
    expect(await s.storage.lifecycle.reapply(ledger)).toEqual({ conversations: 0, attachments: 0 });
    expect(await s.storage.lifecycle.reapply(ledger)).toEqual({ conversations: 0, attachments: 0 });
    expect(await s.storage.lifecycle.ledger({ projectIds: [s.pid] })).toHaveLength(1);
    await s.close();
  });

  // --- activity ----------------------------------------------------------------------------------------------------
  it("activity: submitting is activity; polling, listing, messages and export are not", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    const at = async () => (await s.alice.list()).find((c) => c.id === cid)!.updatedAt;
    const t0 = await at();
    await sleep(20);
    await s.alice.snapshot(cid);
    await s.alice.messages(cid);
    await s.alice.exportAs(cid);
    await s.alice.exportAs(cid, "markdown");
    expect(await at()).toBe(t0);
    await sleep(20);
    await s.alice.submit(cid, "now");
    await s.wait(cid);
    expect(new Date(await at()).getTime()).toBeGreaterThan(new Date(t0).getTime());
    await s.close();
  });
});

// --- PostgreSQL only: several processes, and a real restore ---------------------------------------------------------------
describe.skipIf(!BASE_URL)("conversation data lifecycle across processes (PostgreSQL)", () => {
  it("two server processes sweep and clean up concurrently: each conversation and each file is deleted exactly once", async () => {
    const pid = `lc-${randomUUID().slice(0, 8)}`;
    const p = project({ id: pid, retention: { conversations: { enabled: true, maxAgeDays: 30 } } });
    const one = createPostgresStorage(pgUrl!).storage;
    const two = createPostgresStorage(pgUrl!).storage;
    const owner = { tenantId: "demo", projectId: pid, subject: "alice" };
    const dir = path.join(process.env.TEMP ?? "/tmp", `lc-files-${pid}`);
    const filesA = new CountingStorage(dir);
    const filesB = new CountingStorage(dir);
    const ids: string[] = [];
    for (let i = 0; i < 24; i++) {
      const c = await one.conversations.createConversation(owner, `old ${i}`);
      const attId = randomUUID();
      await filesA.put(`${pid}/${attId}`, Buffer.from(`file ${i}`));
      await one.conversations.saveAttachment({ id: attId, tenantId: "demo", projectId: pid, userId: "alice", name: `f${i}.txt`, contentType: "text/plain", sizeBytes: 6, storageKey: `${pid}/${attId}`, textExtracted: false });
      await one.conversations.addMessage({ conversationId: c.id, role: "user", content: `m${i}`, attachmentIds: [attId] });
      await one.lifecycle.setActivity(owner, c.id, new Date(Date.now() - 40 * 86_400_000));
      ids.push(c.id);
    }
    const log = { info: () => {}, warn: () => {}, error: () => {} } as never;
    const opts = resolveLifecycleOptions({ retentionBatch: 5, retentionMaxBatches: 100 });
    const { RetentionService } = await import("../src/lifecycle/service.js");
    const rA = new RetentionService(one.lifecycle, opts, log);
    const rB = new RetentionService(two.lifecycle, opts, log);
    await rA.activate(p, 24, "test");
    const results = await Promise.all([rA.sweep(p), rB.sweep(p), rA.sweep(p), rB.sweep(p)]);
    const deleted = results.reduce((n, r) => n + r.conversationsDeleted, 0);
    expect(deleted).toBe(24);
    expect(results.some((r) => r.status === "busy")).toBe(true); // the cross-process lock held them apart
    expect(await one.lifecycle.ledger({ projectIds: [pid] })).toHaveLength(24);

    const wA = new CleanupWorker(one.lifecycle, filesA, () => [pid], log, resolveLifecycleOptions({ cleanupBatch: 3 }));
    const wB = new CleanupWorker(two.lifecycle, filesB, () => [pid], log, resolveLifecycleOptions({ cleanupBatch: 3 }));
    const passes = await Promise.all([wA.runOnce(), wB.runOnce(), wA.runOnce(), wB.runOnce()]);
    expect(passes.reduce((n, r) => n + r.done, 0)).toBe(24);
    const all = [...filesA.deletes, ...filesB.deletes];
    expect(all).toHaveLength(24);
    expect(new Set(all).size).toBe(24); // no file deleted twice
    await one.conversations.close();
    await two.conversations.close();
  });

  it("restore: conversations brought back by an older backup are deleted again by `deletions reapply`, files included", async () => {
    const pid = `lc-${randomUUID().slice(0, 8)}`;
    const { storage } = createPostgresStorage(pgUrl!);
    const owner = { tenantId: "demo", projectId: pid, subject: "alice" };
    const c = await storage.conversations.createConversation(owner, "RESTORE-TITLE");
    const attId = randomUUID();
    await storage.conversations.saveAttachment({ id: attId, tenantId: "demo", projectId: pid, userId: "alice", name: "r.txt", contentType: "text/plain", sizeBytes: 1, storageKey: `${pid}/${attId}`, textExtracted: false });
    await storage.conversations.addMessage({ conversationId: c.id, role: "user", content: "RESTORE-CONTENT", attachmentIds: [attId] });
    // "backup": the rows as they were
    const backup = {
      conversations: (await pool!.query("SELECT * FROM conversations WHERE id = $1", [c.id])).rows,
      messages: (await pool!.query("SELECT * FROM messages WHERE conversation_id = $1", [c.id])).rows,
      attachments: (await pool!.query("SELECT * FROM attachments WHERE id = $1", [attId])).rows,
    };
    await storage.lifecycle.deleteConversation(owner, c.id);
    const ledger: LedgerEntry[] = await storage.lifecycle.ledger({ projectIds: [pid] });
    const exported = JSON.stringify({ format: "triple-h-chatbot.deletion-ledger", version: 1, entries: ledger });
    expect(exported).not.toMatch(/RESTORE-|alice|r\.txt/);
    // "restore": the old rows come back, the ledger row of the restored database does not exist yet
    await pool!.query("DELETE FROM conversation_deletions WHERE conversation_id = $1", [c.id]);
    await pool!.query("DELETE FROM cleanup_jobs WHERE project_id = $1", [pid]);
    for (const [table, rows] of Object.entries(backup)) {
      for (const row of rows) {
        const cols = Object.keys(row).filter((k) => k !== "tsv");
        await pool!.query(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((k) => (k === "citations" || k === "actions") && row[k] ? JSON.stringify(row[k]) : row[k]));
      }
    }
    expect(await storage.conversations.getConversation(owner, c.id)).not.toBeNull(); // resurrected by the restore
    const r = await storage.lifecycle.reapply(JSON.parse(exported).entries);
    expect(r).toEqual({ conversations: 1, attachments: 1 });
    expect(await storage.conversations.getConversation(owner, c.id)).toBeNull();
    expect((await pool!.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1", [c.id])).rows[0].n).toBe(0);
    expect(await storage.lifecycle.cleanupStatus([pid])).toMatchObject({ pending: 1 });
    expect((await storage.lifecycle.ledger({ projectIds: [pid] }))[0]).toMatchObject({ conversationId: c.id, reason: "user" }); // original entry kept
    await storage.conversations.close();
  });
});

// --- production -------------------------------------------------------------------------------------------------------------
describe("development-only lifecycle controls", () => {
  it("are refused in production, and their routes do not exist there", async () => {
    const key = await makeKey("k1");
    process.env.LC_TEST_KEY = key.spki;
    const secure = project({ id: "secure-lc", auth: { kind: "verified", jwt: { issuer: ISSUER, audience: AUDIENCE, algorithms: ["ES256"], publicKey: "env:LC_TEST_KEY" } } });
    const base = { config: { maxAttachmentBytes: 1024, logLevel: "silent", environment: "production" as const, allowDemoAuth: false }, storage: createMemoryStorage(), attachments: new LocalDiskAttachmentStorage(path.join(process.env.TEMP ?? "/tmp", "lc-prod")), logger: false as const };
    await expect(buildApp({ ...base, projects: new ProjectRegistry([{ ...secure, devLifecycleControls: true }]) })).rejects.toThrow(/devLifecycleControls/);
    const app = await buildApp({ ...base, projects: new ProjectRegistry([secure]), lifecycle: { autoStart: false }, queue: { autoStart: false } });
    const token = await signToken({ key, sub: USERS.alice.sub, tenant: "acme", projects: ["secure-lc"] });
    const r = await app.inject({ method: "GET", url: "/v1/projects/secure-lc/dev/lifecycle", headers: { ...bearer(token), origin: ORIGIN } });
    expect(r.statusCode).toBe(404);
    expect(app.lifecycle.faults).toBeUndefined();
    // cross-tenant: mallory (another tenant) cannot learn whether alice's conversation exists or existed
    const mallory = await signToken({ key, sub: USERS.mallory.sub, tenant: "globex", projects: ["secure-lc"] });
    const aliceConv = (await app.inject({ method: "POST", url: "/v1/projects/secure-lc/conversations", payload: {}, headers: bearer(token) })).json().id;
    const before = await app.inject({ method: "DELETE", url: `/v1/projects/secure-lc/conversations/${aliceConv}`, headers: bearer(mallory) });
    expect((await app.inject({ method: "DELETE", url: `/v1/projects/secure-lc/conversations/${aliceConv}`, headers: bearer(token) })).statusCode).toBe(200);
    const after = await app.inject({ method: "DELETE", url: `/v1/projects/secure-lc/conversations/${aliceConv}`, headers: bearer(mallory) });
    expect([before.statusCode, after.statusCode]).toEqual([404, 404]);
    expect(before.json()).toEqual(after.json());
    await app.close();
  });
});

describe("lifecycle schedule from the environment", () => {
  it("reads intervals and batches, refuses nonsense, and 0 turns the retention timer off", async () => {
    const { readLifecycleEnv } = await import("../src/config.js");
    expect(readLifecycleEnv({})).toEqual({ retentionIntervalMs: undefined, retentionBatch: undefined, retentionMaxBatches: undefined, cleanupIntervalMs: undefined });
    expect(readLifecycleEnv({ CHATBOT_RETENTION_INTERVAL_MINUTES: "15", CHATBOT_RETENTION_BATCH: "50", CHATBOT_RETENTION_MAX_BATCHES: "4", CHATBOT_CLEANUP_INTERVAL_SECONDS: "10" })).toEqual({
      retentionIntervalMs: 900_000,
      retentionBatch: 50,
      retentionMaxBatches: 4,
      cleanupIntervalMs: 10_000,
    });
    expect(readLifecycleEnv({ CHATBOT_RETENTION_INTERVAL_MINUTES: "0" }).retentionIntervalMs).toBe(0);
    expect(() => readLifecycleEnv({ CHATBOT_RETENTION_INTERVAL_MINUTES: "-1" })).toThrow(/CHATBOT_RETENTION_INTERVAL_MINUTES/);
    expect(() => readLifecycleEnv({ CHATBOT_RETENTION_BATCH: "lots" })).toThrow(/CHATBOT_RETENTION_BATCH/);
  });
});
