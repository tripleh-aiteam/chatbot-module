/**
 * Data lifecycle in PostgreSQL (tables from migration 005). See lifecycle/types.ts and docs/DATA_LIFECYCLE.md.
 *
 * Lock order (shared with queue/postgres.ts so nothing can deadlock): conversation_queues row -> conversations row ->
 * queue_runs -> attachments. Queue submit/edit lock the attachments they link FOR KEY SHARE inside their transaction,
 * so a deletion that is about to remove an attachment and a submission that links it are serialized: either the
 * submission commits first (the attachment is then "used elsewhere" and kept) or the deletion does (the submission
 * fails with attachment_not_found). Changes are announced with pg_notify('chatbot_queue', 'deleted:<id>').
 */
import pg from "pg";
import { QUEUE_CHANNEL, ITEM_COLS, toItem } from "../queue/postgres.js";
import { CONV_COLS, MSG_COLS, actionRun, toConversation, withAttachments } from "../storage/postgres.js";
import type { Owner } from "../storage/types.js";
import {
  UUID,
  ownerHash,
  type Activation,
  type CleanupJob,
  type CleanupStatus,
  type DeleteResult,
  type DeletionReason,
  type ExpiryGuard,
  type ExportData,
  type LedgerEntry,
  type LifecycleStore,
  type RetentionCounts,
  type RetentionRunRecord,
} from "./types.js";

type Client = pg.PoolClient;
const NONE: DeleteResult = { deleted: false, alreadyDeleted: false, runIds: [], attachmentsDeleted: 0, attachmentsKept: 0 };
const RETRYABLE = new Set(["40P01", "40001"]); // deadlock detected, serialization failure

interface ConvRow {
  id: string;
  tenant_id: string;
  project_id: string;
  user_id: string;
  updated_at: Date;
}

export class PostgresLifecycleStore implements LifecycleStore {
  constructor(private readonly pool: pg.Pool) {}

  private async tx<T>(fn: (c: Client) => Promise<T>, isolation = ""): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const c = await this.pool.connect();
      try {
        await c.query(`BEGIN${isolation ? ` ISOLATION LEVEL ${isolation}` : ""}`);
        const out = await fn(c);
        await c.query("COMMIT");
        return out;
      } catch (e) {
        await c.query("ROLLBACK").catch(() => undefined);
        if (attempt < 3 && RETRYABLE.has((e as { code?: string }).code ?? "")) continue;
        throw e;
      } finally {
        c.release();
      }
    }
  }

  // --- deletion ------------------------------------------------------------------------------------------------------
  async deleteConversation(owner: Owner, cid: string): Promise<DeleteResult> {
    if (!UUID.test(cid)) return NONE;
    return this.tx(async (c) => {
      await c.query("SELECT 1 FROM conversation_queues WHERE conversation_id = $1 FOR UPDATE", [cid]);
      const conv = (
        await c.query<ConvRow>("SELECT id, tenant_id, project_id, user_id, updated_at FROM conversations WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND user_id = $4 FOR UPDATE", [
          cid,
          owner.tenantId,
          owner.projectId,
          owner.subject,
        ])
      ).rows[0];
      if (!conv) {
        // a repeated request of the same owner succeeds; anyone else learns nothing (404 for both cases)
        const led = await c.query("SELECT 1 FROM conversation_deletions WHERE conversation_id = $1 AND tenant_id = $2 AND project_id = $3 AND owner_hash = $4", [
          cid,
          owner.tenantId,
          owner.projectId,
          ownerHash(owner),
        ]);
        return { ...NONE, alreadyDeleted: led.rows.length > 0 };
      }
      return this.purge(c, conv, "user");
    });
  }

  async deleteById(projectId: string, cid: string, reason: DeletionReason, guard?: ExpiryGuard) {
    if (!UUID.test(cid)) return NONE;
    return this.tx(async (c) => {
      await c.query("SELECT 1 FROM conversation_queues WHERE conversation_id = $1 FOR UPDATE", [cid]);
      const conv = (await c.query<ConvRow>("SELECT id, tenant_id, project_id, user_id, updated_at FROM conversations WHERE id = $1 AND project_id = $2 FOR UPDATE", [cid, projectId])).rows[0];
      if (!conv) return NONE;
      if (guard) {
        // re-checked under lock: activity since the candidate list was made keeps the conversation
        if (!(new Date(conv.updated_at) < guard.cutoff)) return { ...NONE, skipped: "not_expired" as const };
        const active = await c.query("SELECT 1 FROM queue_runs WHERE conversation_id = $1 AND state = 'running' AND lease_until > clock_timestamp()", [cid]);
        if (active.rows.length && new Date(conv.updated_at) >= guard.activeCutoff) return { ...NONE, skipped: "active" as const };
      }
      return this.purge(c, conv, reason);
    });
  }

  /** Removes a LOCKED conversation and everything it owns, in one transaction (see the file comment for lock order). */
  private async purge(c: Client, conv: ConvRow, reason: DeletionReason): Promise<DeleteResult> {
    const cid = conv.id;
    const runs = await c.query<{ id: string; state: string }>("SELECT id, state FROM queue_runs WHERE conversation_id = $1 ORDER BY id FOR UPDATE", [cid]);
    const runIds = runs.rows.filter((r) => r.state === "running").map((r) => r.id);
    const refs = (
      await c.query<{ id: string }>(
        `SELECT DISTINCT x.id FROM (
           SELECT unnest(attachment_ids) AS id FROM messages WHERE conversation_id = $1
           UNION ALL SELECT unnest(attachment_ids) FROM queue_items WHERE conversation_id = $1) x`,
        [cid],
      )
    ).rows.map((r) => r.id);
    const { deletable, kept } = await this.unusedElsewhere(c, refs, cid);
    await c.query("DELETE FROM queue_runs WHERE conversation_id = $1", [cid]);
    await c.query("DELETE FROM queue_items WHERE conversation_id = $1", [cid]);
    await c.query("DELETE FROM messages WHERE conversation_id = $1", [cid]);
    await c.query("DELETE FROM conversation_queues WHERE conversation_id = $1", [cid]);
    await c.query("DELETE FROM conversations WHERE id = $1", [cid]);
    await this.removeAttachments(c, deletable, cid);
    await c.query(
      `INSERT INTO conversation_deletions (conversation_id, tenant_id, project_id, owner_hash, reason, attachment_ids)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (conversation_id) DO NOTHING`,
      [cid, conv.tenant_id, conv.project_id, ownerHash({ tenantId: conv.tenant_id, projectId: conv.project_id, subject: conv.user_id }), reason, deletable.map((a) => a.id)],
    );
    await c.query("SELECT pg_notify($1, $2)", [QUEUE_CHANNEL, `deleted:${cid}`]);
    return { deleted: true, alreadyDeleted: false, runIds, attachmentsDeleted: deletable.length, attachmentsKept: kept };
  }

  /** Locks the attachments, then keeps those another conversation (message or queue item) still uses. */
  private async unusedElsewhere(c: Client, ids: string[], cid: string | null) {
    if (!ids.length) return { deletable: [] as { id: string; project_id: string; storage_key: string }[], kept: 0 };
    const locked = (await c.query<{ id: string; project_id: string; storage_key: string }>("SELECT id, project_id, storage_key FROM attachments WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [ids]))
      .rows;
    const used = new Set(
      (
        await c.query<{ id: string }>(
          `SELECT DISTINCT x.id FROM (
             SELECT unnest(attachment_ids) AS id FROM messages WHERE attachment_ids && $1::uuid[] AND ($2::uuid IS NULL OR conversation_id <> $2)
             UNION ALL SELECT unnest(attachment_ids) FROM queue_items WHERE attachment_ids && $1::uuid[] AND ($2::uuid IS NULL OR conversation_id <> $2)) x
           WHERE x.id = ANY($1::uuid[])`,
          [ids, cid],
        )
      ).rows.map((r) => r.id),
    );
    const deletable = locked.filter((a) => !used.has(a.id));
    return { deletable, kept: locked.length - deletable.length };
  }

  private async removeAttachments(c: Client, list: { id: string; project_id: string; storage_key: string }[], cid: string | null) {
    if (!list.length) return;
    await c.query("DELETE FROM attachments WHERE id = ANY($1::uuid[])", [list.map((a) => a.id)]);
    await c.query(
      `INSERT INTO cleanup_jobs (project_id, kind, storage_key, conversation_id)
       SELECT p, 'attachment_file', k, $3 FROM unnest($1::text[], $2::text[]) AS t(p, k)`,
      [list.map((a) => a.project_id), list.map((a) => a.storage_key), cid],
    );
  }

  // --- export --------------------------------------------------------------------------------------------------------
  async readForExport(owner: Owner, cid: string, maxMessages: number): Promise<ExportData | null | "too_large"> {
    if (!UUID.test(cid)) return null;
    // one consistent view: a concurrent deletion either happened before (null) or after (complete export)
    return this.tx(async (c) => {
      const conv = (
        await c.query(`SELECT ${CONV_COLS} FROM conversations WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND user_id = $4`, [
          cid,
          owner.tenantId,
          owner.projectId,
          owner.subject,
        ])
      ).rows[0];
      if (!conv) return null;
      const n = (await c.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1", [cid])).rows[0].n;
      if (n > maxMessages) return "too_large" as const;
      const rows = (await c.query(`SELECT ${MSG_COLS} FROM messages WHERE conversation_id = $1 ORDER BY created_at, id`, [cid])).rows;
      const items = (await c.query(`SELECT ${ITEM_COLS} FROM queue_items WHERE conversation_id = $1 ORDER BY position`, [cid])).rows.map(toItem);
      const q = (await c.query("SELECT state, pause_reason FROM conversation_queues WHERE conversation_id = $1", [cid])).rows[0];
      const runs = (await c.query("SELECT r.* FROM action_runs r JOIN messages m ON m.id = r.message_id WHERE m.conversation_id = $1 ORDER BY r.created_at", [cid])).rows.map(actionRun);
      return {
        conversation: toConversation(conv),
        messages: await withAttachments(c, rows),
        actionRuns: runs,
        items,
        queue: { state: q?.state ?? "idle", pauseReason: q?.state === "paused" ? (q.pause_reason ?? undefined) : undefined },
      };
    }, "REPEATABLE READ");
  }

  // --- clean-up outbox ------------------------------------------------------------------------------------------------
  async claimCleanup(workerId: string, projectIds: string[], limit: number, leaseMs: number): Promise<CleanupJob[]> {
    const { rows } = await this.pool.query(
      `UPDATE cleanup_jobs SET locked_by = $1, lease_until = clock_timestamp() + make_interval(secs => $4::double precision / 1000), attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM cleanup_jobs
         WHERE state = 'pending' AND project_id = ANY($2::text[]) AND next_attempt_at <= clock_timestamp()
           AND (lease_until IS NULL OR lease_until < clock_timestamp())
         ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED)
       RETURNING id, project_id, storage_key, attempts`,
      [workerId, projectIds, limit, leaseMs],
    );
    return rows.map((r) => ({ id: String(r.id), projectId: r.project_id, storageKey: r.storage_key, attempts: r.attempts }));
  }

  async completeCleanup(jobId: string, workerId: string): Promise<boolean> {
    const res = await this.pool.query(
      "UPDATE cleanup_jobs SET state = 'done', finished_at = clock_timestamp(), locked_by = NULL, lease_until = NULL WHERE id = $1 AND locked_by = $2 AND state = 'pending'",
      [jobId, workerId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async failCleanup(jobId: string, workerId: string, errorCode: string, retryInMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE cleanup_jobs SET last_error_code = $3, last_error_at = clock_timestamp(), next_attempt_at = clock_timestamp() + make_interval(secs => $4::double precision / 1000), locked_by = NULL, lease_until = NULL
       WHERE id = $1 AND locked_by = $2 AND state = 'pending'`,
      [jobId, workerId, errorCode.slice(0, 40), retryInMs],
    );
  }

  async cleanupStatus(projectIds: string[]): Promise<CleanupStatus> {
    const r = (
      await this.pool.query(
        `SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending,
                count(*) FILTER (WHERE state = 'pending' AND last_error_code IS NOT NULL)::int AS failing,
                count(*) FILTER (WHERE state = 'done')::int AS done,
                (SELECT last_error_code FROM cleanup_jobs WHERE project_id = ANY($1::text[]) AND state = 'pending' AND last_error_code IS NOT NULL ORDER BY last_error_at DESC LIMIT 1) AS last_error
         FROM cleanup_jobs WHERE project_id = ANY($1::text[])`,
        [projectIds],
      )
    ).rows[0];
    return { pending: r.pending, failing: r.failing, done: r.done, lastErrorCode: r.last_error ?? undefined };
  }

  async retryCleanupNow(projectIds: string[]): Promise<number> {
    const res = await this.pool.query("UPDATE cleanup_jobs SET next_attempt_at = clock_timestamp() WHERE state = 'pending' AND project_id = ANY($1::text[])", [projectIds]);
    return res.rowCount ?? 0;
  }

  // --- retention -----------------------------------------------------------------------------------------------------
  /** Expired conversations of a project ($1 project, $2 cutoff, $3 activeCutoff). */
  private static readonly EXPIRED = `
    SELECT c.id, c.updated_at FROM conversations c
    WHERE c.project_id = $1 AND c.updated_at < $2
      AND NOT (c.updated_at >= $3 AND EXISTS (
        SELECT 1 FROM queue_runs r WHERE r.conversation_id = c.id AND r.state = 'running' AND r.lease_until > clock_timestamp()))`;

  async retentionCounts(projectId: string, guard: ExpiryGuard | null, uploadCutoff: Date | null): Promise<RetentionCounts> {
    const out: RetentionCounts = { conversations: 0, messages: 0, queueItems: 0, attachments: 0, deferredActive: 0, unattachedUploads: 0 };
    await this.tx(async (c) => {
      if (guard) {
        const r = (
          await c.query(
            `WITH exp AS (${PostgresLifecycleStore.EXPIRED}),
             refs AS (
               SELECT DISTINCT x.id FROM (
                 SELECT unnest(attachment_ids) AS id FROM messages WHERE conversation_id IN (SELECT id FROM exp)
                 UNION ALL SELECT unnest(attachment_ids) FROM queue_items WHERE conversation_id IN (SELECT id FROM exp)) x)
             SELECT (SELECT count(*) FROM exp)::int AS conversations,
                    (SELECT count(*) FROM messages WHERE conversation_id IN (SELECT id FROM exp))::int AS messages,
                    (SELECT count(*) FROM queue_items WHERE conversation_id IN (SELECT id FROM exp))::int AS items,
                    (SELECT count(*) FROM refs r JOIN attachments a ON a.id = r.id
                      WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.attachment_ids @> ARRAY[r.id] AND m.conversation_id NOT IN (SELECT id FROM exp))
                        AND NOT EXISTS (SELECT 1 FROM queue_items q WHERE q.attachment_ids @> ARRAY[r.id] AND q.conversation_id NOT IN (SELECT id FROM exp)))::int AS attachments,
                    (SELECT count(*) FROM conversations c WHERE c.project_id = $1 AND c.updated_at < $2 AND c.id NOT IN (SELECT id FROM exp))::int AS deferred`,
            [projectId, guard.cutoff, guard.activeCutoff],
          )
        ).rows[0];
        Object.assign(out, { conversations: r.conversations, messages: r.messages, queueItems: r.items, attachments: r.attachments, deferredActive: r.deferred });
      }
      if (uploadCutoff) {
        out.unattachedUploads = (
          await c.query(
            `SELECT count(*)::int AS n FROM attachments a WHERE a.project_id = $1 AND a.created_at < $2
               AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.attachment_ids @> ARRAY[a.id])
               AND NOT EXISTS (SELECT 1 FROM queue_items q WHERE q.attachment_ids @> ARRAY[a.id])`,
            [projectId, uploadCutoff],
          )
        ).rows[0].n;
      }
    }, "REPEATABLE READ");
    return out;
  }

  async expiredConversationIds(projectId: string, guard: ExpiryGuard, limit: number): Promise<string[]> {
    const { rows } = await this.pool.query(`${PostgresLifecycleStore.EXPIRED} ORDER BY c.updated_at, c.id LIMIT $4`, [projectId, guard.cutoff, guard.activeCutoff, limit]);
    return rows.map((r) => r.id);
  }

  async expireUnattachedUploads(projectId: string, cutoff: Date, limit: number): Promise<number> {
    return this.tx(async (c) => {
      // SKIP LOCKED: an upload being linked right now (FOR KEY SHARE in queue submit) is left for the next sweep
      const { rows } = await c.query<{ id: string; project_id: string; storage_key: string }>(
        `SELECT a.id, a.project_id, a.storage_key FROM attachments a WHERE a.project_id = $1 AND a.created_at < $2
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.attachment_ids @> ARRAY[a.id])
           AND NOT EXISTS (SELECT 1 FROM queue_items q WHERE q.attachment_ids @> ARRAY[a.id])
         ORDER BY a.created_at, a.id LIMIT $3 FOR UPDATE OF a SKIP LOCKED`,
        [projectId, cutoff, limit],
      );
      const { deletable } = await this.unusedElsewhere(c, rows.map((r) => r.id), null);
      await this.removeAttachments(c, deletable, null);
      return deletable.length;
    });
  }

  async getActivation(projectId: string): Promise<Activation | null> {
    const r = (await this.pool.query("SELECT * FROM retention_activations WHERE project_id = $1", [projectId])).rows[0];
    return r
      ? { projectId: r.project_id, policyHash: r.policy_hash, policy: r.policy, expectedCount: r.expected_count, activatedBy: r.activated_by, activatedAt: new Date(r.activated_at).toISOString() }
      : null;
  }

  async setActivation(projectId: string, a: Omit<Activation, "projectId" | "activatedAt"> | null): Promise<void> {
    if (!a) {
      await this.pool.query("DELETE FROM retention_activations WHERE project_id = $1", [projectId]);
      return;
    }
    await this.pool.query(
      `INSERT INTO retention_activations (project_id, policy_hash, policy, expected_count, activated_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (project_id) DO UPDATE SET policy_hash = EXCLUDED.policy_hash, policy = EXCLUDED.policy, expected_count = EXCLUDED.expected_count,
         activated_by = EXCLUDED.activated_by, activated_at = clock_timestamp()`,
      [projectId, a.policyHash, JSON.stringify(a.policy), a.expectedCount, a.activatedBy.slice(0, 120)],
    );
  }

  async withRetentionLock<T>(projectId: string, fn: () => Promise<T>): Promise<T | "busy"> {
    const c = await this.pool.connect();
    const key = `chatbot-retention|${projectId}`;
    try {
      const got = (await c.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [key])).rows[0].ok;
      if (!got) return "busy";
      try {
        return await fn();
      } finally {
        await c.query("SELECT pg_advisory_unlock(hashtext($1))", [key]).catch(() => undefined);
      }
    } finally {
      c.release();
    }
  }

  async recordRetentionRun(run: RetentionRunRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO retention_runs (project_id, worker_id, started_at, finished_at, conversations_deleted, uploads_deleted, deferred_active, error_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [run.projectId, run.workerId, run.startedAt, run.finishedAt ?? null, run.conversationsDeleted, run.uploadsDeleted, run.deferredActive, run.errorCode ?? null],
    );
  }

  async lastRetentionRuns(projectId: string, limit: number): Promise<RetentionRunRecord[]> {
    const { rows } = await this.pool.query("SELECT * FROM retention_runs WHERE project_id = $1 ORDER BY started_at DESC, id DESC LIMIT $2", [projectId, limit]);
    return rows.map((r) => ({
      projectId: r.project_id,
      workerId: r.worker_id,
      startedAt: new Date(r.started_at).toISOString(),
      finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : undefined,
      conversationsDeleted: r.conversations_deleted,
      uploadsDeleted: r.uploads_deleted,
      deferredActive: r.deferred_active,
      errorCode: r.error_code ?? undefined,
    }));
  }

  // --- ledger --------------------------------------------------------------------------------------------------------
  async ledger(opts: { since?: Date; projectIds?: string[] } = {}): Promise<LedgerEntry[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM conversation_deletions WHERE ($1::timestamptz IS NULL OR deleted_at >= $1) AND ($2::text[] IS NULL OR project_id = ANY($2::text[]))
       ORDER BY deleted_at, conversation_id`,
      [opts.since ?? null, opts.projectIds ?? null],
    );
    return rows.map((r) => ({
      conversationId: r.conversation_id,
      tenantId: r.tenant_id,
      projectId: r.project_id,
      ownerHash: r.owner_hash,
      reason: r.reason,
      attachmentIds: r.attachment_ids ?? [],
      deletedAt: new Date(r.deleted_at).toISOString(),
    }));
  }

  async reapply(entries: LedgerEntry[]): Promise<{ conversations: number; attachments: number }> {
    let conversations = 0;
    let attachments = 0;
    for (const e of entries) {
      if (!UUID.test(e.conversationId) || !e.attachmentIds.every((id) => UUID.test(id))) throw new Error(`ledger entry ${e.conversationId}: invalid id`);
      await this.tx(async (c) => {
        // the entry first (keeps its original reason and time), so purge() below does not replace it
        await c.query(
          `INSERT INTO conversation_deletions (conversation_id, tenant_id, project_id, owner_hash, reason, attachment_ids, deleted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (conversation_id) DO NOTHING`,
          [e.conversationId, e.tenantId, e.projectId, e.ownerHash, e.reason, e.attachmentIds, e.deletedAt],
        );
        await c.query("SELECT 1 FROM conversation_queues WHERE conversation_id = $1 FOR UPDATE", [e.conversationId]);
        const conv = (await c.query<ConvRow>("SELECT id, tenant_id, project_id, user_id, updated_at FROM conversations WHERE id = $1 FOR UPDATE", [e.conversationId])).rows[0];
        if (conv) {
          const r = await this.purge(c, conv, "reapplied");
          conversations++;
          attachments += r.attachmentsDeleted;
        }
        // attachments recorded as deleted that a restore brought back without their conversation
        const back = e.attachmentIds.length ? (await c.query<{ id: string }>("SELECT id FROM attachments WHERE id = ANY($1::uuid[])", [e.attachmentIds])).rows.map((r) => r.id) : [];
        const { deletable } = await this.unusedElsewhere(c, back, e.conversationId);
        await this.removeAttachments(c, deletable, e.conversationId);
        attachments += deletable.length;
      });
    }
    return { conversations, attachments };
  }

  async setActivity(owner: Owner, cid: string, at: Date): Promise<boolean> {
    if (!UUID.test(cid)) return false;
    const res = await this.pool.query("UPDATE conversations SET updated_at = $5 WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND user_id = $4", [
      cid,
      owner.tenantId,
      owner.projectId,
      owner.subject,
      at,
    ]);
    return (res.rowCount ?? 0) > 0;
  }
}
