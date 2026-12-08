import { describe, expect, it } from 'vitest';
import { compactFromPage } from '../apps/health-web/src/page-compact.js';

const page = (components: Array<Record<string, unknown>>, queries = [{ id: 'q' }]) => ({ title: 'Shelf', queries, components });

describe('compact charts', () => {
  it('buckets a long line to 60 points', () => {
    const rows = Array.from({ length: 200 }, (_, index) => ({ day: `2026-01-${String(index + 1).padStart(2, '0')}`, amount: index }));
    const compact = compactFromPage(page([{ lego: 'ui.line-chart@1', title: 'Amount', query: 'q', xField: 'day', yField: 'amount' }]), { queries: [{ id: 'q', rows }] });
    expect(compact.draw).toBe('line');
    expect(compact.rows.length).toBeLessThanOrEqual(60);
    expect(compact.note).toMatch(/of 200/);
    expect(JSON.stringify(compact).length).toBeLessThan(8000);
  });

  it('folds extra bars into Other', () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({ name: `item-${index}`, amount: index + 1 }));
    const compact = compactFromPage(page([{ lego: 'ui.bar-chart@1', query: 'q', xField: 'name', yField: 'amount' }]), { queries: [{ id: 'q', rows }] });
    expect(compact.rows).toHaveLength(8);
    expect(compact.rows.at(-1)?.name).toBe('Other');
  });

  it('trims a wide table and counts what was left out', () => {
    const row = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`c${index}`, index]));
    const rows = Array.from({ length: 23 }, () => row);
    const compact = compactFromPage(page([{ lego: 'ui.table@1', query: 'q' }]), { queries: [{ id: 'q', rows }] });
    expect(compact.shownRows).toBe(5);
    expect(compact.shownColumns).toBe(4);
    expect(compact.note).toBe('5 of 23 rows, 4 of 9 columns');
  });

  it('says when there are no rows', () => {
    const compact = compactFromPage(page([{ lego: 'ui.line-chart@1', query: 'q', xField: 'day', yField: 'amount' }]), { queries: [{ id: 'q', rows: [] }] });
    expect(compact.draw).toBe('empty');
    expect(compact.note).toBe('No rows for this.');
  });

  it('draws the first block of a page with several queries and no number blocks', () => {
    const compact = compactFromPage(page([{ lego: 'ui.line-chart@1', query: 'q', xField: 'day', yField: 'amount' }], [{ id: 'q' }, { id: 'r' }]), { queries: [{ id: 'q', rows: [{ day: '2026-01-01', amount: 1 }] }] });
    expect(compact.draw).toBe('line');
    expect(compact.numbers).toBeUndefined();
  });

  it('keeps a page that is one number as one number', () => {
    const compact = compactFromPage(page([{ lego: 'ui.goal@1', title: 'Pages', query: 'q', valueField: 'pages', target: 30 }]), { queries: [{ id: 'q', rows: [{ pages: 20 }] }] });
    expect(compact.draw).toBe('number');
    expect(compact.goal).toEqual({ value: 30, label: '20 of 30' });
    expect(compact.numbers).toBeUndefined();
  });

  it('shows a row of up to eight numbers above the table', () => {
    const fields = ['pages', 'minutes', 'chapters', 'notes', 'breaks', 'visits', 'loans'];
    const components: Array<Record<string, unknown>> = [
      ...fields.map(field => ({ lego: 'ui.kpi@1', title: field, query: 'q', valueField: field, aggregation: 'sum', unit: field === 'minutes' ? 'min' : '' })),
      { lego: 'ui.goal@1', title: 'Pages this week', query: 'week', valueField: 'pages', target: 100, unit: 'pages' },
      { lego: 'ui.table@1', title: 'Shelf log', query: 'q', columns: [{ field: 'on_date' }, { field: 'pages' }, { field: 'shelf' }] }
    ];
    const rows = [
      { id: 'a', on_date: '2026-11-26', pages: 12, minutes: 20, chapters: 1, shelf: 'top' },
      { id: 'b', on_date: '2026-11-26', pages: 8, minutes: 10, chapters: 0, shelf: 'low' }
    ];
    const compact = compactFromPage(page(components, [{ id: 'q' }, { id: 'week' }]), { queries: [{ id: 'q', rows }, { id: 'week', rows: [{ pages: 50 }] }] });
    expect(compact.draw).toBe('table');
    expect(compact.numbers).toHaveLength(8);
    expect(compact.numbers?.slice(0, 3)).toEqual([
      { label: 'pages', value: 20 },
      { label: 'minutes', value: 30, unit: 'min' },
      { label: 'chapters', value: 1 }
    ]);
    expect(compact.numbers?.[3]).toEqual({ label: 'notes', value: null });
    expect(compact.columns).toEqual(['on_date', 'pages', 'shelf']);
    expect(compact.rows).toEqual([
      { on_date: '2026-11-26', pages: 12, shelf: 'top' },
      { on_date: '2026-11-26', pages: 8, shelf: 'low' }
    ]);

    const goalFirst = compactFromPage(page([components[7]!, components[0]!, components[8]!], [{ id: 'q' }, { id: 'week' }]), { queries: [{ id: 'q', rows }, { id: 'week', rows: [{ pages: 50 }] }] });
    expect(goalFirst.numbers).toEqual([
      { label: 'Pages this week', value: 50, unit: 'pages', target: 100 },
      { label: 'pages', value: 20 }
    ]);
  });

  it('shows the numbers alone when the page has no other block, and keeps them when there are no rows', () => {
    const numbers = [{ lego: 'ui.kpi@1', title: 'Pages', query: 'q', valueField: 'pages', aggregation: 'sum' }, { lego: 'ui.kpi@1', title: 'Minutes', query: 'q', valueField: 'minutes', aggregation: 'sum' }];
    const alone = compactFromPage(page(numbers), { queries: [{ id: 'q', rows: [{ pages: 3, minutes: 9 }] }] });
    expect(alone.draw).toBe('numbers');
    expect(alone.numbers?.map(item => item.value)).toEqual([3, 9]);
    const empty = compactFromPage(page([...numbers, { lego: 'ui.table@1', query: 'q' }]), { queries: [{ id: 'q', rows: [] }] });
    expect(empty.draw).toBe('empty');
    expect(empty.numbers?.map(item => item.value)).toEqual([null, null]);
  });
});
