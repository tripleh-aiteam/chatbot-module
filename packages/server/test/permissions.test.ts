/**
 * Document permissions, end to end through the API with real signed tokens, and directly against the knowledge stores
 * (memory always; PostgreSQL when TEST_DATABASE_URL is set) so vector and keyword retrieval are checked separately.
 *
 * Model-bound payloads are captured with a deterministic recording provider: the assertions check that unauthorised
 * markers never reach the model, not only that the final answer hides them.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { Reader } from "../src/auth/permissions.js";
import type { KnowledgeStore, WriteTarget } from "../src/rag/types.js";
import { MemoryKnowledgeStore } from "../src/storage/memory.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import { USERS, bearer, makeKey, secureProject, signToken, type TestKey } from "./auth-helpers.js";
import { recordingProvider, streamChat, testApp } from "./helpers.js";

let key: TestKey;
const tokens: Record<string, Record<string, string>> = {};

beforeAll(async () => {
  key = await makeKey("perm-1");
  process.env.TEST_PERM_PUBKEY = key.spki;
  for (const [name, u] of Object.entries(USERS)) tokens[name] = bearer(await signToken({ key, ...u }));
});

const ALICE_MARKER = "ALICE-PRIVATE-MARKER-7731";

async function setup() {
  const rec = recordingProvider([{ type: "text", delta: "ok" }]);
  const { app } = await testApp({ projects: [secureProject("TEST_PERM_PUBKEY")], providerFor: () => rec.provider });
  const post = (who: string, payload: object) => app.inject({ method: "POST", url: "/v1/projects/secure/documents", payload, headers: tokens[who] });
  const search = async (who: string, query: string) => (await app.inject({ method: "POST", url: "/v1/projects/secure/search", payload: { query }, headers: tokens[who] })).json().results as { sourceId: string; title: string; snippet: string; documentId?: string }[];
  const open = (who: string, id: string) => app.inject({ url: `/v1/projects/secure/documents/${id}`, headers: tokens[who] });
  const access = (who: string, id: string, payload: object) => app.inject({ method: "PATCH", url: `/v1/projects/secure/documents/${id}/access`, payload, headers: tokens[who] });
  const del = (who: string, id: string) => app.inject({ method: "DELETE", url: `/v1/projects/secure/documents/${id}`, headers: tokens[who] });
  const list = async (who: string) => (await app.inject({ url: "/v1/projects/secure/documents", headers: tokens[who] })).json().documents as { id: string; title: string }[];
  const alice = (await post("alice", { sourceId: "plan", title: "Alice project plan", text: `Quarterly plan. ${ALICE_MARKER}. The rollout starts in May.` })).json();
  return { app, rec, post, search, open, access, del, list, alice };
}

describe("document permissions through the API", () => {
  it("new documents are owner-private; Alice can search and open hers", async () => {
    const t = await setup();
    expect(t.alice).toMatchObject({ visibility: "private", owned: true, canManage: true, sourceId: "plan" });
    expect((await t.search("alice", "quarterly plan rollout"))[0].title).toBe("Alice project plan");
    const opened = await t.open("alice", t.alice.id);
    expect(opened.statusCode).toBe(200);
    expect(opened.json().preview).toContain(ALICE_MARKER);
  });

  it("Bob cannot search, cite, preview, list, re-share, delete or overwrite Alice's document", async () => {
    const t = await setup();
    expect(JSON.stringify(await t.search("bob", `quarterly plan rollout ${ALICE_MARKER}`))).not.toContain(ALICE_MARKER);
    expect((await t.open("bob", t.alice.id)).statusCode).toBe(404);
    expect((await t.access("bob", t.alice.id, { visibility: "project" })).statusCode).toBe(404);
    expect((await t.del("bob", t.alice.id)).statusCode).toBe(404);
    expect((await t.list("bob")).map((d) => d.id)).not.toContain(t.alice.id);
    // same source id from Bob creates Bob's own document; Alice's is untouched
    const bobs = (await t.post("bob", { sourceId: "plan", title: "Bob plan", text: "Bob's version of the plan." })).json();
    expect(bobs.id).not.toBe(t.alice.id);
    expect((await t.open("alice", t.alice.id)).json().preview).toContain(ALICE_MARKER);
    // and the model never receives Alice's text when Bob asks
    await streamChat(t.app, "secure", { message: `What is in the quarterly plan? ${"rollout"}` }, tokens.bob);
    expect(t.rec.payload()).not.toContain(ALICE_MARKER);
  });

  it("project-wide sharing needs the publish role; client-sent roles are ignored", async () => {
    const t = await setup();
    const denied = await t.post("alice", { title: "Wide", text: "x", visibility: "project", roles: ["admin"] });
    expect(denied.statusCode).toBe(403);
    expect((await t.access("alice", t.alice.id, { visibility: "project" })).statusCode).toBe(403);
    const shared = await t.post("carol", { sourceId: "policy", title: "Travel policy", text: "Book trains for trips under 300 km." , visibility: "project" });
    expect(shared.statusCode).toBe(201);
    expect((await t.search("bob", "travel policy trains"))[0].title).toBe("Travel policy");
    expect((await t.open("bob", shared.json().id)).statusCode).toBe(200);
    // Bob may read it but not manage it; carol (admin, owner) may
    expect((await t.del("bob", shared.json().id)).statusCode).toBe(403);
    // a user without an ingest role cannot add documents
    expect((await t.post("reader", { title: "x", text: "y" })).statusCode).toBe(403);
  });

  it("restricted sharing with users and groups works, and revocation takes effect immediately", async () => {
    const t = await setup();
    expect((await t.access("alice", t.alice.id, { visibility: "restricted", users: ["bob"] })).statusCode).toBe(200);
    expect(JSON.stringify(await t.search("bob", "quarterly plan rollout"))).toContain(ALICE_MARKER);
    expect((await t.open("bob", t.alice.id)).statusCode).toBe(200);
    expect((await t.access("alice", t.alice.id, { visibility: "private" })).statusCode).toBe(200);
    expect(JSON.stringify(await t.search("bob", "quarterly plan rollout"))).not.toContain(ALICE_MARKER);
    expect((await t.open("bob", t.alice.id)).statusCode).toBe(404);
    // group grant: bob is in team-nova
    await t.access("alice", t.alice.id, { visibility: "restricted", groups: ["team-nova"] });
    expect((await t.open("bob", t.alice.id)).statusCode).toBe(200);
    expect((await t.open("carol", t.alice.id)).statusCode).toBe(404); // team-orion, not granted
  });

  it("another tenant cannot reach matching ids, source ids or text", async () => {
    const t = await setup();
    await t.access("alice", t.alice.id, { visibility: "restricted", groups: ["team-nova"] }); // mallory is also "team-nova", other tenant
    expect((await t.open("mallory", t.alice.id)).statusCode).toBe(404);
    expect(JSON.stringify(await t.search("mallory", `quarterly plan rollout ${ALICE_MARKER}`))).not.toContain(ALICE_MARKER);
    const theirs = (await t.post("mallory", { sourceId: "plan", title: "Globex plan", text: "Globex text.", visibility: "project" })).json();
    expect(theirs.id).not.toBe(t.alice.id);
    expect((await t.open("bob", theirs.id)).statusCode).toBe(404);
  });

  it("browser document management needs allowBrowserIngest, and identity either way", async () => {
    const t = await setup();
    const { app } = await testApp({ projects: [secureProject("TEST_PERM_PUBKEY", { allowBrowserIngest: false })] });
    const res = await app.inject({ method: "POST", url: "/v1/projects/secure/documents", payload: { title: "t", text: "x" }, headers: { ...tokens.alice, origin: "http://127.0.0.1:4310" } });
    expect(res.statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/v1/projects/secure/documents", payload: { title: "t", text: "x" } })).statusCode).toBe(401);
  });
});

// --- store-level parity: the same rules in memory and PostgreSQL, for vector-only and keyword-only matches -----------

const storeKinds: [string, () => { store: KnowledgeStore; close: () => Promise<void> } | null][] = [
  ["memory", () => ({ store: new MemoryKnowledgeStore(), close: async () => {} })],
  [
    "postgres",
    () => {
      if (!process.env.TEST_DATABASE_URL) return null;
      const { storage } = createPostgresStorage(process.env.TEST_DATABASE_URL);
      return { store: storage.knowledge, close: () => storage.conversations.close() };
    },
  ],
];

const unit = (i: number, dims = 8) => Array.from({ length: dims }, (_, j) => (j === i ? 1 : 0));

for (const [kind, make] of storeKinds) {
  const s = make();
  describe.skipIf(!s)(`${kind} store enforces permissions before ranking`, () => {
    const projectId = `perm-${randomUUID().slice(0, 8)}`;
    const target = (owner: string, tenantId = "acme"): WriteTarget => ({ tenantId, projectId, namespace: `user:${owner}`, ownerSubject: owner });
    const reader = (subject: string, tenantId = "acme", groups: string[] = []): Reader => ({ tenantId, projectId, subject, groups });
    const PRIVATE = { visibility: "private" as const, grantUsers: [], grantGroups: [] };
    let aliceDoc = "";

    beforeAll(async () => {
      const st = s!.store;
      // Alice's secret: vector e0, words "zebra quartz"
      aliceDoc = (await st.upsertDocument(target("alice"), { sourceId: "a1", title: "Alice secret", text: "zebra quartz" }, PRIVATE, [{ content: "zebra quartz ALICE-STORE-MARKER" }], [unit(0)], "m")).documentId;
      // many more of Alice's private docs ranking above Bob's on the same vector, to prove filtering happens before top-k
      for (let i = 0; i < 25; i++) await st.upsertDocument(target("alice"), { sourceId: `a-extra-${i}`, title: `Alice extra ${i}`, text: "x" }, PRIVATE, [{ content: `alpha bravo ALICE-STORE-MARKER ${i}` }], [unit(1)], "m");
      await st.upsertDocument(target("bob"), { sourceId: "b1", title: "Bob note", text: "alpha bravo" }, PRIVATE, [{ content: "alpha bravo bob text" }], [[0, 0.6, 0.8, 0, 0, 0, 0, 0]], "m");
      // same tenant/project, other tenant, unclassified
      await st.upsertDocument(target("mallory", "globex"), { sourceId: "a1", title: "Globex", text: "zebra" }, { visibility: "project", grantUsers: [], grantGroups: [] }, [{ content: "zebra quartz globex" }], [unit(0)], "m");
      const legacy = await st.upsertDocument(target("alice"), { sourceId: "legacy", title: "Legacy", text: "zebra" }, PRIVATE, [{ content: "zebra quartz legacy" }], [unit(0)], "m");
      await st.setAccess("acme", projectId, legacy.documentId, { visibility: "unclassified", grantUsers: [], grantGroups: [] });
    });

    it("vector-only match: Bob gets nothing of Alice's; Alice gets hers", async () => {
      const bob = await s!.store.search(reader("bob"), "nothing-matches-these-words", unit(0), "m", 5);
      expect(JSON.stringify(bob)).not.toContain("ALICE-STORE-MARKER");
      const alice = await s!.store.search(reader("alice"), "nothing-matches-these-words", unit(0), "m", 5);
      expect(alice[0].documentId).toBe(aliceDoc);
    });

    it("keyword-only match: Bob gets nothing of Alice's", async () => {
      const bob = await s!.store.search(reader("bob"), "zebra quartz", unit(7), "m", 5);
      expect(JSON.stringify(bob)).not.toContain("ALICE-STORE-MARKER");
      const alice = await s!.store.search(reader("alice"), "zebra quartz", unit(7), "m", 5);
      expect(alice.map((h) => h.documentId)).toContain(aliceDoc);
    });

    it("filters before top-k: Bob still finds his own note behind 25 higher-ranked private docs of Alice", async () => {
      const bob = await s!.store.search(reader("bob"), "alpha bravo", unit(1), "m", 1);
      expect(bob).toHaveLength(1);
      expect(bob[0].title).toBe("Bob note");
    });

    it("other tenants and unclassified documents are never returned", async () => {
      const hits = await s!.store.search(reader("alice"), "zebra quartz", unit(0), "m", 10);
      expect(hits.map((h) => h.title)).not.toContain("Globex");
      expect(hits.map((h) => h.title)).not.toContain("Legacy");
      expect(await s!.store.readableDocumentIds(reader("bob"), [aliceDoc])).toEqual(new Set());
      expect(await s!.store.readableDocumentIds(reader("alice"), [aliceDoc])).toEqual(new Set([aliceDoc]));
      expect((await s!.store.listReadable(reader("mallory", "globex"), 100)).map((d) => d.title)).toEqual(["Globex"]);
    });

    it("restricted grants by user and group, then revocation", async () => {
      const st = s!.store;
      await st.setAccess("acme", projectId, aliceDoc, { visibility: "restricted", grantUsers: [], grantGroups: ["team-nova"] });
      expect((await st.readableDocumentIds(reader("bob", "acme", ["team-nova"]), [aliceDoc])).size).toBe(1);
      expect((await st.readableDocumentIds(reader("bob", "globex", ["team-nova"]), [aliceDoc])).size).toBe(0);
      await st.setAccess("acme", projectId, aliceDoc, PRIVATE);
      expect((await st.readableDocumentIds(reader("bob", "acme", ["team-nova"]), [aliceDoc])).size).toBe(0);
      await s!.close();
    });
  });
}
