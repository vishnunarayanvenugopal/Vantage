import { describe, expect, it } from 'vitest';
import {
  buildMetricSummary,
  parseSummarySpec,
  pickNumber,
  toneFromNumber
} from '../apps/health-web/src/metric-summary.js';
import type { PageNumber } from '../apps/health-web/src/page-from-settings.js';

const numbers: PageNumber[] = [
  {
    id: 'n1', kind: 'calculation', period: 'today', label: 'Gap pages', calculation: 'Gap pages', value: 12, unit: 'pages',
    target: 20, comparator: 'at-least', relation: 'under'
  },
  {
    id: 'n2', kind: 'calculation', period: 'today', label: 'Read pages', calculation: 'Read pages', value: 8, unit: 'pages'
  },
  {
    id: 'n3', kind: 'calculation', period: 'today', label: 'Remaining pages', calculation: 'Remaining pages', value: 4, unit: 'pages',
    target: 20, comparator: 'at-least', relation: 'under'
  }
];

const spec = parseSummarySpec({
  primary: 'Gap pages',
  progress: 'Read pages',
  footnote: ['Read pages'],
  secondaries: [
    { calculation: 'Read pages', label: 'Read' },
    { calculation: 'Remaining pages', label: 'Remaining' },
    { calculation: 'Gap pages', label: 'Shortfall', variant: 'variance', against: 'Read pages' }
  ]
});

describe('metric summary (data-driven)', () => {
  it('parses summary spec objects', () => {
    expect(spec?.primary).toBe('Gap pages');
    expect(parseSummarySpec('not json')).toBeNull();
  });

  it('builds cards from calculation names and goals', () => {
    expect(spec).toBeTruthy();
    const card = buildMetricSummary(spec!, numbers, [{ field: 'pages', comparator: 'at-least', value: 20, period: 'day' }], 'Today', 'Reading');
    expect(card.primaryValue).toBe(12);
    expect(card.tone).toBe(toneFromNumber(pickNumber(numbers, 'Gap pages')));
    expect(card.footnote).toContain('8');
    expect(card.secondaries.find(item => item.label === 'Read')?.display).toContain('8');
  });

  it('draws a fill bar at zero when nothing is logged yet but a target exists', () => {
    const fiberSpec = parseSummarySpec({
      primary: 'Fiber eaten',
      direction: 'fill',
      secondaries: [{ calculation: 'Fiber eaten', label: 'Remaining', variant: 'remaining' }]
    });
    const fiberNumbers: PageNumber[] = [{
      id: 'n', kind: 'goal', period: 'day', label: 'Fiber eaten', calculation: 'Fiber eaten',
      value: null, unit: 'g', target: 30, comparator: 'at-least'
    }];
    const card = buildMetricSummary(fiberSpec!, fiberNumbers, [], 'Today', 'Fiber');
    expect(card.missing).toBe(false);
    expect(card.primaryValue).toBe(0);
    expect(card.targetValue).toBe(30);
    expect(card.progress).toBe(0);
  });

  it('derives tone only from goal comparator and relation', () => {
    expect(toneFromNumber(pickNumber(numbers, 'Gap pages'))).toBe('danger');
    const over: PageNumber = {
      id: 'x', kind: 'goal', period: 'today', label: 'Cap', calculation: 'Cap', value: 12, unit: 'pages',
      target: 10, comparator: 'at-most', relation: 'over'
    };
    expect(toneFromNumber(over)).toBe('danger');
  });

  it('treats a range overshoot as good when rangePast says so, and shortfall as danger', () => {
    const rangeSpec = parseSummarySpec({
      primary: 'Actual calorie deficit',
      direction: 'range',
      rangePast: 'good',
      secondaries: []
    });
    const over: PageNumber[] = [{
      id: 'd', kind: 'goal', period: 'today', label: 'Actual calorie deficit', calculation: 'Actual calorie deficit',
      value: 737, unit: 'kcal', target: 300, targetHigh: 500, comparator: 'between', relation: 'outside'
    }];
    expect(buildMetricSummary(rangeSpec!, over, [], 'Today', 'Deficit').tone).toBe('good');
    const under: PageNumber[] = [{ ...over[0]!, value: 120 }];
    expect(buildMetricSummary(rangeSpec!, under, [], 'Today', 'Deficit').tone).toBe('danger');
  });

  it('fills the bar from progressFrom against the progress number', () => {
    const calorieSpec = parseSummarySpec({
      primary: 'Energy target',
      progress: 'Energy target',
      progressFrom: 'Eaten',
      direction: 'cap',
      secondaries: []
    });
    const calorieNumbers: PageNumber[] = [
      { id: 't', kind: 'calculation', period: 'today', label: 'Energy target', calculation: 'Energy target', value: 2400, unit: 'kcal' },
      { id: 'e', kind: 'calculation', period: 'today', label: 'Eaten', calculation: 'Eaten', value: 1200, unit: 'kcal' }
    ];
    const card = buildMetricSummary(calorieSpec!, calorieNumbers, [], 'Today', 'Daily calorie target');
    expect(card.primaryValue).toBe(2400);
    expect(card.targetValue).toBe(2400);
    expect(card.percent).toBe(50);
    expect(card.progress).toBe(0.5);
  });
});