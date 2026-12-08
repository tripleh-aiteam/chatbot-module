/**
 * Conversation data lifecycle as the API, the command line and the scheduler use it. See docs/DATA_LIFECYCLE.md.
 *
 *  LifecycleService   export and owner deletion (HTTP); tells this process's queue worker and event streams at once
 *  CleanupWorker      removes attachment files queued by deletions (outbox), with retries and backoff
 *  RetentionService   dry run, explicit activation, bounded sweeps under a cross-process lock
 *  RetentionScheduler runs activated policies on a schedule (CHATBOT_RETENTION_INTERVAL_MINUTES, default 60)
 */
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { AttachmentRef, ConversationDeleteResponse, ExportFormat } from "@triple-h/chatbot/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { AttachmentStorage } from "../attachments/index.js";
import type { Principal } from "../auth/types.js";
import { ChatError, ownerOf } from "../chat-service.js";
import type { ProjectConfig, ProjectRegistry } from "../projects.js";
import type { QueueEvents } from "../queue/events.js";
import type { QueueWorker } from "../queue/worker.js";
import type { KnowledgeStore } from "../rag/types.js";
import { publicAttachment } from "../storage/memory.js";
import type { ConversationStore } from "../storage/types.js";
import { buildExport, exportFilename, toMarkdown, visibleMessages } from "./export.js";
import { LifecycleError, type Activation, type CleanupStatus, type ExpiryGuard, type LifecycleStore, type RetentionCounts, type RetentionRunRecord } from "./types.js";

type Log = Pick<FastifyBaseLogger, "info" | "warn" | "error">;

export interface LifecycleOptions {
  /** Clean-up worker poll interval (default 30 s). Deletions also wake it at once. */
  cleanupIntervalMs?: number;
  cleanupBatch?: number;
  cleanupLeaseMs?: number;
  /** First retry delay after a failed file deletion (default 5 s), doubled per attempt up to cleanupMaxBackoffMs (1 h). */
  cleanupBaseBackoffMs?: number;
  cleanupMaxBackoffMs?: number;
  /** Retention schedule (default 60 minutes; 0 turns the schedule off — sweeps can still be run from the command line). */
  retentionIntervalMs?: number;
  retentionBatch?: number;
  retentionMaxBatches?: number;
  /** Bounded active-run policy (default 1 hour): see ExpiryGuard.activeCutoff. */
  activeGraceMs?: number;
  exportMaxMessages?: number;
  exportMaxBytes?: number;
  autoStart?: boolean;
}

const DEFAULTS = {
  cleanupIntervalMs: 30_000,
  cleanupBatch: 20,
  cleanupLeaseMs: 60_000,
  cleanupBaseBackoffMs: 5_000,
  cleanupMaxBackoffMs: 3_600_000,
  retentionIntervalMs: 3_600_000,
  retentionBatch: 100,
  retentionMaxBatches: 10,
  activeGraceMs: 3_600_000,
  exportMaxMessages: 5_000,
  exportMaxBytes: 20 * 1024 * 1024,
  autoStart: true,
};
export type ResolvedLifecycleOptions = typeof DEFAULTS;
export const resolveLifecycleOptions = (o: LifecycleOptions = {}): ResolvedLifecycleOptions => ({ ...DEFAULTS, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) });

// --- clean-up worker ----------------------------------------------------------------------------------------------------
export class CleanupWorker {
  readonly workerId = `${hostname()}:${process.pid}:cleanup:${randomUUID().slice(0, 8)}`;
  private timer?: NodeJS.Timeout;
  private running: Promise<unknown> | null = null;
  private again = false;
  private stopped = false;
  private started = false;

  constructor(
    private readonly store: LifecycleStore,
    private readonly files: AttachmentStorage,
    private readonly projectIds: () => string[],
    private readonly log: Log,
    private readonly opts: ResolvedLifecycleOptions,
  ) {}

  start(): void {
    this.started = true;
    this.timer = setInterval(() => this.kick(), this.opts.cleanupIntervalMs);
    this.timer.unref?.();
    this.kick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  /** Wake the worker (no-op until start(): tests and the command line call runOnce directly). */
  kick(): void {
    if (this.stopped || !this.started) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.runOnce()
      .catch((e) => this.log.error({ code: (e as { code?: string }).code ?? "error" }, "lifecycle: clean-up pass failed"))
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** One pass over due jobs. Idempotent: deleting a file that is already gone counts as done. */
  async runOnce(): Promise<{ done: number; failed: number }> {
    let done = 0;
    let failed = 0;
    for (;;) {
      const jobs = await this.store.claimCleanup(this.workerId, this.projectIds(), this.opts.cleanupBatch, this.opts.cleanupLeaseMs);
      if (!jobs.length) break;
      for (const job of jobs) {
        try {
          await this.files.delete(job.storageKey);
          if (await this.store.completeCleanup(job.id, this.workerId)) done++;
        } catch (e) {
          failed++;
          // only a code is recorded or logged: an error message can quote file paths
          const code = String((e as { code?: string }).code ?? "delete_failed").replace(/[^\w.-]/g, "").slice(0, 40) || "delete_failed";
          const delay = Math.min(this.opts.cleanupBaseBackoffMs * 2 ** Math.max(0, job.attempts - 1), this.opts.cleanupMaxBackoffMs);
          await this.store.failCleanup(job.id, this.workerId, code, delay);
          this.log.warn({ job: job.id, project: job.projectId, code, attempts: job.attempts, retryInMs: delay }, "lifecycle: attachment file clean-up failed; will retry");
        }
      }
      if (jobs.length < this.opts.cleanupBatch) break;
    }
    return { done, failed };
  }
}

// --- export and owner deletion ------------------------------------------------------------------------------------------
export class LifecycleService {
  constructor(
    private readonly deps: {
      store: LifecycleStore;
      conversations: ConversationStore;
      knowledge: KnowledgeStore;
      worker: QueueWorker;
      events: QueueEvents;
      cleanup: CleanupWorker;
      log: Log;
      opts: ResolvedLifecycleOptions;
    },
  ) {}

  async export(principal: Principal, conversationId: string, format: ExportFormat): Promise<{ body: string; contentType: string; filename: string }> {
    const { store, knowledge, conversations, opts } = this.deps;
    const data = await store.readForExport(ownerOf(principal), conversationId, opts.exportMaxMessages);
    if (data === null) throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");
    if (data === "too_large") throw new ChatError(413, "export_too_large", `This conversation has more than ${opts.exportMaxMessages} messages and cannot be exported in one file.`);
    const visible = await visibleMessages(knowledge, principal, data.messages);
    const itemIds = [...new Set(data.items.filter((i) => !i.userMessageId).flatMap((i) => i.attachmentIds))];
    const itemAttachments: AttachmentRef[] = itemIds.length ? (await conversations.getAttachments(ownerOf(principal), itemIds)).map(publicAttachment) : [];
    const doc = buildExport(data, visible, itemAttachments);
    const body = format === "json" ? JSON.stringify(doc, null, 2) : toMarkdown(doc);
    if (Buffer.byteLength(body) > opts.exportMaxBytes) throw new ChatError(413, "export_too_large", "This conversation is too large to export in one file.");
    return {
      body,
      contentType: format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8",
      filename: exportFilename(conversationId, format),
    };
  }

  async delete(principal: Principal, conversationId: string): Promise<ConversationDeleteResponse> {
    const r = await this.deps.store.deleteConversation(ownerOf(principal), conversationId);
    if (!r.deleted && !r.alreadyDeleted) throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");
    if (r.deleted) {
      this.afterDelete(conversationId);
      this.deps.log.info({ project: principal.projectId, stoppedAnswers: r.runIds.length, attachmentsDeleted: r.attachmentsDeleted, attachmentsKept: r.attachmentsKept }, "lifecycle: conversation deleted by its owner");
    }
    return { conversationId, deleted: true, alreadyDeleted: r.alreadyDeleted, stoppedAnswers: r.runIds.length, attachmentsDeleted: r.attachmentsDeleted, attachmentsKept: r.attachmentsKept };
  }

  /** In this process: stop the conversation's answers now, end its event streams, start the file clean-up. */
  afterDelete(conversationId: string): void {
    this.deps.worker.abortConversation(conversationId);
    this.deps.events.deleted(conversationId);
    this.deps.cleanup.kick();
  }
}

// --- retention ---------------------------------------------------------------------------------------------------------
export interface NormalizedPolicy {
  conversations: { enabled: false } | { enabled: true; maxAgeDays: number };
  unattachedUploads: { enabled: false } | { enabled: true; maxAgeHours: number };
}

export function policyOf(p: ProjectConfig): NormalizedPolicy {
  const c = p.retention?.conversations;
  const u = p.retention?.unattachedUploads;
  return {
    conversations: c?.enabled ? { enabled: true, maxAgeDays: c.maxAgeDays! } : { enabled: false },
    unattachedUploads: u?.enabled ? { enabled: true, maxAgeHours: u.maxAgeHours! } : { enabled: false },
  };
}

export const policyHash = (p: NormalizedPolicy) => createHash("sha256").update(JSON.stringify(p)).digest("hex").slice(0, 16);

export type ActivationStatus = "disabled" | "not_activated" | "active" | "policy_changed";

export interface RetentionPlan {
  projectId: string;
  policy: NormalizedPolicy;
  policyHash: string;
  status: ActivationStatus;
  activation?: Pick<Activation, "activatedAt" | "activatedBy" | "expectedCount" | "policy">;
  generatedAt: string;
  cutoffs: { conversations?: string; activeRunsDeletedAnywayBefore?: string; unattachedUploads?: string };
  counts: RetentionCounts;
  /** conversations + unattachedUploads: the number `activate` must be confirmed with. */
  total: number;
  cleanup: CleanupStatus;
  lastRuns: RetentionRunRecord[];
}

export interface SweepResult {
  projectId: string;
  status: "done" | "busy" | ActivationStatus;
  conversationsDeleted: number;
  uploadsDeleted: number;
  deferredActive: number;
  batches: number;
}

export class RetentionService {
  readonly workerId = `${hostname()}:${process.pid}:retention:${randomUUID().slice(0, 8)}`;

  constructor(
    private readonly store: LifecycleStore,
    private readonly opts: ResolvedLifecycleOptions,
    private readonly log: Log,
    /** Called for every deleted conversation (this process stops its answers and streams; others learn by NOTIFY). */
    private readonly onDeleted: (conversationId: string) => void = () => {},
  ) {}

  guards(policy: NormalizedPolicy, now: Date): { guard: ExpiryGuard | null; uploadCutoff: Date | null } {
    const guard = policy.conversations.enabled
      ? (() => {
          const cutoff = new Date(now.getTime() - policy.conversations.maxAgeDays * 86_400_000);
          return { cutoff, activeCutoff: new Date(cutoff.getTime() - this.opts.activeGraceMs) };
        })()
      : null;
    const uploadCutoff = policy.unattachedUploads.enabled ? new Date(now.getTime() - policy.unattachedUploads.maxAgeHours * 3_600_000) : null;
    return { guard, uploadCutoff };
  }

  async status(p: ProjectConfig): Promise<{ status: ActivationStatus; activation: Activation | null; policy: NormalizedPolicy; hash: string }> {
    const policy = policyOf(p);
    const hash = policyHash(policy);
    const activation = await this.store.getActivation(p.id);
    const enabled = policy.conversations.enabled || policy.unattachedUploads.enabled;
    const status: ActivationStatus = !enabled ? "disabled" : !activation ? "not_activated" : activation.policyHash === hash ? "active" : "policy_changed";
    return { status, activation, policy, hash };
  }

  /** Dry run: what a sweep would delete now. Changes nothing. */
  async plan(p: ProjectConfig, now = new Date()): Promise<RetentionPlan> {
    const { status, activation, policy, hash } = await this.status(p);
    const { guard, uploadCutoff } = this.guards(policy, now);
    const counts = await this.store.retentionCounts(p.id, guard, uploadCutoff);
    return {
      projectId: p.id,
      policy,
      policyHash: hash,
      status,
      activation: activation ? { activatedAt: activation.activatedAt, activatedBy: activation.activatedBy, expectedCount: activation.expectedCount, policy: activation.policy } : undefined,
      generatedAt: now.toISOString(),
      cutoffs: {
        conversations: guard?.cutoff.toISOString(),
        activeRunsDeletedAnywayBefore: guard?.activeCutoff.toISOString(),
        unattachedUploads: uploadCutoff?.toISOString(),
      },
      counts,
      total: counts.conversations + counts.unattachedUploads,
      cleanup: await this.store.cleanupStatus([p.id]),
      lastRuns: await this.store.lastRetentionRuns(p.id, 5),
    };
  }

  /**
   * Switch on the CURRENT policy. `confirmTotal` must equal the dry run's total right now: the operator confirms the
   * number of records that will be deleted, so a policy never starts deleting data nobody looked at.
   */
  async activate(p: ProjectConfig, confirmTotal: number, by: string): Promise<RetentionPlan> {
    const plan = await this.plan(p);
    if (plan.status === "disabled") throw new LifecycleError(400, "retention_disabled", `Project ${p.id} has no enabled retention policy in its configuration.`);
    if (!Number.isInteger(confirmTotal) || confirmTotal !== plan.total) {
      throw new LifecycleError(409, "count_mismatch", `The dry run now shows ${plan.total} record(s) to delete; confirm with exactly that number (you gave ${confirmTotal}).`);
    }
    await this.store.setActivation(p.id, { policyHash: plan.policyHash, policy: plan.policy, expectedCount: plan.total, activatedBy: by });
    this.log.info({ project: p.id, policy: plan.policyHash, total: plan.total }, "lifecycle: retention policy activated");
    return this.plan(p);
  }

  async deactivate(p: ProjectConfig): Promise<void> {
    await this.store.setActivation(p.id, null);
    this.log.info({ project: p.id }, "lifecycle: retention policy deactivated");
  }

  /** One bounded sweep (at most maxBatches x batch conversations and uploads), only for an ACTIVE policy. */
  async sweep(p: ProjectConfig, opts: { batch?: number; maxBatches?: number; now?: Date } = {}): Promise<SweepResult> {
    const { status, policy } = await this.status(p);
    const empty = { projectId: p.id, conversationsDeleted: 0, uploadsDeleted: 0, deferredActive: 0, batches: 0 };
    if (status !== "active") return { ...empty, status };
    const batch = opts.batch ?? this.opts.retentionBatch;
    const maxBatches = opts.maxBatches ?? this.opts.retentionMaxBatches;
    const res = await this.store.withRetentionLock(p.id, async () => {
      const out = { ...empty, status: "done" as const };
      const run: RetentionRunRecord = { projectId: p.id, workerId: this.workerId, startedAt: new Date().toISOString(), conversationsDeleted: 0, uploadsDeleted: 0, deferredActive: 0 };
      try {
        const { guard, uploadCutoff } = this.guards(policy, opts.now ?? new Date());
        if (guard) {
          const seen = new Set<string>();
          while (out.batches < maxBatches) {
            const ids = (await this.store.expiredConversationIds(p.id, guard, batch + seen.size)).filter((id) => !seen.has(id)).slice(0, batch);
            if (!ids.length) break;
            out.batches++;
            for (const id of ids) {
              seen.add(id);
              const r = await this.store.deleteById(p.id, id, "retention", guard);
              if (r.deleted) {
                out.conversationsDeleted++;
                this.onDeleted(id);
              }
            }
            if (ids.length < batch) break;
          }
          out.deferredActive = (await this.store.retentionCounts(p.id, guard, null)).deferredActive;
        }
        if (uploadCutoff) {
          for (let i = 0; i < maxBatches; i++) {
            const n = await this.store.expireUnattachedUploads(p.id, uploadCutoff, batch);
            out.uploadsDeleted += n;
            if (n < batch) break;
          }
        }
        Object.assign(run, { conversationsDeleted: out.conversationsDeleted, uploadsDeleted: out.uploadsDeleted, deferredActive: out.deferredActive });
        return out;
      } catch (e) {
        run.errorCode = String((e as { code?: string }).code ?? "sweep_failed").slice(0, 40);
        throw e;
      } finally {
        run.finishedAt = new Date().toISOString();
        await this.store.recordRetentionRun(run).catch(() => undefined);
        this.log.info({ project: p.id, deleted: run.conversationsDeleted, uploads: run.uploadsDeleted, deferredActive: run.deferredActive, error: run.errorCode }, "lifecycle: retention sweep finished");
      }
    });
    return res === "busy" ? { ...empty, status: "busy" } : res;
  }
}

export class RetentionScheduler {
  private timer?: NodeJS.Timeout;
  private running = false;
  private warned = new Map<string, ActivationStatus>();

  constructor(
    private readonly retention: RetentionService,
    private readonly projects: ProjectRegistry,
    private readonly log: Log,
    private readonly intervalMs: number,
    private readonly onSwept: () => void = () => {},
  ) {}

  start(): void {
    if (this.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<SweepResult[]> {
    if (this.running) return [];
    this.running = true;
    const out: SweepResult[] = [];
    try {
      for (const p of this.projects.all()) {
        try {
          const r = await this.retention.sweep(p);
          out.push(r);
          if (r.status === "not_activated" || r.status === "policy_changed") {
            if (this.warned.get(p.id) !== r.status) {
              this.log.warn(
                { project: p.id, status: r.status },
                r.status === "not_activated"
                  ? "lifecycle: a retention policy is configured but NOT active: nothing is deleted until an operator runs `chatbot-server retention plan` and `retention activate`"
                  : "lifecycle: the retention policy changed since it was activated: nothing is deleted until it is activated again (`chatbot-server retention plan`)",
              );
              this.warned.set(p.id, r.status);
            }
          } else this.warned.delete(p.id);
        } catch (e) {
          this.log.error({ project: p.id, code: (e as { code?: string }).code ?? "error" }, "lifecycle: retention sweep failed");
        }
      }
      this.onSwept();
    } finally {
      this.running = false;
    }
    return out;
  }
}
