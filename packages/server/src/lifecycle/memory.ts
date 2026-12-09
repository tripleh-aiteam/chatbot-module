/**
 * DEMO-ONLY lifecycle store: the same semantics as lifecycle/postgres.ts, in process memory. Every method body that
 * changes data runs synchronously between its first and last line (no awaits), so each operation is atomic, also
 * against the memory queue worker. Nothing survives a restart (including the ledger and the clean-up jobs).
 */
import type { MemoryQueueStore } from "../queue/memory.js";
import type { MemConversation, MemoryConversationStore } from "../storage/memory.js";
import { publicMessage } from "../storage/memory.js";
import type { Owner, StoredAttachment } from "../storage/types.js";
import {
  ownerHash,
  type Activation,
  type CleanupJob,
  type CleanupStatus,
  type DeleteResult,
  type DeletionReason,
  type ExpiryGuard,
  type ExportData,
  type LedgerEntry,
  type LifecycleStore,
  type RetentionCounts,
  type RetentionRunRecord,
} from "./types.js";

const NONE: DeleteResult = { deleted: false, alreadyDeleted: false, runIds: [], attachmentsDeleted: 0, attachmentsKept: 0 };

interface MemJob extends CleanupJob {
  state: "pending" | "done";
  nextAttemptAt: number;
  lockedBy?: string;
  leaseUntil?: number;
  lastErrorCode?: string;
}

export class MemoryLifecycleStore implements LifecycleStore {
  private readonly deletions = new Map<string, LedgerEntry>();
  private readonly jobs = new Map<string, MemJob>();
  private readonly activations = new Map<string, Activation>();
  private readonly runs: RetentionRunRecord[] = [];
  private readonly locks = new Set<string>();
  private nextJob = 1;

  constructor(
    private readonly conversations: MemoryConversationStore,
    private readonly queue: MemoryQueueStore,
  ) {}

  private owns(c: MemConversation, o: Owner) {
    return c.tenantId === o.tenantId && c.projectId === o.projectId && c.userId === o.subject;
  }

  async deleteConversation(owner: Owner, cid: string): Promise<DeleteResult> {
    const c = this.conversations.conversationSync(cid);
    if (!c || !this.owns(c, owner)) {
      const led = this.deletions.get(cid);
      return { ...NONE, alreadyDeleted: !!led && led.tenantId === owner.tenantId && led.projectId === owner.projectId && led.ownerHash === ownerHash(owner) };
    }
    return this.purge(c, "user");
  }

  async deleteById(projectId: string, cid: string, reason: DeletionReason, guard?: ExpiryGuard) {
    const c = this.conversations.conversationSync(cid);
    if (!c || c.projectId !== projectId) return NONE;
    if (guard) {
      const at = new Date(c.updatedAt);
      if (!(at < guard.cutoff)) return { ...NONE, skipped: "not_expired" as const };
      if (this.queue.activeSync(cid) && at >= guard.activeCutoff) return { ...NONE, skipped: "active" as const };
    }
    return this.purge(c, reason);
  }

  /** Synchronous: conversation, messages, queue, runs, unshared attachments, ledger entry and clean-up jobs at once. */
  private purge(c: MemConversation, reason: DeletionReason): DeleteResult {
    const cid = c.id;
    const refs = new Set<string>(this.queue.attachmentRefsSync({ only: cid }));
    for (const m of this.conversations.messagesSync(cid)) for (const a of m.attachments ?? []) refs.add(a.id);
    const elsewhere = this.usedElsewhere(cid);
    const deletable: StoredAttachment[] = [];
    let kept = 0;
    for (const id of refs) {
      const a = this.conversations.attachmentSync(id);
      if (!a) continue;
      if (elsewhere.has(id)) kept++;
      else deletable.push(a);
    }
    const runIds = this.queue.purgeSync(cid);
    this.conversations.purgeSync(cid);
    this.removeAttachments(deletable, cid);
    if (!this.deletions.has(cid)) {
      this.deletions.set(cid, {
        conversationId: cid,
        tenantId: c.tenantId,
        projectId: c.projectId,
        ownerHash: ownerHash({ tenantId: c.tenantId, projectId: c.projectId, subject: c.userId }),
        reason,
        attachmentIds: deletable.map((a) => a.id),
        deletedAt: new Date().toISOString(),
      });
    }
    return { deleted: true, alreadyDeleted: false, runIds, attachmentsDeleted: deletable.length, attachmentsKept: kept };
  }

  /** Attachment ids used by any other conversation (messages or queue items). */
  private usedElsewhere(cid: string | null): Set<string> {
    const out = this.queue.attachmentRefsSync(cid === null ? {} : { except: cid });
    for (const conv of this.conversations.conversationsSync()) {
      if (conv.id === cid) continue;
      for (const m of this.conversations.messagesSync(conv.id)) for (const a of m.attachments ?? []) out.add(a.id);
    }
    return out;
  }

  private removeAttachments(list: StoredAttachment[], _cid: string | null) {
    for (const a of list) {
      this.conversations.deleteAttachmentSync(a.id);
      const id = String(this.nextJob++);
      this.jobs.set(id, { id, projectId: a.projectId, storageKey: a.storageKey, attempts: 0, state: "pending", nextAttemptAt: Date.now() });
    }
  }

  async readForExport(owner: Owner, cid: string, maxMessages: number): Promise<ExportData | null | "too_large"> {
    const c = this.conversations.conversationSync(cid);
    if (!c || !this.owns(c, owner)) return null;
    const messages = this.conversations.messagesSync(cid);
    if (messages.length > maxMessages) return "too_large";
    return {
      conversation: { id: c.id, projectId: c.projectId, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, ...(c.branchedFrom ? { branchedFrom: { ...c.branchedFrom } } : {}) },
      messages: messages.map((m) => ({ ...publicMessage(m), provenance: m.provenance, sourceRefs: [...m.sourceRefs] })),
      items: this.queue.itemsSync(cid),
      queue: this.queue.stateSync(cid),
      actionRuns: this.conversations.actionRunsSync(messages.map((m) => m.id)),
    };
  }

  // --- clean-up outbox ------------------------------------------------------------------------------------------------
  async claimCleanup(workerId: string, projectIds: string[], limit: number, leaseMs: number): Promise<CleanupJob[]> {
    const now = Date.now();
    const out: CleanupJob[] = [];
    for (const j of this.jobs.values()) {
      if (out.length >= limit) break;
      if (j.state !== "pending" || !projectIds.includes(j.projectId) || j.nextAttemptAt > now || (j.leaseUntil && j.leaseUntil >= now)) continue;
      j.lockedBy = workerId;
      j.leaseUntil = now + leaseMs;
      j.attempts++;
      out.push({ id: j.id, projectId: j.projectId, storageKey: j.storageKey, attempts: j.attempts });
    }
    return out;
  }

  async completeCleanup(jobId: string, workerId: string): Promise<boolean> {
    const j = this.jobs.get(jobId);
    if (!j || j.lockedBy !== workerId || j.state !== "pending") return false;
    j.state = "done";
    j.lockedBy = undefined;
    j.leaseUntil = undefined;
    return true;
  }

  async failCleanup(jobId: string, workerId: string, errorCode: string, retryInMs: number): Promise<void> {
    const j = this.jobs.get(jobId);
    if (!j || j.lockedBy !== workerId || j.state !== "pending") return;
    j.lastErrorCode = errorCode.slice(0, 40);
    j.nextAttemptAt = Date.now() + retryInMs;
    j.lockedBy = undefined;
    j.leaseUntil = undefined;
  }

  async cleanupStatus(projectIds: string[]): Promise<CleanupStatus> {
    const mine = [...this.jobs.values()].filter((j) => projectIds.includes(j.projectId));
    const failing = mine.filter((j) => j.state === "pending" && j.lastErrorCode);
    return { pending: mine.filter((j) => j.state === "pending").length, failing: failing.length, done: mine.filter((j) => j.state === "done").length, lastErrorCode: failing.at(-1)?.lastErrorCode };
  }

  async retryCleanupNow(projectIds: string[]): Promise<number> {
    let n = 0;
    for (const j of this.jobs.values()) {
      if (j.state === "pending" && projectIds.includes(j.projectId)) {
        j.nextAttemptAt = Date.now();
        n++;
      }
    }
    return n;
  }

  // --- retention -----------------------------------------------------------------------------------------------------
  private expired(projectId: string, guard: ExpiryGuard): MemConversation[] {
    return this.conversations
      .conversationsSync()
      .filter((c) => c.projectId === projectId && new Date(c.updatedAt) < guard.cutoff && !(new Date(c.updatedAt) >= guard.activeCutoff && this.queue.activeSync(c.id)))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
  }

  private unattached(projectId: string, cutoff: Date): StoredAttachment[] {
    const used = this.usedElsewhere(null);
    return this.conversations
      .attachmentsSync()
      .filter((a) => a.projectId === projectId && a.createdAtMs < cutoff.getTime() && !used.has(a.id))
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
  }

  async retentionCounts(projectId: string, guard: ExpiryGuard | null, uploadCutoff: Date | null): Promise<RetentionCounts> {
    const out: RetentionCounts = { conversations: 0, messages: 0, queueItems: 0, attachments: 0, deferredActive: 0, unattachedUploads: 0 };
    if (guard) {
      const exp = this.expired(projectId, guard);
      const ids = new Set(exp.map((c) => c.id));
      out.conversations = exp.length;
      out.messages = exp.reduce((n, c) => n + this.conversations.messagesSync(c.id).length, 0);
      out.queueItems = exp.reduce((n, c) => n + this.queue.itemsSync(c.id).length, 0);
      const refs = new Set<string>();
      const other = new Set<string>();
      for (const conv of this.conversations.conversationsSync()) {
        const target = ids.has(conv.id) ? refs : other;
        for (const m of this.conversations.messagesSync(conv.id)) for (const a of m.attachments ?? []) target.add(a.id);
        for (const a of this.queue.attachmentRefsSync({ only: conv.id })) target.add(a);
      }
      out.attachments = [...refs].filter((id) => !other.has(id) && this.conversations.attachmentSync(id)).length;
      out.deferredActive = this.conversations.conversationsSync().filter((c) => c.projectId === projectId && new Date(c.updatedAt) < guard.cutoff && !ids.has(c.id)).length;
    }
    if (uploadCutoff) out.unattachedUploads = this.unattached(projectId, uploadCutoff).length;
    return out;
  }

  async expiredConversationIds(projectId: string, guard: ExpiryGuard, limit: number): Promise<string[]> {
    return this.expired(projectId, guard)
      .slice(0, limit)
      .map((c) => c.id);
  }

  async expireUnattachedUploads(projectId: string, cutoff: Date, limit: number): Promise<number> {
    const list = this.unattached(projectId, cutoff).slice(0, limit);
    this.removeAttachments(list, null);
    return list.length;
  }

  async getActivation(projectId: string): Promise<Activation | null> {
    return this.activations.get(projectId) ?? null;
  }

  async setActivation(projectId: string, a: Omit<Activation, "projectId" | "activatedAt"> | null): Promise<void> {
    if (!a) this.activations.delete(projectId);
    else this.activations.set(projectId, { ...a, projectId, activatedAt: new Date().toISOString() });
  }

  async withRetentionLock<T>(projectId: string, fn: () => Promise<T>): Promise<T | "busy"> {
    if (this.locks.has(projectId)) return "busy";
    this.locks.add(projectId);
    try {
      return await fn();
    } finally {
      this.locks.delete(projectId);
    }
  }

  async recordRetentionRun(run: RetentionRunRecord): Promise<void> {
    this.runs.push({ ...run });
    if (this.runs.length > 500) this.runs.shift();
  }

  async lastRetentionRuns(projectId: string, limit: number): Promise<RetentionRunRecord[]> {
    return this.runs
      .filter((r) => r.projectId === projectId)
      .slice(-limit)
      .reverse();
  }

  async ledger(opts: { since?: Date; projectIds?: string[] } = {}): Promise<LedgerEntry[]> {
    return [...this.deletions.values()].filter((e) => (!opts.since || new Date(e.deletedAt) >= opts.since) && (!opts.projectIds || opts.projectIds.includes(e.projectId)));
  }

  async reapply(entries: LedgerEntry[]): Promise<{ conversations: number; attachments: number }> {
    let conversations = 0;
    let attachments = 0;
    for (const e of entries) {
      if (!this.deletions.has(e.conversationId)) this.deletions.set(e.conversationId, { ...e });
      const c = this.conversations.conversationSync(e.conversationId);
      if (c) {
        attachments += this.purge(c, "reapplied").attachmentsDeleted;
        conversations++;
      }
      const used = this.usedElsewhere(e.conversationId);
      const back = e.attachmentIds.map((id) => this.conversations.attachmentSync(id)).filter((a): a is StoredAttachment => !!a && !used.has(a.id));
      this.removeAttachments(back, e.conversationId);
      attachments += back.length;
    }
    return { conversations, attachments };
  }

  async setActivity(owner: Owner, cid: string, at: Date): Promise<boolean> {
    const c = this.conversations.conversationSync(cid);
    if (!c || !this.owns(c, owner)) return false;
    this.conversations.touchSync(cid, at.toISOString());
    return true;
  }
}
