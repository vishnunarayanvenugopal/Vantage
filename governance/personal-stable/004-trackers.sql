-- Owner-scoped custom trackers. Rows are the durable data. Storage layout
-- (shared table today) can be remapped later without changing the contract.
CREATE TABLE IF NOT EXISTS tracker_contracts (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  name text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  time_field text NOT NULL,
  fields jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace, owner, name, version)
);
CREATE INDEX IF NOT EXISTS tracker_contracts_owner ON tracker_contracts (workspace, owner, name);

CREATE TABLE IF NOT EXISTS tracker_entries (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  writer text NOT NULL,
  tracker_id uuid NOT NULL REFERENCES tracker_contracts(id),
  contract_version integer NOT NULL,
  occurred_at timestamptz NOT NULL,
  time_zone text NOT NULL,
  values jsonb NOT NULL,
  retry_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace, owner, retry_key)
);
CREATE INDEX IF NOT EXISTS tracker_entries_lookup ON tracker_entries (workspace, owner, tracker_id, occurred_at);

ALTER TABLE tracker_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracker_contracts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_tracker_contracts ON tracker_contracts;
CREATE POLICY personal_tracker_contracts ON tracker_contracts
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE tracker_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracker_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_tracker_entries ON tracker_entries;
CREATE POLICY personal_tracker_entries ON tracker_entries
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON tracker_contracts, tracker_entries TO health_personal_runtime';
  END IF;
END $$;
