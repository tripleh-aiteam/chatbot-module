-- 002: verified identity and document permissions (2.1).
--
-- Conservative by design:
--  * Conversations/attachments created before 2.1 were keyed by the UNVERIFIED x-chatbot-user header. They are moved
--    to the subject "legacy-unverified:<old id>" so no verified user (whose token "sub" might equal the old header)
--    inherits them. They stay in the database; nobody can read them through the API.
--  * Documents: only the known FICTIONAL fixtures shipped in 2.0.0 (listed literally below) become project-visible.
--    Every other existing document is "unclassified": never retrieved, never cited, never opened, until an operator
--    classifies it with `npm run db:classify` (see MIGRATION.md).
--  * Assistant answers stored with citations before 2.1 have no source provenance: marked "unknown", which the chat
--    pipeline treats as inaccessible when building model input (the stored text itself is not changed).

-- conversations -------------------------------------------------------------------------------------------------------
ALTER TABLE conversations ADD COLUMN tenant_id text NOT NULL DEFAULT 'default';
UPDATE conversations SET user_id = 'legacy-unverified:' || user_id WHERE user_id NOT LIKE 'legacy-unverified:%';
ALTER TABLE conversations ALTER COLUMN tenant_id DROP DEFAULT;
DROP INDEX conversations_owner;
CREATE INDEX conversations_owner ON conversations (tenant_id, project_id, user_id, updated_at DESC);

-- attachments ---------------------------------------------------------------------------------------------------------
ALTER TABLE attachments ADD COLUMN tenant_id text NOT NULL DEFAULT 'default';
UPDATE attachments SET user_id = 'legacy-unverified:' || user_id WHERE user_id NOT LIKE 'legacy-unverified:%';
ALTER TABLE attachments ALTER COLUMN tenant_id DROP DEFAULT;
DROP INDEX attachments_owner;
CREATE INDEX attachments_owner ON attachments (tenant_id, project_id, user_id);

-- messages: what an answer depends on ("doc:<id>" / "ext:<id>"), including earlier answers it was shown --------------
ALTER TABLE messages
  ADD COLUMN provenance text NOT NULL DEFAULT 'none' CHECK (provenance IN ('none', 'tracked', 'unknown')),
  ADD COLUMN source_refs text[] NOT NULL DEFAULT '{}';
UPDATE messages SET provenance = 'unknown'
 WHERE role = 'assistant' AND citations IS NOT NULL AND jsonb_typeof(citations) = 'array' AND jsonb_array_length(citations) > 0;

-- documents: tenant, ownership namespace, visibility, grants ----------------------------------------------------------
ALTER TABLE documents
  ADD COLUMN tenant_id text,
  ADD COLUMN namespace text,
  ADD COLUMN owner_subject text,
  ADD COLUMN visibility text,
  ADD COLUMN grant_users text[] NOT NULL DEFAULT '{}',
  ADD COLUMN grant_groups text[] NOT NULL DEFAULT '{}',
  ADD COLUMN classification text;

-- The fictional demo fixtures of 2.0.0 (packages/server/src/fixtures/demo-documents.ts). Nothing else is matched.
UPDATE documents
   SET tenant_id = 'demo', namespace = 'fixture:demo', owner_subject = 'system:fixtures', visibility = 'project', classification = 'fixture'
 WHERE (project_id, source_id) IN (
   ('digital-twin', 'demo-dt-1'), ('digital-twin', 'demo-dt-2'),
   ('law-agent', 'demo-law-1'),
   ('lrt', 'demo-lrt-1'),
   ('meeting-agent', 'demo-meet-1'),
   ('showcase', 'demo-showcase-1'), ('showcase', 'demo-showcase-2')
 );

-- Everything else: permissions cannot be established. Fail closed.
UPDATE documents
   SET tenant_id = 'default', namespace = 'legacy:unclassified', owner_subject = NULL, visibility = 'unclassified', classification = 'legacy-unclassified'
 WHERE visibility IS NULL;

ALTER TABLE documents ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE documents ALTER COLUMN namespace SET NOT NULL;
ALTER TABLE documents ALTER COLUMN visibility SET NOT NULL;
ALTER TABLE documents ADD CONSTRAINT documents_visibility_check CHECK (visibility IN ('private', 'restricted', 'project', 'unclassified'));
ALTER TABLE documents ADD CONSTRAINT documents_owner_check CHECK (visibility IN ('project', 'unclassified') OR owner_subject IS NOT NULL);
ALTER TABLE documents DROP CONSTRAINT documents_project_id_source_id_key;
-- a source id is unique per owner namespace: one user can never replace another user's document by reusing its id
ALTER TABLE documents ADD CONSTRAINT documents_source_identity UNIQUE (tenant_id, project_id, namespace, source_id);
CREATE INDEX documents_scope ON documents (tenant_id, project_id, visibility);

-- chunks: tenant column so the permission filter can use the tenant+project index ------------------------------------
ALTER TABLE chunks ADD COLUMN tenant_id text;
UPDATE chunks c SET tenant_id = d.tenant_id FROM documents d WHERE d.id = c.document_id;
ALTER TABLE chunks ALTER COLUMN tenant_id SET NOT NULL;
DROP INDEX chunks_project_model;
CREATE INDEX chunks_scope_model ON chunks (tenant_id, project_id, embedding_model);
