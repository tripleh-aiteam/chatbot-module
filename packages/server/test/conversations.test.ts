/**
 * Conversation list, search, rename and branches (2.4). Every scenario runs against the memory store and, when
 * TEST_DATABASE_URL is set, against PostgreSQL in an ISOLATED database (chatbot_conversations_test, dropped and
 * re-created for this file). All data is fictional.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ConversationBranchResponse, QueueSnapshot } from "@triple-h/chatbot/protocol";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanTitle } from "../src/conversations/routes.js";
import { migrate } from "../src/db/migrator.js";
import type { ProjectConfig } from "../src/projects.js";
import type { ChatProvider } from "../src/providers/index.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import { createPostgresStorage, escapeLike } from "../src/storage/postgres.js";
import type { Storage } from "../src/storage/types.js";
import { project, testApp } from "./helpers.js";

const BASE_URL = process.env.TEST_DATABASE_URL;
let pgUrl: string | undefined;

beforeAll(async () => {
  if (!BASE_URL) return;
  const name = "chatbot_conversations_test";
  const admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(BASE_URL);
  u.pathname = `/${name}`;
  pgUrl = u.toString();
  await migrate(pgUrl, () => {});
}, 60_000);

afterAll(async () => {});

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

/** Answers wait until released, so a test can keep messages waiting in the queue. */
function gated() {
  const calls: { query: string; release: () => void }[] = [];
  let open = false;
  const provider: ChatProvider = {
    kind: "gated",
    async *stream(input, signal) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      calls.push({ query: input.query, release });
      yield { type: "text", delta: `answer(${input.query})` };
      if (!open) await Promise.race([gate, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
    },
  };
  return { provider, calls, openAll: () => ((open = true), calls.forEach((c) => c.release())) };
}

function multipart(name: string, content: string) {
  const boundary = "----branchboundary";
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`;
  return { payload: body, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

type Res = { status: number; body: any };
function api(app: FastifyInstance, pid: string, user: string) {
  const headers = { "x-chatbot-user": user };
  const j = async (method: string, p: string, payload?: object): Promise<Res> => {
    const r = await app.inject({ method: method as never, url: `/v1/projects/${pid}${p}`, payload, headers });
    return { status: r.statusCode, body: r.body ? r.json() : undefined };
  };
  return {
    j,
    newConversation: async (title = ""): Promise<string> => (await j("POST", "/conversations", { title })).body.id,
    submit: (cid: string, message: string, extra: object = {}) => j("POST", `/conversations/${cid}/queue`, { clientSubmissionId: randomUUID(), message, ...extra }),
    snapshot: async (cid: string): Promise<QueueSnapshot> => (await j("GET", `/conversations/${cid}/queue`)).body,
    messages: async (cid: string): Promise<any[]> => (await j("GET", `/conversations/${cid}/messages`)).body.messages,
    list: async (q?: string): Promise<any[]> => (await j("GET", `/conversations${q === undefined ? "" : `?q=${encodeURIComponent(q)}`}`)).body.conversations,
    branch: (cid: string, body: object) => j("POST", `/conversations/${cid}/branch`, body),
    rename: (cid: string, title: unknown) => j("PATCH", `/conversations/${cid}`, { title }),
    upload: async (name: string, content: string): Promise<string> => {
      const m = multipart(name, content);
      const r = await app.inject({ method: "POST", url: `/v1/projects/${pid}/attachments`, payload: m.payload, headers: { ...m.headers, ...headers } });
      if (r.statusCode !== 201) throw new Error(`upload ${r.statusCode} ${r.body}`);
      return r.json().id;
    },
  };
}
const settled = (s: QueueSnapshot) => s.state === "idle" && !s.active && s.pending.length === 0;

describe("titles and search text", () => {
  it("cleans titles: control characters, line separators, spaces, length", () => {
    expect(cleanTitle("  Plan\u0000 for\n\tQ3\u2028review  ")).toBe("Plan for Q3 review");
    expect(cleanTitle(42)).toBe("");
    expect([...cleanTitle("가".repeat(500))].length).toBe(120);
  });
  it("escapes LIKE wildcards so they match literally", () => {
    expect(escapeLike("50%_a\\b")).toBe("50\\%\\_a\\\\b");
  });
});

describe.each(STORES)("conversations: list, search, rename, branch (%s store)", (kind, makeStorage) => {
  async function setup(o: { provider?: ChatProvider; project?: Partial<ProjectConfig> } = {}) {
    const pid = `cv-${randomUUID().slice(0, 8)}`;
    const storage = makeStorage();
    const { app, dir } = await testApp({ projects: [project({ id: pid, ...o.project })], storage, providerFor: o.provider ? () => o.provider! : undefined });
    await app.ready();
    const alice = api(app, pid, "alice");
    const bob = api(app, pid, "bob");
    const wait = (cid: string) => until(async () => settled(await alice.snapshot(cid)), "the queue to settle");
    const close = async () => {
      await app.close();
      if (kind === "postgres") await storage.conversations.close();
    };
    return { app, pid, storage, dir, alice, bob, wait, close };
  }

  it("lists and searches only the caller's conversations, by title or message text, case-insensitively", async () => {
    const s = await setup();
    const a = await s.alice.newConversation("Kettle warranty");
    const b = await s.alice.newConversation("Travel");
    await s.alice.submit(b, "What does the Lumen KETTLE cost? 50% off?");
    await s.wait(b);
    const bobs = await s.bob.newConversation("Kettle notes of Bob");

    expect((await s.alice.list()).map((c) => c.id).sort()).toEqual([a, b].sort());
    expect((await s.alice.list("kettle")).map((c) => c.id).sort()).toEqual([a, b].sort());
    expect((await s.alice.list("warranty")).map((c) => c.id)).toEqual([a]);
    expect((await s.alice.list("50%")).map((c) => c.id)).toEqual([b]); // % is literal, not a wildcard
    expect(await s.alice.list("5_%")).toEqual([]);
    expect((await s.bob.list("kettle")).map((c) => c.id)).toEqual([bobs]);
    expect((await s.alice.j("GET", `/conversations?q=${"x".repeat(201)}`)).status).toBe(400);
    expect((await s.alice.j("GET", "/conversations?limit=0")).status).toBe(400);
    expect((await s.alice.j("GET", "/conversations?limit=1")).body.conversations).toHaveLength(1);
    await s.close();
  });

  it("renames only the owner's conversation, cleans the title, and does not count as activity", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation("Old");
    const before = (await s.alice.list()).find((c) => c.id === cid)!;
    await sleep(15);
    const r = await s.alice.rename(cid, "  New\ntitle  ");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: cid, title: "New title", updatedAt: before.updatedAt });
    expect((await s.alice.rename(cid, "  ")).status).toBe(400);
    expect((await s.alice.rename(cid, 7)).status).toBe(400);
    const intruder = await s.bob.rename(cid, "Mine now");
    expect(intruder.status).toBe(404);
    expect((await s.bob.rename(randomUUID(), "x")).status).toBe(404);
    expect((await s.alice.list()).find((c) => c.id === cid)!.title).toBe("New title");
    await s.close();
  });

  it("edit: a branch copies the messages before the edited one; the original is unchanged", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation("Trip");
    for (const q of ["first question", "second question", "third question"]) {
      await s.alice.submit(cid, q);
      await s.wait(cid);
    }
    const original = await s.alice.messages(cid);
    expect(original.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    const second = original[2];

    const r = await s.alice.branch(cid, { fromMessageId: second.id, kind: "edit" });
    expect(r.status).toBe(201);
    const out = r.body as ConversationBranchResponse;
    expect(out.copiedMessages).toBe(2);
    expect(out.cancelledInSource).toBe(0);
    expect(out.source).toEqual({ content: "second question", attachments: [] });
    expect(out.conversation.branchedFrom).toEqual({ conversationId: cid, messageId: second.id, kind: "edit" });
    expect(out.conversation.title).toBe("Trip");
    const bid = out.conversation.id;
    const copies = await s.alice.messages(bid);
    expect(copies.map((m) => [m.role, m.content, m.status])).toEqual(original.slice(0, 2).map((m) => [m.role, m.content, m.status]));
    expect(copies.every((m) => m.conversationId === bid && !original.some((o) => o.id === m.id))).toBe(true);

    // the edited text goes through the normal queue of the branch
    await s.alice.submit(bid, "second question, edited");
    await s.wait(bid);
    const after = await s.alice.messages(bid);
    expect(after.map((m) => m.content).slice(2, 3)).toEqual(["second question, edited"]);
    expect(after).toHaveLength(4);
    // the original still has every message, unchanged
    expect(await s.alice.messages(cid)).toEqual(original);
    // both are listed; the branch says where it came from
    const listed = await s.alice.list();
    expect(listed.find((c) => c.id === bid)!.branchedFrom).toMatchObject({ conversationId: cid, kind: "edit" });
    expect(listed.find((c) => c.id === cid)!.branchedFrom).toBeUndefined();
    await s.close();
  });

  it("regenerate: branches at the question so the earlier answer stays; the question can be sent again", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "only question");
    await s.wait(cid);
    const [q, a] = await s.alice.messages(cid);
    const r = await s.alice.branch(cid, { fromMessageId: q.id, kind: "regenerate", title: "Second try" });
    expect(r.status).toBe(201);
    expect(r.body.copiedMessages).toBe(0);
    expect(r.body.conversation).toMatchObject({ title: "Second try", branchedFrom: { kind: "regenerate", messageId: q.id } });
    expect((await s.alice.messages(cid)).map((m) => m.id)).toEqual([q.id, a.id]);
    await s.close();
  });

  it("refuses answers, unknown messages, other users and bad input; nothing changes", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "hello");
    await s.wait(cid);
    const [q, a] = await s.alice.messages(cid);
    expect((await s.alice.branch(cid, { fromMessageId: a.id, kind: "edit" })).body.error.code).toBe("not_a_user_message");
    expect((await s.alice.branch(cid, { fromMessageId: randomUUID(), kind: "edit" })).status).toBe(404);
    expect((await s.alice.branch(cid, { fromMessageId: q.id, kind: "rewrite" })).status).toBe(400);
    expect((await s.alice.branch(cid, { kind: "edit" })).status).toBe(400);
    expect((await s.alice.branch(cid, { fromMessageId: q.id, kind: "edit", sourcePending: "move" })).status).toBe(400);
    const intruder = await s.bob.branch(cid, { fromMessageId: q.id, kind: "edit" });
    expect(intruder.status).toBe(404);
    expect(intruder.body.error.code).toBe("conversation_not_found");
    // a message of another conversation of the same user is not accepted either
    const other = await s.alice.newConversation();
    expect((await s.alice.branch(other, { fromMessageId: q.id, kind: "edit" })).status).toBe(404);
    expect(await s.alice.list()).toHaveLength(2);
    await s.close();
  });

  it("is idempotent with clientRequestId, also for simultaneous requests; a reused key for another message is refused", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    for (const t of ["one", "two"]) {
      await s.alice.submit(cid, t);
      await s.wait(cid);
    }
    const [m1, , m2] = await s.alice.messages(cid);
    const key = `edit-${randomUUID()}`;
    const results = await Promise.all([1, 2, 3].map(() => s.alice.branch(cid, { fromMessageId: m2.id, kind: "edit", clientRequestId: key })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(results.map((r) => r.body.conversation.id)).size).toBe(1);
    expect(results.every((r) => r.body.copiedMessages === 2)).toBe(true);
    const conflict = await s.alice.branch(cid, { fromMessageId: m1.id, kind: "edit", clientRequestId: key });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("request_conflict");
    expect(await s.alice.list()).toHaveLength(2);
    await s.close();
  });

  it("waiting messages of the original never move: 409 without a decision, kept or cancelled on request", async () => {
    const g = gated();
    const s = await setup({ provider: g.provider });
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "q1");
    await until(() => g.calls.length === 1, "q1 to start");
    g.calls[0].release();
    await s.wait(cid);
    await s.alice.submit(cid, "q2"); // runs (held by the gate)
    await until(() => g.calls.length === 2, "q2 to start");
    await s.alice.submit(cid, "q3"); // waits
    await s.alice.submit(cid, "q4"); // waits
    const [q1] = await s.alice.messages(cid);
    expect((await s.alice.snapshot(cid)).pending).toHaveLength(2);

    const refused = await s.alice.branch(cid, { fromMessageId: q1.id, kind: "edit" });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("source_has_pending");
    expect(await s.alice.list()).toHaveLength(1);

    const kept = await s.alice.branch(cid, { fromMessageId: q1.id, kind: "edit", sourcePending: "keep" });
    expect(kept.status).toBe(201);
    expect(kept.body.cancelledInSource).toBe(0);
    expect((await s.alice.snapshot(cid)).pending.map((i) => i.content)).toEqual(["q3", "q4"]);
    // the branch starts with an empty queue: nothing typed for the original runs there
    expect((await s.alice.snapshot(kept.body.conversation.id)).pending).toEqual([]);

    const cancelled = await s.alice.branch(cid, { fromMessageId: q1.id, kind: "regenerate", sourcePending: "cancel" });
    expect(cancelled.status).toBe(201);
    expect(cancelled.body.cancelledInSource).toBe(2);
    expect((await s.alice.snapshot(cid)).pending).toEqual([]);
    // the running answer in the original is not affected and finishes there
    g.openAll();
    await s.wait(cid);
    const final = await s.alice.messages(cid);
    expect(final.map((m) => m.content)).toEqual(["q1", "answer(q1)", "q2", "answer(q2)"]);
    await s.close();
  });

  it("branches share attachments safely: deleting the original keeps the branch's files, deleting both removes them", async () => {
    const s = await setup();
    const att = await s.alice.upload("plan.txt", "fictional plan");
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "read this", { attachmentIds: [att] });
    await s.wait(cid);
    await s.alice.submit(cid, "and now?");
    await s.wait(cid);
    const msgs = await s.alice.messages(cid);
    const bid = (await s.alice.branch(cid, { fromMessageId: msgs[2].id, kind: "edit" })).body.conversation.id;
    expect((await s.alice.messages(bid))[0].attachments).toEqual([expect.objectContaining({ id: att, name: "plan.txt" })]);
    const file = path.join(s.dir, s.pid, att);
    expect(existsSync(file)).toBe(true);

    const del = await s.alice.j("DELETE", `/conversations/${cid}`);
    expect(del.body).toMatchObject({ deleted: true, attachmentsDeleted: 0, attachmentsKept: 1 });
    expect((await s.alice.messages(bid))[0].attachments).toHaveLength(1);
    // the branch still names its (deleted) origin; its content stays readable
    expect((await s.alice.list()).find((c) => c.id === bid)!.branchedFrom.conversationId).toBe(cid);
    const delBranch = await s.alice.j("DELETE", `/conversations/${bid}`);
    expect(delBranch.body).toMatchObject({ deleted: true, attachmentsDeleted: 1 });
    await s.close();
  });

  it("exports carry the branch origin", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "x");
    await s.wait(cid);
    const [q] = await s.alice.messages(cid);
    const bid = (await s.alice.branch(cid, { fromMessageId: q.id, kind: "edit" })).body.conversation.id;
    const r = await s.app.inject({ method: "GET", url: `/v1/projects/${s.pid}/conversations/${bid}/export?format=json`, headers: { "x-chatbot-user": "alice" } });
    expect(r.json().conversation.branchedFrom).toEqual({ conversationId: cid, messageId: q.id, kind: "edit" });
    await s.close();
  });
});
