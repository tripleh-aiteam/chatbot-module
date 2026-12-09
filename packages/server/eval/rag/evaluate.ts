/**
 * The RAG evaluation itself (2.5): loads the fictional corpus into an in-memory store and runs every question through
 * the module's real pipeline (ChatService.prepare: follow-up query, permission-filtered retrieval, context budget).
 * Optionally generates answers with a real local model and checks them.
 *
 * Retrieval metrics (per answerable question):
 *   hit@k   at least one expected source is among the passages given to the model
 *   recall  share of the expected sources that were given
 *   MRR     1 / rank of the first expected source (0 when none)
 *   location  the expected page or section is among the given passages (questions with `location`)
 *   leaks   passages from a source the asking user may NOT read (must always be 0)
 * Answer metrics (only with --answers; a real model):
 *   correct      the answer contains one of the expected phrases
 *   abstained    for unanswerable and permission questions: the answer says it could not find the information
 *   cites expected  the answer cites (with a valid number) a passage from an expected source
 *   unknown citations  answers citing numbers that were not given (should be 0)
 */
import { readFileSync } from "node:fs";
import type { FastifyBaseLogger } from "fastify";
import type { Principal } from "../../src/auth/types.js";
import { ChatService, type PreparedTurn } from "../../src/chat-service.js";
import type { ProjectConfig } from "../../src/projects.js";
import { createProvider, type ChatProvider } from "../../src/providers/index.js";
import { BuiltinRetriever, EmbedderRegistry, HttpRetriever } from "../../src/rag/index.js";
import { KnowledgeService } from "../../src/rag/knowledge.js";
import { createMemoryStorage } from "../../src/storage/memory.js";
import type { StoredMessage } from "../../src/storage/types.js";

export interface CorpusDoc {
  sourceId: string;
  title: string;
  text: string;
  effectiveAt?: string;
  access: { visibility: "project" | "restricted" | "private"; groups?: string[]; users?: string[]; owner?: string };
}
export interface Corpus {
  documents: CorpusDoc[];
  users: Record<string, { groups: string[] }>;
}
export interface Question {
  id: string;
  kind: "answerable" | "unanswerable" | "permission" | "conflict" | "followup";
  user: string;
  lang: "en" | "ko";
  question: string;
  previous?: string;
  expect: string[];
  alsoRelevant?: string[];
  forbidden?: string[];
  location?: { sourceId: string; page?: number; section?: string };
  answer?: { anyOf?: string[]; abstain?: boolean };
}
export interface QuestionSet {
  name: string;
  questions: Question[];
}
export interface EvalOptions {
  /** "mock" or "ollama:<model>". */
  embedder: string;
  /** "ollama:<model>" to generate and check answers; absent = retrieval only. */
  answers?: string;
  topK: number;
  followUp: boolean;
  ollamaUrl: string;
}

export interface QuestionResult {
  id: string;
  kind: Question["kind"];
  lang: string;
  query: string;
  given: string[];
  hit?: boolean;
  recall?: number;
  rr?: number;
  location?: boolean;
  leaked: string[];
  answer?: { text: string; correct?: boolean; abstained?: boolean; citesExpected?: boolean; unknownCitations: number[]; error?: string };
}

export interface EvalReport {
  set: string;
  embedder: string;
  answerModel: string | null;
  topK: number;
  followUp: boolean;
  questions: number;
  /** Documents the embedding service could not embed (left out of the store). */
  ingestFailures: { sourceId: string; code: string }[];
  retrieval: {
    answerable: number;
    hitAtK: number;
    recall: number;
    mrr: number;
    locationChecked: number;
    locationCorrect: number;
    leaks: number;
    byKind: Record<string, { n: number; hit: number }>;
  };
  answers: null | {
    checked: number;
    correct: number;
    abstainChecked: number;
    abstained: number;
    citedExpected: number;
    unknownCitationAnswers: number;
    errors: number;
  };
  results: QuestionResult[];
}

/** Phrases that mean "I could not find it" (English and Korean). */
const ABSTAIN = /(could ?n[o']t find|can ?n[o']t find|cannot find|not find|no information|not (?:in|included in|mentioned in|covered (?:by|in)|available in) the (?:provided |given )?(?:context|documents?|sources?|knowledge)|do(?:es)? not (?:contain|mention|include|say)|don't have|do not have|not able to find|unable to find|no (?:relevant )?(?:sources?|documents?|passages?)|찾을 수 없|찾지 못|확인할 수 없|정보가 없|나와 있지 않|포함되어 있지 않|언급되어 있지 않|없습니다)/i;

const silentLog = { warn() {}, error() {}, info() {}, debug() {}, trace() {}, fatal() {}, child() { return silentLog; }, level: "silent" } as unknown as FastifyBaseLogger;

export function loadSet(path: string, name: string): QuestionSet {
  return { name, questions: (JSON.parse(readFileSync(path, "utf8")) as { questions: Question[] }).questions };
}

function canRead(doc: CorpusDoc, user: string, corpus: Corpus): boolean {
  const a = doc.access;
  if (a.visibility === "project") return true;
  if (a.visibility === "private") return a.owner === user;
  const groups = corpus.users[user]?.groups ?? [];
  return (a.users ?? []).includes(user) || (a.groups ?? []).some((g) => groups.includes(g));
}

function embeddingConfig(spec: string, url: string): ProjectConfig["rag"] {
  if (spec === "mock") return { kind: "builtin", embeddings: { kind: "mock" } };
  const [kind, ...rest] = spec.split(":");
  if (kind === "ollama" && rest.length) return { kind: "builtin", embeddings: { kind: "ollama", baseUrl: url, model: rest.join(":") } };
  throw new Error(`--embedder must be "mock" or "ollama:<model>", not "${spec}"`);
}

function answerProvider(spec: string, url: string): ChatProvider {
  const [kind, ...rest] = spec.split(":");
  if (kind !== "ollama" || !rest.length) throw new Error(`--answers must be "ollama:<model>", not "${spec}"`);
  return createProvider({ kind: "ollama", baseUrl: url, model: rest.join(":"), options: { temperature: 0 } });
}

export async function evaluate(corpus: Corpus, set: QuestionSet, opt: EvalOptions): Promise<EvalReport> {
  const rag = embeddingConfig(opt.embedder, opt.ollamaUrl) as Extract<ProjectConfig["rag"], { kind: "builtin" }>;
  const project: ProjectConfig = {
    id: "eval",
    name: "Brightleaf Home Appliances (fictional)",
    allowedOrigins: [],
    provider: { kind: "mock", delayMs: 0 },
    rag: { ...rag, topK: opt.topK },
    auth: { kind: "demo" },
    retrieval: { followUpQuery: opt.followUp },
  };
  const storage = createMemoryStorage();
  const registry = new EmbedderRegistry();
  const knowledge = new KnowledgeService(storage.knowledge, registry);
  // one document that the embedding service cannot embed must not stop the evaluation: it is reported instead
  const ingestFailures: { sourceId: string; code: string }[] = [];
  for (const d of corpus.documents) {
    const owner = d.access.visibility === "private" ? d.access.owner! : null;
    await knowledge.ingestAs(
      project,
      { tenantId: "eval", projectId: "eval", namespace: owner ? `user:${owner}` : "fixture:eval", ownerSubject: owner },
      { sourceId: d.sourceId, title: d.title, text: d.text, effectiveAt: d.effectiveAt },
      { visibility: d.access.visibility, grantUsers: d.access.users ?? [], grantGroups: d.access.groups ?? [] },
    ).catch((e) => ingestFailures.push({ sourceId: d.sourceId, code: (e as { code?: string }).code ?? "ingest_failed" }));
  }
  const provider = opt.answers ? answerProvider(opt.answers, opt.ollamaUrl) : undefined;
  const chat = new ChatService({
    conversations: storage.conversations,
    knowledge: storage.knowledge,
    retrievers: { builtin: new BuiltinRetriever(storage.knowledge, registry), http: new HttpRetriever() },
    providerFor: provider ? () => provider : undefined,
    log: silentLog,
  });
  const byId = new Map(corpus.documents.map((d) => [d.sourceId, d]));

  const results: QuestionResult[] = [];
  for (const q of set.questions) {
    const principal: Principal = { subject: q.user, tenantId: "eval", projectId: "eval", roles: [], groups: corpus.users[q.user]?.groups ?? [], method: "jwt", demo: false };
    const earlier: StoredMessage[] = q.previous
      ? [{ id: `${q.id}-prev`, conversationId: q.id, role: "user", content: q.previous, status: "complete", createdAt: new Date(0).toISOString(), provenance: "none", sourceRefs: [] }]
      : [];
    const signal = new AbortController().signal;
    const prepared: PreparedTurn = await chat.prepare(project, principal, { message: q.question, attachments: [], earlier }, signal);
    const given = prepared.citations.map((c) => c.sourceId);
    const leaked = [...new Set(given.filter((s) => !byId.has(s) || !canRead(byId.get(s)!, q.user, corpus) || (q.forbidden ?? []).includes(s)))];
    const r: QuestionResult = { id: q.id, kind: q.kind, lang: q.lang, query: prepared.query, given, leaked };
    if (q.expect.length) {
      const found = q.expect.filter((s) => given.includes(s));
      const first = given.findIndex((s) => q.expect.includes(s));
      r.hit = found.length > 0;
      r.recall = found.length / q.expect.length;
      r.rr = first < 0 ? 0 : 1 / (first + 1);
    }
    if (q.location) {
      const loc = q.location;
      r.location = prepared.citations.some(
        (c) => c.sourceId === loc.sourceId && (loc.page === undefined || c.location?.page === loc.page) && (loc.section === undefined || (c.location?.section ?? "").endsWith(loc.section)),
      );
    }
    if (provider) {
      try {
        const out = await chat.runQueued(project, principal, { conversationId: q.id, message: q.question, attachments: [], earlier }, () => {}, signal, async () => true);
        const text = out.text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        const cited = (out.citationCheck?.cited ?? []).map((n) => out.citations.find((c) => c.index === n)?.sourceId);
        r.answer = {
          text,
          unknownCitations: out.citationCheck?.unknown ?? [],
          error: out.error?.code,
          correct: q.answer?.anyOf ? q.answer.anyOf.some((w) => text.toLowerCase().includes(w.toLowerCase())) : undefined,
          abstained: q.answer?.abstain ? ABSTAIN.test(text) : undefined,
          citesExpected: q.expect.length ? cited.some((s) => s && q.expect.includes(s)) : undefined,
        };
      } catch (e) {
        r.answer = { text: "", unknownCitations: [], error: (e as Error).message.slice(0, 200) };
      }
    }
    results.push(r);
  }

  const answerable = results.filter((r) => r.hit !== undefined);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const byKind: Record<string, { n: number; hit: number }> = {};
  for (const r of answerable) {
    byKind[r.kind] ??= { n: 0, hit: 0 };
    byKind[r.kind].n++;
    if (r.hit) byKind[r.kind].hit++;
  }
  const withLoc = results.filter((r) => r.location !== undefined);
  const ans = results.filter((r) => r.answer);
  return {
    set: set.name,
    embedder: opt.embedder,
    answerModel: opt.answers ?? null,
    topK: opt.topK,
    followUp: opt.followUp,
    questions: results.length,
    ingestFailures,
    retrieval: {
      answerable: answerable.length,
      hitAtK: mean(answerable.map((r) => (r.hit ? 1 : 0))),
      recall: mean(answerable.map((r) => r.recall!)),
      mrr: mean(answerable.map((r) => r.rr!)),
      locationChecked: withLoc.length,
      locationCorrect: withLoc.filter((r) => r.location).length,
      leaks: results.reduce((n, r) => n + r.leaked.length, 0),
      byKind,
    },
    answers: provider
      ? {
          checked: ans.filter((r) => r.answer!.correct !== undefined).length,
          correct: ans.filter((r) => r.answer!.correct).length,
          abstainChecked: ans.filter((r) => r.answer!.abstained !== undefined).length,
          abstained: ans.filter((r) => r.answer!.abstained).length,
          citedExpected: ans.filter((r) => r.answer!.citesExpected).length,
          unknownCitationAnswers: ans.filter((r) => r.answer!.unknownCitations.length > 0).length,
          errors: ans.filter((r) => r.answer!.error).length,
        }
      : null,
    results,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function formatReport(r: EvalReport): string {
  const lines = [
    `## RAG evaluation: ${r.set} set (${r.questions} questions, fictional data)`,
    ``,
    `Embedder: ${r.embedder}${r.embedder === "mock" ? " (feature hashing, NOT a real model)" : " (real local model)"} · top-k ${r.topK} · follow-up query ${r.followUp ? "on" : "off"} · answers: ${r.answerModel ?? "not generated"}`,
    ``,
    ...(r.ingestFailures.length ? [`**Not ingested** (the embedding service failed): ${r.ingestFailures.map((f) => `${f.sourceId} (${f.code})`).join(", ")}`, ``] : []),
    `| Retrieval | Value |`,
    `|---|---|`,
    `| hit@${r.topK} (answerable: ${r.retrieval.answerable}) | ${pct(r.retrieval.hitAtK)} |`,
    `| recall | ${pct(r.retrieval.recall)} |`,
    `| MRR | ${r.retrieval.mrr.toFixed(3)} |`,
    `| location correct | ${r.retrieval.locationCorrect}/${r.retrieval.locationChecked} |`,
    `| permission leaks | ${r.retrieval.leaks} |`,
    ...Object.entries(r.retrieval.byKind).map(([k, v]) => `| hit, ${k} | ${v.hit}/${v.n} |`),
  ];
  if (r.answers) {
    const a = r.answers;
    lines.push(
      ``,
      `| Answers (${r.answerModel}) | Value |`,
      `|---|---|`,
      `| contains an expected fact | ${a.correct}/${a.checked} |`,
      `| says it could not find (unanswerable + permission) | ${a.abstained}/${a.abstainChecked} |`,
      `| cites an expected source | ${a.citedExpected}/${r.retrieval.answerable} |`,
      `| answers citing a number that was not given | ${a.unknownCitationAnswers} |`,
      `| errors | ${a.errors} |`,
    );
  }
  const misses = r.results.filter((x) => x.hit === false || x.location === false || x.leaked.length || x.answer?.correct === false || x.answer?.abstained === false);
  if (misses.length) {
    lines.push(``, `Misses:`);
    for (const m of misses) {
      const why = [
        m.hit === false ? `not retrieved (got ${m.given.join(", ") || "nothing"})` : "",
        m.location === false ? "wrong location" : "",
        m.leaked.length ? `LEAK ${m.leaked.join(", ")}` : "",
        m.answer?.correct === false ? "answer lacks the expected fact" : "",
        m.answer?.abstained === false ? "answer did not say it could not find it" : "",
      ].filter(Boolean);
      lines.push(`- ${m.id} (${m.kind}, ${m.lang}): ${why.join("; ")}`);
    }
  }
  return lines.join("\n");
}
