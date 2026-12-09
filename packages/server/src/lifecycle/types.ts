/**
 * Conversation data lifecycle: export, deletion, file clean-up and retention. Storage contract shared by PostgreSQL
 * (durable, multi-process) and memory (demo). See docs/DATA_LIFECYCLE.md for what each operation covers.
 *
 * Deletion is ONE atomic store operation: it removes the conversation's rows (conversation, messages, queue items,
 * runs, queue state), removes the metadata of attachments no other conversation uses, writes the deletion ledger entry
 * and the clean-up jobs for the attachment files. Physical file removal happens afterwards, through those jobs (retried
 * until done). Removing the run rows is what stops late workers: every worker write is fenced by its run row.
 */
import { createHash } from "node:crypto";
import type { Conversation, QueueItem, QueueSnapshot } from "@triple-h/chatbot/protocol";
import type { ActionRun, Owner, StoredMessage } from "../storage/types.js";

export type DeletionReason = "user" | "retention" | "operator" | "reapplied";

export interface DeleteResult {
  /** True when this call deleted the conversation. */
  deleted: boolean;
  /** True when the same owner had already deleted it (the request is repeated; nothing more happens). */
  alreadyDeleted: boolean;
  /** Runs that were active (their workers are told to stop; their results can no longer be saved). */
  runIds: string[];
  /** Attachments removed with the conversation (files queued for clean-up). */
  attachmentsDeleted: number;
  /** Attachments kept because another conversation of the owner still uses them. */
  attachmentsKept: number;
}

/** A retention candidate check, re-done under lock just before the conversation is deleted. */
export interface ExpiryGuard {
  /** Delete only if the last meaningful activity is older than this. */
  cutoff: Date;
  /**
   * Bounded policy for active runs: a conversation with a running answer is deferred while that answer's lease is
   * valid, but only while its last activity is newer than this. Older ones are deleted anyway (the run is cancelled).
   */
  activeCutoff: Date;
}

export interface CleanupJob {
  id: string;
  projectId: string;
  storageKey: string;
  attempts: number;
}

export interface CleanupStatus {
  pending: number;
  /** Pending jobs that failed at least once (retried with backoff). */
  failing: number;
  done: number;
  lastErrorCode?: string;
}

export interface RetentionCounts {
  conversations: number;
  messages: number;
  queueItems: number;
  /** Attachments that would be deleted with those conversations (not used elsewhere). */
  attachments: number;
  /** Expired conversations with an answer running now (deferred within the bounded grace period). */
  deferredActive: number;
  /** Uploads never linked to any message, older than the upload expiry (when enabled). */
  unattachedUploads: number;
}

export interface Activation {
  projectId: string;
  policyHash: string;
  policy: unknown;
  expectedCount: number;
  activatedBy: string;
  activatedAt: string;
}

export interface RetentionRunRecord {
  projectId: string;
  workerId: string;
  startedAt: string;
  finishedAt?: string;
  conversationsDeleted: number;
  uploadsDeleted: number;
  deferredActive: number;
  errorCode?: string;
}

/** Ledger entry: ids and scope only. Never message text, titles, file names or the owner's subject. */
export interface LedgerEntry {
  conversationId: string;
  tenantId: string;
  projectId: string;
  ownerHash: string;
  reason: DeletionReason;
  attachmentIds: string[];
  deletedAt: string;
}

export interface ExportData {
  conversation: Conversation;
  messages: StoredMessage[];
  /** Every queue item of the conversation (pending, removed, failed, answered), oldest first. */
  items: QueueItem[];
  queue: Pick<QueueSnapshot, "state" | "pauseReason">;
  /** Server-tool runs of this conversation's messages (2.8.1), for the export's inert outcome records. */
  actionRuns: ActionRun[];
}

export interface LifecycleStore {
  /** Delete one of the owner's conversations. Not found (or another owner's): { deleted: false, alreadyDeleted: false }. */
  deleteConversation(owner: Owner, conversationId: string): Promise<DeleteResult>;
  /** Operator/retention deletion by id within a project. With a guard, the expiry is re-checked under lock. */
  deleteById(projectId: string, conversationId: string, reason: DeletionReason, guard?: ExpiryGuard): Promise<DeleteResult & { skipped?: "not_expired" | "active" }>;

  /**
   * One consistent read of everything an export contains. "too_large" when the conversation has more than
   * maxMessages messages (the export is refused rather than silently cut).
   */
  readForExport(owner: Owner, conversationId: string, maxMessages: number): Promise<ExportData | null | "too_large">;

  // --- clean-up outbox --------------------------------------------------------------------------------------------
  /** Claims due jobs of these projects (each job is processed by one worker at a time; the lease expires otherwise). */
  claimCleanup(workerId: string, projectIds: string[], limit: number, leaseMs: number): Promise<CleanupJob[]>;
  completeCleanup(jobId: string, workerId: string): Promise<boolean>;
  /** Release a failed job; it becomes due again after `retryInMs`, measured on the STORE's clock (no host/database clock skew). */
  failCleanup(jobId: string, workerId: string, errorCode: string, retryInMs: number): Promise<void>;
  cleanupStatus(projectIds: string[]): Promise<CleanupStatus>;
  /** Make pending jobs due now (operator "retry now"). */
  retryCleanupNow(projectIds: string[]): Promise<number>;

  // --- retention ---------------------------------------------------------------------------------------------------
  retentionCounts(projectId: string, guard: ExpiryGuard | null, uploadCutoff: Date | null): Promise<RetentionCounts>;
  /** Expired candidates, oldest first (re-checked under lock by deleteById). */
  expiredConversationIds(projectId: string, guard: ExpiryGuard, limit: number): Promise<string[]>;
  /** Deletes up to `limit` unlinked uploads created before the cutoff (metadata now, files through clean-up jobs). */
  expireUnattachedUploads(projectId: string, cutoff: Date, limit: number): Promise<number>;
  getActivation(projectId: string): Promise<Activation | null>;
  setActivation(projectId: string, a: Omit<Activation, "projectId" | "activatedAt"> | null): Promise<void>;
  /** Runs fn while holding the project's retention lock across all server processes; "busy" when another holds it. */
  withRetentionLock<T>(projectId: string, fn: () => Promise<T>): Promise<T | "busy">;
  recordRetentionRun(run: RetentionRunRecord): Promise<void>;
  lastRetentionRuns(projectId: string, limit: number): Promise<RetentionRunRecord[]>;

  // --- ledger (restore) ---------------------------------------------------------------------------------------------
  ledger(opts?: { since?: Date; projectIds?: string[] }): Promise<LedgerEntry[]>;
  /**
   * After a restore: deletes again every conversation and attachment of the ledger that exists again, queues their
   * files for clean-up, and puts the entries back into the ledger. Idempotent.
   */
  reapply(entries: LedgerEntry[]): Promise<{ conversations: number; attachments: number }>;

  // --- development only (review page and tests; the routes exist only in development) -------------------------------
  /** Sets a conversation's last activity (fictional data only). */
  setActivity(owner: Owner, conversationId: string, at: Date): Promise<boolean>;
}

export class LifecycleError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LifecycleError";
  }
}

/** One-way, deterministic owner reference for the ledger (no subject is stored). */
export function ownerHash(o: Owner): string {
  return createHash("sha256").update(`${o.tenantId}\u0000${o.projectId}\u0000${o.subject}`).digest("hex");
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
