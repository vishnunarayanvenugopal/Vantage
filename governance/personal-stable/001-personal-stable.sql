-- SR1 personal stable runtime schema additions.
--
-- Apply AFTER governance/phase-1/001-health.sql. The base tables stay shared
-- with the demo schema; this migration adds the personal release pin, the
-- draft/preview/active layout lifecycle, the backup ledger, and database-
-- enforced single-workspace isolation.
--
-- The web request path uses health_personal_runtime. The owner/setup/backup
-- path uses the Postgres superuser. The runtime role never receives the owner
-- password. RLS is forced on every record table and keyed by the trusted
-- session_user through a SECURITY DEFINER function. The runtime role cannot
-- read or write a foreign workspace, even if an API or SQL caller forges the
-- workspace text.

CREATE TABLE IF NOT EXISTS runtime_identity (
  role_name text PRIMARY KEY,
  workspace text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION current_personal_workspace() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT workspace FROM runtime_identity WHERE role_name = session_user
$$;
REVOKE ALL ON FUNCTION current_personal_workspace() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION current_personal_workspace() TO health_personal_runtime;

CREATE TABLE IF NOT EXISTS personal_release (
  id text PRIMARY KEY,
  workspace text NOT NULL,
  build_version text NOT NULL,
  bundle_digest text NOT NULL,
  default_layout_revision bigint NOT NULL,
  appearance_revision bigint NOT NULL DEFAULT 0,
  schema_version integer NOT NULL,
  previous_release_id text,
  status text NOT NULL CHECK (status IN ('active', 'superseded', 'rolled_back')),
  approved_by text NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS personal_release_one_active
  ON personal_release (workspace) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS personal_layouts (
  revision bigserial PRIMARY KEY,
  workspace text NOT NULL,
  username text NOT NULL,
  layout_name text NOT NULL,
  description jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'preview', 'active', 'superseded')),
  release_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  promoted_at timestamptz
);
CREATE INDEX IF NOT EXISTS personal_layouts_workspace
  ON personal_layouts (workspace, revision DESC);

CREATE TABLE IF NOT EXISTS personal_backup_ledger (
  id text PRIMARY KEY,
  workspace text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  encrypted boolean NOT NULL,
  digest text NOT NULL,
  record_counts jsonb NOT NULL,
  note text
);

CREATE TABLE IF NOT EXISTS personal_profile (
  workspace text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Row-level security: every record table is forced to the single workspace
-- bound to the runtime role. The owner bypasses RLS for setup/backup only.
ALTER TABLE food_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE food_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_food_entries ON food_entries;
CREATE POLICY personal_food_entries ON food_entries
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE weight_measurements ENABLE ROW LEVEL SECURITY;
ALTER TABLE weight_measurements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_weight_measurements ON weight_measurements;
CREATE POLICY personal_weight_measurements ON weight_measurements
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE health_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE health_views FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_health_views ON health_views;
CREATE POLICY personal_health_views ON health_views
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE health_feature_choices ENABLE ROW LEVEL SECURITY;
ALTER TABLE health_feature_choices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_health_feature_choices ON health_feature_choices;
CREATE POLICY personal_health_feature_choices ON health_feature_choices
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE food_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE food_revisions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_food_revisions ON food_revisions;
CREATE POLICY personal_food_revisions ON food_revisions
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE food_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE food_receipts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_food_receipts ON food_receipts;
CREATE POLICY personal_food_receipts ON food_receipts
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE food_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE food_templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_food_templates ON food_templates;
CREATE POLICY personal_food_templates ON food_templates
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE daily_context ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_context FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_daily_context ON daily_context;
CREATE POLICY personal_daily_context ON daily_context
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE health_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE health_goals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_health_goals ON health_goals;
CREATE POLICY personal_health_goals ON health_goals
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE appearance_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE appearance_preferences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_appearance_preferences ON appearance_preferences;
CREATE POLICY personal_appearance_preferences ON appearance_preferences
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE evolution_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE evolution_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_evolution_requests ON evolution_requests;
CREATE POLICY personal_evolution_requests ON evolution_requests
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE evolution_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE evolution_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_evolution_events ON evolution_events;
CREATE POLICY personal_evolution_events ON evolution_events
  USING (EXISTS (
    SELECT 1 FROM evolution_requests r
    WHERE r.id = evolution_events.request_id
      AND r.workspace = current_personal_workspace()
  ));

ALTER TABLE evolution_acks ENABLE ROW LEVEL SECURITY;
ALTER TABLE evolution_acks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_evolution_acks ON evolution_acks;
CREATE POLICY personal_evolution_acks ON evolution_acks
  USING (EXISTS (
    SELECT 1 FROM evolution_requests r
    WHERE r.id = evolution_acks.request_id
      AND r.workspace = current_personal_workspace()
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM evolution_requests r
    WHERE r.id = evolution_acks.request_id
      AND r.workspace = current_personal_workspace()
  ));

ALTER TABLE personal_release ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_release FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_release_policy ON personal_release;
CREATE POLICY personal_release_policy ON personal_release
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE personal_layouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_layouts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_layouts_policy ON personal_layouts;
CREATE POLICY personal_layouts_policy ON personal_layouts
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE personal_backup_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_backup_ledger FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_backup_ledger_policy ON personal_backup_ledger;
CREATE POLICY personal_backup_ledger_policy ON personal_backup_ledger
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE personal_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_profile FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_profile_policy ON personal_profile;
CREATE POLICY personal_profile_policy ON personal_profile
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS personal_journals (
  workspace text NOT NULL,
  domain text NOT NULL CHECK (domain IN ('finance', 'career')),
  revision integer NOT NULL CHECK (revision > 0),
  value jsonb NOT NULL,
  PRIMARY KEY (workspace, domain)
);
ALTER TABLE personal_journals ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_journals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_journals_owner ON personal_journals;
CREATE POLICY personal_journals_owner ON personal_journals
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());
GRANT SELECT, INSERT, UPDATE ON personal_journals TO health_personal_runtime;

-- Runtime grants. The web role gets row access only through RLS; the owner
-- role is never used by the HTTP request path.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  food_entries, weight_measurements, health_views, health_feature_choices,
  food_revisions, food_receipts, food_templates, daily_context, health_goals,
  appearance_preferences, evolution_requests, evolution_events, evolution_acks,
  personal_release, personal_layouts, personal_backup_ledger, personal_profile
  TO health_personal_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO health_personal_runtime;
GRANT EXECUTE ON FUNCTION current_personal_workspace() TO health_personal_runtime;
