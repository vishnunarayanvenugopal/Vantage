import { scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOfflineQueue, queueStorageKey } from '../apps/health-web/public/mobile-offline-queue.js';
import { createComposerAgent, createConversationAgent } from '../apps/health-web/src/composer-agent.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { layoutPage } from '../apps/health-web/src/page-spec.js';
import { personalSave } from '../apps/health-web/src/personal-adaptive.js';
import { deviceSessionLifetime, startWeb } from '../apps/health-web/src/server.js';
import { saveGoal } from '../apps/health-web/src/table-goals.js';
import { saveTableSettings } from '../apps/health-web/src/table-settings.js';

const home = mkdtempSync(join(tmpdir(), 'phase-m1-auth-'));
const aliceWorkspace = 'personal-00000000000000a1';
const bobWorkspace = 'personal-00000000000000b2';
const rlsWorkspace = 'personal-00000000000000c3';
const password = 'synthetic-mobile-pass-123';
const aliceSalt = '0123456789abcdef0123456789abcdef';
const bobSalt = 'fedcba9876543210fedcba9876543210';
const rlsSalt = 'abcdef0123456789abcdef0123456789';

const accounts = [
  {
    username: 'alice',
    workspace: aliceWorkspace,
    salt: aliceSalt,
    digest: scryptSync(password, aliceSalt, 64).toString('hex')
  },
  {
    username: 'bob',
    workspace: bobWorkspace,
    salt: bobSalt,
    digest: scryptSync(password, bobSalt, 64).toString('hex')
  }
];

const readingContract = {
  name: 'Reading',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date' as const, required: true },
    { name: 'pages', label: 'Pages', type: 'number' as const, unit: 'pages', required: false },
    { name: 'shelf', label: 'Shelf', type: 'text' as const, required: false }
  ]
};

class MemoryStorage {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

let db: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let ownerPool: Pool | undefined;
let web: Awaited<ReturnType<typeof startWeb>> | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  db = await startLocalDatabase(undefined, 'personal');
  ownerPool = new Pool({ connectionString: db.ownerUrl });
  for (const [index, workspace] of [aliceWorkspace, bobWorkspace, rlsWorkspace].entries()) {
    await ownerPool.query(
      `INSERT INTO personal_release
         (id, workspace, build_version, bundle_digest, default_layout_revision, appearance_revision, schema_version, approved_by, status)
       VALUES ($1, $2, 'synthetic-m1', 'sha256:synthetic-m1', 0, 0, 1, 'synthetic-review', 'active')
       ON CONFLICT (id) DO UPDATE SET workspace = EXCLUDED.workspace, status = 'active'`,
      [`synthetic-m1-release-${index + 1}`, workspace]
    );
  }
  await ownerPool.query(
    "UPDATE runtime_identity SET workspace = $1 WHERE role_name = 'health_personal_runtime'",
    [rlsWorkspace]
  );
  await ownerPool.query(
    'INSERT INTO personal_runtime_owner (workspace, owner) VALUES ($1, $2) ON CONFLICT (workspace) DO UPDATE SET owner = EXCLUDED.owner',
    [rlsWorkspace, 'rls-owner']
  );
  web = await startWeb(
    db.ownerUrl,
    accounts,
    0,
    undefined,
    undefined,
    'personal',
    createComposerAgent(null),
    createConversationAgent(null)
  );
}, 120_000);

afterAll(async () => {
  await web?.close();
  await ownerPool?.end();
  await db?.close();
  rmSync(home, { recursive: true, force: true });
}, 60_000);

function baseUrl(): string {
  if (!web) throw new Error('web server not started');
  return web.url;
}

function pool(): Pool {
  if (!ownerPool) throw new Error('owner pool not started');
  return ownerPool;
}

async function mobileLogin(username: string, origin?: string): Promise<string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (origin !== undefined) headers.origin = origin;
  const response = await fetch(`${baseUrl()}/api/v1/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ username, password })
  });
  expect(response.status).toBe(200);
  const data = await response.json() as { username: string; mode: string; token: string };
  expect(data.username).toBe(username);
  expect(data.mode).toBe('personal');
  expect(data.token).toMatch(/^[a-f0-9]{64}$/);
  return data.token;
}

describe('Phase M1 — Mobile Auth, Cross-User Isolation, Offline Idempotency & App Store 5.1.1(v)', () => {
  it('issues 30-day Bearer tokens on /api/v1/login, remains valid past 8h, expires past 30d, and revokes immediately', async () => {
    expect(deviceSessionLifetime).toBe(30 * 24 * 60 * 60 * 1000);
    const token = await mobileLogin('alice', 'capacitor://localhost');
    const authHeader = { authorization: `Bearer ${token}` };

    const sessionRes = await fetch(`${baseUrl()}/api/session`, { headers: authHeader });
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({ username: 'alice', mode: 'personal' });

    const catalogRes = await fetch(`${baseUrl()}/api/catalog`, { headers: authHeader });
    expect(catalogRes.status).toBe(200);
    const catalog = await catalogRes.json() as { fieldTypes: unknown[]; blocks: unknown[] };
    expect(catalog.fieldTypes.length).toBeGreaterThan(0);
    expect(catalog.blocks.length).toBeGreaterThan(0);

    const setPreset = await fetch(`${baseUrl()}/api/v1/preset`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'calm' })
    });
    expect(setPreset.status).toBe(200);
    expect(await setPreset.json()).toEqual({ preset: 'calm' });

    const getPreset = await fetch(`${baseUrl()}/api/v1/preset`, { headers: authHeader });
    expect(getPreset.status).toBe(200);
    expect(await getPreset.json()).toEqual({ preset: 'calm' });

    // Backdate token creation to 12 days ago (well beyond the 8-hour web cookie lifetime).
    await pool().query(
      "UPDATE device_logins SET created_at = now() - interval '12 days' WHERE workspace = $1 AND username = 'alice'",
      [aliceWorkspace]
    );
    const afterTwelveDays = await fetch(`${baseUrl()}/api/session`, { headers: authHeader });
    expect(afterTwelveDays.status).toBe(200);

    // Issue a second token and age it past 30 days to verify automatic expiry + DB cleanup.
    const expiredToken = await mobileLogin('alice');
    await pool().query(
      `UPDATE device_logins
       SET created_at = now() - interval '31 days'
       WHERE workspace = $1 AND username = 'alice' AND created_at > now() - interval '1 day'`,
      [aliceWorkspace]
    );
    const expiredRes = await fetch(`${baseUrl()}/api/session`, {
      headers: { authorization: `Bearer ${expiredToken}` }
    });
    expect(expiredRes.status).toBe(401);

    // Immediate revocation via DELETE /api/v1/login.
    const revokeRes = await fetch(`${baseUrl()}/api/v1/login`, {
      method: 'DELETE',
      headers: authHeader
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await fetch(`${baseUrl()}/api/session`, { headers: authHeader });
    expect(afterRevoke.status).toBe(401);
  });

  it('enforces HTTPS X-Forwarded-Proto, native mobile origins, and strict cookie CSRF protection', async () => {
    const httpsOrigin = baseUrl().replace(/^http:/, 'https:');

    // Reverse-proxy HTTPS cookie login succeeds and marks cookie Secure.
    const httpsCookieLogin = await fetch(`${baseUrl()}/api/login`, {
      method: 'POST',
      headers: {
        'x-forwarded-proto': 'https',
        origin: httpsOrigin,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ username: 'alice', password })
    });
    expect(httpsCookieLogin.status).toBe(200);
    const setCookie = httpsCookieLogin.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('Secure');
    const cookie = setCookie.split(';')[0]!;

    // Reverse-proxy HTTPS POST with matching https Origin succeeds.
    const httpsPost = await fetch(`${baseUrl()}/api/v1/preset`, {
      method: 'POST',
      headers: {
        cookie,
        'x-forwarded-proto': 'https',
        origin: httpsOrigin,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ preset: 'dark' })
    });
    expect(httpsPost.status).toBe(200);

    // Forged cross-origin cookie POST and DELETE are strictly rejected (403), even if a dummy Bearer header is attached.
    const forgedPost = await fetch(`${baseUrl()}/api/v1/preset`, {
      method: 'POST',
      headers: {
        cookie,
        origin: 'https://evil.example',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ preset: 'bright' })
    });
    expect(forgedPost.status).toBe(403);

    const forgedDeleteWithDummyBearer = await fetch(`${baseUrl()}/api/v1/account`, {
      method: 'DELETE',
      headers: {
        cookie,
        authorization: `Bearer ${'0'.repeat(64)}`,
        origin: 'https://evil.example',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ confirm: 'DELETE' })
    });
    expect(forgedDeleteWithDummyBearer.status).toBe(403);

    // Mobile Bearer token with capacitor://localhost, ionic://localhost, or empty Origin succeeds, while evil web Origin is rejected.
    const bearer = await mobileLogin('alice', 'ionic://localhost');
    for (const allowedOrigin of [undefined, 'capacitor://localhost', 'ionic://localhost', httpsOrigin]) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json'
      };
      if (allowedOrigin === httpsOrigin) headers['x-forwarded-proto'] = 'https';
      if (allowedOrigin !== undefined) headers.origin = allowedOrigin;
      const res = await fetch(`${baseUrl()}/api/v1/preset`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ preset: 'contrast' })
      });
      expect(res.status).toBe(200);
    }

    const evilBearerOrigin = await fetch(`${baseUrl()}/api/v1/preset`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        origin: 'https://evil.example',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ preset: 'bright' })
    });
    expect(evilBearerOrigin.status).toBe(403);
  });

  it('enforces strict cross-user isolation between alice and bob on Reading table, queries, and undo', async () => {
    const aliceToken = await mobileLogin('alice');
    const bobToken = await mobileLogin('bob');
    const aliceHeaders = { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' };
    const bobHeaders = { authorization: `Bearer ${bobToken}`, 'content-type': 'application/json' };

    // Alice creates Reading table and logs a row.
    const createRes = await fetch(`${baseUrl()}/api/trackers`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ contract: readingContract })
    });
    expect(createRes.status).toBe(200);
    const aliceTracker = await createRes.json() as { id: string; name: string };

    const entryRes = await fetch(`${baseUrl()}/api/trackers/${aliceTracker.id}/entries`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        values: { on_date: '2026-11-28', pages: 42, shelf: 'fiction' },
        occurredAt: '2026-11-28T10:00:00.000Z',
        timeZone: 'UTC',
        idempotencyKey: 'alice-reading-isolation-1'
      })
    });
    expect(entryRes.status).toBe(200);

    // Seed an undo snapshot for Alice so we can verify Bob cannot trigger Alice's undo.
    await pool().query(
      `INSERT INTO table_undo (id, workspace, owner, tracker_id, kind, before)
       VALUES ('11111111-1111-4111-8111-111111111111', $1, 'alice', $2, 'delete', '[]'::jsonb)`,
      [aliceWorkspace, aliceTracker.id]
    );

    // Bob cannot see Alice's tracker list.
    const bobList = await fetch(`${baseUrl()}/api/trackers`, { headers: bobHeaders });
    expect(bobList.status).toBe(200);
    expect(await bobList.json()).toEqual({ trackers: [] });

    // Bob cannot read Alice's tracker rows by UUID.
    const bobRows = await fetch(`${baseUrl()}/api/trackers/${aliceTracker.id}/rows`, { headers: bobHeaders });
    expect(bobRows.status).toBe(404);

    // Bob cannot query Alice's Reading table through /api/adaptive/data.
    const queryPage = layoutPage({
      title: 'Reading check',
      queries: [{ id: 'q', source: 'health.tracker.series@1', params: { name: 'Reading', days: 7, field: 'pages' } }],
      components: [{ id: 'c', lego: 'ui.line-chart@1', title: 'Pages', query: 'q', xField: 'localDate', yField: 'value' }]
    });
    const bobDataRes = await fetch(`${baseUrl()}/api/adaptive/data`, {
      method: 'POST',
      headers: bobHeaders,
      body: JSON.stringify({ pageSpec: queryPage, day: { localDate: '2026-11-28', timeZone: 'UTC' } })
    });
    expect(bobDataRes.status).toBe(200);
    const bobData = await bobDataRes.json() as { queries: Record<string, Array<{ value: number | null }>> };
    const bobPoints = bobData.queries.q ?? [];
    expect(bobPoints.every(point => point.value === null || point.value === 0)).toBe(true);

    // Bob calling /api/table/undo does nothing and leaves Alice's undo & rows intact.
    const bobUndo = await fetch(`${baseUrl()}/api/table/undo`, {
      method: 'POST',
      headers: bobHeaders,
      body: '{}'
    });
    expect(bobUndo.status).toBe(200);
    expect(await bobUndo.json()).toEqual({ reply: 'Nothing to undo.' });

    const aliceRowsRes = await fetch(`${baseUrl()}/api/trackers/${aliceTracker.id}/rows`, { headers: aliceHeaders });
    expect(aliceRowsRes.status).toBe(200);
    const aliceRows = await aliceRowsRes.json() as { rows: Array<{ values: { pages: number; shelf: string } }> };
    expect(aliceRows.rows).toHaveLength(1);
    expect(aliceRows.rows[0]?.values).toMatchObject({ on_date: '2026-11-28', pages: 42, shelf: 'fiction' });
  });

  it('guarantees idempotent offline queue replay and deduplication with deterministic retryKey', async () => {
    const aliceToken = await mobileLogin('alice');
    const authHeaders = () => ({ authorization: `Bearer ${aliceToken}` });
    const listRes = await fetch(`${baseUrl()}/api/trackers`, { headers: authHeaders() });
    const { trackers } = await listRes.json() as { trackers: Array<{ id: string; name: string }> };
    const reading = trackers.find(item => item.name === 'Reading')!;
    expect(reading).toBeDefined();

    const storage = new MemoryStorage();
    let networkOnline = false;
    const listeners = new Set<() => void>();
    const target = {
      addEventListener(type: string, listener: () => void) {
        if (type === 'online') listeners.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        if (type === 'online') listeners.delete(listener);
      }
    };

    const queue = createOfflineQueue({
      scope: 'alice-mobile',
      storage,
      baseUrl: baseUrl(),
      getAuthHeaders: authHeaders,
      fetchImpl: async (input, init) => {
        if (!networkOnline) throw new TypeError('Failed to fetch');
        return fetch(input, init);
      }
    });
    const unbind = queue.bindOnlineListener(target);

    expect(queue.key).toBe(queueStorageKey('alice-mobile'));
    const deterministicKey = 'offline-reading-retry-0001';
    const payload = {
      values: { on_date: '2026-11-29', pages: 30, shelf: 'essays' },
      occurredAt: '2026-11-29T09:00:00.000Z',
      timeZone: 'UTC'
    };

    // Offline send queues deterministically; duplicate enqueue with same retryKey deduplicates to 1 item.
    const firstAttempt = await queue.sendOrQueue({
      path: `/api/trackers/${reading.id}/entries`,
      body: payload,
      retryKey: deterministicKey
    });
    expect(firstAttempt.queued).toBe(true);
    expect(firstAttempt.retryKey).toBe(deterministicKey);
    queue.enqueue({
      path: `/api/trackers/${reading.id}/entries`,
      body: payload,
      retryKey: deterministicKey
    });
    expect(queue.size()).toBe(1);

    // Connectivity returns: online event flushes queue cleanly.
    networkOnline = true;
    for (const listener of listeners) listener();
    const flushed = await queue.flushQueue();
    expect(queue.size()).toBe(0);
    expect(flushed.remaining).toBe(0);

    // Replay the exact same retryKey directly against BOTH /entries and /rows to prove server idempotency.
    const replayEntries = await fetch(`${baseUrl()}/api/trackers/${reading.id}/entries`, {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, idempotencyKey: deterministicKey })
    });
    expect(replayEntries.status).toBe(200);

    const conflictReplay = await fetch(`${baseUrl()}/api/trackers/${reading.id}/entries`, {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        values: { on_date: '2026-11-29', pages: 999, shelf: 'essays' },
        idempotencyKey: deterministicKey
      })
    });
    expect(conflictReplay.status).toBe(409);

    const rowKey = 'offline-sheet-row-retry-0002';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sheetRes = await fetch(`${baseUrl()}/api/trackers/rows`, {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          trackerId: reading.id,
          values: { on_date: '2026-11-30', pages: 18, shelf: 'poetry' },
          retryKey: rowKey
        })
      });
      expect(sheetRes.status).toBe(200);
    }

    const rowsCheck = await fetch(`${baseUrl()}/api/trackers/${reading.id}/rows`, { headers: authHeaders() });
    const { rows } = await rowsCheck.json() as { rows: Array<{ values: { on_date: string; pages: number } }> };
    // 1 row from previous test (2026-11-28) + 1 deduplicated /entries row (2026-11-29) + 1 deduplicated /rows row (2026-11-30) = 3 total.
    expect(rows).toHaveLength(3);
    expect(rows.filter(row => row.values.on_date === '2026-11-29')).toHaveLength(1);
    expect(rows.filter(row => row.values.on_date === '2026-11-30')).toHaveLength(1);
    unbind();
  });

  it('implements App Store 5.1.1(v) DELETE /api/v1/account and Linux/Cloud speech fallback cleanly', async () => {
    const aliceToken = await mobileLogin('alice');
    const bobToken = await mobileLogin('bob');
    const aliceHeaders = { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' };
    const bobHeaders = { authorization: `Bearer ${bobToken}`, 'content-type': 'application/json' };

    // Seed goals, settings, and layout for Alice, plus independent Reading data & layout for Bob.
    const aliceTrackersRes = await fetch(`${baseUrl()}/api/trackers`, { headers: aliceHeaders });
    const aliceTrackerId = ((await aliceTrackersRes.json()) as { trackers: Array<{ id: string }> }).trackers[0]!.id;
    await saveTableSettings(pool(), aliceWorkspace, 'alice', aliceTrackerId, {
      labelField: 'shelf',
      blocks: [],
      calculations: []
    });
    await saveGoal(pool(), {
      workspace: aliceWorkspace,
      owner: 'alice',
      table: aliceTrackerId,
      field: 'pages',
      comparator: 'at-least',
      value: 25,
      period: 'day'
    });
    const alicePage = layoutPage({
      title: 'Alice Reading Board',
      queries: [{ id: 'q', source: 'health.tracker.series@1', params: { name: 'Reading', days: 7, field: 'pages' } }],
      components: [{ id: 'c', lego: 'ui.line-chart@1', title: 'Pages', query: 'q', xField: 'localDate', yField: 'value' }]
    });
    await personalSave(pool(), {
      workspace: aliceWorkspace,
      username: 'alice',
      name: 'Alice Reading Board',
      pageSpec: alicePage,
      expectedRevision: 0
    });

    const bobCreate = await fetch(`${baseUrl()}/api/trackers`, {
      method: 'POST',
      headers: bobHeaders,
      body: JSON.stringify({ contract: readingContract })
    });
    expect(bobCreate.status).toBe(200);
    const bobTracker = await bobCreate.json() as { id: string };
    await fetch(`${baseUrl()}/api/trackers/${bobTracker.id}/entries`, {
      method: 'POST',
      headers: bobHeaders,
      body: JSON.stringify({
        values: { on_date: '2026-11-30', pages: 88, shelf: 'history' },
        occurredAt: '2026-11-30T11:00:00.000Z',
        timeZone: 'UTC',
        idempotencyKey: 'bob-reading-keep-1'
      })
    });
    await personalSave(pool(), {
      workspace: bobWorkspace,
      username: 'bob',
      name: 'Bob Reading Board',
      pageSpec: alicePage,
      expectedRevision: 0
    });

    // Verify non-macOS /api/speech cloud fallback cleanly returns browser-speech without spawning `say`.
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const speechRes = await fetch(`${baseUrl()}/api/speech`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ text: 'Read my shelf summary.' })
      });
      expect(speechRes.status).toBe(200);
      expect(await speechRes.json()).toEqual({ supported: false, fallback: 'browser-speech' });
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }

    // Unauthenticated DELETE /api/v1/account -> 401.
    const unauthDelete = await fetch(`${baseUrl()}/api/v1/account`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'DELETE' })
    });
    expect(unauthDelete.status).toBe(401);

    // Missing or wrong confirmation -> 400, leaving Alice's account intact.
    for (const badBody of [{}, { confirm: 'NO' }]) {
      const badRes = await fetch(`${baseUrl()}/api/v1/account`, {
        method: 'DELETE',
        headers: aliceHeaders,
        body: JSON.stringify(badBody)
      });
      expect(badRes.status).toBe(400);
    }

    // Confirmed DELETE /api/v1/account -> 200 { deleted: true }.
    const deleteRes = await fetch(`${baseUrl()}/api/v1/account`, {
      method: 'DELETE',
      headers: aliceHeaders,
      body: JSON.stringify({ confirm: 'DELETE' })
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true });

    // Alice's Bearer token is immediately invalid (401).
    const aliceAfter = await fetch(`${baseUrl()}/api/session`, { headers: aliceHeaders });
    expect(aliceAfter.status).toBe(401);

    // Every Alice personal table is wiped in Postgres.
    for (const [table, column] of [
      ['tracker_entries', 'owner'],
      ['tracker_contracts', 'owner'],
      ['table_goals', 'owner'],
      ['table_settings', 'owner'],
      ['table_undo', 'owner'],
      ['personal_layouts', 'username'],
      ['chat_presets', 'username'],
      ['device_logins', 'username']
    ] as const) {
      const count = await pool().query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE workspace = $1 AND ${column} = 'alice'`,
        [aliceWorkspace]
      );
      expect(count.rows[0]?.n, `expected 0 rows in ${table} for alice`).toBe(0);
    }

    // Bob's workspace, token, Reading rows, and saved layout remain 100% untouched.
    const bobSession = await fetch(`${baseUrl()}/api/session`, { headers: bobHeaders });
    expect(bobSession.status).toBe(200);
    const bobRowsRes = await fetch(`${baseUrl()}/api/trackers/${bobTracker.id}/rows`, { headers: bobHeaders });
    expect(bobRowsRes.status).toBe(200);
    const bobRows = await bobRowsRes.json() as { rows: Array<{ values: { pages: number; shelf: string } }> };
    expect(bobRows.rows).toHaveLength(1);
    expect(bobRows.rows[0]?.values).toMatchObject({ pages: 88, shelf: 'history' });
    const bobLayouts = await pool().query<{ n: number }>(
      "SELECT count(*)::int AS n FROM personal_layouts WHERE workspace = $1 AND username = 'bob'",
      [bobWorkspace]
    );
    expect(bobLayouts.rows[0]?.n).toBe(1);

    // Also verify DELETE /api/v1/account succeeds under the non-superuser RLS role (`health_personal_runtime`).
    const rlsWeb = await startWeb(
      db!.personalUrl!(),
      [{
        username: 'rls-owner',
        workspace: rlsWorkspace,
        salt: rlsSalt,
        digest: scryptSync(password, rlsSalt, 64).toString('hex')
      }],
      0,
      undefined,
      undefined,
      'personal'
    );
    try {
      const loginRls = await fetch(`${rlsWeb.url}/api/v1/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'rls-owner', password })
      });
      expect(loginRls.status).toBe(200);
      const { token: rlsToken } = await loginRls.json() as { token: string };
      const rlsHeaders = { authorization: `Bearer ${rlsToken}`, 'content-type': 'application/json' };
      await fetch(`${rlsWeb.url}/api/v1/preset`, {
        method: 'POST',
        headers: rlsHeaders,
        body: JSON.stringify({ preset: 'calm' })
      });
      const rlsDelete = await fetch(`${rlsWeb.url}/api/v1/account`, {
        method: 'DELETE',
        headers: rlsHeaders,
        body: JSON.stringify({ confirm: 'DELETE' })
      });
      expect(rlsDelete.status).toBe(200);
      expect(await rlsDelete.json()).toEqual({ deleted: true });
    } finally {
      await rlsWeb.close();
    }
  });
});
