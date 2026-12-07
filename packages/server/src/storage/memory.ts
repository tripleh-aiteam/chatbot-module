/**
 * DEMO-ONLY in-process storage. Nothing survives a restart. It reports persistence { mode: "memory", durable: false },
 * which /v1/health, every project's info and the React UI show, so it is never mistaken for real persistence.
 */
import { randomUUID } from "node:crypto";
import type { Conversation, Message } from "@triple-h/chatbot/protocol";
import { terms } from "../embeddings/index.js";
import { rrf } from "../rag/index.js";
import type { DocumentInput, KnowledgeStore, StoredChunk } from "../rag/types.js";
import type { ConversationStore, NewMessage, Storage, StoredAttachment } from "./types.js";

export class MemoryConversationStore implements ConversationStore {
  readonly persistence = { mode: "memory", durable: false } as const;
  private conversations = new Map<string, Conversation & { userId: string }>();
  private messages = new Map<string, Message[]>();
  private attachments = new Map<string, StoredAttachment>();

  async createConversation(projectId: string, userId: string, title: string): Promise<Conversation> {
    const now = new Date().toISOString();
    const c = { id: randomUUID(), projectId, userId, title, createdAt: now, updatedAt: now };
    this.conversations.set(c.id, c);
    this.messages.set(c.id, []);
    return strip(c);
  }

  async getConversation(projectId: string, userId: string, id: string): Promise<Conversation | null> {
    const c = this.conversations.get(id);
    return c && c.projectId === projectId && c.userId === userId ? strip(c) : null;
  }

  async listConversations(projectId: string, userId: string, limit = 50): Promise<Conversation[]> {
    return [...this.conversations.values()]
      .filter((c) => c.projectId === projectId && c.userId === userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map(strip);
  }

  async addMessage(m: NewMessage): Promise<Message> {
    const list = this.messages.get(m.conversationId);
    if (!list) throw new Error("conversation not found");
    const attachments = (m.attachmentIds ?? []).map((id) => this.attachments.get(id)).filter((a): a is StoredAttachment => !!a).map(publicAttachment);
    const msg: Message = {
      id: randomUUID(),
      conversationId: m.conversationId,
      role: m.role,
      content: m.content,
      citations: m.citations,
      attachments: attachments.length ? attachments : undefined,
      status: m.status ?? "complete",
      createdAt: new Date().toISOString(),
    };
    list.push(msg);
    const c = this.conversations.get(m.conversationId)!;
    c.updatedAt = msg.createdAt;
    return { ...msg };
  }

  async updateMessage(id: string, patch: Partial<Pick<Message, "content" | "citations" | "status">>): Promise<void> {
    for (const list of this.messages.values()) {
      const msg = list.find((m) => m.id === id);
      if (msg) {
        Object.assign(msg, patch);
        return;
      }
    }
  }

  async listMessages(conversationId: string, limit?: number): Promise<Message[]> {
    const list = this.messages.get(conversationId) ?? [];
    return (limit ? list.slice(-limit) : list).map((m) => ({ ...m }));
  }

  async saveAttachment(a: StoredAttachment): Promise<void> {
    this.attachments.set(a.id, a);
  }

  async getAttachments(projectId: string, userId: string, ids: string[]): Promise<StoredAttachment[]> {
    return ids.map((id) => this.attachments.get(id)).filter((a): a is StoredAttachment => !!a && a.projectId === projectId && a.userId === userId);
  }

  async close(): Promise<void> {}
}

interface MemChunk {
  projectId: string;
  documentId: string;
  sourceId: string;
  title: string;
  url?: string;
  content: string;
  vector: number[];
  model: string;
  terms: Set<string>;
}

export class MemoryKnowledgeStore implements KnowledgeStore {
  private chunks: MemChunk[] = [];
  private docs = new Map<string, string>(); // projectId|sourceId -> documentId

  async upsertDocument(projectId: string, doc: DocumentInput, pieces: string[], vectors: number[][], model: string) {
    const key = `${projectId}|${doc.sourceId}`;
    const documentId = this.docs.get(key) ?? randomUUID();
    this.docs.set(key, documentId);
    this.chunks = this.chunks.filter((c) => c.documentId !== documentId);
    pieces.forEach((content, i) =>
      this.chunks.push({ projectId, documentId, sourceId: doc.sourceId, title: doc.title, url: doc.url, content, vector: vectors[i], model, terms: new Set(terms(content)) }),
    );
    return { documentId, chunks: pieces.length };
  }

  async search(projectId: string, query: string, vector: number[], model: string, topK: number): Promise<StoredChunk[]> {
    const pool = this.chunks.filter((c) => c.projectId === projectId && c.model === model);
    const q = terms(query);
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
      .map(({ item, score }) => ({ documentId: item.c.documentId, sourceId: item.c.sourceId, title: item.c.title, url: item.c.url, content: item.c.content, score }));
  }

  async deleteDocument(projectId: string, sourceId: string): Promise<boolean> {
    const key = `${projectId}|${sourceId}`;
    const id = this.docs.get(key);
    if (!id) return false;
    this.docs.delete(key);
    this.chunks = this.chunks.filter((c) => c.documentId !== id);
    return true;
  }
}

export function createMemoryStorage(): Storage {
  return { conversations: new MemoryConversationStore(), knowledge: new MemoryKnowledgeStore() };
}

function strip(c: Conversation & { userId: string }): Conversation {
  const { userId: _u, ...rest } = c;
  return { ...rest };
}

export function publicAttachment(a: StoredAttachment) {
  return { id: a.id, name: a.name, contentType: a.contentType, sizeBytes: a.sizeBytes, textExtracted: a.textExtracted };
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i];
  return s;
}
