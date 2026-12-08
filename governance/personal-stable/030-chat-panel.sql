-- Chat list: a short summary, pin, archive, who chose the title, and which thread an exchange belongs to.
ALTER TABLE conversation_threads ADD COLUMN IF NOT EXISTS summary text NOT NULL DEFAULT '';
ALTER TABLE conversation_threads ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
ALTER TABLE conversation_threads ADD COLUMN IF NOT EXISTS archived_at timestamptz NULL;
ALTER TABLE conversation_threads ADD COLUMN IF NOT EXISTS title_by text NOT NULL DEFAULT 'first-message';
ALTER TABLE conversation_threads DROP CONSTRAINT IF EXISTS conversation_threads_title_by_check;
ALTER TABLE conversation_threads ADD CONSTRAINT conversation_threads_title_by_check
  CHECK (title_by IN ('first-message', 'model', 'person'));

ALTER TABLE conversation_exchanges ADD COLUMN IF NOT EXISTS thread_id uuid NULL;
CREATE INDEX IF NOT EXISTS conversation_exchanges_thread ON conversation_exchanges (workspace, owner, thread_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT UPDATE, DELETE ON conversation_threads TO health_personal_runtime';
    EXECUTE 'GRANT DELETE ON conversation_turns TO health_personal_runtime';
    EXECUTE 'GRANT DELETE ON conversation_exchanges TO health_personal_runtime';
  END IF;
END $$;
