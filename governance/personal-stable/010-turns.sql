ALTER TABLE conversation_pending DROP CONSTRAINT IF EXISTS conversation_pending_kind_check;
ALTER TABLE conversation_pending ADD CONSTRAINT conversation_pending_kind_check
  CHECK (kind IN ('food-commit', 'food-draft', 'weight-commit', 'tracker-commit', 'tracker-batch', 'tracker-create', 'tracker-correct', 'tracker-revise', 'entry-remove', 'block-save', 'record-add', 'measure-link', 'block-promote', 'table-change', 'table-field-change', 'table-setup', 'profile-value'));

CREATE TABLE IF NOT EXISTS conversation_turns (
  id bigserial PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_turns_recent ON conversation_turns (workspace, owner, id DESC);
ALTER TABLE conversation_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_turns FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_conversation_turns ON conversation_turns;
CREATE POLICY personal_conversation_turns ON conversation_turns
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT ON conversation_turns TO health_personal_runtime';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE conversation_turns_id_seq TO health_personal_runtime';
  END IF;
END $$;
