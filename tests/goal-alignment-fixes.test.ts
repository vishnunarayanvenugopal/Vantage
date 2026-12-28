import { describe, expect, it } from 'vitest';
import {
  buildDailySeriesForField,
  computeForecastFromSeries,
  goalUsesDailyTotal,
  MIN_TREND_DAYS,
  MIN_TREND_R2,
  type DailyPoint
} from '../apps/health-web/src/goal-forecast.js';
import { resolveEffectiveGoals, tableGoal, type TableGoal } from '../apps/health-web/src/table-goals.js';
import { clearFieldLimit, trackerContract } from '../apps/health-web/src/trackers.js';
import type { TableRow } from '../apps/health-web/src/table-query.js';

/** A table about reading, with a per-day limit on pages. Subject-free on purpose: the rules are about shapes. */
const contract = trackerContract.parse({
  name: 'Reading',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false, limit: { value: 50, direction: 'at-most', period: 'day' } },
    { name: 'shelf', label: 'Shelf', type: 'text', required: false }
  ]
});

function goal(overrides: Partial<TableGoal> & Pick<TableGoal, 'comparator' | 'value' | 'period'>): TableGoal {
  return tableGoal.parse({
    id: '22222222-2222-4222-8222-222222222222',
    workspace: 'personal-0000000000000100',
    owner: 'reader',
    table: '33333333-3333-4333-8333-333333333333',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides
  });
}

function dayPoints(values: number[], firstDay = '2026-12-01'): DailyPoint[] {
  return values.map((value, index) => {
    const date = new Date(`${firstDay}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + index);
    return { day: date.toISOString().slice(0, 10), value };
  });
}

describe('resolveEffectiveGoals', () => {
  it('lets a stored goal win over the field limit it replaces, and tags where each goal came from', () => {
    const stored = goal({ field: 'pages', comparator: 'at-most', value: 20, period: 'day', measure: 'sum' });
    const resolved = resolveEffectiveGoals([stored], contract);

    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ field: 'pages', value: 20, period: 'day', source: 'goal' });
  });

  it('keeps the field limit when no stored goal covers the same target', () => {
    const resolved = resolveEffectiveGoals([], contract);

    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ field: 'pages', value: 50, comparator: 'at-most', period: 'day', source: 'limit' });
    // Readers parse a resolved goal as a table goal. A tagged limit must still pass that strict check.
    const asGoal = tableGoal.safeParse({
      ...resolved[0],
      id: '22222222-2222-4222-8222-222222222222',
      workspace: 'personal-0000000000000100',
      owner: 'reader',
      table: '33333333-3333-4333-8333-333333333333',
      createdAt: '2026-12-01T00:00:00.000Z'
    });
    expect(asGoal.success).toBe(true);
  });

  it('does not let a stored goal on another period, or with a filter, hide the limit', () => {
    const weekly = goal({ field: 'pages', comparator: 'at-least', value: 200, period: 'week', measure: 'sum' });
    const filtered = goal({
      id: '44444444-4444-4444-8444-444444444444',
      field: 'pages',
      comparator: 'at-most',
      value: 10,
      period: 'day',
      measure: 'sum',
      filter: [{ field: 'shelf', comparison: 'equals', value: 'Fiction' }]
    });
    const resolved = resolveEffectiveGoals([weekly, filtered], contract);

    expect(resolved.map(g => [g.period, g.source])).toEqual([
      ['week', 'goal'],
      ['day', 'goal'],
      ['day', 'limit']
    ]);
  });

  it('returns stored goals alone when the table has no limit', () => {
    const plain = trackerContract.parse({
      name: 'Reading',
      timeField: 'on_date',
      fields: [{ name: 'on_date', label: 'Date', type: 'date', required: true }, { name: 'pages', label: 'Pages', type: 'number', required: false }]
    });
    const stored = goal({ field: 'pages', comparator: 'at-least', value: 30, period: 'day', measure: 'sum' });

    expect(resolveEffectiveGoals([stored], plain)).toEqual([expect.objectContaining({ value: 30, source: 'goal' })]);
  });
});

describe('clearFieldLimit', () => {
  it('removes only the named limit and leaves the other fields alone', () => {
    const cleared = clearFieldLimit(contract, 'pages');

    expect(cleared.fields.find(f => f.name === 'pages')?.limit).toBeUndefined();
    expect(cleared.fields.find(f => f.name === 'pages')?.unit).toBe('pages');
    expect(cleared.fields.map(f => f.name)).toEqual(['on_date', 'pages', 'shelf']);
  });

  it('refuses a field that is not on the table', () => {
    expect(() => clearFieldLimit(contract, 'nope')).toThrow(/No field named nope/);
  });
});

describe('goal forecast: daily totals and state readings', () => {
  it('routes only a day goal whose declared measure is a sum to the daily total', () => {
    expect(goalUsesDailyTotal({ period: 'day', measure: 'sum' })).toBe(true);
    expect(goalUsesDailyTotal({ period: 'day', measure: 'latest' })).toBe(false);
    expect(goalUsesDailyTotal({ period: 'week', measure: 'sum' })).toBe(false);
  });

  it('does not add two state readings from the same day together', () => {
    // Newest first, as stored rows are. Two readings on the 2nd: the latest one stands for the day.
    const rows: TableRow[] = [
      { id: 'b', at: '2026-12-02T18:00:00.000Z', values: { on_date: '2026-12-02', pages: 80 } },
      { id: 'a', at: '2026-12-02T08:00:00.000Z', values: { on_date: '2026-12-02', pages: 84 } },
      { id: 'c', at: '2026-12-01T20:00:00.000Z', values: { on_date: '2026-12-01', pages: 90 } }
    ];
    const field = contract.fields.find(f => f.name === 'pages')!;

    expect(buildDailySeriesForField(rows, 'on_date', field, 'latest')).toEqual([
      { day: '2026-12-01', value: 90 },
      { day: '2026-12-02', value: 80 }
    ]);
    expect(buildDailySeriesForField(rows, 'on_date', field, 'sum')).toEqual([
      { day: '2026-12-01', value: 90 },
      { day: '2026-12-02', value: 164 }
    ]);
  });

  it('leaves the partial anchor day out of a sum series', () => {
    // Seven finished days falling from 100 to 70, and today's total so far is only 3.
    const points = [...dayPoints([100, 95, 90, 85, 80, 75, 70]), { day: '2026-12-08', value: 3 }];
    const forecast = computeForecastFromSeries({
      tableName: 'Reading',
      label: 'Pages',
      fieldOrFormula: 'pages',
      unit: 'pages',
      comparator: 'at-most',
      period: 'day',
      targetValue: 40,
      anchorDate: '2026-12-08',
      measure: 'sum',
      points
    });

    expect(forecast).not.toBeNull();
    expect(forecast!.status).not.toBe('achieved');
    expect(forecast!.currentValue).toBe(70);
    expect(forecast!.observedDays).toBe(7);
  });

  it('gives a confident ETA on a clean downward trend', () => {
    const forecast = computeForecastFromSeries({
      tableName: 'Reading',
      label: 'Pages',
      fieldOrFormula: 'pages',
      unit: 'pages',
      comparator: 'at-most',
      period: 'day',
      targetValue: 40,
      anchorDate: '2026-12-10',
      points: dayPoints([60, 58, 56, 54, 52, 50, 48, 46, 44, 42])
    });

    expect(forecast!.status).toBe('on_track');
    expect(forecast!.etaDate).not.toBeNull();
  });

  it('returns steady, not an ETA, on noisy flat data that the line does not explain', () => {
    // Ten days around 50 with a faint downward lean and no real trend. The target is below today, so the lean would
    // otherwise give a date. The fit explains about 2% of the spread, so the gate reports steady.
    const noisy = dayPoints([52, 48, 55, 47, 53, 49, 54, 46, 51, 50]);
    const forecast = computeForecastFromSeries({
      tableName: 'Reading',
      label: 'Pages',
      fieldOrFormula: 'pages',
      unit: 'pages',
      comparator: 'at-most',
      period: 'day',
      targetValue: 40,
      anchorDate: '2026-12-10',
      points: noisy
    });

    expect(forecast!.rSquared).toBeLessThan(MIN_TREND_R2);
    expect(forecast!.status).toBe('steady');
    expect(forecast!.etaDate).toBeNull();
  });

  it('withholds an ETA until there are enough days', () => {
    const few = dayPoints([60, 58, 56, 54, 52]);
    expect(few.length).toBeLessThan(MIN_TREND_DAYS);
    const forecast = computeForecastFromSeries({
      tableName: 'Reading',
      label: 'Pages',
      fieldOrFormula: 'pages',
      unit: 'pages',
      comparator: 'at-most',
      period: 'day',
      targetValue: 40,
      anchorDate: '2026-12-05',
      points: few
    });

    expect(forecast!.status).toBe('insufficient_data');
    expect(forecast!.etaDate).toBeNull();
  });
});
