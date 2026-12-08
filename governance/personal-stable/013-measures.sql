-- Spoken measures for any logged item. The factor is data: 1 teaspoon of flax is not 1 teaspoon of chia.
CREATE TABLE IF NOT EXISTS item_measures (
  id text PRIMARY KEY,
  workspace text NOT NULL,
  item text NOT NULL,
  measure text NOT NULL,
  to_amount numeric NOT NULL CHECK (to_amount > 0),
  to_measure text NOT NULL,
  UNIQUE (workspace, item, measure)
);
ALTER TABLE item_measures ENABLE ROW LEVEL SECURITY;
ALTER TABLE item_measures FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_item_measures ON item_measures;
CREATE POLICY personal_item_measures ON item_measures
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON item_measures TO health_personal_runtime';
  END IF;
END $$;
