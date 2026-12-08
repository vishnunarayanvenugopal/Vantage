import { describe, expect, it } from 'vitest';
import { daysBetween } from '../apps/health-web/src/calculation-run.js';
import { pageFromSettings, parseCalculationView, viewCaption } from '../apps/health-web/src/page-from-settings.js';
import { tableSettings } from '../apps/health-web/src/table-settings.js';
import type { TableRow } from '../apps/health-web/src/table-query.js';
import type { TrackerContract } from '../apps/health-web/src/trackers.js';

describe('calculation view', () => {
  it('parses rolling and range options including DD/MM/YYYY', () => {
    expect(parseCalculationView({ viewPeriod: 'rolling-7' })).toEqual({ mode: 'rolling', days: 7 });
    expect(parseCalculationView({
      viewPeriod: 'range',
      rangeFrom: '2026-11-01',
      rangeTo: '2026-11-07'
    })).toEqual({ mode: 'range', from: '2026-11-01', to: '2026-11-07' });
    expect(parseCalculationView({
      viewPeriod: 'range',
      rangeFrom: '01/12/2026',
      rangeTo: '01/12/2026'
    })).toEqual({ mode: 'range', from: '2026-12-01', to: '2026-12-01' });
    expect(parseCalculationView({ viewPeriod: 'range', rangeFrom: '31/02/2026', rangeTo: '01/12/2026' })).toEqual({ mode: 'day' });
    expect(parseCalculationView({ viewPeriod: 'range', rangeFrom: 'bad' }, '2026-11-27')).toEqual({ mode: 'day' });
  });

  it('labels views for display', () => {
    expect(viewCaption({ mode: 'rolling', days: 7 })).toBe('7-day average');
    expect(viewCaption({ mode: 'range', from: '2026-11-01', to: '2026-11-07' })).toBe('2026-11-01 – 2026-11-07');
  });

  it('lists inclusive calendar days', () => {
    expect(daysBetween('2026-11-05', '2026-11-07')).toEqual(['2026-11-05', '2026-11-06', '2026-11-07']);
  });

  it('anchors fields, goals, calculations, and rows to the selected range instead of today', () => {
    const reading: TrackerContract = {
      name: 'Reading', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false }
      ]
    };
    const rows: TableRow[] = [
      { id: 'y1', at: '2026-12-01T10:00:00.000Z', values: { on_date: '2026-12-01', pages: 42 } },
      { id: 't1', at: '2026-12-02T10:00:00.000Z', values: { on_date: '2026-12-02', pages: 10 } }
    ];
    const settings = tableSettings.parse({
      calculations: [{
        name: 'Read pages', unit: 'pages', expression: 'read', approvedAt: '2026-12-01',
        inputs: { read: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'day' } }
      }],
      blocks: [{ id: 'p', lego: 'ui.total@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'day', title: 'Pages' }]
    });
    const built = pageFromSettings({
      contract: reading,
      rows,
      goals: [{ field: 'pages', comparator: 'at-least', value: 30, period: 'day' }],
      settings,
      day: '2026-12-02',
      period: 'day',
      calculationView: { mode: 'range', from: '2026-12-01', to: '2026-12-01' }
    });
    expect(built.rows.map(row => row.pages)).toEqual([42]);
    expect(built.numbers.find(item => item.kind === 'field')?.value).toBe(42);
    expect(built.numbers.find(item => item.calculation === 'Read pages')?.value).toBe(42);
    expect(built.numbers.find(item => item.kind === 'goal')?.value).toBe(42);

    const latestSettings = tableSettings.parse({
      calculations: [{
        name: 'Latest pages', unit: 'pages', expression: 'read', approvedAt: '2026-12-01',
        inputs: { read: { table: 'Reading', field: 'pages', aggregate: 'latest', period: 'day' } }
      }],
      blocks: []
    });
    const multiDayMissingEnd = pageFromSettings({
      contract: reading,
      rows: [{ id: 'y1', at: '2026-12-01T10:00:00.000Z', values: { on_date: '2026-12-01', pages: 42 } }],
      goals: [],
      settings: latestSettings,
      day: '2026-12-02',
      period: 'day',
      calculationView: { mode: 'range', from: '2026-11-30', to: '2026-12-02' }
    });
    expect(multiDayMissingEnd.numbers.find(item => item.calculation === 'Latest pages')?.value).toBe(42);
  });
});