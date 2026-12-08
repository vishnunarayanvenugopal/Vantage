-- AR1A agent runtime schema.
-- Disposable synthetic databases only. This file is never applied to a working
-- or production database. It does not change the Evolution or Health schema.
--
-- Three authorities are separated:
--   * request/web role: create jobs and cancellation intents, owner-scoped reads
--   * worker role: bounded intermediate transitions and step writes
--   * finalizer role: the dedicated VERIFYING -> REVIEW_READY transaction
--
-- The REVIEW_READY trigger rejects generic updates. The deferred event trigger
-- rejects a status change that is not accompanied by a matching event in the
-- same transaction.

CREATE TABLE IF NOT EXISTS agent_jobs (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  idempotency_key uuid NOT NULL,
  request text NOT NULL,
  request_digest text NOT NULL,
  source_digest text NOT NULL,
  envelope jsonb NOT NULL,
  kind text NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace, owner, idempotency_key)
);

CREATE INDEX IF NOT EXISTS agent_jobs_status ON agent_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS agent_events (
  revision bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES agent_jobs(id) ON DELETE CASCADE,
  status text NOT NULL,
  actor text NOT NULL,
  message text NOT NULL,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_events_job ON agent_events(job_id, revision);

CREATE TABLE IF NOT EXISTS agent_steps (
  revision bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES agent_jobs(id) ON DELETE CASCADE,
  stage text NOT NULL,
  status text NOT NULL,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_steps_job ON agent_steps(job_id, revision);

CREATE TABLE IF NOT EXISTS agent_cancellations (
  job_id uuid PRIMARY KEY REFERENCES agent_jobs(id) ON DELETE CASCADE,
  workspace text NOT NULL,
  owner text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_artifacts (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES agent_jobs(id) ON DELETE CASCADE,
  workspace text NOT NULL,
  owner text NOT NULL,
  artifact_digest text NOT NULL,
  manifest jsonb NOT NULL,
  manifest_digest text NOT NULL,
  output jsonb,
  observation jsonb,
  publication_state text NOT NULL DEFAULT 'absent',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_artifacts_job ON agent_artifacts(job_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_runtime_slot (
  slot text PRIMARY KEY,
  active_job_id uuid,
  lease_owner text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  revision bigint NOT NULL DEFAULT 0
);

INSERT INTO agent_runtime_slot (slot) VALUES ('global') ON CONFLICT (slot) DO NOTHING;

-- Event actor guard. The web/request role may only write request/owner events.
-- The worker and finalizer roles may write their own actors. A caller cannot
-- claim to be the finalizer through the web role.
CREATE OR REPLACE FUNCTION agent_events_actor_guard() RETURNS trigger AS $$
BEGIN
  IF current_user = 'agent_runtime_web' AND NEW.actor NOT IN ('request', 'owner') THEN
    RAISE EXCEPTION 'web role cannot write actor %', NEW.actor;
  END IF;
  IF current_user = 'agent_runtime_worker' AND NEW.actor = 'finalizer' THEN
    RAISE EXCEPTION 'worker role cannot write finalizer events';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS agent_events_actor_guard ON agent_events;
CREATE TRIGGER agent_events_actor_guard
  BEFORE INSERT ON agent_events
  FOR EACH ROW EXECUTE FUNCTION agent_events_actor_guard();

-- REVIEW_READY guard. Only the finalizer role may set REVIEW_READY, and only
-- inside the dedicated finalization transaction that sets the local GUC.
CREATE OR REPLACE FUNCTION agent_jobs_review_ready_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'REVIEW_READY' THEN
    IF current_user <> 'agent_runtime_finalizer' THEN
      RAISE EXCEPTION 'REVIEW_READY requires the dedicated finalizer role';
    END IF;
    IF current_setting('ar1a.finalization_job_id', true) IS DISTINCT FROM NEW.id::text THEN
      RAISE EXCEPTION 'REVIEW_READY requires the dedicated finalization transaction';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS agent_jobs_review_ready_guard ON agent_jobs;
CREATE TRIGGER agent_jobs_review_ready_guard
  BEFORE UPDATE ON agent_jobs
  FOR EACH ROW EXECUTE FUNCTION agent_jobs_review_ready_guard();

-- Finalizer guard. The finalizer role may only perform the dedicated
-- VERIFYING -> REVIEW_READY transition. It cannot move a job to any other state.
CREATE OR REPLACE FUNCTION agent_jobs_finalizer_guard() RETURNS trigger AS $$
BEGIN
  IF current_user = 'agent_runtime_finalizer' THEN
    IF NEW.status <> 'REVIEW_READY' OR OLD.status <> 'VERIFYING' THEN
      RAISE EXCEPTION 'finalizer role may only move VERIFYING to REVIEW_READY';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS agent_jobs_finalizer_guard ON agent_jobs;
CREATE TRIGGER agent_jobs_finalizer_guard
  BEFORE UPDATE ON agent_jobs
  FOR EACH ROW EXECUTE FUNCTION agent_jobs_finalizer_guard();

-- Worker transition guard. Application checks are useful diagnostics, but the
-- database is the authority boundary: a compromised worker must not be able to
-- skip or reverse workflow states with direct SQL. Cancellation and fail-closed
-- recovery remain available from every active worker state.
CREATE OR REPLACE FUNCTION agent_jobs_worker_transition_guard() RETURNS trigger AS $$
BEGIN
  IF current_user = 'agent_runtime_worker' AND OLD.status IS DISTINCT FROM NEW.status THEN
    IF NOT (
      (OLD.status = 'QUEUED' AND NEW.status IN ('PLANNING', 'CANCELLED', 'FAILED')) OR
      (OLD.status = 'PLANNING' AND NEW.status IN ('BUILDING', 'CLARIFY', 'CANCELLED', 'FAILED')) OR
      (OLD.status = 'BUILDING' AND NEW.status IN ('VERIFYING', 'CANCELLED', 'FAILED')) OR
      (OLD.status = 'VERIFYING' AND NEW.status IN ('CANCELLED', 'FAILED'))
    ) THEN
      RAISE EXCEPTION 'worker transition % -> % is not allowed', OLD.status, NEW.status;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS agent_jobs_worker_transition_guard ON agent_jobs;
CREATE TRIGGER agent_jobs_worker_transition_guard
  BEFORE UPDATE ON agent_jobs
  FOR EACH ROW EXECUTE FUNCTION agent_jobs_worker_transition_guard();

-- Event/status atomicity guard. A deferred constraint trigger checks at commit
-- that the transaction performing the status change also inserted the matching
-- event. A historical event for the same status cannot authorize a new update.
-- If the event write failed or was rolled back, the whole transaction is
-- rejected.
CREATE OR REPLACE FUNCTION agent_jobs_event_guard() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM agent_events
    WHERE job_id = NEW.id
      AND status = NEW.status
      AND xmin::text::bigint = txid_current()
  ) THEN
    RAISE EXCEPTION 'status % has no matching event from the current transaction for job %', NEW.status, NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS agent_jobs_event_guard ON agent_jobs;
CREATE CONSTRAINT TRIGGER agent_jobs_event_guard
  AFTER UPDATE ON agent_jobs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION agent_jobs_event_guard();

-- Synthetic health canary used to prove the worker role cannot read Health data.
CREATE TABLE IF NOT EXISTS health_records (
  id text PRIMARY KEY,
  payload jsonb NOT NULL
);
INSERT INTO health_records (id, payload) VALUES ('canary', '{"synthetic":true}')
ON CONFLICT (id) DO NOTHING;

-- Narrow request-acceptance operation. The web role has no generic UPDATE on
-- agent_jobs. This SECURITY DEFINER function performs only RECEIVED -> QUEUED
-- and writes the matching event in the same transaction. The web role may call
-- this function but cannot update the table directly.
CREATE OR REPLACE FUNCTION ar1a_accept_request(target_job uuid) RETURNS void AS $$
DECLARE
  current_status text;
BEGIN
  SELECT status INTO current_status FROM agent_jobs WHERE id = target_job FOR UPDATE;
  IF current_status IS NULL THEN
    RAISE EXCEPTION 'job % does not exist', target_job;
  END IF;
  IF current_status <> 'RECEIVED' THEN
    RAISE EXCEPTION 'job % is %, not RECEIVED', target_job, current_status;
  END IF;
  UPDATE agent_jobs SET status = 'QUEUED', updated_at = now() WHERE id = target_job;
  INSERT INTO agent_events (job_id, status, actor, message)
  VALUES (target_job, 'QUEUED', 'request', 'bounded request accepted');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

REVOKE ALL ON FUNCTION ar1a_accept_request(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ar1a_accept_request(uuid) TO agent_runtime_web;

-- Narrow classification operation. The web role has no generic UPDATE on
-- agent_jobs. This SECURITY DEFINER function performs only RECEIVED -> CLARIFY
-- or RECEIVED -> NEEDS_REVIEW and writes the matching event.
CREATE OR REPLACE FUNCTION ar1a_classify_request(
  target_job uuid,
  target_status text,
  target_message text
) RETURNS void AS $$
DECLARE
  current_status text;
BEGIN
  IF target_status NOT IN ('CLARIFY', 'NEEDS_REVIEW') THEN
    RAISE EXCEPTION 'classification must be CLARIFY or NEEDS_REVIEW';
  END IF;
  SELECT status INTO current_status FROM agent_jobs WHERE id = target_job FOR UPDATE;
  IF current_status IS NULL THEN
    RAISE EXCEPTION 'job % does not exist', target_job;
  END IF;
  IF current_status <> 'RECEIVED' THEN
    RAISE EXCEPTION 'job % is %, not RECEIVED', target_job, current_status;
  END IF;
  UPDATE agent_jobs SET status = target_status, updated_at = now() WHERE id = target_job;
  INSERT INTO agent_events (job_id, status, actor, message)
  VALUES (target_job, target_status, 'request', target_message);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

REVOKE ALL ON FUNCTION ar1a_classify_request(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ar1a_classify_request(uuid, text, text) TO agent_runtime_web;
