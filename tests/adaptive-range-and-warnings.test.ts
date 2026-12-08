import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { executePageSpec } from '../apps/health-web/src/adaptive-data.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { saveGoal } from '../apps/health-web/src/table-goals.js';
import { saveTableSettings } from '../apps/health-web/src/table-settings.js';
import { saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const yesterday = '2026-12-01';
const today = '2026-12-02';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;
let readingId = '';
let plantId = '';

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });

  const reading = await saveTracker(runtime, workspace, person, {
    name: 'Reading log',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false },
      { name: 'shelf', label: 'Shelf', type: 'text', required: false }
    ]
  });
  readingId = reading.id;
  await saveGoal(runtime, { workspace, owner: person, table: readingId, field: 'pages', comparator: 'at-least', value: 30, period: 'day' });
  await saveTableSettings(runtime, workspace, person, readingId, {
    labelField: 'shelf',
    blocks: [],
    calculations: [{
      name: 'Pages read', unit: 'pages', expression: 'pages', approvedAt: yesterday,
      inputs: { pages: { table: 'Reading log', field: 'pages', aggregate: 'sum', period: 'day' } }
    }]
  });

  // 2026-11-30T20:00:00.000Z is 2026-12-01 01:30 in Asia/Kolkata (+05:30).
  await saveEntry(runtime, workspace, person, person, readingId, { on_date: yesterday, pages: 24, shelf: 'oak' }, '2026-11-30T20:00:00.000Z', 'Asia/Kolkata', 'r-y1');
  await saveEntry(runtime, workspace, person, person, readingId, { on_date: today, pages: 5, shelf: 'pine' }, '2026-12-02T09:00:00.000Z', 'Asia/Kolkata', 'r-t1');

  // Another unrelated table with repeated rows on an older date.
  const plants = await saveTracker(runtime, workspace, person, {
    name: 'Garden log',
    timeField: 'watered_on',
    fields: [
      { name: 'watered_on', label: 'Date', type: 'date', required: true },
      { name: 'liters', label: 'Liters', type: 'number', required: false }
    ]
  });
  plantId = plants.id;
  await saveEntry(runtime, workspace, person, person, plantId, { watered_on: '2026-11-15', liters: 2 }, '2026-11-15T08:00:00.000Z', 'Asia/Kolkata', 'g-1');
  await saveEntry(runtime, workspace, person, person, plantId, { watered_on: '2026-11-15', liters: 2 }, '2026-11-15T09:00:00.000Z', 'Asia/Kolkata', 'g-2');
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

it('loads yesterday data across metric-summary, tables.query, tables.series, and tracker series when a single-day Range is active', async () => {
  if (!runtime) throw new Error('database did not start');
  const spec = {
    schemaVersion: 1,
    title: 'Reading dashboard',
    queries: [
      {
        id: 'rows',
        source: 'tables.query@1',
        params: {
          name: 'Reading log',
          days: 1,
          // Simulate client passing today's single-day window before range rewriting.
          request: JSON.stringify({ table: 'Reading log', from: today, to: today })
        }
      },
      {
        id: 'series',
        source: 'tables.series@1',
        params: {
          name: 'Reading log',
          days: 1,
          request: JSON.stringify({ name: 'Pages' })
        }
      },
      {
        id: 'trackerSeries',
        source: 'health.tracker.series@1',
        params: {
          name: 'Reading log',
          days: 1,
          field: 'pages'
        }
      }
    ],
    components: [
      {
        id: 'heading',
        lego: 'ui.heading@1',
        text: 'Reading dashboard',
        placement: { row: 1, column: 1, span: 12, mobileSpan: 12 }
      },
      {
        id: 'summary-pages',
        lego: 'ui.metric-summary@1',
        title: 'Pages read',
        table: 'Reading log',
        summarySpec: JSON.stringify({ primary: 'Pages read', secondaries: [] }),
        options: { viewPeriod: 'range', rangeFrom: '01/12/2026', rangeTo: '01/12/2026' },
        placement: { row: 2, column: 1, span: 4, mobileSpan: 12 }
      },
      {
        id: 'table-rows',
        lego: 'ui.table@1',
        title: 'Entries',
        query: 'rows',
        columns: [
          { field: 'on_date', label: 'Date', format: 'date' },
          { field: 'pages', label: 'Pages', format: 'number' },
          { field: 'shelf', label: 'Shelf', format: 'text' }
        ],
        placement: { row: 3, column: 1, span: 12, mobileSpan: 12 }
      }
    ]
  };

  const result = await executePageSpec(
    spec,
    { localDate: today, timeZone: 'Asia/Kolkata' },
    undefined as never,
    undefined as never,
    { pool: runtime, workspace, owner: person }
  );

  expect(result.bundles?.['summary-pages']?.primaryValue).toBe(24);
  expect(result.queries.find(item => item.id === 'rows')?.rows.map(row => row.pages)).toEqual([24]);
  expect(result.queries.find(item => item.id === 'series')?.meta).toMatchObject({ from: yesterday, to: yesterday });
  expect((result.queries.find(item => item.id === 'series')?.meta.entries as Array<{ pages?: number }>)?.map(entry => entry.pages)).toEqual([24]);
  expect(result.queries.find(item => item.id === 'trackerSeries')?.rows.map(row => row.localDate)).toEqual([yesterday]);
  // Unrelated table / unrelated historical date duplicates must not warn on this dashboard.
  expect(result.warnings).toBeUndefined();
}, 60_000);

it('scopes repeated-row warnings to the viewed table and active date window using the table timeField', async () => {
  if (!runtime) throw new Error('database did not start');
  const spec = {
    schemaVersion: 1,
    title: 'Garden dashboard',
    queries: [{
      id: 'grows',
      source: 'tables.query@1',
      params: { name: 'Garden log', request: JSON.stringify({ table: 'Garden log', from: '2026-11-15', to: '2026-11-15' }) }
    }],
    components: [
      {
        id: 'g-heading',
        lego: 'ui.heading@1',
        text: 'Garden dashboard',
        placement: { row: 1, column: 1, span: 12, mobileSpan: 12 }
      },
      {
        id: 'g-summary',
        lego: 'ui.metric-summary@1',
        title: 'Garden',
        table: 'Garden log',
        summarySpec: JSON.stringify({ primary: 'Liters', secondaries: [] }),
        options: { viewPeriod: 'range', rangeFrom: '2026-11-15', rangeTo: '2026-11-15' },
        placement: { row: 2, column: 1, span: 4, mobileSpan: 12 }
      },
      {
        id: 'g-table',
        lego: 'ui.table@1',
        title: 'Waterings',
        query: 'grows',
        columns: [
          { field: 'watered_on', label: 'Date', format: 'date' },
          { field: 'liters', label: 'Liters', format: 'number' }
        ],
        placement: { row: 3, column: 1, span: 12, mobileSpan: 12 }
      }
    ]
  };

  const result = await executePageSpec(
    spec,
    { localDate: today, timeZone: 'Asia/Kolkata' },
    undefined as never,
    undefined as never,
    { pool: runtime, workspace, owner: person }
  );
  expect(result.warnings).toEqual([
    'Garden log: 1 extra row repeat the same day and the same values. Each was saved as its own entry, so each one is counted. Nothing was deleted.'
  ]);
}, 60_000);
