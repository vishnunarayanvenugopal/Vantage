import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const trackerState = vi.hoisted(() => ({
  saved: [] as Array<{ retryKey: string; trackerId: string; values: Record<string, unknown> }>,
  retryRows: new Map<string, { id: string; values: unknown }>()
}));

vi.mock('../apps/health-web/src/trackers.js', () => ({
  listTrackers: async () => [{ id: 'tracker-1', name: 'Reading', version: 1, timeField: 'on_date', fields: [] }],
  saveEntry: async (_pool: unknown, _workspace: string, _owner: string, _writer: string, trackerId: string, values: Record<string, unknown>, _occurredAt: string, _timeZone: string, retryKey: string) => {
    trackerState.saved.push({ retryKey, trackerId, values });
    return { id: `entry-${trackerState.saved.length}`, trackerId, values, limits: [] };
  }
}));

vi.mock('../apps/health-web/src/store-adapter.js', () => ({
  selectTrackerRetry: async (_pool: unknown, _workspace: string, _owner: string, retryKey: string) => trackerState.retryRows.get(retryKey)
}));

import {
  CoreIngestError,
  canDeviceAccessTable,
  createDeviceToken,
  deviceRetryKey,
  hashDeviceToken,
  ingestDeviceEvent,
  listDeviceTokens,
  revokeDeviceToken,
  verifyDeviceToken,
  type DeviceTokenPublic
} from '../apps/health-web/src/core-ingest.js';

/** An in-memory stand-in for the one table these functions read: personal_profile. */
function fakePool() {
  const profiles = new Map<string, Record<string, unknown>>();
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('SELECT value FROM personal_profile WHERE workspace=$1')) {
        const value = profiles.get(String(params[0]));
        return { rows: value ? [{ value: structuredClone(value) }] : [] };
      }
      if (sql.startsWith('INSERT INTO personal_profile')) {
        profiles.set(String(params[0]), JSON.parse(String(params[1])) as Record<string, unknown>);
        return { rows: [] };
      }
      if (sql.includes("value->'deviceTokensByUser' IS NOT NULL")) {
        return {
          rows: [...profiles.entries()]
            .filter(([, value]) => value.deviceTokensByUser !== undefined)
            .map(([workspace, value]) => ({ workspace, value: structuredClone(value) }))
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    }
  };
  return { pool: pool as unknown as Pool, profiles };
}

const workspace = 'personal-test';
const owner = 'owner-a';

function device(overrides: Partial<DeviceTokenPublic> = {}): DeviceTokenPublic {
  return {
    id: 'dev-1',
    label: 'Kitchen scale',
    scopes: ['ingest'],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

describe('device token storage', () => {
  let store: ReturnType<typeof fakePool>;
  beforeEach(() => {
    store = fakePool();
    trackerState.saved.length = 0;
    trackerState.retryRows.clear();
  });

  it('returns the raw token once and never stores it, only its sha256 hash', async () => {
    const created = await createDeviceToken(store.pool, { workspace, owner, label: 'Scale', scopes: ['ingest'] });
    expect(created.token).toMatch(/^vnt_dev_[a-f0-9]{64}$/);

    const stored = JSON.stringify(store.profiles.get(workspace));
    expect(stored).not.toContain(created.token);
    expect(stored).toContain(createHash('sha256').update(created.token).digest('hex'));
    expect(stored).not.toContain('"token"');
    expect(JSON.stringify(created.device)).not.toContain('tokenHash');
  });

  it('never returns tokenHash from the list', async () => {
    await createDeviceToken(store.pool, { workspace, owner, label: 'Scale', scopes: ['ingest'] });
    const listed = await listDeviceTokens(store.pool, { workspace, owner });
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('tokenHash');
    expect(listed[0]).not.toHaveProperty('tokenHash');
  });

  it("keeps each owner's devices apart", async () => {
    await createDeviceToken(store.pool, { workspace, owner, label: 'Scale', scopes: ['ingest'] });
    expect(await listDeviceTokens(store.pool, { workspace, owner: 'owner-b' })).toEqual([]);
  });

  it('verifies a live token to its workspace, owner and device', async () => {
    const created = await createDeviceToken(store.pool, { workspace, owner, label: 'Scale', scopes: ['ingest'] });
    const verified = await verifyDeviceToken(store.pool, created.token);
    expect(verified).toEqual({ workspace, owner, device: created.device });
  });

  it('rejects a malformed or unknown token without touching the database', async () => {
    expect(await verifyDeviceToken(store.pool, 'vnt_dev_short')).toBeNull();
    expect(await verifyDeviceToken(store.pool, 'not-a-token')).toBeNull();
    await createDeviceToken(store.pool, { workspace, owner, label: 'Scale', scopes: ['ingest'] });
    expect(await verifyDeviceToken(store.pool, `vnt_dev_${'0'.repeat(64)}`)).toBeNull();
  });

  it('rejects a revoked token and keeps the first revocation time', async () => {
    const created = await createDeviceToken(store.pool, { workspace, owner, label: 'Scale', scopes: ['ingest'] });
    const revoked = await revokeDeviceToken(store.pool, { workspace, owner, id: created.device.id });
    expect(revoked.revokedAt).toBeTruthy();
    expect(await verifyDeviceToken(store.pool, created.token)).toBeNull();

    const again = await revokeDeviceToken(store.pool, { workspace, owner, id: created.device.id });
    expect(again.revokedAt).toBe(revoked.revokedAt);
  });

  it('refuses to revoke a device the owner does not have', async () => {
    await expect(revokeDeviceToken(store.pool, { workspace, owner, id: 'missing' })).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a device with no scopes or no label', async () => {
    await expect(createDeviceToken(store.pool, { workspace, owner, label: 'Scale', scopes: [] })).rejects.toBeInstanceOf(CoreIngestError);
    await expect(createDeviceToken(store.pool, { workspace, owner, label: '  ', scopes: ['ingest'] })).rejects.toBeInstanceOf(CoreIngestError);
  });
});

describe('canDeviceAccessTable', () => {
  it('needs the scope for the action', () => {
    expect(canDeviceAccessTable(device({ scopes: ['ingest'] }), 'ingest', 'Reading')).toBe(true);
    expect(canDeviceAccessTable(device({ scopes: ['tables:read'] }), 'ingest', 'Reading')).toBe(false);
    expect(canDeviceAccessTable(device({ scopes: ['events:read'] }), 'ingest', 'Reading')).toBe(false);
  });

  it('allows any table when allowedTables is absent or empty', () => {
    expect(canDeviceAccessTable(device(), 'ingest', 'Anything')).toBe(true);
    expect(canDeviceAccessTable(device({ allowedTables: [] }), 'ingest', 'Anything')).toBe(true);
  });

  it('limits to allowedTables, matched case-insensitively, and refuses the rest', () => {
    const scoped = device({ allowedTables: ['Reading', 'Shelf'] });
    expect(canDeviceAccessTable(scoped, 'ingest', 'reading')).toBe(true);
    expect(canDeviceAccessTable(scoped, 'ingest', 'SHELF')).toBe(true);
    expect(canDeviceAccessTable(scoped, 'ingest', 'Pages')).toBe(false);
  });

  it('refuses a revoked device whatever its scopes', () => {
    expect(canDeviceAccessTable(device({ revokedAt: '2026-02-01T00:00:00.000Z' }), 'ingest', 'Reading')).toBe(false);
  });
});

describe('ingestDeviceEvent', () => {
  beforeEach(() => {
    trackerState.saved.length = 0;
    trackerState.retryRows.clear();
  });

  it('prefixes the idempotency key with the device id', () => {
    expect(deviceRetryKey('dev-1', 'abcd-1234')).toBe('dev:dev-1:abcd-1234');
  });

  it('passes the prefixed key to saveEntry so a retry writes one row', async () => {
    const { pool } = fakePool();
    await ingestDeviceEvent(pool, {
      workspace, owner, device: device(), tableName: 'Reading', values: { pages: 12 }, idempotencyKey: 'retry-0001'
    });
    expect(trackerState.saved[0]?.retryKey).toBe('dev:dev-1:retry-0001');
    expect(trackerState.saved[0]?.trackerId).toBe('tracker-1');
  });

  it('reports a replay when the same key already has a row', async () => {
    const { pool } = fakePool();
    trackerState.retryRows.set('dev:dev-1:retry-0002', { id: 'entry-old', values: { pages: 12 } });
    const result = await ingestDeviceEvent(pool, {
      workspace, owner, device: device(), tableName: 'Reading', values: { pages: 12 }, idempotencyKey: 'retry-0002'
    });
    expect(result.replayed).toBe(true);
  });

  it('keeps two devices with the same key apart', async () => {
    const { pool } = fakePool();
    await ingestDeviceEvent(pool, { workspace, owner, device: device({ id: 'dev-a' }), tableName: 'Reading', values: { pages: 1 }, idempotencyKey: 'shared-key-1' });
    await ingestDeviceEvent(pool, { workspace, owner, device: device({ id: 'dev-b' }), tableName: 'Reading', values: { pages: 1 }, idempotencyKey: 'shared-key-1' });
    expect(trackerState.saved.map(item => item.retryKey)).toEqual(['dev:dev-a:shared-key-1', 'dev:dev-b:shared-key-1']);
  });

  it('refuses a table outside allowedTables with 403 and writes nothing', async () => {
    const { pool } = fakePool();
    const error = await ingestDeviceEvent(pool, {
      workspace, owner, device: device({ allowedTables: ['Shelf'] }), tableName: 'Reading', values: { pages: 1 }
    }).catch(item => item);
    expect(error).toBeInstanceOf(CoreIngestError);
    expect(error).toMatchObject({ status: 403 });
    expect(trackerState.saved).toEqual([]);
  });

  it('refuses a device without the ingest scope with 403', async () => {
    const { pool } = fakePool();
    await expect(ingestDeviceEvent(pool, {
      workspace, owner, device: device({ scopes: ['tables:read'] }), tableName: 'Reading', values: { pages: 1 }
    })).rejects.toMatchObject({ status: 403 });
  });

  it('refuses an unknown table with 404', async () => {
    const { pool } = fakePool();
    await expect(ingestDeviceEvent(pool, {
      workspace, owner, device: device(), tableName: 'Missing', values: { pages: 1 }
    })).rejects.toMatchObject({ status: 404 });
  });

  it('updates lastSeenAt on the device record after a write', async () => {
    const { pool, profiles } = fakePool();
    const created = await createDeviceToken(pool, { workspace, owner, label: 'Scale', scopes: ['ingest'] });
    await ingestDeviceEvent(pool, { workspace, owner, device: created.device, tableName: 'Reading', values: { pages: 3 } });
    const list = (profiles.get(workspace)?.deviceTokensByUser as Record<string, Array<{ lastSeenAt?: string }>>)[owner];
    expect(list?.[0]?.lastSeenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('refuses an invalid time zone', async () => {
    const { pool } = fakePool();
    await expect(ingestDeviceEvent(pool, {
      workspace, owner, device: device(), tableName: 'Reading', values: { pages: 1 }, timeZone: 'Not/AZone'
    })).rejects.toMatchObject({ status: 400 });
  });
});

describe('hashDeviceToken', () => {
  it('is a sha256 hex digest', () => {
    expect(hashDeviceToken('vnt_dev_x')).toMatch(/^[a-f0-9]{64}$/);
    expect(hashDeviceToken('vnt_dev_x')).not.toBe('vnt_dev_x');
  });
});
