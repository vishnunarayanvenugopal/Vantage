-- Smart-skip reminders: a reminder may name a table and a field value. If a row with that value is already
-- logged today, the reminder is skipped. The rule is stored data (one yes in chat); no table or field is named in code.
ALTER TABLE reminder_schedules
  ADD COLUMN IF NOT EXISTS skip_if_logged jsonb;
