-- A tracker entry can be corrected after the person agrees. Removal already uses entry-remove.
ALTER TABLE conversation_pending DROP CONSTRAINT IF EXISTS conversation_pending_kind_check;
ALTER TABLE conversation_pending ADD CONSTRAINT conversation_pending_kind_check
  CHECK (kind IN ('food-commit', 'food-draft', 'weight-commit', 'tracker-commit', 'tracker-batch', 'tracker-create', 'tracker-correct', 'tracker-revise', 'entry-remove', 'block-save', 'record-add', 'measure-link', 'block-promote', 'table-change', 'table-field-change', 'table-setup', 'profile-value'));
