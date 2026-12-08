/**
 * Document permissions. One definition, used by the memory store directly and mirrored by the PostgreSQL filter
 * (storage/postgres.ts readableSql). Tests run the same scenarios against both.
 *
 *   private     owner only
 *   restricted  owner + explicitly granted users + members of granted groups
 *   project     every verified member of the project, in the same tenant
 *   unclassified (legacy rows whose permissions were never established) nobody, until an operator classifies them
 *
 * Access is never inferred from document text, file names, model output, or client-provided roles: only from the
 * stored ACL and the verified Principal.
 */
import type { DocumentVisibility } from "@triple-h/chatbot/protocol";
import type { ProjectConfig } from "../projects.js";
import type { Principal } from "./types.js";

export type StoredVisibility = DocumentVisibility | "unclassified";

export interface DocumentAcl {
  tenantId: string;
  projectId: string;
  ownerSubject: string | null;
  visibility: StoredVisibility;
  grantUsers: string[];
  grantGroups: string[];
}

/** What a read needs: tenant + project boundary, and who is asking. */
export interface Reader {
  tenantId: string;
  projectId: string;
  subject: string;
  groups: string[];
}

export function readerOf(p: Principal): Reader {
  return { tenantId: p.tenantId, projectId: p.projectId, subject: p.subject, groups: p.groups };
}

export function canRead(doc: DocumentAcl, r: Reader): boolean {
  if (doc.tenantId !== r.tenantId || doc.projectId !== r.projectId) return false;
  switch (doc.visibility) {
    case "project":
      return true;
    case "private":
      return doc.ownerSubject !== null && doc.ownerSubject === r.subject;
    case "restricted":
      return (doc.ownerSubject !== null && doc.ownerSubject === r.subject) || doc.grantUsers.includes(r.subject) || doc.grantGroups.some((g) => r.groups.includes(g));
    default:
      return false; // unclassified or unknown: fail closed
  }
}

const has = (p: Principal, roles: string[]) => p.roles.some((r) => roles.includes(r));

export function canIngest(p: Principal, project: ProjectConfig): boolean {
  return has(p, project.knowledge?.ingestRoles ?? ["contributor", "admin"]);
}

export function canPublish(p: Principal, project: ProjectConfig): boolean {
  return has(p, project.knowledge?.publishRoles ?? ["admin"]);
}

export function isKnowledgeAdmin(p: Principal, project: ProjectConfig): boolean {
  return has(p, project.knowledge?.adminRoles ?? ["admin"]);
}

/**
 * May `p` replace, re-share or delete this document? The owner may, except that a project-wide document needs the
 * publish role. A knowledge admin may manage project-wide documents they do not own (never others' private ones).
 */
export function canManage(doc: DocumentAcl, p: Principal, project: ProjectConfig): boolean {
  if (!canRead(doc, readerOf(p))) return false;
  if (doc.ownerSubject !== null && doc.ownerSubject === p.subject) return doc.visibility !== "project" || canPublish(p, project);
  return doc.visibility === "project" && isKnowledgeAdmin(p, project);
}

/** Namespace a principal's own documents live in. Source ids are unique per (tenant, project, namespace). */
export function namespaceOf(p: Principal): string {
  if (p.method === "service" && p.serviceId) return `connector:${p.serviceId}`;
  return `user:${p.subject}`;
}
