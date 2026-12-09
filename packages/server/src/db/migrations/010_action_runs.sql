-- 010 (2.8): server tools run at most once per offered action. One row per (answer message, action index).
-- "running" rows left by a stopped server are reported as an unknown outcome and are never run again.
CREATE TABLE action_runs (
  message_id     uuid        NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  action_index   integer     NOT NULL CHECK (action_index >= 0),
  status         text        NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  ran_by         text        NOT NULL,
  result_message text,
  error          jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (message_id, action_index)
);
