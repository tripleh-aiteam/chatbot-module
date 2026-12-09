/**
 * Durable queue store in PostgreSQL (tables from migration 003).
 *
 * Every operation is one short transaction. Lock order is always: conversation_queues row -> queue_items -> queue_runs
 * -> messages, so concurrent operations serialize on the conversation's queue row and cannot deadlock. Writes a worker
 * makes after claiming are fenced: `WHERE id = run AND worker_id = me AND state = 'running'`. Changes are announced
 * with pg_notify('chatbot_queue', conversationId) so every server process (and every browser tab it serves) sees them.
 */
import type { QueueItem, QueueSnapshot } from "@triple-h/chatbot/protocol";
import pg from "pg";
import type { Owner } from "../storage/types.js";
import {
  PAUSE_MESSAGES,
  QueueError,
  noDecision,
  notFound,
  notPending,
  stale,
  type Authorization,
  type Claim,
  type NewItem,
  type QueueLimits,
  type QueueStore,
  type RunOutcome,
} from "./types.js";

export const QUEUE_CHANNEL = "chatbot_queue";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ITEM_COLS = `id, conversation_id, client_submission_id, position, state, content, attachment_ids, options, version, attempts,
  decision_pending, last_run_id, user_message_id, answer_message_id, error_code, error_message, created_at, updated_at`;
const interval = (ms: number) => `make_interval(secs => ${Math.max(0, Math.round(ms)) / 1000})`;

type Client = pg.PoolClient;

export class PostgresQueueStore implements QueueStore {
  readonly durable = true;
  private listener: pg.Client | null = null;

  constructor(
    private readonly pool: pg.Pool,
    private readonly databaseUrl?: string,
  ) {}

  private async tx<T>(fn: (c: Client, notify: (cid: string) => void) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    const changed = new Set<string>();
    try {
      await c.query("BEGIN");
      const out = await fn(c, (cid) => changed.add(cid));
      for (const cid of changed) await c.query("SELECT pg_notify($1, $2)", [QUEUE_CHANNEL, cid]);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw gone(e);
    } finally {
      c.release();
    }
  }

  /**
   * Locks the attachments a submission links (FOR KEY SHARE) so a conversation deletion cannot remove them between
   * the check and the commit (lifecycle/postgres.ts locks them FOR UPDATE before deciding what is still used).
   */
  private async lockAttachments(c: Client, owner: Owner, ids: string[]) {
    if (!ids.length) return;
    const unique = [...new Set(ids)];
    const { rows } = await c.query(
      "SELECT id FROM attachments WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND project_id = $3 AND user_id = $4 FOR KEY SHARE",
      [unique.filter((x) => UUID.test(x)), owner.tenantId, owner.projectId, owner.subject],
    );
    if (rows.length !== unique.length) throw new QueueError(400, "attachment_not_found", "One or more attachments were not found.");
  }

  /** Upserts (when auth is given) and locks the conversation's queue row for this owner. */
  private async lock(c: Client, owner: Owner, cid: string, auth?: Authorization) {
    if (!UUID.test(cid)) return null;
    if (auth) {
      await c.query(
        `INSERT INTO conversation_queues (conversation_id, tenant_id, project_id, owner_subject, auth_principal, auth_valid_until)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (conversation_id) DO UPDATE SET auth_principal = EXCLUDED.auth_principal, auth_valid_until = EXCLUDED.auth_valid_until
         WHERE conversation_queues.tenant_id = EXCLUDED.tenant_id AND conversation_queues.project_id = EXCLUDED.project_id
           AND conversation_queues.owner_subject = EXCLUDED.owner_subject`,
        [cid, owner.tenantId, owner.projectId, owner.subject, JSON.stringify(auth.snapshot), auth.validUntil],
      );
    }
    const { rows } = await c.query(
      "SELECT * FROM conversation_queues WHERE conversation_id = $1 AND tenant_id = $2 AND project_id = $3 AND owner_subject = $4 FOR UPDATE",
      [cid, owner.tenantId, owner.projectId, owner.subject],
    );
    return rows[0] ?? null;
  }

  private async lockOrFail(c: Client, owner: Owner, cid: string, auth?: Authorization) {
    const q = await this.lock(c, owner, cid, auth);
    if (!q) throw new QueueError(404, "conversation_not_found", "This conversation does not exist for this user.");
    return q;
  }

  private async bump(c: Client, cid: string, set = "") {
    await c.query(`UPDATE conversation_queues SET ${set}${set ? ", " : ""}version = version + 1, updated_at = clock_timestamp() WHERE conversation_id = $1`, [cid]);
  }

  private async item(c: Client, owner: Owner, cid: string, itemId: string): Promise<QueueItem> {
    if (!UUID.test(itemId)) throw notFound();
    const { rows } = await c.query(
      `SELECT ${ITEM_COLS} FROM queue_items WHERE id = $1 AND conversation_id = $2 AND tenant_id = $3 AND project_id = $4 AND owner_subject = $5 FOR UPDATE`,
      [itemId, cid, owner.tenantId, owner.projectId, owner.subject],
    );
    if (!rows[0]) throw notFound();
    return toItem(rows[0]);
  }

  async touch(owner: Owner, cid: string, auth: Authorization): Promise<void> {
    if (!UUID.test(cid)) return;
    await this.pool.query(
      `INSERT INTO conversation_queues (conversation_id, tenant_id, project_id, owner_subject, auth_principal, auth_valid_until)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (conversation_id) DO UPDATE SET auth_principal = EXCLUDED.auth_principal, auth_valid_until = EXCLUDED.auth_valid_until
       WHERE conversation_queues.tenant_id = EXCLUDED.tenant_id AND conversation_queues.project_id = EXCLUDED.project_id
         AND conversation_queues.owner_subject = EXCLUDED.owner_subject`,
      [cid, owner.tenantId, owner.projectId, owner.subject, JSON.stringify(auth.snapshot), auth.validUntil],
    ).catch((e) => {
      throw gone(e);
    });
  }

  async submit(owner: Owner, cid: string, n: NewItem, auth: Authorization, limits: QueueLimits) {
    return this.tx(async (c, notify) => {
      const q = await this.lockOrFail(c, owner, cid, auth);
      const existing = await c.query(
        `SELECT ${ITEM_COLS}, submission_fingerprint FROM queue_items
         WHERE tenant_id = $1 AND project_id = $2 AND owner_subject = $3 AND conversation_id = $4 AND client_submission_id = $5`,
        [owner.tenantId, owner.projectId, owner.subject, cid, n.clientSubmissionId],
      );
      if (existing.rows[0]) {
        const item = toItem(existing.rows[0]);
        if (existing.rows[0].submission_fingerprint !== n.fingerprint) throw new QueueError(409, "idempotency_conflict", "This submission id was already used for a different message.", item);
        return { item, created: false };
      }
      await this.lockAttachments(c, owner, n.attachmentIds);
      const pending = await c.query("SELECT count(*)::int AS n FROM queue_items WHERE conversation_id = $1 AND state = 'queued'", [cid]);
      if (pending.rows[0].n >= limits.maxPending) throw new QueueError(429, "queue_full", `At most ${limits.maxPending} messages can wait in this conversation.`);
      const { rows } = await c.query(
        `INSERT INTO queue_items (conversation_id, tenant_id, project_id, owner_subject, client_submission_id, submission_fingerprint, position, state, content, attachment_ids, options)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9, $10) RETURNING ${ITEM_COLS}`,
        [cid, owner.tenantId, owner.projectId, owner.subject, n.clientSubmissionId, n.fingerprint, q.next_position, n.content, n.attachmentIds, JSON.stringify(n.options)],
      );
      await this.bump(c, cid, "next_position = next_position + 1");
      await activity(c, cid);
      notify(cid);
      return { item: toItem(rows[0]), created: true };
    });
  }

  async snapshot(owner: Owner, cid: string, limits: QueueLimits): Promise<QueueSnapshot> {
    const empty: QueueSnapshot = { conversationId: cid, state: "idle", version: 0, limit: limits.maxPending, pending: [], attention: [], durable: true };
    if (!UUID.test(cid)) return empty;
    const c = await this.pool.connect();
    try {
      // one consistent view of queue row, items, run and checkpointed text
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const q = (
        await c.query("SELECT * FROM conversation_queues WHERE conversation_id = $1 AND tenant_id = $2 AND project_id = $3 AND owner_subject = $4", [
          cid,
          owner.tenantId,
          owner.projectId,
          owner.subject,
        ])
      ).rows[0];
      if (!q) {
        await c.query("COMMIT");
        return empty;
      }
      const items = (
        await c.query(`SELECT ${ITEM_COLS} FROM queue_items WHERE conversation_id = $1 AND (state IN ('queued', 'running') OR decision_pending) ORDER BY position`, [cid])
      ).rows.map(toItem);
      const run = (
        await c.query(
          `SELECT r.id, r.answer_message_id, r.cancel_requested, r.item_id, m.content FROM queue_runs r LEFT JOIN messages m ON m.id = r.answer_message_id
           WHERE r.conversation_id = $1 AND r.state = 'running'`,
          [cid],
        )
      ).rows[0];
      await c.query("COMMIT");
      const runningItem = run ? items.find((i) => i.id === run.item_id) : undefined;
      return {
        conversationId: cid,
        state: q.state,
        pauseReason: q.state === "paused" ? (q.pause_reason ?? undefined) : undefined,
        pauseMessage: q.state === "paused" && q.pause_reason ? PAUSE_MESSAGES[q.pause_reason as keyof typeof PAUSE_MESSAGES] : undefined,
        version: Number(q.version),
        limit: limits.maxPending,
        pending: items.filter((i) => i.state === "queued"),
        active: run && runningItem ? { item: runningItem, runId: run.id, messageId: run.answer_message_id ?? undefined, text: run.content ?? "", cancelRequested: run.cancel_requested } : undefined,
        attention: items.filter((i) => i.needsDecision),
        durable: true,
        authValidUntil: new Date(q.auth_valid_until).toISOString(),
      };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async getItem(owner: Owner, cid: string, itemId: string): Promise<QueueItem | null> {
    if (!UUID.test(cid) || !UUID.test(itemId)) return null;
    const { rows } = await this.pool.query(
      `SELECT ${ITEM_COLS} FROM queue_items WHERE id = $1 AND conversation_id = $2 AND tenant_id = $3 AND project_id = $4 AND owner_subject = $5`,
      [itemId, cid, owner.tenantId, owner.projectId, owner.subject],
    );
    return rows[0] ? toItem(rows[0]) : null;
  }

  async edit(owner: Owner, cid: string, itemId: string, version: number, patch: { content: string; attachmentIds: string[] }) {
    return this.tx(async (c, notify) => {
      await this.lockOrFail(c, owner, cid);
      const item = await this.item(c, owner, cid, itemId);
      if (item.state !== "queued") throw notPending(item);
      if (item.version !== version) throw stale(item);
      await this.lockAttachments(c, owner, patch.attachmentIds);
      await activity(c, cid);
      const { rows } = await c.query(
        `UPDATE queue_items SET content = $2, attachment_ids = $3, version = version + 1, updated_at = clock_timestamp() WHERE id = $1 RETURNING ${ITEM_COLS}`,
        [itemId, patch.content, patch.attachmentIds],
      );
      await this.bump(c, cid);
      notify(cid);
      return toItem(rows[0]);
    });
  }

  async remove(owner: Owner, cid: string, itemId: string, version: number) {
    return this.tx(async (c, notify) => {
      await this.lockOrFail(c, owner, cid);
      const item = await this.item(c, owner, cid, itemId);
      if (item.state !== "queued") throw notPending(item);
      if (item.version !== version) throw stale(item);
      const { rows } = await c.query(
        `UPDATE queue_items SET state = 'cancelled', error_code = 'removed', error_message = 'Removed before it ran.', version = version + 1,
           updated_at = clock_timestamp(), finished_at = clock_timestamp() WHERE id = $1 RETURNING ${ITEM_COLS}`,
        [itemId],
      );
      await this.bump(c, cid);
      notify(cid);
      return toItem(rows[0]);
    });
  }

  async clear(owner: Owner, cid: string, upToPosition?: number): Promise<number> {
    return this.tx(async (c, notify) => {
      if (!(await this.lock(c, owner, cid))) return 0;
      const res = await c.query(
        `UPDATE queue_items SET state = 'cancelled', error_code = 'cleared', error_message = 'Cleared before it ran.', version = version + 1,
           updated_at = clock_timestamp(), finished_at = clock_timestamp()
         WHERE conversation_id = $1 AND state = 'queued' AND ($2::bigint IS NULL OR position <= $2)`,
        [cid, upToPosition ?? null],
      );
      if (res.rowCount) {
        await this.bump(c, cid);
        notify(cid);
      }
      return res.rowCount ?? 0;
    });
  }

  async stop(owner: Owner, cid: string) {
    return this.tx(async (c, notify) => {
      if (!(await this.lock(c, owner, cid))) return {};
      const run = await c.query("UPDATE queue_runs SET cancel_requested = true WHERE conversation_id = $1 AND state = 'running' RETURNING id", [cid]);
      await this.bump(c, cid, "state = 'paused', pause_reason = 'stopped'");
      notify(cid);
      return { runId: run.rows[0]?.id as string | undefined };
    });
  }

  /** paused -> idle (or running while a stopped answer is still finishing). */
  private async resumeLocked(c: Client, cid: string) {
    await this.bump(
      c,
      cid,
      `state = CASE WHEN EXISTS (SELECT 1 FROM queue_runs r WHERE r.conversation_id = conversation_queues.conversation_id AND r.state = 'running') THEN 'running' ELSE 'idle' END,
       pause_reason = NULL`,
    );
  }

  async resume(owner: Owner, cid: string, auth: Authorization): Promise<void> {
    await this.tx(async (c, notify) => {
      await this.lockOrFail(c, owner, cid, auth);
      await c.query("UPDATE queue_items SET decision_pending = false, version = version + 1, updated_at = clock_timestamp() WHERE conversation_id = $1 AND decision_pending", [cid]);
      await this.resumeLocked(c, cid);
      notify(cid);
    });
  }

  async retry(owner: Owner, cid: string, itemId: string, version: number, auth: Authorization) {
    return this.tx(async (c, notify) => {
      await this.lockOrFail(c, owner, cid, auth);
      const item = await this.item(c, owner, cid, itemId);
      if (!item.needsDecision) throw noDecision(item);
      if (item.version !== version) throw stale(item);
      const { rows } = await c.query(
        `UPDATE queue_items SET state = 'queued', decision_pending = false, error_code = NULL, error_message = NULL, finished_at = NULL,
           version = version + 1, updated_at = clock_timestamp() WHERE id = $1 RETURNING ${ITEM_COLS}`,
        [itemId],
      );
      await this.resumeLocked(c, cid);
      notify(cid);
      return toItem(rows[0]);
    });
  }

  async skip(owner: Owner, cid: string, itemId: string, version: number, auth: Authorization) {
    return this.tx(async (c, notify) => {
      await this.lockOrFail(c, owner, cid, auth);
      const item = await this.item(c, owner, cid, itemId);
      if (!item.needsDecision) throw noDecision(item);
      if (item.version !== version) throw stale(item);
      const { rows } = await c.query(`UPDATE queue_items SET decision_pending = false, version = version + 1, updated_at = clock_timestamp() WHERE id = $1 RETURNING ${ITEM_COLS}`, [itemId]);
      const others = await c.query("SELECT 1 FROM queue_items WHERE conversation_id = $1 AND decision_pending LIMIT 1", [cid]);
      if (others.rows.length) await this.bump(c, cid);
      else await this.resumeLocked(c, cid);
      notify(cid);
      return toItem(rows[0]);
    });
  }

  // --- worker side -------------------------------------------------------------------------------------------------
  async claim(workerId: string, leaseMs: number, maxActivePerOwner: number, projectIds: string[]): Promise<{ claim: Claim | null; changed: string[] }> {
    const changed: string[] = [];
    const claim = await this.tx(async (c, notify) => {
      const { rows } = await c.query(
        `SELECT q.conversation_id, q.tenant_id, q.project_id, q.owner_subject, q.auth_principal, (q.auth_valid_until <= clock_timestamp()) AS expired
         FROM conversation_queues q
         WHERE q.state = 'idle' AND q.project_id = ANY ($1::text[])
           AND EXISTS (SELECT 1 FROM queue_items i WHERE i.conversation_id = q.conversation_id AND i.state = 'queued')
           AND NOT EXISTS (SELECT 1 FROM queue_runs r WHERE r.conversation_id = q.conversation_id AND r.state = 'running')
         ORDER BY q.updated_at
         LIMIT 10
         FOR UPDATE OF q SKIP LOCKED`,
        [projectIds],
      );
      for (const q of rows) {
        const cid: string = q.conversation_id;
        if (q.expired) {
          await this.bump(c, cid, "state = 'paused', pause_reason = 'auth_required'");
          notify(cid);
          changed.push(cid);
          continue;
        }
        // per-owner concurrency, serialized per owner so two workers cannot both take the last slot
        await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`chatbot-queue-owner|${q.tenant_id}|${q.project_id}|${q.owner_subject}`]);
        const active = await c.query(
          `SELECT count(*)::int AS n FROM queue_runs r JOIN conversation_queues o ON o.conversation_id = r.conversation_id
           WHERE r.state = 'running' AND o.tenant_id = $1 AND o.project_id = $2 AND o.owner_subject = $3`,
          [q.tenant_id, q.project_id, q.owner_subject],
        );
        if (active.rows[0].n >= maxActivePerOwner) continue;
        const next = (await c.query(`SELECT ${ITEM_COLS} FROM queue_items WHERE conversation_id = $1 AND state = 'queued' ORDER BY position LIMIT 1 FOR UPDATE`, [cid])).rows[0];
        if (!next) continue;
        const run = await c.query(
          `INSERT INTO queue_runs (item_id, conversation_id, attempt, previous_run_id, worker_id, state, lease_until)
           VALUES ($1, $2, $3, $4, $5, 'running', clock_timestamp() + ${interval(leaseMs)}) RETURNING id`,
          [next.id, cid, next.attempts + 1, next.last_run_id, workerId],
        );
        const runId: string = run.rows[0].id;
        const item = await c.query(
          `UPDATE queue_items SET state = 'running', attempts = attempts + 1, last_run_id = $2, version = version + 1, updated_at = clock_timestamp()
           WHERE id = $1 RETURNING ${ITEM_COLS}`,
          [next.id, runId],
        );
        await this.bump(c, cid, "state = 'running'");
        notify(cid);
        changed.push(cid);
        const row = item.rows[0];
        return { runId, workerId, attempt: next.attempts + 1, conversationId: cid, item: { ...toItem(row), options: row.options ?? {} }, principal: q.auth_principal } satisfies Claim;
      }
      return null;
    });
    return { claim, changed };
  }

  /** Locks the run's conversation queue row (lock order), then checks the fence. */
  private async fenced(c: Client, runId: string, workerId: string) {
    const conv = await c.query("SELECT conversation_id FROM queue_runs WHERE id = $1", [runId]);
    if (!conv.rows[0]) return null;
    await c.query("SELECT 1 FROM conversation_queues WHERE conversation_id = $1 FOR UPDATE", [conv.rows[0].conversation_id]);
    const { rows } = await c.query("SELECT * FROM queue_runs WHERE id = $1 AND worker_id = $2 AND state = 'running' FOR UPDATE", [runId, workerId]);
    return rows[0] ?? null;
  }

  async startRun(runId: string, workerId: string) {
    return this.tx(async (c, notify) => {
      const run = await this.fenced(c, runId, workerId);
      if (!run) return null;
      const item = (await c.query("SELECT * FROM queue_items WHERE id = $1 FOR UPDATE", [run.item_id])).rows[0];
      let userMessageId: string = item.user_message_id;
      if (!userMessageId) {
        userMessageId = (
          await c.query("INSERT INTO messages (conversation_id, role, content, attachment_ids, status) VALUES ($1, 'user', $2, $3, 'complete') RETURNING id", [
            item.conversation_id,
            item.content,
            item.attachment_ids,
          ])
        ).rows[0].id;
      }
      // provenance stays "unknown" until finish() records the real dependencies: if the run is lost, its partial text
      // (which may quote evidence) is withheld from later model calls instead of being treated as source-free
      const answerMessageId: string = (
        await c.query("INSERT INTO messages (conversation_id, role, content, status, provenance) VALUES ($1, 'assistant', '', 'streaming', 'unknown') RETURNING id", [item.conversation_id])
      ).rows[0].id;
      await c.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [item.conversation_id]);
      await c.query("UPDATE queue_items SET user_message_id = $2, answer_message_id = $3, version = version + 1, updated_at = clock_timestamp() WHERE id = $1", [
        item.id,
        userMessageId,
        answerMessageId,
      ]);
      await c.query("UPDATE queue_runs SET answer_message_id = $2 WHERE id = $1", [runId, answerMessageId]);
      await this.bump(c, item.conversation_id);
      notify(item.conversation_id);
      return { userMessageId, answerMessageId };
    });
  }

  async markProviderStarted(runId: string, workerId: string) {
    const res = await this.pool.query("UPDATE queue_runs SET provider_started = true WHERE id = $1 AND worker_id = $2 AND state = 'running'", [runId, workerId]);
    return (res.rowCount ?? 0) > 0;
  }

  async heartbeat(runId: string, workerId: string, leaseMs: number, text?: string) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const { rows } = await c.query(
        `UPDATE queue_runs SET lease_until = clock_timestamp() + ${interval(leaseMs)}, heartbeat_at = clock_timestamp()
         WHERE id = $1 AND worker_id = $2 AND state = 'running' RETURNING cancel_requested, answer_message_id, conversation_id`,
        [runId, workerId],
      );
      if (!rows[0]) {
        await c.query("ROLLBACK");
        return { owned: false, cancelRequested: false };
      }
      if (text !== undefined && rows[0].answer_message_id) {
        await c.query("UPDATE messages SET content = $2 WHERE id = $1", [rows[0].answer_message_id, text]);
        await c.query("SELECT pg_notify($1, $2)", [QUEUE_CHANNEL, rows[0].conversation_id]);
      }
      await c.query("COMMIT");
      return { owned: true, cancelRequested: !!rows[0].cancel_requested };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async finish(runId: string, workerId: string, o: RunOutcome): Promise<boolean> {
    return this.tx(async (c, notify) => {
      const run = await this.fenced(c, runId, workerId);
      if (!run) return false;
      const err = o.state === "failed" || o.state === "interrupted" ? o.error : null;
      await c.query("UPDATE queue_runs SET state = $2, outcome = $3, finished_at = clock_timestamp() WHERE id = $1", [runId, o.state, err?.code ?? null]);
      if (run.answer_message_id) {
        await c.query("UPDATE messages SET content = $2, citations = $3, status = $4, provenance = $5, source_refs = $6, actions = $7, answered_by = $8 WHERE id = $1", [
          run.answer_message_id,
          o.text,
          o.citations.length ? JSON.stringify(o.citations) : null,
          o.state === "completed" ? "complete" : o.state === "cancelled" ? "cancelled" : o.state === "interrupted" ? "interrupted" : "error",
          o.provenance,
          o.sourceRefs,
          o.state === "completed" && o.actions?.length ? JSON.stringify(o.actions) : null,
          o.answeredBy ? JSON.stringify(o.answeredBy) : null,
        ]);
      }
      await c.query(
        `UPDATE queue_items SET state = $2, error_code = $3, error_message = $4, decision_pending = ($2 IN ('failed', 'interrupted')), version = version + 1,
           updated_at = clock_timestamp(), finished_at = clock_timestamp() WHERE id = $1`,
        [run.item_id, o.state, err?.code ?? null, err?.message ?? null],
      );
      await activity(c, run.conversation_id);
      // mirrors applyFinish() in memory.ts
      await this.bump(
        c,
        run.conversation_id,
        `state = CASE WHEN $2 IN ('failed', 'interrupted') THEN 'paused' WHEN $2 = 'cancelled' AND state = 'running' THEN 'paused' WHEN $2 = 'completed' AND state = 'running' THEN 'idle' ELSE state END,
         pause_reason = CASE WHEN $2 = 'interrupted' THEN 'recovery' WHEN $2 = 'failed' THEN 'failed' WHEN $2 = 'cancelled' AND state = 'running' THEN 'stopped' WHEN $2 = 'completed' AND state = 'running' THEN NULL ELSE pause_reason END`.replaceAll("$2", `'${o.state}'`),
      );
      notify(run.conversation_id);
      return true;
    });
  }

  async recoverExpired(projectIds: string[]): Promise<string[]> {
    const expired = (
      await this.pool.query(
        `SELECT r.id, r.conversation_id FROM queue_runs r JOIN conversation_queues q ON q.conversation_id = r.conversation_id
         WHERE r.state = 'running' AND r.lease_until < clock_timestamp() AND q.project_id = ANY ($1::text[]) LIMIT 50`,
        [projectIds],
      )
    ).rows;
    const changed: string[] = [];
    for (const r of expired) {
      const done = await this.tx(async (c, notify) => {
        await c.query("SELECT 1 FROM conversation_queues WHERE conversation_id = $1 FOR UPDATE", [r.conversation_id]);
        const run = (await c.query("SELECT * FROM queue_runs WHERE id = $1 AND state = 'running' AND lease_until < clock_timestamp() FOR UPDATE", [r.id])).rows[0];
        if (!run) return false; // its worker renewed the lease, or another process recovered it
        if (!run.provider_started) {
          await c.query("UPDATE queue_runs SET state = 'interrupted', outcome = 'lost_before_model_call', finished_at = clock_timestamp() WHERE id = $1", [run.id]);
          if (run.answer_message_id) await c.query("UPDATE messages SET status = 'interrupted' WHERE id = $1", [run.answer_message_id]);
          await c.query("UPDATE queue_items SET state = 'queued', version = version + 1, updated_at = clock_timestamp() WHERE id = $1", [run.item_id]);
          await this.bump(c, run.conversation_id, "state = CASE WHEN state = 'running' THEN 'idle' ELSE state END");
        } else {
          await c.query("UPDATE queue_runs SET state = 'interrupted', outcome = 'lost_after_model_call', finished_at = clock_timestamp() WHERE id = $1", [run.id]);
          if (run.answer_message_id) await c.query("UPDATE messages SET status = 'interrupted' WHERE id = $1", [run.answer_message_id]);
          await c.query(
            `UPDATE queue_items SET state = 'interrupted', decision_pending = true, error_code = 'outcome_unknown',
               error_message = 'The server lost this answer while it was being generated. It was not repeated automatically.',
               version = version + 1, updated_at = clock_timestamp(), finished_at = clock_timestamp() WHERE id = $1`,
            [run.item_id],
          );
          await this.bump(c, run.conversation_id, "state = 'paused', pause_reason = 'recovery'");
        }
        notify(run.conversation_id);
        return true;
      });
      if (done) changed.push(r.conversation_id);
    }
    return changed;
  }

  /** LISTEN for queue changes from every server process ("<conversationId>" or "deleted:<conversationId>"). */
  async listen(onChange: (payload: string) => void): Promise<() => Promise<void>> {
    if (!this.databaseUrl) return async () => {};
    const client = new pg.Client({ connectionString: this.databaseUrl });
    await client.connect();
    client.on("notification", (m) => m.channel === QUEUE_CHANNEL && m.payload && onChange(m.payload));
    client.on("error", () => undefined); // the periodic worker tick still recovers and claims without notifications
    await client.query(`LISTEN ${QUEUE_CHANNEL}`);
    this.listener = client;
    return async () => {
      this.listener = null;
      await client.end().catch(() => undefined);
    };
  }

  async close(): Promise<void> {
    await this.listener?.end().catch(() => undefined);
  }
}

/** Meaningful activity (a submission, an edit, an answer started or ended): the retention clock restarts. */
async function activity(c: Client, cid: string) {
  await c.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [cid]);
}

/** The conversation was deleted while this operation ran (its row vanished under a foreign key): 404, not 500. */
function gone(e: unknown): unknown {
  return (e as { code?: string })?.code === "23503" ? new QueueError(404, "conversation_not_found", "This conversation does not exist for this user.") : e;
}

export function toItem(r: any): QueueItem {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    clientSubmissionId: r.client_submission_id,
    position: Number(r.position),
    state: r.state,
    content: r.content,
    attachmentIds: r.attachment_ids ?? [],
    version: r.version,
    attempts: r.attempts,
    userMessageId: r.user_message_id ?? undefined,
    answerMessageId: r.answer_message_id ?? undefined,
    error: r.error_code ? { code: r.error_code, message: r.error_message ?? "" } : undefined,
    needsDecision: !!r.decision_pending,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}
