import type { Citation } from "@triple-h/chatbot/protocol";
import { upstreamIdentityHeaders } from "../auth/assertion.js";
import { readerOf } from "../auth/permissions.js";
import type { Principal } from "../auth/types.js";
import { createEmbedder, type Embedder } from "../embeddings/index.js";
import type { ProjectConfig, RagConfig } from "../projects.js";
import { ensureOk, fetchWithTimeout, getPath, resolveHeaders } from "../providers/http-util.js";
import { RetrievalError, type KnowledgeStore, type Retriever, type StoredChunk } from "./types.js";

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

export function toCitations(chunks: StoredChunk[]): Citation[] {
  return chunks.map((c, i) => ({
    index: i + 1,
    sourceId: c.sourceId,
    documentId: c.documentId,
    title: c.title,
    snippet: c.content.length > 400 ? `${c.content.slice(0, 400)}…` : c.content,
    url: c.url,
    score: Number(c.score.toFixed(4)),
  }));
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

  async retrieve(project: ProjectConfig, principal: Principal, query: string, signal: AbortSignal): Promise<Citation[]> {
    const rag = project.rag as Extract<RagConfig, { kind: "builtin" }>;
    const embedder = this.embedders.for(project);
    const [vector] = await embedder.embed([query], signal);
    const hits = await this.store.search(readerOf(principal), query, vector, embedder.id, rag.topK ?? 4);
    return toCitations(hits);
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

  async retrieve(project: ProjectConfig, principal: Principal, query: string, signal: AbortSignal): Promise<Citation[]> {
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
      const score = Number(getPath(r, m.score ?? "score"));
      return {
        index: i + 1,
        sourceId: String(getPath(r, m.sourceId ?? "id") ?? i + 1),
        title: String(getPath(r, m.title ?? "title") ?? `Result ${i + 1}`),
        snippet: snippet.length > 400 ? `${snippet.slice(0, 400)}…` : snippet,
        url: typeof getPath(r, m.url ?? "url") === "string" ? (getPath(r, m.url ?? "url") as string) : undefined,
        score: Number.isFinite(score) ? score : undefined,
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
