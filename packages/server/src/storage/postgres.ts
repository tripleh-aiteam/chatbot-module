/** Durable storage in PostgreSQL: conversations, messages, attachment metadata, and the pgvector knowledge store. */
import type { Conversation, Message } from "@triple-h/chatbot/protocol";
import pg from "pg";
import { rrf } from "../rag/index.js";
import type { DocumentInput, KnowledgeStore, StoredChunk } from "../rag/types.js";
import { publicAttachment } from "./memory.js";
import type { ConversationStore, NewMessage, Storage, StoredAttachment } from "./types.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PostgresConversationStore implements ConversationStore {
  readonly persistence = { mode: "postgres", durable: true } as const;

  constructor(private readonly pool: pg.Pool) {}

  async createConversation(projectId: string, userId: string, title: string): Promise<Conversation> {
    const { rows } = await this.pool.query(
      "INSERT INTO conversations (project_id, user_id, title) VALUES ($1, $2, $3) RETURNING id, project_id, title, created_at, updated_at",
      [projectId, userId, title],
    );
    return toConversation(rows[0]);
  }

  async getConversation(projectId: string, userId: string, id: string): Promise<Conversation | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.pool.query(
      "SELECT id, project_id, title, created_at, updated_at FROM conversations WHERE id = $1 AND project_id = $2 AND user_id = $3",
      [id, projectId, userId],
    );
    return rows[0] ? toConversation(rows[0]) : null;
  }

  async listConversations(projectId: string, userId: string, limit = 50): Promise<Conversation[]> {
    const { rows } = await this.pool.query(
      "SELECT id, project_id, title, created_at, updated_at FROM conversations WHERE project_id = $1 AND user_id = $2 ORDER BY updated_at DESC LIMIT $3",
      [projectId, userId, limit],
    );
    return rows.map(toConversation);
  }

  async addMessage(m: NewMessage): Promise<Message> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO messages (conversation_id, role, content, citations, attachment_ids, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, conversation_id, role, content, citations, attachment_ids, status, created_at`,
        [m.conversationId, m.role, m.content, m.citations ? JSON.stringify(m.citations) : null, m.attachmentIds ?? [], m.status ?? "complete"],
      );
      await client.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [m.conversationId]);
      await client.query("COMMIT");
      const [msg] = await this.withAttachments(rows);
      return msg;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async updateMessage(id: string, patch: Partial<Pick<Message, "content" | "citations" | "status">>): Promise<void> {
    await this.pool.query(
      `UPDATE messages SET content = COALESCE($2, content), citations = COALESCE($3, citations), status = COALESCE($4, status) WHERE id = $1`,
      [id, patch.content ?? null, patch.citations ? JSON.stringify(patch.citations) : null, patch.status ?? null],
    );
  }

  async listMessages(conversationId: string, limit?: number): Promise<Message[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM (
         SELECT id, conversation_id, role, content, citations, attachment_ids, status, created_at
         FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT $2
       ) recent ORDER BY created_at ASC`,
      [conversationId, limit ?? 10_000],
    );
    return this.withAttachments(rows);
  }

  async saveAttachment(a: StoredAttachment): Promise<void> {
    await this.pool.query(
      `INSERT INTO attachments (id, project_id, user_id, name, content_type, size_bytes, storage_key, extracted_text)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [a.id, a.projectId, a.userId, a.name, a.contentType, a.sizeBytes, a.storageKey, a.extractedText ?? null],
    );
  }

  async getAttachments(projectId: string, userId: string, ids: string[]): Promise<StoredAttachment[]> {
    const valid = ids.filter((id) => UUID.test(id));
    if (!valid.length) return [];
    const { rows } = await this.pool.query(
      "SELECT * FROM attachments WHERE id = ANY($1::uuid[]) AND project_id = $2 AND user_id = $3",
      [valid, projectId, userId],
    );
    return rows.map(toAttachment);
  }

  private async withAttachments(rows: any[]): Promise<Message[]> {
    const ids = [...new Set(rows.flatMap((r) => r.attachment_ids ?? []))];
    const byId = new Map<string, StoredAttachment>();
    if (ids.length) {
      const res = await this.pool.query("SELECT * FROM attachments WHERE id = ANY($1::uuid[])", [ids]);
      for (const r of res.rows) byId.set(r.id, toAttachment(r));
    }
    return rows.map((r) => {
      const attachments = (r.attachment_ids ?? []).map((id: string) => byId.get(id)).filter(Boolean).map((a: StoredAttachment) => publicAttachment(a));
      return {
        id: r.id,
        conversationId: r.conversation_id,
        role: r.role,
        content: r.content,
        citations: r.citations ?? undefined,
        attachments: attachments.length ? attachments : undefined,
        status: r.status,
        createdAt: new Date(r.created_at).toISOString(),
      };
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export class PostgresKnowledgeStore implements KnowledgeStore {
  constructor(private readonly pool: pg.Pool) {}

  async upsertDocument(projectId: string, doc: DocumentInput, pieces: string[], vectors: number[][], model: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO documents (project_id, source_id, title, url) VALUES ($1, $2, $3, $4)
         ON CONFLICT (project_id, source_id) DO UPDATE SET title = EXCLUDED.title, url = EXCLUDED.url, updated_at = now()
         RETURNING id`,
        [projectId, doc.sourceId, doc.title, doc.url ?? null],
      );
      const documentId: string = rows[0].id;
      await client.query("DELETE FROM chunks WHERE document_id = $1", [documentId]);
      for (let i = 0; i < pieces.length; i++) {
        await client.query(
          "INSERT INTO chunks (document_id, project_id, ordinal, content, embedding, embedding_model) VALUES ($1, $2, $3, $4, $5::vector, $6)",
          [documentId, projectId, i, pieces[i], toVector(vectors[i]), model],
        );
      }
      await client.query("COMMIT");
      return { documentId, chunks: pieces.length };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async search(projectId: string, query: string, vector: number[], model: string, topK: number): Promise<StoredChunk[]> {
    const cols = "c.id, c.document_id, c.content, d.source_id, d.title, d.url";
    const byVector = await this.pool.query(
      `SELECT ${cols}, 1 - (c.embedding <=> $3::vector) AS score
       FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.project_id = $1 AND c.embedding_model = $2
       ORDER BY c.embedding <=> $3::vector LIMIT 20`,
      [projectId, model, toVector(vector)],
    );
    const byWords = await this.pool.query(
      `SELECT ${cols}, ts_rank(c.tsv, q) AS score
       FROM chunks c JOIN documents d ON d.id = c.document_id, plainto_tsquery('simple', $2) q
       WHERE c.project_id = $1 AND c.tsv @@ q
       ORDER BY score DESC LIMIT 20`,
      [projectId, query],
    );
    // a keyword-only query (to_tsquery of OR'd words) catches partial matches plainto_tsquery (AND) misses
    const words = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1))].slice(0, 12);
    const byAnyWord = words.length
      ? await this.pool.query(
          `SELECT ${cols}, ts_rank(c.tsv, q) AS score
           FROM chunks c JOIN documents d ON d.id = c.document_id, to_tsquery('simple', $2) q
           WHERE c.project_id = $1 AND c.tsv @@ q
           ORDER BY score DESC LIMIT 20`,
          [projectId, words.map((w) => w.replace(/'/g, "")).join(" | ")],
        )
      : { rows: [] };
    const vectorRows = byVector.rows.filter((r) => Number(r.score) > 0.05);
    return rrf([vectorRows, byWords.rows, byAnyWord.rows], (r) => String(r.id))
      .slice(0, topK)
      .map(({ item, score }) => ({ documentId: item.document_id, sourceId: item.source_id, title: item.title, url: item.url ?? undefined, content: item.content, score }));
  }

  async deleteDocument(projectId: string, sourceId: string): Promise<boolean> {
    const res = await this.pool.query("DELETE FROM documents WHERE project_id = $1 AND source_id = $2", [projectId, sourceId]);
    return (res.rowCount ?? 0) > 0;
  }
}

export function createPostgresStorage(databaseUrl: string): { storage: Storage; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  return { storage: { conversations: new PostgresConversationStore(pool), knowledge: new PostgresKnowledgeStore(pool) }, pool };
}

function toVector(v: number[]): string {
  return `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
}

function toConversation(r: any): Conversation {
  return { id: r.id, projectId: r.project_id, title: r.title, createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() };
}

function toAttachment(r: any): StoredAttachment {
  return {
    id: r.id,
    projectId: r.project_id,
    userId: r.user_id,
    name: r.name,
    contentType: r.content_type,
    sizeBytes: r.size_bytes,
    storageKey: r.storage_key,
    extractedText: r.extracted_text ?? undefined,
    textExtracted: !!r.extracted_text,
  };
}
