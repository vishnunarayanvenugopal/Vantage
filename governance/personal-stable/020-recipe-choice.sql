-- A private build stores a recipe id, not source. Candidate code stays in the
-- disposable evolution database. The sandbox and verifier are unchanged.
ALTER TABLE personal_lego_builds DROP CONSTRAINT IF EXISTS personal_lego_builds_recipe_check;
ALTER TABLE personal_private_legos DROP CONSTRAINT IF EXISTS personal_private_legos_lego_id_check;
DO $$ DECLARE c text; BEGIN
  FOR c IN SELECT conname FROM pg_constraint
    WHERE conrelid = 'personal_lego_builds'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%recipe%'
      AND pg_get_constraintdef(oid) LIKE '%raw-weight%'
  LOOP EXECUTE format('ALTER TABLE personal_lego_builds DROP CONSTRAINT %I', c); END LOOP;
  FOR c IN SELECT conname FROM pg_constraint
    WHERE conrelid = 'personal_private_legos'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%lego_id%'
      AND pg_get_constraintdef(oid) LIKE '%ui.raw-weight-line-chart@1%'
  LOOP EXECUTE format('ALTER TABLE personal_private_legos DROP CONSTRAINT %I', c); END LOOP;
END $$;
ALTER TABLE personal_lego_builds DROP CONSTRAINT IF EXISTS personal_lego_builds_recipe_shape_check;
ALTER TABLE personal_lego_builds ADD CONSTRAINT personal_lego_builds_recipe_shape_check
  CHECK (recipe ~ '^[A-Za-z0-9-]{1,80}$');
ALTER TABLE personal_private_legos DROP CONSTRAINT IF EXISTS personal_private_legos_lego_id_length_check;
ALTER TABLE personal_private_legos ADD CONSTRAINT personal_private_legos_lego_id_length_check
  CHECK (length(lego_id) BETWEEN 1 AND 120);

CREATE OR REPLACE FUNCTION personal_request_lego_build(p_owner text,p_recipe text,p_request text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE result uuid; BEGIN
  IF p_owner IS DISTINCT FROM current_personal_owner() THEN RAISE EXCEPTION 'private build owner mismatch'; END IF;
  IF p_recipe !~ '^[A-Za-z0-9-]{1,80}$' OR length(p_request) NOT BETWEEN 3 AND 500 THEN RAISE EXCEPTION 'unsupported private build recipe'; END IF;
  INSERT INTO personal_lego_builds(workspace,owner,recipe,request_text)
    VALUES(current_personal_workspace(),p_owner,p_recipe,p_request) RETURNING id INTO result;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION personal_set_private_lego_optin(p_owner text,p_lego text,p_enabled boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF p_owner IS DISTINCT FROM current_personal_owner() THEN RAISE EXCEPTION 'private LEGO owner mismatch'; END IF;
  IF p_lego IS NULL OR length(p_lego) NOT BETWEEN 1 AND 120 THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM personal_private_legos WHERE workspace=current_personal_workspace()
    AND owner=p_owner AND lego_id=p_lego AND state='AVAILABLE_DISABLED') THEN RETURN false; END IF;
  INSERT INTO personal_private_lego_optins(workspace,owner,lego_id,enabled,enabled_at)
    VALUES(current_personal_workspace(),p_owner,p_lego,p_enabled,CASE WHEN p_enabled THEN now() ELSE NULL END)
    ON CONFLICT(workspace,owner,lego_id) DO UPDATE SET enabled=EXCLUDED.enabled,enabled_at=EXCLUDED.enabled_at;
  RETURN true;
END $$;
