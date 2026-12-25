import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { reverseGeocodeCoordinates } from './location-sharing.js';
import { dispatchNotificationToChannels } from './reminder-notifications.js';

/**
 * Generic Journey, Field-Shoot & Odometer Maintenance Logbook with:
 * - Interactive Google Maps Route Directions, Embed Map URLs & Haversine distance
 * - Google Photos Integration (Shared Album Auto-Sync, Google Photos Picker API sessions, & EXIF GPS/Timestamp Auto-Linker)
 * - Cumulative Odometer / Counter Maintenance Interval Watchdogs with proactive alerts.
 * Code knows coordinates, EXIF binary tags, media URLs, and odometer intervals; data knows subjects.
 */

export type JourneyMediaItem = {
  id: string;
  kind: 'photo' | 'video';
  thumbnailUrl: string;
  viewUrl: string;
  caption?: string | undefined;
  capturedAt?: string | undefined;
  latitude?: number | null | undefined;
  longitude?: number | null | undefined;
  source: 'google_photos_album' | 'google_photos_picker' | 'exif_upload' | 'manual';
};

export type JourneyStop = {
  id: string;
  journeyId: string;
  title: string;
  notes: string;
  shotTags: string[];
  latitude: number | null;
  longitude: number | null;
  placeText: string;
  googleMapsPinUrl: string | null;
  googleMapsEmbedUrl: string | null;
  odometerKm: number | null;
  expenseAmount: number | null;
  mediaItems: JourneyMediaItem[];
  recordedAt: string;
};

export type JourneyLog = {
  id: string;
  title: string;
  assetName: string;
  status: 'active' | 'completed';
  startOdometerKm: number | null;
  endOdometerKm: number | null;
  distanceKm: number;
  googlePhotosAlbumUrl: string | null;
  linkedMedia: JourneyMediaItem[];
  googleMapsRouteUrl: string | null;
  googleMapsEmbedUrl: string | null;
  notes: string;
  startedAt: string;
  endedAt: string | null;
  stops: JourneyStop[];
};

export type OdometerWatchdog = {
  id: string;
  assetName: string;
  serviceLabel: string;
  intervalKm: number;
  lastServiceKm: number;
  currentKm: number;
  nextDueKm: number;
  remainingKm: number;
  warnWithinKm: number;
  status: 'ok' | 'due_soon' | 'overdue';
  enabled: boolean;
};

const ALLOWED_GOOGLE_PHOTOS_HOSTS = new Set([
  'photos.app.goo.gl',
  'photos.google.com',
  'lh3.googleusercontent.com'
]);

const checkedPools = new WeakSet<Pool>();

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export async function ensureJourneyTables(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM journey_logs LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Fallback for local test pools
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS journey_logs (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        title text NOT NULL,
        asset_name text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
        start_odometer_km numeric,
        end_odometer_km numeric,
        google_photos_album_url text,
        linked_media jsonb NOT NULL DEFAULT '[]'::jsonb,
        notes text NOT NULL DEFAULT '',
        started_at timestamptz NOT NULL DEFAULT now(),
        ended_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS journey_stops (
        id uuid PRIMARY KEY,
        journey_id uuid NOT NULL REFERENCES journey_logs(id) ON DELETE CASCADE,
        workspace text NOT NULL,
        owner text NOT NULL,
        title text NOT NULL DEFAULT '',
        notes text NOT NULL DEFAULT '',
        shot_tags text[] NOT NULL DEFAULT ARRAY[]::text[],
        latitude double precision,
        longitude double precision,
        place_text text NOT NULL DEFAULT '',
        odometer_km numeric,
        expense_amount numeric,
        media_items jsonb NOT NULL DEFAULT '[]'::jsonb,
        recorded_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS odometer_watchdogs (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        asset_name text NOT NULL,
        service_label text NOT NULL,
        interval_km numeric NOT NULL,
        last_service_km numeric NOT NULL DEFAULT 0,
        current_km numeric NOT NULL DEFAULT 0,
        warn_within_km numeric NOT NULL DEFAULT 150,
        last_alerted_due_km numeric,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    checkedPools.add(pool);
  } catch {
    // Relies on 044 migration
  }
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function buildGoogleMapsPinUrl(lat: number, lon: number): string {
  return `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lon.toFixed(6)}`;
}

export function buildGoogleMapsEmbedUrl(lat: number, lon: number, zoom = 13): string {
  return `https://maps.google.com/maps?q=${lat.toFixed(6)},${lon.toFixed(6)}&z=${zoom}&output=embed`;
}

export function buildGoogleMapsRouteUrl(
  coords: ReadonlyArray<{ latitude: number; longitude: number }>
): string | null {
  if (!coords.length) return null;
  if (coords.length === 1) {
    return buildGoogleMapsPinUrl(coords[0]!.latitude, coords[0]!.longitude);
  }
  const first = coords[0]!;
  const last = coords[coords.length - 1]!;
  const origin = `${first.latitude.toFixed(6)},${first.longitude.toFixed(6)}`;
  const dest = `${last.latitude.toFixed(6)},${last.longitude.toFixed(6)}`;
  const mid = coords.slice(1, -1).slice(0, 9);
  const wp = mid.length
    ? `&waypoints=${encodeURIComponent(mid.map(p => `${p.latitude.toFixed(6)},${p.longitude.toFixed(6)}`).join('|'))}`
    : '';
  return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(dest)}${wp}&travelmode=driving`;
}

// ---------------------------------------------------------------------------
// Pure-TypeScript Binary JPEG EXIF GPS & Capture Timestamp Extractor
// ---------------------------------------------------------------------------

export function extractJpegExifMetadata(buf: Buffer): {
  latitude: number | null;
  longitude: number | null;
  capturedAt: string | null;
} {
  if (buf.length < 16 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return { latitude: null, longitude: null, capturedAt: null };
  }

  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1]!;
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > buf.length) break;

    if (marker === 0xe1 && segLen >= 14 && buf.toString('ascii', offset + 4, offset + 10) === 'Exif\0\0') {
      const tiffStart = offset + 10;
      const byteOrder = buf.toString('ascii', tiffStart, tiffStart + 2);
      const le = byteOrder === 'II';
      if (!le && byteOrder !== 'MM') return { latitude: null, longitude: null, capturedAt: null };

      const u16 = (pos: number) => (le ? buf.readUInt16LE(pos) : buf.readUInt16BE(pos));
      const u32 = (pos: number) => (le ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos));
      const readRational = (pos: number): number | null => {
        if (pos + 8 > buf.length) return null;
        const num = u32(pos);
        const den = u32(pos + 4);
        return den === 0 ? null : num / den;
      };
      const readAscii = (valOffset: number, count: number): string => {
        if (valOffset < 0 || valOffset + count > buf.length) return '';
        return buf.toString('ascii', valOffset, valOffset + count).replace(/\0+$/, '').trim();
      };

      const firstIfdRel = u32(tiffStart + 4);
      const ifd0 = tiffStart + firstIfdRel;
      if (ifd0 + 2 > buf.length) break;

      let exifIfdOffset = 0;
      let gpsIfdOffset = 0;
      let capturedAt: string | null = null;

      const scanIfd = (ifdPos: number, cb: (tag: number, type: number, count: number, valuePos: number) => void) => {
        if (ifdPos + 2 > buf.length) return;
        const entries = u16(ifdPos);
        for (let i = 0; i < entries && ifdPos + 2 + (i + 1) * 12 <= buf.length; i += 1) {
          const ePos = ifdPos + 2 + i * 12;
          const tag = u16(ePos);
          const type = u16(ePos + 2);
          const count = u32(ePos + 4);
          const typeWidth = type === 1 || type === 2 || type === 7 ? 1 : type === 3 ? 2 : type === 4 ? 4 : type === 5 ? 8 : 1;
          const totalBytes = count * typeWidth;
          const valPos = totalBytes <= 4 ? ePos + 8 : tiffStart + u32(ePos + 8);
          cb(tag, type, count, valPos);
        }
      };

      scanIfd(ifd0, (tag, _type, count, valPos) => {
        if (tag === 0x8769) exifIfdOffset = tiffStart + u32(valPos);
        else if (tag === 0x8825) gpsIfdOffset = tiffStart + u32(valPos);
        else if (tag === 0x0132 && !capturedAt) {
          const dt = readAscii(valPos, count);
          if (/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}/.test(dt)) {
            capturedAt = `${dt.slice(0, 10).replace(/:/g, '-')}T${dt.slice(11, 19)}Z`;
          }
        }
      });

      if (exifIfdOffset > tiffStart) {
        scanIfd(exifIfdOffset, (tag, _type, count, valPos) => {
          if (tag === 0x9003 || tag === 0x9004) {
            const dt = readAscii(valPos, count);
            if (/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}/.test(dt)) {
              capturedAt = `${dt.slice(0, 10).replace(/:/g, '-')}T${dt.slice(11, 19)}Z`;
            }
          }
        });
      }

      let latitude: number | null = null;
      let longitude: number | null = null;
      if (gpsIfdOffset > tiffStart) {
        let latRef = 'N';
        let lonRef = 'E';
        let latVals: number[] = [];
        let lonVals: number[] = [];
        scanIfd(gpsIfdOffset, (tag, _type, count, valPos) => {
          if (tag === 1) latRef = readAscii(valPos, count).toUpperCase() || 'N';
          else if (tag === 3) lonRef = readAscii(valPos, count).toUpperCase() || 'E';
          else if (tag === 2 && count >= 3) {
            const d = readRational(valPos);
            const m = readRational(valPos + 8);
            const s = readRational(valPos + 16);
            if (d !== null && m !== null && s !== null) latVals = [d, m, s];
          } else if (tag === 4 && count >= 3) {
            const d = readRational(valPos);
            const m = readRational(valPos + 8);
            const s = readRational(valPos + 16);
            if (d !== null && m !== null && s !== null) lonVals = [d, m, s];
          }
        });
        if (latVals.length === 3 && lonVals.length === 3) {
          const rawLat = latVals[0]! + latVals[1]! / 60 + latVals[2]! / 3600;
          const rawLon = lonVals[0]! + lonVals[1]! / 60 + lonVals[2]! / 3600;
          if (Number.isFinite(rawLat) && Number.isFinite(rawLon) && (rawLat !== 0 || rawLon !== 0)) {
            latitude = round2(rawLat * 1e6) / 1e6 * (latRef === 'S' ? -1 : 1);
            longitude = round2(rawLon * 1e6) / 1e6 * (lonRef === 'W' ? -1 : 1);
          }
        }
      }

      return { latitude, longitude, capturedAt };
    }

    offset += 2 + segLen;
  }

  return { latitude: null, longitude: null, capturedAt: null };
}

// ---------------------------------------------------------------------------
// Google Photos Shared Album Auto-Sync & Picker Session Integration
// ---------------------------------------------------------------------------

export function validateGooglePhotosAlbumUrl(rawUrl: string): string {
  const clean = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('Invalid Google Photos album link');
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_GOOGLE_PHOTOS_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Only https://photos.app.goo.gl or https://photos.google.com album links are permitted');
  }
  return parsed.toString();
}

/**
 * Fetches a shared Google Photos album URL (strictly allowlisted HTTPS) and extracts
 * backed-up photo/video thumbnails + direct Google Photos links so trip media auto-links!
 */
export async function extractGooglePhotosSharedAlbumMedia(
  albumUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ albumTitle: string; media: JourneyMediaItem[] }> {
  const validUrl = validateGooglePhotosAlbumUrl(albumUrl);
  const res = await fetchImpl(validUrl, {
    method: 'GET',
    redirect: 'follow',
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; VantageJourneyAlbumSync/1.0)',
      accept: 'text/html'
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) {
    throw new Error(`Google Photos album returned HTTP ${res.status}`);
  }
  const finalHost = new URL(res.url || validUrl).hostname.toLowerCase();
  if (!ALLOWED_GOOGLE_PHOTOS_HOSTS.has(finalHost)) {
    throw new Error('Unexpected redirect outside Google Photos domain');
  }

  const html = await res.text();
  const titleMatch = /<meta\s+property="og:title"\s+content="([^"]+)"/i.exec(html);
  const albumTitle = titleMatch ? titleMatch[1]!.trim() : 'Google Photos Album';

  // Extract unique Google Photos content CDN base URLs (https://lh3.googleusercontent.com/pw/...)
  const regex = /https:\/\/lh3\.googleusercontent\.com\/(?:pw\/)?[A-Za-z0-9_-]{28,}/g;
  const matches = html.match(regex) ?? [];
  const uniqueBases = [...new Set(matches)].slice(0, 36);

  const media: JourneyMediaItem[] = uniqueBases.map((base, idx) => ({
    id: `gp_${idx}_${base.slice(-10)}`,
    kind: 'photo',
    thumbnailUrl: `${base}=w640-h480-no`,
    viewUrl: res.url || validUrl,
    caption: `${albumTitle} #${idx + 1}`,
    source: 'google_photos_album'
  }));

  return { albumTitle, media };
}

/** Official Google Photos Picker API session creator when user supplies a Google OAuth token with photospicker.mediaitems.readonly. */
export async function createGooglePhotosPickerSession(
  googleAccessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ sessionId: string; pickerUri: string }> {
  const res = await fetchImpl('https://photospicker.googleapis.com/v1/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${googleAccessToken.trim()}`,
      'content-type': 'application/json'
    },
    body: '{}',
    signal: AbortSignal.timeout(8_000)
  });
  if (!res.ok) {
    throw new Error(`Google Photos Picker API HTTP ${res.status}`);
  }
  const data = (await res.json()) as { id?: string; pickerUri?: string };
  if (!data.id || !data.pickerUri) {
    throw new Error('Invalid Google Photos Picker session response');
  }
  return { sessionId: data.id, pickerUri: data.pickerUri };
}

function mapStopRow(row: Record<string, unknown>): JourneyStop {
  const lat = row.latitude != null ? Number(row.latitude) : null;
  const lon = row.longitude != null ? Number(row.longitude) : null;
  const hasCoords = lat !== null && lon !== null && Number.isFinite(lat) && Number.isFinite(lon);
  return {
    id: String(row.id),
    journeyId: String(row.journey_id),
    title: String(row.title ?? ''),
    notes: String(row.notes ?? ''),
    shotTags: Array.isArray(row.shot_tags) ? (row.shot_tags as unknown[]).map(String) : [],
    latitude: hasCoords ? lat : null,
    longitude: hasCoords ? lon : null,
    placeText: String(row.place_text ?? ''),
    googleMapsPinUrl: hasCoords ? buildGoogleMapsPinUrl(lat!, lon!) : null,
    googleMapsEmbedUrl: hasCoords ? buildGoogleMapsEmbedUrl(lat!, lon!, 14) : null,
    odometerKm: row.odometer_km != null ? Number(row.odometer_km) : null,
    expenseAmount: row.expense_amount != null ? Number(row.expense_amount) : null,
    mediaItems: Array.isArray(row.media_items) ? (row.media_items as JourneyMediaItem[]) : [],
    recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at ?? '')
  };
}

function assembleJourney(row: Record<string, unknown>, stops: JourneyStop[]): JourneyLog {
  const startOdo = row.start_odometer_km != null ? Number(row.start_odometer_km) : null;
  const endOdo = row.end_odometer_km != null ? Number(row.end_odometer_km) : null;
  const coords = stops
    .filter((s): s is JourneyStop & { latitude: number; longitude: number } => s.latitude !== null && s.longitude !== null)
    .map(s => ({ latitude: s.latitude, longitude: s.longitude }));

  let gpsDist = 0;
  for (let i = 1; i < coords.length; i += 1) {
    gpsDist += haversineKm(
      coords[i - 1]!.latitude,
      coords[i - 1]!.longitude,
      coords[i]!.latitude,
      coords[i]!.longitude
    );
  }
  const odoValues = [startOdo, ...stops.map(s => s.odometerKm), endOdo].filter(
    (v): v is number => v !== null && Number.isFinite(v)
  );
  const odoSpan = odoValues.length >= 2 ? Math.max(...odoValues) - Math.min(...odoValues) : 0;
  const distanceKm = round2(odoSpan > 0 ? odoSpan : gpsDist);

  const lastCoord = coords[coords.length - 1];
  return {
    id: String(row.id),
    title: String(row.title ?? ''),
    assetName: String(row.asset_name ?? ''),
    status: row.status === 'completed' ? 'completed' : 'active',
    startOdometerKm: startOdo,
    endOdometerKm: endOdo,
    distanceKm,
    googlePhotosAlbumUrl:
      typeof row.google_photos_album_url === 'string' && row.google_photos_album_url
        ? row.google_photos_album_url
        : null,
    linkedMedia: Array.isArray(row.linked_media) ? (row.linked_media as JourneyMediaItem[]) : [],
    googleMapsRouteUrl: buildGoogleMapsRouteUrl(coords),
    googleMapsEmbedUrl: lastCoord ? buildGoogleMapsEmbedUrl(lastCoord.latitude, lastCoord.longitude, 12) : null,
    notes: String(row.notes ?? ''),
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at ?? ''),
    endedAt:
      row.ended_at instanceof Date
        ? row.ended_at.toISOString()
        : typeof row.ended_at === 'string'
          ? row.ended_at
          : null,
    stops
  };
}

export async function listJourneysAndWatchdogs(
  pool: Pool,
  workspace: string,
  owner: string
): Promise<{
  activeJourney: JourneyLog | null;
  recentJourneys: JourneyLog[];
  watchdogs: OdometerWatchdog[];
}> {
  await ensureJourneyTables(pool);
  const [jRes, wRes] = await Promise.all([
    pool.query<Record<string, unknown>>(
      `SELECT * FROM journey_logs
        WHERE workspace = $1 AND lower(owner) = lower($2)
        ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, started_at DESC
        LIMIT 12`,
      [workspace, owner]
    ),
    pool.query<Record<string, unknown>>(
      `SELECT * FROM odometer_watchdogs
        WHERE workspace = $1 AND lower(owner) = lower($2)
        ORDER BY created_at ASC`,
      [workspace, owner]
    )
  ]);

  const jIds = jRes.rows.map(r => String(r.id));
  const stopsByJourney = new Map<string, JourneyStop[]>();
  if (jIds.length > 0) {
    const sRes = await pool.query<Record<string, unknown>>(
      `SELECT * FROM journey_stops
        WHERE workspace = $1 AND journey_id = ANY($2::uuid[])
        ORDER BY recorded_at ASC`,
      [workspace, jIds]
    );
    for (const sr of sRes.rows) {
      const mapped = mapStopRow(sr);
      const list = stopsByJourney.get(mapped.journeyId);
      if (list) list.push(mapped);
      else stopsByJourney.set(mapped.journeyId, [mapped]);
    }
  }

  const journeys = jRes.rows.map(r => assembleJourney(r, stopsByJourney.get(String(r.id)) ?? []));
  const activeJourney = journeys.find(j => j.status === 'active') ?? null;

  const watchdogs: OdometerWatchdog[] = wRes.rows.map(r => {
    const interval = Math.max(1, Number(r.interval_km ?? 500));
    const lastKm = Number(r.last_service_km ?? 0);
    const curKm = Number(r.current_km ?? 0);
    const warnKm = Number(r.warn_within_km ?? 150);
    const nextDueKm = round2(lastKm + interval);
    const remainingKm = round2(nextDueKm - curKm);
    const status: OdometerWatchdog['status'] =
      remainingKm <= 0 ? 'overdue' : remainingKm <= warnKm ? 'due_soon' : 'ok';
    return {
      id: String(r.id),
      assetName: String(r.asset_name ?? ''),
      serviceLabel: String(r.service_label ?? ''),
      intervalKm: interval,
      lastServiceKm: lastKm,
      currentKm: curKm,
      nextDueKm,
      remainingKm,
      warnWithinKm: warnKm,
      status,
      enabled: r.enabled !== false
    };
  });

  return {
    activeJourney,
    recentJourneys: journeys,
    watchdogs
  };
}

export async function startOrUpdateJourney(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    id?: string | undefined;
    title: string;
    assetName?: string | undefined;
    startOdometerKm?: number | null | undefined;
    endOdometerKm?: number | null | undefined;
    googlePhotosAlbumUrl?: string | null | undefined;
    status?: 'active' | 'completed' | undefined;
    notes?: string | undefined;
  },
  fetchImpl: typeof fetch = fetch
): Promise<JourneyLog> {
  await ensureJourneyTables(pool);
  let linkedMedia: JourneyMediaItem[] | undefined;
  let cleanAlbumUrl: string | null = null;

  if (input.googlePhotosAlbumUrl && input.googlePhotosAlbumUrl.trim()) {
    cleanAlbumUrl = validateGooglePhotosAlbumUrl(input.googlePhotosAlbumUrl);
    const synced = await extractGooglePhotosSharedAlbumMedia(cleanAlbumUrl, fetchImpl).catch(() => null);
    if (synced && synced.media.length > 0) {
      linkedMedia = synced.media;
    }
  }

  let row: Record<string, unknown>;
  if (input.id) {
    const { rows } = await pool.query<Record<string, unknown>>(
      `UPDATE journey_logs
          SET title = $4,
              asset_name = COALESCE($5, asset_name),
              start_odometer_km = COALESCE($6, start_odometer_km),
              end_odometer_km = COALESCE($7, end_odometer_km),
              google_photos_album_url = COALESCE($8, google_photos_album_url),
              linked_media = COALESCE($9::jsonb, linked_media),
              status = COALESCE($10, status),
              ended_at = CASE WHEN $10 = 'completed' THEN COALESCE(ended_at, now()) ELSE ended_at END,
              notes = COALESCE($11, notes),
              updated_at = now()
        WHERE id = $1 AND workspace = $2 AND lower(owner) = lower($3)
        RETURNING *`,
      [
        input.id,
        workspace,
        owner,
        input.title.trim().slice(0, 160),
        input.assetName !== undefined ? input.assetName.trim().slice(0, 100) : null,
        input.startOdometerKm ?? null,
        input.endOdometerKm ?? null,
        cleanAlbumUrl,
        linkedMedia ? JSON.stringify(linkedMedia) : null,
        input.status ?? null,
        input.notes !== undefined ? input.notes.slice(0, 1000) : null
      ]
    );
    if (!rows[0]) throw new Error('Journey not found');
    row = rows[0];
  } else {
    const id = randomUUID();
    const { rows } = await pool.query<Record<string, unknown>>(
      `INSERT INTO journey_logs
         (id, workspace, owner, title, asset_name, status, start_odometer_km, end_odometer_km, google_photos_album_url, linked_media, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
       RETURNING *`,
      [
        id,
        workspace,
        owner,
        input.title.trim().slice(0, 160),
        (input.assetName ?? '').trim().slice(0, 100),
        input.status ?? 'active',
        input.startOdometerKm ?? null,
        input.endOdometerKm ?? null,
        cleanAlbumUrl,
        JSON.stringify(linkedMedia ?? []),
        (input.notes ?? '').slice(0, 1000)
      ]
    );
    row = rows[0]!;
  }

  const latestOdo = input.endOdometerKm ?? input.startOdometerKm;
  if (typeof latestOdo === 'number' && latestOdo > 0) {
    await updateOdometerReading(pool, workspace, owner, String(row.asset_name || ''), latestOdo, fetchImpl).catch(
      () => null
    );
  }

  const stopsRes = await pool.query<Record<string, unknown>>(
    'SELECT * FROM journey_stops WHERE journey_id = $1 AND workspace = $2 ORDER BY recorded_at ASC',
    [String(row.id), workspace]
  );
  return assembleJourney(row, stopsRes.rows.map(mapStopRow));
}

export async function addJourneyStop(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    journeyId: string;
    title?: string | undefined;
    notes?: string | undefined;
    shotTags?: string[] | undefined;
    latitude?: number | null | undefined;
    longitude?: number | null | undefined;
    placeText?: string | undefined;
    odometerKm?: number | null | undefined;
    expenseAmount?: number | null | undefined;
    photoBuffer?: Buffer | undefined;
    mediaItems?: JourneyMediaItem[] | undefined;
  },
  fetchImpl: typeof fetch = fetch
): Promise<JourneyStop> {
  await ensureJourneyTables(pool);
  let lat = input.latitude ?? null;
  let lon = input.longitude ?? null;
  let exifCapturedAt: string | null = null;

  if (input.photoBuffer) {
    const exif = extractJpegExifMetadata(input.photoBuffer);
    if (lat === null && exif.latitude !== null) lat = exif.latitude;
    if (lon === null && exif.longitude !== null) lon = exif.longitude;
    exifCapturedAt = exif.capturedAt;
  }

  // Fallback to user's latest stored phone GPS if stop has no explicit coords yet
  if (lat === null || lon === null) {
    const locRes = await pool
      .query<Record<string, unknown>>(
        'SELECT latitude, longitude, place_text FROM user_locations WHERE workspace = $1 AND lower(owner) = lower($2) LIMIT 1',
        [workspace, owner]
      )
      .catch(() => ({ rows: [] as Record<string, unknown>[] }));
    if (locRes.rows[0] && locRes.rows[0].latitude != null && locRes.rows[0].longitude != null) {
      lat = Number(locRes.rows[0].latitude);
      lon = Number(locRes.rows[0].longitude);
    }
  }

  let placeText = (input.placeText ?? '').trim();
  if (!placeText && lat !== null && lon !== null && Number.isFinite(lat) && Number.isFinite(lon)) {
    const geo = await reverseGeocodeCoordinates(lat, lon, fetchImpl).catch(() => null);
    if (geo?.placeText) placeText = geo.placeText;
  }

  const id = randomUUID();
  const title = (input.title?.trim() || placeText.split(',')[0]?.trim() || 'Waypoint').slice(0, 140);
  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO journey_stops
       (id, journey_id, workspace, owner, title, notes, shot_tags, latitude, longitude, place_text, odometer_km, expense_amount, media_items, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, $11, $12, $13::jsonb, COALESCE($14::timestamptz, now()))
     RETURNING *`,
    [
      id,
      input.journeyId,
      workspace,
      owner,
      title,
      (input.notes ?? '').trim().slice(0, 1000),
      (input.shotTags ?? []).map(s => s.trim()).filter(Boolean).slice(0, 20),
      lat,
      lon,
      placeText,
      input.odometerKm ?? null,
      input.expenseAmount ?? null,
      JSON.stringify(input.mediaItems ?? []),
      exifCapturedAt
    ]
  );

  if (typeof input.odometerKm === 'number' && input.odometerKm > 0) {
    const jRow = await pool.query<Record<string, unknown>>(
      'SELECT asset_name FROM journey_logs WHERE id = $1 AND workspace = $2 LIMIT 1',
      [input.journeyId, workspace]
    );
    const assetName = String(jRow.rows[0]?.asset_name ?? '');
    await updateOdometerReading(pool, workspace, owner, assetName, input.odometerKm, fetchImpl).catch(() => null);
  }

  return mapStopRow(rows[0]!);
}

export async function upsertOdometerWatchdog(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    id?: string | undefined;
    assetName: string;
    serviceLabel: string;
    intervalKm: number;
    lastServiceKm: number;
    currentKm: number;
    warnWithinKm?: number | undefined;
  }
): Promise<OdometerWatchdog> {
  await ensureJourneyTables(pool);
  const id = input.id && /^[0-9a-f-]{36}$/i.test(input.id) ? input.id : randomUUID();
  const interval = Math.max(50, round2(input.intervalKm));
  const lastKm = Math.max(0, round2(input.lastServiceKm));
  const curKm = Math.max(lastKm, round2(input.currentKm));
  const warnKm = Math.max(25, round2(input.warnWithinKm ?? Math.min(200, interval * 0.2)));

  await pool.query(
    `INSERT INTO odometer_watchdogs
       (id, workspace, owner, asset_name, service_label, interval_km, last_service_km, current_km, warn_within_km, enabled, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, now())
     ON CONFLICT (id) DO UPDATE SET
       asset_name = EXCLUDED.asset_name,
       service_label = EXCLUDED.service_label,
       interval_km = EXCLUDED.interval_km,
       last_service_km = EXCLUDED.last_service_km,
       current_km = EXCLUDED.current_km,
       warn_within_km = EXCLUDED.warn_within_km,
       updated_at = now()`,
    [id, workspace, owner, input.assetName.trim(), input.serviceLabel.trim(), interval, lastKm, curKm, warnKm]
  );

  const nextDueKm = round2(lastKm + interval);
  const remainingKm = round2(nextDueKm - curKm);
  return {
    id,
    assetName: input.assetName.trim(),
    serviceLabel: input.serviceLabel.trim(),
    intervalKm: interval,
    lastServiceKm: lastKm,
    currentKm: curKm,
    nextDueKm,
    remainingKm,
    warnWithinKm: warnKm,
    status: remainingKm <= 0 ? 'overdue' : remainingKm <= warnKm ? 'due_soon' : 'ok',
    enabled: true
  };
}

export async function updateOdometerReading(
  pool: Pool,
  workspace: string,
  owner: string,
  assetName: string,
  newOdometerKm: number,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  await ensureJourneyTables(pool);
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT * FROM odometer_watchdogs
      WHERE workspace = $1 AND lower(owner) = lower($2) AND enabled = true`,
    [workspace, owner]
  );

  let alerts = 0;
  for (const r of rows) {
    const rAsset = String(r.asset_name ?? '');
    if (assetName && rAsset && !rAsset.toLowerCase().includes(assetName.toLowerCase()) && !assetName.toLowerCase().includes(rAsset.toLowerCase())) {
      continue;
    }
    const prevKm = Number(r.current_km ?? 0);
    const curKm = Math.max(prevKm, round2(newOdometerKm));
    const lastKm = Number(r.last_service_km ?? 0);
    const interval = Number(r.interval_km ?? 500);
    const warnKm = Number(r.warn_within_km ?? 150);
    const nextDue = round2(lastKm + interval);
    const remaining = round2(nextDue - curKm);
    const lastAlertedDue = r.last_alerted_due_km != null ? Number(r.last_alerted_due_km) : null;

    const shouldAlert = remaining <= warnKm && lastAlertedDue !== nextDue;
    await pool.query(
      `UPDATE odometer_watchdogs
          SET current_km = $2,
              last_alerted_due_km = CASE WHEN $3::boolean THEN $4 ELSE last_alerted_due_km END,
              updated_at = now()
        WHERE id = $1`,
      [String(r.id), curKm, shouldAlert, nextDue]
    );

    if (shouldAlert) {
      const svc = String(r.service_label ?? 'Maintenance');
      await dispatchNotificationToChannels(
        pool,
        workspace,
        owner,
        {
          kind: 'odometer_alert',
          title: `${rAsset} · ${svc} ${remaining <= 0 ? 'Due Now' : `in ${remaining} km`}`,
          body: `Odometer at ${curKm} km (service target: ${nextDue} km).`
        },
        null,
        fetchImpl
      ).catch(() => null);
      alerts += 1;
    }
  }
  return alerts;
}
