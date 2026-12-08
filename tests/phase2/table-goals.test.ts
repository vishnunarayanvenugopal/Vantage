import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import { evaluateGoal, limitsAsGoals, listGoals, removeGoal, saveGoal, tableGoal } from '../../apps/health-web/src/table-goals.js';
import type { TableRow } from '../../apps/health-web/src/table-query.js';
import type { TrackerContract } from '../../apps/health-web/src/trackers.js';

const today = '2026-11-26';
const workspace = 'synthetic-personal';

const walks: TrackerContract = {
  name: 'Walks',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'km', label: 'Distance', type: 'number', required: true, limit: { value: 5, direction: 'at-least', period: 'day' } }
  ]
};

const purchases: TrackerContract = {
  name: 'Purchases',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'category', label: 'Category', type: 'text', required: true },
    { name: 'amount', label: 'Amount', type: 'money', required: true, limit: { value: 40, direction: 'at-most', period: 'entry' } }
  ]
};

function goal(partial: Record<string, unknown>) {
  return tableGoal.parse({
    id: randomUUID(),
    workspace,
    owner: 'eval',
    table: randomUUID(),
    createdAt: '2026-11-26T00:00:00.000Z',
    ...partial
  });
}

function row(onDate: string, values: Record<string, unknown>): TableRow {
  return { id: randomUUID(), at: `${onDate}T00:00:00.000Z`, values: { on_date: onDate, ...values } };
}

it('reads a field limit as a goal on two unrelated tables', () => {
  expect(limitsAsGoals(walks)).toEqual([
    { field: 'km', comparator: 'at-least', value: 5, period: 'day', measure: 'sum' }
  ]);
  expect(limitsAsGoals(purchases)).toEqual([
    { field: 'amount', comparator: 'at-most', value: 40, period: 'entry', measure: 'latest', note: 'Taken from the limit on each entry.' }
  ]);
});

it('marks a daily total under, met, and over', () => {
  const limit = goal({ field: 'km', comparator: 'at-least', value: 5, period: 'day' });
  const under = evaluateGoal(walks, [row(today, { km: 3 })], limit, today);
  expect(under).toMatchObject({ actual: 3, target: 5, relation: 'under', remaining: 2, pacePerDay: 3 });
  const met = evaluateGoal(walks, [row(today, { km: 5 })], limit, today);
  expect(met.relation).toBe('met');
  const over = evaluateGoal(walks, [row(today, { km: 8 })], { ...limit, comparator: 'at-most' }, today);
  expect(over).toMatchObject({ actual: 8, relation: 'over', remaining: -3 });
});

it('averages only days that have a number', () => {
  const rows = [row('2026-11-23', { km: 4 }), row('2026-11-25', { km: 6 })];
  const result = evaluateGoal(walks, rows, goal({
    field: 'km', comparator: 'at-least', value: 5, period: 'week', measure: 'average'
  }), today);
  expect(result.actual).toBe(5);
  expect(result.relation).toBe('met');
  expect(result.note).toContain('not counted as zero');
  expect(result.projected).toBeUndefined();
});

it('projects a month total from the day of the month', () => {
  const rows = [row('2026-11-01', { amount: 10, category: 'food' }), row('2026-11-26', { amount: 16, category: 'food' })];
  const result = evaluateGoal(purchases, rows, goal({
    field: 'amount', comparator: 'at-most', value: 90, period: 'month'
  }), today);
  expect(result.actual).toBe(26);
  expect(result.pacePerDay).toBe(1);
  expect(result.projected).toBe(30);
  expect(result.relation).toBe('under');
  expect(result.remaining).toBe(64);
});

it('gives the pace still needed until a date', () => {
  const rows = [row('2026-11-20', { km: 10 }), row(today, { km: 5 })];
  const result = evaluateGoal(walks, rows, goal({
    field: 'km', comparator: 'at-least', value: 40, period: 'until-date', endDate: '2026-11-30'
  }), today);
  expect(result.actual).toBe(15);
  expect(result.remaining).toBe(25);
  expect(result.neededPerDay).toBe(5);
  expect(result.relation).toBe('under');
});

it('sums a rolling window and ignores older rows', () => {
  const rows = [row('2026-11-20', { km: 100 }), row('2026-11-24', { km: 2 }), row(today, { km: 3 })];
  const result = evaluateGoal(walks, rows, goal({
    field: 'km', comparator: 'at-most', value: 10, period: 'rolling', windowDays: 3
  }), today);
  expect(result).toMatchObject({ actual: 5, relation: 'under', remaining: 5, pacePerDay: 5 / 3 });
});

it('says whether a value sits inside a range', () => {
  const range = goal({ field: 'km', comparator: 'between', value: 4, valueHigh: 6, period: 'day' });
  expect(evaluateGoal(walks, [row(today, { km: 5 })], range, today).relation).toBe('inside');
  const outside = evaluateGoal(walks, [row(today, { km: 9 })], range, today);
  expect(outside.relation).toBe('outside');
  expect(outside.remaining).toBe(-3);
});

it('returns one result per group on a second table', () => {
  const rows = [
    row(today, { category: 'food', amount: 12 }),
    row(today, { category: 'food', amount: 8 }),
    row(today, { category: 'rent', amount: 50 })
  ];
  const result = evaluateGoal(purchases, rows, goal({
    field: 'amount', comparator: 'at-most', value: 30, period: 'day', groupBy: 'category'
  }), today);
  expect(result.actual).toBe(70);
  expect(result.relation).toBe('over');
  expect(result.byGroup).toEqual([
    { group: 'food', actual: 20, target: 30, relation: 'under', remaining: 10 },
    { group: 'rent', actual: 50, target: 30, relation: 'over', remaining: -20 }
  ]);
});

it('applies a filter before the total', () => {
  const rows = [row(today, { category: 'food', amount: 12 }), row(today, { category: 'rent', amount: 50 })];
  const result = evaluateGoal(purchases, rows, goal({
    field: 'amount', comparator: 'at-most', value: 20, period: 'day',
    filter: [{ field: 'category', comparison: 'equals', value: 'food' }]
  }), today);
  expect(result).toMatchObject({ actual: 12, relation: 'under', remaining: 8 });
});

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

it('stores and removes goals for two tables', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'goals-store';
  const walksId = randomUUID();
  const purchasesId = randomUUID();
  const savedWalk = await saveGoal(runtime, {
    workspace, owner, table: walksId, field: 'km', comparator: 'at-least', value: 5, period: 'day'
  });
  const savedPurchase = await saveGoal(runtime, {
    workspace, owner, table: purchasesId, field: 'amount', comparator: 'between', value: 10, valueHigh: 40,
    period: 'rolling', windowDays: 7, groupBy: 'category',
    filter: [{ field: 'category', comparison: 'equals', value: 'food' }],
    note: 'food only'
  });
  expect(tableGoal.parse(savedWalk).field).toBe('km');
  const listed = await listGoals(runtime, workspace, owner);
  expect(listed.map(item => item.table).sort()).toEqual([purchasesId, walksId].sort());
  const onlyWalks = await listGoals(runtime, workspace, owner, walksId);
  expect(onlyWalks).toHaveLength(1);
  expect(onlyWalks[0]).toMatchObject({ id: savedWalk.id, field: 'km', period: 'day' });
  const onlyPurchases = await listGoals(runtime, workspace, owner, purchasesId);
  expect(onlyPurchases[0]).toMatchObject({
    id: savedPurchase.id, comparator: 'between', valueHigh: 40, windowDays: 7, groupBy: 'category', note: 'food only'
  });
  await removeGoal(runtime, workspace, owner, savedWalk.id);
  expect(await listGoals(runtime, workspace, owner, walksId)).toEqual([]);
  await expect(removeGoal(runtime, workspace, owner, savedWalk.id)).rejects.toThrow('no goal with that id');
});
