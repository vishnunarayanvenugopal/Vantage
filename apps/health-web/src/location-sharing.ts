import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { dateInZone } from '@life-os/health-contracts';
import { dispatchNotificationToChannels, saveNotificationPreferences } from './reminder-notifications.js';

/**
 * Generic consent-based relationship & human-readable text location sharing.
 * Code knows shapes; stored data knows relationships & labels.
 * Nobody can read another person's location without an explicit active grant from that owner.
 */

export type LocationRelationship = {
  id: string;
  ownerWorkspace: string;
  ownerUsername: string;
  ownerDisplayName: string;
  viewerWorkspace: string;
  viewerUsername: string;
  relationLabel: string;
  ownerAlias: string;
  canViewLocation: boolean;
  createdAt: string;
  updatedAt: string;
};

export type StoredUserLocation = {
  workspace: string;
  owner: string;
  latitude: number | null;
  longitude: number | null;
  accuracyMeters: number | null;
  placeText: string;
  areaText: string;
  cityText: string;
  source: string;
  timeZone: string;
  autoShareMiniapp: boolean;
  locationUpdatedAt: string | null;
};

export type ReverseGeocodeResult = {
  placeText: string;
  areaText: string;
  cityText: string;
};

type PendingPingViewer = {
  viewerWorkspace: string;
  viewerUsername: string;
  requestedAt: string;
};

const geocodeCache = new Map<string, { expiresAt: number; result: ReverseGeocodeResult }>();
const GEOCODE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const STALE_LOCATION_MS = 30 * 60 * 1000;
const PING_COOLDOWN_MS = 10 * 60 * 1000;

const checkedPools = new WeakSet<Pool>();

export async function ensureLocationTables(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM location_relationships LIMIT 0');
    await pool.query('SELECT 1 FROM user_locations LIMIT 0');
    await pool.query('SELECT 1 FROM location_history LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Fallback for unmigrated local test pools with DDL privileges
  }
  try {
    await pool.query(`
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
    `);
    checkedPools.add(pool);
  } catch {
    // Runtime role relies on 040 SQL migration
  }
}

export function cleanDisplayNameFromUsername(username: string): string {
  const base = (username.split('@')[0] ?? username).replace(/[._-]+/g, ' ').trim();
  if (!base) return username;
  return base.replace(/\b[a-z]/g, ch => ch.toUpperCase());
}

function dedupeParts(parts: Array<string | undefined | null>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of parts) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export async function reverseGeocodeCoordinates(
  latitude: number,
  longitude: number,
  fetchImpl: typeof fetch = fetch
): Promise<ReverseGeocodeResult> {
  const cacheKey = `${latitude.toFixed(4)},${longitude.toFixed(4)}`;
  const now = Date.now();
  const cached = geocodeCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.result;
  }

  // Primary: OpenStreetMap Nominatim structured address
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(
      latitude.toFixed(6)
    )}&lon=${encodeURIComponent(longitude.toFixed(6))}&zoom=18&addressdetails=1&accept-language=en`;
    const res = await fetchImpl(url, {
      headers: {
        'user-agent': 'VantagePersonalPlatform/1.0 (self-hosted personal assistant)',
        accept: 'application/json'
      },
      signal: AbortSignal.timeout(4_500)
    });
    if (res.ok) {
      const data = (await res.json()) as {
        name?: string;
        display_name?: string;
        address?: Record<string, string | undefined>;
      };
      const addr = data.address ?? {};
      const poi =
        data.name ||
        addr.amenity ||
        addr.building ||
        addr.shop ||
        addr.office ||
        addr.leisure ||
        addr.tourism;
      const road = addr.road || addr.pedestrian || addr.residential;
      const area =
        addr.neighbourhood ||
        addr.suburb ||
        addr.quarter ||
        addr.city_district ||
        addr.village ||
        addr.town ||
        '';
      const city = addr.city || addr.town || addr.municipality || addr.county || addr.state_district || '';
      const state = addr.state || '';

      const primaryParts = dedupeParts([
        poi && road && poi.toLowerCase() !== road.toLowerCase() ? `${poi}, ${road}` : poi || road,
        area,
        city,
        state
      ]);

      if (primaryParts.length > 0) {
        const result: ReverseGeocodeResult = {
          placeText: primaryParts.join(', '),
          areaText: area || road || poi || city,
          cityText: city || state
        };
        geocodeCache.set(cacheKey, { expiresAt: now + GEOCODE_CACHE_TTL_MS, result });
        return result;
      }
      if (typeof data.display_name === 'string' && data.display_name.trim()) {
        const shortDisplay = data.display_name
          .split(',')
          .map(s => s.trim())
          .filter(s => s && !/^\d{5,6}$/.test(s))
          .slice(0, 4)
          .join(', ');
        const result: ReverseGeocodeResult = {
          placeText: shortDisplay || data.display_name.trim(),
          areaText: area || city,
          cityText: city || state
        };
        geocodeCache.set(cacheKey, { expiresAt: now + GEOCODE_CACHE_TTL_MS, result });
        return result;
      }
    }
  } catch {
    // Fall through to secondary reverse geocoder
  }

  // Secondary fallback: BigDataCloud (no API key required)
  try {
    const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(
      latitude.toFixed(6)
    )}&longitude=${encodeURIComponent(longitude.toFixed(6))}&localityLanguage=en`;
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(4_000)
    });
    if (res.ok) {
      const data = (await res.json()) as {
        locality?: string;
        city?: string;
        principalSubdivision?: string;
        countryName?: string;
      };
      const parts = dedupeParts([data.locality, data.city, data.principalSubdivision]);
      if (parts.length > 0) {
        const result: ReverseGeocodeResult = {
          placeText: parts.join(', '),
          areaText: data.locality || data.city || '',
          cityText: data.city || data.principalSubdivision || ''
        };
        geocodeCache.set(cacheKey, { expiresAt: now + GEOCODE_CACHE_TTL_MS, result });
        return result;
      }
    }
  } catch {
    // Offline fallback below
  }

  return {
    placeText: `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`,
    areaText: '',
    cityText: ''
  };
}

export function formatRelativeAge(isoTimestamp: string, now = new Date()): string {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return 'unknown time';
  const diffSec = Math.max(0, Math.round((now.getTime() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins} ${mins === 1 ? 'minute' : 'minutes'} ago`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) {
    return remMins > 0
      ? `${hrs} ${hrs === 1 ? 'hour' : 'hours'} ${remMins} min ago`
      : `${hrs} ${hrs === 1 ? 'hour' : 'hours'} ago`;
  }
  const days = Math.floor(hrs / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

export function formatLocalTime(isoTimestamp: string, timeZone = 'Asia/Kolkata'): string {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(11, 16) + ' UTC';
  }
}

function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function mapRelationshipRow(row: Record<string, unknown>): LocationRelationship {
  return {
    id: String(row.id),
    ownerWorkspace: String(row.owner_workspace ?? ''),
    ownerUsername: String(row.owner_username ?? ''),
    ownerDisplayName: String(row.owner_display_name ?? ''),
    viewerWorkspace: String(row.viewer_workspace ?? ''),
    viewerUsername: String(row.viewer_username ?? ''),
    relationLabel: String(row.relation_label ?? ''),
    ownerAlias: String(row.owner_alias ?? ''),
    canViewLocation: Boolean(row.can_view_location),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? '')
  };
}

function mapLocationRow(row: Record<string, unknown>): StoredUserLocation {
  return {
    workspace: String(row.workspace ?? ''),
    owner: String(row.owner ?? ''),
    latitude: typeof row.latitude === 'number' && Number.isFinite(row.latitude) ? row.latitude : null,
    longitude: typeof row.longitude === 'number' && Number.isFinite(row.longitude) ? row.longitude : null,
    accuracyMeters:
      typeof row.accuracy_meters === 'number' && Number.isFinite(row.accuracy_meters) ? row.accuracy_meters : null,
    placeText: String(row.place_text ?? ''),
    areaText: String(row.area_text ?? ''),
    cityText: String(row.city_text ?? ''),
    source: String(row.source ?? 'miniapp'),
    timeZone: String(row.time_zone || 'Asia/Kolkata'),
    autoShareMiniapp: row.auto_share_miniapp !== false,
    locationUpdatedAt:
      row.location_updated_at instanceof Date
        ? row.location_updated_at.toISOString()
        : typeof row.location_updated_at === 'string' && row.location_updated_at
          ? row.location_updated_at
          : null
  };
}

export async function resolveRegisteredAccount(
  pool: Pool,
  identifierRaw: string
): Promise<{ workspace: string; username: string } | null> {
  const clean = identifierRaw.trim().toLowerCase();
  if (!clean) return null;

  const ownerRes = await pool
    .query<{ workspace: string; owner: string }>(
      `SELECT workspace, owner
         FROM personal_runtime_owner
        WHERE lower(owner) = $1
           OR lower(split_part(owner, '@', 1)) = $1
        LIMIT 2`,
      [clean]
    )
    .catch(() => ({ rows: [] as Array<{ workspace: string; owner: string }> }));

  if (ownerRes.rows.length === 1) {
    return { workspace: ownerRes.rows[0]!.workspace, username: ownerRes.rows[0]!.owner };
  }

  const devRes = await pool
    .query<{ workspace: string; username: string }>(
      `SELECT DISTINCT workspace, username
         FROM device_logins
        WHERE lower(username) = $1
           OR lower(split_part(username, '@', 1)) = $1
        LIMIT 2`,
      [clean]
    )
    .catch(() => ({ rows: [] as Array<{ workspace: string; username: string }> }));

  if (devRes.rows.length === 1) {
    return { workspace: devRes.rows[0]!.workspace, username: devRes.rows[0]!.username };
  }
  return null;
}

export async function upsertLocationRelationship(
  pool: Pool,
  ownerWorkspace: string,
  ownerUsername: string,
  input: {
    contactIdentifier: string;
    relationLabel: string;
    ownerDisplayName?: string | undefined;
    ownerAlias?: string | undefined;
    canViewLocation?: boolean | undefined;
  }
): Promise<{ relationship: LocationRelationship } | { problem: string }> {
  await ensureLocationTables(pool);
  const resolved = await resolveRegisteredAccount(pool, input.contactIdentifier);
  if (!resolved) {
    return {
      problem: `No Vantage account matched “${input.contactIdentifier.trim()}”. Enter their exact signed-in email or username.`
    };
  }
  if (
    resolved.workspace === ownerWorkspace &&
    resolved.username.toLowerCase() === ownerUsername.toLowerCase()
  ) {
    return { problem: 'Choose another person’s account rather than your own.' };
  }

  const relationLabel = input.relationLabel.trim().slice(0, 60) || 'Trusted contact';
  const ownerDisplayName =
    (input.ownerDisplayName?.trim() || cleanDisplayNameFromUsername(ownerUsername)).slice(0, 80);
  const ownerAlias = (input.ownerAlias?.trim() || '').slice(0, 60);
  const canView = input.canViewLocation !== undefined ? Boolean(input.canViewLocation) : true;

  const id = randomUUID();
  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO location_relationships
       (id, owner_workspace, owner_username, owner_display_name, viewer_workspace, viewer_username, relation_label, owner_alias, can_view_location, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), now())
     ON CONFLICT (owner_workspace, owner_username, viewer_workspace, viewer_username)
     DO UPDATE SET
       owner_display_name = EXCLUDED.owner_display_name,
       relation_label = EXCLUDED.relation_label,
       owner_alias = CASE WHEN EXCLUDED.owner_alias <> '' THEN EXCLUDED.owner_alias ELSE location_relationships.owner_alias END,
       can_view_location = EXCLUDED.can_view_location,
       updated_at = now()
     RETURNING *`,
    [
      id,
      ownerWorkspace,
      ownerUsername,
      ownerDisplayName,
      resolved.workspace,
      resolved.username,
      relationLabel,
      ownerAlias,
      canView
    ]
  );

  return { relationship: mapRelationshipRow(rows[0]!) };
}

export async function deleteLocationRelationship(
  pool: Pool,
  ownerWorkspace: string,
  ownerUsername: string,
  idOrContact: string
): Promise<boolean> {
  await ensureLocationTables(pool);
  const clean = idOrContact.trim();
  if (!clean) return false;
  if (/^[0-9a-f-]{36}$/i.test(clean)) {
    const { rowCount } = await pool.query(
      'DELETE FROM location_relationships WHERE id = $1 AND owner_workspace = $2 AND lower(owner_username) = lower($3)',
      [clean, ownerWorkspace, ownerUsername]
    );
    if ((rowCount ?? 0) > 0) return true;
  }
  const { rowCount } = await pool.query(
    `DELETE FROM location_relationships
      WHERE owner_workspace = $1
        AND lower(owner_username) = lower($2)
        AND (lower(viewer_username) = lower($3) OR lower(relation_label) = lower($3))`,
    [ownerWorkspace, ownerUsername, clean]
  );
  return (rowCount ?? 0) > 0;
}

export async function listLocationRelationships(
  pool: Pool,
  workspace: string,
  username: string
): Promise<{
  myLocation: StoredUserLocation | null;
  sharingWith: LocationRelationship[];
  sharedWithMe: Array<LocationRelationship & { latestPlaceText: string; locationUpdatedAt: string | null }>;
}> {
  await ensureLocationTables(pool);
  const [myLocRes, outRes, inRes] = await Promise.all([
    pool.query<Record<string, unknown>>(
      'SELECT * FROM user_locations WHERE workspace = $1 AND lower(owner) = lower($2) LIMIT 1',
      [workspace, username]
    ),
    pool.query<Record<string, unknown>>(
      `SELECT * FROM location_relationships
        WHERE owner_workspace = $1 AND lower(owner_username) = lower($2)
        ORDER BY created_at ASC`,
      [workspace, username]
    ),
    pool.query<Record<string, unknown>>(
      `SELECT lr.*, ul.place_text AS latest_place_text, ul.location_updated_at AS latest_loc_at
         FROM location_relationships lr
         LEFT JOIN user_locations ul
           ON ul.workspace = lr.owner_workspace AND lower(ul.owner) = lower(lr.owner_username)
        WHERE lr.viewer_workspace = $1
          AND lower(lr.viewer_username) = lower($2)
          AND lr.can_view_location = true
        ORDER BY lr.created_at ASC`,
      [workspace, username]
    )
  ]);

  return {
    myLocation: myLocRes.rows[0] ? mapLocationRow(myLocRes.rows[0]) : null,
    sharingWith: outRes.rows.map(mapRelationshipRow),
    sharedWithMe: inRes.rows.map(row => ({
      ...mapRelationshipRow(row),
      latestPlaceText: typeof row.latest_place_text === 'string' ? row.latest_place_text : '',
      locationUpdatedAt:
        row.latest_loc_at instanceof Date
          ? row.latest_loc_at.toISOString()
          : typeof row.latest_loc_at === 'string'
            ? row.latest_loc_at
            : null
    }))
  };
}

export async function saveLocationAutoSharePreference(
  pool: Pool,
  workspace: string,
  owner: string,
  autoShareMiniapp: boolean
): Promise<void> {
  await ensureLocationTables(pool);
  await pool.query(
    `INSERT INTO user_locations (workspace, owner, auto_share_miniapp, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (workspace, owner)
     DO UPDATE SET auto_share_miniapp = EXCLUDED.auto_share_miniapp, updated_at = now()`,
    [workspace, owner, autoShareMiniapp]
  );
}

const BREADCRUMB_MIN_MOVE_METERS = 150;
const BREADCRUMB_MAX_GAP_MS = 30 * 60 * 1000;
const STOP_RADIUS_METERS = 150;

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

async function appendLocationBreadcrumb(
  pool: Pool,
  workspace: string,
  owner: string,
  pt: {
    latitude: number;
    longitude: number;
    accuracyMeters: number | null;
    placeText: string;
    areaText: string;
    cityText: string;
    source: string;
  },
  timeZone: string,
  now: Date
): Promise<boolean> {
  const localDate = dateInZone(now.toISOString(), timeZone);
  const { rows } = await pool.query<{
    latitude: number;
    longitude: number;
    place_text: string;
    recorded_at: Date | string;
  }>(
    `SELECT latitude, longitude, place_text, recorded_at
       FROM location_history
      WHERE workspace = $1 AND lower(owner) = lower($2) AND local_date = $3
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [workspace, owner, localDate]
  );
  const last = rows[0];
  if (last) {
    const moved = haversineMeters(Number(last.latitude), Number(last.longitude), pt.latitude, pt.longitude);
    const elapsed = now.getTime() - new Date(last.recorded_at).getTime();
    const placeChanged = (last.place_text ?? '') !== pt.placeText;
    if (moved < BREADCRUMB_MIN_MOVE_METERS && !placeChanged && elapsed < BREADCRUMB_MAX_GAP_MS) return false;
  }
  await pool.query(
    `INSERT INTO location_history
       (id, workspace, owner, latitude, longitude, accuracy_meters, place_text, area_text, city_text, source, local_date, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)`,
    [
      randomUUID(),
      workspace,
      owner,
      pt.latitude,
      pt.longitude,
      pt.accuracyMeters,
      pt.placeText,
      pt.areaText,
      pt.cityText,
      pt.source,
      localDate,
      now.toISOString()
    ]
  );
  return true;
}

export type RoutePoint = {
  latitude: number;
  longitude: number;
  placeText: string;
  areaText: string;
  cityText: string;
  recordedAt: string;
};

export type RouteStop = {
  placeText: string;
  areaText: string;
  cityText: string;
  latitude: number;
  longitude: number;
  arrivedAt: string;
  departedAt: string;
  dwellMinutes: number;
  pointCount: number;
};

export type DailyRouteTimeline = {
  localDate: string;
  totalDistanceKm: number;
  stopCount: number;
  stops: RouteStop[];
  mapsRouteUrl: string | null;
  pointsCount: number;
};

export function buildDailyRouteTimeline(points: RoutePoint[], localDate = ''): DailyRouteTimeline {
  const sorted = points
    .filter(p => Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Number.isFinite(Date.parse(p.recordedAt)))
    .sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));

  let meters = 0;
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    meters += haversineMeters(a.latitude, a.longitude, b.latitude, b.longitude);
  }

  type Group = { pts: RoutePoint[] };
  const groups: Group[] = [];
  for (const p of sorted) {
    const g = groups[groups.length - 1];
    if (g) {
      const first = g.pts[0]!;
      const sameLabel = !!p.placeText && p.placeText === first.placeText;
      if (sameLabel || haversineMeters(first.latitude, first.longitude, p.latitude, p.longitude) <= STOP_RADIUS_METERS) {
        g.pts.push(p);
        continue;
      }
    }
    groups.push({ pts: [p] });
  }

  const stops: RouteStop[] = groups.map((g, idx) => {
    const first = g.pts[0]!;
    const last = g.pts[g.pts.length - 1]!;
    const nextStart = groups[idx + 1]?.pts[0];
    const arrivedMs = Date.parse(first.recordedAt);
    // A stop lasts until the next stop begins; the final stop ends at its last breadcrumb.
    const departedMs = nextStart ? Date.parse(nextStart.recordedAt) : Date.parse(last.recordedAt);
    return {
      placeText: first.placeText,
      areaText: first.areaText,
      cityText: first.cityText,
      latitude: first.latitude,
      longitude: first.longitude,
      arrivedAt: new Date(arrivedMs).toISOString(),
      departedAt: new Date(departedMs).toISOString(),
      dwellMinutes: Math.max(0, Math.round((departedMs - arrivedMs) / 60000)),
      pointCount: g.pts.length
    };
  });

  let mapsRouteUrl: string | null = null;
  if (stops.length >= 2) {
    const coords = stops.slice(0, 10).map(s => `${s.latitude.toFixed(6)},${s.longitude.toFixed(6)}`);
    const origin = coords[0]!;
    const destination = coords[coords.length - 1]!;
    const via = coords.slice(1, -1);
    mapsRouteUrl =
      `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}` +
      (via.length ? `&waypoints=${encodeURIComponent(via.join('|'))}` : '');
  } else if (stops.length === 1) {
    mapsRouteUrl = `https://www.google.com/maps/search/?api=1&query=${stops[0]!.latitude.toFixed(6)},${stops[0]!.longitude.toFixed(6)}`;
  }

  return {
    localDate,
    totalDistanceKm: Math.round((meters / 1000) * 100) / 100,
    stopCount: stops.length,
    stops,
    mapsRouteUrl,
    pointsCount: sorted.length
  };
}

export async function getDailyRouteTimeline(
  pool: Pool,
  workspace: string,
  owner: string,
  localDate: string,
  timeZone = 'Asia/Kolkata'
): Promise<DailyRouteTimeline> {
  await ensureLocationTables(pool);
  const tz = isValidTimeZone(timeZone) ? timeZone : 'Asia/Kolkata';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(localDate) ? localDate : dateInZone(new Date().toISOString(), tz);
  const { rows } = await pool
    .query<Record<string, unknown>>(
      `SELECT latitude, longitude, place_text, area_text, city_text, recorded_at
         FROM location_history
        WHERE workspace = $1 AND lower(owner) = lower($2) AND local_date = $3
        ORDER BY recorded_at ASC`,
      [workspace, owner, date]
    )
    .catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  return buildDailyRouteTimeline(
    rows.map(r => ({
      latitude: Number(r.latitude),
      longitude: Number(r.longitude),
      placeText: String(r.place_text ?? ''),
      areaText: String(r.area_text ?? ''),
      cityText: String(r.city_text ?? ''),
      recordedAt: new Date(r.recorded_at as string | Date).toISOString()
    })),
    date
  );
}

export async function recordUserLocation(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    latitude: number;
    longitude: number;
    accuracyMeters?: number | null | undefined;
    source?: string | undefined;
    timeZone?: string | undefined;
    syncReminderTimeZone?: boolean | undefined;
  },
  fetchImpl: typeof fetch = fetch,
  now = new Date()
): Promise<{ location: StoredUserLocation; notifiedViewers: number }> {
  await ensureLocationTables(pool);
  if (
    !Number.isFinite(input.latitude) ||
    !Number.isFinite(input.longitude) ||
    input.latitude < -90 ||
    input.latitude > 90 ||
    input.longitude < -180 ||
    input.longitude > 180
  ) {
    throw new Error('Invalid GPS coordinates');
  }

  const geo = await reverseGeocodeCoordinates(input.latitude, input.longitude, fetchImpl);
  const cleanTz = input.timeZone && isValidTimeZone(input.timeZone.trim()) ? input.timeZone.trim() : undefined;
  const source = (input.source?.trim() || 'miniapp').slice(0, 32);
  const acc =
    typeof input.accuracyMeters === 'number' && Number.isFinite(input.accuracyMeters) && input.accuracyMeters >= 0
      ? Math.round(input.accuracyMeters)
      : null;

  // Read any pending viewer pings before clearing them
  const priorRes = await pool
    .query<{ pending_ping_viewers: unknown; time_zone: string }>(
      'SELECT pending_ping_viewers, time_zone FROM user_locations WHERE workspace = $1 AND lower(owner) = lower($2) LIMIT 1',
      [workspace, owner]
    )
    .catch(() => ({ rows: [] as Array<{ pending_ping_viewers: unknown; time_zone: string }> }));

  const effectiveTz = cleanTz || priorRes.rows[0]?.time_zone || 'Asia/Kolkata';

  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO user_locations
       (workspace, owner, latitude, longitude, accuracy_meters, place_text, area_text, city_text, source, time_zone, pending_ping_viewers, location_updated_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '[]'::jsonb, $11::timestamptz, now())
     ON CONFLICT (workspace, owner)
     DO UPDATE SET
       latitude = EXCLUDED.latitude,
       longitude = EXCLUDED.longitude,
       accuracy_meters = EXCLUDED.accuracy_meters,
       place_text = EXCLUDED.place_text,
       area_text = EXCLUDED.area_text,
       city_text = EXCLUDED.city_text,
       source = EXCLUDED.source,
       time_zone = EXCLUDED.time_zone,
       pending_ping_viewers = '[]'::jsonb,
       location_updated_at = EXCLUDED.location_updated_at,
       updated_at = now()
     RETURNING *`,
    [
      workspace,
      owner,
      input.latitude,
      input.longitude,
      acc,
      geo.placeText,
      geo.areaText,
      geo.cityText,
      source,
      effectiveTz,
      now.toISOString()
    ]
  );

  await appendLocationBreadcrumb(
    pool,
    workspace,
    owner,
    {
      latitude: input.latitude,
      longitude: input.longitude,
      accuracyMeters: acc,
      placeText: geo.placeText,
      areaText: geo.areaText,
      cityText: geo.cityText,
      source
    },
    effectiveTz,
    now
  ).catch(() => null);

  if (cleanTz && input.syncReminderTimeZone !== false) {
    await saveNotificationPreferences(pool, workspace, owner, { timeZone: cleanTz }).catch(() => null);
  }

  // Fulfill any recent location_ping requests (<45 min old) from authorized viewers automatically!
  const rawViewers = Array.isArray(priorRes.rows[0]?.pending_ping_viewers)
    ? (priorRes.rows[0]!.pending_ping_viewers as PendingPingViewer[])
    : [];
  let notifiedViewers = 0;
  const seenViewers = new Set<string>();

  for (const v of rawViewers) {
    if (!v || typeof v.viewerWorkspace !== 'string' || typeof v.viewerUsername !== 'string') continue;
    const reqMs = Date.parse(String(v.requestedAt ?? ''));
    if (!Number.isFinite(reqMs) || now.getTime() - reqMs > 45 * 60_000) continue;
    const vKey = `${v.viewerWorkspace}:${v.viewerUsername.toLowerCase()}`;
    if (seenViewers.has(vKey)) continue;
    seenViewers.add(vKey);

    // Double-check the relationship is still active before sending
    const relCheck = await pool.query<{ owner_display_name: string }>(
      `SELECT owner_display_name
         FROM location_relationships
        WHERE owner_workspace = $1
          AND lower(owner_username) = lower($2)
          AND viewer_workspace = $3
          AND lower(viewer_username) = lower($4)
          AND can_view_location = true
        LIMIT 1`,
      [workspace, owner, v.viewerWorkspace, v.viewerUsername]
    );
    if (!relCheck.rows[0]) continue;
    const displayName = relCheck.rows[0].owner_display_name || cleanDisplayNameFromUsername(owner);
    const timeStr = formatLocalTime(now.toISOString(), effectiveTz);

    await dispatchNotificationToChannels(
      pool,
      v.viewerWorkspace,
      v.viewerUsername,
      {
        kind: 'notice',
        title: `Live Location Update — ${displayName}`,
        body: `${displayName} is currently near ${geo.placeText} (updated just now${timeStr ? ` at ${timeStr}` : ''}).`
      },
      null,
      fetchImpl
    ).catch(() => null);
    notifiedViewers += 1;
  }

  return { location: mapLocationRow(rows[0]!), notifiedViewers };
}

export async function querySharedLocation(
  pool: Pool,
  viewerWorkspace: string,
  viewerUsername: string,
  personQuery?: string,
  now = new Date(),
  fetchImpl: typeof fetch = fetch
): Promise<{
  summary: string;
  matches: Array<{
    person: string;
    relationLabel: string;
    placeText: string;
    ageText: string;
    localTime: string;
    pingSent: boolean;
  }>;
}> {
  await ensureLocationTables(pool);
  const q = (personQuery ?? '').trim().toLowerCase();

  // Check if asking about self explicitly ("where am i", "my location")
  if (q === 'me' || q === 'myself' || q === 'self' || q === 'my location') {
    const selfRes = await pool.query<Record<string, unknown>>(
      'SELECT * FROM user_locations WHERE workspace = $1 AND lower(owner) = lower($2) LIMIT 1',
      [viewerWorkspace, viewerUsername]
    );
    const loc = selfRes.rows[0] ? mapLocationRow(selfRes.rows[0]) : null;
    if (!loc || !loc.placeText || !loc.locationUpdatedAt) {
      return {
        summary: 'Your location has not been recorded yet. Open the Mini App or tap Share Location to update your GPS.',
        matches: []
      };
    }
    const ageText = formatRelativeAge(loc.locationUpdatedAt, now);
    const localTime = formatLocalTime(loc.locationUpdatedAt, loc.timeZone);
    return {
      summary: `Your latest recorded location is near ${loc.placeText} (updated ${ageText}${localTime ? ` at ${localTime}` : ''}).`,
      matches: [
        {
          person: cleanDisplayNameFromUsername(viewerUsername),
          relationLabel: 'Self',
          placeText: loc.placeText,
          ageText,
          localTime,
          pingSent: false
        }
      ]
    };
  }

  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT lr.*,
            ul.place_text,
            ul.area_text,
            ul.city_text,
            ul.time_zone,
            ul.location_updated_at,
            ul.last_ping_at,
            ul.pending_ping_viewers
       FROM location_relationships lr
       LEFT JOIN user_locations ul
         ON ul.workspace = lr.owner_workspace AND lower(ul.owner) = lower(lr.owner_username)
      WHERE lr.viewer_workspace = $1
        AND lower(lr.viewer_username) = lower($2)
        AND lr.can_view_location = true
      ORDER BY lr.created_at ASC`,
    [viewerWorkspace, viewerUsername]
  );

  if (!rows.length) {
    return {
      summary:
        'No one has shared their live location with your account yet. Ask them to open Vantage (or the connected messaging Mini App → Location) and add your account under Trusted Relationships.',
      matches: []
    };
  }

  const filtered = q
    ? rows.filter(row => {
        const candidates = [
          String(row.owner_display_name ?? ''),
          String(row.owner_username ?? ''),
          String(row.owner_alias ?? ''),
          String(row.relation_label ?? '')
        ]
          .map(s => s.toLowerCase())
          .filter(Boolean);
        return candidates.some(c => c.includes(q) || q.includes(c));
      })
    : rows;

  const targetRows = filtered.length > 0 ? filtered : rows.length === 1 ? rows : [];
  if (!targetRows.length) {
    const available = rows
      .map(r => String(r.owner_display_name || cleanDisplayNameFromUsername(String(r.owner_username ?? ''))))
      .join(', ');
    return {
      summary: `No shared location matched “${personQuery}”. People currently sharing location with you: ${available}.`,
      matches: []
    };
  }

  const matches: Array<{
    person: string;
    relationLabel: string;
    placeText: string;
    ageText: string;
    localTime: string;
    pingSent: boolean;
  }> = [];
  const summaryLines: string[] = [];

  for (const row of targetRows) {
    const ownerWs = String(row.owner_workspace);
    const ownerUser = String(row.owner_username);
    const aliasRaw = typeof row.owner_alias === 'string' ? row.owner_alias.trim() : '';
    const displayName = String(aliasRaw || row.owner_display_name || cleanDisplayNameFromUsername(ownerUser));
    const relationLabel = String(row.relation_label || 'Trusted contact');
    const placeText = typeof row.place_text === 'string' ? row.place_text.trim() : '';
    const tz = typeof row.time_zone === 'string' && row.time_zone ? row.time_zone : 'Asia/Kolkata';
    const updatedIso =
      row.location_updated_at instanceof Date
        ? row.location_updated_at.toISOString()
        : typeof row.location_updated_at === 'string' && row.location_updated_at
          ? row.location_updated_at
          : null;

    const ageMs = updatedIso ? now.getTime() - Date.parse(updatedIso) : Number.POSITIVE_INFINITY;
    const isStaleOrMissing = !placeText || !updatedIso || !Number.isFinite(ageMs) || ageMs > STALE_LOCATION_MS;

    let pingSent = false;
    if (isStaleOrMissing) {
      const lastPingIso =
        row.last_ping_at instanceof Date
          ? row.last_ping_at.toISOString()
          : typeof row.last_ping_at === 'string'
            ? row.last_ping_at
            : null;
      const sinceLastPing = lastPingIso ? now.getTime() - Date.parse(lastPingIso) : Number.POSITIVE_INFINITY;

      const prevQueue: PendingPingViewer[] = Array.isArray(row.pending_ping_viewers)
        ? (row.pending_ping_viewers as PendingPingViewer[])
        : [];
      const nextQueue: PendingPingViewer[] = [
        ...prevQueue.filter(
          item =>
            !(
              item.viewerWorkspace === viewerWorkspace &&
              item.viewerUsername.toLowerCase() === viewerUsername.toLowerCase()
            )
        ),
        {
          viewerWorkspace,
          viewerUsername,
          requestedAt: now.toISOString()
        }
      ].slice(-8);

      await pool.query(
        `INSERT INTO user_locations (workspace, owner, last_ping_at, pending_ping_viewers, updated_at)
         VALUES ($1, $2, $3::timestamptz, $4::jsonb, now())
         ON CONFLICT (workspace, owner)
         DO UPDATE SET
           last_ping_at = CASE WHEN $5 THEN EXCLUDED.last_ping_at ELSE user_locations.last_ping_at END,
           pending_ping_viewers = EXCLUDED.pending_ping_viewers,
           updated_at = now()`,
        [ownerWs, ownerUser, now.toISOString(), JSON.stringify(nextQueue), sinceLastPing > PING_COOLDOWN_MS]
      );

      if (sinceLastPing > PING_COOLDOWN_MS) {
        const viewerDisplay = relationLabel || cleanDisplayNameFromUsername(viewerUsername);
        await dispatchNotificationToChannels(
          pool,
          ownerWs,
          ownerUser,
          {
            kind: 'location_ping',
            title: `${viewerDisplay} asked where you are`,
            body: `Tap Refresh Location below to send ${viewerDisplay} your current location in text form.`
          },
          null,
          fetchImpl
        ).catch(() => null);
        pingSent = true;
      }
    }

    if (!placeText || !updatedIso) {
      summaryLines.push(
        `${displayName} has shared location access with you, but their phone has not recorded its first GPS reading yet.${
          pingSent
            ? ` Sent a quick check-in ping to ${displayName} so you will receive a text update as soon as they tap Refresh Location.`
            : ''
        }`
      );
      matches.push({
        person: displayName,
        relationLabel,
        placeText: '',
        ageText: 'not recorded yet',
        localTime: '',
        pingSent
      });
      continue;
    }

    const ageText = formatRelativeAge(updatedIso, now);
    const localTime = formatLocalTime(updatedIso, tz);
    summaryLines.push(
      `${displayName} is near ${placeText} (last updated ${ageText}${localTime ? ` at ${localTime}` : ''}).${
        pingSent
          ? ` Because that reading is over 30 minutes old, I also sent ${displayName} a quick refresh ping so an updated text location will arrive shortly.`
          : ''
      }`
    );
    matches.push({
      person: displayName,
      relationLabel,
      placeText,
      ageText,
      localTime,
      pingSent
    });
  }

  return {
    summary:
      summaryLines.join('\n') +
      `\nIMPORTANT: The viewer (${cleanDisplayNameFromUsername(viewerUsername)}) is asking about ANOTHER person (${matches.map(m => m.person).join(', ')}). Always answer in the THIRD PERSON using their name (e.g. "${matches[0]?.person ?? 'They'} is near …"), NEVER say "You are near …".`,
    matches
  };
}
