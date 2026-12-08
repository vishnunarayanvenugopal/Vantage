-- Phase 2 correction schema.
--
-- AR1A's agent_jobs / agent_events / agent_steps / agent_artifacts /
-- agent_runtime_slot tables remain the single durable authority for job
-- identity, state, events, lease, heartbeat, fencing and cancellation. This
-- table only stores the Phase 2 task envelope and candidate so the dedicated
-- finalizer can bind the signed evidence to the task that produced it.
--
-- No kernel, registry, policy or release-controller contract changes here. The
-- table is application-internal and only reachable through the AR1A roles.

CREATE TABLE IF NOT EXISTS phase2_tasks (
  job_id uuid PRIMARY KEY REFERENCES agent_jobs(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('BUILD_UI_LEGO_V1', 'BUILD_BACKEND_LEGO_V1', 'BUILD_COMPOSITE_V1')),
  envelope jsonb NOT NULL,
  candidate jsonb NOT NULL,
  descriptor jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS phase2_tasks_kind ON phase2_tasks(kind);
