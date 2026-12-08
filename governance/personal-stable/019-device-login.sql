-- Device login stores the hash only. Chat colour is one preset per person.
CREATE TABLE IF NOT EXISTS device_logins (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  username text NOT NULL,
  workspace text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE device_logins ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_logins FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_device_logins ON device_logins;
CREATE POLICY personal_device_logins ON device_logins
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS chat_presets (
  workspace text NOT NULL,
  username text NOT NULL,
  preset text NOT NULL CHECK (preset IN ('bright', 'calm', 'dark', 'contrast')),
  PRIMARY KEY (workspace, username)
);
ALTER TABLE chat_presets ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_presets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_chat_presets ON chat_presets;
CREATE POLICY personal_chat_presets ON chat_presets
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, DELETE ON device_logins TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON chat_presets TO health_personal_runtime';
  END IF;
END $$;
