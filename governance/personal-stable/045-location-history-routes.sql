-- Daily location breadcrumbs for route timelines and place-to-state correlations.
-- Shape only: coordinates, text labels and a local date. Subjects live in stored data.

CREATE TABLE IF NOT EXISTS location_history (
  id uuid PRIMARY KEY,
  workspace text NOT NULL,
  owner text NOT NULL,
  latitude double precision NOT NULL,
  longitude double precision NOT NULL,
  accuracy_meters double precision,
  place_text text NOT NULL DEFAULT '',
  area_text text NOT NULL DEFAULT '',
  city_text text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'ios_shortcut',
  local_date text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS location_history_owner_day_idx
  ON location_history (workspace, lower(owner), local_date, recorded_at DESC);
