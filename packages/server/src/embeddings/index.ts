/** Embedding providers for the built-in RAG store. The model id is stored with every vector so spaces never mix. */
import { resolveSecret } from "../config.js";
import type { EmbeddingConfig } from "../projects.js";
import { ensureOk, fetchWithTimeout } from "../providers/http-util.js";

export interface Embedder {
  /** Stable id of the vector space, for example "mock-hash-256" or "ollama:bge-m3". */
  readonly id: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

/** Deterministic feature-hashing embedder: no model, no network. Good enough for demos and tests, not for production. */
export class MockEmbedder implements Embedder {
  readonly id: string;
  constructor(private readonly dims = 256) {
    this.id = `mock-hash-${dims}`;
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const v = new Array<number>(this.dims).fill(0);
      for (const term of terms(t)) {
        const h = fnv1a(term);
        v[h % this.dims] += (h >>> 16) & 1 ? 1 : -1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

export class OllamaEmbedder implements Embedder {
  readonly id: string;
  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
  ) {
    this.id = `ollama:${model}`;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const res = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/+$/, "")}/api/embed`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: this.model, input: texts }) },
      120_000,
      signal,
    );
    await ensureOk(res, "Ollama embeddings");
    const data = (await res.json()) as { embeddings: number[][] };
    return data.embeddings;
  }
}

export class OpenAICompatibleEmbedder implements Embedder {
  readonly id: string;
  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly apiKey?: string,
  ) {
    this.id = `openai-compatible:${model}`;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const key = resolveSecret(this.apiKey);
    const res = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/+$/, "")}/embeddings`,
      { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ model: this.model, input: texts }) },
      120_000,
      signal,
    );
    await ensureOk(res, "The embeddings service");
    const data = (await res.json()) as { data: { embedding: number[] }[] };
    return data.data.map((d) => d.embedding);
  }
}

export function createEmbedder(config: EmbeddingConfig | undefined, env: NodeJS.ProcessEnv = process.env): Embedder {
  if (!config || config.kind === "mock") return new MockEmbedder(config?.dims ?? 256);
  if (config.kind === "ollama") return new OllamaEmbedder(config.baseUrl ?? env.OLLAMA_URL ?? "http://127.0.0.1:11434", config.model);
  return new OpenAICompatibleEmbedder(config.baseUrl, config.model, config.apiKey);
}

/** Lower-cased word terms; Hangul runs also contribute character bigrams (Korean has no spaces inside compounds). */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    out.push(w);
    if (/[가-힣]/.test(w) && w.length > 2) for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2));
  }
  return out;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
