-- Generic consent-based trusted relationships and plain-text location sharing.
-- Code knows shapes; data knows subjects. Only an owner can grant or revoke access to their own location.

CREATE TABLE IF NOT EXISTS location_relationships (
  id uuid PRIMARY KEY,
  owner_workspace text NOT NULL,
  owner_username text NOT NULL,
  owner_display_name text NOT NULL,
  viewer_workspace text NOT NULL,
  viewer_username text NOT NULL,
  relation_label text NOT NULL,
  owner_alias text NOT NULL DEFAULT '',
  can_view_location boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_workspace, owner_username, viewer_workspace, viewer_username)
);

CREATE INDEX IF NOT EXISTS location_relationships_viewer_idx
  ON location_relationships (viewer_workspace, lower(viewer_username), can_view_location);

CREATE INDEX IF NOT EXISTS location_relationships_owner_idx
  ON location_relationships (owner_workspace, lower(owner_username));

ALTER TABLE location_relationships ENABLE ROW LEVEL SECURITY;
ALTER TABLE location_relationships FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_location_relationships ON location_relationships;
CREATE POLICY personal_location_relationships ON location_relationships
  USING (
    owner_workspace = current_personal_workspace()
    OR viewer_workspace = current_personal_workspace()
  )
  WITH CHECK (owner_workspace = current_personal_workspace());

CREATE TABLE IF NOT EXISTS user_locations (
  workspace text NOT NULL,
  owner text NOT NULL,
  latitude double precision,
  longitude double precision,
  accuracy_meters double precision,
  place_text text NOT NULL DEFAULT '',
  area_text text NOT NULL DEFAULT '',
  city_text text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'miniapp',
  time_zone text NOT NULL DEFAULT 'Asia/Kolkata',
  auto_share_miniapp boolean NOT NULL DEFAULT true,
  last_ping_at timestamptz,
  pending_ping_viewers jsonb NOT NULL DEFAULT '[]'::jsonb,
  location_updated_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, owner)
);

ALTER TABLE user_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_locations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_user_locations ON user_locations;
CREATE POLICY personal_user_locations ON user_locations
  USING (
    workspace = current_personal_workspace()
    OR EXISTS (
      SELECT 1 FROM location_relationships lr
       WHERE lr.owner_workspace = user_locations.workspace
         AND lower(lr.owner_username) = lower(user_locations.owner)
         AND lr.viewer_workspace = current_personal_workspace()
         AND lr.can_view_location = true
    )
  )
  WITH CHECK (workspace = current_personal_workspace());

ALTER TABLE notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_kind_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_kind_check
  CHECK (kind IN ('reminder', 'checkin', 'notice', 'location_ping'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'health_personal_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON location_relationships TO health_personal_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON user_locations TO health_personal_runtime';
  END IF;
END $$;
