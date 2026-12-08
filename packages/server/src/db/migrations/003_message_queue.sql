-- 003: server-authoritative message queue (2.2).
--
-- Queue items, answer runs and per-conversation queue state live here, so ordering, Stop/Resume, failures and
-- recovery do not depend on any browser tab or server process. See docs/ARCHITECTURE.md "Message queue".
--
-- Nothing here stores an access token or an assembled model prompt: a queued item keeps the user's text, attachment
-- ids and non-sensitive options; evidence is retrieved again, with current permissions, when the item starts.

-- messages: an answer being generated, and an answer stopped by the user ---------------------------------------------
ALTER TABLE messages DROP CONSTRAINT messages_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_status_check CHECK (status IN ('complete', 'streaming', 'cancelled', 'interrupted', 'error'));

-- conversations: idempotent creation (a retried "new conversation" request returns the same conversation) ------------
ALTER TABLE conversations ADD COLUMN client_request_id text;
CREATE UNIQUE INDEX conversations_client_request ON conversations (tenant_id, project_id, user_id, client_request_id) WHERE client_request_id IS NOT NULL;

-- one row per conversation that has used the queue -------------------------------------------------------------------
CREATE TABLE conversation_queues (
  conversation_id  uuid PRIMARY KEY REFERENCES conversations (id) ON DELETE CASCADE,
  tenant_id        text NOT NULL,
  project_id       text NOT NULL,
  owner_subject    text NOT NULL,
  state            text NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'running', 'paused')),
  pause_reason     text CHECK (pause_reason IN ('stopped', 'failed', 'auth_required', 'recovery')),
  pause_message    text,
  next_position    bigint NOT NULL DEFAULT 1,
  version          bigint NOT NULL DEFAULT 1,
  -- the owner's most recent VERIFIED identity (subject, tenant, project, roles, groups, method). Never a token.
  auth_principal   jsonb NOT NULL,
  -- queued items start only before this time (the token's expiry, or a short window for identities without one)
  auth_valid_until timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX conversation_queues_claim ON conversation_queues (state, updated_at);
CREATE INDEX conversation_queues_owner ON conversation_queues (tenant_id, project_id, owner_subject);

CREATE TABLE queue_items (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id        uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  tenant_id              text NOT NULL,
  project_id             text NOT NULL,
  owner_subject          text NOT NULL,
  client_submission_id   text NOT NULL,
  -- hash of the ORIGINAL submission (text, attachments, options): a reused key with different content is a conflict
  submission_fingerprint text NOT NULL,
  position               bigint NOT NULL,
  state                  text NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  content                text NOT NULL,
  attachment_ids         uuid[] NOT NULL DEFAULT '{}',
  options                jsonb NOT NULL DEFAULT '{}',
  version                integer NOT NULL DEFAULT 1,
  attempts               integer NOT NULL DEFAULT 0,
  decision_pending       boolean NOT NULL DEFAULT false,
  last_run_id            uuid,
  user_message_id        uuid REFERENCES messages (id) ON DELETE SET NULL,
  answer_message_id      uuid REFERENCES messages (id) ON DELETE SET NULL,
  error_code             text,
  error_message          text,
  created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at            timestamptz,
  UNIQUE (conversation_id, position),
  -- idempotency: one item per owner + project + conversation + submission key (also guards simultaneous duplicates)
  UNIQUE (tenant_id, project_id, owner_subject, conversation_id, client_submission_id)
);
CREATE INDEX queue_items_pending ON queue_items (conversation_id, position) WHERE state = 'queued';

-- one row per answer attempt ----------------------------------------------------------------------------------------
CREATE TABLE queue_runs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id           uuid NOT NULL REFERENCES queue_items (id) ON DELETE CASCADE,
  conversation_id   uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  attempt           integer NOT NULL,
  previous_run_id   uuid,
  worker_id         text NOT NULL,
  state             text NOT NULL CHECK (state IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
  outcome           text,
  cancel_requested  boolean NOT NULL DEFAULT false,
  -- set (durably) just BEFORE the model is called: after that, a lost run's outcome is unknown
  provider_started  boolean NOT NULL DEFAULT false,
  answer_message_id uuid,
  lease_until       timestamptz NOT NULL,
  heartbeat_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at       timestamptz
);
-- at most one active answer per conversation, whatever the number of server processes
CREATE UNIQUE INDEX queue_runs_one_active ON queue_runs (conversation_id) WHERE state = 'running';
CREATE INDEX queue_runs_lease ON queue_runs (lease_until) WHERE state = 'running';
