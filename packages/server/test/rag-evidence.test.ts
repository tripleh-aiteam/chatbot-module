/**
 * RAG evidence (2.5): passage locations, full evidence for the model vs short previews, the context budget,
 * follow-up retrieval, citation checking, explicit "nothing found", effective dates and safe reindexing.
 * Memory store, and PostgreSQL in an isolated database (chatbot_rag_test) when TEST_DATABASE_URL is set.
 * Mock or capturing providers only; all documents are fictional.
 */
import { checkCitations, citationMarkers, type Citation, type StreamEvent } from "@triple-h/chatbot/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CUT_MARKER, estimateTokens, planContext } from "../src/context-budget.js";
import { migrate } from "../src/db/migrator.js";
import { MockEmbedder, type Embedder } from "../src/embeddings/index.js";
import type { ProjectConfig } from "../src/projects.js";
import type { ChatProvider, ProviderInput } from "../src/providers/index.js";
import { chunkDocument, EmbedderRegistry } from "../src/rag/index.js";
import { KnowledgeService } from "../src/rag/knowledge.js";
import { retrievalQuery } from "../src/rag/query.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import type { Storage } from "../src/storage/types.js";
import { project, seedShared, streamChat, testApp } from "./helpers.js";

const BASE_URL = process.env.TEST_DATABASE_URL;
let pgUrl: string | undefined;
const pools: pg.Pool[] = [];

beforeAll(async () => {
  if (!BASE_URL) return;
  const name = "chatbot_rag_test";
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

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});

const STORES: [string, () => Storage][] = [["memory", () => createMemoryStorage()]];
if (BASE_URL) {
  STORES.push([
    "postgres",
    () => {
      const { storage, pool } = createPostgresStorage(pgUrl!);
      pools.push(pool);
      return storage;
    },
  ]);
}

/** Records what the model was given and answers with a fixed text. */
function capturing(answer: (input: ProviderInput) => string = () => "Done.") {
  const calls: ProviderInput[] = [];
  const provider: ChatProvider = {
    kind: "capture",
    async *stream(input) {
      calls.push(input);
      yield { type: "text", delta: answer(input) };
    },
  };
  return { calls, provider };
}

const system = (input: ProviderInput) => input.messages[0].content;
const citationsOf = (events: StreamEvent[]) => (events.find((e) => e.event === "citations")?.data as { citations: Citation[] } | undefined)?.citations ?? [];

const GUIDE = [
  "# Kettle care",
  "",
  "## Daily care",
  "",
  "Empty the kettle after use and leave the lid open so it dries.",
  "",
  "## Descaling",
  "",
  "Descale every four weeks in hard-water areas. " + "Use equal parts white vinegar and water, boil once, leave it for one hour, then rinse three times. ".repeat(6),
  "",
  "### Troubleshooting",
  "",
  "Error code E3 means the kettle was switched on while empty.",
].join("\n");

describe("passages know where they are", () => {
  it("sections follow Markdown headings (with the parent) and pages follow form feeds; a passage never spans two", () => {
    const pieces = chunkDocument(GUIDE);
    expect(pieces.map((p) => p.section)).toEqual(["Kettle care › Daily care", "Kettle care › Descaling", "Descaling › Troubleshooting"]);
    expect(pieces.every((p) => p.page === undefined)).toBe(true);
    expect(pieces[1].content).toContain("four weeks");
    expect(pieces[1].content).not.toContain("E3");

    const paged = chunkDocument("Catalogue\n\nKettle K-200: 59,000 won.\fFilter F-10: 9,000 won.\f\fKettle K-300: 89,000 won.");
    expect(paged.map((p) => [p.page, p.content])).toEqual([
      [1, "Catalogue\n\nKettle K-200: 59,000 won."],
      [2, "Filter F-10: 9,000 won."],
      [4, "Kettle K-300: 89,000 won."],
    ]);
  });
});

describe("context budget", () => {
  it("estimates Korean per character and other text per four characters", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcdefgh")).toBe(2);
    expect(estimateTokens("배송 안내")).toBe(5); // 4 Hangul + 1 space (rounded up)
  });

  it("keeps the best passages first, cuts the last one with a marker, then fits history newest first", () => {
    const long = (n: number) => "word ".repeat(n).trim();
    const plan = planContext(
      {
        fixed: ["system", "question"],
        evidence: [{ id: 1, text: long(200) }, { id: 2, text: long(400) }, { id: 3, text: long(50) }],
        attachments: [],
        history: [
          { role: "user", content: long(400) },
          { role: "assistant", content: long(400) },
          { role: "user", content: long(40) },
          { role: "assistant", content: long(40) },
        ],
      },
      { contextWindow: 1_400, answerTokens: 300, evidenceTokens: 600 },
    );
    expect(plan.evidence.map((e) => e.id)).toEqual([1, 2]); // 3 is dropped: no room after 2 is cut
    expect(plan.evidence[1].text.endsWith(CUT_MARKER)).toBe(true);
    expect(plan.report.evidence).toMatchObject({ given: 2, cut: 1, dropped: 1 });
    expect(plan.report.evidence.tokens).toBeLessThanOrEqual(600);
    // the two newest history messages fit, the older (long) ones do not; order is kept
    expect(plan.history.map((h) => h.content.length)).toEqual([long(40).length, long(40).length]);
    expect(plan.report.totalTokens).toBeLessThanOrEqual(1_400 - 300);
  });

  it("refuses a message that cannot fit at all", () => {
    expect(() => planContext({ fixed: ["x".repeat(40_000)], evidence: [], attachments: [], history: [] }, { contextWindow: 2_048, answerTokens: 512, evidenceTokens: 500 })).toThrow(/context window/);
  });
});

describe("follow-up retrieval", () => {
  it("adds the previous user message for short or referring follow-ups only", () => {
    expect(retrievalQuery("How much does it cost?", "Tell me about the K-200 kettle.")).toBe("Tell me about the K-200 kettle.\nHow much does it cost?");
    expect(retrievalQuery("얼마나 걸려요?", "A/S 수리 절차를 알려주세요.")).toBe("A/S 수리 절차를 알려주세요.\n얼마나 걸려요?");
    expect(retrievalQuery("What does the warranty cover for kettles bought last year in Busan?", "Hi")).toBe("What does the warranty cover for kettles bought last year in Busan?");
    expect(retrievalQuery("How much does it cost?")).toBe("How much does it cost?");
  });
});

describe("citation check", () => {
  it("finds markers and lists, ignores links and code, and reports unknown and unused numbers", () => {
    expect(citationMarkers("See [1] and [2, 3][3]. A [link](https://x.invalid) is not one.")).toEqual([1, 2, 3]);
    expect(citationMarkers("Use `arr[0]` or\n```ts\nconst a = b[1];\n```\nthen [4].")).toEqual([4]);
    expect(checkCitations("Returns within 45 days [2]. Members get 60 [5].", [{ index: 1 }, { index: 2 }])).toEqual({ cited: [2], unknown: [5], unused: [1] });
    expect(checkCitations("No sources.", undefined)).toEqual({ cited: [], unknown: [], unused: [] });
  });
});

for (const [mode, makeStorage] of STORES) {
  describe(`evidence in the chat pipeline (${mode})`, () => {
    it("the model gets the FULL passage with its location and effective date; people get a short preview", async () => {
      const storage = makeStorage();
      const cap = capturing((i) => `Descale every four weeks [1]. Also see [9].`);
      const p = project({ id: `rag-${mode}-1` });
      const { app } = await testApp({ projects: [p], storage, providerFor: () => cap.provider });
      await seedShared(storage, p, { sourceId: "guide", title: "Kettle care guide", text: GUIDE, effectiveAt: "2026-01-01" });
      const { events, text } = await streamChat(app, p.id, { message: "How often should I descale?" });
      expect(text).toContain("four weeks");
      const cites = citationsOf(events);
      const descaling = cites.find((c) => c.location?.section === "Kettle care › Descaling")!;
      expect(descaling).toMatchObject({ sourceId: "guide", effectiveAt: "2026-01-01", location: { section: "Kettle care › Descaling" } });
      expect(descaling.snippet.length).toBeLessThanOrEqual(401);
      const prompt = system(cap.calls[0]);
      // the whole passage (longer than the preview) reaches the model, with its header
      expect(prompt).toMatch(new RegExp(`\\[${descaling.index}\\] Kettle care guide \\(Kettle care › Descaling; effective 2026-01-01\\)`));
      expect(prompt).toContain("rinse three times. Use equal parts white vinegar and water, boil once, leave it for one hour, then rinse three times.");
      expect(prompt).toContain("Use only numbers that appear in CONTEXT");
      expect(prompt).toContain("If sources disagree");
      await app.close();
    });

    it("when nothing is found the model is told so, and no citations are sent", async () => {
      const storage = makeStorage();
      const cap = capturing();
      const p = project({ id: `rag-${mode}-2` });
      const { app } = await testApp({ projects: [p], storage, providerFor: () => cap.provider });
      const { events } = await streamChat(app, p.id, { message: "Does Brightleaf sell a toaster?" });
      expect(citationsOf(events)).toEqual([]);
      expect(system(cap.calls[0])).toContain("No knowledge passages matched this message");
      // a project without knowledge does not get that sentence
      const p2 = project({ id: `rag-${mode}-2b`, rag: { kind: "none" } });
      const cap2 = capturing();
      const two = await testApp({ projects: [p2], storage: makeStorage(), providerFor: () => cap2.provider });
      await streamChat(two.app, p2.id, { message: "Hello" });
      expect(system(cap2.calls[0])).not.toContain("No knowledge passages");
      await app.close();
      await two.app.close();
    });

    it("a follow-up is searched together with the previous question; the model still answers the user's own words", async () => {
      const storage = makeStorage();
      const cap = capturing();
      const p = project({ id: `rag-${mode}-3`, rag: { kind: "builtin", topK: 1 } });
      const { app } = await testApp({ projects: [p], storage, providerFor: () => cap.provider });
      await seedShared(storage, p, { sourceId: "k200", title: "Kettle K-200", text: "The K-200 kettle holds 1.7 litres. Price 59,000 won." });
      await seedShared(storage, p, { sourceId: "picnic", title: "Company picnic", text: "The picnic costs nothing; lunch is provided. How much fun it is!" });
      const first = await streamChat(app, p.id, { message: "Tell me about the K-200 kettle." });
      const conversationId = (first.events[0].data as { conversationId: string }).conversationId;
      const second = await streamChat(app, p.id, { message: "How much does it cost?", conversationId });
      expect(citationsOf(second.events).map((c) => c.sourceId)).toEqual(["k200"]);
      expect(cap.calls[1].messages.at(-1)).toEqual({ role: "user", content: "How much does it cost?" });
      // switched off per project: the raw message is searched
      const off = project({ id: `rag-${mode}-3b`, rag: { kind: "builtin", topK: 1 }, retrieval: { followUpQuery: false } });
      const cap2 = capturing();
      const two = await testApp({ projects: [off], storage, providerFor: () => cap2.provider });
      await seedShared(storage, off, { sourceId: "k200", title: "Kettle K-200", text: "The K-200 kettle holds 1.7 litres. Price 59,000 won." });
      await seedShared(storage, off, { sourceId: "picnic", title: "Company picnic", text: "The picnic costs nothing; lunch is provided. How much fun it is!" });
      const a = await streamChat(two.app, off.id, { message: "Tell me about the K-200 kettle." });
      const cid = (a.events[0].data as { conversationId: string }).conversationId;
      const b = await streamChat(two.app, off.id, { message: "How much does it cost?", conversationId: cid });
      expect(citationsOf(b.events).map((c) => c.sourceId)).toEqual(["picnic"]);
      await app.close();
      await two.app.close();
    });

    it("a small context window drops older history and lower-ranked passages; citations match what the model got", async () => {
      const storage = makeStorage();
      const cap = capturing();
      const p = project({ id: `rag-${mode}-4`, rag: { kind: "builtin", topK: 4 }, context: { window: 1_200, answerTokens: 200, evidenceTokens: 260 } });
      const { app } = await testApp({ projects: [p], storage, providerFor: () => cap.provider });
      for (let i = 1; i <= 4; i++) {
        await seedShared(storage, p, { sourceId: `policy-${i}`, title: `Policy part ${i}`, text: `Refund policy part ${i}. ` + "Refunds follow the standard process described here. ".repeat(12) });
      }
      let conversationId: string | undefined;
      for (const q of ["First question about something else entirely. " + "padding ".repeat(150), "Second question. " + "padding ".repeat(150)]) {
        const r = await streamChat(app, p.id, { message: q, conversationId, useKnowledge: false });
        conversationId = (r.events[0].data as { conversationId: string }).conversationId;
      }
      const { events } = await streamChat(app, p.id, { message: "What is the refund policy?", conversationId });
      const cites = citationsOf(events);
      const last = cap.calls.at(-1)!;
      expect(cites.length).toBeGreaterThan(0);
      expect(cites.length).toBeLessThan(4);
      expect(cites.map((c) => c.index)).toEqual(cites.map((_, i) => i + 1));
      for (const c of cites) expect(system(last)).toContain(`[${c.index}] ${c.title}`);
      expect(system(last)).not.toContain(`[${cites.length + 1}] `);
      // the long earlier turns do not all fit
      expect(last.messages.length).toBeLessThan(1 + 4 + 1);
      await app.close();
    });

    it("rejects an invalid effective date", async () => {
      const p = project({ id: `rag-${mode}-5` });
      const { app } = await testApp({ projects: [p], storage: makeStorage() });
      const bad = await app.inject({ method: "POST", url: `/v1/projects/${p.id}/documents`, payload: { title: "T", text: "x", effectiveAt: "2026-02-30" } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe("invalid_effective_at");
      const ok = await app.inject({ method: "POST", url: `/v1/projects/${p.id}/documents`, payload: { title: "T", text: "x", effectiveAt: "2026-02-28" } });
      expect(ok.statusCode).toBe(201);
      await app.close();
    });

    it("a message that cannot fit the context window fails with input_too_large; the model is not called", async () => {
      const cap = capturing();
      const p = project({ id: `rag-${mode}-6`, context: { window: 1_024, answerTokens: 512 } });
      const { app } = await testApp({ projects: [p], storage: makeStorage(), providerFor: () => cap.provider });
      const { events } = await streamChat(app, p.id, { message: "가".repeat(1_000) });
      const err = events.find((e) => e.event === "error")?.data as { code: string } | undefined;
      expect(err?.code).toBe("input_too_large");
      expect(cap.calls).toHaveLength(0);
      await app.close();
    });
  });

  describe(`reindexing (${mode})`, () => {
    it("rebuilds every document from its stored text, keeps access, and isolates a failing document", async () => {
      const storage = makeStorage();
      const p: ProjectConfig = project({ id: `rag-${mode}-reindex` });
      const tenant = "demo";
      const k = new KnowledgeService(storage.knowledge);
      await seedShared(storage, p, { sourceId: "ok-1", title: "Warranty", text: "Kettles carry a two-year warranty." });
      await seedShared(storage, p, { sourceId: "boom", title: "Shipping", text: "FAIL-THIS-ONE shipping takes two days." });
      const priv = await k.ingestAs(p, { tenantId: tenant, projectId: p.id, namespace: "user:alice", ownerSubject: "alice" }, { sourceId: "notes", title: "Alice notes", text: "private zebra notes" }, null);

      // a new embedding space that fails on one document
      const failing: Embedder = {
        id: "mock-hash-64",
        async embed(texts) {
          if (texts.some((t) => t.includes("FAIL-THIS-ONE"))) throw Object.assign(new Error("model rejected the input FAIL-THIS-ONE"), { code: "embedding_failed" });
          return new MockEmbedder(64).embed(texts);
        },
      };
      const registry = new EmbedderRegistry();
      (registry as unknown as { embedders: Map<string, Embedder> }).embedders.set(p.id, failing);
      const seen: string[] = [];
      const report = await new KnowledgeService(storage.knowledge, registry).reindex(p, tenant, { batch: 2, onProgress: (i) => seen.push(`${i.sourceId}:${i.result}`) });
      expect(report).toMatchObject({ reindexed: 2, needsIngest: [], failed: [{ sourceId: "boom", code: "embedding_failed" }] });
      expect(seen.sort()).toEqual(["boom:failed", "notes:reindexed", "ok-1:reindexed"]);
      expect(JSON.stringify(report)).not.toContain("FAIL-THIS-ONE");

      // reindexed documents are found in the new space; access is unchanged (the private notes stay Alice's)
      const [v] = await new MockEmbedder(64).embed(["private zebra notes"]);
      const asBob = await storage.knowledge.search({ tenantId: tenant, projectId: p.id, subject: "bob", groups: [] }, "zebra notes", v, "mock-hash-64", 5);
      expect(asBob.map((h) => h.sourceId)).not.toContain("notes");
      const asAlice = await storage.knowledge.search({ tenantId: tenant, projectId: p.id, subject: "alice", groups: [] }, "zebra notes", v, "mock-hash-64", 5);
      expect(asAlice.map((h) => h.documentId)).toContain(priv.documentId);
      // the failed document still has its old passages (old space): nothing was half-written
      const [old] = await new MockEmbedder(256).embed(["shipping takes two days"]);
      const still = await storage.knowledge.search({ tenantId: tenant, projectId: p.id, subject: "bob", groups: [] }, "shipping two days", old, "mock-hash-256", 5);
      expect(still.map((h) => h.sourceId)).toContain("boom");
    });

    if (mode === "postgres") {
      it("documents ingested before 2.5 (no stored text) are reported, never rebuilt from passages", async () => {
        const storage = makeStorage();
        const p = project({ id: "rag-postgres-legacy" });
        await seedShared(storage, p, { sourceId: "old", title: "Old doc", text: "written before 2.5" });
        const pool = new pg.Pool({ connectionString: pgUrl, max: 1 });
        pools.push(pool);
        await pool.query("UPDATE documents SET body = NULL WHERE project_id = $1 AND source_id = 'old'", [p.id]);
        const report = await new KnowledgeService(storage.knowledge).reindex(p, "demo");
        expect(report).toMatchObject({ reindexed: 0, needsIngest: ["old"], failed: [] });
      });
    }
  });
}
