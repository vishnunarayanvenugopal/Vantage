CREATE TABLE IF NOT EXISTS conversation_threads (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_threads_recent ON conversation_threads (workspace, owner, updated_at DESC);
ALTER TABLE conversation_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_threads FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_conversation_threads ON conversation_threads;
CREATE POLICY personal_conversation_threads ON conversation_threads
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE conversation_turns ADD COLUMN IF NOT EXISTS thread_id uuid;
CREATE INDEX IF NOT EXISTS conversation_turns_thread ON conversation_turns (workspace, owner, thread_id, id DESC);
ALTER TABLE conversation_pending ADD COLUMN IF NOT EXISTS thread_id uuid;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON conversation_threads TO health_personal_runtime';
    EXECUTE 'GRANT UPDATE ON conversation_turns TO health_personal_runtime';
  END IF;
END $$;
