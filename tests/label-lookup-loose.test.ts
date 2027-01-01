import { describe, expect, it } from 'vitest';
import { labelMatchesLoosely, rowsWithLabelsLike, runTableQuery, type TableRow } from '../apps/health-web/src/table-query.js';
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
