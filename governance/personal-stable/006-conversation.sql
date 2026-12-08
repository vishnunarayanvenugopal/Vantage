-- Chat state lives in the database so a restart keeps a pending meal.
CREATE TABLE IF NOT EXISTS conversation_pending (
  workspace text PRIMARY KEY,
  owner text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('food-commit', 'food-draft')),
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE conversation_pending ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_pending FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_conversation_pending ON conversation_pending;
CREATE POLICY personal_conversation_pending ON conversation_pending
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON conversation_pending TO health_personal_runtime';
  END IF;
END $$;
