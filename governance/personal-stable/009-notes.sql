-- Things the person asked the assistant to remember. Not journal entries.
CREATE TABLE IF NOT EXISTS conversation_notes (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_notes_owner ON conversation_notes (workspace, owner, created_at DESC);
ALTER TABLE conversation_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_notes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_conversation_notes ON conversation_notes;
CREATE POLICY personal_conversation_notes ON conversation_notes
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, DELETE ON conversation_notes TO health_personal_runtime';
  END IF;
END $$;
