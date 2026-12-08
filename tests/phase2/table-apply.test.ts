import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { applyRowChange, undoLastChange } from '../../apps/health-web/src/table-apply.js';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import type { TableRow } from '../../apps/health-web/src/table-query.js';

const workspace = 'synthetic-personal';
const at = '2026-11-25T02:30:00.000Z';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

async function seed(pool: Pool, owner: string, bodies: string[]) {
  const trackerId = randomUUID();
  await pool.query(
    `INSERT INTO tracker_contracts (id, workspace, owner, name, version, time_field, fields)
     VALUES ($1,$2,$3,'Notes',1,'on_date',$4::jsonb)`,
    [trackerId, workspace, owner, JSON.stringify([
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'body', label: 'Body', type: 'text', required: true }
    ])]
  );
  const rows: TableRow[] = [];
  for (const body of bodies) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO tracker_entries (id, workspace, owner, writer, tracker_id, contract_version, occurred_at, time_zone, values, retry_key)
       VALUES ($1,$2,$3,$3,$4,1,$5,'Asia/Kolkata',$6::jsonb,$7)`,
      [id, workspace, owner, trackerId, at, JSON.stringify({ on_date: '2026-11-25', body }), randomUUID()]
    );
    rows.push({ id, at, values: { on_date: '2026-11-25', body } });
  }
  return { trackerId, rows };
}

async function bodies(pool: Pool, owner: string, trackerId: string) {
  const { rows } = await pool.query(
    `SELECT values->>'body' AS body FROM tracker_entries
     WHERE workspace=$1 AND owner=$2 AND tracker_id=$3 ORDER BY values->>'body'`,
    [workspace, owner, trackerId]
  );
  return rows.map(row => String(row.body));
}

it('restores two deleted rows', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'notes-delete';
  const { trackerId, rows } = await seed(runtime, owner, ['alpha', 'beta', 'gamma']);
  const after = rows.filter(row => row.values.body === 'gamma');
  const applied = await applyRowChange(runtime, workspace, owner, trackerId, rows, after, 'delete');
  expect(applied.deleted).toBe(2);
  expect(await bodies(runtime, owner, trackerId)).toEqual(['gamma']);
  const undone = await undoLastChange(runtime, workspace, owner, trackerId);
  expect(undone).toMatchObject({ id: applied.id, deleted: 2, updated: 0, inserted: 0 });
  expect(await bodies(runtime, owner, trackerId)).toEqual(['alpha', 'beta', 'gamma']);
});

it('restores updated values', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'notes-update';
  const { trackerId, rows } = await seed(runtime, owner, ['keep', 'edit']);
  const after = rows.map(row => row.values.body === 'edit'
    ? { id: row.id, at: row.at, values: { on_date: '2026-11-25', body: 'changed' } }
    : row);
  const applied = await applyRowChange(runtime, workspace, owner, trackerId, rows, after, 'update');
  expect(applied.updated).toBe(1);
  expect(await bodies(runtime, owner, trackerId)).toEqual(['changed', 'keep']);
  await undoLastChange(runtime, workspace, owner, trackerId);
  expect(await bodies(runtime, owner, trackerId)).toEqual(['edit', 'keep']);
});

it('restores a merge that removed one row and updated another', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'notes-merge';
  const { trackerId, rows } = await seed(runtime, owner, ['left', 'right']);
  const kept = rows[0]!;
  const after = [{ id: kept.id, at: kept.at, values: { on_date: '2026-11-25', body: 'joined' } }];
  const applied = await applyRowChange(runtime, workspace, owner, trackerId, rows, after, 'merge');
  expect(applied).toMatchObject({ deleted: 1, updated: 1, inserted: 0 });
  expect(await bodies(runtime, owner, trackerId)).toEqual(['joined']);
  await undoLastChange(runtime, workspace, owner, trackerId);
  expect(await bodies(runtime, owner, trackerId)).toEqual(['left', 'right']);
});

it('keeps only the newest 20 undo rows', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'notes-cap';
  const { trackerId, rows } = await seed(runtime, owner, ['note']);
  const source = rows[0]!;
  for (let index = 0; index < 21; index += 1) {
    const prior = index === 0 ? source : { id: source.id, at: source.at, values: { on_date: '2026-11-25', body: `n${index - 1}` } };
    const next = { id: source.id, at: source.at, values: { on_date: '2026-11-25', body: `n${index}` } };
    await applyRowChange(runtime, workspace, owner, trackerId, [prior], [next], 'update');
  }
  const { rows: saved } = await runtime.query(
    'SELECT count(*)::int AS count FROM table_undo WHERE workspace=$1 AND owner=$2 AND tracker_id=$3',
    [workspace, owner, trackerId]
  );
  expect(saved[0].count).toBe(20);
});

it('leaves rows unchanged when an insert fails', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'notes-fail';
  const { trackerId, rows } = await seed(runtime, owner, ['stay', 'gone']);
  const stay = rows.find(row => row.values.body === 'stay')!;
  const after = [
    stay,
    { id: 'not-a-uuid', at, values: { on_date: '2026-11-25', body: 'extra' } }
  ];
  await expect(applyRowChange(runtime, workspace, owner, trackerId, rows, after, 'delete')).rejects.toThrow();
  expect(await bodies(runtime, owner, trackerId)).toEqual(['gone', 'stay']);
  await expect(undoLastChange(runtime, workspace, owner, trackerId)).rejects.toThrow('nothing to undo');
});
