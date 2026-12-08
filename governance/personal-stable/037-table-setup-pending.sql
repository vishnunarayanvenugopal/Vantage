-- A table with its goals and stored record waits for one yes. So does a named profile value.
-- Every kind that was already allowed stays allowed. Safe to run again.
ALTER TABLE conversation_pending DROP CONSTRAINT IF EXISTS conversation_pending_kind_check;
ALTER TABLE conversation_pending ADD CONSTRAINT conversation_pending_kind_check
  CHECK (kind IN (
    'food-commit', 'food-draft', 'weight-commit', 'tracker-commit', 'tracker-batch', 'tracker-create', 'tracker-correct',
    'tracker-revise',
    'entry-remove', 'block-save', 'record-add', 'measure-link', 'block-promote',
    'table-change', 'table-field-change',
    'table-setup', 'profile-value'
  ));
