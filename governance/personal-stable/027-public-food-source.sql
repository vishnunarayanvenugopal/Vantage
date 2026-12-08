ALTER TABLE owner_foods DROP CONSTRAINT IF EXISTS owner_foods_source_check;
ALTER TABLE owner_foods ADD CONSTRAINT owner_foods_source_check CHECK (source IN ('catalogue', 'model-estimate', 'owner', 'public'));
