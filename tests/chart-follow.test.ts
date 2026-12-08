import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { weekContaining } from '../apps/health-web/src/chart-window.js';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const today = '2026-11-27';
const home = mkdtempSync(join(tmpdir(), 'chart-follow-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

function turn(message: string, generate?: ConversationTurnInput['generate']): ConversationTurnInput {
  if (!runtime) throw new Error('database did not start');
  return {
    pool: runtime, workspace, owner: person, sessionKey: 'chart-follow', message,
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never, context: undefined as never, composer: undefined as never,
    registered: false, allowUi: true, ...(generate ? { generate } : {})
  };
}

function script(first: string, after: string): ConversationTurnInput['generate'] {
  return async messages => ({ text: messages.some(item => item.content.includes('toolResults')) ? after : first, model: 'test' });
}

it('a Monday is the start of the week that contains a Sunday', () => {
  expect(weekContaining('2026-11-29')).toEqual({ from: '2026-11-23', to: '2026-11-29' });
});

it('a chat saves a table, draws it, and answers which rows are in the week', async () => {
  const design = JSON.stringify({
    action: 'tools',
    calls: [{
      tool: 'tracker.design',
      input: {
        contract: {
          name: 'Practice', timeField: 'on_date',
          fields: [
            { name: 'on_date', label: 'Date', type: 'date', required: true },
            { name: 'minutes', label: 'Minutes', type: 'number', required: false },
            { name: 'piece', label: 'Piece', type: 'text', required: false }
          ]
        },
        labelField: 'piece',
        goals: [{ field: 'minutes', comparator: 'at-least', value: 30, period: 'day' }],
        blocks: [
          { title: 'Minutes over days', lego: 'ui.area@1', shows: { field: 'minutes', aggregate: 'sum' }, period: 'all' },
          { title: 'Minutes by piece', lego: 'ui.bar-chart@1', shows: { field: 'minutes', aggregate: 'sum' }, period: 'week' }
        ]
      }
    }]
  });
  const askSave = JSON.stringify({ action: 'final', reply: 'I can store Practice with a minutes goal. Yes?', did: ['staged'], tables: ['Practice'], asksToSave: true });
  const proposed = await conversationTurn(turn('Track practice minutes and the piece.', script(design, askSave)));
  expect(proposed.reply).toMatch(/Yes/);

  const saved = await conversationTurn(turn('yes'));
  expect(saved.reply.toLowerCase()).toMatch(/saved|stored/);

  const rows = JSON.stringify({
    action: 'tools',
    calls: [{
      tool: 'tracker.propose',
      input: {
        name: 'Practice',
        rows: [
          { on_date: '2026-11-25', minutes: 20, piece: 'scale' },
          { on_date: today, minutes: 40, piece: 'song' }
        ]
      }
    }]
  });
  const askRows = JSON.stringify({ action: 'final', reply: 'Ready to save both rows. Yes?', did: ['staged'], tables: ['Practice'], asksToSave: true });
  const staged = await conversationTurn(turn('20 minutes of scale on 25 Nov and 40 minutes of song today.', script(rows, askRows)));
  expect(staged.reply).toMatch(/Yes/);
  const stored = await conversationTurn(turn('yes'));
  expect(stored.reply.toLowerCase()).toMatch(/saved/);

  const shown = JSON.stringify({ action: 'final', reply: 'Here is Practice.', did: ['read'], tables: ['Practice'] });
  const viewed = await conversationTurn(turn(
    'show Practice',
    script(JSON.stringify({ action: 'tools', calls: [{ tool: 'page.insight', input: { name: 'Practice', period: 'week' } }] }), shown)
  ));
  const page = viewed.ui as { pageSpec?: { components?: Array<{ title?: string; draw?: string; lego?: string }> }; data?: { queries?: Array<{ meta?: { entries?: Array<{ localDate?: string }> } }> } } | undefined;
  const pictures = (page?.pageSpec?.components ?? []).map(item => `${item.draw ?? item.lego}:${item.title ?? ''}`).join(' | ');
  expect(pictures, viewed.reply).toContain('Minutes over days');
  expect(page?.pageSpec?.components?.some(item => item.draw === 'bars')).toBe(true);
  const entries = page?.data?.queries?.flatMap(query => query.meta?.entries ?? []) ?? [];
  expect(entries.map(entry => entry.localDate)).toEqual(expect.arrayContaining(['2026-11-25', today]));

  const answer = await conversationTurn(turn('which rows are in this week for Practice'));
  expect(answer.reply).toContain('2026-11-23');
  expect(answer.reply).toContain('2026-11-29');
  expect(answer.reply).toContain('20');
  expect(answer.reply).toContain('40');
  expect(answer.reply).toContain('song');
}, 60_000);
