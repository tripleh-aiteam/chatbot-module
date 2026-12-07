import type { Citation } from "@triple-h/chatbot/protocol";
import type { ProjectConfig } from "../projects.js";

export interface DocumentInput {
  /** Stable id from the source system; re-ingesting the same sourceId replaces the document. */
  sourceId: string;
  title: string;
  text: string;
  url?: string;
}

export interface StoredChunk {
  documentId: string;
  sourceId: string;
  title: string;
  url?: string;
  content: string;
  score: number;
}

/** The built-in knowledge store (pgvector in PostgreSQL mode, an in-process index in memory mode). */
export interface KnowledgeStore {
  upsertDocument(projectId: string, doc: DocumentInput, chunks: string[], vectors: number[][], embeddingModel: string): Promise<{ documentId: string; chunks: number }>;
  /** Hybrid search: vector similarity and keyword match, merged with reciprocal rank fusion. */
  search(projectId: string, query: string, vector: number[], embeddingModel: string, topK: number): Promise<StoredChunk[]>;
  deleteDocument(projectId: string, sourceId: string): Promise<boolean>;
}

/** What the chat pipeline calls: built-in store or an adapter to the project's own search service. */
export interface Retriever {
  readonly kind: string;
  retrieve(project: ProjectConfig, query: string, signal: AbortSignal): Promise<Citation[]>;
}
