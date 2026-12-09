/**
 * The RAG evaluation set (eval/rag) as a regression test, with the mock embedder (no model). Thresholds are the
 * measured dev-set results at the time they were set (2.5.0: hit@1 15/16, location 3/4); they may only go up.
 * The held-out set is checked for permission leaks only: its quality numbers are reported by `npm run eval:rag`, never
 * tuned against.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluate, loadSet, type Corpus } from "../eval/rag/evaluate.js";
import { keywordTerms } from "../src/rag/query.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../eval/rag");
const corpus = JSON.parse(readFileSync(path.join(dir, "corpus.json"), "utf8")) as Corpus;
const base = { embedder: "mock", topK: 1, followUp: true, ollamaUrl: "http://127.0.0.1:0" };

describe("RAG evaluation set (mock embedder)", () => {
  it("dev set: top-1 retrieval meets the recorded baseline, locations are right, and nothing leaks", async () => {
    const r = await evaluate(corpus, loadSet(path.join(dir, "dev.json"), "dev"), base);
    expect(r.ingestFailures).toEqual([]);
    expect(r.retrieval.leaks).toBe(0);
    expect(r.retrieval.answerable).toBe(16);
    expect(Math.round(r.retrieval.hitAtK * 16)).toBeGreaterThanOrEqual(15);
    expect(r.retrieval.locationCorrect).toBeGreaterThanOrEqual(3);
    expect(r.retrieval.byKind.followup).toEqual({ n: 2, hit: 2 });
  });

  it("the follow-up rule is what finds the follow-up questions' sources", async () => {
    const r = await evaluate(corpus, loadSet(path.join(dir, "dev.json"), "dev"), { ...base, followUp: false });
    expect(r.retrieval.byKind.followup.hit).toBeLessThan(2);
  });

  it("held-out set and every permission question: no passage from a source the user may not read", async () => {
    for (const [name, k] of [["dev", 4], ["heldout", 4], ["heldout", 1]] as const) {
      const r = await evaluate(corpus, loadSet(path.join(dir, `${name}.json`), name), { ...base, topK: k });
      expect(r.retrieval.leaks).toBe(0);
      for (const q of r.results.filter((x) => x.kind === "permission")) expect(q.leaked).toEqual([]);
    }
  });

  it("keyword search ignores stop words unless nothing else is left", () => {
    expect(keywordTerms("How long is the warranty on a kettle?")).toEqual(["long", "warranty", "kettle"]);
    expect(keywordTerms("What is it?")).toEqual(["what", "is", "it"]);
    expect(keywordTerms("제주도 배송은 며칠 걸리나요?")).toEqual(["제주도", "배송은", "며칠", "걸리나요"]);
  });
});
