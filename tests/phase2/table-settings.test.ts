import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import {
  emptyTableSettings,
  proposeTableSettings,
  readTableSettings,
  saveTableSettings,
  undoTableSettings
} from '../../apps/health-web/src/table-settings.js';
import { reviseTracker, saveTracker, type TrackerContract } from '../../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const now = '2026-11-27T06:00:00.000Z';

const reading: TrackerContract = {
  name: 'Reading',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'pages', label: 'Pages', type: 'number', required: true },
    { name: 'shelf', label: 'Shelf', type: 'text', required: false }
  ]
};

const first = {
  labelField: 'shelf',
  blocks: [
    { id: 'pages-week', lego: 'ui.total@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'week', title: 'Pages this week' },
    { id: 'pace', lego: 'ui.kpi@1', shows: { calculation: 'Pages per day' }, period: 'week' }
  ],
  calculations: [
    {
      name: 'Pages per day',
      unit: 'pages',
      expression: 'round(total / days)',
      inputs: {
        total: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'week' },
        days: { constant: 7 }
      },
      source: 'https://example.org/reading-pace'
    }
  ]
};

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl || !database.ownerUrl) throw new Error('personal database url missing');
  // The file is run again at every startup, so a second run must not fail.
  const owner = new Pool({ connectionString: database.ownerUrl });
  try {
    await owner.query(readFileSync('governance/personal-stable/036-table-settings.sql', 'utf8'));
  } finally {
    await owner.end();
  }
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

it('stores, reads, re-saves and undoes the record for a table', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'settings-store';
  const table = await saveTracker(runtime, workspace, owner, reading);

  expect(await readTableSettings(runtime, workspace, owner, table.id)).toEqual(emptyTableSettings());

  const proposal = await proposeTableSettings(runtime, workspace, owner, table.id, first, { now });
  if (!proposal.ok) throw new Error(proposal.problems.join(' '));
  expect(proposal.lines).toEqual([
    'Use shelf as the row label.',
    'Add block "Pages this week" (ui.total@1): sum of pages, this week',
    'Add block "pace" (ui.kpi@1): calculation "Pages per day", this week',
    'Add calculation "Pages per day" (pages) = round(total / days), where total = sum of pages in Reading, this week; days = 7. Source: https://example.org/reading-pace.'
  ]);
  // A proposal stores nothing.
  expect(await readTableSettings(runtime, workspace, owner, table.id)).toEqual(emptyTableSettings());

  const saved = await saveTableSettings(runtime, workspace, owner, table.id, first, { now });
  expect(saved.calculations[0]?.approvedAt).toBe(now);
  expect(await readTableSettings(runtime, workspace, owner, table.id)).toEqual(saved);

  const later = '2026-11-28T06:00:00.000Z';
  const second = { ...first, blocks: [first.blocks[0], { ...first.blocks[1], period: 'month' }] };
  const change = await proposeTableSettings(runtime, workspace, owner, table.id, second, { now: later });
  if (!change.ok) throw new Error(change.problems.join(' '));
  expect(change.lines).toEqual(['Change block "pace" (ui.kpi@1): calculation "Pages per day", this month']);
  const resaved = await saveTableSettings(runtime, workspace, owner, table.id, second, { now: later });
  expect(resaved.blocks[1]).toMatchObject({ period: 'month', approvedAt: later });
  // What did not change keeps the date it was approved.
  expect(resaved.blocks[0]?.approvedAt).toBe(now);
  expect(resaved.calculations[0]?.approvedAt).toBe(now);

  // A new version of the table's fields has a new id. The record follows the table.
  const revised = await reviseTracker(runtime, workspace, owner, 'Reading', {
    add: { name: 'minutes', label: 'Minutes', type: 'number', required: false }
  });
  expect(await readTableSettings(runtime, workspace, owner, revised.id)).toEqual(resaved);
  expect(await readTableSettings(runtime, workspace, owner, table.id)).toEqual(resaved);

  expect(await undoTableSettings(runtime, workspace, owner, revised.id)).toEqual(saved);
  expect(await readTableSettings(runtime, workspace, owner, revised.id)).toEqual(saved);
  await expect(undoTableSettings(runtime, workspace, owner, revised.id)).rejects.toThrow('nothing to undo');

  // Another owner sees nothing for a table of the same name.
  const other = await saveTracker(runtime, workspace, 'settings-other', reading);
  expect(await readTableSettings(runtime, workspace, 'settings-other', other.id)).toEqual(emptyTableSettings());
});

it('undoes a first save back to the empty record', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'settings-first-undo';
  const table = await saveTracker(runtime, workspace, owner, reading);
  await saveTableSettings(runtime, workspace, owner, table.id, { labelField: 'shelf' }, { now });
  expect(await undoTableSettings(runtime, workspace, owner, table.id)).toEqual(emptyTableSettings());
});

it('rejects a proposal that names a field the table does not have', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'settings-reject';
  const table = await saveTracker(runtime, workspace, owner, reading);

  const proposal = await proposeTableSettings(runtime, workspace, owner, table.id, {
    labelField: 'author',
    blocks: [{ id: 'chapters', lego: 'ui.total@1', shows: { field: 'chapters', aggregate: 'sum' }, period: 'week' }]
  }, { now });
  expect(proposal.ok).toBe(false);
  if (proposal.ok) return;
  expect(proposal.unknownFields).toEqual(['author', 'chapters']);
  expect(proposal.problems).toContain('Row label: Reading has no field named author.');
  expect(proposal.problems).toContain('Block chapters: Reading has no field named chapters.');

  await expect(saveTableSettings(runtime, workspace, owner, table.id, { labelField: 'author' }, { now }))
    .rejects.toThrow('no field named author');
  expect(await readTableSettings(runtime, workspace, owner, table.id)).toEqual(emptyTableSettings());
});

it('rejects other mistakes by name', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'settings-mistakes';
  const table = await saveTracker(runtime, workspace, owner, reading);
  const proposal = await proposeTableSettings(runtime, workspace, owner, table.id, {
    blocks: [
      { id: 'a', lego: 'ui.no-such-block@1', shows: { field: 'shelf', aggregate: 'sum' }, period: 'day' },
      { id: 'b', lego: 'ui.kpi@1', shows: { calculation: 'Missing' }, period: 'day' }
    ],
    calculations: [{
      name: 'Pace', unit: '', expression: 'total / span',
      inputs: { total: { table: 'Elsewhere', field: 'pages', aggregate: 'sum', period: 'all' } }
    }],
    fills: [{ fields: ['pages'], source: 'catalog', keyField: 'title' }]
  }, { now });
  expect(proposal.ok).toBe(false);
  if (proposal.ok) return;
  expect(proposal.unknownFields).toEqual(['title']);
  expect(proposal.problems).toEqual([
    'Block a: there is no block named ui.no-such-block@1.',
    'Block a: sum needs a number field, and shelf is text.',
    'Block b: there is no calculation named Missing in this record.',
    'Calculation Pace: the expression uses span, which is not one of its inputs.',
    'Calculation Pace: input total reads a table named Elsewhere, which does not exist.',
    'Fill from catalog: Reading has no field named title.'
  ]);

  const shape = await proposeTableSettings(runtime, workspace, owner, table.id, {
    blocks: [{ id: 'a', lego: 'ui.kpi@1', shows: { field: 'pages', aggregate: 'median' }, period: 'day' }]
  }, { now });
  expect(shape.ok).toBe(false);
});

it('takes every input the calculation runner supports and rejects an expression it cannot read', async () => {
  if (!runtime) throw new Error('database did not start');
  const owner = 'settings-inputs';
  const table = await saveTracker(runtime, workspace, owner, reading);
  const inputs = {
    first: { table: 'Reading', field: 'pages', aggregate: 'first', period: 'all' },
    rows: { table: 'Reading', field: 'pages', aggregate: 'count', period: 'week' },
    days: { table: 'Reading', field: 'pages', aggregate: 'days', period: 'month' },
    change: { table: 'Reading', field: 'pages', aggregate: 'changePerWeek', period: 'all' },
    run: { table: 'Reading', field: 'pages', aggregate: 'dayRun', period: 'all' },
    recent: { table: 'Reading', field: 'pages', aggregate: 'average', period: 'all', last: 7 },
    level: { profile: 'reading level', options: { slow: 1, fast: 2 } }
  };
  const good = await proposeTableSettings(runtime, workspace, owner, table.id, {
    calculations: [{ name: 'Mix', unit: '', expression: 'max(first, rows, days) + round(change * run / recent, 1) * level', inputs }]
  }, { now });
  if (!good.ok) throw new Error(good.problems.join(' '));
  expect(good.record.calculations[0]?.inputs).toEqual(inputs);
  expect(good.lines[0]).toContain('recent = average of pages in Reading, all rows, last 7 values');
  expect(good.lines[0]).toContain('level = profile value "reading level" (slow = 1, fast = 2)');

  for (const expression of ['first +', 'sqrt(first)', '(first', 'first ** 2', 'round(first, 1, 2)']) {
    const bad = await proposeTableSettings(runtime, workspace, owner, table.id, {
      calculations: [{ name: 'Bad', unit: '', expression, inputs: { first: inputs.first } }]
    }, { now });
    expect(bad.ok, expression).toBe(false);
    if (!bad.ok) expect(bad.problems[0]).toMatch(/^Calculation Bad: /);
    await expect(saveTableSettings(runtime!, workspace, owner, table.id, {
      calculations: [{ name: 'Bad', unit: '', expression, inputs: { first: inputs.first } }]
    }, { now })).rejects.toThrow('Calculation Bad');
  }

  const text = await proposeTableSettings(runtime, workspace, owner, table.id, {
    calculations: [{ name: 'Text', unit: '', expression: 'a', inputs: { a: { table: 'Reading', field: 'shelf', aggregate: 'changePerWeek', period: 'all' } } }]
  }, { now });
  expect(text.ok).toBe(false);
});
