-- Drop only the owner_foods allow-list on unit. Preparation and nutrient range checks stay.
ALTER TABLE owner_foods DROP CONSTRAINT IF EXISTS owner_foods_unit_check;
DO $$ DECLARE c text; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'owner_foods'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%unit%' AND pg_get_constraintdef(oid) NOT LIKE '%preparation%' AND pg_get_constraintdef(oid) NOT LIKE '%energy_kcal%' AND pg_get_constraintdef(oid) NOT LIKE '%protein_g%' AND pg_get_constraintdef(oid) NOT LIKE '%fat_g%' AND pg_get_constraintdef(oid) NOT LIKE '%carbs_g%' AND pg_get_constraintdef(oid) NOT LIKE '%basis_amount%'
  LOOP EXECUTE format('ALTER TABLE owner_foods DROP CONSTRAINT %I', c); END LOOP;
END $$;
