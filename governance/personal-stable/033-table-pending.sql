-- A table change waits for yes. Older kinds stay allowed.
ALTER TABLE conversation_pending DROP CONSTRAINT IF EXISTS conversation_pending_kind_check;
ALTER TABLE conversation_pending ADD CONSTRAINT conversation_pending_kind_check
  CHECK (kind IN (
    'food-commit', 'food-draft', 'weight-commit', 'tracker-commit', 'tracker-batch', 'tracker-create', 'tracker-correct',
    'tracker-revise',
    'entry-remove', 'block-save', 'record-add', 'measure-link', 'block-promote',
    'table-change', 'table-field-change',
    'table-setup', 'profile-value'
  ));

-- Column undo removes the newer contract version. The runtime role can already insert one.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT DELETE ON tracker_contracts TO health_personal_runtime';
  END IF;
END $$;
