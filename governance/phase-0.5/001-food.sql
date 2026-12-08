CREATE TABLE food_entries (
  workspace text NOT NULL,
  retry_key text NOT NULL,
  fingerprint text NOT NULL,
  entry jsonb NOT NULL,
  PRIMARY KEY (workspace, retry_key)
);
