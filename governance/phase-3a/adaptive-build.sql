-- Synthetic end-to-end raw-weight build flow. Apply only after AR1A, Phase 2
-- and the Phase 3A registry schema. This adds three owner-scoped tables:
--   * adaptive_build_requests  durable build request linked to a page revision
--   * adaptive_notifications   requester-only preview-ready notification
--   * adaptive_lego_optins     per-owner opt-in state for a registered LEGO
-- No table here grants publication, enablement or rollout authority.

CREATE TABLE adaptive_build_requests (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  page_name text NOT NULL,
  page_revision bigint NOT NULL,
  request_text text NOT NULL,
  status text NOT NULL CHECK (status IN (
    'REQUESTED', 'JOB_CREATED', 'VERIFYING', 'REVIEW_READY',
    'REGISTERED', 'FAILED', 'CANCELLED'
  )),
  job_id uuid,
  artifact_id uuid,
  registry_id uuid,
  failure_reason text,
  review_packet jsonb,
  review_packet_digest text,
  reviewed_page_spec jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX adaptive_build_requests_owner ON adaptive_build_requests (workspace, owner, created_at DESC);

CREATE FUNCTION adaptive_build_transition_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.review_packet IS DISTINCT FROM OLD.review_packet OR
     NEW.review_packet_digest IS DISTINCT FROM OLD.review_packet_digest OR
     NEW.reviewed_page_spec IS DISTINCT FROM OLD.reviewed_page_spec THEN
    IF OLD.status <> 'REVIEW_READY' OR NEW.status <> 'REVIEW_READY' OR
       OLD.review_packet IS NOT NULL OR OLD.review_packet_digest IS NOT NULL OR OLD.reviewed_page_spec IS NOT NULL OR
       NEW.review_packet IS NULL OR NEW.review_packet_digest IS NULL OR NEW.reviewed_page_spec IS NULL OR
       session_user = 'agent_runtime_web' THEN
      RAISE EXCEPTION 'review packet and PageSpec may only be sealed once by the reviewer service';
    END IF;
  END IF;
  IF (OLD.workspace, OLD.owner, OLD.page_name, OLD.page_revision, OLD.request_text, OLD.job_id)
     IS DISTINCT FROM
     (NEW.workspace, NEW.owner, NEW.page_name, NEW.page_revision, NEW.request_text, NEW.job_id)
     AND NOT (OLD.status='REQUESTED' AND NEW.status='JOB_CREATED') THEN
    RAISE EXCEPTION 'build request identity and job binding are immutable';
  END IF;
  IF OLD.status = NEW.status THEN
    IF (to_jsonb(NEW) - 'review_packet' - 'review_packet_digest' - 'reviewed_page_spec' - 'updated_at') IS DISTINCT FROM
       (to_jsonb(OLD) - 'review_packet' - 'review_packet_digest' - 'reviewed_page_spec' - 'updated_at') THEN
      RAISE EXCEPTION 'review packet and PageSpec may only be sealed once by the reviewer service';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT ((OLD.status='REQUESTED' AND NEW.status IN ('JOB_CREATED','CANCELLED','FAILED')) OR
          (OLD.status='JOB_CREATED' AND NEW.status IN ('VERIFYING','REVIEW_READY','CANCELLED','FAILED')) OR
          (OLD.status='VERIFYING' AND NEW.status IN ('REVIEW_READY','CANCELLED','FAILED')) OR
          (OLD.status='REVIEW_READY' AND NEW.status IN ('REGISTERED','FAILED'))) THEN
    RAISE EXCEPTION 'invalid adaptive build transition';
  END IF;
  IF NEW.status='REVIEW_READY' AND NOT EXISTS (
    SELECT 1 FROM agent_jobs j JOIN agent_artifacts a ON a.job_id=j.id
    WHERE j.id=NEW.job_id AND j.workspace=NEW.workspace AND j.owner=NEW.owner
      AND j.status='REVIEW_READY' AND a.id=NEW.artifact_id AND a.publication_state='absent'
  ) THEN RAISE EXCEPTION 'review-ready requires the owner-bound verified artifact'; END IF;
  IF NEW.status='REGISTERED' AND NOT EXISTS (
    SELECT 1 FROM lego_registry p JOIN agent_artifacts a ON a.job_id=p.job_id
    WHERE p.id=NEW.registry_id AND p.job_id=NEW.job_id AND a.id=NEW.artifact_id
      AND a.artifact_digest=p.artifact_digest AND p.lifecycle_state='AVAILABLE_DISABLED'
  ) THEN RAISE EXCEPTION 'registration must bind this verified job and artifact'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path=public;
CREATE TRIGGER adaptive_build_transition_guard BEFORE UPDATE ON adaptive_build_requests
  FOR EACH ROW EXECUTE FUNCTION adaptive_build_transition_guard();

-- ---------------------------------------------------------------------------
-- Stage A delta: one chat request can fan out to more than one AR1A candidate
-- job (for example a backend data LEGO plus its UI renderer). The build request
-- still owns exactly one primary AR1A job; this table links the additional
-- candidate jobs without introducing a second job-state authority. The AR1A
-- agent_jobs table remains the only authority for job status, lease and events.
-- ---------------------------------------------------------------------------
ALTER TABLE adaptive_build_requests
  ADD COLUMN IF NOT EXISTS plan jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE UNIQUE INDEX adaptive_build_active_recipe ON adaptive_build_requests
  (workspace, owner, page_name, page_revision, (plan->>'recipeId'))
  WHERE status IN ('REQUESTED','JOB_CREATED','VERIFYING') AND plan ? 'recipeId';
ALTER TABLE adaptive_build_requests
  ADD COLUMN IF NOT EXISTS review_packet jsonb;
ALTER TABLE adaptive_build_requests
  ADD COLUMN IF NOT EXISTS review_packet_digest text;
ALTER TABLE adaptive_build_requests
  ADD COLUMN IF NOT EXISTS reviewed_page_spec jsonb;

-- The approver signs the sealed presentation snapshot as well as candidate
-- digests. Earlier synthetic registry exercises can still omit this field.
ALTER TABLE lego_registry_approval_decisions
  ADD COLUMN IF NOT EXISTS review_digest text;
CREATE FUNCTION adaptive_approval_review_guard() RETURNS trigger AS $$
DECLARE expected_digest text;
BEGIN
  SELECT r.review_packet_digest INTO expected_digest
  FROM lego_registry_approval_requests q
  JOIN adaptive_build_jobs bj ON bj.job_id=q.job_id
  JOIN adaptive_build_requests r ON r.id=bj.build_request_id
  WHERE q.id=NEW.request_id AND r.review_packet IS NOT NULL
  LIMIT 1;
  IF expected_digest IS NOT NULL AND NEW.review_digest IS DISTINCT FROM expected_digest THEN
    RAISE EXCEPTION 'approval does not bind the sealed review packet';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path=public;
CREATE TRIGGER adaptive_approval_review_guard BEFORE INSERT ON lego_registry_approval_decisions
  FOR EACH ROW EXECUTE FUNCTION adaptive_approval_review_guard();

CREATE TABLE IF NOT EXISTS adaptive_build_jobs (
  build_request_id uuid NOT NULL REFERENCES adaptive_build_requests(id) ON DELETE CASCADE,
  job_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('backend','ui','composite')),
  kind text NOT NULL,
  variant text,
  status text NOT NULL DEFAULT 'CREATED'
    CHECK (status IN ('CREATED','REVIEW_READY','REGISTERED','FAILED','CANCELLED')),
  artifact_id uuid,
  registry_id uuid,
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (build_request_id, job_id)
);
CREATE INDEX IF NOT EXISTS adaptive_build_jobs_request
  ON adaptive_build_jobs (build_request_id, created_at);

CREATE TABLE adaptive_notifications (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  build_request_id uuid NOT NULL REFERENCES adaptive_build_requests(id),
  registry_id uuid NOT NULL,
  ui_registry_id uuid,
  kind text NOT NULL CHECK (kind IN ('PREVIEW_READY')),
  title text NOT NULL,
  body text NOT NULL,
  old_page_revision bigint NOT NULL,
  old_page_spec jsonb,
  new_page_spec jsonb NOT NULL,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX adaptive_notifications_owner ON adaptive_notifications (workspace, owner, created_at DESC);
-- A build request may produce at most one preview-ready notification.
CREATE UNIQUE INDEX adaptive_notifications_one_per_build ON adaptive_notifications (build_request_id);

CREATE TABLE adaptive_lego_optins (
  workspace text NOT NULL,
  owner text NOT NULL,
  registry_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  enabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, owner, registry_id)
);

-- A notification can only be created when the build request is already
-- REGISTERED and the referenced registry row is AVAILABLE_DISABLED. This keeps
-- the notification derived from the verified/registered transition instead of
-- from a client-supplied status label.
CREATE FUNCTION adaptive_notification_guard() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM adaptive_build_requests r
    JOIN lego_registry p ON p.id = r.registry_id AND p.job_id = r.job_id
    JOIN agent_artifacts a ON a.id = r.artifact_id AND a.job_id = p.job_id
    JOIN lego_registry ui ON ui.id = NEW.ui_registry_id
    JOIN agent_artifacts ua ON ua.job_id = ui.job_id AND ua.artifact_digest = ui.artifact_digest
    WHERE r.id = NEW.build_request_id
      AND r.workspace = NEW.workspace
      AND r.owner = NEW.owner
      AND r.status = 'REGISTERED'
      AND r.registry_id = NEW.registry_id
      AND r.page_revision = NEW.old_page_revision
      AND r.review_packet IS NOT NULL
      AND r.reviewed_page_spec = NEW.new_page_spec
      AND p.lifecycle_state = 'AVAILABLE_DISABLED'
      AND a.artifact_digest = p.artifact_digest
      AND ui.lifecycle_state = 'AVAILABLE_DISABLED'
      AND ui.job_id <> p.job_id
      AND EXISTS (
        SELECT 1 FROM adaptive_build_jobs bj
        WHERE bj.build_request_id = r.id
          AND bj.job_id = ui.job_id
          AND bj.role = 'ui'
          AND bj.registry_id = ui.id
          AND bj.status = 'REGISTERED'
          AND bj.artifact_id = ua.id
      )
  ) THEN
    RAISE EXCEPTION 'notification requires both registered, disabled LEGOs bound to this request';
  END IF;
  -- Capture the exact historical page revision. A later save must not alter
  -- the left side of the requester's comparison.
  SELECT p.page_spec INTO NEW.old_page_spec
  FROM adaptive_build_requests r
  JOIN adaptive_pages p ON p.workspace=r.workspace AND p.username=r.owner
    AND p.page_name=r.page_name AND p.revision=r.page_revision
  WHERE r.id=NEW.build_request_id;
  IF NEW.old_page_revision > 0 AND NEW.old_page_spec IS NULL THEN
    RAISE EXCEPTION 'original page revision is missing';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE TRIGGER adaptive_notification_guard
  BEFORE INSERT ON adaptive_notifications
  FOR EACH ROW EXECUTE FUNCTION adaptive_notification_guard();

CREATE FUNCTION adaptive_notification_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR
     (to_jsonb(NEW) - 'read_at') IS DISTINCT FROM (to_jsonb(OLD) - 'read_at') THEN
    RAISE EXCEPTION 'preview notification content is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER adaptive_notification_immutable BEFORE UPDATE OR DELETE ON adaptive_notifications
  FOR EACH ROW EXECUTE FUNCTION adaptive_notification_immutable();

-- Opt-in is only valid for a registered LEGO that is still AVAILABLE_DISABLED.
-- A requester reaches this state through the requester-only notification. A peer
-- may select the same registered LEGO without rebuilding it, but the row starts
-- disabled and only that peer can enable it.
CREATE FUNCTION adaptive_optin_guard() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM lego_registry p
    WHERE p.id = NEW.registry_id
      AND p.lifecycle_state = 'AVAILABLE_DISABLED'
  ) THEN
    RAISE EXCEPTION 'opt-in requires a registered, disabled LEGO';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE TRIGGER adaptive_optin_guard
  BEFORE INSERT OR UPDATE ON adaptive_lego_optins
  FOR EACH ROW EXECUTE FUNCTION adaptive_optin_guard();

-- Reuse: a second owner may select a registered LEGO without rebuilding it.
-- The opt-in row is created disabled until that owner explicitly opts in.
CREATE FUNCTION adaptive_optin_default_disabled() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.enabled = true THEN
    RAISE EXCEPTION 'opt-in must start disabled';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER adaptive_optin_default_disabled
  BEFORE INSERT ON adaptive_lego_optins
  FOR EACH ROW EXECUTE FUNCTION adaptive_optin_default_disabled();

-- Stage B: the review packet and UI registry binding live with the request.
ALTER TABLE adaptive_notifications
  ADD COLUMN IF NOT EXISTS ui_registry_id uuid;

-- ---------------------------------------------------------------------------
-- Chat-approved views: a durable proposal binds the preview the user approved
-- to the saved named view. The server holds the exact validated PageSpec; the
-- browser only references the proposal id when it saves. Proposal content is
-- immutable and one-use. A clarification creates a new proposal and supersedes
-- the prior one, so an older approval challenge cannot be replayed.
-- ---------------------------------------------------------------------------
CREATE TABLE adaptive_proposals (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  session_key text NOT NULL,
  page_name text NOT NULL,
  base_revision bigint NOT NULL,
  request_text text NOT NULL,
  page_spec jsonb NOT NULL,
  page_spec_digest text NOT NULL,
  status text NOT NULL CHECK (status IN ('PROPOSED', 'SAVED', 'DISMISSED', 'SUPERSEDED', 'EXPIRED')),
  saved_revision bigint,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (status <> 'SAVED' OR saved_revision IS NOT NULL)
);
CREATE INDEX adaptive_proposals_owner ON adaptive_proposals (workspace, owner, created_at DESC);
-- A clarification (a different approved PageSpec) supersedes the prior open
-- proposal for the same named view. Independent tabs with the same PageSpec may
-- both stay open; the save-time base-revision check decides between them.

CREATE FUNCTION adaptive_proposal_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'proposal records are immutable';
  END IF;
  IF (NEW.id, NEW.workspace, NEW.owner, NEW.session_key, NEW.page_name, NEW.base_revision,
      NEW.request_text, NEW.page_spec, NEW.page_spec_digest, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.workspace, OLD.owner, OLD.session_key, OLD.page_name, OLD.base_revision,
      OLD.request_text, OLD.page_spec, OLD.page_spec_digest, OLD.expires_at, OLD.created_at)
  THEN
    RAISE EXCEPTION 'proposal content is immutable';
  END IF;
  IF OLD.status <> 'PROPOSED' AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'a decided proposal cannot change status';
  END IF;
  IF NEW.status = 'SAVED' AND NEW.saved_revision IS NULL THEN
    RAISE EXCEPTION 'a saved proposal needs its saved revision';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER adaptive_proposal_immutable BEFORE UPDATE OR DELETE ON adaptive_proposals
  FOR EACH ROW EXECUTE FUNCTION adaptive_proposal_immutable();

-- Note: the "saved view must come from an approved proposal" rule is enforced
-- by the web server's proposal save route. The synthetic demos keep an explicit
-- direct-save escape hatch (LIFE_OS_ALLOW_DIRECT_PAGE_SAVE=1) so older evidence
-- runs stay reproducible; the chat app never uses it.
