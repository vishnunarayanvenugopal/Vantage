import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import { clearPending, loadPending } from '../../apps/health-web/src/conversation-pending.js';
import { conversationTurn, type ConversationTurnInput } from '../../apps/health-web/src/conversation-runtime.js';
import { builtinTools } from '../../apps/health-web/src/tool-registry.js';
import { listTrackers, reviseTracker, saveEntry, saveTracker, trackerContract, trackerSavedReply } from '../../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const migration = readFileSync('governance/personal-stable/028-tracker-goals.sql', 'utf8');
const home = mkdtempSync(join(tmpdir(), 'tracker-goals-'));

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

const reading = {
  name: 'Reading',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date' as const, required: true },
    { name: 'pages', label: 'Pages', type: 'number' as const, required: false, limit: { value: 10, direction: 'at-most' as const, period: 'entry' as const } },
    { name: 'minutes', label: 'Minutes', type: 'number' as const, required: false, limit: { value: 30, direction: 'at-least' as const, period: 'day' as const } },
    { name: 'reps', label: 'Reps', type: 'number' as const, required: false, limit: { value: 20, direction: 'at-most' as const, period: 'week' as const } }
  ]
};

it('keeps a limit on a numeric field and leaves the health goal contract alone', () => {
  const parsed = trackerContract.parse(reading);
  const pages = parsed.fields.find(field => field.name === 'pages');
  expect(pages?.limit).toEqual({ value: 10, direction: 'at-most', period: 'entry' });
  expect('limit' in (parsed.fields.find(field => field.name === 'on_date') ?? {})).toBe(false);
  expect(() => trackerContract.parse({
    name: 'Notes',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'note', label: 'Note', type: 'text', required: false, limit: { value: 1, direction: 'at-most', period: 'entry' } }
    ]
  })).toThrow(/numeric/);
  expect(builtinTools.some(tool => tool.name === 'tracker.revise')).toBe(true);
  expect(builtinTools.some(tool => tool.name === 'table.query')).toBe(true);
  expect(builtinTools.some(tool => tool.name === 'table.change')).toBe(true);
  expect(builtinTools.some(tool => tool.name === 'food.propose')).toBe(false);
  expect(builtinTools.some(tool => tool.name === 'weight.propose')).toBe(false);
  const reply = trackerSavedReply('Reading', [{
    field: 'pages', label: 'Pages', value: 10, direction: 'at-most', period: 'entry', total: 12, relation: 'over'
  }]);
  expect(reply).toBe('Saved the Reading entry. Pages 12, over the limit of 10.');
  expect(reply).not.toMatch(/calor|protein|weight|kg/i);
});

it('saves a new contract version and compares the period that was asked for', async () => {
  if (!runtime || !owner) throw new Error('database did not start');
  const tracker = await saveTracker(runtime, workspace, 'owner', reading);
  expect(tracker.version).toBe(1);
  const monday = await saveEntry(
    runtime, workspace, 'owner', 'owner', tracker.id,
    { on_date: '2026-11-23', pages: 12, minutes: 10, reps: 8 },
    '2026-11-23T04:00:00.000Z', 'Asia/Kolkata', 'reading-mon-1'
  );
  expect(monday.limits).toEqual([
    { field: 'pages', label: 'Pages', value: 10, direction: 'at-most', period: 'entry', total: 12, relation: 'over' },
    { field: 'minutes', label: 'Minutes', value: 30, direction: 'at-least', period: 'day', total: 10, relation: 'under' },
    { field: 'reps', label: 'Reps', value: 20, direction: 'at-most', period: 'week', total: 8, relation: 'under' }
  ]);
  const later = await saveEntry(
    runtime, workspace, 'owner', 'owner', tracker.id,
    { on_date: '2026-11-23', pages: 4, minutes: 25, reps: 9 },
    '2026-11-23T05:00:00.000Z', 'Asia/Kolkata', 'reading-mon-2'
  );
  expect(later.limits.find(item => item.field === 'pages')).toMatchObject({ total: 4, relation: 'under', period: 'entry' });
  expect(later.limits.find(item => item.field === 'minutes')).toMatchObject({ total: 35, relation: 'over', period: 'day' });
  expect(later.limits.find(item => item.field === 'reps')).toMatchObject({ total: 17, relation: 'under', period: 'week' });
  const wednesday = await saveEntry(
    runtime, workspace, 'owner', 'owner', tracker.id,
    { on_date: '2026-11-25', reps: 5 },
    '2026-11-25T04:00:00.000Z', 'Asia/Kolkata', 'reading-wed'
  );
  expect(wednesday.limits).toEqual([
    { field: 'reps', label: 'Reps', value: 20, direction: 'at-most', period: 'week', total: 22, relation: 'over' }
  ]);
  const nextWeek = await saveEntry(
    runtime, workspace, 'owner', 'owner', tracker.id,
    { on_date: '2026-11-30', reps: 4 },
    '2026-11-30T04:00:00.000Z', 'Asia/Kolkata', 'reading-next'
  );
  expect(nextWeek.limits).toEqual([
    { field: 'reps', label: 'Reps', value: 20, direction: 'at-most', period: 'week', total: 4, relation: 'under' }
  ]);

  const versionOf = async (id: string) => {
    const { rows } = await runtime!.query<{ contract_version: number }>('SELECT contract_version FROM tracker_entries WHERE id=$1', [id]);
    return Number(rows[0]?.contract_version);
  };
  expect(await versionOf(monday.id)).toBe(1);
  await expect(reviseTracker(runtime, workspace, 'owner', 'Reading', { remove: 'on_date' })).rejects.toThrow(/date field stays/);
  const revised = await reviseTracker(runtime, workspace, 'owner', 'Reading', {
    limit: { field: 'pages', value: 40, direction: 'at-least', period: 'day' }
  });
  expect(revised.version).toBe(2);
  expect(revised.fields.find(field => field.name === 'pages')?.limit).toEqual({ value: 40, direction: 'at-least', period: 'day' });
  const stored = await owner.query<{ version: number; fields: Array<{ name: string; limit?: { value: number } }> }>(
    'SELECT version, fields FROM tracker_contracts WHERE workspace=$1 AND name=$2 ORDER BY version',
    [workspace, 'Reading']
  );
  expect(stored.rows.map(row => row.version)).toEqual([1, 2]);
  expect(stored.rows[0]?.fields.find(field => field.name === 'pages')?.limit?.value).toBe(10);
  const current = (await listTrackers(runtime, workspace, 'owner')).find(item => item.name === 'Reading');
  expect(current?.version).toBe(2);
  expect(current?.id).toBe(revised.id);
  const after = await saveEntry(
    runtime, workspace, 'owner', 'owner', revised.id,
    { on_date: '2026-11-30', pages: 12 },
    '2026-11-30T06:00:00.000Z', 'Asia/Kolkata', 'reading-after-revise'
  );
  expect(await versionOf(after.id)).toBe(2);
  expect(await versionOf(monday.id)).toBe(1);
  expect(after.limits.find(item => item.field === 'pages')).toMatchObject({ value: 40, period: 'day', total: 12, relation: 'under' });
}, 60_000);

it('proposes tracker.revise and saves the next version only after yes', async () => {
  if (!runtime) throw new Error('database did not start');
  const shelf = await saveTracker(runtime, workspace, 'owner', {
    name: 'Shelf',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'notes', label: 'Notes', type: 'text', required: false }
    ]
  });
  const script = [
    JSON.stringify({ action: 'tools', calls: [
      { tool: 'tracker.revise', input: { name: 'Shelf', remove: 'notes' } },
      { tool: 'change.confirm', input: {} }
    ] }),
    JSON.stringify({ action: 'final', reply: 'Say yes before I save that version.' })
  ];
  let step = 0;
  const base = {
    pool: runtime,
    workspace,
    owner: 'owner',
    day: { localDate: '2026-11-26', timeZone: 'Asia/Kolkata' },
    router: undefined as never,
    context: undefined as never,
    composer: undefined as never,
    registered: false,
    allowUi: false
  } satisfies Partial<ConversationTurnInput>;
  const proposed = await conversationTurn({
    ...base,
    sessionKey: 'tracker-revise-propose',
    message: 'drop notes from shelf',
    generate: async () => ({ text: script[step++] ?? '{"action":"final","reply":"ok"}', model: 'test' })
  });
  expect(proposed.reply).toMatch(/Say yes/);
  expect(proposed.pending?.kind).toBe('tracker-revise');
  expect((await listTrackers(runtime, workspace, 'owner')).find(item => item.name === 'Shelf')?.version).toBe(1);
  const saved = await conversationTurn({
    ...base,
    sessionKey: 'tracker-revise-yes',
    message: 'yes',
    generate: undefined
  });
  expect(saved.reply).toBe('Saved version 2 of the Shelf tracker.');
  const current = (await listTrackers(runtime, workspace, 'owner')).find(item => item.name === 'Shelf');
  expect(current?.version).toBe(2);
  expect(current?.fields.some(field => field.name === 'notes')).toBe(false);
  expect(current?.id).not.toBe(shelf.id);
  const old = await owner!.query<{ fields: Array<{ name: string }> }>(
    'SELECT fields FROM tracker_contracts WHERE id=$1',
    [shelf.id]
  );
  expect(old.rows[0]?.fields.some(field => field.name === 'notes')).toBe(true);
  await clearPending(runtime, workspace);
  expect(await loadPending(runtime, workspace)).toBeUndefined();
}, 60_000);

it('allows the tracker-revise pending kind and keeps the other kinds', async () => {
  if (!owner) throw new Error('database did not start');
  await owner.query(migration);
  await owner.query(migration);
  await expect(owner.query(
    'INSERT INTO conversation_pending(workspace, owner, kind, payload) VALUES ($1,$2,$3,$4)',
    ['pending-tracker-revise', 'owner', 'tracker-revise', '{"kind":"tracker-revise","name":"Shelf","remove":"notes"}']
  )).resolves.toMatchObject({ rowCount: 1 });
  await expect(owner.query(
    'INSERT INTO conversation_pending(workspace, owner, kind, payload) VALUES ($1,$2,$3,$4)',
    ['pending-tracker-goal', 'owner', 'tracker-goal', '{}']
  )).rejects.toMatchObject({ code: '23514' });
  await expect(owner.query(
    'INSERT INTO conversation_pending(workspace, owner, kind, payload) VALUES ($1,$2,$3,$4)',
    ['pending-food-still', 'owner', 'food-commit', '{}']
  )).resolves.toMatchObject({ rowCount: 1 });
}, 60_000);
