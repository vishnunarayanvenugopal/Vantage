-- One approved record per table: label field, dashboard blocks, calculations, fills.
-- Keyed by the table's name, so it survives a new version of the table's fields.
-- `previous` holds the record before the last save, so one save can be undone.
CREATE TABLE IF NOT EXISTS table_settings (
  workspace text NOT NULL,
  owner text NOT NULL,
  table_name text NOT NULL,
  tracker_id uuid NOT NULL,
  record jsonb NOT NULL,
  previous jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, owner, table_name)
);
ALTER TABLE table_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE table_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_table_settings ON table_settings;
CREATE POLICY personal_table_settings ON table_settings
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON table_settings TO health_personal_runtime';
  END IF;
END $$;
