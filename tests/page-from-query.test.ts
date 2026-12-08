import { describe, expect, it } from 'vitest';
import { pageFromQuery } from '../apps/health-web/src/page-from-query.js';
import { pageSpecSchema, validatePageSpec } from '../apps/health-web/src/page-spec.js';
import { runTableQuery, type TableQueryRequest, type TableQueryResult, type TableRow } from '../apps/health-web/src/table-query.js';
import type { TrackerContract } from '../apps/health-web/src/trackers.js';

const meals = {
  name: 'Meals', timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'category', label: 'Category', type: 'text', required: true },
    { name: 'energy_kcal', label: 'Energy', type: 'number', required: false },
    { name: 'share', label: 'Share', type: 'number', required: false }
  ]
} as TrackerContract;

const mealRows: TableRow[] = [
  { id: 'm1', at: '2026-11-24', values: { on_date: '2026-11-24', category: 'Dairy', energy_kcal: 150, share: 0.4 } },
  { id: 'm2', at: '2026-11-25', values: { on_date: '2026-11-25', category: 'Dairy', energy_kcal: 100, share: 0.2 } },
  { id: 'm3', at: '2026-11-25', values: { on_date: '2026-11-25', category: 'Poultry', energy_kcal: 210, share: 0.8 } }
];

const shelves = {
  name: 'Shelves', timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'shelf', label: 'Shelf', type: 'text', required: true },
    { name: 'pages', label: 'Pages', type: 'number', required: false },
    { name: 'share', label: 'Share', type: 'number', required: false }
  ]
} as TrackerContract;

const shelfRows: TableRow[] = [
  { id: 's1', at: '2026-11-24', values: { on_date: '2026-11-24', shelf: 'North', pages: 12, share: 0.3 } },
  { id: 's2', at: '2026-11-25', values: { on_date: '2026-11-25', shelf: 'North', pages: 8, share: 0.2 } },
  { id: 's3', at: '2026-11-25', values: { on_date: '2026-11-25', shelf: 'South', pages: 20, share: 0.5 } }
];

const samples = [
  { contract: meals, rows: mealRows, group: 'category', measure: 'energy_kcal', goal: 2000 },
  { contract: shelves, rows: shelfRows, group: 'shelf', measure: 'pages', goal: 40 }
];

function trackerFields(contract: TrackerContract, request: TableQueryRequest, result: TableQueryResult) {
  const fields: Record<string, string> = {};
  for (const field of contract.fields) {
    const numeric = ['number', 'count', 'duration', 'money', 'percent', 'rating'].includes(field.type);
    const date = ['date', 'date-time', 'month'].includes(field.type);
    fields[field.name] = numeric ? 'number' : date ? 'date' : 'string';
  }
  for (const measure of request.measures ?? []) {
    const key = measure.field ? `${measure.name}_${measure.field}` : measure.name;
    if (/^[a-z][A-Za-z0-9_]{0,39}$/.test(key)) fields[key] = 'number';
  }
  for (const group of request.groupBy ?? []) {
    if (group.period) fields[group.field] = 'date';
  }
  for (const name of result.fields) {
    if (/^[a-z][A-Za-z0-9_]{0,39}$/.test(name) && !fields[name]) fields[name] = 'string';
  }
  fields.share = 'number';
  return { [contract.name.toLowerCase()]: fields };
}

function draw(sample: typeof samples[number], request: TableQueryRequest, goals?: ReadonlyArray<{ field?: string; value: number }>) {
  const result = runTableQuery(sample.contract, sample.rows, request);
  const page = pageFromQuery(sample.contract, request, result, goals);
  pageSpecSchema.parse(page);
  validatePageSpec(page, { trackerFields: trackerFields(sample.contract, request, result) });
  expect(page.queries[0]?.source).toBe('tables.query@1');
  expect(JSON.parse(String(page.queries[0]?.params.request)).table).toBe(sample.contract.name);
  expect(page.queries.every(query => !('rows' in query))).toBe(true);
  expect(page.components.some(component => component.lego === 'ui.heading@1')).toBe(true);
  return { page, result };
}

describe('pages from a query result', () => {
  for (const sample of samples) {
    const measureKey = `sum_${sample.measure}`;
    describe(sample.contract.name, () => {
      it('draws a line for one date group and one measure', () => {
        const { page, result } = draw(sample, {
          table: sample.contract.name,
          from: '2026-11-24',
          to: '2026-11-25',
          groupBy: [{ field: 'on_date', period: 'day' }],
          measures: [{ name: 'sum', field: sample.measure }]
        });
        expect(result.rows.length).toBeGreaterThan(1);
        expect(result.fields).toContain(measureKey);
        const line = page.components.find(component => component.lego === 'ui.line-chart@1');
        expect(line?.xField).toBe('on_date');
        expect(line?.yField).toBe(measureKey);
      });

      it('adds a target line when a goal matches the measure', () => {
        const { page } = draw(sample, {
          table: sample.contract.name,
          groupBy: [{ field: 'on_date', period: 'day' }],
          measures: [{ name: 'sum', field: sample.measure }]
        }, [{ field: sample.measure, value: sample.goal }]);
        const line = page.components.find(component => component.lego === 'ui.line-goal@1');
        expect(line?.yField).toBe(measureKey);
        expect(line?.target).toBe(sample.goal);
        expect(line?.options).toMatchObject({ reference: 'target' });
      });

      it('keeps a plain line when the goal is for a different field', () => {
        const { page } = draw(sample, {
          table: sample.contract.name,
          groupBy: [{ field: 'on_date', period: 'week' }],
          measures: [{ name: 'sum', field: sample.measure }]
        }, [{ field: 'share', value: sample.goal }]);
        expect(page.components.some(component => component.lego === 'ui.line-chart@1')).toBe(true);
        expect(page.components.some(component => component.lego === 'ui.line-goal@1')).toBe(false);
      });

      it('draws bars for one text group and one measure', () => {
        const { page, result } = draw(sample, {
          table: sample.contract.name,
          groupBy: [{ field: sample.group }],
          measures: [{ name: 'sum', field: sample.measure }]
        });
        expect(result.rows.length).toBe(2);
        const bars = page.components.find(component => component.lego === 'ui.bar-chart@1');
        expect(bars?.xField).toBe(sample.group);
        expect(bars?.yField).toBe(measureKey);
      });

      it('uses share bars for a share measure because pie cannot bind a label and a number', () => {
        const { page } = draw(sample, {
          table: sample.contract.name,
          groupBy: [{ field: sample.group }],
          measures: [{ name: 'sum', field: 'share' }]
        });
        expect(page.queries[0]?.params.shape).toContain('share');
        const bars = page.components.find(component => component.yField === 'share');
        expect(bars?.lego).toBe('ui.bar-chart@1');
        expect(bars?.xField).toBe(sample.group);
        expect(page.components.some(component => component.lego === 'ui.pie@1')).toBe(false);
      });

      it('draws stacked bars for two groups', () => {
        const { page } = draw(sample, {
          table: sample.contract.name,
          groupBy: [{ field: 'on_date', period: 'day' }, { field: sample.group }],
          measures: [{ name: 'sum', field: sample.measure }]
        });
        const bars = page.components.find(component => component.lego === 'ui.bars-stacked@1');
        expect(bars?.xField).toBe('on_date');
        expect(bars?.seriesField).toBe(sample.group);
        expect(bars?.yField).toBe(measureKey);
        expect(bars?.options).toMatchObject({ stack: 'stacked' });
      });

      it('shows one number as a progress bar when a goal is given', () => {
        const { page, result } = draw(sample, {
          table: sample.contract.name,
          measures: [{ name: 'sum', field: sample.measure }]
        }, [{ field: sample.measure, value: sample.goal }]);
        expect(result.rows).toHaveLength(1);
        const progress = page.components.find(component => component.valueField === measureKey);
        expect(progress?.lego).toBe('ui.progress@1');
        expect(progress?.draw).toBe('goal');
        expect(progress?.target).toBe(sample.goal);
      });

      it('shows one number without a goal as a single value', () => {
        const { page } = draw(sample, {
          table: sample.contract.name,
          measures: [{ name: 'sum', field: sample.measure }]
        });
        const kpi = page.components.find(component => component.lego === 'ui.kpi@1');
        expect(kpi?.valueField).toBe(measureKey);
        expect(kpi?.aggregation).toBe('sum');
      });

      it('falls back to a table for raw rows and for two measures', () => {
        const raw = draw(sample, { table: sample.contract.name, from: '2026-11-24', to: '2026-11-25' });
        expect(raw.result.rows.length).toBe(3);
        expect(raw.page.components.some(component => component.lego === 'ui.table@1')).toBe(true);
        const wide = draw(sample, {
          table: sample.contract.name,
          groupBy: [{ field: 'on_date', period: 'day' }],
          measures: [{ name: 'sum', field: sample.measure }, { name: 'max', field: sample.measure }]
        });
        expect(wide.page.components.some(component => component.lego === 'ui.table@1')).toBe(true);
        expect(wide.page.components.some(component => component.lego === 'ui.line-chart@1')).toBe(false);
      });
    });
  }

  it('offers only the table\'s own fields as columns of a plain read over several days', () => {
    const request: TableQueryRequest = { table: 'Shelves', from: '2026-11-24', to: '2026-11-25' };
    const result = runTableQuery(shelves, shelfRows, request);
    expect(result.fields).toContain('id');
    const page = pageFromQuery(shelves, request, result);
    const table = page.components.find(component => component.lego === 'ui.table@1');
    expect(table?.columns?.map(column => column.field)).toEqual(['on_date', 'shelf', 'pages', 'share']);
    // The server checks the page against the stored fields only.
    validatePageSpec(page, { trackerFields: { shelves: { on_date: 'date', shelf: 'string', pages: 'number', share: 'number' } } });
  });
});
