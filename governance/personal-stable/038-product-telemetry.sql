-- Append-only product telemetry table for onboarding & interaction insights.
CREATE TABLE IF NOT EXISTS product_telemetry_events (
  id bigserial PRIMARY KEY,
  workspace text NOT NULL,
  username text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS product_telemetry_events_created_idx
  ON product_telemetry_events (created_at DESC);

CREATE INDEX IF NOT EXISTS product_telemetry_events_workspace_idx
  ON product_telemetry_events (workspace, created_at DESC);
