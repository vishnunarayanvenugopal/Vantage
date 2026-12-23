import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { executePageSpec } from '../apps/health-web/src/adaptive-data.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { compactFromPage } from '../apps/health-web/src/page-compact.js';
import { loadSettingsPage } from '../apps/health-web/src/page-from-settings.js';
import { layoutPage, validatePageSpec } from '../apps/health-web/src/page-spec.js';
import { saveProfile } from '../apps/health-web/src/profile-read.js';
import { saveGoal } from '../apps/health-web/src/table-goals.js';
import { saveTableSettings } from '../apps/health-web/src/table-settings.js';
import { saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const day = '2026-11-26';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;
let tableId = '';

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
  const table = await saveTracker(runtime, workspace, person, {
    name: 'Reading log',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false },
      { name: 'minutes', label: 'Minutes', type: 'duration', required: false },
      { name: 'chapters', label: 'Chapters', type: 'count', required: false },
      { name: 'shelf', label: 'Shelf', type: 'text', required: false }
    ]
  });
  tableId = table.id;
  await saveGoal(runtime, { workspace, owner: person, table: tableId, field: 'pages', comparator: 'at-least', value: 30, period: 'day' });
  await saveGoal(runtime, { workspace, owner: person, table: tableId, field: 'minutes', comparator: 'at-least', value: 200, period: 'week' });
  const add = (key: string, on: string, values: Record<string, unknown>) =>
    saveEntry(runtime!, workspace, person, person, tableId, { on_date: on, ...values }, `${on}T12:00:00.000Z`, 'Asia/Kolkata', key);
  await add('read-1', '2026-11-18', { pages: 99, minutes: 90, chapters: 4, shelf: 'older' });
  await add('read-2', '2026-11-24', { pages: 30, minutes: 40, chapters: 1, shelf: 'top' });
  await add('read-3', day, { pages: 12, minutes: 20, chapters: 1, shelf: 'top' });
  await add('read-4', day, { pages: 8, minutes: 10, chapters: 0, shelf: 'low' });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

async function drawn(page: unknown) {
  if (!runtime) throw new Error('database did not start');
  return executePageSpec(page, { localDate: day, timeZone: 'Asia/Kolkata' }, undefined as never, undefined as never, { pool: runtime, workspace, owner: person });
}

it('builds the page from the field types when nothing is stored, and the server draws it', async () => {
  if (!runtime) throw new Error('database did not start');
  const built = await loadSettingsPage(runtime, workspace, person, tableId, { day });
  expect(built.fromRecord).toBe(false);
  expect(built.numbers.map(item => [item.kind, item.value, item.target])).toEqual([
    ['field', 20, undefined], ['field', 30, undefined], ['field', 1, undefined], ['goal', 20, 30], ['goal', 70, 200]
  ]);
  const data = await drawn(built.page);
  const card = compactFromPage(built.page, data);
  expect(card.draw).toBe('table');
  expect(card.numbers?.map(item => item.value)).toEqual([20, 30, 1, 20, 70]);
  expect(card.rows.map(row => row.shelf).sort()).toEqual(['low', 'top']);
  expect(card.columns).not.toContain('id');
}, 60_000);

it('builds the page from the stored record, with a profile value and a missing one', async () => {
  if (!runtime) throw new Error('database did not start');
  await saveProfile(runtime, workspace, { heightCm: null, age: null, gender: null, goal: null, values: [{ name: 'pages left', value: 100 }] });
  await saveTableSettings(runtime, workspace, person, tableId, {
    labelField: 'shelf',
    blocks: [{ id: 'week', lego: 'ui.total@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'week', title: 'Pages this week' }],
    calculations: [
      {
        name: 'Days to finish', unit: 'days', expression: 'round(left / per_day)',
        inputs: { left: { profile: 'pages left' }, per_day: { table: 'Reading log', field: 'pages', aggregate: 'average', period: 'week' } }
      },
      { name: 'Books a year', unit: 'books', expression: 'year_pages / book_pages', inputs: { year_pages: { constant: 7300 }, book_pages: { profile: 'usual book length' } } }
    ]
  });
  const built = await loadSettingsPage(runtime, workspace, person, tableId, { day });
  expect(built.fromRecord).toBe(true);
  expect(built.numbers.map(item => [item.label, item.value, item.note])).toEqual([
    ['Pages this week', 50, undefined],
    ['Days to finish', 6, undefined],
    ['Books a year', null, 'needs: book_pages'],
    ['Pages', 20, undefined],
    ['Minutes, week', 70, undefined]
  ]);
  const data = await drawn(built.page);
  const card = compactFromPage(built.page, data, { numbers: built.numbers });
  expect(card.numbers).toHaveLength(5);
  expect(card.draw).toBe('table');
}, 60_000);

it('validates and executes multi-series tables.series@1, donut, and good-bad columns', async () => {
  if (!runtime) throw new Error('database did not start');
  const spec = layoutPage({
    title: 'Reading Overview',
    queries: [
      {
        id: 'trend',
        source: 'tables.series@1',
        params: {
          name: 'Reading log',
          days: 10,
          request: JSON.stringify({ series: [{ name: 'Pages', key: 'pages' }, { name: 'Minutes', key: 'minutes' }] })
        }
      },
      {
        id: 'shelves',
        source: 'tables.query@1',
        params: {
          name: 'Reading log',
          days: 10,
          request: JSON.stringify({ groupBy: [{ field: 'shelf' }], measures: [{ name: 'sum', field: 'pages' }] })
        }
      },
      {
        id: 'daily',
        source: 'tables.series@1',
        params: {
          name: 'Reading log',
          days: 10,
          request: JSON.stringify({ name: 'Pages' })
        }
      }
    ],
    components: [
      {
        id: 'multi',
        lego: 'ui.line-multi@1',
        title: 'Pages vs Minutes',
        query: 'trend',
        xField: 'localDate',
        yFields: ['pages', 'minutes'],
        goalComparator: 'at-least',
        unit: '',
        options: { fill: 'between', height: 'tall', legend: 'top' }
      },
      {
        id: 'mix',
        lego: 'ui.share-donut@1',
        title: 'By shelf',
        query: 'shelves',
        labelField: 'shelf',
        valueField: 'sum_pages',
        unit: 'pages',
        options: { hole: 'large', centre: 'total', legend: 'right' }
      },
      {
        id: 'cols',
        lego: 'ui.columns-goal@1',
        title: 'Daily pages vs goal',
        query: 'daily',
        xField: 'localDate',
        yField: 'value',
        target: 25,
        goalComparator: 'at-least',
        unit: 'pages',
        options: { palette: 'good-bad', reference: 'target', height: 'short' }
      }
    ]
  });
  const validated = validatePageSpec(spec);
  expect(validated.components).toHaveLength(4);
  const data = await drawn(validated);
  const trendQuery = data.queries.find(item => item.id === 'trend');
  expect(trendQuery?.meta.labels).toMatchObject({ pages: 'Pages', minutes: 'Minutes' });
  const todayRow = trendQuery?.rows.find(row => row.localDate === day);
  expect(todayRow).toMatchObject({ localDate: day, pages: 20, minutes: 30 });
  const shelfQuery = data.queries.find(item => item.id === 'shelves');
  expect(shelfQuery?.rows.length).toBeGreaterThanOrEqual(2);
}, 60_000);
