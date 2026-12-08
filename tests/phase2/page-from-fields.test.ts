import { describe, expect, it } from 'vitest';
import { findLegos } from '../../apps/health-web/src/blocks.js';
import { pageFromFields, presentTracker, trackerPageType } from '../../apps/health-web/src/page-from-fields.js';
import { validatePageSpec } from '../../apps/health-web/src/page-spec.js';

describe('pages from field types', () => {
  it('builds a line for a date and one number', () => {
    const page = pageFromFields('Reading', 'health.tracker.series@1', [
      { name: 'on_date', type: 'date' },
      { name: 'pages', type: 'number' }
    ]);
    expect(page.components.some(component => component.lego === 'ui.line-chart@1')).toBe(true);
    expect(page.components.some(component => component.lego === 'ui.heading@1')).toBe(true);
  });

  it('finds a line drawing from a number and a date', () => {
    const found = findLegos({ fields: ['number', 'date'] });
    expect(found.some(item => item.draw === 'line')).toBe(true);
  });

  it('calculates change from the stored rows and leaves an unknown detail out', () => {
    const result = presentTracker({
      tableName: 'Reading',
      source: 'health.tracker.series@1',
      fields: [{ name: 'on_date', type: 'date' }, { name: 'pages', type: 'number' }],
      rows: [
        { on_date: '2026-11-24', pages: 10 },
        { on_date: '2026-11-25', pages: 40 }
      ],
      details: ['change', 'body-mass-index']
    });
    expect(result.omitted).toEqual(['body-mass-index']);
    expect(result.rows[1]?.change).toBe(30);
    expect(result.summary).toMatch(/Change is 30/);
    expect(result.page.components.some(component => component.lego === 'ui.kpi@1' && component.valueField === 'change')).toBe(true);
    expect(result.summary).not.toMatch(/body-mass-index is/);
    validatePageSpec(result.page, {
      trackerFields: { reading: { on_date: 'date', pages: 'number' } }
    });
  });

  it('draws a line for percent, rating, duration, count, and money', () => {
    for (const type of ['number', 'count', 'duration', 'money', 'percent', 'rating']) {
      const page = pageFromFields('Log', 'health.tracker.series@1', [
        { name: 'on_date', type: 'date' },
        { name: 'amount', type }
      ]);
      expect(page.components.some(component => component.lego === 'ui.line-chart@1' && component.yField === 'amount')).toBe(true);
      validatePageSpec(page, { trackerFields: { log: { on_date: trackerPageType('date'), amount: trackerPageType(type) } } });
    }
    const table = pageFromFields('Log', 'health.tracker.series@1', [
      { name: 'on_date', type: 'date' },
      { name: 'pages', type: 'number' },
      { name: 'amount', type: 'money' }
    ]);
    expect(table.components.some(component => component.lego === 'ui.table@1')).toBe(true);
    expect(trackerPageType('money')).toBe('number');
    expect(trackerPageType('percent')).toBe('number');
    expect(trackerPageType('rating')).toBe('number');
    expect(trackerPageType('count')).toBe('number');
    expect(trackerPageType('date-time')).toBe('date');
    expect(trackerPageType('month')).toBe('date');
    expect(trackerPageType('choice')).toBe('string');
    expect(trackerPageType('boolean')).toBe('string');
    expect(trackerPageType('text')).toBe('string');
  });

  it('calculates average and change separately from the original rows', () => {
    const result = presentTracker({
      tableName: 'Reading',
      source: 'health.tracker.series@1',
      fields: [{ name: 'on_date', type: 'date' }, { name: 'pages', type: 'number' }],
      rows: [
        { on_date: '2026-11-24', pages: 10 },
        { on_date: '2026-11-25', pages: 40 }
      ],
      details: ['average', 'change']
    });
    expect(result.rows).toHaveLength(2);
    expect(result.rows[1]?.change).toBe(30);
    expect(result.rows[1]?.pages).toBe(40);
    expect(result.summary).toMatch(/Average pages is 25/);
    expect(result.summary).toMatch(/Change is 30/);
    expect(result.summary).not.toMatch(/Latest/);
    const titles = result.page.components.map(component => component.title ?? component.text ?? '');
    expect(titles.some(title => title.includes('Average pages is 25'))).toBe(true);
    expect(result.page.queries.some(query => query.params.shape?.length === 1 && query.params.shape[0] === 'average')).toBe(true);
    expect(result.page.queries.some(query => query.params.shape?.length === 1 && query.params.shape[0] === 'change')).toBe(true);
    expect(result.page.queries.find(query => query.id === 'q')?.params.shape).toBeUndefined();
    validatePageSpec(result.page, { trackerFields: { reading: { on_date: 'date', pages: 'number' } } });
  });

  it('counts a streak on the date field the rows have and does not call a missing streak zero', () => {
    const streak = presentTracker({
      tableName: 'Reading',
      source: 'health.tracker.series@1',
      fields: [{ name: 'on_date', type: 'date' }, { name: 'pages', type: 'number' }],
      rows: [
        { on_date: '2026-11-23', pages: 1 },
        { on_date: '2026-11-24', pages: 2 },
        { on_date: '2026-11-25', pages: 3 }
      ],
      details: ['streak']
    });
    expect(streak.rows[0]?.value).toBe(3);
    expect(streak.summary).toMatch(/Streak is 3/);
    expect(streak.page.components.some(component => component.lego === 'ui.kpi@1' && component.valueField === 'value')).toBe(true);

    const gap = presentTracker({
      tableName: 'Reading',
      source: 'health.tracker.series@1',
      fields: [{ name: 'on_date', type: 'date' }, { name: 'pages', type: 'number' }],
      rows: [
        { on_date: '2026-11-22', pages: 1 },
        { on_date: '2026-11-24', pages: 2 },
        { on_date: '2026-11-25', pages: 3 }
      ],
      details: ['streak']
    });
    expect(gap.summary).toMatch(/Streak is 2/);

    const missing = presentTracker({
      tableName: 'Reading',
      source: 'health.tracker.series@1',
      fields: [{ name: 'on_date', type: 'date' }, { name: 'pages', type: 'number' }],
      rows: [{ pages: 4 }],
      details: ['streak']
    });
    expect(missing.summary).toMatch(/no streak/);
    expect(missing.summary).not.toMatch(/Streak is 0/);
    expect(missing.page.components.some(component => component.lego === 'ui.kpi@1' && component.valueField === 'value')).toBe(false);
    validatePageSpec(missing.page, { trackerFields: { reading: { on_date: 'date', pages: 'number' } } });
  });

  it('works a detail out for every number field, or for the one it names', () => {
    const base = {
      tableName: 'Reading',
      source: 'health.tracker.series@1',
      fields: [{ name: 'on_date', type: 'date' }, { name: 'amount', type: 'number' }, { name: 'pages', type: 'number' }, { name: 'minutes', type: 'duration' }],
      rows: [
        { on_date: '2026-11-24', amount: 2, pages: 10, minutes: 30 },
        { on_date: '2026-11-25', amount: 3, pages: 40, minutes: 50 }
      ]
    };
    const types = { reading: { on_date: 'date', amount: 'number', pages: 'number', minutes: 'number' } };

    const every = presentTracker({ ...base, details: ['sum'] });
    expect(every.summary).toMatch(/Sum amount is 5\./);
    expect(every.summary).toMatch(/Sum pages is 50\./);
    expect(every.summary).toMatch(/Sum minutes is 80\./);
    const blocks = every.page.components.filter(component => component.lego === 'ui.kpi@1');
    expect(blocks.map(component => component.valueField)).toEqual(['amount', 'pages', 'minutes']);
    expect(every.page.queries.filter(query => query.params.shape?.[0] === 'sum').map(query => query.params.field)).toEqual(['amount', 'pages', 'minutes']);
    expect(every.rows).toHaveLength(2);
    validatePageSpec(every.page, { trackerFields: types });

    const named = presentTracker({ ...base, details: ['sum:pages', { step: 'average', field: 'minutes' }, 'max:shelf'] });
    expect(named.summary).toMatch(/Sum pages is 50\./);
    expect(named.summary).toMatch(/Average minutes is 40\./);
    expect(named.summary).not.toMatch(/amount/);
    expect(named.omitted).toEqual(['max:shelf']);
    validatePageSpec(named.page, { trackerFields: types });

    const onRows = presentTracker({ ...base, details: ['running'] });
    expect(onRows.rows[1]).toMatchObject({ running_amount: 5, running_pages: 50, running_minutes: 80 });
  });
});
