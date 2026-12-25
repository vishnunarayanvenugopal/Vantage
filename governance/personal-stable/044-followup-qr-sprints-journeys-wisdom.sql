-- Generic Unresolved-Turn Follow-Up Watchdog, Micro-Sprint Runner,
-- Journey Logbook (Google Maps + Google Photos + Odometer Watchdogs), and Daily Wisdom Reflections.
-- Code knows shapes; data knows subjects.

-- 1. Expand notification_outbox_kind_check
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
    'care_alert',
    'unresolved_followup',
    'sprint_nudge',
    'odometer_alert',
    'wisdom_reflection'
  ));

-- 2. Unresolved Clarifying-Question & Pending-Confirmation Follow-Up Ledger
CREATE TABLE IF NOT EXISTS unresolved_turn_followups (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  thread_id text,
  kind text NOT NULL CHECK (kind IN ('pending_confirm', 'clarifying_question')),
  user_message text NOT NULL,
  assistant_prompt text NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_ack' CHECK (status IN ('awaiting_ack', 'followed_up', 'resolved', 'dismissed')),
  followup_sent_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS unresolved_turn_followups_open_idx
  ON unresolved_turn_followups (status, created_at ASC);

CREATE INDEX IF NOT EXISTS unresolved_turn_followups_owner_idx
  ON unresolved_turn_followups (workspace, lower(owner), status);

ALTER TABLE unresolved_turn_followups ENABLE ROW LEVEL SECURITY;
ALTER TABLE unresolved_turn_followups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_unresolved_turn_followups ON unresolved_turn_followups;
CREATE POLICY personal_unresolved_turn_followups ON unresolved_turn_followups
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

-- 3. Anti-Stall 25-Minute Micro-Sprint Sessions
CREATE TABLE IF NOT EXISTS micro_sprint_sessions (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  source_table text NOT NULL DEFAULT '',
  source_entry_id text,
  goal_title text NOT NULL DEFAULT '',
  sprint_title text NOT NULL,
  planned_minutes integer NOT NULL DEFAULT 25,
  completed_minutes integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'deferred', 'cancelled')),
  notes text NOT NULL DEFAULT '',
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS micro_sprint_sessions_owner_idx
  ON micro_sprint_sessions (workspace, lower(owner), started_at DESC);

ALTER TABLE micro_sprint_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE micro_sprint_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_micro_sprint_sessions ON micro_sprint_sessions;
CREATE POLICY personal_micro_sprint_sessions ON micro_sprint_sessions
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

-- 4. Journey + Shoot Logbook (with Google Maps Route & Google Photos Album/Media Links) + Odometer Watchdogs
CREATE TABLE IF NOT EXISTS journey_logs (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  title text NOT NULL,
  asset_name text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
  start_odometer_km numeric,
  end_odometer_km numeric,
  google_photos_album_url text,
  linked_media jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text NOT NULL DEFAULT '',
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS journey_logs_owner_idx
  ON journey_logs (workspace, lower(owner), started_at DESC);

ALTER TABLE journey_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE journey_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_journey_logs ON journey_logs;
CREATE POLICY personal_journey_logs ON journey_logs
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS journey_stops (
  id uuid PRIMARY KEY,
  journey_id uuid NOT NULL REFERENCES journey_logs(id) ON DELETE CASCADE,
  workspace text NOT NULL,
  owner text NOT NULL,
  title text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  shot_tags text[] NOT NULL DEFAULT ARRAY[]::text[],
  latitude double precision,
  longitude double precision,
  place_text text NOT NULL DEFAULT '',
  odometer_km numeric,
  expense_amount numeric,
  media_items jsonb NOT NULL DEFAULT '[]'::jsonb,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS journey_stops_journey_idx
  ON journey_stops (journey_id, recorded_at ASC);

ALTER TABLE journey_stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE journey_stops FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_journey_stops ON journey_stops;
CREATE POLICY personal_journey_stops ON journey_stops
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS odometer_watchdogs (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  asset_name text NOT NULL,
  service_label text NOT NULL,
  interval_km numeric NOT NULL,
  last_service_km numeric NOT NULL DEFAULT 0,
  current_km numeric NOT NULL DEFAULT 0,
  warn_within_km numeric NOT NULL DEFAULT 150,
  last_alerted_due_km numeric,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS odometer_watchdogs_owner_idx
  ON odometer_watchdogs (workspace, lower(owner), enabled);

ALTER TABLE odometer_watchdogs ENABLE ROW LEVEL SECURITY;
ALTER TABLE odometer_watchdogs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_odometer_watchdogs ON odometer_watchdogs;
CREATE POLICY personal_odometer_watchdogs ON odometer_watchdogs
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

-- 5. Daily Behavioural Analysis & Wisdom Mentor Ledger
CREATE TABLE IF NOT EXISTS wisdom_reflections (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  local_date text NOT NULL,
  theme text NOT NULL,
  signals jsonb NOT NULL DEFAULT '{}'::jsonb,
  observation text NOT NULL,
  wisdom_principle text NOT NULL,
  reflection_question text NOT NULL,
  micro_experiment text NOT NULL,
  feedback text,
  user_reflection text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace, owner, local_date)
);

CREATE INDEX IF NOT EXISTS wisdom_reflections_owner_idx
  ON wisdom_reflections (workspace, lower(owner), local_date DESC);

ALTER TABLE wisdom_reflections ENABLE ROW LEVEL SECURITY;
ALTER TABLE wisdom_reflections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_wisdom_reflections ON wisdom_reflections;
CREATE POLICY personal_wisdom_reflections ON wisdom_reflections
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      unresolved_turn_followups,
      micro_sprint_sessions,
      journey_logs,
      journey_stops,
      odometer_watchdogs,
      wisdom_reflections
    TO health_personal_runtime;
  END IF;
END
$$;
