import { describe, expect, it } from 'vitest';
import { runTableQuery, type TableRow } from '../../apps/health-web/src/table-query.js';
import type { TrackerContract } from '../../apps/health-web/src/trackers.js';

const contract = {
  name: 'Meals', timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'category', label: 'Category', type: 'text', required: false },
    { name: 'energy_kcal', label: 'Energy', type: 'number', required: false }
  ]
} as TrackerContract;

const rows: TableRow[] = [
  { id: '1', at: '2026-11-25', values: { on_date: '2026-11-25', name: 'eggs', category: 'Poultry', energy_kcal: 210 } },
  { id: '2', at: '2026-11-25', values: { on_date: '2026-11-25', name: 'milk', category: 'Dairy', energy_kcal: 150 } },
  { id: '3', at: '2026-11-24', values: { on_date: '2026-11-24', name: 'eggs', category: 'Poultry', energy_kcal: 70 } }
];

describe('table query', () => {
  it('filters by a value and a date', () => {
    const result = runTableQuery(contract, rows, {
      table: 'Meals', from: '2026-11-25', to: '2026-11-25',
      where: [{ field: 'name', comparison: 'equals', value: 'eggs' }]
    });
    expect(result.total).toBe(1);
    expect(result.rows[0]).toMatchObject({ energy_kcal: 210 });
  });

  it('groups by a text field and sums a number', () => {
    const result = runTableQuery(contract, rows, {
      table: 'Meals', groupBy: [{ field: 'category' }],
      measures: [{ name: 'sum', field: 'energy_kcal' }],
      orderBy: { field: 'sum_energy_kcal', direction: 'desc' }
    });
    expect(result.rows[0]).toMatchObject({ category: 'Poultry', sum_energy_kcal: 280 });
  });

  it('orders a shared day by clock time, and uses the save time when the clock is blank', () => {
    const timed = {
      ...contract,
      fields: [...contract.fields, { name: 'at_time', label: 'Time', type: 'time', required: false }]
    } as TrackerContract;
    const dayRows: TableRow[] = [
      { id: 'late', at: '2026-11-27T16:03:00.000Z', timeZone: 'UTC', values: { on_date: '2026-11-27', name: 'chicken', energy_kcal: 400, at_time: '21:33' } },
      { id: 'none', at: '2026-11-27T04:00:00.000Z', timeZone: 'UTC', values: { on_date: '2026-11-27', name: 'dosa', energy_kcal: 500 } },
      { id: 'early', at: '2026-11-27T15:00:00.000Z', timeZone: 'UTC', values: { on_date: '2026-11-27', name: 'milk', energy_kcal: 150, at_time: '08:10' } }
    ];
    const result = runTableQuery(timed, dayRows, {
      table: 'Meals', from: '2026-11-27', to: '2026-11-27',
      orderBy: { field: 'on_date', direction: 'asc' }
    });
    expect(result.rows.map(row => row.name)).toEqual(['dosa', 'milk', 'chicken']);
    expect(result.rows[0]).not.toHaveProperty('_at');
  });

  it('names the real fields when asked for one that does not exist', () => {
    expect(() => runTableQuery(contract, rows, { table: 'Meals', where: [{ field: 'protein', comparison: 'greater', value: 1 }] }))
      .toThrow(/No field named protein/);
  });

  it('includes date-time entries on the end date and normalizes DD/MM/YYYY range bounds', () => {
    const timedContract = {
      name: 'Reading', timeField: 'logged_at',
      fields: [
        { name: 'logged_at', label: 'Logged at', type: 'date-time', required: true },
        { name: 'pages', label: 'Pages', type: 'number', required: false }
      ]
    } as TrackerContract;
    const timedRows: TableRow[] = [
      { id: 'a', at: '2026-12-01T14:30:00.000Z', timeZone: 'UTC', values: { logged_at: '2026-12-01T14:30:00.000Z', pages: 18 } },
      { id: 'b', at: '2026-12-02T09:00:00.000Z', timeZone: 'UTC', values: { logged_at: '2026-12-02T09:00:00.000Z', pages: 10 } }
    ];
    const result = runTableQuery(timedContract, timedRows, {
      table: 'Reading', from: '01/12/2026', to: '01/12/2026'
    });
    expect(result.rows.map(row => row.pages)).toEqual([18]);
  });
});
