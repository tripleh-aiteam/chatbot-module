/**
 * Document management for the built-in store, with every permission decision in one place.
 *
 *  ingest     needs an ingest role. Goes into the caller's own namespace (user:<sub> / connector:<id>), so a source
 *             id can never reach another owner's document. New documents are private unless the caller may share.
 *  open       re-checks read access on every call; unreadable and missing look the same (404).
 *  access     owner (or knowledge admin for project-wide docs). "project" needs the publish role.
 *  delete     same as access.
 */
import type { DocumentInfo, DocumentVisibility } from "@triple-h/chatbot/protocol";
import { canIngest, canManage, canPublish, canRead, namespaceOf, readerOf, type StoredVisibility } from "../auth/permissions.js";
import type { Principal } from "../auth/types.js";
import type { ProjectConfig } from "../projects.js";
import { chunkDocument, EmbedderRegistry, embeddingText, ISO_DATE } from "./index.js";
import type { AccessUpdate, DocumentInput, KnowledgeStore, StoredDocument, WriteTarget } from "./types.js";

export class KnowledgeError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const NOT_FOUND = () => new KnowledgeError(404, "document_not_found", "This document does not exist or you cannot open it.");
const NAME = /^[\w.:@|+-]{1,256}$/;
const MAX_GRANTS = 100;

export interface AccessRequest {
  visibility?: unknown;
  users?: unknown;
  groups?: unknown;
}

export class KnowledgeService {
  constructor(
    private readonly store: KnowledgeStore,
    readonly embedders = new EmbedderRegistry(),
  ) {}

  async ingest(project: ProjectConfig, p: Principal, doc: DocumentInput, requested: AccessRequest | undefined): Promise<DocumentInfo> {
    if (!canIngest(p, project)) throw new KnowledgeError(403, "forbidden", "You may not add documents to this project.");
    const target = targetOf(p);
    const existing = await this.store.findBySource(target, doc.sourceId);
    // own namespace only; still check, so an owner who lost the publish role cannot rewrite a project-wide document
    if (existing && !canManage(existing, p, project)) throw new KnowledgeError(403, "forbidden", "You may not replace this document.");
    const access = requested && requested.visibility !== undefined ? this.checkAccess(project, p, requested) : existing ? null : PRIVATE;
    return this.write(project, p, target, doc, access);
  }

  /** Fixtures and operator tools: write with an explicit target and ACL (no principal). */
  async ingestAs(project: ProjectConfig, target: WriteTarget, doc: DocumentInput, access: AccessUpdate | null) {
    if (doc.effectiveAt !== undefined && !validDate(doc.effectiveAt)) throw new KnowledgeError(400, "invalid_effective_at", "effectiveAt must be a date like 2026-01-31.");
    const pieces = chunkDocument(doc.text);
    if (!pieces.length) throw new KnowledgeError(400, "invalid_document", "The document has no text.");
    const embedder = this.embedders.for(project);
    // embedding happens before the store is touched: a failure leaves the stored document exactly as it was
    const vectors = await embedder.embed(pieces.map((p) => embeddingText(doc.title, p)));
    if (vectors.length !== pieces.length) throw new Error(`the embedder returned ${vectors.length} vectors for ${pieces.length} passages`);
    return this.store.upsertDocument(target, doc, access, pieces, vectors, embedder.id);
  }

  /**
   * Operator reindexing (2.5), for example after changing the embedding model or the chunking. Each document is rebuilt
   * from its stored text in its own transaction, keeping its owner, namespace and access; one failure never stops or
   * damages the others. Documents ingested before 2.5 have no stored text and are reported as needing a new ingest.
   * Search keeps working during a run: a document's old passages are replaced atomically.
   */
  async reindex(project: ProjectConfig, tenantId: string, opts: { batch?: number; onProgress?: (r: ReindexItem) => void } = {}): Promise<ReindexReport> {
    const report: ReindexReport = { project: project.id, tenantId, reindexed: 0, needsIngest: [], failed: [] };
    let after: string | null = null;
    for (;;) {
      const page = await this.store.listForReindex(tenantId, project.id, after, opts.batch ?? 50);
      if (!page.length) break;
      for (const d of page) {
        after = d.id;
        let item: ReindexItem;
        try {
          const body = d.hasBody ? await this.store.readBody(d.id) : null;
          if (!body) {
            item = { documentId: d.id, sourceId: d.sourceId, result: "needs_ingest" };
            report.needsIngest.push(d.sourceId);
          } else {
            const target: WriteTarget = { tenantId: d.tenantId, projectId: d.projectId, namespace: d.namespace, ownerSubject: d.ownerSubject };
            await this.ingestAs(project, target, { sourceId: d.sourceId, title: body.title, text: body.text, url: body.url, effectiveAt: body.effectiveAt }, null);
            item = { documentId: d.id, sourceId: d.sourceId, result: "reindexed" };
            report.reindexed++;
          }
        } catch (e) {
          // the error code only: messages from model services can echo input text
          const code = e instanceof KnowledgeError ? e.code : (e as { code?: string }).code ?? "reindex_failed";
          item = { documentId: d.id, sourceId: d.sourceId, result: "failed", code };
          report.failed.push({ sourceId: d.sourceId, code });
        }
        opts.onProgress?.(item);
      }
    }
    return report;
  }

  async list(project: ProjectConfig, p: Principal, limit = 100): Promise<DocumentInfo[]> {
    return (await this.store.listReadable(readerOf(p), limit)).map((d) => this.info(d, p, project));
  }

  async open(project: ProjectConfig, p: Principal, id: string): Promise<DocumentInfo> {
    const d = await this.readable(project, p, id);
    return { ...this.info(d, p, project), preview: await this.store.readText(d.id, 2_000) };
  }

  async setAccess(project: ProjectConfig, p: Principal, id: string, requested: AccessRequest): Promise<DocumentInfo> {
    const d = await this.readable(project, p, id);
    if (!canManage(d, p, project)) throw new KnowledgeError(403, "forbidden", "You may not change who can see this document.");
    const access = this.checkAccess(project, p, requested, d);
    await this.store.setAccess(d.tenantId, d.projectId, d.id, access);
    return this.info({ ...d, ...access }, p, project);
  }

  async remove(project: ProjectConfig, p: Principal, id: string): Promise<void> {
    const d = await this.readable(project, p, id);
    if (!canManage(d, p, project)) throw new KnowledgeError(403, "forbidden", "You may not delete this document.");
    await this.store.deleteDocument(d.tenantId, d.projectId, d.id);
  }

  private async readable(project: ProjectConfig, p: Principal, id: string): Promise<StoredDocument> {
    const d = await this.store.getDocument(p.tenantId, project.id, id);
    if (!d || !canRead(d, readerOf(p))) throw NOT_FOUND();
    return d;
  }

  private async write(project: ProjectConfig, p: Principal, target: WriteTarget, doc: DocumentInput, access: AccessUpdate | null): Promise<DocumentInfo> {
    const r = await this.ingestAs(project, target, doc, access);
    const stored = await this.store.getDocument(target.tenantId, target.projectId, r.documentId);
    return this.info(stored!, p, project);
  }

  /** Validate a requested ACL against the caller's roles. Never trusts roles or names from the request body. */
  private checkAccess(project: ProjectConfig, p: Principal, req: AccessRequest, current?: StoredDocument): AccessUpdate {
    const visibility = req.visibility as StoredVisibility;
    if (!["private", "restricted", "project"].includes(visibility as string)) {
      throw new KnowledgeError(400, "invalid_visibility", 'visibility must be "private", "restricted" or "project".');
    }
    const users = list(req.users, "users");
    const groups = list(req.groups, "groups");
    if (visibility === "project" && !canPublish(p, project)) throw new KnowledgeError(403, "forbidden", "You may not share documents with the whole project.");
    // sharing with named users or groups is an ingest-level permission; making a document private again is always allowed
    if (visibility === "restricted" && !canIngest(p, project)) throw new KnowledgeError(403, "forbidden", "You may not share documents.");
    if (visibility === "restricted" && !users.length && !groups.length && !current) {
      throw new KnowledgeError(400, "invalid_visibility", "A restricted document needs at least one user or group.");
    }
    return { visibility, grantUsers: visibility === "restricted" ? users : [], grantGroups: visibility === "restricted" ? groups : [] };
  }

  private info(d: StoredDocument, p: Principal, project: ProjectConfig): DocumentInfo {
    const manage = canManage(d, p, project);
    const owned = d.ownerSubject !== null && d.ownerSubject === p.subject;
    return {
      id: d.id,
      sourceId: d.sourceId,
      title: d.title,
      url: d.url,
      visibility: d.visibility as DocumentVisibility,
      grants: owned || manage ? { users: d.grantUsers, groups: d.grantGroups } : undefined,
      owned,
      canManage: manage,
      chunks: d.chunks,
      updatedAt: d.updatedAt,
    };
  }
}

export interface ReindexItem {
  documentId: string;
  sourceId: string;
  result: "reindexed" | "needs_ingest" | "failed";
  code?: string;
}

export interface ReindexReport {
  project: string;
  tenantId: string;
  reindexed: number;
  needsIngest: string[];
  failed: { sourceId: string; code: string }[];
}

/** A real calendar date written as YYYY-MM-DD. */
export function validDate(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const PRIVATE: AccessUpdate = { visibility: "private", grantUsers: [], grantGroups: [] };

export function targetOf(p: Principal): WriteTarget {
  return { tenantId: p.tenantId, projectId: p.projectId, namespace: namespaceOf(p), ownerSubject: p.subject };
}

function list(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_GRANTS || !v.every((x) => typeof x === "string" && NAME.test(x))) {
    throw new KnowledgeError(400, "invalid_grants", `${what} must be a list of at most ${MAX_GRANTS} ids.`);
  }
  return [...new Set(v as string[])];
}
