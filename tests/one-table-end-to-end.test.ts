import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

/**
 * One table that is about neither health nor money, taken through the whole chat path with a scripted model:
 * created by one yes, five rows added in one turn, viewed for today, viewed for the week, and its goal changed
 * by one yes. The public pages are stubbed. They are read only while the table is being proposed.
 */

const sourcePage = 'https://example.org/reading-pace';
const page = { summary: 'Readers often record pages per sitting and aim for a weekly total. Pace is pages divided by days.', data: [{ title: 'Reading pace', snippet: 'Pages per day is the weekly total divided by seven.', url: sourcePage }], shape: [], sample: [], dashboard: [], details: [], dropped: [] };

const lookups = vi.hoisted(() => ({
  lookupPublic: vi.fn(),
  readPublic: vi.fn(),
  lookupNutrition: vi.fn(async () => { throw new Error('the older lookup was called'); }),
  publishedFoodBasis: vi.fn(async () => { throw new Error('the older lookup was called'); })
}));

vi.mock('../apps/health-web/src/web-lookup.js', async original => ({
  ...(await original<typeof import('../apps/health-web/src/web-lookup.js')>()),
  ...lookups
}));

import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { listGoals } from '../apps/health-web/src/table-goals.js';
import { readTableSettings } from '../apps/health-web/src/table-settings.js';
import { listTrackers } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const today = '2026-11-26';
const earlier = '2026-11-24';
const sessionKey = 'one-table';
const home = mkdtempSync(join(tmpdir(), 'one-table-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;
const network = vi.fn(async () => { throw new Error('the network is unavailable'); });

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
  vi.stubGlobal('fetch', network);
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await runtime?.end();
  await database?.close();
}, 60_000);

function pool(): Pool {
  if (!runtime) throw new Error('database did not start');
  return runtime;
}

let prompts: string[] = [];

/** One turn. `script` is what the scripted model answers, in order. With no script the turn uses no model. */
async function say(message: string, script?: unknown[]) {
  const answers = (script ?? []).map(item => JSON.stringify(item));
  const input: ConversationTurnInput = {
    pool: pool(),
    workspace,
    owner: person,
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never,
    context: undefined as never,
    composer: undefined as never,
    registered: false,
    allowUi: true,
    sessionKey,
    message,
    generate: script
      ? async messages => {
        prompts = messages.map(item => item.content);
        return { text: answers.shift() ?? JSON.stringify({ action: 'final', reply: 'No scripted answer.' }), model: 'test' };
      }
      : undefined
  };
  return conversationTurn(input);
}

type CardNumber = { label: string; value: number | null; target?: number; note?: string };
type Shown = { pageSpec: { queries: Array<{ source: string; params?: Record<string, unknown> }>; components: Array<{ lego: string; query?: string }> }; data: unknown; compact?: { numbers?: CardNumber[] } };

function pageOf(ui: unknown): Shown {
  expect(ui).toMatchObject({ kind: 'page' });
  return ui as Shown;
}

function numbersOf(ui: unknown): CardNumber[] {
  return (ui as Shown).compact?.numbers ?? [];
}

function noWebCall() {
  expect(lookups.lookupPublic).not.toHaveBeenCalled();
  expect(lookups.readPublic).not.toHaveBeenCalled();
  expect(lookups.lookupNutrition).not.toHaveBeenCalled();
  expect(lookups.publishedFoodBasis).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
}

async function tableId(): Promise<string> {
  const table = (await listTrackers(pool(), workspace, person)).find(item => item.name === 'Shelf log');
  if (!table) throw new Error('Shelf log is not stored');
  return table.id;
}

it('creates the table, its weekly goal, a looked-up calculation and its dashboard with one yes', async () => {
  lookups.lookupPublic.mockResolvedValue(page);
  lookups.readPublic.mockResolvedValue(page);

  const proposed = await say('I want to keep a log of the pages I read, by shelf', [
    { action: 'tool', tool: 'web.lookup', input: { query: 'what to record for reading, usual goals, useful calculations' } },
    { action: 'tool', tool: 'web.read', input: { url: sourcePage } },
    { action: 'tool', tool: 'tracker.design', input: {
      contract: { name: 'Shelf log', timeField: 'on_date', fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'pages', label: 'Pages', type: 'number', required: false },
        { name: 'shelf', label: 'Shelf', type: 'text', required: false }
      ] },
      goals: [{ field: 'pages', comparator: 'at-least', value: 100, period: 'week' }],
      calculations: [{
        name: 'Pages per day', unit: 'pages', expression: 'read / days', source: sourcePage,
        inputs: { read: { table: 'Shelf log', field: 'pages', aggregate: 'sum', period: 'week' }, days: { constant: 7 } }
      }],
      blocks: [
        { title: 'Pages this week', shows: { field: 'pages', aggregate: 'sum' }, period: 'week' },
        { title: 'Weekly goal', shows: { goal: 'pages' }, period: 'week' },
        { title: 'Pages per day', shows: { calculation: 'Pages per day' }, period: 'week' }
      ],
      labelField: 'shelf'
    } },
    { action: 'final', reply: 'Say yes to create Shelf log with its goal, calculation and dashboard.', did: ['staged'], asksToSave: true }
  ]);

  expect(proposed.reply).toMatch(/Say yes/);
  expect(proposed.pending).toMatchObject({ kind: 'table-setup' });
  const lines = prompts.join('\n');
  expect(lines).toContain('Add goal: Pages at least 100 per week');
  expect(lines).toContain(`Source: ${sourcePage}`);
  expect((await listTrackers(pool(), workspace, person)).map(item => item.name)).toEqual([]);
  expect(lookups.lookupPublic).toHaveBeenCalledTimes(1);
  expect(lookups.readPublic).toHaveBeenCalledTimes(1);
  // The pages were read. Nothing below may read one again.
  lookups.lookupPublic.mockReset().mockImplementation(async () => { throw new Error('lookupPublic was called'); });
  lookups.readPublic.mockReset().mockImplementation(async () => { throw new Error('readPublic was called'); });

  const made = await say('yes');

  expect(made.reply).toMatch(/Created the Shelf log table with 1 goal/);
  const id = await tableId();
  const goals = await listGoals(pool(), workspace, person, id);
  expect(goals.map(goal => ({ field: goal.field, value: goal.value, period: goal.period }))).toEqual([{ field: 'pages', value: 100, period: 'week' }]);
  const stored = await readTableSettings(pool(), workspace, person, id);
  expect(stored?.calculations.map(item => ({ name: item.name, expression: item.expression, source: item.source }))).toEqual([{ name: 'Pages per day', expression: 'read / days', source: sourcePage }]);
  expect(stored?.blocks).toHaveLength(3);
  noWebCall();
}, 60_000);

it('adds five rows in one turn and saves them with one yes', async () => {
  const rows = [
    { on_date: earlier, pages: 40, shelf: 'atlas' },
    { on_date: earlier, pages: 15, shelf: 'poetry' },
    { on_date: today, pages: 10, shelf: 'travel' },
    { on_date: today, pages: 20, shelf: 'history' },
    { on_date: today, pages: 5, shelf: 'essays' }
  ];
  const staged = await say('add atlas 40 and poetry 15 on tuesday, and travel 10, history 20, essays 5 today', [
    { action: 'tools', calls: rows.map(values => ({ tool: 'tracker.propose', input: { name: 'Shelf log', values } })) },
    { action: 'final', reply: 'Say yes to save the five rows.', did: ['staged'], asksToSave: true }
  ]);
  expect(staged.reply).toMatch(/Say yes/);
  expect(staged.pending).toMatchObject({ kind: 'tracker-batch' });
  const before = await pool().query('SELECT count(*)::int AS n FROM tracker_entries WHERE workspace=$1', [workspace]);
  expect(before.rows[0].n).toBe(0);

  const saved = await say('yes');

  expect(saved.reply).toMatch(/^Saved 5 Shelf log entries/);
  const after = await pool().query('SELECT count(*)::int AS n FROM tracker_entries WHERE workspace=$1', [workspace]);
  expect(after.rows[0].n).toBe(5);
  const numbers = numbersOf(saved.ui);
  expect(numbers.find(item => item.label === 'Weekly goal')).toMatchObject({ value: 90, target: 100 });
  noWebCall();
}, 60_000);

it('shows today with a number row and only the rows of today', async () => {
  const read = await say('show the shelf log for today', [
    { action: 'tool', tool: 'table.query', input: { table: 'Shelf log', from: today, to: today } },
    { action: 'final', reply: 'Three rows today.', did: ['read'], tables: ['Shelf log'] }
  ]);

  expect(read.reply).toBe('Three rows today.');
  const shown = pageOf(read.ui);
  expect(shown.pageSpec.queries[0]?.source).toBe('tables.query@1');
  const request = JSON.parse(String(shown.pageSpec.queries[0]?.params?.request ?? '{}')) as { from?: string; to?: string };
  expect(request).toMatchObject({ from: today, to: today });
  // The table on the card is drawn from the first read. The week's rows are also loaded, only to measure the weekly goal.
  const table = shown.pageSpec.components.find(item => item.lego === 'ui.table@1');
  expect(table?.query).toBe('rows');
  const listed = (shown.data as { queries: Array<{ id: string; rows: Array<{ shelf: string; on_date: string }> }> }).queries.find(item => item.id === 'rows')?.rows ?? [];
  expect(listed.map(row => row.shelf).sort()).toEqual(['essays', 'history', 'travel']);
  expect(listed.every(row => row.on_date === today)).toBe(true);
  const numbers = numbersOf(read.ui);
  expect(numbers.length).toBeGreaterThan(0);
  expect(numbers.find(item => item.label === 'Weekly goal')).toMatchObject({ value: 90, target: 100 });
  noWebCall();
}, 60_000);

it('shows the stored dashboard for the week', async () => {
  const read = await say('show the shelf dashboard for this week', [
    { action: 'tool', tool: 'page.insight', input: { name: 'Shelf log', period: 'week' } },
    { action: 'final', reply: 'Here is the week.', did: ['read'], tables: ['Shelf log'] }
  ]);

  expect(read.reply).toBe('Here is the week.');
  pageOf(read.ui);
  const numbers = numbersOf(read.ui);
  expect(numbers.find(item => item.label === 'Pages this week')).toMatchObject({ value: 90 });
  expect(numbers.find(item => item.label === 'Weekly goal')).toMatchObject({ value: 90, target: 100 });
  const pace = numbers.find(item => item.label === 'Pages per day');
  expect(pace?.value).toBeCloseTo(90 / 7, 1);
  const drawn = JSON.stringify((read.ui as Shown).data);
  for (const name of ['atlas', 'poetry', 'travel', 'history', 'essays']) expect(drawn).toContain(name);
  expect(prompts.join('\n')).toContain('These numbers come from the dashboard stored for this table.');
  noWebCall();
}, 60_000);

it('changes the goal with one yes', async () => {
  const proposed = await say('make the weekly goal 120 pages', [
    { action: 'tool', tool: 'table.improve', input: { name: 'Shelf log', goals: [{ field: 'pages', comparator: 'at-least', value: 120, period: 'week' }] } },
    { action: 'final', reply: 'Say yes to make the weekly goal 120 pages.', did: ['staged'], asksToSave: true }
  ]);
  expect(proposed.pending).toMatchObject({ kind: 'table-setup' });
  const id = await tableId();
  expect((await listGoals(pool(), workspace, person, id)).map(goal => goal.value)).toEqual([100]);

  const changed = await say('yes');

  expect(changed.reply).toMatch(/Saved the change to what is stored for Shelf log/);
  expect((await listGoals(pool(), workspace, person, id)).map(goal => ({ field: goal.field, value: goal.value, period: goal.period }))).toEqual([{ field: 'pages', value: 120, period: 'week' }]);

  const read = await say('show the shelf dashboard for this week', [
    { action: 'tool', tool: 'page.insight', input: { name: 'Shelf log', period: 'week' } },
    { action: 'final', reply: 'Here is the week.', did: ['read'], tables: ['Shelf log'] }
  ]);
  expect(numbersOf(read.ui).find(item => item.label === 'Weekly goal')).toMatchObject({ value: 90, target: 120 });
  noWebCall();
}, 60_000);
