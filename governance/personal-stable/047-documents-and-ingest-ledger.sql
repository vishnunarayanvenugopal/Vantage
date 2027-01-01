-- Document knowledge: one row per file a person has stored or received, with a summary and key facts,
-- and an exact ledger of what the mail sync has already handled.
-- Shape only: titles, dates, hints and facts are stored text that a person's own documents produced.
-- No subject word lives here. Existing archive records (personal_profile JSON) stay readable through the
-- archive fallback in document-knowledge.ts; nothing is backfilled by this migration.

CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace text NOT NULL,
  owner text NOT NULL,
  title text NOT NULL DEFAULT '',
  file_name text NOT NULL DEFAULT '',
  mime_type text NOT NULL DEFAULT '',
  document_date date,
  due_date date,
  expiry_date date,
  drive_file_id text NOT NULL DEFAULT '',
  web_view_link text NOT NULL DEFAULT '',
  archive_id text NOT NULL DEFAULT '',
  sha256 text NOT NULL DEFAULT '' CHECK (sha256 = '' OR sha256 ~ '^[a-f0-9]{64}$'),
  summary text NOT NULL DEFAULT '',
  hints text[] NOT NULL DEFAULT '{}',
  key_facts jsonb NOT NULL DEFAULT '{}'::jsonb,
  body_excerpt text NOT NULL DEFAULT '' CHECK (octet_length(body_excerpt) <= 4096),
  source_kind text NOT NULL CHECK (source_kind IN ('mail', 'drive', 'upload')),
  source_ref text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Same file content is stored once per person. Rows without a hash are not constrained.
CREATE UNIQUE INDEX IF NOT EXISTS documents_owner_sha256_idx
  ON documents (workspace, owner, sha256) WHERE sha256 <> '';

CREATE INDEX IF NOT EXISTS documents_owner_created_idx
  ON documents (workspace, owner, created_at DESC);

-- The search text is built by one immutable function so the GIN index and the query use the same expression.
CREATE OR REPLACE FUNCTION document_search_text(title text, file_name text, summary text, hints text[])
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT coalesce(title, '') || ' ' || coalesce(file_name, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(array_to_string(hints, ' '), '')
$$;

CREATE INDEX IF NOT EXISTS documents_fts_idx
  ON documents USING GIN (to_tsvector('simple', document_search_text(title, file_name, summary, hints)));

-- Exact dedup ledger for the mail sync. One row per message attachment ('' = the message itself).
-- 'indexed' and 'skipped' are final. 'locked' waits for a key. 'failed' and 'queued' are retried up to a cap.
CREATE TABLE IF NOT EXISTS ingest_items (
  workspace text NOT NULL,
  owner text NOT NULL,
  message_id text NOT NULL,
  attachment_id text NOT NULL DEFAULT '',
  sha256 text NOT NULL DEFAULT '',
  document_id uuid REFERENCES documents(id) ON DELETE SET NULL,
  status text NOT NULL CHECK (status IN ('queued', 'indexed', 'locked', 'failed', 'skipped')),
  error_text text NOT NULL DEFAULT '' CHECK (char_length(error_text) <= 300),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, owner, message_id, attachment_id)
);

ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_documents ON documents;
CREATE POLICY personal_documents ON documents
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE ingest_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingest_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_ingest_items ON ingest_items;
CREATE POLICY personal_ingest_items ON ingest_items
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON documents TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ingest_items TO health_personal_runtime';
  END IF;
END $$;
