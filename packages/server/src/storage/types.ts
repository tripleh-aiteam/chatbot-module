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
  listConversations(owner: Owner, limit?: number): Promise<Conversation[]>;
  addMessage(message: NewMessage): Promise<Message>;
  updateMessage(
    id: string,
    patch: Partial<Pick<Message, "content" | "citations" | "status">> & { provenance?: Provenance; sourceRefs?: string[] },
  ): Promise<void>;
  /** Oldest first. `limit` keeps the most recent ones. Call only after getConversation succeeded for the owner. */
  listMessages(conversationId: string, limit?: number): Promise<StoredMessage[]>;
  saveAttachment(a: StoredAttachment): Promise<void>;
  getAttachments(owner: Owner, ids: string[]): Promise<StoredAttachment[]>;
  close(): Promise<void>;
}

export interface Storage {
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
