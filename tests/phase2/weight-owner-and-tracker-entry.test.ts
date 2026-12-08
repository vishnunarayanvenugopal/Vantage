import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import type { PageReader } from '../../apps/health-web/src/store-adapter.js';
import { listWeightWindow, postgresWeight } from '../../apps/health-web/src/storage.js';
import { readWeightReadings } from '../../apps/health-web/src/store-adapter.js';
import { correctEntry, listEntries, removeEntry, saveEntry, saveTracker } from '../../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const day = { localDate: '2026-11-25', timeZone: 'Asia/Kolkata' };
const migration = readFileSync('governance/personal-stable/024-weight-owner.sql', 'utf8');

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let owner: Pool | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  owner = new Pool({ connectionString: database.ownerUrl });
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await owner?.end();
  await database?.close();
}, 60_000);

function weightEntry(id: string, kg: number) {
  return {
    id,
    occurredAt: '2026-11-25T02:30:00.000Z',
    timeZone: 'Asia/Kolkata',
    localDate: '2026-11-25',
    weightKg: kg,
    idempotencyKey: id,
    source: 'synthetic-manual'
  };
}

async function insertWeight(pool: Pool, account: string | null, id: string, kg: number) {
  const entry = JSON.stringify(weightEntry(id, kg));
  if (account === null) {
    await pool.query(
      'INSERT INTO weight_measurements (workspace, retry_key, fingerprint, entry) VALUES ($1,$2,$3,$4)',
      [workspace, id, id, entry]
    );
    return;
  }
  await pool.query(
    'INSERT INTO weight_measurements (workspace, owner, retry_key, fingerprint, entry) VALUES ($1,$2,$3,$4,$5)',
    [workspace, account, id, id, entry]
  );
}

async function readings(pool: Pool, account: string) {
  const result = await readWeightReadings({
    day,
    options: { pool, workspace, owner: account },
    query: { id: 'weight', source: 'health.weight.readings@1', params: { days: 28 } }
  } as PageReader);
  return result.rows.map(row => row.weightKg);
}

it('reads weight when owner is missing and filters when the column exists', async () => {
  if (!owner || !runtime) throw new Error('database did not start');
  await insertWeight(owner, 'member-a', 'w-member-a', 82.4);
  await insertWeight(owner, 'other', 'w-other', 70);
  expect(await readings(runtime, 'member-a')).toEqual([82.4]);
  const repo = postgresWeight(runtime);
  expect((await repo.list(workspace, 'member-a')).map(row => row.weightKg)).toEqual([82.4]);
  expect((await repo.findRetry(workspace, 'other', 'w-member-a'))).toBeUndefined();
  expect((await listWeightWindow(runtime, workspace, 'member-a', '2026-11-01', day.localDate, day.timeZone)).map(row => row.weightKg)).toEqual([82.4]);

  await owner.query('ALTER TABLE weight_measurements DROP COLUMN owner');
  expect(await readings(runtime, 'member-a')).toEqual([70, 82.4]);
  expect((await repo.list(workspace, 'member-a')).map(row => row.weightKg).sort()).toEqual([70, 82.4]);
  expect((await repo.findRetry(workspace, 'member-a', 'w-member-a'))?.entry.weightKg).toBe(82.4);

  await owner.query(migration);
  await insertWeight(owner, 'member-a', 'w-member-a-2', 81);
  await insertWeight(owner, 'other', 'w-other-2', 60);
  expect(await readings(runtime, 'member-a')).toEqual([81]);
  await owner.query(migration);
  expect(await readings(runtime, 'member-a')).toEqual([81]);
}, 120_000);

it('corrects and removes one tracker entry', async () => {
  if (!runtime || !owner) throw new Error('database did not start');
  const tracker = await saveTracker(runtime, workspace, 'owner', {
    name: 'Supplements',
    timeField: 'taken_on',
    fields: [
      { name: 'taken_on', label: 'Taken on', type: 'date', required: true },
      { name: 'collagen', label: 'Collagen', type: 'number', unit: 'scoop', required: false },
      { name: 'creatine', label: 'Creatine', type: 'number', unit: 'spoon', required: false }
    ]
  });
  const saved = await saveEntry(
    runtime, workspace, 'owner', 'owner', tracker.id,
    { taken_on: '2026-11-25', collagen: 1, creatine: 1 },
    '2026-11-25T12:00:00.000Z', 'Asia/Kolkata', 'supplements-1'
  );
  const corrected = await correctEntry(runtime, workspace, 'owner', saved.id, { collagen: 2 });
  expect(corrected.values).toMatchObject({ taken_on: '2026-11-25', collagen: 2, creatine: 1 });
  const listed = await listEntries(runtime, workspace, 'owner', 'Supplements', '2026-11-01T00:00:00.000Z', 20);
  expect(listed).toHaveLength(1);
  expect(listed[0]?.id).toBe(saved.id);
  expect(listed[0]?.values).toMatchObject({ collagen: 2, creatine: 1 });
  await expect(correctEntry(runtime, workspace, 'owner', saved.id, { collagen: -1 })).rejects.toThrow();
  expect((await listEntries(runtime, workspace, 'owner', 'Supplements', '2026-11-01T00:00:00.000Z', 20))[0]?.values).toMatchObject({ collagen: 2 });
  await expect(removeEntry(runtime, workspace, 'other', saved.id)).rejects.toThrow(/entry unavailable/);
  expect(await removeEntry(runtime, workspace, 'owner', saved.id)).toEqual({ id: saved.id });
  expect(await listEntries(runtime, workspace, 'owner', 'Supplements', '2026-11-01T00:00:00.000Z', 20)).toEqual([]);
  await expect(removeEntry(runtime, workspace, 'owner', saved.id)).rejects.toThrow(/entry unavailable/);

  await expect(owner.query(
    'INSERT INTO conversation_pending(workspace, owner, kind, payload) VALUES ($1,$2,$3,$4)',
    ['pending-tracker-correct', 'owner', 'tracker-correct', '{}']
  )).resolves.toMatchObject({ rowCount: 1 });
  await expect(owner.query(
    'INSERT INTO conversation_pending(workspace, owner, kind, payload) VALUES ($1,$2,$3,$4)',
    ['pending-tracker-remove', 'owner', 'tracker-remove', '{}']
  )).rejects.toMatchObject({ code: '23514' });
}, 60_000);
