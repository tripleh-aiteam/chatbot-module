/**
 * Server-authoritative message queue: storage contract shared by PostgreSQL (durable) and memory (demo) stores.
 *
 * Every operation is atomic in its store (one SQL transaction holding the conversation's queue row lock; in memory,
 * synchronous code without awaits). The worker (worker.ts) never holds a transaction open while a model is called:
 * claim, start, heartbeat/checkpoint and finish are separate short operations, and every write a worker makes after
 * claiming is FENCED by (runId, workerId, state = running). A worker that lost its run can never commit a result.
 */
import type { AnsweredBy, ChatAction, Citation, QueueItem, QueuePauseReason, QueueSnapshot } from "@triple-h/chatbot/protocol";
import type { Principal } from "../auth/types.js";
import type { Owner, Provenance } from "../storage/types.js";

/** The owner's verified identity as the queue keeps it. Never a token. */
export type AuthSnapshot = Pick<Principal, "subject" | "tenantId" | "projectId" | "roles" | "groups" | "method" | "demo" | "serviceId">;

export function authSnapshot(p: Principal): AuthSnapshot {
  return { subject: p.subject, tenantId: p.tenantId, projectId: p.projectId, roles: [...p.roles], groups: [...p.groups], method: p.method, demo: p.demo, serviceId: p.serviceId };
}

/** Options kept with a queued item. Non-sensitive; never the assembled prompt or retrieved evidence. */
export interface ItemOptions {
  language?: "en" | "ko" | "auto";
  useKnowledge?: boolean;
  context?: Record<string, unknown>;
}

export interface NewItem {
  clientSubmissionId: string;
  fingerprint: string;
  content: string;
  attachmentIds: string[];
  options: ItemOptions;
}

/** Fresh authorization from the request that is calling (refreshes the window in which queued items may start). */
export interface Authorization {
  snapshot: AuthSnapshot;
  validUntil: Date;
}

export interface Claim {
  runId: string;
  workerId: string;
  attempt: number;
  conversationId: string;
  item: QueueItem & { options: ItemOptions };
  /** Identity to run with: the owner's most recent verified authorization (checked unexpired at claim time). */
  principal: AuthSnapshot;
}

export type RunOutcome = (
  | { state: "completed"; text: string; citations: Citation[]; provenance: Provenance; sourceRefs: string[]; actions?: ChatAction[] }
  | { state: "cancelled"; text: string; citations: Citation[]; provenance: Provenance; sourceRefs: string[] }
  | { state: "failed"; text: string; citations: Citation[]; provenance: Provenance; sourceRefs: string[]; error: { code: string; message: string }; providerStarted: boolean }
  /** The server shut down while answering: the partial text is kept; the conversation pauses for a decision. */
  | { state: "interrupted"; text: string; citations: Citation[]; provenance: Provenance; sourceRefs: string[]; error: { code: string; message: string } }
) & { /** Which provider wrote the text (2.7). */ answeredBy?: AnsweredBy };

export interface QueueLimits {
  /** Pending items per conversation (server-enforced). */
  maxPending: number;
}

export interface QueueStore {
  readonly durable: boolean;

  /** Refresh the owner's authorization (creates the conversation's queue row when missing). */
  touch(owner: Owner, conversationId: string, auth: Authorization): Promise<void>;
  /**
   * Idempotent by clientSubmissionId. Throws QueueError idempotency_conflict / queue_full. Submitting while the queue
   * is paused is allowed: the item waits until Resume.
   */
  submit(owner: Owner, conversationId: string, item: NewItem, auth: Authorization, limits: QueueLimits): Promise<{ item: QueueItem; created: boolean }>;
  snapshot(owner: Owner, conversationId: string, limits: QueueLimits): Promise<QueueSnapshot>;
  /** One item of the owner's conversation (any state), or null. */
  getItem(owner: Owner, conversationId: string, itemId: string): Promise<QueueItem | null>;
  edit(owner: Owner, conversationId: string, itemId: string, version: number, patch: { content: string; attachmentIds: string[] }): Promise<QueueItem>;
  remove(owner: Owner, conversationId: string, itemId: string, version: number): Promise<QueueItem>;
  /** Cancels pending items; with upToPosition only those the caller had seen (position <= upToPosition). */
  clear(owner: Owner, conversationId: string, upToPosition?: number): Promise<number>;
  /** Pauses the queue and asks the active run (if any) to stop. Returns the active run id. */
  stop(owner: Owner, conversationId: string): Promise<{ runId?: string }>;
  /** Resumes a paused queue; failed/interrupted items waiting for a decision are skipped. */
  resume(owner: Owner, conversationId: string, auth: Authorization): Promise<void>;
  /** Puts a failed/interrupted item back in the queue (a new, explicit attempt) and resumes. */
  retry(owner: Owner, conversationId: string, itemId: string, version: number, auth: Authorization): Promise<QueueItem>;
  /** Leaves a failed/interrupted item as it is and resumes. */
  skip(owner: Owner, conversationId: string, itemId: string, version: number, auth: Authorization): Promise<QueueItem>;

  // --- worker side ---------------------------------------------------------------------------------------------------
  /**
   * Atomically claims the next eligible item of ONE idle conversation (oldest position first) and creates its run.
   * Conversations whose owner's authorization has lapsed are paused (auth_required) instead. Returns null when nothing
   * is eligible. `maxActivePerOwner` bounds the conversations of one owner that run at the same time. Only items of
   * `projectIds` (the projects this server is configured for) are claimed.
   */
  claim(workerId: string, leaseMs: number, maxActivePerOwner: number, projectIds: string[]): Promise<{ claim: Claim | null; changed: string[] }>;
  /** Fenced. Creates the user message (first attempt only) and the streaming answer message. Null when the run was lost. */
  startRun(runId: string, workerId: string): Promise<{ userMessageId: string; answerMessageId: string } | null>;
  /** Fenced. Durably records that the model is about to be called. False when the run was lost. */
  markProviderStarted(runId: string, workerId: string): Promise<boolean>;
  /** Fenced. Extends the lease and saves the answer text so far. */
  heartbeat(runId: string, workerId: string, leaseMs: number, text?: string): Promise<{ owned: boolean; cancelRequested: boolean }>;
  /** Fenced. Commits the outcome of the run, its message and item, and the conversation's next state. */
  finish(runId: string, workerId: string, outcome: RunOutcome): Promise<boolean>;
  /**
   * Runs whose lease expired (their worker stopped or lost contact). Never re-runs a model call whose outcome is unknown:
   *  - the model had not been called yet: the item goes back to the queue (nothing was generated);
   *  - the model had been called: run and item become "interrupted", the conversation pauses for a decision.
   * Returns the affected conversation ids.
   */
  recoverExpired(projectIds: string[]): Promise<string[]>;
  close(): Promise<void>;
}

export class QueueError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly item?: QueueItem,
  ) {
    super(message);
    this.name = "QueueError";
  }
}

export const PAUSE_MESSAGES: Record<QueuePauseReason, string> = {
  stopped: "Stopped. Pending messages wait until you press Resume.",
  failed: "An answer failed. Retry it, or skip it to continue with the next message.",
  auth_required: "Your sign-in expired before the next message could start. Sign in again, then press Resume.",
  recovery: "An answer was interrupted (for example the server restarted) and its outcome is unknown. Retry it or skip it.",
};

export const notFound = () => new QueueError(404, "queue_item_not_found", "This queued message does not exist.");
export const stale = (item: QueueItem) => new QueueError(409, "stale_version", "This message was changed elsewhere. Reload and try again.", item);
export const notPending = (item: QueueItem) => new QueueError(409, "not_pending", "This message has already started or finished, so it can no longer be changed.", item);
export const noDecision = (item: QueueItem) => new QueueError(409, "no_decision_pending", "This message is not waiting for a retry or skip decision.", item);
