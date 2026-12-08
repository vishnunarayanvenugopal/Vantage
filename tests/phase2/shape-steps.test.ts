import { describe, expect, it } from 'vitest';
import { applyShape } from '../../apps/health-web/src/shape.js';

describe('shape steps', () => {
  it('groups by the first label field and skips missing numbers', () => {
    const rows = [
      { name: 'Oats', category: 'Food', energyKcal: 100 },
      { name: 'Oats', category: 'Food', energyKcal: 0 },
      { name: 'Oats', category: 'Food', energyKcal: null },
      { name: 'Oats', category: 'Food', energyKcal: 'no' },
      { category: 'Food', energyKcal: 40 },
      { payee: 'Cafe', energyKcal: 5 }
    ];
    expect(applyShape(rows, ['group-by'], 'energyKcal')).toEqual([
      { name: 'Oats', energyKcal: 100, count: 4 }
    ]);
    expect(rows[0]).toEqual({ name: 'Oats', category: 'Food', energyKcal: 100 });
    expect(applyShape([
      { payee: 'Shop', amountMinor: 3 },
      { payee: 'Cafe', amountMinor: 10 },
      { payee: 'Cafe', amountMinor: null },
      { amountMinor: 5 }
    ], ['group-by'], 'amountMinor')).toEqual([
      { payee: 'Shop', amountMinor: 3, count: 1 },
      { payee: 'Cafe', amountMinor: 10, count: 2 }
    ]);
  });

  it('turns number columns into name and value rows', () => {
    expect(applyShape([
      { localDate: '2026-11-01', proteinG: 20, fatG: 10, carbsG: null, updatedDate: 5, month: 3, note: 'oats' },
      { proteinG: 1, localDate: null }
    ], ['unpivot'], 'proteinG')).toEqual([
      { name: 'proteinG', value: 20, localDate: '2026-11-01' },
      { name: 'fatG', value: 10, localDate: '2026-11-01' },
      { name: 'proteinG', value: 1 }
    ]);
  });

  it('pairs each row with the row halfway back', () => {
    expect(applyShape([
      { localDate: '2026-11-04', steps: 8 },
      { localDate: '2026-11-01', steps: 1 },
      { localDate: '2026-11-03', steps: 4 },
      { localDate: '2026-11-02', steps: 2 }
    ], ['previous-period'], 'steps')).toEqual([
      { localDate: '2026-11-01', steps: 1 },
      { localDate: '2026-11-02', steps: 2 },
      { localDate: '2026-11-03', steps: 4, previous: 1, change: 3 },
      { localDate: '2026-11-04', steps: 8, previous: 2, change: 6 }
    ]);
    const missing = applyShape([
      { localDate: '2026-11-03', steps: null },
      { localDate: '2026-11-01', steps: 1 },
      { localDate: '2026-11-04', steps: 8 },
      { localDate: '2026-11-02', steps: 'no' }
    ], ['previous-period'], 'steps');
    expect(missing).toEqual([
      { localDate: '2026-11-01', steps: 1 },
      { localDate: '2026-11-02', steps: 'no' },
      { localDate: '2026-11-03', steps: null, previous: 1 },
      { localDate: '2026-11-04', steps: 8 }
    ]);
    expect(missing[2]).not.toHaveProperty('change');
    expect(missing[3]).not.toHaveProperty('previous');
    expect(missing[3]).not.toHaveProperty('change');
  });

  it('sorts a previous period by month when there is no day', () => {
    expect(applyShape([
      { month: '2026-03', spent: 5 },
      { month: '2026-01', spent: 2 },
      { month: '2026-02', spent: 9 },
      { month: '2026-04', spent: 1 }
    ], ['previous-period'], 'spent')).toEqual([
      { month: '2026-01', spent: 2 },
      { month: '2026-02', spent: 9 },
      { month: '2026-03', spent: 5, previous: 2, change: 3 },
      { month: '2026-04', spent: 1, previous: 9, change: -8 }
    ]);
  });

  it('inserts missing days without writing zero', () => {
    expect(applyShape([
      { localDate: '2026-02-02' },
      { localDate: '2026-01-31', steps: 3 },
      { localDate: '2026-01-31', steps: null }
    ], ['fill-dates'], 'steps')).toEqual([
      { localDate: '2026-01-31', steps: 3 },
      { localDate: '2026-01-31', steps: null },
      { localDate: '2026-02-01' },
      { localDate: '2026-02-02' }
    ]);
  });

  it('averages a field by weekday, Monday first', () => {
    expect(applyShape([
      { localDate: '2026-11-29', steps: null },
      { localDate: '2026-11-25', steps: 4 },
      { localDate: '2026-11-23', steps: 10 },
      { localDate: '2026-11-25', steps: 6 },
      { localDate: '2026-11-23', steps: null }
    ], ['by-weekday'], 'steps')).toEqual([
      { weekday: 'Monday', steps: 10 },
      { weekday: 'Wednesday', steps: 5 },
      { weekday: 'Sunday', steps: null }
    ]);
  });

  it('keeps eight rows and folds the rest into Other', () => {
    const rows = [
      { category: 'a', amount: 10, name: 'kept' },
      { category: 'b', amount: 9 },
      { category: 'c', amount: 8 },
      { category: 'd', amount: 7 },
      { category: 'e', amount: 6 },
      { category: 'f', amount: 5 },
      { category: 'g', amount: 4 },
      { category: 'h', amount: -1 },
      { category: 'i', amount: null }
    ];
    const shaped = applyShape(rows, ['top-n-others'], 'amount');
    expect(shaped).toHaveLength(9);
    expect(shaped.slice(0, 8).map(row => row.amount)).toEqual([10, 9, 8, 7, 6, 5, 4, -1]);
    // No label field was named, so the first key that holds text is the label.
    expect(shaped[8]).toEqual({ category: 'Other', amount: null });
    expect(applyShape(rows, ['top-n-others'], 'amount', 'name')[8]).toEqual({ name: 'Other', amount: null });
    expect(rows.map(row => row.amount)).toEqual([10, 9, 8, 7, 6, 5, 4, -1, null]);
  });

  it('leaves eight or fewer rows unchanged', () => {
    const rows = [
      { name: 'low', amount: 1 },
      { name: 'high', amount: 50 }
    ];
    expect(applyShape(rows, ['top-n-others'], 'amount')).toEqual(rows);
  });

  it('cuts numbers into named ranges and counts the rows in each', () => {
    expect(applyShape([
      { localDate: '2026-11-01', steps: 0 },
      { localDate: '2026-11-02', steps: 10 },
      { localDate: '2026-11-03', steps: 20 },
      { localDate: '2026-11-04', steps: 30 },
      { localDate: '2026-11-05', steps: null }
    ], ['bins'], 'steps')).toEqual([
      { name: '0-15', value: 2 },
      { name: '15-30', value: 2 }
    ]);
    expect(applyShape([{ steps: 4 }, { steps: 4 }], ['bins'], 'steps')).toEqual([{ name: '4', value: 2 }]);
    expect(applyShape([{ steps: null }], ['bins'], 'steps')).toEqual([]);
  });

  it('counts the days in a row ending at the latest row', () => {
    expect(applyShape([
      { localDate: '2026-11-25', weightKg: 80 },
      { localDate: '2026-11-24', weightKg: 81 },
      { localDate: '2026-11-22', weightKg: 82 },
      { localDate: '2026-11-23', weightKg: 81 },
      { localDate: '2026-11-20', weightKg: 83 },
      { localDate: '2026-11-25', weightKg: 80 }
    ], ['streak'], 'weightKg')).toEqual([{ name: 'streak', value: 4 }]);
    expect(applyShape([], ['streak'], 'weightKg')).toEqual([{ name: 'streak', value: 0 }]);
  });

  it('keeps the lowest, highest, first, last and average of each week', () => {
    expect(applyShape([
      { localDate: '2026-11-02', weightKg: 82 },
      { localDate: '2026-11-04', weightKg: 80 },
      { localDate: '2026-11-03', weightKg: 81 },
      { localDate: '2026-11-10', weightKg: 79 }
    ], ['range-by-period'], 'weightKg')).toEqual([
      { week: '2026-11-02', low: 80, high: 82, first: 82, last: 80, average: 81 },
      { week: '2026-11-09', low: 79, high: 79, first: 79, last: 79, average: 79 }
    ]);
  });

  it('turns one label field into columns and leaves a missing cell off', () => {
    expect(applyShape([
      { month: '2026-11', flow: 'income', minorUnits: 100 },
      { month: '2026-11', flow: 'expense', minorUnits: 40 },
      { month: '2026-12', flow: 'income', minorUnits: 90 }
    ], ['pivot'], 'minorUnits')).toEqual([
      { month: '2026-11', income: 100, expense: 40 },
      { month: '2026-12', income: 90 }
    ]);
  });

  it('groups by the label field the caller names, whatever it is called', () => {
    const rows = [
      { on_date: '2026-11-24', room: 'attic', shelf: 'north', pages: 12 },
      { on_date: '2026-11-25', room: 'attic', shelf: 'south', pages: 20 },
      { on_date: '2026-11-25', room: 'cellar', shelf: 'north', pages: 8 }
    ];
    expect(applyShape(rows, ['group-by'], 'pages', 'shelf')).toEqual([
      { shelf: 'north', pages: 20, count: 2 },
      { shelf: 'south', pages: 20, count: 1 }
    ]);
    // With none named: the first key that holds text. A day is not text.
    expect(applyShape(rows, ['group-by'], 'pages')).toEqual([
      { room: 'attic', pages: 32, count: 2 },
      { room: 'cellar', pages: 8, count: 1 }
    ]);
    // A named field the rows do not have falls back the same way.
    expect(applyShape(rows, ['group-by'], 'pages', 'author')[0]).toMatchObject({ room: 'attic' });
  });

  it('still adds a running total', () => {
    expect(applyShape([
      { localDate: '2026-11-01', energyKcal: 10 },
      { localDate: '2026-11-02', energyKcal: 5 },
      { localDate: '2026-11-03', energyKcal: 1 }
    ], ['running'], 'energyKcal')).toEqual([
      { localDate: '2026-11-01', energyKcal: 10, running: 10 },
      { localDate: '2026-11-02', energyKcal: 5, running: 15 },
      { localDate: '2026-11-03', energyKcal: 1, running: 16 }
    ]);
  });
});
