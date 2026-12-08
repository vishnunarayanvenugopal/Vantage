-- Synthetic Phase 3A registry. Apply only after AR1A and Phase 2 schemas.
CREATE ROLE lego_registry_reader NOLOGIN;
CREATE ROLE lego_registry_registrar NOLOGIN;
CREATE ROLE lego_registry_approver NOLOGIN;

CREATE TABLE lego_registry_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  state text NOT NULL CHECK (state IN ('ACTIVE','ROLLED_BACK'))
);
INSERT INTO lego_registry_control VALUES (true, 'ACTIVE');

CREATE TABLE lego_contracts (
  id uuid PRIMARY KEY,
  descriptor_digest text NOT NULL,
  artifact_digest text NOT NULL,
  provides text[] NOT NULL,
  requires text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (descriptor_digest, artifact_digest)
);
CREATE TABLE lego_registry_approval_requests (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES agent_jobs(id),
  descriptor_digest text NOT NULL,
  artifact_digest text NOT NULL,
  manifest_digest text NOT NULL,
  contract_id uuid NOT NULL REFERENCES lego_contracts(id),
  nonce uuid NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lego_registry_approval_decisions (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL UNIQUE REFERENCES lego_registry_approval_requests(id),
  reviewer_id text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
  reason text NOT NULL,
  nonce uuid NOT NULL,
  descriptor_digest text NOT NULL,
  artifact_digest text NOT NULL,
  manifest_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lego_registry (
  id uuid PRIMARY KEY,
  lego_id text NOT NULL,
  version text NOT NULL,
  kind text NOT NULL,
  descriptor_digest text NOT NULL,
  artifact_digest text NOT NULL,
  manifest_digest text NOT NULL,
  job_id uuid NOT NULL REFERENCES agent_jobs(id),
  task_id uuid NOT NULL REFERENCES phase2_tasks(job_id),
  verifier_key_id text NOT NULL,
  evidence_location text NOT NULL,
  kernel_range text NOT NULL,
  contract_range text NOT NULL,
  schema_range text NOT NULL,
  data_read_scopes text[] NOT NULL,
  data_write_scopes text[] NOT NULL,
  network_scopes text[] NOT NULL DEFAULT '{}',
  secret_scopes text[] NOT NULL DEFAULT '{}',
  subprocess_scopes text[] NOT NULL DEFAULT '{}',
  approval_id uuid NOT NULL UNIQUE REFERENCES lego_registry_approval_decisions(id),
  contract_id uuid NOT NULL REFERENCES lego_contracts(id),
  content_hash text NOT NULL UNIQUE,
  lifecycle_state text NOT NULL DEFAULT 'AVAILABLE_DISABLED'
    CHECK (lifecycle_state IN ('AVAILABLE_DISABLED','DEPRECATED','REVOKED')),
  superseded_by uuid REFERENCES lego_registry(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (lego_id,version)
);
CREATE TABLE lego_registry_approval_consumptions (
  approval_id uuid PRIMARY KEY REFERENCES lego_registry_approval_decisions(id),
  registry_id uuid NOT NULL UNIQUE REFERENCES lego_registry(id),
  consumed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lego_registry_events (
  id uuid PRIMARY KEY,
  registry_id uuid NOT NULL REFERENCES lego_registry(id),
  event text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION lego_registry_lifecycle_audit() RETURNS trigger AS $$
BEGIN
  INSERT INTO lego_registry_events (id,registry_id,event)
  VALUES (gen_random_uuid(),NEW.id,NEW.lifecycle_state);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path=public;
CREATE TRIGGER lego_registry_lifecycle_audit AFTER UPDATE OF lifecycle_state ON lego_registry
  FOR EACH ROW EXECUTE FUNCTION lego_registry_lifecycle_audit();

-- At commit, even direct registrar SQL must carry a consumed human approval
-- bound to the same candidate and a REVIEW_READY AR1A job.
CREATE FUNCTION lego_registry_commit_guard() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM lego_registry_approval_consumptions x
    JOIN lego_registry_approval_decisions d ON d.id=x.approval_id
    JOIN lego_registry_approval_requests q ON q.id=d.request_id
    JOIN agent_jobs j ON j.id=q.job_id
    JOIN lego_contracts c ON c.id=q.contract_id
    WHERE x.registry_id=NEW.id AND x.approval_id=NEW.approval_id
      AND d.decision='APPROVED' AND d.nonce=q.nonce
      AND d.descriptor_digest=NEW.descriptor_digest
      AND d.artifact_digest=NEW.artifact_digest
      AND d.manifest_digest=NEW.manifest_digest
      AND q.descriptor_digest=NEW.descriptor_digest
      AND q.artifact_digest=NEW.artifact_digest
      AND q.manifest_digest=NEW.manifest_digest
      AND q.job_id=NEW.job_id AND q.contract_id=NEW.contract_id
      AND c.descriptor_digest=NEW.descriptor_digest
      AND c.artifact_digest=NEW.artifact_digest
      AND j.status='REVIEW_READY' AND q.expires_at>now()
  ) THEN
    RAISE EXCEPTION 'registration lacks consumed, bound approval';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path=public;
CREATE CONSTRAINT TRIGGER lego_registry_commit_guard AFTER INSERT ON lego_registry
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lego_registry_commit_guard();

CREATE FUNCTION lego_registry_guard() RETURNS trigger AS $$
BEGIN
  IF (SELECT state FROM lego_registry_control WHERE singleton) <> 'ACTIVE' THEN
    RAISE EXCEPTION 'registry rolled back';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'lifecycle_state' - 'superseded_by' - 'updated_at')
       IS DISTINCT FROM (to_jsonb(OLD) - 'lifecycle_state' - 'superseded_by' - 'updated_at') THEN
      RAISE EXCEPTION 'immutable registry content';
    END IF;
    IF NOT ((OLD.lifecycle_state='AVAILABLE_DISABLED' AND NEW.lifecycle_state IN ('DEPRECATED','REVOKED'))
      OR (OLD.lifecycle_state='DEPRECATED' AND NEW.lifecycle_state='REVOKED')) THEN
      RAISE EXCEPTION 'invalid registry transition';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER lego_registry_guard BEFORE INSERT OR UPDATE ON lego_registry
  FOR EACH ROW EXECUTE FUNCTION lego_registry_guard();

CREATE FUNCTION lego_registry_append_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only registry history';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER lego_contracts_append BEFORE UPDATE OR DELETE ON lego_contracts FOR EACH ROW EXECUTE FUNCTION lego_registry_append_guard();
CREATE TRIGGER lego_requests_append BEFORE UPDATE OR DELETE ON lego_registry_approval_requests FOR EACH ROW EXECUTE FUNCTION lego_registry_append_guard();
CREATE TRIGGER lego_decisions_append BEFORE UPDATE OR DELETE ON lego_registry_approval_decisions FOR EACH ROW EXECUTE FUNCTION lego_registry_append_guard();
CREATE TRIGGER lego_consumptions_append BEFORE UPDATE OR DELETE ON lego_registry_approval_consumptions FOR EACH ROW EXECUTE FUNCTION lego_registry_append_guard();
CREATE TRIGGER lego_events_append BEFORE UPDATE OR DELETE ON lego_registry_events FOR EACH ROW EXECUTE FUNCTION lego_registry_append_guard();
CREATE TRIGGER lego_registry_no_delete BEFORE DELETE ON lego_registry FOR EACH ROW EXECUTE FUNCTION lego_registry_append_guard();

CREATE VIEW lego_registry_public AS
SELECT r.lego_id, r.version, r.kind, r.descriptor_digest, r.lifecycle_state,
       r.superseded_by, r.created_at, r.data_read_scopes, r.data_write_scopes,
       c.provides, c.requires
FROM lego_registry r JOIN lego_contracts c ON c.id=r.contract_id;
GRANT SELECT ON lego_registry_public TO lego_registry_reader;
GRANT SELECT ON agent_jobs, agent_artifacts, phase2_tasks, lego_contracts,
  lego_registry_approval_requests, lego_registry_approval_decisions, lego_registry_control,
  lego_registry, lego_registry_approval_consumptions TO lego_registry_registrar;
GRANT INSERT ON lego_registry_approval_requests, lego_registry_approval_consumptions,
  lego_registry, lego_registry_events TO lego_registry_registrar;
GRANT UPDATE (lifecycle_state, superseded_by, updated_at) ON lego_registry TO lego_registry_registrar;
GRANT SELECT ON lego_registry_approval_requests TO lego_registry_approver;
GRANT INSERT ON lego_contracts, lego_registry_approval_decisions TO lego_registry_approver;
