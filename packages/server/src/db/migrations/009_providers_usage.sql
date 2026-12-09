-- 009 (2.7): which provider answered, and daily token usage per user (counts only, never text).
ALTER TABLE messages ADD COLUMN answered_by jsonb;

CREATE TABLE usage_daily (
  tenant_id          text    NOT NULL,
  project_id         text    NOT NULL,
  user_id            text    NOT NULL,
  day                date    NOT NULL,
  provider           text    NOT NULL,
  model              text    NOT NULL DEFAULT '',
  requests           integer NOT NULL DEFAULT 0,
  estimated_requests integer NOT NULL DEFAULT 0,
  input_tokens       bigint  NOT NULL DEFAULT 0,
  output_tokens      bigint  NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, project_id, day, user_id, provider, model)
);
