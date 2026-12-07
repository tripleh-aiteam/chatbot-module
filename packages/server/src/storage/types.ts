import type { AttachmentRef, Citation, Conversation, Message, PersistenceInfo } from "@triple-h/chatbot/protocol";
import type { KnowledgeStore } from "../rag/types.js";

export interface NewMessage {
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  citations?: Citation[];
  attachmentIds?: string[];
  status?: Message["status"];
}

export interface StoredAttachment extends AttachmentRef {
  projectId: string;
  userId: string;
  storageKey: string;
  extractedText?: string;
}

/**
 * Conversations, messages and attachment metadata. Every read is scoped by project AND user, so one user never sees
 * another user's conversations (the user id comes from the host application; see docs/SECURITY.md).
 */
export interface ConversationStore {
  readonly persistence: PersistenceInfo;
  createConversation(projectId: string, userId: string, title: string): Promise<Conversation>;
  getConversation(projectId: string, userId: string, id: string): Promise<Conversation | null>;
  listConversations(projectId: string, userId: string, limit?: number): Promise<Conversation[]>;
  addMessage(message: NewMessage): Promise<Message>;
  updateMessage(id: string, patch: Partial<Pick<Message, "content" | "citations" | "status">>): Promise<void>;
  /** Oldest first. `limit` keeps the most recent ones. */
  listMessages(conversationId: string, limit?: number): Promise<Message[]>;
  saveAttachment(a: StoredAttachment): Promise<void>;
  getAttachments(projectId: string, userId: string, ids: string[]): Promise<StoredAttachment[]>;
  close(): Promise<void>;
}

export interface Storage {
  conversations: ConversationStore;
  knowledge: KnowledgeStore;
}

export class NotFoundError extends Error {
  readonly code = "not_found";
}
