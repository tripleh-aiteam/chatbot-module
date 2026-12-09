import type { AttachmentRef, Citation, Conversation, Message, PersistenceInfo } from "@triple-h/chatbot/protocol";
import type { LifecycleStore } from "../lifecycle/types.js";
import type { QueueStore } from "../queue/types.js";
import type { KnowledgeStore } from "../rag/types.js";

/** The verified owner of conversations and attachments: tenant + project + subject (from the Principal). */
export interface Owner {
  tenantId: string;
  projectId: string;
  subject: string;
}

/**
 * What an assistant answer depends on, so later turns can check it is still accessible:
 *  none     no knowledge and no earlier answer with dependencies
 *  tracked  sourceRefs lists every dependency: "doc:<id>" (built-in documents) and "ext:<id>" (upstream sources),
 *           INCLUDING the dependencies of earlier answers that were in the model's history (an answer may repeat them)
 *  unknown  answers stored before 2.1 recorded nothing: treated as inaccessible for model input
 */
export type Provenance = "none" | "tracked" | "unknown";

export interface NewMessage {
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  citations?: Citation[];
  attachmentIds?: string[];
  status?: Message["status"];
}

export interface StoredMessage extends Message {
  provenance: Provenance;
  sourceRefs: string[];
}

/** One server-tool run (2.8). At most one per (answer message, action index); never repeated. */
export interface ActionRun {
  messageId: string;
  index: number;
  /** "running" after a server stop means the outcome is unknown: it is reported as such, never run again. */
  status: "running" | "done" | "failed";
  ranBy: string;
  message?: string;
  error?: { code: string; message: string };
  createdAt: string;
  finishedAt?: string;
}

export interface StoredAttachment extends AttachmentRef {
  tenantId: string;
  projectId: string;
  userId: string;
  storageKey: string;
  extractedText?: string;
}

/**
 * Conversations, messages and attachment metadata. Every read is scoped by tenant, project AND verified subject, so
 * one user never sees another user's conversations, even with a guessed id.
 */
export interface ConversationStore {
  readonly persistence: PersistenceInfo;
  /** With clientRequestId, a repeated request returns the conversation the first one created (idempotent). */
  createConversation(owner: Owner, title: string, clientRequestId?: string): Promise<Conversation>;
  getConversation(owner: Owner, id: string): Promise<Conversation | null>;
  /** Most recently active first. `query` keeps conversations whose title or message text contains it (any case). */
  listConversations(owner: Owner, limit?: number, query?: string): Promise<Conversation[]>;
  /** The owner's own conversation only (null otherwise). Not activity: the retention clock is unchanged. */
  renameConversation(owner: Owner, id: string, title: string): Promise<Conversation | null>;
  /**
   * A new conversation with copies of every message of `sourceId` before `fromMessageId` (a user message). The source
   * is never changed. Idempotent with clientRequestId.
   */
  branchConversation(owner: Owner, input: BranchInput): Promise<BranchResult>;
  addMessage(message: NewMessage): Promise<Message>;
  updateMessage(
    id: string,
    patch: Partial<Pick<Message, "content" | "citations" | "status">> & { provenance?: Provenance; sourceRefs?: string[] },
  ): Promise<void>;
  /** Oldest first. `limit` keeps the most recent ones. Call only after getConversation succeeded for the owner. */
  listMessages(conversationId: string, limit?: number): Promise<StoredMessage[]>;
  /**
   * Server-tool runs (2.8). `claimActionRun` records a run as "running" only if none exists for this action; it
   * returns `claimed: false` and the existing run otherwise (so a double click or two tabs never run it twice).
   */
  claimActionRun(messageId: string, index: number, ranBy: string): Promise<{ claimed: boolean; run: ActionRun }>;
  finishActionRun(messageId: string, index: number, outcome: { status: "done" | "failed"; message?: string; error?: { code: string; message: string } }): Promise<void>;
  getActionRun(messageId: string, index: number): Promise<ActionRun | null>;
  saveAttachment(a: StoredAttachment): Promise<void>;
  getAttachments(owner: Owner, ids: string[]): Promise<StoredAttachment[]>;
  close(): Promise<void>;
}

export interface BranchInput {
  sourceId: string;
  fromMessageId: string;
  kind: "edit" | "regenerate";
  title: string;
  clientRequestId?: string;
}

export type BranchResult =
  | { conversation: Conversation; copied: number; source: { content: string; attachments: AttachmentRef[] }; created: boolean; error?: undefined }
  | { error: "not_found" | "message_not_found" | "not_a_user_message" | "request_conflict" };

/** Daily token use (2.7). Counts only; the provider's numbers when it reports them, otherwise estimates. */
export interface UsageEntry {
  tenantId: string;
  projectId: string;
  subject: string;
  /** YYYY-MM-DD (UTC). */
  day: string;
  provider: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  estimated: boolean;
  /** Milliseconds of audio transcribed (2.9); provider is then "transcription:<service>" and tokens are 0. */
  audioMs?: number;
}

export interface UsageTotals {
  /** Model requests (transcriptions are not counted here). */
  requests: number;
  inputTokens: number;
  outputTokens: number;
  /** Audio transcribed (2.9). */
  audioMs: number;
}

export interface UsageStore {
  add(e: UsageEntry): Promise<void>;
  /** Totals for one day: the whole project, or one subject when given. */
  totals(q: { tenantId: string; projectId: string; day: string; subject?: string }): Promise<UsageTotals>;
}

export interface Storage {
  /** Token use per day (2.7). */
  usage: UsageStore;
  conversations: ConversationStore;
  knowledge: KnowledgeStore;
  /** Server-authoritative message queue (queue/types.ts). */
  queue: QueueStore;
  /** Export, deletion, clean-up and retention (lifecycle/types.ts; 2.3). */
  lifecycle: LifecycleStore;
}

export class NotFoundError extends Error {
  readonly code = "not_found";
}
