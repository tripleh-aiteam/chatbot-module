-- 005: conversation data lifecycle (2.3): export, deletion, retention. See docs/DATA_LIFECYCLE.md.
--
-- Nothing here stores message text, attachment contents, tokens or file paths outside the storage root:
--  * conversation_deletions is the deletion LEDGER: ids, scope, a one-way hash of the owner, reason and time. It lets an
--    operator re-apply deletions after restoring an older backup (see `chatbot-server deletions reapply`).
--  * cleanup_jobs is the OUTBOX for physical clean-up outside the database (attachment files). A job is written in the
--    same transaction as the logical deletion, then retried until the file is gone (deleting a missing file succeeds).
--  * retention_activations records that an operator looked at a retention policy's dry run and switched it on. The
--    scheduler only applies a policy whose hash matches the activated one: changing projects.json never starts
--    deleting existing data by itself.

CREATE TABLE conversation_deletions (
  conversation_id uuid PRIMARY KEY,
  tenant_id       text NOT NULL,
  project_id      text NOT NULL,
  -- sha256(tenant \0 project \0 subject): lets the owner's repeated delete succeed without storing the subject
  owner_hash      text NOT NULL,
  reason          text NOT NULL CHECK (reason IN ('user', 'retention', 'operator', 'reapplied')),
  -- attachments deleted with the conversation (ids only; their files are removed through cleanup_jobs)
  attachment_ids  uuid[] NOT NULL DEFAULT '{}',
  deleted_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX conversation_deletions_time ON conversation_deletions (deleted_at);

CREATE TABLE cleanup_jobs (
  id              bigserial PRIMARY KEY,
  project_id      text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('attachment_file')),
  -- the AttachmentStorage key ("<project>/<uuid>"), never a file-system path
  storage_key     text NOT NULL,
  conversation_id uuid,
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  locked_by       text,
  lease_until     timestamptz,
  -- an error CODE only (for example EACCES); never an error message, which could quote a path or content
  last_error_code text,
  last_error_at   timestamptz,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at     timestamptz
);
CREATE INDEX cleanup_jobs_due ON cleanup_jobs (project_id, next_attempt_at) WHERE state = 'pending';

CREATE TABLE retention_activations (
  project_id     text PRIMARY KEY,
  policy_hash    text NOT NULL,
  policy         jsonb NOT NULL,
  -- the number of records the dry run showed when the operator activated it
  expected_count integer NOT NULL,
  activated_by   text NOT NULL,
  activated_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- one row per retention sweep (observable progress and failures; counts only)
CREATE TABLE retention_runs (
  id                    bigserial PRIMARY KEY,
  project_id            text NOT NULL,
  worker_id             text NOT NULL,
  started_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at           timestamptz,
  conversations_deleted integer NOT NULL DEFAULT 0,
  uploads_deleted       integer NOT NULL DEFAULT 0,
  deferred_active       integer NOT NULL DEFAULT 0,
  error_code            text
);
CREATE INDEX retention_runs_project ON retention_runs (project_id, started_at DESC);

-- shared-reference checks: which messages / queue items still use an attachment
CREATE INDEX messages_attachment_ids ON messages USING gin (attachment_ids);
CREATE INDEX queue_items_attachment_ids ON queue_items USING gin (attachment_ids);
-- retention candidates: conversations.updated_at is the last meaningful activity (see docs/DATA_LIFECYCLE.md)
CREATE INDEX conversations_activity ON conversations (project_id, updated_at);
CREATE INDEX attachments_age ON attachments (project_id, created_at);
