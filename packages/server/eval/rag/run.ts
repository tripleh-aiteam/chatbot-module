/**
 * RAG evaluation (2.5). Fictional corpus and questions (eval/rag/*.json), the module's real retrieval pipeline.
 *
 *   npm run eval:rag                                   dev set, mock embedder, retrieval metrics only
 *   npm run eval:rag -- --set heldout                  held-out set (report only: never tune against it)
 *   npm run eval:rag -- --embedder ollama:bge-m3       a real local embedding model
 *   npm run eval:rag -- --answers ollama:qwen3.5       also generate answers with a real local model
 *   npm run eval:rag -- --no-followup                  search with the raw message (to measure the follow-up rule)
 *   npm run eval:rag -- --json report.json             write the full per-question report
 *
 * Retrieval metrics and answer metrics are reported separately, and every report names the embedder and the model
 * used, so a mock run is never mistaken for a real-model result.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate, formatReport, loadSet, type EvalOptions } from "./evaluate.js";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const options: EvalOptions = {
  embedder: opt("embedder") ?? "mock",
  answers: opt("answers"),
  topK: Number(opt("top-k") ?? 4),
  followUp: !args.includes("--no-followup"),
  ollamaUrl: process.env.OLLAMA_URL ?? "http://127.0.0.1:11434",
};
const sets = (opt("set") ?? "dev") === "all" ? ["dev", "heldout"] : [opt("set") ?? "dev"];
const corpus = JSON.parse(readFileSync(join(here, "corpus.json"), "utf8"));
const reports = [];
for (const name of sets) {
  const report = await evaluate(corpus, loadSet(join(here, `${name}.json`), name), options);
  console.log(formatReport(report));
  reports.push(report);
}
const out = opt("json");
if (out) writeFileSync(out, JSON.stringify(reports, null, 2));
if (reports.some((r) => r.retrieval.leaks > 0)) {
  console.error("FAIL: a question retrieved a source its user may not read.");
  process.exit(1);
}
