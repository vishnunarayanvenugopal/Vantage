-- Numbers that belong to an item, per basis amount. Calories and protein are rows here, not fixed columns.
CREATE TABLE IF NOT EXISTS item_values (
  id text PRIMARY KEY,
  workspace text NOT NULL,
  item text NOT NULL,
  field text NOT NULL,
  per_amount numeric NOT NULL CHECK (per_amount >= 0),
  basis_amount numeric NOT NULL CHECK (basis_amount > 0),
  basis_unit text NOT NULL,
  UNIQUE (workspace, item, field)
);
ALTER TABLE item_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE item_values FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_item_values ON item_values;
CREATE POLICY personal_item_values ON item_values
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON item_values TO health_personal_runtime';
  END IF;
END $$;
