import type { Citation } from "@triple-h/chatbot/protocol";
import { upstreamIdentityHeaders } from "../auth/assertion.js";
import { readerOf } from "../auth/permissions.js";
import type { Principal } from "../auth/types.js";
import { createEmbedder, type Embedder } from "../embeddings/index.js";
import type { ProjectConfig, RagConfig } from "../projects.js";
import { ensureOk, fetchWithTimeout, getPath, resolveHeaders } from "../providers/http-util.js";
import { RetrievalError, type ChunkPiece, type Evidence, type KnowledgeStore, type Retriever, type StoredChunk } from "./types.js";

export * from "./types.js";

/** Split text into ~maxChars pieces on paragraph and sentence boundaries, with a small overlap. */
export function chunkText(text: string, maxChars = 900, overlap = 120): string[] {
  const clean = text.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const units = clean.split(/\n{2,}|(?<=[.!?。])\s+/).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  let cur = "";
  for (const u of units) {
    if (u.length > maxChars) {
      if (cur) out.push(cur);
      for (let i = 0; i < u.length; i += maxChars - overlap) out.push(u.slice(i, i + maxChars));
      cur = "";
      continue;
    }
    if ((cur + " " + u).trim().length > maxChars) {
      out.push(cur);
      cur = cur.slice(Math.max(0, cur.length - overlap)) + " " + u;
    } else {
      cur = (cur + " " + u).trim();
    }
  }
  if (cur) out.push(cur.trim());
  return out;
}

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
/** At most this much of a passage reaches the model from an upstream search service (characters). */
export const MAX_EVIDENCE_CHARS = 6_000;
const PREVIEW_CHARS = 400;

/**
 * Split a document into passages that remember WHERE they are (2.5):
 * - pages: a form feed (\f) starts a new page, as text extracted from PDFs marks them. Without one, no page is set.
 * - sections: the nearest Markdown heading above the passage, with its parent ("Guide › Descaling").
 * A passage never spans two sections or two pages, so its location is exact.
 */
export function chunkDocument(text: string, maxChars = 900, overlap = 120): ChunkPiece[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const pages = normalized.split("\f");
  const paged = pages.length > 1;
  const out: ChunkPiece[] = [];
  const trail: string[] = [];
  pages.forEach((pageText, p) => {
    let body: string[] = [];
    const flush = () => {
      const section = trail.filter(Boolean).slice(-2).join(" › ") || undefined;
      for (const content of chunkText(body.join("\n"), maxChars, overlap)) out.push({ content, section, page: paged ? p + 1 : undefined });
      body = [];
    };
    for (const line of pageText.split("\n")) {
      const h = HEADING.exec(line.trim());
      if (h) {
        flush();
        const level = h[1].length;
        trail.length = level - 1;
        trail[level - 1] = h[2].trim().slice(0, 120);
        continue;
      }
      body.push(line);
    }
    flush();
  });
  return out;
}

/** The text that is embedded for a passage: its document title and section help retrieval; the stored content stays the passage. */
export function embeddingText(title: string, piece: ChunkPiece): string {
  return [title, piece.section, piece.content].filter(Boolean).join("\n");
}

/** Reciprocal rank fusion of several ranked lists (k = 60, the usual constant). */
export function rrf<T>(lists: T[][], key: (item: T) => string, k = 60): { item: T; score: number }[] {
  const scores = new Map<string, { item: T; score: number }>();
  for (const list of lists) {
    list.forEach((item, rank) => {
      const id = key(item);
      const entry = scores.get(id) ?? { item, score: 0 };
      entry.score += 1 / (k + rank + 1);
      scores.set(id, entry);
    });
  }
  return [...scores.values()].sort((a, b) => b.score - a.score);
}

export function preview(text: string): string {
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function location(page?: number, section?: string): Citation["location"] {
  if (!page && !section) return undefined;
  return { ...(page ? { page } : {}), ...(section ? { section } : {}) };
}

/** Passages -> evidence: the full passage for the model, a short preview and its location for people. */
export function toEvidence(chunks: StoredChunk[]): Evidence[] {
  return chunks.map((c, i) => ({
    text: c.content,
    citation: {
      index: i + 1,
      sourceId: c.sourceId,
      documentId: c.documentId,
      title: c.title,
      snippet: preview(c.content),
      url: c.url,
      score: Number(c.score.toFixed(4)),
      location: location(c.page, c.section),
      effectiveAt: c.effectiveAt,
    },
  }));
}

/** @deprecated since 2.5: previews only; use toEvidence so the model gets the full passages. */
export function toCitations(chunks: StoredChunk[]): Citation[] {
  return toEvidence(chunks).map((e) => e.citation);
}

/** Embedders per project (built-in store). */
export class EmbedderRegistry {
  private readonly embedders = new Map<string, Embedder>();

  for(project: ProjectConfig): Embedder {
    const rag = project.rag as Extract<RagConfig, { kind: "builtin" }>;
    let e = this.embedders.get(project.id);
    if (!e) {
      e = createEmbedder(rag.embeddings);
      this.embedders.set(project.id, e);
    }
    return e;
  }
}

/** Retrieval through the built-in store, filtered by the caller's permissions inside the store. */
export class BuiltinRetriever implements Retriever {
  readonly kind = "builtin";

  constructor(
    private readonly store: KnowledgeStore,
    private readonly embedders = new EmbedderRegistry(),
  ) {}

  async retrieve(project: ProjectConfig, principal: Principal, query: string, signal: AbortSignal): Promise<Evidence[]> {
    const rag = project.rag as Extract<RagConfig, { kind: "builtin" }>;
    const embedder = this.embedders.for(project);
    const [vector] = await embedder.embed([query], signal);
    const hits = await this.store.search(readerOf(principal), query, vector, embedder.id, rag.topK ?? 4);
    return toEvidence(hits);
  }
}

/**
 * Adapter to a project's existing search endpoint. Configure field names to match the project's API.
 *
 * Identity: with identity.mode "signed-assertion" every call carries a short-lived assertion for the verified user
 * (auth/assertion.ts); the upstream must enforce its own permissions. Any failure (missing identity, 401/403, network)
 * is a RetrievalError: the turn fails rather than answering from a project-wide search.
 */
export class HttpRetriever implements Retriever {
  readonly kind = "http";

  async retrieve(project: ProjectConfig, principal: Principal, query: string, signal: AbortSignal): Promise<Evidence[]> {
    const rag = project.rag as Extract<RagConfig, { kind: "http" }>;
    const topK = rag.topK ?? 4;
    const body = { [rag.queryField ?? "query"]: query, [rag.topKField ?? "top_k"]: topK };
    const identity = await this.identity(project, principal, "search");
    let res: Response;
    try {
      res = await fetchWithTimeout(
        rag.url,
        { method: "POST", headers: { "content-type": "application/json", ...resolveHeaders(rag.headers), ...identity }, body: JSON.stringify(body) },
        rag.timeoutMs ?? 15_000,
        signal,
      );
    } catch (e) {
      if (signal.aborted) throw e;
      throw new RetrievalError(`The project's search service is unreachable: ${(e as Error).message}`, "knowledge_unavailable");
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      throw new RetrievalError(`The project's search service refused the request (${res.status})`, "knowledge_forbidden");
    }
    try {
      await ensureOk(res, "The project's search service");
    } catch (e) {
      throw new RetrievalError((e as Error).message, "knowledge_unavailable");
    }
    const results = getPath(await res.json(), rag.resultsPath ?? "results");
    if (!Array.isArray(results)) return [];
    const m = rag.map ?? {};
    return results.slice(0, topK).map((r, i) => {
      const snippet = String(getPath(r, m.snippet ?? "snippet") ?? getPath(r, "text") ?? "");
      // the full passage for the model when the service returns one (map.text, default "text"); else the snippet
      const full = getPath(r, m.text ?? "text");
      const text = (typeof full === "string" && full.trim() ? full : snippet).slice(0, MAX_EVIDENCE_CHARS);
      const score = Number(getPath(r, m.score ?? "score"));
      const page = Number(getPath(r, m.page ?? "page"));
      const section = getPath(r, m.section ?? "section");
      const effectiveAt = getPath(r, m.effectiveAt ?? "effective_at");
      return {
        text,
        citation: {
          index: i + 1,
          sourceId: String(getPath(r, m.sourceId ?? "id") ?? i + 1),
          title: String(getPath(r, m.title ?? "title") ?? `Result ${i + 1}`),
          snippet: preview(snippet || text),
          url: typeof getPath(r, m.url ?? "url") === "string" ? (getPath(r, m.url ?? "url") as string) : undefined,
          score: Number.isFinite(score) ? score : undefined,
          location: location(Number.isInteger(page) && page > 0 ? page : undefined, typeof section === "string" && section.trim() ? section.trim().slice(0, 120) : undefined),
          effectiveAt: typeof effectiveAt === "string" && ISO_DATE.test(effectiveAt) ? effectiveAt : undefined,
        },
      };
    });
  }

  /**
   * Ask the upstream which of these sources the user can still read (rag.accessCheckUrl). Returns null when the project
   * has no access-check endpoint or it fails: callers then treat the sources as inaccessible.
   */
  async accessible(project: ProjectConfig, principal: Principal, sourceIds: string[], signal: AbortSignal): Promise<Set<string> | null> {
    const rag = project.rag;
    if (rag.kind !== "http" || !rag.accessCheckUrl || !sourceIds.length) return null;
    try {
      const identity = await this.identity(project, principal, "access-check");
      const res = await fetchWithTimeout(
        rag.accessCheckUrl,
        { method: "POST", headers: { "content-type": "application/json", ...resolveHeaders(rag.headers), ...identity }, body: JSON.stringify({ source_ids: sourceIds }) },
        rag.timeoutMs ?? 15_000,
        signal,
      );
      if (!res.ok) return null;
      const list = getPath(await res.json(), "accessible");
      return Array.isArray(list) ? new Set(list.map(String)) : null;
    } catch {
      return null;
    }
  }

  private async identity(project: ProjectConfig, principal: Principal, purpose: "search" | "access-check") {
    const rag = project.rag as Extract<RagConfig, { kind: "http" }>;
    const id = rag.identity ?? (project.auth.kind === "demo" ? { mode: "none" as const } : undefined);
    if (!id) throw new RetrievalError("No identity is configured for the project's search service", "knowledge_unavailable");
    try {
      return await upstreamIdentityHeaders(id, principal, purpose);
    } catch (e) {
      throw new RetrievalError(`Could not create the upstream identity assertion: ${(e as Error).message}`, "knowledge_unavailable");
    }
  }
}
