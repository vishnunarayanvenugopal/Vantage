-- Generic multi-channel notification preferences, scheduled reminders, and delivery outbox.
-- Code knows shapes; data knows subjects. No channel brand or subject word lives here.

CREATE TABLE IF NOT EXISTS notification_preferences (
  workspace text NOT NULL,
  owner text NOT NULL,
  preferred_channels text[] NOT NULL DEFAULT ARRAY['messaging']::text[],
  checkin_enabled boolean NOT NULL DEFAULT false,
  morning_time text NOT NULL DEFAULT '08:30',
  evening_time text NOT NULL DEFAULT '21:00',
  time_zone text NOT NULL DEFAULT 'Asia/Kolkata',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, owner)
);

ALTER TABLE notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_preferences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_notification_preferences ON notification_preferences;
CREATE POLICY personal_notification_preferences ON notification_preferences
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS reminder_schedules (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  title text NOT NULL,
  time_of_day text NOT NULL,
  days_of_week smallint[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,5,6]::smallint[],
  once_date text,
  time_zone text NOT NULL DEFAULT 'Asia/Kolkata',
  channels text[],
  log_prompt text,
  enabled boolean NOT NULL DEFAULT true,
  snoozed_until timestamptz,
  last_fired_date text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS reminder_schedules_lookup_idx
  ON reminder_schedules (workspace, owner, enabled);

ALTER TABLE reminder_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE reminder_schedules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_reminder_schedules ON reminder_schedules;
CREATE POLICY personal_reminder_schedules ON reminder_schedules
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS notification_outbox (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('messaging', 'voice', 'web')),
  kind text NOT NULL CHECK (kind IN ('reminder', 'checkin', 'notice')),
  reminder_id uuid REFERENCES reminder_schedules(id) ON DELETE SET NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  scheduled_for text NOT NULL DEFAULT '',
  log_prompt text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'acted', 'dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  acted_at timestamptz
);

CREATE INDEX IF NOT EXISTS notification_outbox_pending_idx
  ON notification_outbox (workspace, owner, channel, status, created_at ASC);

ALTER TABLE notification_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_notification_outbox ON notification_outbox;
CREATE POLICY personal_notification_outbox ON notification_outbox
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON notification_preferences TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON reminder_schedules TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON notification_outbox TO health_personal_runtime';
  END IF;
END $$;
