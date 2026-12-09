-- 006: conversation branches (edit / regenerate without rewriting history) and conversation search.
-- A branch is a new conversation holding copies of the messages before the edited message. The original keeps
-- everything. The origin ids are kept as plain values (no foreign key): the original may be deleted later, and its
-- deletion must not touch the branch.
ALTER TABLE conversations
  ADD COLUMN branched_from_conversation_id uuid,
  ADD COLUMN branched_from_message_id uuid,
  ADD COLUMN branch_kind text CHECK (branch_kind IN ('edit', 'regenerate'));

ALTER TABLE conversations ADD CONSTRAINT conversations_branch_complete CHECK (
  (branched_from_conversation_id IS NULL AND branched_from_message_id IS NULL AND branch_kind IS NULL)
  OR (branched_from_conversation_id IS NOT NULL AND branched_from_message_id IS NOT NULL AND branch_kind IS NOT NULL)
);
