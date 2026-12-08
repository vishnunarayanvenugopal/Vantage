import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { retiredPendingNotice } from '../apps/health-web/src/conversation-pending.js';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { copyOldGoals } from '../apps/health-web/src/old-goals-copy.js';
import { insertHealthGoals, readHealthGoalsValue } from '../apps/health-web/src/store-adapter.js';
import { calculationStarters } from '../apps/health-web/src/table-formulas.js';
import { listGoals, saveGoal } from '../apps/health-web/src/table-goals.js';
import { readTableSettings } from '../apps/health-web/src/table-settings.js';
import { missingCalculationOffers, proposeRestore, proposeSetup, saveSetup } from '../apps/health-web/src/table-setup.js';
import { saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const today = '2026-11-26';
const home = mkdtempSync(join(tmpdir(), 'loose-ends-'));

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

function pool(): Pool {
  if (!runtime) throw new Error('database did not start');
  return runtime;
}

async function makeTable(name: string) {
  return saveTracker(pool(), workspace, person, {
    name,
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false },
      { name: 'shelf', label: 'Shelf', type: 'text', required: false }
    ]
  });
}

function turn(extra: Partial<ConversationTurnInput> & Pick<ConversationTurnInput, 'sessionKey' | 'message'>): ConversationTurnInput {
  return {
    pool: pool(),
    workspace,
    owner: person,
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never,
    context: undefined as never,
    composer: undefined as never,
    registered: false,
    allowUi: true,
    ...extra
  };
}

async function approve(raw: unknown) {
  const proposal = await proposeSetup(pool(), workspace, person, raw, { day: today });
  if (!proposal.ok) throw new Error(proposal.problems.join(' '));
  return saveSetup(pool(), workspace, person, proposal.pending);
}

const goalsOf = async (id: string) => (await listGoals(pool(), workspace, person, id)).map(goal => ({ field: goal.field, value: goal.value, period: goal.period }));

it('an undo is a preview first, and one yes puts back the dashboard and the goals', async () => {
  const table = await makeTable('Shelf log');
  await approve({
    name: 'Shelf log',
    goals: [{ field: 'pages', comparator: 'at-least', value: 100, period: 'week' }],
    blocks: [{ title: 'Pages this week', shows: { field: 'pages', aggregate: 'sum' }, period: 'week' }]
  });
  const second = await approve({
    name: 'Shelf log',
    goals: [{ field: 'pages', comparator: 'at-least', value: 150, period: 'week' }],
    blocks: [{ title: 'Average pages', shows: { field: 'pages', aggregate: 'average' }, period: 'month' }]
  });
  expect(second.undoable).toBe(true);
  expect(await goalsOf(table.id)).toEqual([{ field: 'pages', value: 150, period: 'week' }]);
  expect((await readTableSettings(pool(), workspace, person, table.id))?.blocks).toHaveLength(2);

  const proposal = await proposeRestore(pool(), workspace, person, 'Shelf log');

  if (!proposal.ok) throw new Error(proposal.problems.join(' '));
  const text = proposal.pending.preview?.text ?? '';
  expect(text.split('\n')[0]).toBe('This will put back what was stored for Shelf log before the last approved change.');
  expect(text).toContain('Remove block "Average pages"');
  expect(text).toMatch(/Remove goal: Pages at least 150 per week/);
  expect(text).toMatch(/Put back goal: Pages at least 100 per week/);
  expect(proposal.pending).toMatchObject({ kind: 'table-setup', restore: true });
  // The preview changed nothing.
  expect(await goalsOf(table.id)).toEqual([{ field: 'pages', value: 150, period: 'week' }]);
  expect((await readTableSettings(pool(), workspace, person, table.id))?.blocks).toHaveLength(2);

  await saveSetup(pool(), workspace, person, proposal.pending);

  expect(await goalsOf(table.id)).toEqual([{ field: 'pages', value: 100, period: 'week' }]);
  expect((await readTableSettings(pool(), workspace, person, table.id))?.blocks.map(block => block.title)).toEqual(['Pages this week']);
}, 60_000);

it('a change to goals alone can be undone too', async () => {
  const table = await makeTable('Trail log');
  await approve({ name: 'Trail log', goals: [{ field: 'pages', comparator: 'at-least', value: 10, period: 'day' }] });
  const changed = await approve({ name: 'Trail log', goals: [{ field: 'pages', comparator: 'at-least', value: 25, period: 'day' }] });
  expect(changed.undoable).toBe(true);

  const proposal = await proposeRestore(pool(), workspace, person, 'Trail log');

  if (!proposal.ok) throw new Error(proposal.problems.join(' '));
  expect(proposal.pending.preview?.text).toMatch(/Put back goal: Pages at least 10 per day/);
  await saveSetup(pool(), workspace, person, proposal.pending);
  expect(await goalsOf(table.id)).toEqual([{ field: 'pages', value: 10, period: 'day' }]);
}, 60_000);

it('a goal that needs a calculation the table does not store gets an offer, and nothing is added', async () => {
  const table = await makeTable('Ledger log');
  const starter = calculationStarters[0];
  if (!starter) throw new Error('no starting calculation is shipped');
  await saveGoal(pool(), { workspace, owner: person, table: table.id, formula: starter.id, comparator: 'at-least', value: 1, period: 'day' });

  const offers = await missingCalculationOffers(pool(), workspace, person, table.id);

  expect(offers).toHaveLength(1);
  expect(offers[0]).toContain(`needs a calculation named ${starter.id}`);
  expect(offers[0]).toContain('call table.improve with');
  expect(offers[0]).toContain(JSON.stringify({ name: 'Ledger log', calculations: [{ starter: starter.id, name: starter.id }] }));
  expect(offers[0]).toContain('Do not add it without a yes.');
  expect((await readTableSettings(pool(), workspace, person, table.id))?.calculations ?? []).toEqual([]);

  // The chat read of that table carries the same offer to the model.
  let seen = '';
  const ask = JSON.stringify({ action: 'tool', tool: 'page.insight', input: { name: 'Ledger log', period: 'day' } });
  const done = JSON.stringify({ action: 'final', reply: 'One goal needs a calculation. Shall I add it?', did: ['read'], tables: ['Ledger log'] });
  await conversationTurn(turn({
    sessionKey: 'offer',
    message: 'show the ledger log',
    generate: async messages => {
      seen = messages.map(item => item.content).join('\n');
      return { text: seen.includes('toolResults') ? done : ask, model: 'test' };
    }
  }));
  expect(seen).toContain('Offer to add it to Ledger log');
  expect((await readTableSettings(pool(), workspace, person, table.id))?.calculations ?? []).toEqual([]);
}, 60_000);

it('a grouped weekly sum on a saved table draws a chart', async () => {
  const table = await makeTable('Pace log');
  const rows: Array<[string, number]> = [['2026-11-10', 12], ['2026-11-12', 8], ['2026-11-17', 30], ['2026-11-24', 40], ['2026-11-26', 15]];
  for (const [index, [date, pages]] of rows.entries()) {
    await saveEntry(pool(), workspace, person, person, table.id, { on_date: date, pages, shelf: 'top' }, `${date}T12:00:00.000Z`, 'Asia/Kolkata', `pace-${index}`);
  }
  const ask = JSON.stringify({ action: 'tool', tool: 'table.query', input: {
    table: 'Pace log', from: '2026-11-01', to: today,
    groupBy: [{ field: 'on_date', period: 'week' }], measures: [{ name: 'sum', field: 'pages' }]
  } });
  const done = JSON.stringify({ action: 'final', reply: 'Three weeks.', did: ['read'], tables: ['Pace log'] });
  let seen = '';

  const read = await conversationTurn(turn({
    sessionKey: 'grouped',
    message: 'pages per week this month',
    generate: async messages => {
      seen = messages.map(item => item.content).join('\n');
      return { text: seen.includes('toolResults') ? done : ask, model: 'test' };
    }
  }));

  expect(seen).not.toMatch(/is not on tracker/);
  expect(read.ui).toMatchObject({ kind: 'page' });
  const ui = read.ui as { pageSpec: { components: Array<{ lego: string; yField?: string }> }; data: { queries: Array<{ rows: Array<Record<string, unknown>> }> } };
  const chart = ui.pageSpec.components.find(item => /chart/.test(item.lego));
  expect(chart).toBeDefined();
  expect(chart?.yField).toBe('sum_pages');
  const sums = ui.data.queries.flatMap(query => query.rows).map(row => row.sum_pages).filter(value => value !== undefined);
  expect([...sums].sort((a, b) => Number(a) - Number(b))).toEqual([20, 30, 55]);
}, 60_000);

it('an older waiting change of a retired kind is cleared with a plain sentence', async () => {
  await pool().query('DELETE FROM conversation_pending WHERE workspace=$1', [workspace]);
  await pool().query(
    `INSERT INTO conversation_pending(workspace, owner, kind, payload, table_key) VALUES ($1, $2, $3, $4::jsonb, 'workspace')`,
    [workspace, person, 'food-commit', JSON.stringify({ kind: 'food-commit', portions: [], occurredAt: `${today}T12:00:00.000Z`, timeZone: 'Asia/Kolkata' })]
  );
  const entriesBefore = (await pool().query('SELECT count(*)::int AS n FROM tracker_entries WHERE workspace=$1', [workspace])).rows[0].n as number;

  const answered = await conversationTurn(turn({ sessionKey: 'retired', message: 'yes', generate: undefined }));

  expect(answered.reply).toContain(retiredPendingNotice);
  expect(answered.reply).not.toMatch(/^Saved/);
  expect((await pool().query('SELECT count(*)::int AS n FROM conversation_pending WHERE workspace=$1', [workspace])).rows[0].n).toBe(0);
  expect((await pool().query('SELECT count(*)::int AS n FROM tracker_entries WHERE workspace=$1', [workspace])).rows[0].n).toBe(entriesBefore);
}, 60_000);

it('copies the older goal record onto a named table once, from a mapping given as data', async () => {
  const table = await makeTable('Copy log');
  await insertHealthGoals(pool(), workspace, person, JSON.stringify({ dailyPages: 30, weeklyPages: 180, label: 'not a number' }));
  const oldBefore = JSON.stringify(await readHealthGoalsValue(pool(), workspace, person));
  const call = {
    table: 'Copy log',
    goals: [
      { from: 'dailyPages', field: 'pages', comparator: 'at-least' as const, period: 'day' as const },
      { from: 'weeklyPages', field: 'pages', comparator: 'at-least' as const, period: 'week' as const },
      { from: 'label', field: 'pages', comparator: 'at-most' as const, period: 'month' as const },
      { from: 'dailyPages', field: 'shelf', comparator: 'at-least' as const, period: 'day' as const },
      { from: 'dailyPages', field: 'absent', comparator: 'at-least' as const, period: 'day' as const }
    ]
  };

  const first = await copyOldGoals(pool(), workspace, person, call);

  expect(first.copied).toEqual([
    { from: 'dailyPages', field: 'pages', value: 30, period: 'day' },
    { from: 'weeklyPages', field: 'pages', value: 180, period: 'week' }
  ]);
  expect(first.skipped.map(item => item.reason)).toEqual([
    'the old record has no number under that name',
    'shelf is text; a goal needs a number field',
    'Copy log has no field with that name'
  ]);
  expect(await goalsOf(table.id)).toEqual([
    { field: 'pages', value: 30, period: 'day' },
    { field: 'pages', value: 180, period: 'week' }
  ]);

  const second = await copyOldGoals(pool(), workspace, person, call);

  expect(second.copied).toEqual([]);
  expect(second.skipped.filter(item => item.reason === 'a goal on that field and period is already stored')).toHaveLength(2);
  expect(await goalsOf(table.id)).toHaveLength(2);
  expect(JSON.stringify(await readHealthGoalsValue(pool(), workspace, person))).toBe(oldBefore);
  await expect(copyOldGoals(pool(), workspace, person, { ...call, table: 'No such table' })).rejects.toThrow(/No table named/);
}, 60_000);
