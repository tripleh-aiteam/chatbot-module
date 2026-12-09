-- 007: RAG evidence (2.5). Where each passage sits, the date its source applies from, and the ingested text for safe
-- reindexing.
--  documents.body          the full text as ingested. NULL for documents ingested before 2.5: reindexing reports them
--                          as "needs to be ingested again" instead of rebuilding them from overlapping passages.
--  documents.effective_at  optional date from which the content applies (stated by the ingester, never guessed).
--  chunks.section / page   location of the passage (nearest heading; 1-based page when the text marks pages).
--  chunks.heading          document title and section, searched by keyword together with the passage.
-- Existing rows keep their content; their new columns stay NULL until the document is ingested or reindexed again.
ALTER TABLE documents
  ADD COLUMN body text,
  ADD COLUMN effective_at date;

ALTER TABLE chunks
  ADD COLUMN section text,
  ADD COLUMN page integer CHECK (page IS NULL OR page > 0),
  ADD COLUMN heading text;

-- keyword search covers the heading as well; the generated column is rebuilt with the new expression
DROP INDEX chunks_tsv;
ALTER TABLE chunks DROP COLUMN tsv;
ALTER TABLE chunks ADD COLUMN tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(heading, '') || ' ' || content)) STORED;
CREATE INDEX chunks_tsv ON chunks USING gin (tsv);
