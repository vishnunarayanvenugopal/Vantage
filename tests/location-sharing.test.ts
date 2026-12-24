import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  deleteLocationRelationship,
  querySharedLocation,
  recordUserLocation,
  upsertLocationRelationship
} from '../apps/health-web/src/location-sharing.js';
import { pullPendingOutbox } from '../apps/health-web/src/reminder-notifications.js';

function createFakeLocationPool(): Pool {
  const accounts = [
    { workspace: 'personal-0000000000000101', owner: 'alex.reader' },
    { workspace: 'personal-0000000000000102', owner: 'parent.reader@example.com' }
  ];
  const relationships = new Map<string, Record<string, unknown>>();
  const locations = new Map<string, Record<string, unknown>>();
  const outbox = new Map<string, Record<string, unknown>>();
  const prefs = new Map<string, Record<string, unknown>>();

  const query = async (sqlRaw: string, params: unknown[] = []) => {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim();
    if (
      sql.startsWith('SELECT 1 FROM location_relationships') ||
      sql.startsWith('SELECT 1 FROM user_locations') ||
      sql.startsWith('SELECT 1 FROM reminder_schedules')
    ) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT 1 FROM device_logins')) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT * FROM notification_preferences')) {
      const k = `${params[0]}:${params[1]}`;
      const hit = prefs.get(k);
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO notification_preferences')) {
      const k = `${params[0]}:${params[1]}`;
      const row = {
        workspace: params[0],
        owner: params[1],
        preferred_channels: params[2],
        checkin_enabled: params[3],
        morning_time: params[4],
        evening_time: params[5],
        time_zone: params[6],
        updated_at: new Date()
      };
      prefs.set(k, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM personal_runtime_owner')) {
      const ident = String(params[0] ?? '').toLowerCase();
      const hits = accounts.filter(
        a => a.owner.toLowerCase() === ident || a.owner.toLowerCase().split('@')[0] === ident
      );
      return { rows: hits, rowCount: hits.length };
    }
    if (sql.startsWith('INSERT INTO location_relationships')) {
      const uniq = `${params[1]}:${String(params[2]).toLowerCase()}:${params[4]}:${String(params[5]).toLowerCase()}`;
      const existing = relationships.get(uniq);
      const row: Record<string, unknown> = {
        id: existing ? existing.id : params[0],
        owner_workspace: params[1],
        owner_username: params[2],
        owner_display_name: params[3],
        viewer_workspace: params[4],
        viewer_username: params[5],
        relation_label: params[6],
        owner_alias: params[7] || existing?.owner_alias || '',
        can_view_location: params[8],
        created_at: existing?.created_at ?? new Date(),
        updated_at: new Date()
      };
      relationships.set(uniq, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('DELETE FROM location_relationships WHERE id = $1')) {
      let deleted = 0;
      for (const [k, r] of relationships.entries()) {
        if (
          r.id === params[0] &&
          r.owner_workspace === params[1] &&
          String(r.owner_username).toLowerCase() === String(params[2]).toLowerCase()
        ) {
          relationships.delete(k);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }
    if (sql.startsWith('DELETE FROM location_relationships WHERE owner_workspace = $1')) {
      let deleted = 0;
      const target = String(params[2]).toLowerCase();
      for (const [k, r] of relationships.entries()) {
        if (
          r.owner_workspace === params[0] &&
          String(r.owner_username).toLowerCase() === String(params[1]).toLowerCase() &&
          (String(r.viewer_username).toLowerCase() === target || String(r.relation_label).toLowerCase() === target)
        ) {
          relationships.delete(k);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }
    if (sql.startsWith('SELECT lr.*, ul.place_text')) {
      const vWs = String(params[0]);
      const vUser = String(params[1]).toLowerCase();
      const rows: Record<string, unknown>[] = [];
      for (const r of relationships.values()) {
        if (
          r.viewer_workspace === vWs &&
          String(r.viewer_username).toLowerCase() === vUser &&
          Boolean(r.can_view_location)
        ) {
          const loc = locations.get(`${r.owner_workspace}:${String(r.owner_username).toLowerCase()}`);
          rows.push({
            ...r,
            place_text: loc?.place_text ?? '',
            area_text: loc?.area_text ?? '',
            city_text: loc?.city_text ?? '',
            time_zone: loc?.time_zone ?? 'Asia/Kolkata',
            location_updated_at: loc?.location_updated_at ?? null,
            last_ping_at: loc?.last_ping_at ?? null,
            pending_ping_viewers: loc?.pending_ping_viewers ?? []
          });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT owner_display_name FROM location_relationships')) {
      for (const r of relationships.values()) {
        if (
          r.owner_workspace === params[0] &&
          String(r.owner_username).toLowerCase() === String(params[1]).toLowerCase() &&
          r.viewer_workspace === params[2] &&
          String(r.viewer_username).toLowerCase() === String(params[3]).toLowerCase() &&
          Boolean(r.can_view_location)
        ) {
          return { rows: [{ owner_display_name: r.owner_display_name }], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT pending_ping_viewers, time_zone FROM user_locations')) {
      const loc = locations.get(`${params[0]}:${String(params[1]).toLowerCase()}`);
      return {
        rows: loc
          ? [{ pending_ping_viewers: loc.pending_ping_viewers ?? [], time_zone: loc.time_zone ?? 'Asia/Kolkata' }]
          : [],
        rowCount: loc ? 1 : 0
      };
    }
    if (sql.startsWith('INSERT INTO user_locations (workspace, owner, last_ping_at')) {
      const k = `${params[0]}:${String(params[1]).toLowerCase()}`;
      const prev = locations.get(k) ?? {
        workspace: params[0],
        owner: params[1],
        place_text: '',
        area_text: '',
        city_text: '',
        source: 'miniapp',
        time_zone: 'Asia/Kolkata',
        auto_share_miniapp: true,
        location_updated_at: null
      };
      const row = {
        ...prev,
        last_ping_at: params[4] ? params[2] : prev.last_ping_at,
        pending_ping_viewers: JSON.parse(String(params[3])),
        updated_at: new Date()
      };
      locations.set(k, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO user_locations (workspace, owner, latitude')) {
      const k = `${params[0]}:${String(params[1]).toLowerCase()}`;
      const prev = locations.get(k);
      const row: Record<string, unknown> = {
        workspace: params[0],
        owner: params[1],
        latitude: params[2],
        longitude: params[3],
        accuracy_meters: params[4],
        place_text: params[5],
        area_text: params[6],
        city_text: params[7],
        source: params[8],
        time_zone: params[9],
        auto_share_miniapp: prev?.auto_share_miniapp ?? true,
        last_ping_at: prev?.last_ping_at ?? null,
        pending_ping_viewers: [],
        location_updated_at: params[10],
        updated_at: new Date()
      };
      locations.set(k, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO notification_outbox')) {
      const row: Record<string, unknown> = {
        id: params[0],
        workspace: params[1],
        owner: params[2],
        channel: params[3],
        kind: params[4],
        reminder_id: params[5],
        title: params[6],
        body: params[7],
        scheduled_for: params[8],
        log_prompt: params[9],
        payload: typeof params[10] === 'string' ? JSON.parse(params[10]) : {},
        status: params[11] ?? 'pending',
        created_at: new Date()
      };
      outbox.set(String(row.id), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('SELECT * FROM notification_outbox')) {
      const list = [...outbox.values()].filter(
        o => o.workspace === params[0] && o.owner === params[1] && o.channel === params[2] && o.status === 'pending'
      );
      return { rows: list, rowCount: list.length };
    }
    return { rows: [], rowCount: 0 };
  };

  return { query } as unknown as Pool;
}

const fakeGeocodeFetch = (async () => ({
  ok: true,
  json: async () => ({
    name: 'Central Library',
    address: {
      road: '12th Main Road',
      suburb: 'Indiranagar',
      city: 'Bengaluru',
      state: 'Karnataka'
    }
  })
})) as unknown as typeof fetch;

describe('generic consent-based relationship and plain-text location sharing', () => {
  it('keeps location-sharing.ts free of any forbidden subject words', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'apps', 'health-web', 'src', 'location-sharing.ts'),
      'utf8'
    );
    const forbidden = ['kcal', 'protein', 'nutrient', 'meal', 'food', 'weight', 'spend', 'budget', 'calorie'];
    for (const word of forbidden) {
      expect(new RegExp(`(?<![a-z])${word}s?(?![a-z])`, 'i').test(src)).toBe(false);
    }
  });

  it('blocks unauthorized queries, sends live ping before first GPS fix, auto-notifies viewer on GPS update, and enforces revocation', async () => {
    const pool = createFakeLocationPool();
    const ownerWs = 'personal-0000000000000101';
    const ownerUser = 'alex.reader';
    const viewerWs = 'personal-0000000000000102';
    const viewerUser = 'parent.reader@example.com';

    // 1. Before relationship is created, viewer cannot read owner's location
    const denied = await querySharedLocation(
      pool,
      viewerWs,
      viewerUser,
      'Alex',
      new Date('2026-12-23T06:00:00.000Z'),
      fakeGeocodeFetch
    );
    expect(denied.matches).toHaveLength(0);
    expect(denied.summary).toContain('No one has shared their live location');

    // 2. Owner explicitly grants access to viewer
    const granted = await upsertLocationRelationship(pool, ownerWs, ownerUser, {
      contactIdentifier: viewerUser,
      relationLabel: 'Parent',
      ownerDisplayName: 'Alex',
      ownerAlias: 'Child',
      canViewLocation: true
    });
    expect('relationship' in granted).toBe(true);

    // 3. Viewer asks where Alex is before Alex has opened Mini App -> sends location_ping to Alex
    const beforeFix = await querySharedLocation(
      pool,
      viewerWs,
      viewerUser,
      'Child',
      new Date('2026-12-23T06:01:00.000Z'),
      fakeGeocodeFetch
    );
    expect(beforeFix.matches[0]?.pingSent).toBe(true);
    const ownerPings = await pullPendingOutbox(pool, ownerWs, ownerUser, 'messaging');
    expect(ownerPings).toHaveLength(1);
    expect(ownerPings[0]?.kind).toBe('location_ping');

    // 4. Alex opens Mini App -> GPS recorded & reverse-geocoded -> automatically notifies waiting Parent in plain text!
    const recorded = await recordUserLocation(
      pool,
      ownerWs,
      ownerUser,
      { latitude: 12.9716, longitude: 77.6412, accuracyMeters: 14, source: 'miniapp', timeZone: 'Asia/Kolkata' },
      fakeGeocodeFetch,
      new Date('2026-12-23T06:03:00.000Z')
    );
    expect(recorded.location.placeText).toBe('Central Library, 12th Main Road, Indiranagar, Bengaluru, Karnataka');
    expect(recorded.notifiedViewers).toBe(1);

    const viewerNotices = await pullPendingOutbox(pool, viewerWs, viewerUser, 'messaging');
    expect(viewerNotices).toHaveLength(1);
    expect(viewerNotices[0]?.body).toContain('Central Library, 12th Main Road, Indiranagar, Bengaluru, Karnataka');

    // 5. Viewer asks again 5 minutes later -> gets immediate fresh plain-text answer with zero extra ping
    const fresh = await querySharedLocation(
      pool,
      viewerWs,
      viewerUser,
      'Alex',
      new Date('2026-12-23T06:08:00.000Z'),
      fakeGeocodeFetch
    );
    expect(fresh.matches).toHaveLength(1);
    expect(fresh.matches[0]?.placeText).toContain('Indiranagar, Bengaluru');
    expect(fresh.matches[0]?.ageText).toBe('5 minutes ago');
    expect(fresh.matches[0]?.pingSent).toBe(false);

    // 6. Owner revokes relationship -> viewer immediately loses access
    const revoked = await deleteLocationRelationship(pool, ownerWs, ownerUser, viewerUser);
    expect(revoked).toBe(true);
    const afterRevoke = await querySharedLocation(
      pool,
      viewerWs,
      viewerUser,
      'Alex',
      new Date('2026-12-23T06:10:00.000Z'),
      fakeGeocodeFetch
    );
    expect(afterRevoke.matches).toHaveLength(0);
  });
});
