-- Personal adaptive kill switch.
--
-- A single row controls whether adaptive requests and rollout are allowed on
-- the personal instance. Turning it off must leave the pinned dashboard and
-- existing data entry working. Applied as a migration, never at startup.
CREATE TABLE IF NOT EXISTS personal_adaptive_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true,
  reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

INSERT INTO personal_adaptive_control (singleton, enabled)
VALUES (true, true)
ON CONFLICT (singleton) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, UPDATE ON personal_adaptive_control TO health_personal_runtime';
  END IF;
END $$;
