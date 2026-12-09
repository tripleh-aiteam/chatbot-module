/**
 * DEMO-ONLY in-process storage. Nothing survives a restart. It reports persistence { mode: "memory", durable: false },
 * which /v1/health, every project's info and the React UI show, so it is never mistaken for real persistence.
 *
 * Access rules are the same as PostgreSQL's (auth/permissions.ts canRead), applied before ranking limits.
 */
import { randomUUID } from "node:crypto";
import type { Conversation, Message } from "@triple-h/chatbot/protocol";
import { canRead, type Reader } from "../auth/permissions.js";
import { terms } from "../embeddings/index.js";
import { rrf } from "../rag/index.js";
import { keywordTerms } from "../rag/query.js";
import type { AccessUpdate, ChunkPiece, DocumentInput, KnowledgeStore, StoredChunk, StoredDocument, WriteTarget } from "../rag/types.js";
import { MemoryLifecycleStore } from "../lifecycle/memory.js";
import { MemoryQueueStore } from "../queue/memory.js";
import type { ActionRun, BranchInput, BranchResult, ConversationStore, NewMessage, Owner, Provenance, Storage, StoredAttachment, StoredMessage, UsageEntry, UsageStore, UsageTotals } from "./types.js";

export type MemConversation = Conversation & { tenantId: string; userId: string; clientRequestId?: string };

export class MemoryConversationStore implements ConversationStore {
  readonly persistence = { mode: "memory", durable: false } as const;
  private conversations = new Map<string, MemConversation>();
  private messages = new Map<string, StoredMessage[]>();
  private attachments = new Map<string, StoredAttachment>();
  private attachmentCreated = new Map<string, number>();
  /** Server-tool runs (2.8), keyed "<messageId>:<index>"; removed with their conversation (purgeSync). */
  private actionRuns = new Map<string, ActionRun>();

  async claimActionRun(messageId: string, index: number, ranBy: string): Promise<{ claimed: boolean; run: ActionRun }> {
    const key = `${messageId}:${index}`;
    const existing = this.actionRuns.get(key);
    if (existing) return { claimed: false, run: { ...existing } };
    const run: ActionRun = { messageId, index, status: "running", ranBy, createdAt: new Date().toISOString() };
    this.actionRuns.set(key, run);
    return { claimed: true, run: { ...run } };
  }

  async finishActionRun(messageId: string, index: number, outcome: { status: "done" | "failed"; message?: string; error?: { code: string; message: string } }): Promise<void> {
    const run = this.actionRuns.get(`${messageId}:${index}`);
    if (run) Object.assign(run, outcome, { finishedAt: new Date().toISOString() });
  }

  /** Runs of these messages (2.8.1, for exports). */
  actionRunsSync(messageIds: string[]): ActionRun[] {
    const ids = new Set(messageIds);
    return [...this.actionRuns.values()].filter((r) => ids.has(r.messageId)).map((r) => ({ ...r }));
  }

  async getActionRun(messageId: string, index: number): Promise<ActionRun | null> {
    const run = this.actionRuns.get(`${messageId}:${index}`);
    return run ? { ...run } : null;
  }

  async createConversation(owner: Owner, title: string, clientRequestId?: string): Promise<Conversation> {
    if (clientRequestId) {
      const existing = [...this.conversations.values()].find((c) => owns(c, owner) && c.clientRequestId === clientRequestId);
      if (existing) return strip(existing);
    }
    const now = new Date().toISOString();
    const c: MemConversation = { id: randomUUID(), projectId: owner.projectId, tenantId: owner.tenantId, userId: owner.subject, title, createdAt: now, updatedAt: now, clientRequestId };
    this.conversations.set(c.id, c);
    this.messages.set(c.id, []);
    return strip(c);
  }

  async getConversation(owner: Owner, id: string): Promise<Conversation | null> {
    const c = this.conversations.get(id);
    return c && owns(c, owner) ? strip(c) : null;
  }

  async listConversations(owner: Owner, limit = 50, query?: string): Promise<Conversation[]> {
    const q = query?.toLocaleLowerCase();
    const matches = (c: MemConversation) =>
      !q ||
      c.title.toLocaleLowerCase().includes(q) ||
      (this.messages.get(c.id) ?? []).some((m) => (m.role === "user" || m.role === "assistant") && m.content.toLocaleLowerCase().includes(q));
    return [...this.conversations.values()]
      .filter((c) => owns(c, owner) && matches(c))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map(strip);
  }

  async renameConversation(owner: Owner, id: string, title: string): Promise<Conversation | null> {
    const c = this.conversations.get(id);
    if (!c || !owns(c, owner)) return null;
    c.title = title; // not activity: updatedAt (the retention clock) is unchanged
    return strip(c);
  }

  async branchConversation(owner: Owner, input: BranchInput): Promise<BranchResult> {
    const src = this.conversations.get(input.sourceId);
    if (!src || !owns(src, owner)) return { error: "not_found" };
    const list = this.messages.get(src.id) ?? [];
    const at = list.findIndex((m) => m.id === input.fromMessageId);
    if (at < 0) return { error: "message_not_found" };
    const target = list[at];
    if (target.role !== "user") return { error: "not_a_user_message" };
    const source = { content: target.content, attachments: target.attachments ?? [] };
    if (input.clientRequestId) {
      const existing = [...this.conversations.values()].find((c) => owns(c, owner) && c.clientRequestId === input.clientRequestId);
      if (existing) {
        if (existing.branchedFrom?.conversationId !== src.id || existing.branchedFrom.messageId !== target.id) return { error: "request_conflict" };
        return { conversation: strip(existing), copied: this.messages.get(existing.id)?.length ?? 0, source, created: false };
      }
    }
    const now = new Date().toISOString();
    const c: MemConversation = {
      id: randomUUID(),
      projectId: owner.projectId,
      tenantId: owner.tenantId,
      userId: owner.subject,
      title: input.title,
      createdAt: now,
      updatedAt: now,
      clientRequestId: input.clientRequestId,
      branchedFrom: { conversationId: src.id, messageId: target.id, kind: input.kind },
    };
    const copies = list.slice(0, at).map(
      (m): StoredMessage => ({
        ...structuredClone(m),
        id: randomUUID(),
        conversationId: c.id,
        status: m.status === "streaming" ? "interrupted" : m.status,
      }),
    );
    this.conversations.set(c.id, c);
    this.messages.set(c.id, copies);
    return { conversation: strip(c), copied: copies.length, source, created: true };
  }

  async addMessage(m: NewMessage): Promise<Message> {
    return publicMessage(this.addMessageSync(m));
  }

  /** Synchronous variant for the memory queue store (keeps its operations atomic). */
  addMessageSync(m: NewMessage): StoredMessage {
    const list = this.messages.get(m.conversationId);
    if (!list) throw new Error("conversation not found");
    const attachments = (m.attachmentIds ?? []).map((id) => this.attachments.get(id)).filter((a): a is StoredAttachment => !!a).map(publicAttachment);
    const msg: StoredMessage = {
      id: randomUUID(),
      conversationId: m.conversationId,
      role: m.role,
      content: m.content,
      citations: m.citations,
      attachments: attachments.length ? attachments : undefined,
      status: m.status ?? "complete",
      createdAt: new Date().toISOString(),
      provenance: "none",
      sourceRefs: [],
    };
    list.push(msg);
    const c = this.conversations.get(m.conversationId)!;
    c.updatedAt = msg.createdAt;
    return msg;
  }

  async updateMessage(id: string, patch: Partial<Pick<Message, "content" | "citations" | "status">> & { provenance?: Provenance; sourceRefs?: string[] }): Promise<void> {
    this.updateMessageSync(id, patch);
  }

  updateMessageSync(id: string, patch: Partial<Pick<Message, "content" | "citations" | "status" | "actions" | "answeredBy">> & { provenance?: Provenance; sourceRefs?: string[] }): void {
    for (const list of this.messages.values()) {
      const msg = list.find((m) => m.id === id);
      if (msg) {
        for (const [k, v] of Object.entries(patch)) if (v !== undefined) (msg as unknown as Record<string, unknown>)[k] = v;
        return;
      }
    }
  }

  async listMessages(conversationId: string, limit?: number): Promise<StoredMessage[]> {
    const list = this.messages.get(conversationId) ?? [];
    return (limit ? list.slice(-limit) : list).map((m) => ({ ...m, sourceRefs: [...m.sourceRefs] }));
  }

  async saveAttachment(a: StoredAttachment): Promise<void> {
    this.attachments.set(a.id, a);
    this.attachmentCreated.set(a.id, Date.now());
  }

  async getAttachments(owner: Owner, ids: string[]): Promise<StoredAttachment[]> {
    return ids
      .map((id) => this.attachments.get(id))
      .filter((a): a is StoredAttachment => !!a && a.tenantId === owner.tenantId && a.projectId === owner.projectId && a.userId === owner.subject);
  }

  async close(): Promise<void> {}

  // --- synchronous helpers for the memory queue and lifecycle stores (keep their operations atomic) ----------------
  conversationSync(id: string): MemConversation | undefined {
    return this.conversations.get(id);
  }

  conversationsSync(): MemConversation[] {
    return [...this.conversations.values()];
  }

  messagesSync(conversationId: string): StoredMessage[] {
    return this.messages.get(conversationId) ?? [];
  }

  /** Meaningful activity: the retention clock restarts. */
  touchSync(conversationId: string, at = new Date().toISOString()): void {
    const c = this.conversations.get(conversationId);
    if (c) c.updatedAt = at;
  }

  purgeSync(conversationId: string): void {
    for (const m of this.messages.get(conversationId) ?? []) {
      for (const key of [...this.actionRuns.keys()]) if (key.startsWith(`${m.id}:`)) this.actionRuns.delete(key);
    }
    this.conversations.delete(conversationId);
    this.messages.delete(conversationId);
  }

  attachmentsSync(): (StoredAttachment & { createdAtMs: number })[] {
    return [...this.attachments.values()].map((a) => ({ ...a, createdAtMs: this.attachmentCreated.get(a.id) ?? 0 }));
  }

  attachmentSync(id: string): StoredAttachment | undefined {
    return this.attachments.get(id);
  }

  deleteAttachmentSync(id: string): void {
    this.attachments.delete(id);
    this.attachmentCreated.delete(id);
  }

  /** Development/test helper: pretend an upload is older. */
  setAttachmentCreatedSync(id: string, at: number): void {
    if (this.attachments.has(id)) this.attachmentCreated.set(id, at);
  }

  hasAttachmentsSync(owner: Owner, ids: string[]): boolean {
    return ids.every((id) => {
      const a = this.attachments.get(id);
      return !!a && a.tenantId === owner.tenantId && a.projectId === owner.projectId && a.userId === owner.subject;
    });
  }
}

interface MemChunk {
  documentId: string;
  content: string;
  section?: string;
  page?: number;
  vector: number[];
  model: string;
  terms: Set<string>;
}

interface MemDocument extends StoredDocument {
  /** Passages joined (previews). */
  text: string;
  /** The text as ingested (reindexing). */
  body: string;
}

export class MemoryKnowledgeStore implements KnowledgeStore {
  private chunks: MemChunk[] = [];
  private docs = new Map<string, MemDocument>();

  private key(t: WriteTarget, sourceId: string) {
    return `${t.tenantId}|${t.projectId}|${t.namespace}|${sourceId}`;
  }

  async upsertDocument(target: WriteTarget, doc: DocumentInput, access: AccessUpdate | null, pieces: ChunkPiece[], vectors: number[][], model: string) {
    const existing = [...this.docs.values()].find((d) => this.key(d, d.sourceId) === this.key(target, doc.sourceId));
    const acl = access ?? (existing ? { visibility: existing.visibility, grantUsers: existing.grantUsers, grantGroups: existing.grantGroups } : { visibility: "private" as const, grantUsers: [], grantGroups: [] });
    const id = existing?.id ?? randomUUID();
    this.docs.set(id, {
      id,
      tenantId: target.tenantId,
      projectId: target.projectId,
      namespace: target.namespace,
      ownerSubject: existing ? existing.ownerSubject : target.ownerSubject,
      sourceId: doc.sourceId,
      title: doc.title,
      url: doc.url,
      ...acl,
      chunks: pieces.length,
      updatedAt: new Date().toISOString(),
      effectiveAt: doc.effectiveAt,
      text: pieces.map((p) => p.content).join("\n\n"),
      body: doc.text,
    });
    this.chunks = this.chunks.filter((c) => c.documentId !== id);
    pieces.forEach((p, i) =>
      this.chunks.push({ documentId: id, content: p.content, section: p.section, page: p.page, vector: vectors[i], model, terms: new Set(terms([doc.title, p.section, p.content].filter(Boolean).join(" "))) }),
    );
    return { documentId: id, chunks: pieces.length, created: !existing };
  }

  async findBySource(target: WriteTarget, sourceId: string): Promise<StoredDocument | null> {
    const d = [...this.docs.values()].find((x) => this.key(x, x.sourceId) === this.key(target, sourceId));
    return d ? meta(d) : null;
  }

  async getDocument(tenantId: string, projectId: string, id: string): Promise<StoredDocument | null> {
    const d = this.docs.get(id);
    return d && d.tenantId === tenantId && d.projectId === projectId ? meta(d) : null;
  }

  async readText(id: string, maxChars: number): Promise<string> {
    return (this.docs.get(id)?.text ?? "").slice(0, maxChars);
  }

  async listReadable(reader: Reader, limit: number): Promise<StoredDocument[]> {
    return [...this.docs.values()]
      .filter((d) => canRead(d, reader))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map(meta);
  }

  async search(reader: Reader, query: string, vector: number[], model: string, topK: number): Promise<StoredChunk[]> {
    // permission filter first: unauthorised chunks never become candidates
    const pool = this.chunks.filter((c) => {
      const d = this.docs.get(c.documentId);
      return !!d && c.model === model && canRead(d, reader);
    });
    const q = terms(keywordTerms(query).join(" "));
    const byVector = pool
      .map((c) => ({ c, s: dot(c.vector, vector) }))
      .filter((x) => x.s > 0.05)
      .sort((a, b) => b.s - a.s)
      .slice(0, 20);
    const byWords = pool
      .map((c) => ({ c, s: q.filter((t) => c.terms.has(t)).length }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 20);
    return rrf([byVector, byWords], (x) => `${x.c.documentId}:${x.c.content.slice(0, 40)}`)
      .slice(0, topK)
      .map(({ item, score }) => {
        const d = this.docs.get(item.c.documentId)!;
        return { documentId: d.id, sourceId: d.sourceId, title: d.title, url: d.url, content: item.c.content, score, section: item.c.section, page: item.c.page, effectiveAt: d.effectiveAt };
      });
  }

  async readableDocumentIds(reader: Reader, ids: string[]): Promise<Set<string>> {
    return new Set(ids.filter((id) => {
      const d = this.docs.get(id);
      return !!d && canRead(d, reader);
    }));
  }

  async setAccess(tenantId: string, projectId: string, id: string, access: AccessUpdate): Promise<void> {
    const d = this.docs.get(id);
    if (d && d.tenantId === tenantId && d.projectId === projectId) Object.assign(d, access, { updatedAt: new Date().toISOString() });
  }

  async deleteDocument(tenantId: string, projectId: string, id: string): Promise<boolean> {
    const d = this.docs.get(id);
    if (!d || d.tenantId !== tenantId || d.projectId !== projectId) return false;
    this.docs.delete(id);
    this.chunks = this.chunks.filter((c) => c.documentId !== id);
    return true;
  }

  async listForReindex(tenantId: string, projectId: string, after: string | null, limit: number) {
    return [...this.docs.values()]
      .filter((d) => d.tenantId === tenantId && d.projectId === projectId && (after === null || d.id > after))
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((d) => ({ ...meta(d), hasBody: true }));
  }

  async readBody(id: string) {
    const d = this.docs.get(id);
    return d ? { title: d.title, text: d.body, url: d.url, effectiveAt: d.effectiveAt } : null;
  }
}

export class MemoryUsageStore implements UsageStore {
  private readonly rows: UsageEntry[] = [];

  async add(e: UsageEntry): Promise<void> {
    this.rows.push({ ...e });
  }

  async totals(q: { tenantId: string; projectId: string; day: string; subject?: string }): Promise<UsageTotals> {
    const out = { requests: 0, inputTokens: 0, outputTokens: 0, audioMs: 0 };
    for (const r of this.rows) {
      if (r.tenantId !== q.tenantId || r.projectId !== q.projectId || r.day !== q.day || (q.subject !== undefined && r.subject !== q.subject)) continue;
      if (!r.provider.startsWith("transcription:")) out.requests++;
      out.audioMs += r.audioMs ?? 0;
      out.inputTokens += r.inputTokens;
      out.outputTokens += r.outputTokens;
    }
    return out;
  }
}

export function createMemoryStorage(): Storage {
  const conversations = new MemoryConversationStore();
  const queue = new MemoryQueueStore(conversations);
  return { usage: new MemoryUsageStore(), conversations, knowledge: new MemoryKnowledgeStore(), queue, lifecycle: new MemoryLifecycleStore(conversations, queue) };
}

function owns(c: MemConversation, o: Owner): boolean {
  return c.tenantId === o.tenantId && c.projectId === o.projectId && c.userId === o.subject;
}

function strip(c: MemConversation): Conversation {
  const out: Conversation = { id: c.id, projectId: c.projectId, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt };
  if (c.branchedFrom) out.branchedFrom = { ...c.branchedFrom };
  return out;
}

function meta(d: MemDocument): StoredDocument {
  const { text: _t, body: _b, ...rest } = d;
  return { ...rest, grantUsers: [...d.grantUsers], grantGroups: [...d.grantGroups] };
}

export function publicMessage(m: StoredMessage): Message {
  const { provenance: _p, sourceRefs: _s, ...rest } = m;
  return { ...rest };
}

export function publicAttachment(a: StoredAttachment) {
  return { id: a.id, name: a.name, contentType: a.contentType, sizeBytes: a.sizeBytes, textExtracted: a.textExtracted, ...(a.reading ? { reading: a.reading } : {}) };
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i];
  return s;
}
