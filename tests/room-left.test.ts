import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { roomQuestion } from '../apps/health-web/src/room-left.js';
import { saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const today = '2026-11-29';
const home = mkdtempSync(join(tmpdir(), 'room-left-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
  const table = await saveTracker(runtime, workspace, person, {
    name: 'Practice', timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'amount', label: 'Amount', type: 'number', required: false },
      { name: 'unit', label: 'Unit', type: 'text', required: false },
      { name: 'points', label: 'Points', type: 'number', required: false, limit: { value: 100, direction: 'at-most', period: 'day' } }
    ]
  });
  await saveEntry(runtime, workspace, person, person, table.id, { on_date: '2026-11-20', name: 'north', amount: 2, unit: 'piece', points: 20 }, '2026-11-20T12:00:00.000Z', 'Asia/Kolkata', 'north');
  await saveEntry(runtime, workspace, person, person, table.id, { on_date: today, name: 'other', amount: 1, unit: 'piece', points: 40 }, `${today}T12:00:00.000Z`, 'Asia/Kolkata', 'today');
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

it('reads the named things out of a how-much question', () => {
  expect(roomQuestion('how much north and missing can I add today')?.names).toEqual(['north', 'missing']);
  expect(roomQuestion('show the table')).toBeUndefined();
});

it('answers how many fit from the goal and the stored row, not a totals table', async () => {
  if (!runtime) throw new Error('database did not start');
  const input: ConversationTurnInput = {
    pool: runtime, workspace, owner: person, sessionKey: 'room', message: 'how many north can I add today',
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never, context: undefined as never, composer: undefined as never,
    registered: false, allowUi: true
  };
  const turn = await conversationTurn(input);
  expect(turn.reply).toContain('40 of 100');
  expect(turn.reply).toContain('60 left');
  expect(turn.reply).toContain('about 6 piece');
  expect(turn.reply).not.toContain('000000');
});
