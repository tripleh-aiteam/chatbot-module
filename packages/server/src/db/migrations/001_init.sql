-- 001: conversations, messages, attachments, and the built-in RAG store (pgvector + full-text).
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE conversations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  text NOT NULL,
  user_id     text NOT NULL,
  title       text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_owner ON conversations (project_id, user_id, updated_at DESC);

CREATE TABLE attachments (
  id             uuid PRIMARY KEY,
  project_id     text NOT NULL,
  user_id        text NOT NULL,
  name           text NOT NULL,
  content_type   text NOT NULL,
  size_bytes     integer NOT NULL,
  storage_key    text NOT NULL,
  extracted_text text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX attachments_owner ON attachments (project_id, user_id);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content         text NOT NULL,
  citations       jsonb,
  attachment_ids  uuid[] NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'interrupted', 'error')),
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX messages_conversation ON messages (conversation_id, created_at);

CREATE TABLE documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  text NOT NULL,
  source_id   text NOT NULL,
  title       text NOT NULL,
  url         text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, source_id)
);

-- Vectors have no fixed dimension so several embedding models can coexist; every row records its model and queries
-- only compare rows of one model. Exact (sequential) search; see docs/IMPLEMENTATION_CHECKLIST.md for ANN indexing.
CREATE TABLE chunks (
  id              bigserial PRIMARY KEY,
  document_id     uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  project_id      text NOT NULL,
  ordinal         integer NOT NULL,
  content         text NOT NULL,
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  embedding       vector NOT NULL,
  embedding_model text NOT NULL
);
CREATE INDEX chunks_project_model ON chunks (project_id, embedding_model);
CREATE INDEX chunks_tsv ON chunks USING gin (tsv);
