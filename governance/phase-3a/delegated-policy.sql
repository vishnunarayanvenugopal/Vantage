-- Append-only, owner-scoped delegated policy for the private adaptive lane.
--
-- This is a *separate* authority from the human reviewer path. It records a
-- one-off owner consent and the bounded effects that consent allows. The web
-- runtime never writes a policy decision or a registry row directly: it may
-- only call the SECURITY DEFINER functions below. Every function re-derives the
-- workspace from the trusted session identity and re-checks the grant before it
-- acts, so a forged workspace argument cannot reach another owner's grant.
--
-- A decision is consumed exactly once, inside the same transaction that inserts
-- the disabled registry row. If registration fails, the transaction rolls back
-- and the decision stays unconsumed. The policy grants no writes, egress,
-- secrets, subprocesses, protected paths or cross-owner enablement.

CREATE TABLE IF NOT EXISTS adaptive_owner_policies (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  version integer NOT NULL,
  allowed_recipes text[] NOT NULL,
  writes text[] NOT NULL DEFAULT '{}',
  egress text[] NOT NULL DEFAULT '{}',
  secrets text[] NOT NULL DEFAULT '{}',
  subprocesses boolean NOT NULL DEFAULT false,
  max_ttl_minutes integer NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  nonce uuid NOT NULL UNIQUE,
  UNIQUE (workspace, owner, version)
);
CREATE INDEX IF NOT EXISTS adaptive_owner_policies_owner
  ON adaptive_owner_policies (workspace, owner, version DESC);

CREATE TABLE IF NOT EXISTS adaptive_policy_decisions (
  id uuid PRIMARY KEY,
  policy_id uuid NOT NULL REFERENCES adaptive_owner_policies(id),
  workspace text NOT NULL,
  owner text NOT NULL,
  recipe text NOT NULL,
  candidate_digest text NOT NULL,
  artifact_digest text NOT NULL,
  manifest_digest text NOT NULL,
  verifier_key_id text NOT NULL,
  effects jsonb NOT NULL,
  rollback_target text NOT NULL,
  nonce uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS adaptive_policy_decisions_owner
  ON adaptive_policy_decisions (workspace, owner, created_at DESC);

-- Policies are append-only. A revocation stamps revoked_at once; nothing else
-- changes. Deleting a policy or decision is refused.
CREATE OR REPLACE FUNCTION adaptive_policy_append_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'delegated policy history is append-only';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'revoked_at' - 'revoked_reason') IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at' - 'revoked_reason') THEN
      RAISE EXCEPTION 'delegated policy content is immutable';
    END IF;
    IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
      RAISE EXCEPTION 'delegated policy was already revoked';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS adaptive_owner_policies_append ON adaptive_owner_policies;
CREATE TRIGGER adaptive_owner_policies_append
  BEFORE UPDATE OR DELETE ON adaptive_owner_policies
  FOR EACH ROW EXECUTE FUNCTION adaptive_policy_append_guard();

CREATE OR REPLACE FUNCTION adaptive_policy_decision_append_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'delegated policy decisions are append-only';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'consumed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'consumed_at') THEN
      RAISE EXCEPTION 'delegated policy decision content is immutable';
    END IF;
    IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
      RAISE EXCEPTION 'delegated policy decision was already consumed';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS adaptive_policy_decisions_append ON adaptive_policy_decisions;
CREATE TRIGGER adaptive_policy_decisions_append
  BEFORE UPDATE OR DELETE ON adaptive_policy_decisions
  FOR EACH ROW EXECUTE FUNCTION adaptive_policy_decision_append_guard();

-- A granted policy must stay inside the bounded private lane: no writes, no
-- egress, no secrets, no subprocesses, at most 30 days, and only for the
-- workspace the runtime identity resolves to.
CREATE OR REPLACE FUNCTION adaptive_owner_policy_scope_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.writes <> '{}' OR NEW.egress <> '{}' OR NEW.secrets <> '{}' OR NEW.subprocesses THEN
    RAISE EXCEPTION 'owner policy may not grant writes, egress, secrets or subprocesses';
  END IF;
  IF NEW.max_ttl_minutes < 1 OR NEW.max_ttl_minutes > 43200 THEN
    RAISE EXCEPTION 'owner policy ttl must be between 1 minute and 30 days';
  END IF;
  IF NEW.expires_at > now() + interval '30 days' THEN
    RAISE EXCEPTION 'owner policy expiry exceeds 30 days';
  END IF;
  IF to_regprocedure('current_personal_workspace()') IS NOT NULL
     AND NEW.workspace <> current_personal_workspace() THEN
    RAISE EXCEPTION 'owner policy workspace does not match the runtime identity';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS adaptive_owner_policies_scope ON adaptive_owner_policies;
CREATE TRIGGER adaptive_owner_policies_scope
  BEFORE INSERT ON adaptive_owner_policies
  FOR EACH ROW EXECUTE FUNCTION adaptive_owner_policy_scope_guard();

-- A decision may only reference an active, unrevoked, unexpired policy for the
-- same owner and workspace, and only for an allowed recipe with no writes,
-- egress, secrets or subprocesses.
CREATE OR REPLACE FUNCTION adaptive_policy_decision_scope_guard() RETURNS trigger AS $$
DECLARE
  policy adaptive_owner_policies%ROWTYPE;
BEGIN
  SELECT * INTO policy FROM adaptive_owner_policies WHERE id = NEW.policy_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy not found'; END IF;
  IF policy.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'policy revoked'; END IF;
  IF policy.expires_at <= now() THEN RAISE EXCEPTION 'policy expired'; END IF;
  IF policy.workspace <> NEW.workspace OR policy.owner <> NEW.owner THEN
    RAISE EXCEPTION 'decision owner or workspace mismatch';
  END IF;
  IF NOT (NEW.recipe = ANY(policy.allowed_recipes)) THEN
    RAISE EXCEPTION 'recipe not in the owner allowlist';
  END IF;
  IF NEW.expires_at > policy.expires_at THEN
    RAISE EXCEPTION 'decision expiry exceeds policy expiry';
  END IF;
  IF jsonb_typeof(NEW.effects) <> 'object' THEN
    RAISE EXCEPTION 'decision effects must be an object';
  END IF;
  IF COALESCE(jsonb_array_length(NEW.effects->'writes'), 0) > 0
     OR COALESCE(jsonb_array_length(NEW.effects->'egress'), 0) > 0
     OR COALESCE(jsonb_array_length(NEW.effects->'secrets'), 0) > 0
     OR COALESCE((NEW.effects->>'subprocesses')::boolean, false) THEN
    RAISE EXCEPTION 'decision may not grant writes, egress, secrets or subprocesses';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
DROP TRIGGER IF EXISTS adaptive_policy_decisions_scope ON adaptive_policy_decisions;
CREATE TRIGGER adaptive_policy_decisions_scope
  BEFORE INSERT ON adaptive_policy_decisions
  FOR EACH ROW EXECUTE FUNCTION adaptive_policy_decision_scope_guard();

-- The only sanctioned write path for a decision. It reloads the policy under a
-- row lock, re-checks the bounded lane and the trusted workspace, and inserts a
-- one-use decision.
CREATE OR REPLACE FUNCTION personal_record_adaptive_decision(
  p_policy_id uuid,
  p_recipe text,
  p_candidate_digest text,
  p_artifact_digest text,
  p_manifest_digest text,
  p_verifier_key_id text,
  p_effects jsonb,
  p_rollback_target text,
  p_ttl_minutes integer DEFAULT 60
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  policy adaptive_owner_policies%ROWTYPE;
  decision_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO policy FROM adaptive_owner_policies WHERE id = p_policy_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy not found'; END IF;
  IF to_regprocedure('current_personal_workspace()') IS NOT NULL
     AND policy.workspace <> current_personal_workspace() THEN
    RAISE EXCEPTION 'policy workspace does not match the runtime identity';
  END IF;
  IF policy.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'policy revoked'; END IF;
  IF policy.expires_at <= now() THEN RAISE EXCEPTION 'policy expired'; END IF;
  IF NOT (p_recipe = ANY(policy.allowed_recipes)) THEN
    RAISE EXCEPTION 'recipe not in the owner allowlist';
  END IF;
  IF p_ttl_minutes < 1 OR p_ttl_minutes > policy.max_ttl_minutes THEN
    RAISE EXCEPTION 'decision ttl exceeds the owner policy';
  END IF;
  INSERT INTO adaptive_policy_decisions
    (id, policy_id, workspace, owner, recipe, candidate_digest, artifact_digest,
     manifest_digest, verifier_key_id, effects, rollback_target, nonce, expires_at)
  VALUES
    (decision_id, policy.id, policy.workspace, policy.owner, p_recipe, p_candidate_digest,
     p_artifact_digest, p_manifest_digest, p_verifier_key_id, p_effects, p_rollback_target,
     gen_random_uuid(), LEAST(now() + make_interval(mins => p_ttl_minutes), policy.expires_at));
  RETURN decision_id;
END;
$$;

-- The only sanctioned consume path. It takes a row lock, re-checks owner,
-- expiry, revocation and the trusted workspace, then stamps consumed_at once.
-- Called inside the registration transaction, so a failed registration rolls
-- the consumption back.
CREATE OR REPLACE FUNCTION personal_consume_adaptive_decision(p_decision_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  decision adaptive_policy_decisions%ROWTYPE;
  policy adaptive_owner_policies%ROWTYPE;
BEGIN
  SELECT * INTO decision FROM adaptive_policy_decisions WHERE id = p_decision_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'decision not found'; END IF;
  IF decision.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'decision already consumed'; END IF;
  IF decision.expires_at <= now() THEN RAISE EXCEPTION 'decision expired'; END IF;
  SELECT * INTO policy FROM adaptive_owner_policies WHERE id = decision.policy_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy not found'; END IF;
  IF policy.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'policy revoked'; END IF;
  IF policy.expires_at <= now() THEN RAISE EXCEPTION 'policy expired'; END IF;
  IF to_regprocedure('current_personal_workspace()') IS NOT NULL
     AND decision.workspace <> current_personal_workspace() THEN
    RAISE EXCEPTION 'decision workspace does not match the runtime identity';
  END IF;
  UPDATE adaptive_policy_decisions SET consumed_at = now() WHERE id = p_decision_id;
  RETURN to_jsonb(decision) || jsonb_build_object('consumed_at', now());
END;
$$;

-- The only sanctioned revoke path. It refuses a policy that belongs to another
-- workspace.
CREATE OR REPLACE FUNCTION personal_revoke_adaptive_policy(p_policy_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  policy adaptive_owner_policies%ROWTYPE;
BEGIN
  SELECT * INTO policy FROM adaptive_owner_policies WHERE id = p_policy_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy not found'; END IF;
  IF to_regprocedure('current_personal_workspace()') IS NOT NULL
     AND policy.workspace <> current_personal_workspace() THEN
    RAISE EXCEPTION 'policy workspace does not match the runtime identity';
  END IF;
  UPDATE adaptive_owner_policies
     SET revoked_at = now(), revoked_reason = p_reason
   WHERE id = p_policy_id AND revoked_at IS NULL;
END;
$$;

-- The runtime may read the policy tables and insert an owner consent. It may
-- NOT insert a decision or stamp consumed_at directly; those go through the
-- functions above. The writer role is the only role with decision DML.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'personal_policy_writer') THEN
    CREATE ROLE personal_policy_writer NOLOGIN;
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE ON adaptive_owner_policies TO personal_policy_writer;
GRANT SELECT, INSERT, UPDATE ON adaptive_policy_decisions TO personal_policy_writer;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'REVOKE ALL ON adaptive_owner_policies, adaptive_policy_decisions FROM health_personal_runtime';
    EXECUTE 'GRANT SELECT ON adaptive_owner_policies, adaptive_policy_decisions TO health_personal_runtime';
    EXECUTE 'GRANT INSERT ON adaptive_owner_policies TO health_personal_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION personal_record_adaptive_decision(uuid,text,text,text,text,text,jsonb,text,integer) TO health_personal_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION personal_consume_adaptive_decision(uuid) TO health_personal_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION personal_revoke_adaptive_policy(uuid,text) TO health_personal_runtime';
  END IF;
  IF to_regprocedure('current_personal_workspace()') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION current_personal_workspace() TO personal_policy_writer';
  END IF;
END $$;
