-- One goal on any table: a field or a formula id, a comparator, and a period.
CREATE TABLE IF NOT EXISTS table_goals (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  tracker_id uuid NOT NULL,
  field text,
  formula text,
  filter jsonb,
  group_by text,
  comparator text NOT NULL,
  value double precision NOT NULL,
  value_high double precision,
  period text NOT NULL,
  window_days integer,
  end_date date,
  measure text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (field IS NOT NULL OR formula IS NOT NULL),
  CHECK (comparator IN ('at-most', 'at-least', 'between')),
  CHECK (period IN ('day', 'week', 'month', 'rolling', 'until-date', 'entry')),
  CHECK (comparator <> 'between' OR value_high IS NOT NULL),
  CHECK (period <> 'rolling' OR (window_days IS NOT NULL AND window_days >= 1)),
  CHECK (period <> 'until-date' OR end_date IS NOT NULL),
  CHECK (measure IS NULL OR measure IN ('sum', 'average', 'latest'))
);
CREATE INDEX IF NOT EXISTS table_goals_owner ON table_goals (workspace, owner, tracker_id, created_at DESC);
ALTER TABLE table_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE table_goals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_table_goals ON table_goals;
CREATE POLICY personal_table_goals ON table_goals
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON table_goals TO health_personal_runtime';
  END IF;
END $$;
