CREATE TABLE IF NOT EXISTS food_entries (
  workspace text NOT NULL,
  retry_key text NOT NULL,
  fingerprint text NOT NULL,
  entry jsonb NOT NULL,
  PRIMARY KEY (workspace, retry_key)
);
CREATE TABLE IF NOT EXISTS weight_measurements (
  workspace text NOT NULL,
  retry_key text NOT NULL,
  fingerprint text NOT NULL,
  entry jsonb NOT NULL,
  PRIMARY KEY (workspace, retry_key)
);

-- Owner-bound raw-weight storage. Synthetic demo accounts can share a
-- workspace, so workspace alone cannot prove account isolation. New demo
-- writes carry the server-derived owner; legacy workspace-only rows keep
-- owner = NULL and are never treated as belonging to a demo account.
ALTER TABLE weight_measurements ADD COLUMN IF NOT EXISTS owner text;
CREATE INDEX IF NOT EXISTS weight_measurements_owner
  ON weight_measurements (workspace, owner, retry_key);

CREATE TABLE IF NOT EXISTS health_views (
  revision bigserial PRIMARY KEY,
  workspace text NOT NULL,
  username text NOT NULL,
  description jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE health_views ADD COLUMN IF NOT EXISTS layout_name text NOT NULL DEFAULT 'Primary';
ALTER TABLE health_views ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS health_feature_choices (
  revision bigserial PRIMARY KEY,
  workspace text NOT NULL,
  username text NOT NULL,
  feature_id text NOT NULL,
  enabled boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS health_feature_choices_owner
  ON health_feature_choices (workspace, username, feature_id, revision DESC);

CREATE TABLE IF NOT EXISTS food_revisions (
 workspace text NOT NULL, entry_id text NOT NULL, revision integer NOT NULL, entry jsonb NOT NULL,
 PRIMARY KEY(workspace,entry_id,revision)
);
CREATE TABLE IF NOT EXISTS food_receipts (
 workspace text NOT NULL, kind text NOT NULL, retry_key text NOT NULL, fingerprint text NOT NULL, result jsonb NOT NULL,
 PRIMARY KEY(workspace,kind,retry_key)
);
CREATE TABLE IF NOT EXISTS food_templates (
 workspace text NOT NULL, username text NOT NULL, name text NOT NULL, version integer NOT NULL, template jsonb NOT NULL,
 PRIMARY KEY(workspace,username,name,version)
);
CREATE TABLE IF NOT EXISTS daily_context (
 revision bigserial PRIMARY KEY, workspace text NOT NULL, local_date text NOT NULL, value jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS health_goals (
 revision bigserial PRIMARY KEY, workspace text NOT NULL, value jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS evolution_requests (
 id uuid PRIMARY KEY, workspace text NOT NULL, username text NOT NULL,
 retry_key uuid NOT NULL, request text NOT NULL, kind text NOT NULL,
 initial_status text NOT NULL, initial_message text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(workspace,username,retry_key)
);
CREATE TABLE IF NOT EXISTS evolution_events (
 revision bigserial PRIMARY KEY, request_id uuid NOT NULL REFERENCES evolution_requests(id),
 status text NOT NULL, message text NOT NULL, result jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS evolution_events_request ON evolution_events(request_id,revision DESC);
CREATE TABLE IF NOT EXISTS evolution_acks (
 request_id uuid NOT NULL REFERENCES evolution_requests(id), workspace text NOT NULL, username text NOT NULL,
 PRIMARY KEY(request_id,workspace,username)
);

CREATE TABLE IF NOT EXISTS appearance_preferences (
 revision bigserial PRIMARY KEY,
 workspace text NOT NULL,
 username text NOT NULL,
 mode text NOT NULL CHECK (mode IN ('light','dark','system')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS appearance_preferences_owner ON appearance_preferences(workspace,username,revision DESC);

CREATE TABLE IF NOT EXISTS adaptive_pages (
  revision bigserial PRIMARY KEY,
  workspace text NOT NULL,
  username text NOT NULL,
  page_name text NOT NULL,
  page_spec jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS adaptive_pages_owner ON adaptive_pages(workspace,username,page_name,revision DESC);
