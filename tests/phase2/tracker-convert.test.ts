import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import { reviseTracker, saveEntry, saveTracker, type TrackerRevision } from '../../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const home = mkdtempSync(join(tmpdir(), 'tracker-convert-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let owner: Pool | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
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

type StoredRow = {
  id: string;
  tracker_id: string;
  contract_version: number;
  values: Record<string, unknown>;
};

async function storedRows(ownerName: string, trackerName: string): Promise<StoredRow[]> {
  const { rows } = await owner!.query<StoredRow>(
    `SELECT e.id, e.tracker_id, e.contract_version, e.values
     FROM tracker_entries e
     JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE e.workspace = $1 AND e.owner = $2 AND lower(c.name) = lower($3)
     ORDER BY e.occurred_at, e.id`,
    [workspace, ownerName, trackerName]
  );
  return rows;
}

async function contractVersions(ownerName: string, trackerName: string) {
  const { rows } = await owner!.query<{ version: number; fields: Array<{ name: string }> }>(
    'SELECT version, fields FROM tracker_contracts WHERE workspace=$1 AND owner=$2 AND lower(name)=lower($3) ORDER BY version',
    [workspace, ownerName, trackerName]
  );
  return rows;
}

function identity(rows: StoredRow[]) {
  return rows.map(row => ({ id: row.id, trackerId: row.tracker_id, version: Number(row.contract_version) }));
}

it('copies a present value onto an empty field and leaves a gap empty', async () => {
  if (!runtime || !owner) throw new Error('database did not start');
  const tracker = await saveTracker(runtime, workspace, 'owner', {
    name: 'Reading',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false },
      { name: 'done', label: 'Done', type: 'boolean', required: false }
    ]
  });
  const save = (values: Record<string, unknown>, day: string, key: string, trackerId = tracker.id) => saveEntry(
    runtime!, workspace, 'owner', 'owner', trackerId, values, `${day}T04:00:00.000Z`, 'Asia/Kolkata', key
  );
  const filled = await save({ on_date: '2026-11-01', pages: 12, done: true }, '2026-11-01', 'convert-filled');
  const gap = await save({ on_date: '2026-11-02' }, '2026-11-02', 'convert-gap');
  const zero = await save({ on_date: '2026-11-03', pages: 0, done: false }, '2026-11-03', 'convert-zero');
  const nullSource = await save({ on_date: '2026-11-04', pages: 1 }, '2026-11-04', 'convert-null-source');
  const nullDestination = await save({ on_date: '2026-11-05', pages: 6, done: true }, '2026-11-05', 'convert-null-dest');
  const withCount = await reviseTracker(runtime, workspace, 'owner', 'Reading', {
    add: { name: 'page_count', label: 'Page count', type: 'number', required: false }
  });
  const withFinished = await reviseTracker(runtime, workspace, 'owner', 'Reading', {
    add: { name: 'finished', label: 'Finished', type: 'boolean', required: false }
  });
  const later = await save({ on_date: '2026-11-06', pages: 5, done: true }, '2026-11-06', 'convert-later', withFinished.id);
  const kept = await save(
    { on_date: '2026-11-07', pages: 4, page_count: 0, done: true, finished: false },
    '2026-11-07', 'convert-kept', withFinished.id
  );
  await owner.query(`UPDATE tracker_entries SET values = jsonb_set(values, '{pages}', 'null'::jsonb) WHERE id=$1`, [nullSource.id]);
  await owner.query(`UPDATE tracker_entries SET values = jsonb_set(values, '{page_count}', 'null'::jsonb) WHERE id=$1`, [nullDestination.id]);

  const beforeCopy = await storedRows('owner', 'Reading');
  expect(beforeCopy.find(row => row.id === filled.id)?.values).toEqual({ on_date: '2026-11-01', pages: 12, done: true });
  expect(beforeCopy.find(row => row.id === gap.id)?.values).toEqual({ on_date: '2026-11-02' });

  const steps = await saveTracker(runtime, workspace, 'owner', {
    name: 'Steps',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false }
    ]
  });
  const stepsEntry = await saveEntry(
    runtime, workspace, 'owner', 'owner', steps.id,
    { on_date: '2026-11-01', pages: 3 }, '2026-11-01T04:00:00.000Z', 'Asia/Kolkata', 'convert-steps'
  );
  const other = await saveTracker(runtime, workspace, 'else', {
    name: 'Reading',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false }
    ]
  });
  const otherEntry = await saveEntry(
    runtime, workspace, 'else', 'else', other.id,
    { on_date: '2026-11-01', pages: 9 }, '2026-11-01T04:00:00.000Z', 'Asia/Kolkata', 'convert-else'
  );

  const pagesCopy: TrackerRevision = { convert: { from: 'pages', to: 'page_count' } };
  const copiedPages = await reviseTracker(runtime, workspace, 'owner', 'reading', pagesCopy);
  const doneCopy: TrackerRevision = { convert: { from: 'done', to: 'finished' } };
  const copiedDone = await reviseTracker(runtime, workspace, 'owner', 'Reading', doneCopy);
  expect(withCount.version).toBe(2);
  expect(copiedPages.version).toBe(4);
  expect(copiedDone.version).toBe(5);
  expect(copiedDone.fields.map(field => field.name)).toEqual(['on_date', 'pages', 'done', 'page_count', 'finished']);
  const versions = await contractVersions('owner', 'Reading');
  expect(versions.map(row => Number(row.version))).toEqual([1, 2, 3, 4, 5]);
  expect(versions[0]?.fields.map(field => field.name)).toEqual(['on_date', 'pages', 'done']);
  expect(versions[1]?.fields.map(field => field.name)).toEqual(['on_date', 'pages', 'done', 'page_count']);

  const after = await storedRows('owner', 'Reading');
  expect(identity(after)).toEqual(identity(beforeCopy));
  expect(after.find(row => row.id === filled.id)?.values).toEqual({ on_date: '2026-11-01', pages: 12, done: true, page_count: 12, finished: true });
  expect(after.find(row => row.id === gap.id)?.values).toEqual({ on_date: '2026-11-02' });
  expect(after.find(row => row.id === zero.id)?.values).toEqual({ on_date: '2026-11-03', pages: 0, done: false, page_count: 0, finished: false });
  expect(after.find(row => row.id === nullSource.id)?.values).toEqual({ on_date: '2026-11-04', pages: null });
  expect(after.find(row => row.id === nullDestination.id)?.values).toEqual({ on_date: '2026-11-05', pages: 6, done: true, page_count: 6, finished: true });
  expect(after.find(row => row.id === later.id)?.values).toEqual({ on_date: '2026-11-06', pages: 5, done: true, page_count: 5, finished: true });
  expect(after.find(row => row.id === kept.id)?.values).toEqual({ on_date: '2026-11-07', pages: 4, page_count: 0, done: true, finished: false });
  expect(after.find(row => row.id === later.id)?.tracker_id).toBe(withFinished.id);
  expect(Number(after.find(row => row.id === filled.id)?.contract_version)).toBe(1);
  expect(Number(after.find(row => row.id === later.id)?.contract_version)).toBe(3);

  const stepsRows = await storedRows('owner', 'Steps');
  expect(stepsRows).toHaveLength(1);
  expect(stepsRows[0]?.values).toEqual({ on_date: '2026-11-01', pages: 3 });
  expect(stepsRows[0]?.id).toBe(stepsEntry.id);
  const otherRows = await storedRows('else', 'Reading');
  expect(otherRows[0]?.values).toEqual({ on_date: '2026-11-01', pages: 9 });
  expect(otherRows[0]?.id).toBe(otherEntry.id);
  expect((await contractVersions('else', 'Reading')).map(row => Number(row.version))).toEqual([1]);

  const again = await reviseTracker(runtime, workspace, 'owner', 'Reading', pagesCopy);
  expect(again.version).toBe(6);
  expect(identity(await storedRows('owner', 'Reading'))).toEqual(identity(beforeCopy));
  expect((await storedRows('owner', 'Reading')).find(row => row.id === kept.id)?.values.page_count).toBe(0);

  const limited = await reviseTracker(runtime, workspace, 'owner', 'Reading', {
    limit: { field: 'page_count', value: 40, direction: 'at-least', period: 'day' }
  });
  expect(limited.version).toBe(7);
  expect(limited.fields.find(field => field.name === 'page_count')?.limit).toEqual({ value: 40, direction: 'at-least', period: 'day' });
  const beforeLimit = after.map(row => ({ id: row.id, values: row.values }));
  const afterLimit = await storedRows('owner', 'Reading');
  expect(afterLimit.map(row => ({ id: row.id, values: row.values }))).toEqual(beforeLimit);

  const versionCount = (await contractVersions('owner', 'Reading')).length;
  await expect(reviseTracker(runtime, workspace, 'owner', 'Reading', { convert: { from: 'Pages', to: 'page_count' } })).rejects.toThrow();
  await expect(reviseTracker(runtime, workspace, 'owner', 'Reading', { convert: { from: 'page-count', to: 'page_count' } })).rejects.toThrow();
  await expect(reviseTracker(runtime, workspace, 'owner', 'Reading', { convert: { from: 'pages', to: 'nope' } })).rejects.toThrow(/No field named nope/);
  await expect(reviseTracker(runtime, workspace, 'owner', 'Reading', { convert: { from: 'nope', to: 'page_count' } })).rejects.toThrow(/No field named nope/);
  expect((await contractVersions('owner', 'Reading')).length).toBe(versionCount);
}, 60_000);

it('keeps a removed field on old rows and refuses to copy it', async () => {
  if (!runtime || !owner) throw new Error('database did not start');
  const tracker = await saveTracker(runtime, workspace, 'owner', {
    name: 'Shelf',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'note', label: 'Note', type: 'text', required: false }
    ]
  });
  const entry = await saveEntry(
    runtime, workspace, 'owner', 'owner', tracker.id,
    { on_date: '2026-11-08', note: 'alpha' }, '2026-11-08T04:00:00.000Z', 'Asia/Kolkata', 'convert-shelf'
  );
  await reviseTracker(runtime, workspace, 'owner', 'Shelf', {
    add: { name: 'title', label: 'Title', type: 'text', required: false }
  });
  const removed = await reviseTracker(runtime, workspace, 'owner', 'Shelf', { remove: 'note' });
  expect(removed.version).toBe(3);
  expect(removed.fields.some(field => field.name === 'note')).toBe(false);
  const kept = await storedRows('owner', 'Shelf');
  expect(kept).toHaveLength(1);
  expect(kept[0]?.values).toEqual({ on_date: '2026-11-08', note: 'alpha' });
  expect(kept[0]?.tracker_id).toBe(tracker.id);
  expect(Number(kept[0]?.contract_version)).toBe(1);
  await expect(reviseTracker(runtime, workspace, 'owner', 'Shelf', { convert: { from: 'note', to: 'title' } })).rejects.toThrow(/No field named note/);
  expect((await contractVersions('owner', 'Shelf')).map(row => Number(row.version))).toEqual([1, 2, 3]);
  expect((await storedRows('owner', 'Shelf'))[0]?.values).toEqual({ on_date: '2026-11-08', note: 'alpha' });
  expect(entry.id).toBe(kept[0]?.id);
}, 60_000);
