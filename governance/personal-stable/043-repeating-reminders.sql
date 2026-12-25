-- Generic Repeating Reminders & Full Recurrence Engine.
-- Supports intra-day intervals (every N min/hours), multiple times per day,
-- every N days/weeks/months/years, monthly day-of-month (with short-month clamping & last-day -1),
-- yearly annual dates (MM-DD with leap-day clamping), advance lead-day heads-ups,
-- bounded schedules (until_date / max_occurrences), and persistent repeat-until-done follow-up nudges.
-- Code knows shapes; data knows subjects.

ALTER TABLE reminder_schedules
  ADD COLUMN IF NOT EXISTS recurrence_kind text NOT NULL DEFAULT 'weekly',
  ADD COLUMN IF NOT EXISTS interval_count integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS anchor_date text,
  ADD COLUMN IF NOT EXISTS month_days smallint[],
  ADD COLUMN IF NOT EXISTS yearly_month_day text,
  ADD COLUMN IF NOT EXISTS times_of_day text[],
  ADD COLUMN IF NOT EXISTS repeat_every_minutes integer,
  ADD COLUMN IF NOT EXISTS window_end_time text,
  ADD COLUMN IF NOT EXISTS lead_days smallint[],
  ADD COLUMN IF NOT EXISTS nag_every_minutes integer,
  ADD COLUMN IF NOT EXISTS nag_max_retries integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS until_date text,
  ADD COLUMN IF NOT EXISTS max_occurrences integer,
  ADD COLUMN IF NOT EXISTS occurrence_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fired_slots jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE reminder_schedules DROP CONSTRAINT IF EXISTS reminder_schedules_recurrence_kind_check;
ALTER TABLE reminder_schedules ADD CONSTRAINT reminder_schedules_recurrence_kind_check
  CHECK (recurrence_kind IN ('once', 'daily', 'weekly', 'monthly', 'yearly'));

-- Backfill any existing one-shot reminders cleanly
UPDATE reminder_schedules
   SET recurrence_kind = 'once'
 WHERE once_date IS NOT NULL
   AND recurrence_kind = 'weekly';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON reminder_schedules TO health_personal_runtime;
  END IF;
END
$$;
