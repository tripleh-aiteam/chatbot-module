/**
 * The queue worker: claims eligible items and generates their answers. One per server process; any number of
 * processes may share one PostgreSQL database.
 *
 * Guarantees (see docs/ARCHITECTURE.md "Message queue"):
 *  - at most one active run per conversation: the claim is atomic (row lock + a partial unique index on running runs);
 *  - no transaction is open while the model is called: claim, start, heartbeat and finish are short operations;
 *  - every write after the claim is fenced by (run id, worker id, state = running): a worker that lost its run (lease
 *    expired and recovered elsewhere) cannot save a result, and stops generating at its next heartbeat;
 *  - a lost run is never re-generated automatically once the model was called (its outcome is unknown); only an
 *    explicit Retry by the owner starts a new attempt.
 * Not guaranteed: exactly-once model calls. A provider may receive a request whose answer is never saved (crash,
 * lost lease, shutdown), and an explicit Retry calls it again.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { StreamEvent } from "@triple-h/chatbot/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { Principal } from "../auth/types.js";
import { ownerOf, type ChatService } from "../chat-service.js";
import type { ProjectConfig, ProjectRegistry } from "../projects.js";
import type { ConversationStore, Provenance } from "../storage/types.js";
import type { QueueEvents } from "./events.js";
import type { AuthSnapshot, Claim, QueueStore, RunOutcome } from "./types.js";

export interface WorkerOptions {
  workerId?: string;
  /** How long a claimed run stays owned without a heartbeat (default 30 s). */
  leaseMs?: number;
  /** Heartbeat and text checkpoint interval (default 1.5 s). Must be well below leaseMs. */
  heartbeatMs?: number;
  /** Answers this process generates at the same time (default 8). */
  concurrency?: number;
  /** Conversations of one owner answered at the same time, across all processes (default 3). */
  maxActivePerOwner?: number;
  /** Time limit of one answer (default 5 minutes); longer runs are stopped and marked failed. */
  maxRunMs?: number;
  /** Poll interval for claims and lease recovery (default 1 s). */
  tickMs?: number;
}

interface LocalRun {
  runId: string;
  conversationId: string;
  controller: AbortController;
  messageId?: string;
  text: string;
  saved: string;
  reason?: "cancelled" | "lost" | "deleted" | "timeout" | "shutdown";
  modelCalled: boolean;
  heartbeat?: Promise<void>;
  done?: Promise<void>;
}

export interface WorkerDeps {
  store: QueueStore & { listen?: (fn: (conversationId: string) => void) => Promise<() => Promise<void>> };
  chat: ChatService;
  projects: ProjectRegistry;
  conversations: ConversationStore;
  events: QueueEvents;
  log: FastifyBaseLogger;
}

export class QueueWorker {
  readonly workerId: string;
  private readonly opts: Required<Omit<WorkerOptions, "workerId">>;
  private readonly runs = new Map<string, LocalRun>();
  private timer?: NodeJS.Timeout;
  private draining = false;
  private again = false;
  private stopped = false;
  private started = false;
  private unlisten?: () => Promise<void>;

  constructor(
    private readonly deps: WorkerDeps,
    opts: WorkerOptions = {},
  ) {
    this.workerId = opts.workerId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.opts = {
      leaseMs: opts.leaseMs ?? 30_000,
      heartbeatMs: opts.heartbeatMs ?? 1_500,
      concurrency: opts.concurrency ?? 8,
      maxActivePerOwner: opts.maxActivePerOwner ?? 3,
      maxRunMs: opts.maxRunMs ?? 300_000,
      tickMs: opts.tickMs ?? 1_000,
    };
    if (this.opts.heartbeatMs * 3 > this.opts.leaseMs) throw new Error("queue: heartbeatMs must be at most a third of leaseMs");
  }

  async start(): Promise<void> {
    this.started = true;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs);
    this.timer.unref?.();
    if (this.deps.store.listen) {
      try {
        this.unlisten = await this.deps.store.listen((payload) => {
          if (payload.startsWith("deleted:")) {
            // deleted through another process: stop local answers now, end this process's streams
            const cid = payload.slice(8);
            this.abortConversation(cid);
            this.deps.events.deleted(cid);
            return;
          }
          const cid = payload;
          this.deps.events.changed(cid);
          // a Stop issued through another process: check the cancel flag now instead of at the next heartbeat
          for (const r of this.runs.values()) if (r.conversationId === cid) void this.beat(r);
          this.kick();
        });
      } catch (e) {
        this.deps.log.warn({ err: (e as Error).message }, "queue: LISTEN failed; relying on polling");
      }
    }
    await this.tick();
  }

  /** Stop claiming; interrupt local runs (their partial text is kept; the conversation pauses for a decision). */
  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const r of this.runs.values()) this.abort(r, "shutdown");
    await Promise.allSettled([...this.runs.values()].map((r) => r.done));
    await this.unlisten?.();
  }

  /** Text generated so far by a run of THIS process (snapshots prefer it to the last checkpoint). */
  liveText(runId: string): string | undefined {
    return this.runs.get(runId)?.text;
  }

  /** Abort a local run at once after Stop (other processes see the cancel flag at their next heartbeat or NOTIFY). */
  cancelLocal(runId: string): void {
    const r = this.runs.get(runId);
    if (r) this.abort(r, "cancelled");
  }

  /**
   * The conversation was deleted: abort its local answers. Nothing they produce can be saved (their run rows are gone,
   * so every fenced write fails); a model request already sent is not recalled.
   */
  abortConversation(conversationId: string): void {
    for (const r of this.runs.values()) if (r.conversationId === conversationId) this.abort(r, "deleted");
  }

  kick(): void {
    if (this.stopped || !this.started) return;
    if (this.draining) {
      this.again = true;
      return;
    }
    this.draining = true;
    void this.drain()
      .catch((e) => this.deps.log.error({ err: (e as Error).message }, "queue: claim failed"))
      .finally(() => {
        this.draining = false;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Recover expired leases, then claim. Exposed for tests. */
  async tick(): Promise<void> {
    if (this.stopped || !this.started) return;
    try {
      for (const cid of await this.deps.store.recoverExpired(this.deps.projects.ids())) this.deps.events.changed(cid);
    } catch (e) {
      this.deps.log.error({ err: (e as Error).message }, "queue: lease recovery failed");
    }
    this.kick();
  }

  /** Resolves when no claim loop or local run is active (tests). */
  async idle(): Promise<void> {
    for (;;) {
      await Promise.allSettled([...this.runs.values()].map((r) => r.done));
      if (!this.draining && !this.runs.size) return;
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  private async drain(): Promise<void> {
    while (!this.stopped && this.runs.size < this.opts.concurrency) {
      const { claim, changed } = await this.deps.store.claim(this.workerId, this.opts.leaseMs, this.opts.maxActivePerOwner, this.deps.projects.ids());
      for (const cid of changed) this.deps.events.changed(cid);
      if (!claim) return;
      this.launch(claim);
    }
  }

  private launch(claim: Claim): void {
    const local: LocalRun = { runId: claim.runId, conversationId: claim.conversationId, controller: new AbortController(), text: "", saved: "", modelCalled: false };
    this.runs.set(claim.runId, local);
    local.done = this.execute(claim, local)
      .catch((e) => this.deps.log.error({ err: (e as Error).message, run: claim.runId }, "queue: run failed unexpectedly"))
      .finally(() => {
        this.runs.delete(claim.runId);
        this.kick();
      });
  }

  private abort(r: LocalRun, reason: NonNullable<LocalRun["reason"]>): void {
    r.reason ??= reason;
    r.controller.abort();
  }

  /** Extend the lease, save the text so far, and learn about Stop or lost ownership. Never overlaps itself. */
  private beat(r: LocalRun): Promise<void> {
    if (r.heartbeat) return r.heartbeat;
    r.heartbeat = (async () => {
      try {
        const text = r.messageId && r.text !== r.saved ? r.text : undefined;
        const res = await this.deps.store.heartbeat(r.runId, this.workerId, this.opts.leaseMs, text);
        if (!res.owned) this.abort(r, "lost");
        else {
          if (text !== undefined) r.saved = text;
          if (res.cancelRequested) this.abort(r, "cancelled");
        }
      } catch (e) {
        this.deps.log.warn({ err: (e as Error).message, run: r.runId }, "queue: heartbeat failed");
      } finally {
        r.heartbeat = undefined;
      }
    })();
    return r.heartbeat;
  }

  private async execute(claim: Claim, r: LocalRun): Promise<void> {
    const { store, events, conversations, chat, log } = this.deps;
    const cid = claim.conversationId;
    const principal: Principal = { ...claim.principal };
    const project = this.deps.projects.get(principal.projectId);
    const hb = setInterval(() => void this.beat(r), this.opts.heartbeatMs);
    const limit = setTimeout(() => this.abort(r, "timeout"), this.opts.maxRunMs);
    let citations: RunOutcome["citations"] = [];
    let sourceRefs: string[] = [];
    const provenance = (): Provenance => (sourceRefs.length ? "tracked" : "none");
    const failed = (code: string, message: string): RunOutcome => ({ state: "failed", text: r.text, citations, provenance: provenance(), sourceRefs, error: { code, message }, providerStarted: r.modelCalled });
    let outcome: RunOutcome | null = null;
    try {
      const started = await store.startRun(claim.runId, this.workerId);
      if (!started) {
        r.reason = "lost";
        return;
      }
      r.messageId = started.answerMessageId;
      events.event(cid, { event: "run.started", data: { runId: claim.runId, itemId: claim.item.id, userMessageId: started.userMessageId, messageId: started.answerMessageId } });
      events.changed(cid);

      const refused = project ? stillAuthorized(project, claim.principal) : "project_unavailable";
      const owner = ownerOf(principal);
      if (refused || !project) {
        outcome = failed(refused ?? "project_unavailable", "Your access to this project could not be confirmed, so no answer was generated.");
      } else if (!(await conversations.getConversation(owner, cid))) {
        outcome = failed("conversation_not_found", "This conversation no longer exists.");
      } else {
        const attachments = claim.item.attachmentIds.length ? await conversations.getAttachments(owner, claim.item.attachmentIds) : [];
        if (attachments.length !== claim.item.attachmentIds.length) {
          outcome = failed("attachment_not_found", "An attachment of this message is no longer available.");
        } else {
          const earlier = (await conversations.listMessages(cid, (project.historyMessages ?? 12) + 2)).filter((m) => m.id !== started.userMessageId && m.id !== started.answerMessageId);
          const emit = (e: StreamEvent) => {
            if (e.event === "token") {
              const offset = r.text.length;
              r.text += e.data.delta;
              events.event(cid, { event: "run.token", data: { runId: claim.runId, messageId: started.answerMessageId, offset, delta: e.data.delta } });
            } else if (e.event === "citations") {
              events.event(cid, { event: "run.citations", data: { runId: claim.runId, messageId: started.answerMessageId, citations: e.data.citations } });
            } else if (e.event === "action") {
              events.event(cid, { event: "run.action", data: { runId: claim.runId, messageId: started.answerMessageId, action: e.data.action } });
            }
          };
          const res = await chat.runQueued(
            project,
            principal,
            { conversationId: cid, message: claim.item.content, ...claim.item.options, attachments, earlier },
            emit,
            r.controller.signal,
            async () => {
              const ok = await store.markProviderStarted(claim.runId, this.workerId);
              if (!ok) this.abort(r, "lost");
              r.modelCalled = ok;
              return ok;
            },
          );
          citations = res.citations;
          sourceRefs = res.sourceRefs;
          r.text = res.text || r.text;
          if (res.status === "complete") outcome = { state: "completed", text: res.text, citations, provenance: provenance(), sourceRefs, actions: res.actions };
          else if (res.status === "error") outcome = failed(res.error?.code ?? "failed", res.error?.message ?? "The answer failed.");
          else outcome = this.stoppedOutcome(r, citations, provenance(), sourceRefs);
          if (outcome && res.answeredBy) outcome = { ...outcome, answeredBy: res.answeredBy };
        }
      }
    } catch (e) {
      log.error({ err: (e as Error).message, run: claim.runId }, "queue: run failed");
      outcome = r.controller.signal.aborted ? this.stoppedOutcome(r, citations, provenance(), sourceRefs) : failed("internal", "Something went wrong on the server.");
    } finally {
      clearInterval(hb);
      clearTimeout(limit);
      await r.heartbeat;
    }
    if (r.reason === "deleted") {
      // The conversation was deleted while answering: nothing is saved (the fenced writes would fail anyway).
      log.info({ run: claim.runId }, "queue: conversation deleted while answering; the answer was discarded");
      return;
    }
    if (!outcome || r.reason === "lost") {
      // Ownership lost (lease expired and the run was recovered elsewhere): this worker must not save anything.
      log.warn({ run: claim.runId }, "queue: run ownership lost; its result was discarded");
      events.changed(cid);
      return;
    }
    const committed = await store.finish(claim.runId, this.workerId, outcome);
    if (!committed) log.warn({ run: claim.runId }, "queue: run ownership lost before finishing; its result was discarded");
    else events.event(cid, { event: "run.finished", data: { runId: claim.runId, itemId: claim.item.id, messageId: r.messageId ?? "", state: outcome.state } });
    events.changed(cid);
  }

  private stoppedOutcome(r: LocalRun, citations: RunOutcome["citations"], provenance: Provenance, sourceRefs: string[]): RunOutcome | null {
    switch (r.reason) {
      case "cancelled":
        return { state: "cancelled", text: r.text, citations, provenance, sourceRefs };
      case "timeout":
        return { state: "failed", text: r.text, citations, provenance, sourceRefs, error: { code: "time_limit", message: "The answer took longer than the time limit and was stopped." }, providerStarted: r.modelCalled };
      case "shutdown":
        return { state: "interrupted", text: r.text, citations, provenance, sourceRefs, error: { code: "server_shutdown", message: "The server was restarted while this answer was being generated. It was not repeated automatically." } };
      default:
        return null;
    }
  }
}

/**
 * Identity policy when a queued item starts. The snapshot is the owner's most recent VERIFIED identity, and the claim
 * already checked that its authorization window (token expiry) has not passed. Here the project's CURRENT configuration
 * must still accept that identity. Returns a refusal code, or null.
 */
export function stillAuthorized(project: ProjectConfig, p: AuthSnapshot): string | null {
  if (p.projectId !== project.id) return "not_a_member";
  if (project.auth.kind === "demo") return p.demo ? null : "not_a_member";
  if (p.demo) return "demo_identity_refused";
  if (project.auth.tenant && project.auth.tenant !== p.tenantId) return "not_a_member";
  if (p.serviceId && !(project.auth.services ?? []).some((s) => s.id === p.serviceId)) return "service_revoked";
  if (!p.serviceId && !project.auth.jwt) return "not_a_member";
  return null;
}
