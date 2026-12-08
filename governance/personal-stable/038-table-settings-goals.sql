-- The goals of a table as they were before the last approved change to it, next to `previous`.
-- With both, one yes can put back the dashboard, the calculations and the goals together.
-- Adds one column. Safe to run again.
ALTER TABLE table_settings ADD COLUMN IF NOT EXISTS previous_goals jsonb;
