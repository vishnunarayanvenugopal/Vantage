-- Granular notification event selection, per-table sync filtering, and visual card payload on outbox.
-- Code knows shapes; data knows subjects.

ALTER TABLE notification_preferences
  ADD COLUMN IF NOT EXISTS notify_events jsonb NOT NULL
    DEFAULT '{"reminders":true,"systemSync":true,"goalAlerts":true,"webEntries":false}'::jsonb;

ALTER TABLE notification_preferences
  ADD COLUMN IF NOT EXISTS sync_tables text[];

ALTER TABLE notification_outbox
  ADD COLUMN IF NOT EXISTS payload jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_kind_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_kind_check
  CHECK (kind IN ('reminder', 'checkin', 'notice', 'location_ping', 'entry_sync'));
