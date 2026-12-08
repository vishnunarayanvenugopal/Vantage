-- Each nutrient row is for one preparation and one basis unit. Raw and cooked do not share a key.
ALTER TABLE item_values ADD COLUMN IF NOT EXISTS preparation text;
UPDATE item_values SET preparation = 'not-applicable' WHERE preparation IS NULL;
ALTER TABLE item_values ALTER COLUMN preparation SET NOT NULL;
ALTER TABLE item_values ALTER COLUMN preparation DROP DEFAULT;
ALTER TABLE item_values DROP CONSTRAINT IF EXISTS item_values_preparation_check;
ALTER TABLE item_values ADD CONSTRAINT item_values_preparation_check
  CHECK (preparation IN ('raw', 'cooked', 'not-applicable'));
ALTER TABLE item_values DROP CONSTRAINT IF EXISTS item_values_workspace_item_field_key;
DO $$ DECLARE c text; BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'item_values'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) NOT LIKE '%preparation%'
  LOOP
    EXECUTE format('ALTER TABLE item_values DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'item_values'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) LIKE '%preparation%'
      AND pg_get_constraintdef(oid) LIKE '%basis_unit%'
  ) THEN
    ALTER TABLE item_values ADD CONSTRAINT item_values_field_key
      UNIQUE (workspace, item, field, preparation, basis_unit);
  END IF;
END $$;
