import { describe, expect, it } from 'vitest';
import { aggregateValues } from '../apps/health-web/src/calculation-run.js';
import { buildDailySeriesForField, computeForecastFromSeries, type DailyPoint } from '../apps/health-web/src/goal-forecast.js';
import type { TableRow } from '../apps/health-web/src/table-query.js';
import { trackerContract } from '../apps/health-web/src/trackers.js';

// A table that is not about health or money: a date, a page count and a shelf.
const contract = trackerContract.parse({
  name: 'Reading',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false },
    { name: 'shelf', label: 'Shelf', type: 'text', required: false }
  ]
});

function dayAt(offset: number): string {
  return new Date(Date.UTC(2026, 10, 20 + offset)).toISOString().slice(0, 10);
}

/** One value a day, rising or falling by `step`, from `start`. */
function linearDays(count: number, start: number, step: number): DailyPoint[] {
  return Array.from({ length: count }, (_, i) => ({ day: dayAt(i), value: start + step * i }));
}

describe('"latest" on a day with several rows', () => {
  it('returns the chronologically latest row of the day when the rows arrive newest first', () => {
    // Stored rows come back newest first. The 18:00 reading is the latest of 2026-12-02.
    const newestFirst = [
      { day: '2026-12-02', value: 80, at: '2026-12-02T18:00:00.000Z' },
      { day: '2026-12-02', value: 84, at: '2026-12-02T08:00:00.000Z' },
      { day: '2026-12-01', value: 90, at: '2026-12-01T20:00:00.000Z' }
    ];
    expect(aggregateValues(newestFirst, 'latest')).toBe(80);
    expect(aggregateValues(newestFirst, 'first')).toBe(90);
  });

  it('gives the same answer whatever order the rows of a day arrive in', () => {
    const oldestFirst = [
      { day: '2026-12-02', value: 84, at: '2026-12-02T08:00:00.000Z' },
      { day: '2026-12-02', value: 80, at: '2026-12-02T18:00:00.000Z' }
    ];
    expect(aggregateValues(oldestFirst, 'latest')).toBe(80);
  });

  it('picks the latest row per day in the daily series, not the first one listed', () => {
    const rows: TableRow[] = [
      { id: 'b', at: '2026-12-02T18:00:00.000Z', values: { on_date: '2026-12-02', pages: 80 } },
      { id: 'a', at: '2026-12-02T08:00:00.000Z', values: { on_date: '2026-12-02', pages: 84 } }
    ];
    const field = contract.fields.find(f => f.name === 'pages')!;
    expect(buildDailySeriesForField(rows, 'on_date', field, 'latest')).toEqual([{ day: '2026-12-02', value: 80 }]);
  });
});

describe('forecast plateau flag', () => {
  it('reports a plateau with no single date when the last 14 days have stalled after a real fall', () => {
    // Twenty-eight days: a steep fall for 14 days, then almost flat for the last 14.
    const points = Array.from({ length: 28 }, (_, i) => ({
      day: dayAt(i),
      value: i < 14 ? 100 - 3 * i : 59 - 0.05 * (i - 14)
    }));
    const forecast = computeForecastFromSeries({
      tableName: 'Reading',
      label: 'Unread pages',
      fieldOrFormula: 'pages',
      unit: 'pages',
      comparator: 'at-most',
      period: 'day',
      targetValue: 40,
      anchorDate: dayAt(27),
      points
    });

    expect(forecast).not.toBeNull();
    expect(forecast!.plateau).toBe(true);
    expect(forecast!.status).toBe('steady');
    expect(forecast!.etaDate).toBeNull();
  });

  it('does not flag a steady fall, and still gives an ETA', () => {
    const forecast = computeForecastFromSeries({
      tableName: 'Reading',
      label: 'Unread pages',
      fieldOrFormula: 'pages',
      unit: 'pages',
      comparator: 'at-most',
      period: 'day',
      targetValue: 40,
      anchorDate: dayAt(27),
      points: linearDays(28, 100, -2)
    });

    expect(forecast!.status).toBe('on_track');
    expect(forecast!.plateau).toBeUndefined();
    expect(forecast!.etaDate).not.toBeNull();
  });
});
