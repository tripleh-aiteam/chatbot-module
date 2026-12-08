/**
 * Server-authoritative message queue. Every scenario runs against the memory store and, when TEST_DATABASE_URL is set,
 * against PostgreSQL (each test uses its own random project id, so workers of other tests never claim its items).
 *
 * The provider is GATED: each answer streams "answer(<query>) part1 ", then waits until the test releases it (or makes
 * it fail), so tests decide exactly when an answer ends. It records the model-bound payload of every call.
 */
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { SSEParser, type QueueSnapshot } from "@triple-h/chatbot/protocol";
import type { FastifyInstance } from "fastify";
import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrator.js";
import type { ProjectConfig } from "../src/projects.js";
import { ProviderError, type ChatProvider } from "../src/providers/index.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import type { Storage } from "../src/storage/types.js";
import { USERS, bearer, makeKey, secureProject, signToken, type TestKey } from "./auth-helpers.js";
import { project, testApp } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;
const STORES: [string, () => Storage][] = [["memory", () => createMemoryStorage()]];
if (url) STORES.push(["postgres", () => createPostgresStorage(url).storage]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | Promise<T>, what: string, ms = 8_000): Promise<Exclude<NonNullable<T>, false | 0 | "">> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as Exclude<NonNullable<T>, false | 0 | "">;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

interface Call {
  query: string;
  conversationId: string;
  history: { role: string; content: string }[];
  payload: string;
  release: () => void;
  failWith: (e: Error) => void;
}

function gated(opts: { autoRelease?: (query: string) => boolean } = {}) {
  const calls: Call[] = [];
  let active = 0;
  let maxActive = 0;
  const activeBy = new Map<string, number>();
  let maxPerConversation = 0;
  const provider: ChatProvider = {
    kind: "gated",
    async *stream(input, signal) {
      active++;
      maxActive = Math.max(maxActive, active);
      activeBy.set(input.conversationId, (activeBy.get(input.conversationId) ?? 0) + 1);
      maxPerConversation = Math.max(maxPerConversation, activeBy.get(input.conversationId)!);
      let release!: () => void;
      let failWith!: (e: Error) => void;
      const gate = new Promise<void>((res, rej) => {
        release = res;
        failWith = rej;
      });
      const { project: _p, ...payload } = input;
      calls.push({ query: input.query, conversationId: input.conversationId, history: structuredClone(input.history), payload: JSON.stringify(payload), release, failWith });
      try {
        yield { type: "text", delta: `answer(${input.query}) part1 ` };
        if (!opts.autoRelease?.(input.query)) {
          await Promise.race([gate, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
        } else await sleep(5);
        if (signal.aborted) return;
        yield { type: "text", delta: "part2" };
      } finally {
        active--;
        activeBy.set(input.conversationId, activeBy.get(input.conversationId)! - 1);
      }
    },
  };
  return { provider, calls, maxActive: () => maxActive, maxPerConversation: () => maxPerConversation };
}

type Res = { status: number; body: any };
function api(app: FastifyInstance, pid: string, headers: Record<string, string>) {
  const j = async (method: string, path: string, payload?: object): Promise<Res> => {
    const r = await app.inject({ method: method as never, url: `/v1/projects/${pid}${path}`, payload, headers });
    return { status: r.statusCode, body: r.body ? r.json() : undefined };
  };
  const q = (cid: string) => `/conversations/${cid}/queue`;
  return {
    raw: j,
    newConversation: async (): Promise<string> => (await j("POST", "/conversations", {})).body.id,
    submit: (cid: string, message: string, key: string = randomUUID(), extra: object = {}) => j("POST", q(cid), { clientSubmissionId: key, message, ...extra }),
    snapshot: async (cid: string): Promise<QueueSnapshot> => (await j("GET", q(cid))).body,
    messages: async (cid: string): Promise<{ role: string; content: string; status: string }[]> => (await j("GET", `/conversations/${cid}/messages`)).body.messages,
    edit: (cid: string, id: string, message: string, version: number) => j("PATCH", `${q(cid)}/items/${id}`, { message, version }),
    remove: (cid: string, id: string, version: number) => j("DELETE", `${q(cid)}/items/${id}?version=${version}`),
    clear: (cid: string, upToPosition?: number) => j("POST", `${q(cid)}/clear`, { upToPosition }),
    stop: (cid: string) => j("POST", `${q(cid)}/stop`, {}),
    resume: (cid: string) => j("POST", `${q(cid)}/resume`, {}),
    retry: (cid: string, id: string, version: number) => j("POST", `${q(cid)}/items/${id}/retry`, { version }),
    skip: (cid: string, id: string, version: number) => j("POST", `${q(cid)}/items/${id}/skip`, { version }),
  };
}

const settled = (s: QueueSnapshot) => s.state === "idle" && !s.active && s.pending.length === 0;
const asText = (msgs: { role: string; content: string; status: string }[]) => msgs.map((m) => `${m.role}|${m.content}|${m.status}`);

beforeAll(async () => {
  if (url) await migrate(url, () => {});
});

describe.each(STORES)("message queue (%s store)", (kind, makeStorage) => {
  async function setup(over: { project?: Partial<ProjectConfig>; autoRelease?: (q: string) => boolean; queue?: object; storage?: Storage } = {}) {
    const pid = `q-${randomUUID().slice(0, 8)}`;
    const p = project({ id: pid, ...over.project });
    const g = gated({ autoRelease: over.autoRelease });
    const storage = over.storage ?? makeStorage();
    const { app } = await testApp({ projects: [p], storage, providerFor: () => g.provider, queue: over.queue });
    await app.ready();
    const alice = api(app, pid, { "x-chatbot-user": "alice" });
    const close = async () => {
      g.calls.forEach((c) => c.release());
      await app.close();
      if (kind === "postgres") await storage.conversations.close();
    };
    return { app, pid, p, g, storage, alice, close };
  }

  // --- normal behaviour --------------------------------------------------------------------------------------------
  it("A, then B and C submitted while A runs: executed A -> B -> C, one answer each, each with the completed prior context", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    expect((await s.alice.submit(cid, "A")).status).toBe(201);
    await until(() => s.g.calls.length === 1, "A to start");
    expect((await s.alice.submit(cid, "B")).status).toBe(201);
    expect((await s.alice.submit(cid, "C")).status).toBe(201);
    const snap = await s.alice.snapshot(cid);
    expect(snap.state).toBe("running");
    expect(snap.active?.item.content).toBe("A");
    expect(snap.active?.text).toBe("answer(A) part1 ");
    expect(snap.pending.map((i) => [i.content, i.position, i.state])).toEqual([
      ["B", 2, "queued"],
      ["C", 3, "queued"],
    ]);
    expect(snap.durable).toBe(kind === "postgres");

    s.g.calls[0].release();
    await until(() => s.g.calls.length === 2, "B to start");
    expect(s.g.calls[1].query).toBe("B");
    expect(s.g.calls[1].history).toEqual([
      { role: "user", content: "A" },
      { role: "assistant", content: "answer(A) part1 part2" },
    ]);
    s.g.calls[1].release();
    await until(() => s.g.calls.length === 3, "C to start");
    expect(s.g.calls[2].history.map((m) => m.content)).toEqual(["A", "answer(A) part1 part2", "B", "answer(B) part1 part2"]);
    s.g.calls[2].release();
    await until(async () => settled(await s.alice.snapshot(cid)), "queue to settle");

    expect(asText(await s.alice.messages(cid))).toEqual([
      "user|A|complete",
      "assistant|answer(A) part1 part2|complete",
      "user|B|complete",
      "assistant|answer(B) part1 part2|complete",
      "user|C|complete",
      "assistant|answer(C) part1 part2|complete",
    ]);
    expect(s.g.calls).toHaveLength(3); // one generation per message, nothing combined
    expect(s.g.maxActive()).toBe(1);
    await s.close();
  });

  it("enforces the queue limit on the server", async () => {
    const s = await setup({ project: { queue: { maxPending: 2 } } });
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A to start");
    expect((await s.alice.submit(cid, "B")).status).toBe(201);
    expect((await s.alice.submit(cid, "C")).status).toBe(201);
    const full = await s.alice.submit(cid, "D");
    expect(full.status).toBe(429);
    expect(full.body.error.code).toBe("queue_full");
    expect((await s.alice.snapshot(cid)).limit).toBe(2);
    await s.close();
  });

  // --- controls ----------------------------------------------------------------------------------------------------
  it("Stop cancels A (partial text kept), pauses B and C; only Resume starts B", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A to start");
    await s.alice.submit(cid, "B");
    await s.alice.submit(cid, "C");
    const stopped = await s.alice.stop(cid);
    expect(stopped.body).toMatchObject({ state: "paused", pauseReason: "stopped" });
    await until(async () => (await s.alice.messages(cid)).at(-1)?.status === "cancelled", "A to be cancelled");
    expect(asText(await s.alice.messages(cid))).toEqual(["user|A|complete", "assistant|answer(A) part1 |cancelled"]);
    await sleep(200);
    expect(s.g.calls).toHaveLength(1);
    const paused = await s.alice.snapshot(cid);
    expect(paused).toMatchObject({ state: "paused", pauseReason: "stopped" });
    expect(paused.pending.map((i) => i.content)).toEqual(["B", "C"]);

    // a message submitted while paused waits as well
    await s.alice.submit(cid, "D");
    await sleep(100);
    expect(s.g.calls).toHaveLength(1);

    await s.alice.resume(cid);
    await until(() => s.g.calls.length === 2, "B to start after Resume");
    expect(s.g.calls[1].query).toBe("B");
    await s.close();
  });

  it("a failure pauses pending work; Retry is a new, explicit attempt of the same message; then the queue continues", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A to start");
    await s.alice.submit(cid, "B");
    s.g.calls[0].failWith(new ProviderError("upstream detail", "upstream_http_500", true));
    const failed = await until(async () => {
      const x = await s.alice.snapshot(cid);
      return x.state === "paused" && x;
    }, "the failure pause");
    expect(failed.pauseReason).toBe("failed");
    expect(failed.attention.map((i) => [i.content, i.state, i.error?.code, i.needsDecision])).toEqual([["A", "failed", "upstream_http_500", true]]);
    expect(failed.pending.map((i) => i.content)).toEqual(["B"]);
    expect(JSON.stringify(failed)).not.toContain("upstream detail"); // internal detail is never shown
    await sleep(150);
    expect(s.g.calls).toHaveLength(1);

    const a = failed.attention[0];
    expect((await s.alice.retry(cid, a.id, a.version + 1)).body.error.code).toBe("stale_version");
    expect((await s.alice.retry(cid, a.id, a.version)).status).toBe(200);
    await until(() => s.g.calls.length === 2, "the retry");
    expect(s.g.calls[1].query).toBe("A");
    s.g.calls[1].release();
    await until(() => s.g.calls.length === 3, "B after the retry");
    s.g.calls[2].release();
    await until(async () => settled(await s.alice.snapshot(cid)), "settle");
    // the user message is not duplicated; the failed attempt stays visible as an error
    expect(asText(await s.alice.messages(cid))).toEqual([
      "user|A|complete",
      "assistant|answer(A) part1 |error",
      "assistant|answer(A) part1 part2|complete",
      "user|B|complete",
      "assistant|answer(B) part1 part2|complete",
    ]);
    // the failed attempt is not sent to the model as history
    expect(s.g.calls[2].history.filter((m) => m.role === "assistant").map((m) => m.content)).toEqual(["answer(A) part1 part2"]);
    await s.close();
  });

  it("Skip leaves the failed message as it is and continues with the next", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    await s.alice.submit(cid, "B");
    s.g.calls[0].failWith(new ProviderError("x", "boom", true));
    const failed = await until(async () => {
      const x = await s.alice.snapshot(cid);
      return x.attention.length === 1 && x;
    }, "failure");
    await s.alice.skip(cid, failed.attention[0].id, failed.attention[0].version);
    await until(() => s.g.calls.length === 2, "B after skip");
    expect(s.g.calls[1].query).toBe("B");
    expect((await s.alice.snapshot(cid)).attention).toEqual([]);
    await s.close();
  });

  it("pending messages can be edited and removed; stale edits and edits of started messages are refused", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    const b = (await s.alice.submit(cid, "B")).body.item;
    const c = (await s.alice.submit(cid, "C")).body.item;
    const edited = await s.alice.edit(cid, b.id, "B edited", b.version);
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ content: "B edited", version: b.version + 1, state: "queued" });
    const staleEdit = await s.alice.edit(cid, b.id, "B again", b.version);
    expect([staleEdit.status, staleEdit.body.error.code]).toEqual([409, "stale_version"]);
    expect((await s.alice.remove(cid, c.id, c.version)).body.state).toBe("cancelled");
    expect((await s.alice.remove(cid, c.id, c.version + 1)).body.error.code).toBe("not_pending");
    const running = (await s.alice.snapshot(cid)).active!.item;
    expect((await s.alice.edit(cid, running.id, "change A", running.version)).body.error.code).toBe("not_pending");

    s.g.calls[0].release();
    await until(() => s.g.calls.length === 2, "B");
    expect(s.g.calls[1].query).toBe("B edited");
    s.g.calls[1].release();
    await until(async () => settled(await s.alice.snapshot(cid)), "settle");
    expect(s.g.calls.map((x) => x.query)).toEqual(["A", "B edited"]); // C never ran
    await s.close();
  });

  it("a new conversation never receives the old conversation's pending messages", async () => {
    const s = await setup();
    const old = await s.alice.newConversation();
    await s.alice.submit(old, "A");
    await until(() => s.g.calls.length === 1, "A");
    const b = (await s.alice.submit(old, "B")).body.item;
    // what the client does on "New chat": cancel the pending items it showed, then start fresh
    expect((await s.alice.clear(old, b.position)).body.cancelled).toBe(1);
    const fresh = await s.alice.newConversation();
    await s.alice.submit(fresh, "X");
    await until(() => s.g.calls.length === 2, "X");
    expect(s.g.calls[1]).toMatchObject({ query: "X", conversationId: fresh, history: [] });
    s.g.calls.forEach((c) => c.release());
    await until(async () => settled(await s.alice.snapshot(old)) && settled(await s.alice.snapshot(fresh)), "settle");
    expect((await s.alice.messages(old)).map((m) => m.content)).toEqual(["A", "answer(A) part1 part2"]);
    expect((await s.alice.messages(fresh)).map((m) => m.content)).toEqual(["X", "answer(X) part1 part2"]);
    expect(s.g.calls.map((c) => c.query)).toEqual(["A", "X"]);
    await s.close();
  });

  // --- concurrency -------------------------------------------------------------------------------------------------
  it("two tabs submitting at once get distinct, stable positions and run strictly in that order, one at a time", async () => {
    const s = await setup({ autoRelease: () => true });
    const cid = await s.alice.newConversation();
    const results = await Promise.all(["t1-a", "t2-a", "t1-b", "t2-b", "t1-c", "t2-c"].map((m) => s.alice.submit(cid, m)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    const byPosition = results.map((r) => r.body.item).sort((x, y) => x.position - y.position);
    expect(byPosition.map((i) => i.position)).toEqual([1, 2, 3, 4, 5, 6]);
    await until(async () => s.g.calls.length === 6 && settled(await s.alice.snapshot(cid)), "all six");
    expect(s.g.calls.map((c) => c.query)).toEqual(byPosition.map((i) => i.content));
    expect(s.g.maxPerConversation()).toBe(1);
    await s.close();
  });

  it("two workers on one store: each item is claimed once, never two answers at once in a conversation", async () => {
    const s = await setup({ autoRelease: () => true });
    const second = await testApp({ projects: [s.p], storage: s.storage, providerFor: () => s.g.provider });
    await second.app.ready();
    const bob = api(second.app, s.pid, { "x-chatbot-user": "bob" });
    const c1 = await s.alice.newConversation();
    const c2 = await bob.newConversation();
    const sent: string[] = [];
    for (let i = 0; i < 5; i++) {
      sent.push(`a${i}`, `b${i}`);
      await Promise.all([s.alice.submit(c1, `a${i}`), bob.submit(c2, `b${i}`)]);
    }
    await until(async () => s.g.calls.length === 10 && settled(await s.alice.snapshot(c1)) && settled(await bob.snapshot(c2)), "all ten");
    expect(s.g.calls.map((c) => c.query).sort()).toEqual(sent.sort()); // each exactly once
    expect(s.g.maxPerConversation()).toBe(1);
    expect(s.g.calls.filter((c) => c.conversationId === c1).map((c) => c.query)).toEqual(["a0", "a1", "a2", "a3", "a4"]);
    await second.app.close();
    await s.close();
  });

  it("racing claims from two workers: exactly one wins", async () => {
    const s = await setup({ queue: { autoStart: false } });
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "only one");
    const [x, y] = await Promise.all([s.storage.queue.claim("w1", 10_000, 3, [s.pid]), s.storage.queue.claim("w2", 10_000, 3, [s.pid])]);
    expect([x.claim, y.claim].filter(Boolean)).toHaveLength(1);
    expect((await s.storage.queue.claim("w3", 10_000, 3, [s.pid])).claim).toBeNull();
    await s.close();
  });

  it("simultaneous duplicate submissions create one item and one answer; a reused key with other content conflicts", async () => {
    const s = await setup({ autoRelease: () => true });
    const cid = await s.alice.newConversation();
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 5 }, () => s.alice.submit(cid, "same question", key)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(all.map((r) => r.body.item.id)).size).toBe(1);
    expect(all.filter((r) => r.body.created)).toHaveLength(1);
    const conflict = await s.alice.submit(cid, "a different question", key);
    expect([conflict.status, conflict.body.error.code]).toEqual([409, "idempotency_conflict"]);
    await until(async () => settled(await s.alice.snapshot(cid)), "settle");
    // a transport retry after completion still returns the original item, not a new answer
    const late = await s.alice.submit(cid, "same question", key);
    expect([late.status, late.body.item.state]).toEqual([200, "completed"]);
    await sleep(100);
    expect(s.g.calls).toHaveLength(1);
    // the key is scoped to the conversation and to the owner
    const other = await s.alice.newConversation();
    expect((await s.alice.submit(other, "same question", key)).status).toBe(201);
    await s.close();
  });

  it("races: remove vs claim, Stop vs completion, clear vs a new submission", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    const b = (await s.alice.submit(cid, "B")).body.item;
    // remove vs claim: either the removal wins (B never runs) or the claim wins (removal refused, B runs)
    const [, removal] = await Promise.all([Promise.resolve(s.g.calls[0].release()), s.alice.remove(cid, b.id, b.version)]);
    if (removal.status === 200) {
      await sleep(200);
      expect(s.g.calls.map((c) => c.query)).toEqual(["A"]);
    } else {
      expect(removal.body.error.code).toBe("not_pending");
      await until(() => s.g.calls.length === 2, "B");
      s.g.calls[1].release();
    }
    await until(async () => settled(await s.alice.snapshot(cid)), "settle 1");

    // Stop vs completion. Stop applies to whatever is active when the server receives it: if C completed and D was
    // claimed just before, D is the one cancelled (partial text kept). Either way nothing after that starts until Resume.
    await s.alice.submit(cid, "C");
    await until(() => s.g.calls.some((c) => c.query === "C"), "C");
    await s.alice.submit(cid, "D");
    await s.alice.submit(cid, "E");
    await Promise.all([Promise.resolve(s.g.calls.at(-1)!.release()), s.alice.stop(cid)]);
    await until(async () => !(await s.alice.snapshot(cid)).active, "the active answer to end");
    await sleep(200);
    const after = s.g.calls.map((c) => c.query);
    expect(after).not.toContain("E");
    const answers = (await s.alice.messages(cid)).filter((m) => m.role === "assistant");
    if (after.includes("D")) expect(answers.at(-1)!.status).toBe("cancelled");
    else expect(["complete", "cancelled"]).toContain(answers.at(-1)!.status);
    const paused = await s.alice.snapshot(cid);
    expect(paused.state).toBe("paused");
    expect(paused.pending.map((i) => i.content)).toEqual(after.includes("D") ? ["E"] : ["D", "E"]);

    // clear vs submission: clear only cancels what the client had seen (upToPosition)
    const seen = paused.pending.at(-1)!.position;
    const [cleared, e] = await Promise.all([s.alice.clear(cid, seen), s.alice.submit(cid, "E")]);
    expect(cleared.body.cancelled).toBe(paused.pending.length);
    expect((await s.alice.snapshot(cid)).pending.map((i) => i.content)).toEqual([e.body.item.content]);
    await s.close();
  });

  it("separate conversations run independently", async () => {
    const s = await setup();
    const c1 = await s.alice.newConversation();
    const c2 = await s.alice.newConversation();
    await s.alice.submit(c1, "one");
    await s.alice.submit(c2, "two");
    await until(() => s.g.calls.length === 2, "both running at once");
    await s.alice.stop(c1);
    s.g.calls.find((c) => c.query === "two")!.release();
    await until(async () => settled(await s.alice.snapshot(c2)), "c2 to finish");
    expect((await s.alice.snapshot(c1)).state).toBe("paused");
    expect((await s.alice.messages(c2)).at(-1)?.status).toBe("complete");
    await s.close();
  });

  // --- recovery ----------------------------------------------------------------------------------------------------
  it("refresh: pending messages and the answer so far come back from the server", async () => {
    const s = await setup();
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    await s.alice.submit(cid, "B");
    // a new page load knows nothing: it asks the server
    const snap = await s.alice.snapshot(cid);
    expect(snap.active).toMatchObject({ text: "answer(A) part1 ", item: { content: "A" } });
    expect(snap.pending.map((i) => i.content)).toEqual(["B"]);
    const msgs = await s.alice.messages(cid);
    expect(msgs.map((m) => `${m.role}|${m.status}`)).toEqual(["user|complete", "assistant|streaming"]);
    await s.close();
  });

  it("an expired lease after the model was called: run and item become interrupted, never re-run automatically, and the lost worker cannot save", async () => {
    const s = await setup({ queue: { autoStart: false } });
    const q = s.storage.queue;
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await s.alice.submit(cid, "B");
    const { claim } = await q.claim("dead-worker", 300, 3, [s.pid]);
    const started = (await q.startRun(claim!.runId, "dead-worker"))!;
    expect(await q.markProviderStarted(claim!.runId, "dead-worker")).toBe(true);
    await q.heartbeat(claim!.runId, "dead-worker", 300, "partial answer");
    await sleep(450);
    expect(await q.recoverExpired([s.pid])).toEqual([cid]);

    const snap = await s.alice.snapshot(cid);
    expect(snap).toMatchObject({ state: "paused", pauseReason: "recovery" });
    expect(snap.attention.map((i) => [i.content, i.state, i.error?.code])).toEqual([["A", "interrupted", "outcome_unknown"]]);
    expect(snap.pending.map((i) => i.content)).toEqual(["B"]);
    // the stale worker is fenced out
    expect(await q.heartbeat(claim!.runId, "dead-worker", 300, "more text")).toEqual({ owned: false, cancelRequested: false });
    const o = { text: "stale result", citations: [], provenance: "none" as const, sourceRefs: [] };
    expect(await q.finish(claim!.runId, "dead-worker", { state: "completed", ...o })).toBe(false);
    const msgs = await s.alice.messages(cid);
    expect(msgs.find((m) => (m as { id?: string }).id === started.answerMessageId)).toMatchObject({ content: "partial answer", status: "interrupted" });
    // nothing claims it again on its own
    expect((await q.claim("w2", 300, 3, [s.pid])).claim).toBeNull();
    await s.close();
  });

  it("an expired lease BEFORE the model was called: nothing was generated, so the item simply waits again", async () => {
    const s = await setup({ queue: { autoStart: false } });
    const q = s.storage.queue;
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    const first = (await q.claim("dead-worker", 300, 3, [s.pid])).claim!;
    await q.startRun(first.runId, "dead-worker");
    await sleep(450);
    await q.recoverExpired([s.pid]);
    const snap = await s.alice.snapshot(cid);
    expect(snap.state).toBe("idle");
    expect(snap.pending.map((i) => i.content)).toEqual(["A"]);
    const again = (await q.claim("w2", 10_000, 3, [s.pid])).claim!;
    expect([again.item.id, again.attempt]).toEqual([first.item.id, 2]);
    await s.close();
  });

  it("graceful shutdown: the running answer is kept as interrupted, the queue pauses, and a restart does not repeat it", async () => {
    const storage = makeStorage();
    const s = await setup({ storage });
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    await s.alice.submit(cid, "B");
    await s.app.close(); // worker.shutdown(): interrupts and records the local run

    const g2 = gated();
    const { app: app2 } = await testApp({ projects: [s.p], storage: kind === "postgres" ? createPostgresStorage(url!).storage : storage, providerFor: () => g2.provider });
    await app2.ready();
    const alice2 = api(app2, s.pid, { "x-chatbot-user": "alice" });
    const snap = await alice2.snapshot(cid);
    expect(snap).toMatchObject({ state: "paused", pauseReason: "recovery" });
    expect(snap.attention.map((i) => [i.content, i.state, i.error?.code])).toEqual([["A", "interrupted", "server_shutdown"]]);
    expect(snap.pending.map((i) => i.content)).toEqual(["B"]); // preserved across the restart
    expect(asText(await alice2.messages(cid))).toEqual(["user|A|complete", "assistant|answer(A) part1 |interrupted"]);
    await sleep(200);
    expect(g2.calls).toHaveLength(0); // the uncertain answer is not repeated, B waits for the decision
    await alice2.skip(cid, snap.attention[0].id, snap.attention[0].version);
    await until(() => g2.calls.length === 1, "B after the decision");
    expect(g2.calls[0].query).toBe("B");
    g2.calls[0].release();
    await app2.close();
    if (kind === "postgres") await storage.conversations.close();
  });

  it.skipIf(kind !== "postgres")("server restart: pending messages submitted to a stopped server run after it starts", async () => {
    const s = await setup({ queue: { autoStart: false } });
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "first");
    await s.alice.submit(cid, "second");
    await s.close();
    const g2 = gated({ autoRelease: () => true });
    const { app } = await testApp({ projects: [s.p], storage: createPostgresStorage(url!).storage, providerFor: () => g2.provider });
    await app.ready();
    const alice = api(app, s.pid, { "x-chatbot-user": "alice" });
    await until(async () => settled(await alice.snapshot(cid)) && g2.calls.length === 2, "both after restart");
    expect(g2.calls.map((c) => c.query)).toEqual(["first", "second"]);
    await app.close();
  });

  it("reconnecting the event stream resynchronizes from a snapshot without a second generation", async () => {
    const s = await setup();
    const base = await s.app.listen({ port: 0, host: "127.0.0.1" }).then(() => `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`);
    const cid = await s.alice.newConversation();
    await s.alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    const open = async () => {
      const ac = new AbortController();
      const res = await fetch(`${base}/v1/projects/${s.pid}/conversations/${cid}/events`, { headers: { "x-chatbot-user": "alice" }, signal: ac.signal });
      const events: { event: string; data: any }[] = [];
      const parser = new SSEParser((event, data) => events.push({ event, data: JSON.parse(data) }));
      const reader = res.body!.getReader();
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.push(new TextDecoder().decode(value));
          }
        } catch {
          /* aborted */
        }
      })();
      return { events, close: () => ac.abort() };
    };
    const first = await open();
    await until(() => first.events.some((e) => e.event === "snapshot"), "first snapshot");
    expect(first.events.find((e) => e.event === "snapshot")!.data.active.text).toBe("answer(A) part1 ");
    first.close(); // a network drop: not a Stop
    await sleep(100);
    const second = await open();
    await until(() => second.events.some((e) => e.event === "snapshot"), "second snapshot");
    expect(second.events[0].data.active.text).toBe("answer(A) part1 ");
    s.g.calls[0].release();
    await until(() => second.events.some((e) => e.event === "run.finished"), "finish");
    const tokens = second.events.filter((e) => e.event === "run.token").map((e) => e.data);
    expect(tokens).toEqual([expect.objectContaining({ offset: "answer(A) part1 ".length, delta: "part2" })]);
    expect(s.g.calls).toHaveLength(1);
    expect((await s.alice.messages(cid)).at(-1)).toMatchObject({ content: "answer(A) part1 part2", status: "complete" });
    second.close();
    await s.close();
  });

  it("graceful shutdown ends open event streams promptly, also with a stream request in flight", async () => {
    const s = await setup();
    const base = await s.app.listen({ port: 0, host: "127.0.0.1" }).then(() => `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`);
    const cid = await s.alice.newConversation();
    const stream = () =>
      fetch(`${base}/v1/projects/${s.pid}/conversations/${cid}/events`, { headers: { "x-chatbot-user": "alice" } })
        .then(async (r) => {
          await r.text(); // resolves only when the server ends the stream
          return "ended";
        })
        .catch(() => "ended");
    const first = stream();
    await sleep(150);
    const late = stream(); // in flight when close() starts (refused with 503 or ended)
    const t0 = Date.now();
    await s.app.close();
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(await Promise.all([first, late])).toEqual(["ended", "ended"]);
    await s.close(); // closing again is harmless; it also closes the storage
  });

  it("single-request routes run through the same queue and refuse a paused conversation", async () => {
    const s = await setup({ autoRelease: () => true });
    const r = await s.app.inject({ method: "POST", url: `/v1/projects/${s.pid}/chat`, payload: { message: "hello" }, headers: { "x-chatbot-user": "alice" } });
    expect(r.statusCode).toBe(200);
    const cid = r.json().conversationId;
    expect(r.json().message.content).toBe("answer(hello) part1 part2");
    await s.alice.stop(cid);
    const paused = await s.app.inject({ method: "POST", url: `/v1/projects/${s.pid}/chat`, payload: { message: "again", conversationId: cid }, headers: { "x-chatbot-user": "alice" } });
    expect([paused.statusCode, paused.json().error.code]).toEqual([409, "conversation_paused"]);
    await s.close();
  });
});

// --- security (verified identities) ----------------------------------------------------------------------------------
describe.each(STORES)("message queue security (%s store)", (kind, makeStorage) => {
  let key: TestKey;
  const MARKER = "QUEUE-REVOKED-7731";
  beforeAll(async () => {
    key = await makeKey("queue-1");
    process.env.TEST_QUEUE_PUBKEY = key.spki;
  });

  async function setup(opts: { clockToleranceSeconds?: number } = {}) {
    const pid = `qsec-${randomUUID().slice(0, 8)}`;
    const base = secureProject("TEST_QUEUE_PUBKEY", { id: pid });
    const p: ProjectConfig = { ...base, auth: { ...base.auth, jwt: { ...(base.auth as { jwt: object }).jwt, clockToleranceSeconds: opts.clockToleranceSeconds ?? 0 } } as ProjectConfig["auth"] };
    const g = gated();
    const storage = makeStorage();
    const { app } = await testApp({ projects: [p], storage, providerFor: () => g.provider });
    await app.ready();
    const tok = (user: keyof typeof USERS, expiresIn = 300) => signToken({ key, ...USERS[user], projects: [pid], expiresIn });
    const as = async (user: keyof typeof USERS) => api(app, pid, bearer(await tok(user)));
    const close = async () => {
      g.calls.forEach((c) => c.release());
      await app.close();
      if (kind === "postgres") await storage.conversations.close();
    };
    return { app, pid, g, storage, tok, as, close };
  }

  it("another user or tenant can neither see nor change a queue (404, as if it did not exist)", async () => {
    const s = await setup();
    const alice = await s.as("alice");
    const cid = await alice.newConversation();
    await alice.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    const b = (await alice.submit(cid, "B")).body.item;
    for (const intruder of [await s.as("bob"), await s.as("mallory")]) {
      const attempts = [
        await intruder.raw("GET", `/conversations/${cid}/queue`),
        await intruder.submit(cid, "injected"),
        await intruder.edit(cid, b.id, "hijacked", b.version),
        await intruder.remove(cid, b.id, b.version),
        await intruder.clear(cid),
        await intruder.stop(cid),
        await intruder.resume(cid),
        await intruder.retry(cid, b.id, b.version),
        await intruder.skip(cid, b.id, b.version),
        await intruder.raw("GET", `/conversations/${cid}/events`),
      ];
      expect(attempts.map((r) => r.status)).toEqual(Array(attempts.length).fill(404));
    }
    const snap = await alice.snapshot(cid);
    expect(snap.state).toBe("running");
    expect(snap.pending.map((i) => [i.content, i.version])).toEqual([["B", b.version]]);
    await s.close();
  });

  it("switching account does not transfer queued work: another user's item id is unknown in your own conversation", async () => {
    const s = await setup();
    const alice = await s.as("alice");
    const bob = await s.as("bob");
    const ca = await alice.newConversation();
    await alice.submit(ca, "A");
    await until(() => s.g.calls.length === 1, "A");
    const b = (await alice.submit(ca, "B")).body.item;
    const cb = await bob.newConversation();
    expect((await bob.edit(cb, b.id, "mine now", b.version)).status).toBe(404);
    expect((await bob.remove(cb, b.id, b.version)).status).toBe(404);
    expect((await bob.snapshot(cb)).pending).toEqual([]);
    await s.close();
  });

  it("access revoked while a message waits: it runs with CURRENT permissions (the revoked source never reaches the model)", async () => {
    const s = await setup();
    const alice = await s.as("alice");
    const bob = await s.as("bob");
    const doc = (await alice.raw("POST", "/documents", { sourceId: "budget", title: "Budget memo", text: `Budget memo. The reserve code is ${MARKER}.` })).body;
    await alice.raw("PATCH", `/documents/${doc.id}/access`, { visibility: "restricted", users: ["bob"] });
    // positive control: while shared, the memo reaches the model
    const control = await bob.newConversation();
    await bob.submit(control, "What does the budget memo say?");
    await until(() => s.g.calls.length === 1, "control");
    expect(s.g.calls[0].payload).toContain(MARKER);
    s.g.calls[0].release();

    const cid = await bob.newConversation();
    await bob.submit(cid, "hello");
    await until(() => s.g.calls.length === 2, "A");
    await bob.submit(cid, "What does the budget memo say?");
    await alice.raw("PATCH", `/documents/${doc.id}/access`, { visibility: "private" }); // revoked while B waits
    s.g.calls[1].release();
    await until(() => s.g.calls.length === 3, "B");
    expect(s.g.calls[2].query).toBe("What does the budget memo say?");
    expect(s.g.calls[2].payload).not.toContain(MARKER);
    await s.close();
  });

  it("expired authorization pauses the queue before the next item; Resume needs a valid sign-in", async () => {
    const s = await setup();
    const short = api(s.app, s.pid, bearer(await s.tok("bob", 2)));
    const cid = await short.newConversation();
    await short.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    await short.submit(cid, "B");
    await sleep(2_300); // the token expires while A is still answering
    s.g.calls[0].release(); // A was authorized when it started, so it completes
    const owner = { tenantId: "acme", projectId: s.pid, subject: "bob" };
    const paused = await until(async () => {
      const x = await s.storage.queue.snapshot(owner, cid, { maxPending: 10 });
      return x.state === "paused" && x;
    }, "auth pause");
    expect(paused.pauseReason).toBe("auth_required");
    expect(paused.pending.map((i) => i.content)).toEqual(["B"]);
    expect(s.g.calls).toHaveLength(1);
    expect((await short.resume(cid)).status).toBe(401); // the expired token cannot resume
    const fresh = await s.as("bob");
    expect((await fresh.snapshot(cid)).state).toBe("paused"); // signing in again does not resume by itself
    await sleep(150);
    expect(s.g.calls).toHaveLength(1);
    await fresh.resume(cid); // explicit action with a valid sign-in
    await until(() => s.g.calls.length === 2, "B after Resume");
    expect(s.g.calls[1].query).toBe("B");
    await s.close();
  });

  it("a token inside the JWT clock tolerance but past exp can read, but cannot submit, resume, retry or skip", async () => {
    const s = await setup({ clockToleranceSeconds: 30 });
    const fresh = await s.as("bob");
    const cid = await fresh.newConversation();
    await fresh.submit(cid, "A");
    await until(() => s.g.calls.length === 1, "A");
    const b = (await fresh.submit(cid, "B")).body.item;
    await fresh.stop(cid);
    const late = api(s.app, s.pid, bearer(await s.tok("bob", 1)));
    await sleep(1_300); // expired, but still inside the 30 s tolerance of the JWT check
    expect((await late.raw("GET", `/conversations/${cid}/queue`)).status).toBe(200);
    const refused = [await late.submit(cid, "C"), await late.resume(cid), await late.retry(cid, b.id, b.version), await late.skip(cid, b.id, b.version)];
    expect(refused.map((r) => [r.status, r.body.error.code])).toEqual(Array(4).fill([401, "token_expired"]));
    const snap = await fresh.snapshot(cid);
    expect([snap.state, snap.pauseReason, snap.pending.map((i) => i.content)]).toEqual(["paused", "stopped", ["B"]]);
    await s.close();
  });

  it("no access token and no assembled prompt or retrieved evidence is stored with queue records", async () => {
    const s = await setup();
    const token = await s.tok("alice");
    const alice = api(s.app, s.pid, bearer(token));
    await alice.raw("POST", "/documents", { sourceId: "s", title: "Secret plan", text: `Secret plan. ${MARKER}.` });
    const cid = await alice.newConversation();
    await alice.submit(cid, "What is the secret plan?", randomUUID(), { context: { path: "/plans" } });
    await until(() => s.g.calls.length === 1, "A");
    expect(s.g.calls[0].payload).toContain(MARKER); // the evidence did reach the model...
    s.g.calls[0].release();
    await until(async () => settled(await alice.snapshot(cid)), "settle");
    let records: string;
    if (kind === "postgres") {
      const pg = (await import("pg")).default;
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      const rows = [];
      for (const t of ["conversation_queues", "queue_items", "queue_runs"]) rows.push(await c.query(`SELECT row_to_json(t) AS r FROM ${t} t WHERE conversation_id = $1`, [cid]));
      records = JSON.stringify(rows.map((r) => r.rows));
      await c.end();
    } else {
      const q = s.storage.queue as unknown as { queues: Map<string, unknown>; items: Map<string, unknown>; runs: Map<string, unknown> };
      records = JSON.stringify([[...q.queues.values()], [...q.items.values()], [...q.runs.values()]]);
    }
    expect(records).toContain("What is the secret plan?"); // ...but the queue keeps only the user's own text
    expect(records).not.toContain(MARKER);
    expect(records).not.toContain(token);
    expect(records).not.toContain(token.split(".")[2]);
    expect(records).not.toMatch(/CONTEXT:|Bearer/);
    await s.close();
  });
});
