import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const today = '2026-11-27';
const home = mkdtempSync(join(tmpdir(), 'combined-board-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
  const reading = await saveTracker(runtime, workspace, person, {
    name: 'Reading', timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false }
    ]
  });
  const hold = await saveTracker(runtime, workspace, person, {
    name: 'Hold', timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'count', label: 'Count', type: 'number', required: false }
    ]
  });
  await saveEntry(runtime, workspace, person, person, reading.id, { on_date: '2026-11-26', pages: 20 }, '2026-11-26T12:00:00.000Z', 'Asia/Kolkata', 'read-26');
  await saveEntry(runtime, workspace, person, person, reading.id, { on_date: today, pages: 15 }, `${today}T12:00:00.000Z`, 'Asia/Kolkata', 'read-27');
  await saveEntry(runtime, workspace, person, person, hold.id, { on_date: '2026-11-26', count: 5 }, '2026-11-26T12:00:00.000Z', 'Asia/Kolkata', 'hold-26');
  await saveEntry(runtime, workspace, person, person, hold.id, { on_date: today, count: 4 }, `${today}T12:00:00.000Z`, 'Asia/Kolkata', 'hold-27');
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

function turn(message: string, sessionKey: string, generate: ConversationTurnInput['generate']): ConversationTurnInput {
  if (!runtime) throw new Error('database did not start');
  return {
    pool: runtime, workspace, owner: person, sessionKey, message,
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never, context: undefined as never, composer: undefined as never,
    registered: false, allowUi: true, generate
  };
}

const proposal = JSON.stringify({
  action: 'tools',
  calls: [{
    tool: 'table.improve',
    input: {
      name: 'Reading',
      calculations: [{
        name: 'Gap', unit: 'pages', expression: 'read - held',
        inputs: {
          read: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'day' },
          held: { table: 'Hold', field: 'count', aggregate: 'latest', period: 'day' }
        }
      }],
      goals: [{ calculation: 'Gap', comparator: 'at-least', value: 10, period: 'day' }]
    }
  }]
});
const asked = JSON.stringify({ action: 'final', reply: 'I can store Gap as pages minus the hold count, with a goal of 10. Yes?', did: ['staged'], tables: ['Reading'], asksToSave: true });
const shown = JSON.stringify({ action: 'final', reply: 'Here is the combined line.', did: ['read'], tables: ['Reading'] });

it('stores a calculation across two tables from a chat yes, then draws its line and goal', async () => {
  const proposed = await conversationTurn(turn(
    'Combine Reading and Hold. Gap is pages minus the hold count, and I want at least 10 a day.',
    'combine-propose',
    async messages => ({ text: messages.some(item => item.content.includes('toolResults')) ? asked : proposal, model: 'test' })
  ));
  expect(proposed.reply).toMatch(/Yes/);

  const saved = await conversationTurn(turn('yes', 'combine-propose', undefined));
  expect(saved.reply.toLowerCase()).toMatch(/saved|stored|reading/);

  const viewed = await conversationTurn(turn(
    'show the reading dashboard',
    'combine-view',
    async messages => ({
      text: messages.some(item => item.content.includes('toolResults')) ? shown : JSON.stringify({
        action: 'tools', calls: [{ tool: 'page.insight', input: { name: 'Reading', period: 'week' } }]
      }),
      model: 'test'
    })
  ));
  const lines = (viewed.ui as { compact?: { lines?: Array<{ name: string; target?: number; points: Array<{ day: string; value: number }> }> } } | undefined)?.compact?.lines ?? [];
  const gap = lines.find(line => line.name === 'Gap');
  expect(gap?.target).toBe(10);
  expect(gap?.points).toEqual(expect.arrayContaining([
    { day: '2026-11-26', value: 15 },
    { day: today, value: 11 }
  ]));
}, 60_000);
