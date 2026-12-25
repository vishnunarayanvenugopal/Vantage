-- Generic Platform Intelligence, Quick-Log Presets, Date Watchdog, Safe Valuation Bindings & Family Care Sharing.
-- Code knows shapes; data knows subjects.

-- 1. Expand notification_preferences defaults & outbox kinds for EOD summary, Weekly digest, Date alerts & Care alerts
ALTER TABLE notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_kind_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_kind_check
  CHECK (kind IN (
    'reminder',
    'checkin',
    'notice',
    'location_ping',
    'entry_sync',
    'eod_summary',
    'weekly_digest',
    'date_alert',
    'care_alert'
  ));

-- 2. One-Tap Quick-Log Presets (single-row or multi-row generic bundles, ₹0 AI cost)
CREATE TABLE IF NOT EXISTS quick_log_presets (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  table_name text NOT NULL,
  label text NOT NULL,
  rows_payload jsonb NOT NULL DEFAULT '[]'::jsonb,
  pinned boolean NOT NULL DEFAULT true,
  use_count integer NOT NULL DEFAULT 0,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS quick_log_presets_owner_idx
  ON quick_log_presets (workspace, lower(owner), pinned DESC, use_count DESC);

ALTER TABLE quick_log_presets ENABLE ROW LEVEL SECURITY;
ALTER TABLE quick_log_presets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_quick_log_presets ON quick_log_presets;
CREATE POLICY personal_quick_log_presets ON quick_log_presets
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

-- 3. Generic Date-Column Watchdog & Digest Deduplication Ledger
CREATE TABLE IF NOT EXISTS scheduled_digest_ledger (
  workspace text NOT NULL,
  owner text NOT NULL,
  dedup_key text NOT NULL,
  kind text NOT NULL,
  dispatched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, owner, dedup_key)
);

CREATE INDEX IF NOT EXISTS scheduled_digest_ledger_time_idx
  ON scheduled_digest_ledger (dispatched_at DESC);

ALTER TABLE scheduled_digest_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_digest_ledger FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_scheduled_digest_ledger ON scheduled_digest_ledger;
CREATE POLICY personal_scheduled_digest_ledger ON scheduled_digest_ledger
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

-- 4. Consent-Based Family Care & Threshold Sharing (owner-only grant/revoke, read-only summary snapshot)
CREATE TABLE IF NOT EXISTS family_care_shares (
  id uuid PRIMARY KEY,
  owner_workspace text NOT NULL,
  owner_username text NOT NULL,
  owner_display_name text NOT NULL,
  viewer_workspace text NOT NULL,
  viewer_username text NOT NULL,
  relation_label text NOT NULL DEFAULT '',
  shared_tables text[] NOT NULL DEFAULT ARRAY[]::text[],
  alert_on_goal_breach boolean NOT NULL DEFAULT true,
  inactivity_hours integer,
  thresholds jsonb NOT NULL DEFAULT '[]'::jsonb,
  shared_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  snapshot_updated_at timestamptz,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_workspace, owner_username, viewer_workspace, viewer_username)
);

CREATE INDEX IF NOT EXISTS family_care_shares_viewer_idx
  ON family_care_shares (viewer_workspace, lower(viewer_username), enabled);

CREATE INDEX IF NOT EXISTS family_care_shares_owner_idx
  ON family_care_shares (owner_workspace, lower(owner_username));

ALTER TABLE family_care_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE family_care_shares FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_family_care_shares ON family_care_shares;
CREATE POLICY personal_family_care_shares ON family_care_shares
  USING (
    owner_workspace = current_personal_workspace()
    OR (viewer_workspace = current_personal_workspace() AND enabled = true)
  )
  WITH CHECK (owner_workspace = current_personal_workspace());

-- 5. Safe Read-Only Asset & Accrual Valuation Bindings (zero credentials, public quotes / deterministic math)
CREATE TABLE IF NOT EXISTS valuation_bindings (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  table_name text NOT NULL,
  label text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('amfi_nav', 'public_ticker', 'metal_gram_inr', 'compound_accrual')),
  instrument_code text NOT NULL DEFAULT '',
  quantity numeric NOT NULL DEFAULT 1,
  principal numeric,
  annual_rate_pct numeric,
  compounding_per_year integer NOT NULL DEFAULT 4,
  start_date text,
  target_value_field text NOT NULL DEFAULT 'current_value',
  target_unit_price_field text,
  key_match_value text,
  last_unit_price numeric,
  last_total_value numeric,
  last_valued_date text,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS valuation_bindings_owner_idx
  ON valuation_bindings (workspace, lower(owner), enabled);

ALTER TABLE valuation_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE valuation_bindings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_valuation_bindings ON valuation_bindings;
CREATE POLICY personal_valuation_bindings ON valuation_bindings
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON quick_log_presets TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON scheduled_digest_ledger TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON family_care_shares TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON valuation_bindings TO health_personal_runtime';
  END IF;
END $$;
