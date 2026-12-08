import { describe, expect, it } from 'vitest';
import { buildMetricSummary, parseSummarySpec } from '../apps/health-web/src/metric-summary.js';
import { pageFromSettings, type SettingsPageGoal } from '../apps/health-web/src/page-from-settings.js';
import { tableSettings } from '../apps/health-web/src/table-settings.js';
import type { TableRow } from '../apps/health-web/src/table-query.js';
import type { TrackerContract } from '../apps/health-web/src/trackers.js';

const reading: TrackerContract = {
  name: 'Reading', timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false }
  ]
};

const rows: TableRow[] = [
  { id: 'a', at: '2026-11-26T08:00:00.000Z', values: { on_date: '2026-11-26', pages: 12 } },
  { id: 'b', at: '2026-11-26T18:00:00.000Z', values: { on_date: '2026-11-26', pages: 5 } }
];

const goals: SettingsPageGoal[] = [
  { field: 'pages', comparator: 'at-least', value: 20, period: 'day' },
  { formula: 'Read pages', comparator: 'at-least', value: 20, period: 'day' }
];

describe('metric summary with a Reading table page', () => {
  it('hydrates from stored calculations and goals without hardcoded bundles', () => {
    const settings = tableSettings.parse({
      calculations: [
        {
          name: 'Read pages', unit: 'pages', expression: 'read', approvedAt: '2026-11-27',
          inputs: { read: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'day' } }
        },
        {
          name: 'Gap pages', unit: 'pages', expression: 'goal - read', approvedAt: '2026-11-27',
          inputs: {
            read: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'day' },
            goal: { constant: 20 }
          }
        }
      ],
      blocks: []
    });
    const built = pageFromSettings({
      contract: reading, rows, goals, settings, day: '2026-11-26', period: 'day'
    });
    const spec = parseSummarySpec({
      primary: 'Read pages',
      progressField: { table: 'Reading', field: 'pages' },
      secondaries: [
        { calculation: 'Read pages', label: 'Read' },
        { calculation: 'Gap pages', label: 'Gap', variant: 'variance' }
      ]
    });
    expect(built.numbers.some(item => item.calculation === 'Read pages')).toBe(true);
    const card = buildMetricSummary(spec!, built.numbers, goals, 'Today', 'Reading pace');
    expect(card.primaryValue).toBe(17);
    expect(card.progress).toBeCloseTo(17 / 20);
    expect(card.tone).toBe('danger');
  });
});