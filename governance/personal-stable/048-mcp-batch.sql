-- Rows written through a Vantage MCP token carry a batch id, so one undo takes back exactly one write.
-- The writer column already holds the source tag (mcp:<device id>:<label>) for these rows.
-- Nullable: every row saved before this migration, and every ordinary save, keeps NULL. No subject word lives here.

ALTER TABLE tracker_entries ADD COLUMN IF NOT EXISTS batch_id uuid;

CREATE INDEX IF NOT EXISTS tracker_entries_batch
  ON tracker_entries (workspace, owner, writer, batch_id)
  WHERE batch_id IS NOT NULL;
