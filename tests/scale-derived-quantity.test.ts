import { describe, expect, it } from 'vitest';
import { scaleDerivedWithQuantity, type TrackerField } from '../apps/health-web/src/trackers.js';

const genericMeasuredFields: TrackerField[] = [
  { name: 'on_date', label: 'Date', type: 'date', required: true },
  { name: 'item', label: 'Item', type: 'text', required: true },
  { name: 'amount', label: 'Amount', type: 'number', required: true },
  { name: 'unit', label: 'Unit', type: 'text', required: true },
  { name: 'metric_a', label: 'Metric A', type: 'number', required: false },
  { name: 'metric_b', label: 'Metric B', type: 'number', required: false }
];

describe('scaleDerivedWithQuantity', () => {
  it('scales derived numeric fields when quantity changes (partial patch)', () => {
    const stored = { on_date: '2026-12-03', item: 'Sample', amount: 250, unit: 'ml', metric_a: 162.75, metric_b: 25 };
    const result = scaleDerivedWithQuantity(genericMeasuredFields, 'on_date', stored, { amount: 125 });
    expect(result.metric_a).toBe(81.38);
    expect(result.metric_b).toBe(12.5);
  });

  it('scales unchanged derived fields when UI submits the full row', () => {
    const stored = { on_date: '2026-12-03', item: 'Sample', amount: 250, unit: 'ml', metric_a: 162.75, metric_b: 25 };
    const fullRowEdit = { ...stored, amount: 500 };
    const result = scaleDerivedWithQuantity(genericMeasuredFields, 'on_date', stored, fullRowEdit);
    expect(result.metric_a).toBe(325.5);
    expect(result.metric_b).toBe(50);
  });

  it('respects a manual override on one derived field while scaling the others', () => {
    const stored = { on_date: '2026-12-03', item: 'Sample', amount: 250, unit: 'ml', metric_a: 162.75, metric_b: 25 };
    const result = scaleDerivedWithQuantity(genericMeasuredFields, 'on_date', stored, { ...stored, amount: 500, metric_b: 40 });
    expect(result.metric_a).toBe(325.5);
    expect(result.metric_b).toBe(40);
  });

  it('scales proportionally when unit is converted within the same measure family (ml -> l, tbsp -> tsp)', () => {
    const storedMl = { on_date: '2026-12-03', item: 'Liquid', amount: 250, unit: 'ml', metric_a: 162.75, metric_b: 25 };
    const toLiter = scaleDerivedWithQuantity(genericMeasuredFields, 'on_date', storedMl, { ...storedMl, amount: 0.5, unit: 'l' });
    expect(toLiter.metric_a).toBe(325.5);
    expect(toLiter.metric_b).toBe(50);

    const storedTbsp = { on_date: '2026-12-03', item: 'Oil', amount: 1, unit: 'tbsp', metric_a: 120, metric_b: 15 };
    const toTsp = scaleDerivedWithQuantity(genericMeasuredFields, 'on_date', storedTbsp, { ...storedTbsp, unit: 'tsp' });
    expect(toTsp.metric_a).toBe(40);
    expect(toTsp.metric_b).toBe(5);
  });

  it('leaves tables without a unit field untouched', () => {
    const noUnitFields: TrackerField[] = [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'reading_a', label: 'Reading A', type: 'number', required: false },
      { name: 'reading_b', label: 'Reading B', type: 'number', required: false }
    ];
    const stored = { on_date: '2026-12-03', reading_a: 10, reading_b: 20 };
    const result = scaleDerivedWithQuantity(noUnitFields, 'on_date', stored, { reading_a: 20 });
    expect(result.reading_b).toBeUndefined();
  });
});
