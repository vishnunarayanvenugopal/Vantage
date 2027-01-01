import { describe, expect, it } from 'vitest';
import { labelMatchesLoosely, rowsWithLabelsLike, runTableQuery, tableQueryRequest, type TableRow, widenedLabelRead } from '../apps/health-web/src/table-query.js';
import { trackerContract } from '../apps/health-web/src/trackers.js';

// A table that is not about health or money: a date, a page count and a shelf label.
const contract = trackerContract.parse({
  name: 'Pressing',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'shelf', label: 'Shelf', type: 'text', required: false },
    { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false }
  ]
});

const rows: TableRow[] = [
  { id: 'older-exact', at: '2026-12-01T09:00:00.000Z', values: { on_date: '2026-12-01', shelf: 'Alpha Press', pages: 10 } },
  { id: 'newer-longer', at: '2026-12-20T09:00:00.000Z', values: { on_date: '2026-12-20', shelf: 'Alpha Press Machine', pages: 30 } },
  { id: 'other', at: '2026-12-10T09:00:00.000Z', values: { on_date: '2026-12-10', shelf: 'Beta Lathe', pages: 5 } },
  { id: 'blank', at: '2026-12-11T09:00:00.000Z', values: { on_date: '2026-12-11', shelf: '', pages: 1 } }
];

describe('loose label matching for "last time" lookups', () => {
  it('matches the same label in any case and spacing', () => {
    expect(labelMatchesLoosely('ALPHA   press', 'alpha press')).toBe(true);
    expect(labelMatchesLoosely('alpha press', 'Alpha Press')).toBe(true);
  });

  it('matches a longer label that carries every word of the asked one', () => {
    expect(labelMatchesLoosely('Alpha Press Machine', 'Alpha Press')).toBe(true);
    expect(labelMatchesLoosely('Alpha Press Machines', 'Alpha Press Machine')).toBe(true);
  });

  it('matches compound words: the same words with or without spaces', () => {
    expect(labelMatchesLoosely('Alpha Pulldown', 'alpha pull down')).toBe(true);
    expect(labelMatchesLoosely('Alpha Pull Down Machine', 'alpha pull down')).toBe(true);
    expect(labelMatchesLoosely('Wide Alpha Pulldown', 'alpha pull down')).toBe(true);
    expect(labelMatchesLoosely('Pull Down', 'Pulldown')).toBe(true);
  });

  it('keeps compound matching to whole words, so a longer word does not match a shorter one', () => {
    expect(labelMatchesLoosely('Alpha Pressure', 'Alpha Press')).toBe(false);
    expect(labelMatchesLoosely('Alphapulldownish', 'alpha pull down')).toBe(false);
    expect(labelMatchesLoosely('Ab', 'a b')).toBe(false);
  });

  it('does not match a different word, a blank label or a blank ask', () => {
    expect(labelMatchesLoosely('Alpha Pressure', 'Alpha Press')).toBe(false);
    expect(labelMatchesLoosely('Beta Lathe', 'Alpha Press')).toBe(false);
    expect(labelMatchesLoosely('', 'Alpha Press')).toBe(false);
    expect(labelMatchesLoosely('Alpha Press', '   ')).toBe(false);
  });

  it('keeps every exact contains match in the widened set', () => {
    const widened = rowsWithLabelsLike(rows, [{ field: 'shelf', value: 'alpha', comparison: 'contains' }]);
    expect(widened.map(row => row.id)).toEqual(['older-exact', 'newer-longer']);
  });

  it('returns the newest matching session, not the older exact string', () => {
    const matching = rowsWithLabelsLike(rows, [{ field: 'shelf', value: 'Alpha Press', comparison: 'equals' }]);
    const latest = runTableQuery(contract, matching, {
      table: 'Pressing',
      orderBy: { field: 'on_date', direction: 'desc' },
      limit: 1
    });

    expect(latest.rows).toHaveLength(1);
    expect(latest.rows[0]).toMatchObject({ shelf: 'Alpha Press Machine', on_date: '2026-12-20' });
  });
});

// The same idea with a choice field beside the text field, and a measure on the read.
const mixed = trackerContract.parse({
  name: 'Pressing',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'shelf', label: 'Shelf', type: 'text', required: false },
    { name: 'kind', label: 'Kind', type: 'choice', choices: ['Alpha Pulldown', 'Beta Lathe'], required: false },
    { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false }
  ]
});

const variantRows: TableRow[] = [
  { id: 'short', at: '2026-12-01T09:00:00.000Z', values: { on_date: '2026-12-01', shelf: 'Alpha Pulldown', kind: 'Alpha Pulldown', pages: 10 } },
  { id: 'machine', at: '2026-12-20T09:00:00.000Z', values: { on_date: '2026-12-20', shelf: 'Alpha Pull Down Machine', kind: 'Alpha Pull Down Machine', pages: 30 } },
  { id: 'other', at: '2026-12-10T09:00:00.000Z', values: { on_date: '2026-12-10', shelf: 'Beta Lathe', kind: 'Beta Lathe', pages: 5 } }
];

describe('loose widening for text labels on a read', () => {
  it('widens a text label under a measure and names every distinct variant', () => {
    const request = tableQueryRequest.parse({ table: 'Pressing', where: [{ field: 'shelf', value: 'alpha pull down', comparison: 'equals' }], measures: [{ name: 'sum', field: 'pages' }] });
    const exact = runTableQuery(mixed, variantRows, request);
    const widened = widenedLabelRead(mixed, variantRows, request, exact);
    expect(widened).not.toBeNull();
    expect(widened!.changed).toBe(true);
    expect(widened!.result.rows[0]).toMatchObject({ sum_pages: 40 });
    expect(widened!.variants).toEqual(expect.arrayContaining(['Alpha Pulldown', 'Alpha Pull Down Machine']));
    expect(widened!.variants).toHaveLength(2);
  });

  it('does not widen a choice or select field, with or without a measure', () => {
    const request = tableQueryRequest.parse({ table: 'Pressing', where: [{ field: 'kind', value: 'alpha pull down', comparison: 'equals' }], measures: [{ name: 'sum', field: 'pages' }] });
    const exact = runTableQuery(mixed, variantRows, request);
    expect(widenedLabelRead(mixed, variantRows, request, exact)).toBeNull();
    const plain = tableQueryRequest.parse({ table: 'Pressing', where: [{ field: 'kind', value: 'alpha pull down', comparison: 'equals' }] });
    expect(widenedLabelRead(mixed, variantRows, plain, runTableQuery(mixed, variantRows, plain))).toBeNull();
  });

  it('reports no change and one variant when the exact label already holds every match', () => {
    const request = tableQueryRequest.parse({ table: 'Pressing', where: [{ field: 'shelf', value: 'Beta Lathe', comparison: 'equals' }] });
    const exact = runTableQuery(mixed, variantRows, request);
    const widened = widenedLabelRead(mixed, variantRows, request, exact);
    expect(widened).not.toBeNull();
    expect(widened!.changed).toBe(false);
    expect(widened!.variants).toEqual(['Beta Lathe']);
  });
});
