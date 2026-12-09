/** Durable storage in PostgreSQL: conversations, messages, attachment metadata, and the pgvector knowledge store. */
import type { Conversation, Message } from "@triple-h/chatbot/protocol";
import pg from "pg";
import type { Reader } from "../auth/permissions.js";
import { PostgresLifecycleStore } from "../lifecycle/postgres.js";
import { PostgresQueueStore } from "../queue/postgres.js";
import { rrf } from "../rag/index.js";
import { keywordTerms } from "../rag/query.js";
import type { AccessUpdate, ChunkPiece, DocumentInput, KnowledgeStore, StoredChunk, StoredDocument, WriteTarget } from "../rag/types.js";
import { publicAttachment, publicMessage } from "./memory.js";
import type { ActionRun, BranchInput, BranchResult, ConversationStore, NewMessage, Owner, Provenance, Storage, StoredAttachment, StoredMessage, UsageEntry, UsageStore, UsageTotals } from "./types.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MSG_COLS = "id, conversation_id, role, content, citations, attachment_ids, status, created_at, provenance, source_refs, actions, answered_by";

export class PostgresConversationStore implements ConversationStore {
  readonly persistence = { mode: "postgres", durable: true } as const;

  constructor(private readonly pool: pg.Pool) {}

  async claimActionRun(messageId: string, index: number, ranBy: string): Promise<{ claimed: boolean; run: ActionRun }> {
    if (!UUID.test(messageId)) throw new Error("invalid message id");
    // ON CONFLICT DO NOTHING: of two simultaneous clicks exactly one inserts; the other reads the winner's row
    const ins = await this.pool.query(
      `INSERT INTO action_runs (message_id, action_index, status, ran_by) VALUES ($1, $2, 'running', $3)
       ON CONFLICT (message_id, action_index) DO NOTHING RETURNING *`,
      [messageId, index, ranBy],
    );
    if (ins.rows[0]) return { claimed: true, run: actionRun(ins.rows[0]) };
    const run = await this.getActionRun(messageId, index);
    if (!run) throw new Error("action run vanished");
    return { claimed: false, run };
  }

  async finishActionRun(messageId: string, index: number, outcome: { status: "done" | "failed"; message?: string; error?: { code: string; message: string } }): Promise<void> {
    await this.pool.query(
      `UPDATE action_runs SET status = $3, result_message = $4, error = $5, finished_at = now() WHERE message_id = $1 AND action_index = $2`,
      [messageId, index, outcome.status, outcome.message ?? null, outcome.error ? JSON.stringify(outcome.error) : null],
    );
  }

  async getActionRun(messageId: string, index: number): Promise<ActionRun | null> {
    if (!UUID.test(messageId)) return null;
    const r = await this.pool.query("SELECT * FROM action_runs WHERE message_id = $1 AND action_index = $2", [messageId, index]);
    return r.rows[0] ? actionRun(r.rows[0]) : null;
  }

  async createConversation(owner: Owner, title: string, clientRequestId?: string): Promise<Conversation> {
    const params = [owner.tenantId, owner.projectId, owner.subject, title, clientRequestId ?? null];
    if (clientRequestId) {
      // idempotent: a repeated request (same owner + key) returns the conversation the first one created
      const { rows } = await this.pool.query(
        `INSERT INTO conversations (tenant_id, project_id, user_id, title, client_request_id) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, project_id, user_id, client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING
         RETURNING ${CONV_COLS}`,
        params,
      );
      if (rows[0]) return toConversation(rows[0]);
      const again = await this.pool.query(
        `SELECT ${CONV_COLS} FROM conversations WHERE tenant_id = $1 AND project_id = $2 AND user_id = $3 AND client_request_id = $4`,
        [owner.tenantId, owner.projectId, owner.subject, clientRequestId],
      );
      return toConversation(again.rows[0]);
    }
    const { rows } = await this.pool.query(
      `INSERT INTO conversations (tenant_id, project_id, user_id, title) VALUES ($1, $2, $3, $4) RETURNING ${CONV_COLS}`,
      params.slice(0, 4),
    );
    return toConversation(rows[0]);
  }

  async getConversation(owner: Owner, id: string): Promise<Conversation | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.pool.query(
      `SELECT ${CONV_COLS} FROM conversations WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND user_id = $4`,
      [id, owner.tenantId, owner.projectId, owner.subject],
    );
    return rows[0] ? toConversation(rows[0]) : null;
  }

  async listConversations(owner: Owner, limit = 50, query?: string): Promise<Conversation[]> {
    const pattern = query ? `%${escapeLike(query)}%` : null;
    // a search matches the title or the stored text of the owner's own user/assistant messages
    const { rows } = await this.pool.query(
      `SELECT ${CONV_COLS} FROM conversations c
        WHERE tenant_id = $1 AND project_id = $2 AND user_id = $3
          AND ($5::text IS NULL OR c.title ILIKE $5 OR EXISTS (
                SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.role IN ('user', 'assistant') AND m.content ILIKE $5))
        ORDER BY updated_at DESC LIMIT $4`,
      [owner.tenantId, owner.projectId, owner.subject, limit, pattern],
    );
    return rows.map(toConversation);
  }

  async renameConversation(owner: Owner, id: string, title: string): Promise<Conversation | null> {
    if (!UUID.test(id)) return null;
    // a rename is not conversation activity: updated_at (the retention clock) is left alone
    const { rows } = await this.pool.query(
      `UPDATE conversations SET title = $5 WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND user_id = $4 RETURNING ${CONV_COLS}`,
      [id, owner.tenantId, owner.projectId, owner.subject, title],
    );
    return rows[0] ? toConversation(rows[0]) : null;
  }

  async branchConversation(owner: Owner, input: BranchInput): Promise<BranchResult> {
    if (!UUID.test(input.sourceId) || !UUID.test(input.fromMessageId)) return { error: "not_found" };
    const client = await this.pool.connect();
    let released = false;
    try {
      await client.query("BEGIN");
      // lock order as in lifecycle/postgres.ts: conversations row -> attachments. FOR SHARE blocks a concurrent
      // deletion of the original until the copies are committed (it then keeps the shared attachments).
      const src = await client.query(`SELECT ${CONV_COLS} FROM conversations WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND user_id = $4 FOR SHARE`, [
        input.sourceId,
        owner.tenantId,
        owner.projectId,
        owner.subject,
      ]);
      if (!src.rows[0]) return await rollback(client, { error: "not_found" });
      const target = await client.query(`SELECT ${MSG_COLS} FROM messages WHERE id = $1 AND conversation_id = $2`, [input.fromMessageId, input.sourceId]);
      if (!target.rows[0]) return await rollback(client, { error: "message_not_found" });
      if (target.rows[0].role !== "user") return await rollback(client, { error: "not_a_user_message" });
      const [source] = await withAttachments(client, target.rows);
      if (input.clientRequestId) {
        const existing = await client.query(`SELECT ${CONV_COLS} FROM conversations WHERE tenant_id = $1 AND project_id = $2 AND user_id = $3 AND client_request_id = $4`, [
          owner.tenantId,
          owner.projectId,
          owner.subject,
          input.clientRequestId,
        ]);
        if (existing.rows[0]) {
          const c = toConversation(existing.rows[0]);
          await client.query("COMMIT");
          if (c.branchedFrom?.conversationId !== input.sourceId || c.branchedFrom.messageId !== input.fromMessageId) return { error: "request_conflict" };
          const n = await this.pool.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1", [c.id]);
          return { conversation: c, copied: n.rows[0].n, source: { content: source.content, attachments: source.attachments ?? [] }, created: false };
        }
      }
      const ids = (
        await client.query<{ id: string }>(
          "SELECT DISTINCT unnest(attachment_ids) AS id FROM messages WHERE conversation_id = $1 AND created_at < $2",
          [input.sourceId, target.rows[0].created_at],
        )
      ).rows.map((r) => r.id);
      if (ids.length) await client.query("SELECT id FROM attachments WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE", [ids]);
      const created = await client.query(
        `INSERT INTO conversations (tenant_id, project_id, user_id, title, client_request_id, branched_from_conversation_id, branched_from_message_id, branch_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, project_id, user_id, client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING
         RETURNING ${CONV_COLS}`,
        [owner.tenantId, owner.projectId, owner.subject, input.title, input.clientRequestId ?? null, input.sourceId, input.fromMessageId, input.kind],
      );
      if (!created.rows[0]) {
        // the same request ran at the same moment and won: answer with its branch
        await client.query("ROLLBACK");
        client.release();
        released = true;
        return this.branchConversation(owner, input);
      }
      const conversation = toConversation(created.rows[0]);
      // copies keep their order and their dependencies (provenance, source_refs), so revocation still applies to them;
      // an answer that was somehow still marked streaming is copied as interrupted (it can never finish in the branch)
      const copied = await client.query(
        `INSERT INTO messages (conversation_id, role, content, citations, attachment_ids, status, provenance, source_refs, actions, created_at)
         SELECT $1, role, content, citations, attachment_ids, CASE WHEN status = 'streaming' THEN 'interrupted' ELSE status END,
                provenance, source_refs, actions, created_at
           FROM messages WHERE conversation_id = $2 AND created_at < $3 ORDER BY created_at`,
        [conversation.id, input.sourceId, target.rows[0].created_at],
      );
      await client.query("COMMIT");
      return { conversation, copied: copied.rowCount ?? 0, source: { content: source.content, attachments: source.attachments ?? [] }, created: true };
    } catch (e) {
      if (!released) await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      if (!released) client.release();
    }
  }

  async addMessage(m: NewMessage): Promise<Message> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO messages (conversation_id, role, content, citations, attachment_ids, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${MSG_COLS}`,
        [m.conversationId, m.role, m.content, m.citations ? JSON.stringify(m.citations) : null, m.attachmentIds ?? [], m.status ?? "complete"],
      );
      await client.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [m.conversationId]);
      await client.query("COMMIT");
      const [msg] = await this.withAttachments(rows);
      return publicMessage(msg);
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async updateMessage(id: string, patch: Partial<Pick<Message, "content" | "citations" | "status">> & { provenance?: Provenance; sourceRefs?: string[] }): Promise<void> {
    await this.pool.query(
      `UPDATE messages SET content = COALESCE($2, content), citations = COALESCE($3, citations), status = COALESCE($4, status),
         provenance = COALESCE($5, provenance), source_refs = COALESCE($6, source_refs) WHERE id = $1`,
      [id, patch.content ?? null, patch.citations ? JSON.stringify(patch.citations) : null, patch.status ?? null, patch.provenance ?? null, patch.sourceRefs ?? null],
    );
  }

  async listMessages(conversationId: string, limit?: number): Promise<StoredMessage[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM (
         SELECT ${MSG_COLS} FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT $2
       ) recent ORDER BY created_at ASC`,
      [conversationId, limit ?? 10_000],
    );
    return this.withAttachments(rows);
  }

  async saveAttachment(a: StoredAttachment): Promise<void> {
    await this.pool.query(
      `INSERT INTO attachments (id, tenant_id, project_id, user_id, name, content_type, size_bytes, storage_key, extracted_text, reading)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [a.id, a.tenantId, a.projectId, a.userId, a.name, a.contentType, a.sizeBytes, a.storageKey, a.extractedText ?? null, a.reading ? JSON.stringify(a.reading) : null],
    );
  }

  async getAttachments(owner: Owner, ids: string[]): Promise<StoredAttachment[]> {
    const valid = ids.filter((id) => UUID.test(id));
    if (!valid.length) return [];
    const { rows } = await this.pool.query(
      "SELECT * FROM attachments WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND project_id = $3 AND user_id = $4",
      [valid, owner.tenantId, owner.projectId, owner.subject],
    );
    return rows.map(toAttachment);
  }

  private withAttachments(rows: any[]): Promise<StoredMessage[]> {
    return withAttachments(this.pool, rows);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * The read permission as SQL. MUST match auth/permissions.ts canRead (tests run the same cases against both).
 * `d` is the documents alias; parameters: $t tenant, $p project, $s subject, $g groups (text[]).
 */
function readableSql(t: number, p: number, s: number, g: number): string {
  return `d.tenant_id = $${t} AND d.project_id = $${p} AND (
      d.visibility = 'project'
      OR (d.visibility IN ('private', 'restricted') AND d.owner_subject = $${s})
      OR (d.visibility = 'restricted' AND ($${s} = ANY (d.grant_users) OR d.grant_groups && $${g}::text[])))`;
}

const DOC_COLS = `d.id, d.tenant_id, d.project_id, d.namespace, d.source_id, d.title, d.url, d.owner_subject, d.visibility,
  d.grant_users, d.grant_groups, d.updated_at, to_char(d.effective_at, 'YYYY-MM-DD') AS effective_at,
  (SELECT count(*) FROM chunks c WHERE c.document_id = d.id)::int AS chunks`;

export class PostgresKnowledgeStore implements KnowledgeStore {
  constructor(private readonly pool: pg.Pool) {}

  async upsertDocument(target: WriteTarget, doc: DocumentInput, access: AccessUpdate | null, pieces: ChunkPiece[], vectors: number[][], model: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const acl = access ?? { visibility: "private", grantUsers: [], grantGroups: [] };
      // ON CONFLICT is limited to the caller's own namespace (unique key includes it). The owner never changes.
      const { rows } = await client.query(
        `INSERT INTO documents (tenant_id, project_id, namespace, source_id, title, url, owner_subject, visibility, grant_users, grant_groups, classification, body, effective_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'owned', $12, $13)
         ON CONFLICT (tenant_id, project_id, namespace, source_id) DO UPDATE SET
           title = EXCLUDED.title, url = EXCLUDED.url, updated_at = now(), body = EXCLUDED.body, effective_at = EXCLUDED.effective_at,
           visibility = CASE WHEN $11 THEN EXCLUDED.visibility ELSE documents.visibility END,
           grant_users = CASE WHEN $11 THEN EXCLUDED.grant_users ELSE documents.grant_users END,
           grant_groups = CASE WHEN $11 THEN EXCLUDED.grant_groups ELSE documents.grant_groups END
         RETURNING id, (xmax = 0) AS created`,
        [target.tenantId, target.projectId, target.namespace, doc.sourceId, doc.title, doc.url ?? null, target.ownerSubject, acl.visibility, acl.grantUsers, acl.grantGroups, access !== null, doc.text, doc.effectiveAt ?? null],
      );
      const documentId: string = rows[0].id;
      await client.query("DELETE FROM chunks WHERE document_id = $1", [documentId]);
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i];
        await client.query(
          `INSERT INTO chunks (document_id, tenant_id, project_id, ordinal, content, embedding, embedding_model, section, page, heading)
           VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8, $9, $10)`,
          [documentId, target.tenantId, target.projectId, i, piece.content, toVector(vectors[i]), model, piece.section ?? null, piece.page ?? null, [doc.title, piece.section].filter(Boolean).join(" ")],
        );
      }
      await client.query("COMMIT");
      return { documentId, chunks: pieces.length, created: !!rows[0].created };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async findBySource(target: WriteTarget, sourceId: string): Promise<StoredDocument | null> {
    const { rows } = await this.pool.query(
      `SELECT ${DOC_COLS} FROM documents d WHERE d.tenant_id = $1 AND d.project_id = $2 AND d.namespace = $3 AND d.source_id = $4`,
      [target.tenantId, target.projectId, target.namespace, sourceId],
    );
    return rows[0] ? toDocument(rows[0]) : null;
  }

  async getDocument(tenantId: string, projectId: string, id: string): Promise<StoredDocument | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.pool.query(`SELECT ${DOC_COLS} FROM documents d WHERE d.id = $1 AND d.tenant_id = $2 AND d.project_id = $3`, [id, tenantId, projectId]);
    return rows[0] ? toDocument(rows[0]) : null;
  }

  async readText(id: string, maxChars: number): Promise<string> {
    const { rows } = await this.pool.query("SELECT content FROM chunks WHERE document_id = $1 ORDER BY ordinal", [id]);
    return rows.map((r) => r.content).join("\n\n").slice(0, maxChars);
  }

  async listReadable(reader: Reader, limit: number): Promise<StoredDocument[]> {
    const { rows } = await this.pool.query(
      `SELECT ${DOC_COLS} FROM documents d WHERE ${readableSql(1, 2, 3, 4)} ORDER BY d.updated_at DESC LIMIT $5`,
      [reader.tenantId, reader.projectId, reader.subject, reader.groups, limit],
    );
    return rows.map(toDocument);
  }

  async search(reader: Reader, query: string, vector: number[], model: string, topK: number): Promise<StoredChunk[]> {
    const cols = "c.id, c.document_id, c.content, c.section, c.page, to_char(d.effective_at, 'YYYY-MM-DD') AS effective_at, d.source_id, d.title, d.url";
    const scope = [reader.tenantId, reader.projectId, reader.subject, reader.groups];
    // Every candidate list applies the same permission filter in WHERE, before its LIMIT.
    const byVector = await this.pool.query(
      `SELECT ${cols}, 1 - (c.embedding <=> $6::vector) AS score
       FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.embedding_model = $5 AND ${readableSql(1, 2, 3, 4)}
       ORDER BY c.embedding <=> $6::vector LIMIT 20`,
      [...scope, model, toVector(vector)],
    );
    const byWords = await this.pool.query(
      `SELECT ${cols}, ts_rank(c.tsv, q) AS score
       FROM chunks c JOIN documents d ON d.id = c.document_id, plainto_tsquery('simple', $5) q
       WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.tsv @@ q AND ${readableSql(1, 2, 3, 4)}
       ORDER BY score DESC LIMIT 20`,
      [...scope, query],
    );
    // a keyword-only query (to_tsquery of OR'd words) catches partial matches plainto_tsquery (AND) misses
    const words = keywordTerms(query);
    const byAnyWord = words.length
      ? await this.pool.query(
          `SELECT ${cols}, ts_rank(c.tsv, q) AS score
           FROM chunks c JOIN documents d ON d.id = c.document_id, to_tsquery('simple', $5) q
           WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.tsv @@ q AND ${readableSql(1, 2, 3, 4)}
           ORDER BY score DESC LIMIT 20`,
          [...scope, words.map((w) => w.replace(/'/g, "")).join(" | ")],
        )
      : { rows: [] };
    const vectorRows = byVector.rows.filter((r) => Number(r.score) > 0.05);
    return rrf([vectorRows, byWords.rows, byAnyWord.rows], (r) => String(r.id))
      .slice(0, topK)
      .map(({ item, score }) => ({
        documentId: item.document_id,
        sourceId: item.source_id,
        title: item.title,
        url: item.url ?? undefined,
        content: item.content,
        score,
        section: item.section ?? undefined,
        page: item.page ?? undefined,
        effectiveAt: item.effective_at ?? undefined,
      }));
  }

  async readableDocumentIds(reader: Reader, ids: string[]): Promise<Set<string>> {
    const valid = [...new Set(ids.filter((id) => UUID.test(id)))];
    if (!valid.length) return new Set();
    const { rows } = await this.pool.query(`SELECT d.id FROM documents d WHERE d.id = ANY($5::uuid[]) AND ${readableSql(1, 2, 3, 4)}`, [
      reader.tenantId,
      reader.projectId,
      reader.subject,
      reader.groups,
      valid,
    ]);
    return new Set(rows.map((r) => r.id as string));
  }

  async setAccess(tenantId: string, projectId: string, id: string, access: AccessUpdate): Promise<void> {
    await this.pool.query(
      "UPDATE documents SET visibility = $4, grant_users = $5, grant_groups = $6, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND project_id = $3",
      [id, tenantId, projectId, access.visibility, access.grantUsers, access.grantGroups],
    );
  }

  async deleteDocument(tenantId: string, projectId: string, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const res = await this.pool.query("DELETE FROM documents WHERE id = $1 AND tenant_id = $2 AND project_id = $3", [id, tenantId, projectId]);
    return (res.rowCount ?? 0) > 0;
  }

  async listForReindex(tenantId: string, projectId: string, after: string | null, limit: number) {
    const { rows } = await this.pool.query(
      `SELECT ${DOC_COLS}, d.body IS NOT NULL AS has_body FROM documents d
       WHERE d.tenant_id = $1 AND d.project_id = $2 AND ($3::uuid IS NULL OR d.id > $3::uuid)
       ORDER BY d.id LIMIT $4`,
      [tenantId, projectId, after, limit],
    );
    return rows.map((r) => ({ ...toDocument(r), hasBody: !!r.has_body }));
  }

  async readBody(id: string) {
    if (!UUID.test(id)) return null;
    const { rows } = await this.pool.query("SELECT title, url, body, to_char(effective_at, 'YYYY-MM-DD') AS effective_at FROM documents WHERE id = $1", [id]);
    const r = rows[0];
    if (!r || r.body === null) return null;
    return { title: r.title, text: r.body, url: r.url ?? undefined, effectiveAt: r.effective_at ?? undefined };
  }
}

export function createPostgresStorage(databaseUrl: string): { storage: Storage; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  const queue = new PostgresQueueStore(pool, databaseUrl);
  const conversations = new PostgresConversationStore(pool);
  const close = conversations.close.bind(conversations);
  // closing the storage closes the queue's LISTEN connection as well
  conversations.close = async () => {
    await queue.close();
    await close();
  };
  return { storage: { usage: new PostgresUsageStore(pool), conversations, knowledge: new PostgresKnowledgeStore(pool), queue, lifecycle: new PostgresLifecycleStore(pool) }, pool };
}

export class PostgresUsageStore implements UsageStore {
  constructor(private readonly pool: pg.Pool) {}

  async add(e: UsageEntry): Promise<void> {
    await this.pool.query(
      `INSERT INTO usage_daily (tenant_id, project_id, user_id, day, provider, model, requests, estimated_requests, input_tokens, output_tokens, audio_ms)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10)
       ON CONFLICT (tenant_id, project_id, day, user_id, provider, model) DO UPDATE SET
         requests = usage_daily.requests + 1,
         estimated_requests = usage_daily.estimated_requests + EXCLUDED.estimated_requests,
         input_tokens = usage_daily.input_tokens + EXCLUDED.input_tokens,
         output_tokens = usage_daily.output_tokens + EXCLUDED.output_tokens,
         audio_ms = usage_daily.audio_ms + EXCLUDED.audio_ms`,
      [e.tenantId, e.projectId, e.subject, e.day, e.provider, e.model ?? "", e.estimated ? 1 : 0, e.inputTokens, e.outputTokens, Math.round(e.audioMs ?? 0)],
    );
  }

  async totals(q: { tenantId: string; projectId: string; day: string; subject?: string }): Promise<UsageTotals> {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(requests) FILTER (WHERE provider NOT LIKE 'transcription:%'), 0)::int AS requests, COALESCE(SUM(input_tokens), 0)::bigint AS input,
              COALESCE(SUM(output_tokens), 0)::bigint AS output, COALESCE(SUM(audio_ms), 0)::bigint AS audio
         FROM usage_daily WHERE tenant_id = $1 AND project_id = $2 AND day = $3 AND ($4::text IS NULL OR user_id = $4)`,
      [q.tenantId, q.projectId, q.day, q.subject ?? null],
    );
    return { requests: rows[0].requests, inputTokens: Number(rows[0].input), outputTokens: Number(rows[0].output), audioMs: Number(rows[0].audio) };
  }
}

type Queryable = Pick<pg.Pool, "query"> | pg.PoolClient;

/** Message rows -> StoredMessage, with their attachments' public metadata (also used by lifecycle/postgres.ts). */
export async function withAttachments(db: Queryable, rows: any[]): Promise<StoredMessage[]> {
  const ids = [...new Set(rows.flatMap((r) => r.attachment_ids ?? []))];
  const byId = new Map<string, StoredAttachment>();
  if (ids.length) {
    const res = await db.query("SELECT * FROM attachments WHERE id = ANY($1::uuid[])", [ids]);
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
      provenance: r.provenance,
      sourceRefs: r.source_refs ?? [],
      actions: r.actions ?? undefined,
      ...(r.answered_by ? { answeredBy: r.answered_by } : {}),
    };
  });
}

function toVector(v: number[]): string {
  return `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
}

export const CONV_COLS = "id, project_id, title, created_at, updated_at, branched_from_conversation_id, branched_from_message_id, branch_kind";

export function toConversation(r: any): Conversation {
  const c: Conversation = { id: r.id, projectId: r.project_id, title: r.title, createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() };
  if (r.branched_from_conversation_id) c.branchedFrom = { conversationId: r.branched_from_conversation_id, messageId: r.branched_from_message_id, kind: r.branch_kind };
  return c;
}

/** Escape LIKE wildcards so a search for "50%" or "a_b" matches those characters literally. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

async function rollback<T>(client: pg.PoolClient, value: T): Promise<T> {
  await client.query("ROLLBACK");
  return value;
}

function toDocument(r: any): StoredDocument {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    namespace: r.namespace,
    sourceId: r.source_id,
    title: r.title,
    url: r.url ?? undefined,
    ownerSubject: r.owner_subject,
    visibility: r.visibility,
    grantUsers: r.grant_users ?? [],
    grantGroups: r.grant_groups ?? [],
    chunks: r.chunks ?? 0,
    updatedAt: new Date(r.updated_at).toISOString(),
    effectiveAt: r.effective_at ?? undefined,
  };
}

function toAttachment(r: any): StoredAttachment {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    userId: r.user_id,
    name: r.name,
    contentType: r.content_type,
    sizeBytes: r.size_bytes,
    storageKey: r.storage_key,
    extractedText: r.extracted_text ?? undefined,
    textExtracted: !!r.extracted_text,
    ...(r.reading ? { reading: r.reading } : {}),
  };
}

export function actionRun(r: Record<string, any>): ActionRun {
  return {
    messageId: r.message_id,
    index: r.action_index,
    status: r.status,
    ranBy: r.ran_by,
    message: r.result_message ?? undefined,
    error: r.error ?? undefined,
    createdAt: new Date(r.created_at).toISOString(),
    finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : undefined,
  };
}
