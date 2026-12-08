-- Blocks the person made in chat. They can only point at a picture the app already knows how to draw.
CREATE TABLE IF NOT EXISTS conversation_blocks (
  id text PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  draw text NOT NULL,
  describe text NOT NULL,
  base text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE conversation_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_blocks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_conversation_blocks ON conversation_blocks;
CREATE POLICY personal_conversation_blocks ON conversation_blocks
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, DELETE ON conversation_blocks TO health_personal_runtime';
  END IF;
END $$;
