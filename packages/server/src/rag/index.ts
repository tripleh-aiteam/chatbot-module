import type { Citation } from "@triple-h/chatbot/protocol";
import { createEmbedder, type Embedder } from "../embeddings/index.js";
import type { ProjectConfig, RagConfig } from "../projects.js";
import { ensureOk, fetchWithTimeout, getPath, resolveHeaders } from "../providers/http-util.js";
import type { DocumentInput, KnowledgeStore, Retriever, StoredChunk } from "./types.js";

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
    title: c.title,
    snippet: c.content.length > 400 ? `${c.content.slice(0, 400)}…` : c.content,
    url: c.url,
    score: Number(c.score.toFixed(4)),
  }));
}

/** Retrieval through the built-in store. */
export class BuiltinRetriever implements Retriever {
  readonly kind = "builtin";
  private readonly embedders = new Map<string, Embedder>();

  constructor(private readonly store: KnowledgeStore) {}

  embedderFor(project: ProjectConfig): Embedder {
    const rag = project.rag as Extract<RagConfig, { kind: "builtin" }>;
    let e = this.embedders.get(project.id);
    if (!e) {
      e = createEmbedder(rag.embeddings);
      this.embedders.set(project.id, e);
    }
    return e;
  }

  async ingest(project: ProjectConfig, doc: DocumentInput): Promise<{ documentId: string; chunks: number }> {
    const pieces = chunkText(`${doc.title}\n\n${doc.text}`);
    if (!pieces.length) throw new Error("The document has no text");
    const embedder = this.embedderFor(project);
    const vectors = await embedder.embed(pieces);
    return this.store.upsertDocument(project.id, doc, pieces, vectors, embedder.id);
  }

  async retrieve(project: ProjectConfig, query: string, signal: AbortSignal): Promise<Citation[]> {
    const rag = project.rag as Extract<RagConfig, { kind: "builtin" }>;
    const embedder = this.embedderFor(project);
    const [vector] = await embedder.embed([query], signal);
    const hits = await this.store.search(project.id, query, vector, embedder.id, rag.topK ?? 4);
    return toCitations(hits);
  }
}

/** Adapter to a project's existing search endpoint. Configure field names to match the project's API. */
export class HttpRetriever implements Retriever {
  readonly kind = "http";

  async retrieve(project: ProjectConfig, query: string, signal: AbortSignal): Promise<Citation[]> {
    const rag = project.rag as Extract<RagConfig, { kind: "http" }>;
    const topK = rag.topK ?? 4;
    const body = { [rag.queryField ?? "query"]: query, [rag.topKField ?? "top_k"]: topK };
    const res = await fetchWithTimeout(
      rag.url,
      { method: "POST", headers: { "content-type": "application/json", ...resolveHeaders(rag.headers) }, body: JSON.stringify(body) },
      rag.timeoutMs ?? 15_000,
      signal,
    );
    await ensureOk(res, "The project's search service");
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
}
