ALTER TABLE conversation_pending ADD COLUMN IF NOT EXISTS table_key text DEFAULT 'workspace';
UPDATE conversation_pending SET table_key = kind WHERE table_key IS NULL;
ALTER TABLE conversation_pending ALTER COLUMN table_key SET NOT NULL;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'conversation_pending'::regclass
      AND contype = 'p'
      AND pg_get_constraintdef(oid) NOT LIKE '%table_key%'
  ) THEN
    ALTER TABLE conversation_pending DROP CONSTRAINT conversation_pending_pkey;
    ALTER TABLE conversation_pending ADD PRIMARY KEY (workspace, table_key);
  END IF;
END $$;
