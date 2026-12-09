/**
 * DEMO-ONLY queue store: the same semantics as the PostgreSQL store (ordering, idempotency, fencing, leases, recovery),
 * in process memory. Every method body runs synchronously between its first and last line (no awaits), so each
 * operation is atomic. Nothing survives a restart: snapshots say durable: false.
 */
import { randomUUID } from "node:crypto";
import type { QueueItem, QueuePauseReason, QueueSnapshot } from "@triple-h/chatbot/protocol";
import type { MemoryConversationStore } from "../storage/memory.js";
import type { Owner } from "../storage/types.js";
import {
  PAUSE_MESSAGES,
  QueueError,
  noDecision,
  notFound,
  notPending,
  stale,
  type AuthSnapshot,
  type Authorization,
  type Claim,
  type ItemOptions,
  type NewItem,
  type QueueLimits,
  type QueueStore,
  type RunOutcome,
} from "./types.js";

interface MemQueue {
  conversationId: string;
  owner: Owner;
  state: "idle" | "running" | "paused";
  pauseReason?: QueuePauseReason;
  nextPosition: number;
  version: number;
  auth: AuthSnapshot;
  validUntil: number;
  updatedAt: number;
}

interface MemItem extends QueueItem {
  owner: Owner;
  fingerprint: string;
  options: ItemOptions;
  lastRunId?: string;
}

interface MemRun {
  id: string;
  itemId: string;
  conversationId: string;
  attempt: number;
  previousRunId?: string;
  workerId: string;
  state: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  outcome?: string;
  cancelRequested: boolean;
  providerStarted: boolean;
  answerMessageId?: string;
  text: string;
  leaseUntil: number;
}

const sameOwner = (a: Owner, b: Owner) => a.tenantId === b.tenantId && a.projectId === b.projectId && a.subject === b.subject;

export class MemoryQueueStore implements QueueStore {
  readonly durable = false;
  private queues = new Map<string, MemQueue>();
  private items = new Map<string, MemItem>();
  private runs = new Map<string, MemRun>();

  constructor(private readonly conversations: MemoryConversationStore) {}

  private queueOf(owner: Owner, conversationId: string): MemQueue | undefined {
    const q = this.queues.get(conversationId);
    return q && sameOwner(q.owner, owner) ? q : undefined;
  }

  private ensure(owner: Owner, conversationId: string, auth: Authorization): MemQueue {
    let q = this.queues.get(conversationId);
    if (q && !sameOwner(q.owner, owner)) throw new QueueError(404, "conversation_not_found", "This conversation does not exist for this user.");
    if (!q) {
      q = { conversationId, owner, state: "idle", nextPosition: 1, version: 1, auth: auth.snapshot, validUntil: auth.validUntil.getTime(), updatedAt: Date.now() };
      this.queues.set(conversationId, q);
    }
    return q;
  }

  private bump(q: MemQueue) {
    q.version++;
    q.updatedAt = Date.now();
  }

  private itemsOf(conversationId: string): MemItem[] {
    return [...this.items.values()].filter((i) => i.conversationId === conversationId).sort((a, b) => a.position - b.position);
  }

  private ownedItem(owner: Owner, conversationId: string, itemId: string): MemItem {
    const item = this.items.get(itemId);
    if (!item || item.conversationId !== conversationId || !sameOwner(item.owner, owner)) throw notFound();
    return item;
  }

  private touchItem(item: MemItem) {
    item.version++;
    item.updatedAt = new Date().toISOString();
  }

  private refreshAuth(q: MemQueue, auth: Authorization) {
    q.auth = auth.snapshot;
    q.validUntil = auth.validUntil.getTime();
  }

  async touch(owner: Owner, conversationId: string, auth: Authorization): Promise<void> {
    if (!this.conversations.conversationSync(conversationId)) throw new QueueError(404, "conversation_not_found", "This conversation does not exist for this user.");
    this.refreshAuth(this.ensure(owner, conversationId, auth), auth);
  }

  async submit(owner: Owner, conversationId: string, n: NewItem, auth: Authorization, limits: QueueLimits) {
    if (!this.conversations.conversationSync(conversationId)) throw new QueueError(404, "conversation_not_found", "This conversation does not exist for this user.");
    const q = this.ensure(owner, conversationId, auth);
    this.refreshAuth(q, auth);
    const existing = this.itemsOf(conversationId).find((i) => sameOwner(i.owner, owner) && i.clientSubmissionId === n.clientSubmissionId);
    if (existing) {
      if (existing.fingerprint !== n.fingerprint) throw new QueueError(409, "idempotency_conflict", "This submission id was already used for a different message.", pub(existing));
      return { item: pub(existing), created: false };
    }
    if (!this.conversations.hasAttachmentsSync(owner, n.attachmentIds)) throw new QueueError(400, "attachment_not_found", "One or more attachments were not found.");
    if (this.itemsOf(conversationId).filter((i) => i.state === "queued").length >= limits.maxPending) {
      throw new QueueError(429, "queue_full", `At most ${limits.maxPending} messages can wait in this conversation.`);
    }
    const now = new Date().toISOString();
    const item: MemItem = {
      id: randomUUID(),
      conversationId,
      clientSubmissionId: n.clientSubmissionId,
      position: q.nextPosition++,
      state: "queued",
      content: n.content,
      attachmentIds: [...n.attachmentIds],
      version: 1,
      attempts: 0,
      needsDecision: false,
      createdAt: now,
      updatedAt: now,
      owner,
      fingerprint: n.fingerprint,
      options: n.options,
    };
    this.items.set(item.id, item);
    this.bump(q);
    this.conversations.touchSync(conversationId);
    return { item: pub(item), created: true };
  }

  async snapshot(owner: Owner, conversationId: string, limits: QueueLimits): Promise<QueueSnapshot> {
    const q = this.queueOf(owner, conversationId);
    if (!q) return { conversationId, state: "idle", version: 0, limit: limits.maxPending, pending: [], attention: [], durable: false };
    const items = this.itemsOf(conversationId);
    const running = items.find((i) => i.state === "running");
    const run = running?.lastRunId ? this.runs.get(running.lastRunId) : undefined;
    return {
      conversationId,
      state: q.state,
      pauseReason: q.state === "paused" ? q.pauseReason : undefined,
      pauseMessage: q.state === "paused" && q.pauseReason ? PAUSE_MESSAGES[q.pauseReason] : undefined,
      version: q.version,
      limit: limits.maxPending,
      pending: items.filter((i) => i.state === "queued").map(pub),
      active: running && run ? { item: pub(running), runId: run.id, messageId: run.answerMessageId, text: run.text, cancelRequested: run.cancelRequested } : undefined,
      attention: items.filter((i) => i.needsDecision).map(pub),
      durable: false,
      authValidUntil: new Date(q.validUntil).toISOString(),
    };
  }

  async getItem(owner: Owner, conversationId: string, itemId: string): Promise<QueueItem | null> {
    const item = this.items.get(itemId);
    return item && item.conversationId === conversationId && sameOwner(item.owner, owner) ? pub(item) : null;
  }

  async edit(owner: Owner, conversationId: string, itemId: string, version: number, patch: { content: string; attachmentIds: string[] }) {
    const item = this.ownedItem(owner, conversationId, itemId);
    if (item.state !== "queued") throw notPending(pub(item));
    if (item.version !== version) throw stale(pub(item));
    if (!this.conversations.hasAttachmentsSync(owner, patch.attachmentIds)) throw new QueueError(400, "attachment_not_found", "One or more attachments were not found.");
    this.conversations.touchSync(conversationId);
    item.content = patch.content;
    item.attachmentIds = [...patch.attachmentIds];
    this.touchItem(item);
    this.bump(this.queues.get(conversationId)!);
    return pub(item);
  }

  async remove(owner: Owner, conversationId: string, itemId: string, version: number) {
    const item = this.ownedItem(owner, conversationId, itemId);
    if (item.state !== "queued") throw notPending(pub(item));
    if (item.version !== version) throw stale(pub(item));
    item.state = "cancelled";
    item.error = { code: "removed", message: "Removed before it ran." };
    this.touchItem(item);
    this.bump(this.queues.get(conversationId)!);
    return pub(item);
  }

  async clear(owner: Owner, conversationId: string, upToPosition?: number): Promise<number> {
    const q = this.queueOf(owner, conversationId);
    if (!q) return 0;
    let n = 0;
    for (const item of this.itemsOf(conversationId)) {
      if (item.state === "queued" && (upToPosition === undefined || item.position <= upToPosition)) {
        item.state = "cancelled";
        item.error = { code: "cleared", message: "Cleared before it ran." };
        this.touchItem(item);
        n++;
      }
    }
    if (n) this.bump(q);
    return n;
  }

  async stop(owner: Owner, conversationId: string) {
    const q = this.queueOf(owner, conversationId);
    if (!q) return {};
    const run = [...this.runs.values()].find((r) => r.conversationId === conversationId && r.state === "running");
    if (run) run.cancelRequested = true;
    q.state = "paused";
    q.pauseReason = "stopped";
    this.bump(q);
    return { runId: run?.id };
  }

  private resumeQueue(q: MemQueue) {
    q.state = this.hasActiveRun(q.conversationId) ? "running" : "idle";
    q.pauseReason = undefined;
    this.bump(q);
  }

  private hasActiveRun(conversationId: string) {
    return [...this.runs.values()].some((r) => r.conversationId === conversationId && r.state === "running");
  }

  async resume(owner: Owner, conversationId: string, auth: Authorization): Promise<void> {
    const q = this.ensure(owner, conversationId, auth);
    this.refreshAuth(q, auth);
    for (const item of this.itemsOf(conversationId)) {
      if (item.needsDecision) {
        item.needsDecision = false;
        this.touchItem(item);
      }
    }
    this.resumeQueue(q);
  }

  async retry(owner: Owner, conversationId: string, itemId: string, version: number, auth: Authorization) {
    const item = this.ownedItem(owner, conversationId, itemId);
    if (!item.needsDecision) throw noDecision(pub(item));
    if (item.version !== version) throw stale(pub(item));
    const q = this.ensure(owner, conversationId, auth);
    this.refreshAuth(q, auth);
    item.state = "queued";
    item.needsDecision = false;
    item.error = undefined;
    this.touchItem(item);
    this.resumeQueue(q);
    return pub(item);
  }

  async skip(owner: Owner, conversationId: string, itemId: string, version: number, auth: Authorization) {
    const item = this.ownedItem(owner, conversationId, itemId);
    if (!item.needsDecision) throw noDecision(pub(item));
    if (item.version !== version) throw stale(pub(item));
    const q = this.ensure(owner, conversationId, auth);
    this.refreshAuth(q, auth);
    item.needsDecision = false;
    this.touchItem(item);
    if (!this.itemsOf(conversationId).some((i) => i.needsDecision)) this.resumeQueue(q);
    else this.bump(q);
    return pub(item);
  }

  // --- worker side -------------------------------------------------------------------------------------------------
  async claim(workerId: string, leaseMs: number, maxActivePerOwner: number, projectIds: string[]): Promise<{ claim: Claim | null; changed: string[] }> {
    const changed: string[] = [];
    const now = Date.now();
    const candidates = [...this.queues.values()].filter((q) => q.state === "idle" && projectIds.includes(q.owner.projectId)).sort((a, b) => a.updatedAt - b.updatedAt);
    for (const q of candidates) {
      const next = this.itemsOf(q.conversationId).find((i) => i.state === "queued");
      if (!next || this.hasActiveRun(q.conversationId)) continue;
      if (q.validUntil <= now) {
        q.state = "paused";
        q.pauseReason = "auth_required";
        this.bump(q);
        changed.push(q.conversationId);
        continue;
      }
      const activeForOwner = [...this.runs.values()].filter((r) => r.state === "running" && sameOwner(this.queues.get(r.conversationId)!.owner, q.owner)).length;
      if (activeForOwner >= maxActivePerOwner) continue;
      const run: MemRun = {
        id: randomUUID(),
        itemId: next.id,
        conversationId: q.conversationId,
        attempt: next.attempts + 1,
        previousRunId: next.lastRunId,
        workerId,
        state: "running",
        cancelRequested: false,
        providerStarted: false,
        text: "",
        leaseUntil: now + leaseMs,
      };
      this.runs.set(run.id, run);
      next.state = "running";
      next.attempts++;
      next.lastRunId = run.id;
      this.touchItem(next);
      q.state = "running";
      this.bump(q);
      changed.push(q.conversationId);
      return { claim: { runId: run.id, workerId, attempt: run.attempt, conversationId: q.conversationId, item: { ...pub(next), options: next.options }, principal: q.auth }, changed };
    }
    return { claim: null, changed };
  }

  private owned(runId: string, workerId: string): MemRun | undefined {
    const r = this.runs.get(runId);
    return r && r.workerId === workerId && r.state === "running" ? r : undefined;
  }

  async startRun(runId: string, workerId: string) {
    const run = this.owned(runId, workerId);
    if (!run) return null;
    const item = this.items.get(run.itemId)!;
    if (!item.userMessageId) {
      item.userMessageId = this.conversations.addMessageSync({ conversationId: item.conversationId, role: "user", content: item.content, attachmentIds: item.attachmentIds }).id;
    }
    const answer = this.conversations.addMessageSync({ conversationId: item.conversationId, role: "assistant", content: "", status: "streaming" });
    // provisional: a lost run's partial text is withheld from model history until finish() records its sources
    this.conversations.updateMessageSync(answer.id, { provenance: "unknown" });
    item.answerMessageId = answer.id;
    run.answerMessageId = answer.id;
    this.touchItem(item);
    this.bump(this.queues.get(run.conversationId)!);
    return { userMessageId: item.userMessageId, answerMessageId: answer.id };
  }

  async markProviderStarted(runId: string, workerId: string) {
    const run = this.owned(runId, workerId);
    if (!run) return false;
    run.providerStarted = true;
    return true;
  }

  async heartbeat(runId: string, workerId: string, leaseMs: number, text?: string) {
    const run = this.owned(runId, workerId);
    if (!run) return { owned: false, cancelRequested: false };
    run.leaseUntil = Date.now() + leaseMs;
    if (text !== undefined && run.answerMessageId) {
      run.text = text;
      this.conversations.updateMessageSync(run.answerMessageId, { content: text });
    }
    return { owned: true, cancelRequested: run.cancelRequested };
  }

  async finish(runId: string, workerId: string, o: RunOutcome): Promise<boolean> {
    const run = this.owned(runId, workerId);
    if (!run) return false;
    run.state = o.state;
    run.text = o.text;
    const item = this.items.get(run.itemId)!;
    const q = this.queues.get(run.conversationId)!;
    if (run.answerMessageId) {
      this.conversations.updateMessageSync(run.answerMessageId, {
        content: o.text,
        citations: o.citations.length ? o.citations : undefined,
        status: o.state === "completed" ? "complete" : o.state === "cancelled" ? "cancelled" : o.state === "interrupted" ? "interrupted" : "error",
        provenance: o.provenance,
        sourceRefs: o.sourceRefs,
        actions: o.state === "completed" && o.actions?.length ? o.actions : undefined,
        answeredBy: o.answeredBy,
      });
    }
    item.state = o.state;
    item.error = o.state === "failed" || o.state === "interrupted" ? o.error : undefined;
    item.needsDecision = o.state === "failed" || o.state === "interrupted";
    this.touchItem(item);
    applyFinish(q, o);
    this.bump(q);
    this.conversations.touchSync(run.conversationId);
    return true;
  }

  async recoverExpired(projectIds: string[]): Promise<string[]> {
    const now = Date.now();
    const changed = new Set<string>();
    for (const run of this.runs.values()) {
      if (run.state !== "running" || run.leaseUntil > now) continue;
      if (!projectIds.includes(this.queues.get(run.conversationId)!.owner.projectId)) continue;
      const item = this.items.get(run.itemId)!;
      const q = this.queues.get(run.conversationId)!;
      run.state = "interrupted";
      if (!run.providerStarted) {
        // nothing was generated: the item simply waits again (no decision needed)
        run.outcome = "lost_before_model_call";
        if (run.answerMessageId) this.conversations.updateMessageSync(run.answerMessageId, { status: "interrupted" });
        item.state = "queued";
        this.touchItem(item);
        if (q.state === "running") q.state = "idle";
      } else {
        run.outcome = "lost_after_model_call";
        if (run.answerMessageId) this.conversations.updateMessageSync(run.answerMessageId, { status: "interrupted", content: run.text });
        item.state = "interrupted";
        item.needsDecision = true;
        item.error = { code: "outcome_unknown", message: "The server lost this answer while it was being generated. It was not repeated automatically." };
        this.touchItem(item);
        q.state = "paused";
        q.pauseReason = "recovery";
      }
      this.bump(q);
      changed.add(run.conversationId);
    }
    return [...changed];
  }

  async close(): Promise<void> {}

  // --- synchronous helpers for the memory lifecycle store ------------------------------------------------------------
  /** Removes the conversation's queue, items and runs. Returns the runs that were active (their fences now fail). */
  purgeSync(conversationId: string): string[] {
    const active: string[] = [];
    for (const [id, r] of this.runs) {
      if (r.conversationId !== conversationId) continue;
      if (r.state === "running") active.push(id);
      this.runs.delete(id);
    }
    for (const [id, i] of this.items) if (i.conversationId === conversationId) this.items.delete(id);
    this.queues.delete(conversationId);
    return active;
  }

  itemsSync(conversationId: string): QueueItem[] {
    return this.itemsOf(conversationId).map(pub);
  }

  /** Attachment ids linked by queue items, optionally only those of one conversation or of every other one. */
  attachmentRefsSync(filter: { only?: string; except?: string } = {}): Set<string> {
    const out = new Set<string>();
    for (const i of this.items.values()) {
      if (filter.only !== undefined && i.conversationId !== filter.only) continue;
      if (filter.except !== undefined && i.conversationId === filter.except) continue;
      for (const a of i.attachmentIds) out.add(a);
    }
    return out;
  }

  /** A run is answering now (lease valid). */
  activeSync(conversationId: string, now = Date.now()): boolean {
    return [...this.runs.values()].some((r) => r.conversationId === conversationId && r.state === "running" && r.leaseUntil > now);
  }

  stateSync(conversationId: string): Pick<QueueSnapshot, "state" | "pauseReason"> {
    const q = this.queues.get(conversationId);
    return { state: q?.state ?? "idle", pauseReason: q?.state === "paused" ? q.pauseReason : undefined };
  }
}

/** The conversation's next state after a run ends (shared rule, mirrored in SQL in postgres.ts). */
function applyFinish(q: { state: "idle" | "running" | "paused"; pauseReason?: QueuePauseReason }, o: RunOutcome) {
  if (o.state === "interrupted") {
    q.state = "paused";
    q.pauseReason = "recovery";
  } else if (o.state === "failed") {
    q.state = "paused";
    q.pauseReason = "failed";
  } else if (o.state === "cancelled") {
    if (q.state === "running") {
      q.state = "paused";
      q.pauseReason = "stopped";
    }
  } else if (q.state === "running") {
    q.state = "idle";
  }
}

function pub(i: MemItem): QueueItem {
  return {
    id: i.id,
    conversationId: i.conversationId,
    clientSubmissionId: i.clientSubmissionId,
    position: i.position,
    state: i.state,
    content: i.content,
    attachmentIds: [...i.attachmentIds],
    version: i.version,
    attempts: i.attempts,
    userMessageId: i.userMessageId,
    answerMessageId: i.answerMessageId,
    error: i.error ? { ...i.error } : undefined,
    needsDecision: i.needsDecision,
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
  };
}
