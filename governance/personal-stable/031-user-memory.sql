-- Lasting things about the person. conversation_notes stays for older free-text notes.
CREATE TABLE IF NOT EXISTS user_memory (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('preference', 'intent', 'routine', 'limit', 'fact', 'style')),
  body text NOT NULL,
  why text NOT NULL DEFAULT '',
  strength int NOT NULL DEFAULT 2 CHECK (strength BETWEEN 1 AND 5),
  source_thread uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NULL,
  archived_at timestamptz NULL
);
CREATE INDEX IF NOT EXISTS user_memory_owner_seen ON user_memory (workspace, owner, archived_at, last_seen_at DESC);
ALTER TABLE user_memory ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_memory FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_user_memory ON user_memory;
CREATE POLICY personal_user_memory ON user_memory
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS user_memory_settings (
  workspace text NOT NULL,
  owner text NOT NULL,
  learn boolean NOT NULL DEFAULT true,
  PRIMARY KEY (workspace, owner)
);
ALTER TABLE user_memory_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_memory_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_user_memory_settings ON user_memory_settings;
CREATE POLICY personal_user_memory_settings ON user_memory_settings
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON user_memory TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON user_memory_settings TO health_personal_runtime';
  END IF;
END $$;
