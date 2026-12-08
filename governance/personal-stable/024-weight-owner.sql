-- Weight charts filter on owner. Databases built before that column have
-- workspace, retry_key, fingerprint, and entry only.
ALTER TABLE weight_measurements ADD COLUMN IF NOT EXISTS owner text;
CREATE INDEX IF NOT EXISTS weight_measurements_owner
  ON weight_measurements (workspace, owner, retry_key);

-- A tracker entry can be removed. The tracker migration granted update, not delete.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT DELETE ON tracker_entries TO health_personal_runtime';
  END IF;
END $$;
