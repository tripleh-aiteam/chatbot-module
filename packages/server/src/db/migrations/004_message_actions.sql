-- 004: keep an answer's actions with the answer (2.2).
--
-- With the server-side queue, a tab can miss the live run.action events (it reloaded, it was a second tab, or it
-- connected after a fast answer). The sanitized actions are therefore stored with the answer message, so every view
-- of the conversation shows the same buttons. Only actions that passed sanitizeAction are stored; they are checked
-- again when read.
ALTER TABLE messages ADD COLUMN actions jsonb;
