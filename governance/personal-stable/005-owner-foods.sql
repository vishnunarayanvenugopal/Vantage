-- One nutrient row per food, unit, and preparation. Later portions scale from this row.
CREATE TABLE IF NOT EXISTS owner_foods (
  id text PRIMARY KEY,
  workspace text NOT NULL,
  name text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('g', 'ml', 'count')),
  preparation text NOT NULL CHECK (preparation IN ('raw', 'cooked', 'not-applicable')),
  basis_amount numeric NOT NULL CHECK (basis_amount > 0),
  energy_kcal numeric NOT NULL CHECK (energy_kcal >= 0 AND energy_kcal <= 10000),
  protein_g numeric NOT NULL CHECK (protein_g >= 0 AND protein_g <= 1000),
  fat_g numeric NOT NULL CHECK (fat_g >= 0 AND fat_g <= 1000),
  carbs_g numeric NOT NULL CHECK (carbs_g >= 0 AND carbs_g <= 1000),
  source text NOT NULL CHECK (source IN ('catalogue', 'model-estimate', 'owner')),
  UNIQUE (workspace, name, unit, preparation)
);
ALTER TABLE owner_foods ENABLE ROW LEVEL SECURITY;
ALTER TABLE owner_foods FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_owner_foods ON owner_foods;
CREATE POLICY personal_owner_foods ON owner_foods
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT ON owner_foods TO health_personal_runtime';
  END IF;
END $$;
