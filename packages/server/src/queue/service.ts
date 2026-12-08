/**
 * Queue operations as the HTTP routes use them: input validation, submission fingerprints, the authorization window,
 * live snapshots, and worker wake-ups. Every method takes the VERIFIED principal and works only on that owner's
 * conversation (tenant + project + subject); other owners get 404, never another queue.
 */
import { createHash, randomUUID } from "node:crypto";
import type { QueueItem, QueueSnapshot } from "@triple-h/chatbot/protocol";
import type { Principal } from "../auth/types.js";
import { ChatError, MAX_ATTACHMENTS_PER_MESSAGE, ownerOf, validateMessage } from "../chat-service.js";
import type { ProjectConfig } from "../projects.js";
import type { ConversationStore } from "../storage/types.js";
import type { QueueEvents } from "./events.js";
import { authSnapshot, QueueError, type Authorization, type ItemOptions, type QueueLimits, type QueueStore } from "./types.js";
import type { QueueWorker } from "./worker.js";

export const DEFAULT_MAX_PENDING = 10;
const SUBMISSION_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const MAX_CONTEXT_BYTES = 4_096;

export interface QueueServiceOptions {
  /**
   * Identities without an expiry (demo, trusted backends): how long after the owner's last request queued items may
   * still start (default 5 minutes). Verified user tokens use their own expiry.
   */
  authWindowMs?: number;
}

export interface SubmitBody {
  clientSubmissionId?: unknown;
  message?: unknown;
  attachmentIds?: unknown;
  language?: unknown;
  useKnowledge?: unknown;
  context?: unknown;
}

export class QueueService {
  private readonly authWindowMs: number;

  constructor(
    readonly store: QueueStore,
    readonly worker: QueueWorker,
    readonly events: QueueEvents,
    private readonly conversations: ConversationStore,
    opts: QueueServiceOptions = {},
  ) {
    this.authWindowMs = opts.authWindowMs ?? 5 * 60_000;
  }

  limits(project: ProjectConfig): QueueLimits {
    return { maxPending: project.queue?.maxPending ?? DEFAULT_MAX_PENDING };
  }

  /**
   * Actions that can START work (submit, resume, retry, skip) need a token that has not expired. The JWT check allows
   * a little clock skew (clockToleranceSeconds); here there is none, so a just-expired token can never restart a
   * paused queue: the user signs in again first.
   */
  requireLiveSession(p: Principal): void {
    if (p.expiresAt !== undefined && p.expiresAt <= Date.now()) {
      throw new ChatError(401, "token_expired", "Your sign-in has expired. Sign in again, then try again.");
    }
  }

  /** The authorization this request establishes: the verified identity, valid until the token expires. */
  authorization(p: Principal): Authorization {
    return { snapshot: authSnapshot(p), validUntil: new Date(p.expiresAt ?? Date.now() + this.authWindowMs) };
  }

  async requireConversation(p: Principal, conversationId: string) {
    const c = await this.conversations.getConversation(ownerOf(p), conversationId);
    if (!c) throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");
    return c;
  }

  /** Every authenticated queue request of the owner refreshes the window in which queued items may start. */
  async touch(p: Principal, conversationId: string): Promise<void> {
    await this.store.touch(ownerOf(p), conversationId, this.authorization(p));
  }

  async snapshot(project: ProjectConfig, p: Principal, conversationId: string): Promise<QueueSnapshot> {
    const s = await this.store.snapshot(ownerOf(p), conversationId, this.limits(project));
    if (s.active) {
      // a run of this process: its live text is newer than the last checkpoint
      const live = this.worker.liveText(s.active.runId);
      if (live !== undefined && live.length >= s.active.text.length) s.active = { ...s.active, text: live };
    }
    return s;
  }

  getItem(p: Principal, conversationId: string, itemId: string) {
    return this.store.getItem(ownerOf(p), conversationId, itemId);
  }

  async submit(project: ProjectConfig, p: Principal, conversationId: string, body: SubmitBody, opts: { generateId?: boolean } = {}) {
    this.requireLiveSession(p);
    const clientSubmissionId = body.clientSubmissionId === undefined && opts.generateId ? randomUUID() : body.clientSubmissionId;
    if (typeof clientSubmissionId !== "string" || !SUBMISSION_ID.test(clientSubmissionId)) {
      throw new ChatError(400, "invalid_submission_id", "clientSubmissionId is required: 1-100 letters, digits or . _ : -");
    }
    const content = validateMessage({ message: body.message as string });
    const attachmentIds = await this.checkAttachments(project, p, body.attachmentIds);
    const options = parseOptions(body);
    const fingerprint = createHash("sha256").update(JSON.stringify({ content, attachmentIds, options })).digest("hex");
    const res = await this.store.submit(ownerOf(p), conversationId, { clientSubmissionId, fingerprint, content, attachmentIds, options }, this.authorization(p), this.limits(project));
    this.events.changed(conversationId);
    this.worker.kick();
    return res;
  }

  async edit(project: ProjectConfig, p: Principal, conversationId: string, itemId: string, body: { message?: unknown; attachmentIds?: unknown; version?: unknown }): Promise<QueueItem> {
    const version = requireVersion(body.version);
    const content = validateMessage({ message: body.message as string });
    const current = await this.store.getItem(ownerOf(p), conversationId, itemId);
    if (!current) throw new QueueError(404, "queue_item_not_found", "This queued message does not exist.");
    const attachmentIds = body.attachmentIds === undefined ? current.attachmentIds : await this.checkAttachments(project, p, body.attachmentIds);
    const item = await this.store.edit(ownerOf(p), conversationId, itemId, version, { content, attachmentIds });
    this.events.changed(conversationId);
    return item;
  }

  async remove(p: Principal, conversationId: string, itemId: string, version: unknown): Promise<QueueItem> {
    const item = await this.store.remove(ownerOf(p), conversationId, itemId, requireVersion(version));
    this.events.changed(conversationId);
    return item;
  }

  async clear(p: Principal, conversationId: string, upToPosition: unknown): Promise<number> {
    if (upToPosition !== undefined && (typeof upToPosition !== "number" || !Number.isInteger(upToPosition) || upToPosition < 0)) {
      throw new ChatError(400, "invalid_position", "upToPosition must be a non-negative integer.");
    }
    const n = await this.store.clear(ownerOf(p), conversationId, upToPosition as number | undefined);
    this.events.changed(conversationId);
    return n;
  }

  async stop(p: Principal, conversationId: string): Promise<void> {
    const { runId } = await this.store.stop(ownerOf(p), conversationId);
    if (runId) this.worker.cancelLocal(runId);
    this.events.changed(conversationId);
  }

  async resume(p: Principal, conversationId: string): Promise<void> {
    this.requireLiveSession(p);
    await this.store.resume(ownerOf(p), conversationId, this.authorization(p));
    this.events.changed(conversationId);
    this.worker.kick();
  }

  async retry(p: Principal, conversationId: string, itemId: string, version: unknown): Promise<QueueItem> {
    this.requireLiveSession(p);
    const item = await this.store.retry(ownerOf(p), conversationId, itemId, requireVersion(version), this.authorization(p));
    this.events.changed(conversationId);
    this.worker.kick();
    return item;
  }

  async skip(p: Principal, conversationId: string, itemId: string, version: unknown): Promise<QueueItem> {
    this.requireLiveSession(p);
    const item = await this.store.skip(ownerOf(p), conversationId, itemId, requireVersion(version), this.authorization(p));
    this.events.changed(conversationId);
    this.worker.kick();
    return item;
  }

  private async checkAttachments(project: ProjectConfig, p: Principal, raw: unknown): Promise<string[]> {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) throw new ChatError(400, "invalid_attachments", "attachmentIds must be a list of ids.");
    const ids = [...new Set(raw as string[])];
    if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new ChatError(400, "too_many_attachments", `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.`);
    if (ids.length && !project.attachments?.enabled) throw new ChatError(400, "attachments_disabled", "This project does not accept attachments.");
    // ownership: only the owner's own uploads (checked again when the item starts)
    const found = ids.length ? await this.conversations.getAttachments(ownerOf(p), ids) : [];
    if (found.length !== ids.length) throw new ChatError(400, "attachment_not_found", "One or more attachments were not found.");
    return ids;
  }
}

function requireVersion(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw new ChatError(400, "version_required", "Send the item's current version.");
  return n;
}

function parseOptions(body: SubmitBody): ItemOptions {
  const o: ItemOptions = {};
  if (body.language === "en" || body.language === "ko" || body.language === "auto") o.language = body.language;
  if (typeof body.useKnowledge === "boolean") o.useKnowledge = body.useKnowledge;
  if (body.context && typeof body.context === "object" && !Array.isArray(body.context)) {
    const json = JSON.stringify(body.context);
    if (Buffer.byteLength(json) > MAX_CONTEXT_BYTES) throw new ChatError(413, "context_too_large", `context is larger than ${MAX_CONTEXT_BYTES} bytes.`);
    o.context = JSON.parse(json);
  }
  return o;
}
