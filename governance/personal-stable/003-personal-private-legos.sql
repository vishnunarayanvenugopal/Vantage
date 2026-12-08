-- Private, owner-scoped availability for reviewed read-only recipes. Candidate
-- code and AR1A jobs live in a disposable evolution database, never here.
CREATE TABLE IF NOT EXISTS personal_runtime_owner (
  workspace text PRIMARY KEY,
  owner text NOT NULL
);
CREATE OR REPLACE FUNCTION current_personal_owner() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT owner FROM personal_runtime_owner WHERE workspace=current_personal_workspace()
$$;
REVOKE ALL ON FUNCTION current_personal_owner() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION current_personal_owner() TO health_personal_runtime;
CREATE TABLE IF NOT EXISTS personal_lego_builds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace text NOT NULL,
  owner text NOT NULL,
  recipe text NOT NULL CHECK (recipe = 'raw-weight'),
  request_text text NOT NULL CHECK (length(request_text) BETWEEN 3 AND 500),
  status text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','BUILDING','REVIEW_READY','AVAILABLE_DISABLED','FAILED','CANCELLED')),
  failure_reason text,
  evidence jsonb,
  run_token uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS personal_lego_builds_owner ON personal_lego_builds(workspace,owner,created_at DESC);
ALTER TABLE personal_lego_builds ADD COLUMN IF NOT EXISTS run_token uuid;
CREATE UNIQUE INDEX IF NOT EXISTS personal_lego_builds_active ON personal_lego_builds(workspace,owner,recipe)
  WHERE status IN ('REQUESTED','BUILDING','REVIEW_READY');

CREATE TABLE IF NOT EXISTS personal_private_legos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  build_id uuid NOT NULL REFERENCES personal_lego_builds(id),
  workspace text NOT NULL,
  owner text NOT NULL,
  lego_id text NOT NULL CHECK (lego_id IN ('health.weight.daily-observations@1','ui.raw-weight-line-chart@1')),
  artifact_digest text NOT NULL,
  manifest_digest text NOT NULL,
  verifier_key_id text NOT NULL,
  decision_id uuid NOT NULL UNIQUE REFERENCES adaptive_policy_decisions(id),
  state text NOT NULL DEFAULT 'AVAILABLE_DISABLED' CHECK (state IN ('AVAILABLE_DISABLED','REVOKED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(build_id,lego_id)
);
CREATE TABLE IF NOT EXISTS personal_private_lego_optins (
  workspace text NOT NULL,
  owner text NOT NULL,
  lego_id text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  enabled_at timestamptz,
  PRIMARY KEY(workspace,owner,lego_id)
);
CREATE TABLE IF NOT EXISTS personal_lego_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  build_id uuid NOT NULL UNIQUE REFERENCES personal_lego_builds(id),
  workspace text NOT NULL,
  owner text NOT NULL,
  kind text NOT NULL CHECK (kind='PREVIEW_READY'),
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION personal_private_lego_guard() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN
  IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND
    (to_jsonb(NEW)-'state') IS DISTINCT FROM (to_jsonb(OLD)-'state')) THEN
    RAISE EXCEPTION 'private LEGO evidence is immutable';
  END IF;
  IF TG_OP='UPDATE' AND (OLD.state <> 'AVAILABLE_DISABLED' OR NEW.state <> 'REVOKED') THEN
    RAISE EXCEPTION 'private LEGO may only be revoked';
  END IF;
  IF TG_OP='INSERT' AND (NEW.state <> 'AVAILABLE_DISABLED' OR NOT EXISTS (
    SELECT 1 FROM personal_lego_builds b WHERE b.id=NEW.build_id AND b.workspace=NEW.workspace
      AND b.owner=NEW.owner AND b.status='REVIEW_READY'
  )) THEN RAISE EXCEPTION 'private LEGO requires owner-bound reviewed build'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS personal_private_lego_guard_trigger ON personal_private_legos;
CREATE TRIGGER personal_private_lego_guard_trigger BEFORE INSERT OR UPDATE OR DELETE ON personal_private_legos
  FOR EACH ROW EXECUTE FUNCTION personal_private_lego_guard();

CREATE OR REPLACE FUNCTION personal_request_lego_build(p_owner text,p_recipe text,p_request text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE result uuid; BEGIN
  IF p_owner IS DISTINCT FROM current_personal_owner() THEN RAISE EXCEPTION 'private build owner mismatch'; END IF;
  IF p_recipe <> 'raw-weight' OR length(p_request) NOT BETWEEN 3 AND 500 THEN RAISE EXCEPTION 'unsupported private build recipe'; END IF;
  INSERT INTO personal_lego_builds(workspace,owner,recipe,request_text)
    VALUES(current_personal_workspace(),p_owner,p_recipe,p_request) RETURNING id INTO result;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION personal_cancel_lego_build(p_owner text,p_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE changed integer; BEGIN
  IF p_owner IS DISTINCT FROM current_personal_owner() THEN RAISE EXCEPTION 'private build owner mismatch'; END IF;
  UPDATE personal_lego_builds SET status='CANCELLED',updated_at=now()
    WHERE id=p_id AND workspace=current_personal_workspace() AND owner=p_owner AND status='REQUESTED';
  GET DIAGNOSTICS changed=ROW_COUNT;
  RETURN changed=1;
END $$;

CREATE OR REPLACE FUNCTION personal_set_private_lego_optin(p_owner text,p_lego text,p_enabled boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE changed integer; BEGIN
  IF p_owner IS DISTINCT FROM current_personal_owner() THEN RAISE EXCEPTION 'private LEGO owner mismatch'; END IF;
  IF p_lego NOT IN ('health.weight.daily-observations@1','ui.raw-weight-line-chart@1') THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM personal_private_legos WHERE workspace=current_personal_workspace()
    AND owner=p_owner AND lego_id=p_lego AND state='AVAILABLE_DISABLED') THEN RETURN false; END IF;
  INSERT INTO personal_private_lego_optins(workspace,owner,lego_id,enabled,enabled_at)
    VALUES(current_personal_workspace(),p_owner,p_lego,p_enabled,CASE WHEN p_enabled THEN now() ELSE NULL END)
    ON CONFLICT(workspace,owner,lego_id) DO UPDATE SET enabled=EXCLUDED.enabled,enabled_at=EXCLUDED.enabled_at;
  RETURN true;
END $$;

REVOKE ALL ON personal_lego_builds,personal_private_legos,personal_private_lego_optins,personal_lego_notifications FROM PUBLIC;
REVOKE ALL ON personal_runtime_owner FROM PUBLIC;
REVOKE ALL ON FUNCTION personal_request_lego_build(text,text,text),personal_cancel_lego_build(text,uuid),personal_set_private_lego_optin(text,text,boolean) FROM PUBLIC;
GRANT SELECT ON personal_lego_builds,personal_private_legos,personal_private_lego_optins,personal_lego_notifications TO health_personal_runtime;
GRANT EXECUTE ON FUNCTION personal_request_lego_build(text,text,text),personal_cancel_lego_build(text,uuid),personal_set_private_lego_optin(text,text,boolean) TO health_personal_runtime;
