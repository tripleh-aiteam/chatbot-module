-- 008 (2.6): how each attachment was read (status, reason, pages, truncation). NULL for files uploaded before 2.6.
ALTER TABLE attachments ADD COLUMN reading jsonb;
