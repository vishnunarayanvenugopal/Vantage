-- One row per message and the reply that followed it, plus what the person did next.
CREATE TABLE IF NOT EXISTS conversation_exchanges (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  local_date date NOT NULL,
  time_zone text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('typed', 'voice')),
  interrupted boolean NOT NULL DEFAULT false,
  question text NOT NULL,
  reply text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('answered', 'asked-back', 'proposed-change', 'fallback', 'error', 'stopped')),
  model text,
  elapsed_ms integer,
  model_calls integer,
  tools jsonb NOT NULL DEFAULT '[]',
  legos text[] NOT NULL DEFAULT '{}',
  sources text[] NOT NULL DEFAULT '{}',
  error text
);
CREATE INDEX IF NOT EXISTS conversation_exchanges_recent ON conversation_exchanges (workspace, owner, started_at DESC);
ALTER TABLE conversation_exchanges ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_exchanges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_conversation_exchanges ON conversation_exchanges;
CREATE POLICY personal_conversation_exchanges ON conversation_exchanges
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS conversation_signals (
  id bigserial PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  exchange_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('thumb-up', 'thumb-down', 'retry', 'copy', 'saved', 'cancelled', 'chart-opened', 'stopped')),
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_signals_exchange ON conversation_signals (workspace, owner, exchange_id);
ALTER TABLE conversation_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_signals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_conversation_signals ON conversation_signals;
CREATE POLICY personal_conversation_signals ON conversation_signals
  USING (workspace = current_personal_workspace())
  WITH CHECK (workspace = current_personal_workspace());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT ON conversation_exchanges TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT ON conversation_signals TO health_personal_runtime';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE conversation_signals_id_seq TO health_personal_runtime';
  END IF;
END $$;
