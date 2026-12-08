-- One undo snapshot per applied row change, newest first per tracker.
CREATE TABLE IF NOT EXISTS table_undo (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  tracker_id uuid NOT NULL,
  kind text NOT NULL,
  before jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS table_undo_recent ON table_undo (workspace, owner, tracker_id, created_at DESC);
ALTER TABLE table_undo ENABLE ROW LEVEL SECURITY;
ALTER TABLE table_undo FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_table_undo ON table_undo;
CREATE POLICY personal_table_undo ON table_undo
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON table_undo TO health_personal_runtime';
  END IF;
END $$;
