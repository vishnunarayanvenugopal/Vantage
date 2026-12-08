import { describe, expect, it } from 'vitest';
import { pictureOf } from '../../apps/health-web/public/legos/draw.js';
import { iconNames } from '../../apps/health-web/public/legos/icons.js';
import {
  aggregate,
  change,
  comparisonPair,
  deltaTone,
  lineRuns,
  median,
  prepareBars,
  seriesFrom
} from '../../apps/health-web/public/legos/stats.js';
import {
  binValues,
  coverageOf,
  formatNumber,
  quantiles,
  shareItems,
  streakFrom,
  treemapLayout,
  waterfallSteps,
  yearCells
} from '../../apps/health-web/public/legos/pure.js';

describe('lego drawings', () => {
  it('takes the middle of an odd list and the mean of the two middle numbers', () => {
    expect(median([4, 1, 9])).toBe(4);
    expect(median([1, 3, 2, 4])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it('counts and combines only recorded numbers', () => {
    const rows = [{ v: 1 }, { v: null }, { v: '' }, { v: 3 }];
    expect(aggregate(rows, 'v', 'count')).toBe(2);
    expect(aggregate(rows, 'v', 'sum')).toBe(4);
    expect(aggregate(rows, 'v', 'average')).toBe(2);
    expect(aggregate(rows, 'v', 'latest')).toBe(3);
    expect(aggregate([{ v: null }, { v: 4 }, { v: null }], 'v', 'latest')).toBe(4);
    expect(aggregate([], 'v', 'sum')).toBeNull();
    expect(aggregate([], 'v', 'count')).toBe(0);
    expect(aggregate([{ v: 3 }, { v: 1 }, { v: 2 }], 'v', 'median')).toBe(2);
    expect(aggregate([{ v: 9 }, { v: 1 }], 'v', 'min')).toBe(1);
    expect(aggregate([{ v: 9 }, { v: 1 }], 'v', 'max')).toBe(9);
  });

  it('compares with the previous value and refuses a zero base for a percent', () => {
    expect(change(110, 100, 'percent')).toEqual({ amount: 10, text: '+10%' });
    expect(change(80, 100, 'absolute')).toEqual({ amount: -20, text: '−20' });
    expect(change(5, 0, 'percent')).toBeNull();
    expect(change(null, 1, 'absolute')).toBeNull();
    expect(deltaTone(2, 'up')).toBe('good');
    expect(deltaTone(-2, 'up')).toBe('danger');
    expect(deltaTone(-2, 'down')).toBe('good');
    expect(deltaTone(2, 'down')).toBe('danger');
    expect(deltaTone(0, 'up')).toBe('muted');
    expect(comparisonPair([{ v: 1 }, { v: 5, previous: 4 }], 'v')).toEqual({ latest: 5, previous: 4 });
    expect(comparisonPair([{ v: 1 }, { v: 2 }, { v: 5 }], 'v')).toEqual({ latest: 5, previous: 2 });
    expect(comparisonPair([{ v: 1 }, { v: null }], 'v')).toEqual({ latest: null, previous: null });
    expect(comparisonPair([{ v: 1 }, { v: 5, previous: null }], 'v')).toEqual({ latest: 5, previous: null });
  });

  it('keeps a gap as a break and does not turn it into zero', () => {
    expect(lineRuns([1, null, 3], 'gap')).toEqual([[0], [2]]);
    expect(lineRuns([1, null, 3], 'connect')).toEqual([[0, 2]]);
    expect(lineRuns([1, null, 3], 'mark')).toEqual([[0], [2]]);
    expect(lineRuns([null, null], 'gap')).toEqual([]);
    const bars = prepareBars(
      [{ name: 'a', kcal: 5 }, { name: 'b', kcal: null }, { name: 'c' }],
      { xField: 'name', yField: 'kcal', options: {} }
    );
    expect(bars).toEqual([{ label: 'a', parts: [{ name: 'kcal', value: 5 }], row: { name: 'a', kcal: 5 } }]);
  });

  it('sorts bars, honours a higher limit, and folds the rest into Other', () => {
    const many = Array.from({ length: 13 }, (_, index) => ({ name: `n${index}`, kcal: index + 1 }));
    const folded = prepareBars(many, { xField: 'name', yField: 'kcal', options: { limit: 2, others: true, sort: 'value-desc' } });
    expect(folded.map(item => item.label)).toEqual(['n12', 'n11', 'Other']);
    expect(folded[2]?.parts[0]?.value).toBe(66);
    const labeled = prepareBars(
      [{ name: 'b', kcal: 1 }, { name: 'a', kcal: 3 }],
      { xField: 'name', yField: 'kcal', options: { sort: 'label', limit: 20 } }
    );
    expect(labeled.map(item => item.label)).toEqual(['a', 'b']);
  });

  it('leaves a missing series value null when several lines share a date', () => {
    const plotted = seriesFrom(
      [
        { day: 'd1', group: 'a', kcal: 1 },
        { day: 'd1', group: 'b', kcal: null },
        { day: 'd2', group: 'a', kcal: 3 },
        { day: 'd2', group: 'b', kcal: 4 }
      ],
      { xField: 'day', yField: 'kcal', seriesField: 'group' }
    );
    expect(plotted.series.map(entry => entry.name)).toEqual(['a', 'b']);
    expect(plotted.series[1]?.values).toEqual([null, 4]);
    const fields = seriesFrom([{ day: 'd', protein: 1, fat: null }], { xField: 'day', yFields: ['protein', 'fat'] });
    expect(fields.series[1]?.values).toEqual([null]);
  });

  it('includes the icons a number can ask for', () => {
    const names = iconNames();
    expect(names.length).toBeGreaterThanOrEqual(40);
    for (const name of ['flame', 'beef', 'scale', 'wallet', 'droplet', 'check', 'trophy', 'sparkle']) {
      expect(names).toContain(name);
    }
  });
});

const newDraws = [
  'callout', 'sentence', 'tags', 'divider', 'empty',
  'hero', 'pair', 'stat-row', 'range', 'top', 'countdown', 'streak',
  'rings', 'gauge', 'bullet', 'pace', 'steps', 'checklist', 'waffle',
  'donut', 'segmented',
  'year-grid',
  'list', 'cards', 'key-value',
  'section',
  'quick-add', 'asks',
  'combo', 'band', 'slope', 'diverging', 'lollipop', 'dumbbell', 'waterfall', 'radar', 'treemap', 'funnel',
  'histogram', 'box', 'heat-grid', 'week-hours', 'timeline', 'pivot',
  'tabs', 'split', 'strip',
  'stepper', 'slider', 'toggle', 'rating', 'choice', 'timer',
  'bump', 'candle', 'pareto', 'radial-bars', 'sunburst', 'sankey',
  'day-clock', 'gantt', 'route', 'before-after', 'dot-strip'
];

describe('the new drawings', () => {
  it('registers every new draw name', () => {
    for (const draw of newDraws) expect(pictureOf({ draw, lego: 'ui.unknown@1' })).toBe(draw);
  });

  it('returns the draw name for every new picture and leaves old names alone', () => {
    expect(pictureOf({ draw: 'callout', lego: 'ui.callout-info@1' })).toBe('callout');
    expect(pictureOf({ draw: 'year-grid', lego: 'ui.year-grid@1' })).toBe('year-grid');
    expect(pictureOf({ draw: 'quick-add', lego: 'ui.quick-add@1' })).toBe('quick-add');
    expect(pictureOf({ lego: 'ui.share-donut@1' })).toBe('donut');
    expect(pictureOf({ lego: 'ui.food-energy-weight@1' })).toBe('combo');
    expect(pictureOf({ lego: 'ui.donut@1', draw: 'ring' })).toBe('ring');
    expect(pictureOf({ lego: 'ui.list@1', draw: 'table' })).toBe('table');
    expect(pictureOf({ lego: 'ui.progress@1', draw: 'ring' })).toBe('ring');
    expect(pictureOf({ draw: 'sankey', lego: 'ui.flow@1' })).toBe('sankey');
    expect(pictureOf({ draw: 'candle', lego: 'ui.candles@1' })).toBe('candle');
    expect(pictureOf({ lego: 'ui.flow@1' })).toBe('sankey');
    expect(pictureOf({ lego: 'ui.candles@1' })).toBe('candle');
  });

  it('folds shares into Other and keeps a missing value out of the total', () => {
    const share = shareItems(
      [
        { name: 'a', value: 3 },
        { name: 'b', value: 1 },
        { name: 'c', value: null },
        { name: 'd', value: 6 }
      ],
      { labelField: 'name', valueField: 'value', options: { limit: 2, others: true } },
      { limitDefault: 2 }
    );
    expect(share.items.map(item => item.label)).toEqual(['d', 'a', 'Other']);
    expect(share.total).toBe(10);
    expect(share.missing).toBe(1);
    expect(share.items[0]?.share).toBeCloseTo(0.6);
    expect(share.items[2]?.value).toBe(1);
  });

  it('walks a waterfall from the start through each step to the total', () => {
    const built = waterfallSteps(
      [{ label: 'start', value: 100 }, { label: 'food', value: -30 }, { label: 'rent', value: -20 }],
      { xField: 'label', yField: 'value', startValue: 0 }
    );
    expect(built.steps.map(step => step.end)).toEqual([100, 70, 50]);
    expect(built.steps[1]?.kind).toBe('down');
    expect(built.total).toBe(50);
    expect(waterfallSteps([{ label: 'a', value: null }], { xField: 'label', yField: 'value' })).toEqual({ steps: [], total: null });
  });

  it('finds quartiles and puts values in ordered bins', () => {
    expect(quantiles([5, 1, 3, 4, 2])).toEqual({ min: 1, q1: 2, median: 3, q3: 4, max: 5 });
    expect(quantiles([])).toBeNull();
    const bins = binValues([1, 2, 3, 4, 5], 2);
    expect(bins.map(bin => bin.count)).toEqual([2, 3]);
    expect(bins.reduce((sum, bin) => sum + bin.count, 0)).toBe(5);
    expect(binValues([], 5)).toEqual([]);
  });

  it('counts a streak back from the latest day and stops at a gap', () => {
    const streak = streakFrom(
      [
        { localDate: '2026-11-20', value: 1 },
        { localDate: '2026-11-21', value: 0 },
        { localDate: '2026-11-22', value: 3 },
        { localDate: '2026-11-24', value: 2 },
        { localDate: '2026-11-25', value: null }
      ],
      { xField: 'localDate', yField: 'value' }
    );
    expect(streak.count).toBe(1);
    expect(streak.anchor).toBe('2026-11-24');
    expect(streak.lastDays).toHaveLength(7);
    expect(streak.lastDays.at(-1)).toEqual({ date: '2026-11-24', done: true });
  });

  it('lays out rectangles without losing or inventing area', () => {
    const rects = treemapLayout(
      [{ label: 'a', value: 4 }, { label: 'b', value: 2 }, { label: 'c', value: 1 }],
      600,
      300
    );
    expect(rects).toHaveLength(3);
    expect(rects.every(rect => rect.width > 0 && rect.height > 0)).toBe(true);
    const area = rects.reduce((sum, rect) => sum + rect.width * rect.height, 0);
    expect(area).toBeCloseTo(180000, 4);
  });

  it('writes numbers in the format each picture asks for', () => {
    expect(formatNumber(0.32, { options: { format: 'percent' } })).toBe('32%');
    expect(formatNumber(1.25, { options: { format: 'decimal1' } })).toBe('1.3');
    expect(formatNumber(1.6, { options: { format: 'integer' } })).toBe('2');
    expect(formatNumber(25000, { options: { format: 'currency' } })).toContain('250');
    expect(formatNumber(90, { options: { format: 'duration' } })).toBe('1m 30s');
    expect(formatNumber(null, {})).toBe('—');
  });

  it('builds a year of cells and labels a partial period as partial', () => {
    const year = yearCells(
      [
        { localDate: '2026-11-24', value: 1 },
        { localDate: '2026-11-25', value: 2 }
      ],
      { xField: 'localDate', yField: 'value', days: 366, weekStart: 'monday' }
    );
    expect(year.end).toBe('2026-11-25');
    expect(year.cells.filter(cell => cell.present)).toHaveLength(2);
    expect(year.cells.length).toBeGreaterThanOrEqual(366);
    expect(coverageOf([{ v: 1 }, { v: null }], 'v')).toBe('partial');
    expect(coverageOf([{ v: 1 }, { v: 2 }], 'v')).toBe('ready');
    expect(coverageOf([], 'v')).toBe('empty');
  });
});
