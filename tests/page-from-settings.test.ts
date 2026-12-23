import { describe, expect, it } from 'vitest';
import { compactFromPage } from '../apps/health-web/src/page-compact.js';
import { pageFromSettings, type SettingsPageGoal } from '../apps/health-web/src/page-from-settings.js';
import { validatePageSpec } from '../apps/health-web/src/page-spec.js';
import { runTableQuery, tableQueryRequest, type TableRow } from '../apps/health-web/src/table-query.js';
import { tableSettings } from '../apps/health-web/src/table-settings.js';
import { trackerContract, type TrackerContract } from '../apps/health-web/src/trackers.js';
import { applyShape, type ShapeStep } from '../apps/health-web/src/shape.js';

const reading = {
  name: 'Reading', timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false },
    { name: 'minutes', label: 'Minutes', type: 'duration', unit: 'min', required: false },
    { name: 'chapters', label: 'Chapters', type: 'count', required: false },
    { name: 'shelf', label: 'Shelf', type: 'text', required: false }
  ]
} as TrackerContract;

const day = '2026-11-26'; // a Thursday
const rows: TableRow[] = [
  { id: 'r1', at: '2026-11-18T10:00:00.000Z', values: { on_date: '2026-11-18', pages: 99, minutes: 90, chapters: 4, shelf: 'older' } },
  { id: 'r2', at: '2026-11-24T10:00:00.000Z', values: { on_date: '2026-11-24', pages: 30, minutes: 40, chapters: 1, shelf: 'top' } },
  { id: 'r3', at: '2026-11-26T08:00:00.000Z', values: { on_date: day, pages: 12, minutes: 20, chapters: 1, shelf: 'top' } },
  { id: 'r4', at: '2026-11-26T20:00:00.000Z', values: { on_date: day, pages: 8, minutes: 10, chapters: 0, shelf: 'low' } }
];

const goals: SettingsPageGoal[] = [
  { field: 'pages', comparator: 'at-least', value: 30, period: 'day' },
  { field: 'minutes', comparator: 'at-least', value: 200, period: 'week' }
];

/** The field types the server knows for this table: its own fields and nothing else. */
const storedTypes = { reading: { on_date: 'date', pages: 'number', minutes: 'number', chapters: 'number', shelf: 'string' } };

/** What the server returns for each query of the page: the read, then the shape. */
function execute(page: ReturnType<typeof pageFromSettings>['page']) {
  validatePageSpec(page, { trackerFields: storedTypes });
  return {
    queries: page.queries.map(query => {
      if (query.source === 'tables.series@1') return { id: query.id, rows: [] };
      const request = tableQueryRequest.parse(JSON.parse(String(query.params.request)));
      const read = runTableQuery(reading, rows, request).rows;
      return { id: query.id, rows: applyShape(read, query.params.shape as ShapeStep[] | undefined, query.params.field) };
    })
  };
}

describe('a page from what is stored for a table', () => {
  it('draws five number blocks and the rows for a table with three number fields and two goals', () => {
    const built = pageFromSettings({ contract: reading, rows, goals, day });
    expect(built.fromRecord).toBe(false);
    expect(built.numbers.map(item => [item.kind, item.label, item.value, item.target])).toEqual([
      ['field', 'Pages', 20, undefined],
      ['field', 'Minutes', 30, undefined],
      ['field', 'Chapters', 1, undefined],
      ['goal', 'Pages', 20, 30],
      ['goal', 'Minutes, week', 70, 200]
    ]);
    expect(built.numbers[3]?.relation).toBe('under');
    expect(built.numbers[0]?.unit).toBe('pages');

    const blocks = built.page.components.filter(item => item.draw === 'number' || item.draw === 'goal');
    expect(blocks).toHaveLength(5);
    expect(blocks.map(item => item.valueField)).toEqual(['pages', 'minutes', 'chapters', 'pages', 'minutes']);
    expect(blocks.filter(item => item.target !== undefined).map(item => item.target)).toEqual([30, 200]);
    const table = built.page.components.find(item => item.lego === 'ui.table@1');
    expect(table?.columns?.map(column => column.field)).toEqual(['on_date', 'pages', 'minutes', 'chapters', 'shelf']);
    expect(table?.lego).toBe('ui.table@1');
    const pages = built.page.components.find(item => item.title === 'Pages' && item.draw === 'area');
    const minutes = built.page.components.find(item => item.title === 'Minutes' && item.draw === 'line');
    const shelf = built.page.components.find(item => item.title === 'Pages by Shelf' && item.draw === 'bars');
    expect(pages?.placement).toMatchObject({ span: 12 });
    expect(minutes?.placement).toMatchObject({ span: 6 });
    expect(shelf).toMatchObject({ xField: 'shelf', yField: 'sum_pages', placement: { span: 12 } });
    expect(built.rows.map(row => row.shelf)).toEqual(['top', 'low']);
    expect(built.rows.every(row => !('id' in row))).toBe(true);

    // The server accepts the page with only the table's own fields, and the blocks read the same numbers.
    const data = execute(built.page);
    const drawn = compactFromPage(built.page, data);
    expect(drawn.numbers?.map(item => item.value)).toEqual([20, 30, 1, 20, 70]);
    expect(drawn.draw).toBe('bars');
    expect(drawn.title).toBe('Pages by Shelf');
    expect(drawn.rows).toEqual(expect.arrayContaining([{ shelf: 'top', sum_pages: 12 }, { shelf: 'low', sum_pages: 8 }]));
  });

  it('lists the rows of the chosen period', () => {
    const week = pageFromSettings({ contract: reading, rows, goals: [], day, period: 'week' });
    expect(week.rows.map(row => row.on_date)).toEqual(['2026-11-24', day, day]);
    expect(week.numbers.map(item => item.value)).toEqual([50, 70, 2]);
    const all = pageFromSettings({ contract: reading, rows, goals: [], day, period: 'all' });
    expect(all.rows).toHaveLength(4);
    execute(all.page);
  });

  it('follows the stored record: blocks, then calculations, then goals no block shows', () => {
    const settings = tableSettings.parse({
      labelField: 'shelf',
      blocks: [
        { id: 'week', lego: 'ui.total@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'week', title: 'Pages this week' },
        { id: 'pace', lego: 'ui.kpi@1', shows: { calculation: 'Pages per hour' }, period: 'week' },
        { id: 'goal', lego: 'ui.goal@1', shows: { goal: 'minutes' }, period: 'week', title: 'Weekly minutes' }
      ],
      calculations: [
        {
          name: 'Pages per hour', unit: 'pages/h', expression: 'round(pages / minutes * 60, 1)',
          inputs: {
            pages: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'week' },
            minutes: { table: 'Reading', field: 'minutes', aggregate: 'sum', period: 'week' }
          },
          approvedAt: '2026-11-27'
        },
        {
          name: 'Days to finish', unit: 'days', expression: 'round(left / per_day)',
          inputs: {
            left: { profile: 'pages left' },
            per_day: { table: 'Reading', field: 'pages', aggregate: 'average', period: 'all', last: 3 }
          },
          approvedAt: '2026-11-27'
        }
      ]
    });
    const built = pageFromSettings({ contract: reading, rows, goals, settings, day, profile: { 'pages left': 100 } });
    expect(built.fromRecord).toBe(true);
    expect(built.numbers.map(item => [item.kind, item.label, item.value])).toEqual([
      ['field', 'Pages this week', 50],
      ['calculation', 'Pages per hour', 42.9],
      ['goal', 'Weekly minutes', 70],
      ['calculation', 'Days to finish', 6],
      ['goal', 'Pages', 20]
    ]);
    expect(built.numbers[1]?.unit).toBe('pages/h');
    const texts = built.page.components.filter(item => item.lego === 'ui.text@1').map(item => item.text);
    expect(texts).toContain('Pages per hour: 42.9 pages/h');
    expect(built.summary).toMatch(/Weekly minutes is 70 min, under the target of 200\./);
    const charts = built.page.components.filter(item => item.lego === 'ui.line-chart@1' || item.lego === 'ui.bar-chart@1');
    expect(charts.map(item => item.title)).toContain('Pages per hour');
    expect(charts.map(item => item.title)).not.toContain('Pages');

    const data = execute(built.page);
    // Without the worked-out numbers the card shows the blocks a query feeds. With them it shows all of them.
    expect(compactFromPage(built.page, data).numbers?.map(item => item.label)).toEqual(['Pages this week', 'Weekly minutes', 'Pages']);
    const card = compactFromPage(built.page, data, { numbers: built.numbers });
    expect(card.numbers?.map(item => item.label)).toEqual(['Pages this week', 'Pages per hour', 'Weekly minutes', 'Days to finish', 'Pages']);
    expect(card.note ?? '').not.toMatch(/Pages per hour/);
  });

  it('names the missing input of a calculation and guesses no number', () => {
    const settings = tableSettings.parse({
      calculations: [{
        name: 'Days to finish', unit: 'days', expression: 'round(left / per_day)',
        inputs: {
          left: { profile: 'pages left' },
          per_day: { table: 'Reading', field: 'pages', aggregate: 'average', period: 'week' }
        },
        approvedAt: '2026-11-27'
      }]
    });
    const built = pageFromSettings({ contract: reading, rows, settings, day, profile: {} });
    expect(built.numbers).toHaveLength(1);
    expect(built.numbers[0]).toMatchObject({ kind: 'calculation', label: 'Days to finish', value: null, missing: ['left'], note: 'needs: left' });
    const texts = built.page.components.filter(item => item.lego === 'ui.text@1').map(item => item.text);
    expect(texts).toContain('Days to finish needs: left');
    expect(JSON.stringify(built.page)).not.toMatch(/Days to finish: \d/);
    expect(built.summary).toBe('Days to finish needs: left.');
    execute(built.page);
    const card = compactFromPage(built.page, execute(built.page), { numbers: built.numbers });
    expect(card.numbers).toEqual([{ label: 'Days to finish', value: null, unit: 'days', note: 'needs: left' }]);
  });

  it('shows a goal on a calculation against its target', () => {
    const settings = tableSettings.parse({
      calculations: [{
        name: 'pace', unit: 'pages/h', expression: 'pages / minutes * 60',
        inputs: {
          pages: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'day' },
          minutes: { table: 'Reading', field: 'minutes', aggregate: 'sum', period: 'day' }
        },
        approvedAt: '2026-11-27'
      }]
    });
    const built = pageFromSettings({
      contract: reading, rows, settings, day,
      goals: [{ formula: 'pace', comparator: 'at-least', value: 30, period: 'day' }]
    });
    expect(built.numbers.at(-1)).toMatchObject({ kind: 'goal', label: 'pace', value: 40, target: 30, relation: 'over' });
  });

  it('does not add up a number whose rows use more than one unit', () => {
    const items = trackerContract.parse({
      name: 'Items', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: true },
        { name: 'unit', label: 'Unit', type: 'text', required: true },
        { name: 'energy', label: 'Energy', type: 'number', required: false }
      ]
    });
    const rows: TableRow[] = [
      { id: 'a', at: '2026-11-27T08:00:00.000Z', values: { on_date: day, amount: 2, unit: 'count', energy: 100 } },
      { id: 'b', at: '2026-11-27T09:00:00.000Z', values: { on_date: day, amount: 0.7, unit: 'piece', energy: 50 } }
    ];
    const mixed = pageFromSettings({ contract: items, rows, day });
    expect(mixed.numbers.map(number => number.label)).not.toContain('Amount');
    expect(mixed.numbers.find(number => number.label === 'Energy')).toMatchObject({ value: 150 });
    const same = pageFromSettings({
      contract: items, day,
      rows: rows.map(row => ({ ...row, values: { ...row.values, unit: 'g' } }))
    });
    expect(same.numbers.find(number => number.label === 'Amount')).toMatchObject({ value: 2.7 });
  });

  it('adds up a plain number field only when a day has several values', () => {
    const once: TableRow[] = [
      { id: 'a', at: '2026-11-25T10:00:00.000Z', values: { on_date: '2026-11-25', pages: 300 } },
      { id: 'b', at: '2026-11-26T10:00:00.000Z', values: { on_date: day, pages: 310 } }
    ];
    const built = pageFromSettings({ contract: reading, rows: once, day, period: 'week' });
    expect(built.numbers[0]).toMatchObject({ label: 'Pages', value: 310 });
  });

  it('draws the charts the stored record asked for, and does not add others', () => {
    const settings = tableSettings.parse({
      labelField: 'shelf',
      blocks: [
        { id: 'pages-fill', lego: 'ui.area@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'all', title: 'Pages over days' },
        { id: 'minutes-line', lego: 'ui.line-chart@1', shows: { field: 'minutes', aggregate: 'sum' }, period: 'all', title: 'Minutes over days' }
      ]
    });
    const built = pageFromSettings({ contract: reading, rows, settings, day });
    execute(built.page);
    const charts = built.page.components.filter(item => item.draw === 'area' || item.draw === 'line' || item.draw === 'bars');
    expect(charts.map(item => [item.draw, item.title])).toEqual([
      ['area', 'Pages over days'],
      ['line', 'Minutes over days']
    ]);
    expect(charts[1]?.options).toMatchObject({ fill: 'none' });
    expect(built.page.components.some(item => item.draw === 'bars')).toBe(false);
  });

  it('draws bars by the row label when the stored chart is bars', () => {
    const settings = tableSettings.parse({
      labelField: 'shelf',
      blocks: [
        { id: 'by-shelf', lego: 'ui.bar-chart@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'day', title: 'Pages by shelf' }
      ]
    });
    const built = pageFromSettings({ contract: reading, rows, settings, day });
    const data = execute(built.page);
    const chart = built.page.components.find(item => item.draw === 'bars');
    expect(chart).toMatchObject({ title: 'Pages by shelf', xField: 'shelf', yField: 'sum_pages', placement: { span: 12 } });
    expect(built.page.components.filter(item => item.draw === 'line' || item.draw === 'area')).toEqual([]);
    const rowsFor = data.queries.find(query => query.id === chart?.query)?.rows ?? [];
    expect(rowsFor).toEqual(expect.arrayContaining([{ shelf: 'top', sum_pages: 12 }, { shelf: 'low', sum_pages: 8 }]));
  });

  it('uses one line for a single reading a day, and bars plus a filled chart when rows carry a label and an amount', () => {
    const mark = trackerContract.parse({
      name: 'Mark', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'mark', label: 'Mark', type: 'number', unit: 'cm', required: false }
      ]
    });
    const marks: TableRow[] = [
      { id: 'a', at: '2026-11-25T10:00:00.000Z', values: { on_date: '2026-11-25', mark: 80 } },
      { id: 'b', at: '2026-11-26T10:00:00.000Z', values: { on_date: day, mark: 81 } }
    ];
    const marked = pageFromSettings({ contract: mark, rows: marks, day, period: 'week' });
    expect(marked.page.components.filter(item => item.draw === 'bars')).toEqual([]);
    expect(marked.page.components.find(item => item.title === 'Mark' && item.draw === 'line')?.placement).toMatchObject({ span: 12 });

    const ledger = trackerContract.parse({
      name: 'Ledger', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'amount', label: 'Amount', type: 'money', unit: 'INR', required: false },
        { name: 'lane', label: 'Lane', type: 'text', required: false }
      ]
    });
    const ledgerRows: TableRow[] = [
      { id: 'a', at: '2026-11-25T10:00:00.000Z', values: { on_date: '2026-11-25', amount: 40, lane: 'north' } },
      { id: 'b', at: '2026-11-26T10:00:00.000Z', values: { on_date: day, amount: 10, lane: 'north' } },
      { id: 'c', at: '2026-11-26T11:00:00.000Z', values: { on_date: day, amount: 25, lane: 'south' } }
    ];
    const built = pageFromSettings({ contract: ledger, rows: ledgerRows, day, settings: tableSettings.parse({ labelField: 'lane' }) });
    const charts = built.page.components.filter(item => item.draw === 'bars' || item.draw === 'area' || item.draw === 'line');
    expect(charts.map(item => item.draw)).toEqual(['bars', 'area']);
    expect(charts[0]).toMatchObject({ title: 'Amount by Lane', xField: 'lane' });
  });

  it('groups a label across the week when today has only one value', () => {
    const practice = trackerContract.parse({
      name: 'Practice', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'minutes', label: 'Minutes', type: 'duration', unit: 'min', required: false },
        { name: 'piece', label: 'Piece', type: 'text', required: false }
      ]
    });
    const rows: TableRow[] = [
      { id: 'a', at: '2026-11-25T18:00:00.000Z', values: { on_date: '2026-11-25', minutes: 20, piece: 'scale' } },
      { id: 'b', at: '2026-11-26T18:00:00.000Z', values: { on_date: day, minutes: 40, piece: 'song' } }
    ];
    const built = pageFromSettings({ contract: practice, rows, day, settings: tableSettings.parse({ labelField: 'piece' }) });
    const chart = built.page.components.find(item => item.draw === 'bars');
    expect(chart).toMatchObject({ title: 'Minutes by Piece', xField: 'piece' });
  });

  it('does not repeat a stored chart as a number card', () => {
    const settings = tableSettings.parse({
      blocks: [
        { id: 'pages-fill', lego: 'ui.area@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'all', title: 'Pages over days' }
      ]
    });
    const built = pageFromSettings({ contract: reading, rows, settings, day });
    expect(built.page.components.filter(item => item.title === 'Pages over days').map(item => item.draw)).toEqual(['area']);
  });

  it('draws a goal bar from the latest value of one field on another table', () => {
    const settings = tableSettings.parse({
      calculations: [{
        name: 'Level', unit: '', expression: 'reading', approvedAt: '2026-11-26T00:00:00.000Z',
        inputs: { reading: { table: 'Marks', field: 'level', aggregate: 'latest', period: 'day' } }
      }],
      blocks: [{ id: 'level-bar', lego: 'ui.goal@1', shows: { calculation: 'Level' }, period: 'day', title: 'Level' }]
    });
    const built = pageFromSettings({
      contract: reading, rows, day, settings,
      goals: [{ formula: 'Level', comparator: 'at-most', value: 120, period: 'day', measure: 'latest' }],
      otherRows: {
        marks: [
          { day, values: { on_date: day, level: 110, at_time: '08:00' } },
          { day, values: { on_date: day, level: 128, at_time: '21:00' } }
        ]
      }
    });
    const bar = built.page.components.find(item => item.title === 'Level');
    expect(bar).toMatchObject({ lego: 'ui.progress@1', draw: 'goal', recipe: ['bar', 'text'], valueField: 'level', target: 120, goalComparator: 'at-most' });
    const query = built.page.queries.find(item => item.id === bar?.query);
    expect(query?.params.name).toBe('Marks');
    expect(JSON.parse(String(query?.params.request)).table).toBe('Marks');
    expect(built.numbers.filter(item => item.label === 'Level')).toEqual([
      expect.objectContaining({ value: 128, target: 120 })
    ]);
    validatePageSpec(built.page, { trackerFields: storedTypes });
  });

  it('includes explicitly requested single-point series lines beyond the default first 12', () => {
    const many = trackerContract.parse({
      name: 'Mark', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'm1', label: 'M1', type: 'number', required: false },
        { name: 'm2', label: 'M2', type: 'number', required: false }
      ]
    });
    const built = pageFromSettings({
      contract: many,
      rows: [{ id: 'a', at: `${day}T10:00:00.000Z`, values: { on_date: day, m1: 12, m2: 48.6 } }],
      day,
      seriesNames: ['m2']
    });
    expect(built.lines.find(item => item.name === 'M2')?.points).toEqual([{ day, value: 48.6 }]);
  });
});
