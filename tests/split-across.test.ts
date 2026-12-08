import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { undoLastChange } from '../apps/health-web/src/table-apply.js';
import { listTrackers, saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const today = '2026-11-30';
const home = mkdtempSync(join(tmpdir(), 'split-across-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
  await saveTracker(runtime, workspace, person, {
    name: 'Readings', timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'reading', label: 'Reading', type: 'number', required: true }
    ]
  });
  await saveTracker(runtime, workspace, person, {
    name: 'Marks', timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'north_count', label: 'North', type: 'number', required: false },
      { name: 'south_count', label: 'South', type: 'number', required: false }
    ]
  });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

it('splits one log across the tables whose fields it names, and leaves the unnamed field out', async () => {
  if (!runtime) throw new Error('database did not start');
  const input: ConversationTurnInput = {
    pool: runtime, workspace, owner: person, sessionKey: 'split',
    message: 'log my reading today as 84.90 add north as well',
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never, context: undefined as never, composer: undefined as never,
    registered: false, allowUi: true
  };
  const turn = await conversationTurn(input);
  expect(turn.reply).toContain('Readings');
  expect(turn.reply).toContain('84.9');
  expect(turn.reply).toContain('Marks');
  expect(turn.reply).toContain('north_count');
  expect(turn.reply).not.toContain('south_count');
  expect(turn.reply).toContain('| reading | 84.9 |');
  expect(turn.reply).toContain('Saved on');
  expect(turn.reply).not.toContain('Nothing is saved yet');
  expect(turn.undo?.id).toEqual(expect.any(String));
  const readings = (await listTrackers(runtime, workspace, person)).find(item => item.name === 'Readings');
  if (!readings) throw new Error('Readings was not saved');
  await undoLastChange(runtime, workspace, person, readings.id);
  const left = await runtime.query(`SELECT count(*)::int AS n FROM tracker_entries WHERE tracker_id=$1`, [readings.id]);
  expect(left.rows[0].n).toBe(0);
});

it('keeps a unit written before a stored name, and keeps the other amount in the same message', async () => {
  if (!runtime) throw new Error('database did not start');
  const table = await saveTracker(runtime, workspace, person, {
    name: 'Items', timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'amount', label: 'Amount', type: 'number', required: true },
      { name: 'unit', label: 'Unit', type: 'text', required: true },
      { name: 'energy_kcal', label: 'Energy', type: 'number', required: false }
    ]
  });
  await saveEntry(runtime, workspace, person, person, table.id, {
    on_date: '2026-11-20', name: 'milk', amount: 250, unit: 'ml', energy_kcal: 155
  }, `${today}T08:00:00.000Z`, 'Asia/Kolkata', 'stored-milk');
  await saveEntry(runtime, workspace, person, person, table.id, {
    on_date: '2026-11-20', name: 'watermelon seed', amount: 1, unit: 'tsp', energy_kcal: 22
  }, `${today}T08:00:00.000Z`, 'Asia/Kolkata', 'stored-seed');
  const input: ConversationTurnInput = {
    pool: runtime, workspace, owner: person, sessionKey: 'split-unit',
    message: 'add 1 small bowl watermelon and 250ml milk',
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never, context: undefined as never, composer: undefined as never,
    registered: false, allowUi: true
  };
  const turn = await conversationTurn(input);
  expect(turn.reply).toContain('250');
  expect(turn.reply).toContain('ml');
  expect(turn.reply).toContain('155');
  expect(turn.reply).toContain('watermelon');
  expect(turn.reply).toContain('small bowl');
  expect(turn.reply).toContain('| name |');
  expect(turn.reply).toContain('| milk |');
  expect(turn.reply).not.toContain('Missing Unit');
  expect(turn.reply).toContain('Saved on');
  expect(turn.reply).not.toContain('Nothing is saved yet');
});

it('keeps each line as its own row and does not take the next line as a unit', async () => {
  if (!runtime) throw new Error('database did not start');
  const input: ConversationTurnInput = {
    pool: runtime, workspace, owner: person, sessionKey: 'split-lines',
    message: 'add honey 1 tsp\ncollagen\nlemon 0.5\namla 1',
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never, context: undefined as never, composer: undefined as never,
    registered: false, allowUi: true
  };
  await saveEntry(runtime, workspace, person, person, (await listTrackers(runtime, workspace, person)).find(item => item.name === 'Items')!.id, {
    on_date: '2026-11-20', name: 'honey', amount: 1, unit: 'tsp', energy_kcal: 21
  }, `${today}T08:00:00.000Z`, 'Asia/Kolkata', 'stored-honey');
  await saveEntry(runtime, workspace, person, person, (await listTrackers(runtime, workspace, person)).find(item => item.name === 'Items')!.id, {
    on_date: '2026-11-20', name: 'lemon', amount: 0.5, unit: 'count', energy_kcal: 8.5
  }, `${today}T08:00:00.000Z`, 'Asia/Kolkata', 'stored-lemon');
  await saveEntry(runtime, workspace, person, person, (await listTrackers(runtime, workspace, person)).find(item => item.name === 'Items')!.id, {
    on_date: '2026-11-20', name: 'amla', amount: 1, unit: 'count', energy_kcal: 3
  }, `${today}T08:00:00.000Z`, 'Asia/Kolkata', 'stored-amla');
  const turn = await conversationTurn(input);
  expect(turn.reply).toContain('| name |');
  expect(turn.reply).toContain('| honey |');
  expect(turn.reply).toContain('| tsp |');
  expect(turn.reply).not.toContain('tsp collagen');
  expect(turn.reply).toContain('| collagen |');
  expect(turn.reply).toContain('| lemon |');
  expect(turn.reply).toContain('| 0.5 |');
  expect(turn.reply).toContain('| amla |');
  expect(turn.reply.match(/Saved on/g)?.length).toBe(1);
});

it('puts words that match a number column on that column, not on the named table', async () => {
  if (!runtime) throw new Error('database did not start');
  await saveTracker(runtime, workspace, person, {
    name: 'Counts', timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'ink_count', label: 'Ink', type: 'number', required: false }
    ]
  });
  const input: ConversationTurnInput = {
    pool: runtime, workspace, owner: person, sessionKey: 'split-column',
    message: 'add 250ml milk and 1 capsule ink',
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never, context: undefined as never, composer: undefined as never,
    registered: false, allowUi: true
  };
  const turn = await conversationTurn(input);
  expect(turn.reply).toContain('ink_count');
  expect(turn.reply).toContain('Counts');
  expect(turn.reply).not.toContain('| name | ink |');
});
