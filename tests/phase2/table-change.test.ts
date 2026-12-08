import { describe, expect, it } from 'vitest';
import { previewChange } from '../../apps/health-web/src/table-change.js';
import type { TableRow } from '../../apps/health-web/src/table-query.js';
import type { TrackerContract } from '../../apps/health-web/src/trackers.js';

const contract = {
  name: 'Meals', timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'amount', label: 'Amount', type: 'number', required: true },
    { name: 'energy_kcal', label: 'Energy', type: 'number', required: false }
  ]
} as TrackerContract;

const rows: TableRow[] = [
  { id: '1', at: '2026-11-25', values: { on_date: '2026-11-25', name: 'eggs', amount: 3, energy_kcal: 210 } },
  { id: '2', at: '2026-11-25', values: { on_date: '2026-11-25', name: 'eggs', amount: 1, energy_kcal: 70 } },
  { id: '3', at: '2026-11-25', values: { on_date: '2026-11-25', name: 'milk', amount: 250, energy_kcal: 150 } }
];

describe('table change preview', () => {
  it('deletes the rows that match and shows them', () => {
    const preview = previewChange(contract, rows, {
      kind: 'delete', table: 'Meals', where: [{ field: 'name', comparison: 'equals', value: 'eggs' }]
    });
    expect(preview.count).toBe(2);
    expect(preview.rows.map(row => row.id)).toEqual(['3']);
    expect(preview.examples[0]?.after).toBeNull();
  });

  it('refuses a change that matches nothing', () => {
    expect(() => previewChange(contract, rows, {
      kind: 'delete', table: 'Meals', where: [{ field: 'name', comparison: 'equals', value: 'rice' }]
    })).toThrow(/No rows match/);
  });

  it('merges rows that share a key and adds the numbers', () => {
    const preview = previewChange(contract, rows, { kind: 'merge', table: 'Meals', key: ['on_date', 'name'], sum: ['amount', 'energy_kcal'] });
    const eggs = preview.rows.find(row => row.values.name === 'eggs');
    expect(preview.count).toBe(1);
    expect(eggs?.values).toMatchObject({ amount: 4, energy_kcal: 280 });
  });
});
