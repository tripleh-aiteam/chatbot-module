import type { Citation } from "@triple-h/chatbot/protocol";
import type { DocumentAcl, Reader, StoredVisibility } from "../auth/permissions.js";
import type { Principal } from "../auth/types.js";
import type { ProjectConfig } from "../projects.js";

export interface DocumentInput {
  /** Stable id from the source system. Unique per (tenant, project, namespace): it never reaches across owners. */
  sourceId: string;
  title: string;
  text: string;
  url?: string;
}

/** Where a write goes. The namespace comes from the verified principal (user:<sub>, connector:<id>, fixture:demo). */
export interface WriteTarget {
  tenantId: string;
  projectId: string;
  namespace: string;
  ownerSubject: string | null;
}

export interface AccessUpdate {
  visibility: StoredVisibility;
  grantUsers: string[];
  grantGroups: string[];
}

export interface StoredDocument extends DocumentAcl {
  id: string;
  namespace: string;
  sourceId: string;
  title: string;
  url?: string;
  chunks: number;
  updatedAt: string;
}

export interface StoredChunk {
  documentId: string;
  sourceId: string;
  title: string;
  url?: string;
  content: string;
  score: number;
}

/**
 * The built-in knowledge store (pgvector in PostgreSQL mode, an in-process index in memory mode).
 *
 * Every read that returns content takes a Reader and applies the permission filter INSIDE the store, before ranking
 * limits, so unauthorised passages are never fetched. Methods without a Reader return metadata for permission
 * decisions only; callers must check canRead/canManage before revealing anything.
 */
export interface KnowledgeStore {
  /** Insert or replace (same target namespace + sourceId). `access` null keeps an existing ACL (new rows: private). */
  upsertDocument(
    target: WriteTarget,
    doc: DocumentInput,
    access: AccessUpdate | null,
    chunks: string[],
    vectors: number[][],
    embeddingModel: string,
  ): Promise<{ documentId: string; chunks: number; created: boolean }>;
  findBySource(target: WriteTarget, sourceId: string): Promise<StoredDocument | null>;
  /** Metadata for a permission decision (tenant + project scoped). */
  getDocument(tenantId: string, projectId: string, id: string): Promise<StoredDocument | null>;
  /** Text of a document the caller has already been checked for. */
  readText(id: string, maxChars: number): Promise<string>;
  listReadable(reader: Reader, limit: number): Promise<StoredDocument[]>;
  /** Hybrid search (vector + keyword, RRF), permission-filtered before candidate limits. */
  search(reader: Reader, query: string, vector: number[], embeddingModel: string, topK: number): Promise<StoredChunk[]>;
  /** Which of these document ids can the reader still read (used to protect history after revocation). */
  readableDocumentIds(reader: Reader, ids: string[]): Promise<Set<string>>;
  setAccess(tenantId: string, projectId: string, id: string, access: AccessUpdate): Promise<void>;
  deleteDocument(tenantId: string, projectId: string, id: string): Promise<boolean>;
}

/** What the chat pipeline calls: built-in store or an adapter to the project's own search service. */
export interface Retriever {
  readonly kind: string;
  retrieve(project: ProjectConfig, principal: Principal, query: string, signal: AbortSignal): Promise<Citation[]>;
}

/**
 * Retrieval could not be done safely (authorisation context missing, upstream refused, upstream down). The turn fails
 * instead of answering from unrestricted or stale evidence.
 */
export class RetrievalError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "RetrievalError";
  }
}
