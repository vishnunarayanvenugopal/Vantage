import { describe, expect, it } from 'vitest';
import shipped from '../../apps/health-web/src/blocks.json' with { type: 'json' };
import { findLegos, legoIndex, slotsFor, type BlockConfig } from '../../apps/health-web/src/blocks.js';
import { dataCatalog, layoutPage, sizeFromSpan } from '../../apps/health-web/src/page-spec.js';

const shippedBlocks = shipped as BlockConfig[];
const waveOneCount = 159;

function sourceHas(source: string, field: string) {
  const fields = dataCatalog[source as keyof typeof dataCatalog]?.fields;
  return Boolean(fields && Object.hasOwn(fields, field));
}

/** A preset column list is only usable when this source still produces every named field. */
function presetFits(source: string, slot: string, preset: unknown) {
  if (slot === 'columns' && Array.isArray(preset)) {
    return preset.every(column => column && typeof column === 'object' && 'field' in column
      && typeof column.field === 'string' && sourceHas(source, column.field));
  }
  if (slot.endsWith('Field') && typeof preset === 'string') return sourceHas(source, preset);
  if (slot === 'yFields' && Array.isArray(preset)) return preset.every(item => typeof item === 'string' && sourceHas(source, item));
  return true;
}

/** Only the slots this block really has, so defaults for other pictures stay out of the page. */
function sampleComponent(block: BlockConfig, source: string) {
  const slots = slotsFor(block);
  const component: Record<string, unknown> = { id: 'block', lego: block.id, title: 'Sample' };
  for (const [slot, types] of Object.entries(slots)) {
    const preset = block.defaults?.fields?.[slot];
    const stillBound = Boolean(block.defaults?.source);
    if (preset !== undefined && (stillBound || presetFits(source, slot, preset))) component[slot] = preset;
    else if (slot === 'columns') component[slot] = [{ field: 'localDate' }];
    else if (slot === 'yFields') component[slot] = ['energyKcal', 'proteinG'];
    else if (slot === 'target') component[slot] = 1;
    else if (slot === 'xField') component[slot] = 'localDate';
    else if (slot.endsWith('Field')) component[slot] = types.some(type => type === 'date' || type === 'month') ? 'localDate' : 'energyKcal';
    else if (types.includes('number')) component[slot] = 1;
    else component[slot] = 'Sample';
  }
  if (Object.keys(slots).length) component.query = 'q';
  return component;
}

describe('lego catalogue wave 1', () => {
  it('still lays out an existing lego', () => {
    const page = layoutPage({
      title: 'Weight',
      queries: [{ id: 'w', source: 'health.weight.readings@1', params: { days: 7 } }],
      components: [{ id: 'line', lego: 'ui.line-chart@1', title: 'Weight', query: 'w', xField: 'localDate', yField: 'weightKg', unit: 'kg' }]
    });
    const line = page.components.find(item => item.id === 'line');
    expect(line?.lego).toBe('ui.line-chart@1');
    expect(line && 'draw' in line && line.draw).toBe('line');
    expect(line && 'options' in line).toBe(false);
  });

  it('accepts a wave-1 lego with a legal option', () => {
    const page = layoutPage({
      title: 'Notes',
      queries: [{ id: 'q', source: 'health.daily-summary@1', params: { days: 1 } }],
      components: [{ id: 'sub', lego: 'ui.subheading@1', text: 'Today', options: { textSize: 'large' } }]
    });
    const sub = page.components.find(item => item.id === 'sub');
    expect(sub?.lego).toBe('ui.subheading@1');
    expect(sub && 'options' in sub && sub.options).toEqual({ textSize: 'large' });
  });

  it('rejects an unknown option', () => {
    expect(() => layoutPage({
      title: 'Notes',
      queries: [{ id: 'q', source: 'health.daily-summary@1', params: { days: 1 } }],
      components: [{ id: 'sub', lego: 'ui.subheading@1', text: 'Today', options: { madeUp: 'no' } }]
    })).toThrow(/Unknown option/);
  });

  it('rejects a choice that is not in the list', () => {
    expect(() => layoutPage({
      title: 'Notes',
      queries: [{ id: 'q', source: 'health.daily-summary@1', params: { days: 1 } }],
      components: [{ id: 'sub', lego: 'ui.subheading@1', text: 'Today', options: { textSize: 'huge' } }]
    })).toThrow(/Bad option value/);
  });

  it('maps the new widths', () => {
    expect(sizeFromSpan(3)).toBe('quarter');
    expect(sizeFromSpan(8)).toBe('two-thirds');
  });

  it('returns line legos, capped', () => {
    const found = findLegos({ draw: 'line' });
    expect(found.length).toBeGreaterThan(0);
    expect(found.length).toBeLessThanOrEqual(24);
    expect(found.every(lego => lego.draw === 'line')).toBe(true);
  });

  it('keeps the picture index short', () => {
    expect(legoIndex().length).toBeLessThan(4000);
    expect(legoIndex()).toContain('sparkline');
    expect(legoIndex()).toContain('columns');
  });

  it('leaves the wave-1 ids untouched', () => {
    const ids = shippedBlocks.map(block => block.id);
    expect(ids.slice(0, waveOneCount)).toEqual([
      'ui.heading@1', 'ui.text@1', 'ui.note@1', 'ui.kpi@1', 'ui.latest@1', 'ui.total@1', 'ui.count@1',
      'ui.line-chart@1', 'ui.area@1', 'ui.scatter@1', 'ui.places@1', 'ui.week-line@1', 'ui.bar-chart@1',
      'ui.share-bars@1', 'ui.stacked-bar@1', 'ui.progress@1', 'ui.goal@1', 'ui.ring@1', 'ui.calendar@1',
      'ui.dots@1', 'ui.donut@1', 'ui.heatmap@1', 'ui.ranked-bars@1', 'ui.table@1', 'ui.photos@1', 'ui.list@1',
      'ui.form@1', 'ui.tracker-form@1', 'ui.raw-weight-line-chart@1', 'ui.subheading@1', 'ui.caption@1',
      'ui.lead@1', 'ui.kpi-delta@1', 'ui.kpi-delta-percent@1', 'ui.kpi-down-good@1', 'ui.kpi-up-good@1',
      'ui.kpi-spark@1', 'ui.kpi-spark-bars@1', 'ui.kpi-icon@1', 'ui.kpi-full@1', 'ui.kpi-small@1',
      'ui.average@1', 'ui.minimum@1', 'ui.maximum@1', 'ui.median@1', 'ui.percent@1', 'ui.money@1',
      'ui.duration@1', 'ui.ring-percent@1', 'ui.ring-remaining@1', 'ui.ring-zones@1', 'ui.limit-bar@1',
      'ui.goal-bar-money@1', 'ui.line-multi@1', 'ui.line-goal@1', 'ui.line-average@1', 'ui.line-compare@1',
      'ui.line-smooth@1', 'ui.step-line@1', 'ui.line-band@1', 'ui.line-labelled@1', 'ui.line-gaps@1',
      'ui.line-zero@1', 'ui.line-ranges@1', 'ui.area-stacked@1', 'ui.area-percent@1', 'ui.area-smooth@1',
      'ui.sparkline@1', 'ui.sparkline-wide@1', 'ui.columns@1', 'ui.columns-goal@1', 'ui.columns-average@1',
      'ui.columns-stacked@1', 'ui.columns-grouped@1', 'ui.columns-percent@1', 'ui.columns-highlight@1',
      'ui.columns-best@1', 'ui.columns-compare@1', 'ui.columns-labelled@1', 'ui.weekday-columns@1',
      'ui.bars-labelled@1', 'ui.bars-top@1', 'ui.bars-grouped@1', 'ui.bars-stacked@1', 'ui.bars-percent@1',
      'ui.bars-target@1', 'ui.bars-icons@1', 'ui.bars-money@1', 'ui.scatter-trend@1', 'ui.bubble@1',
      'ui.scatter-groups@1', 'ui.scatter-labelled@1', 'ui.calendar-values@1', 'ui.calendar-done@1',
      'ui.calendar-goal@1', 'ui.calendar-steps@1', 'ui.week-dots@1', 'ui.table-compact@1', 'ui.table-totals@1',
      'ui.table-averages@1', 'ui.table-sortable@1', 'ui.table-paged@1', 'ui.table-bars@1', 'ui.table-heat@1',
      'ui.table-compare@1', 'ui.table-grouped@1', 'ui.full-form@1', 'ui.photo-grid@1', 'ui.places-sized@1',
      'ui.food-today-table@1', 'ui.food-energy-ring@1', 'ui.food-protein-ring@1', 'ui.food-energy-kpi@1',
      'ui.food-protein-kpi@1', 'ui.food-energy-average@1', 'ui.food-energy-week@1', 'ui.food-protein-week@1',
      'ui.food-macro-days@1', 'ui.food-macro-mix@1', 'ui.food-energy-month@1', 'ui.food-energy-calendar@1',
      'ui.food-logged-calendar@1', 'ui.food-top-energy@1', 'ui.food-top-protein@1', 'ui.food-weekday-energy@1',
      'ui.food-protein-density@1', 'ui.food-week-compare@1', 'ui.food-stored-table@1', 'ui.weight-latest@1',
      'ui.weight-trend@1', 'ui.weight-goal-line@1', 'ui.weight-smooth@1', 'ui.weight-days@1', 'ui.weight-table@1',
      'ui.weight-spark@1', 'ui.tracker-line@1', 'ui.tracker-goal-line@1', 'ui.tracker-columns@1',
      'ui.tracker-today@1', 'ui.tracker-total@1', 'ui.tracker-average@1', 'ui.tracker-best@1', 'ui.tracker-ring@1',
      'ui.tracker-week-ring@1', 'ui.tracker-calendar@1', 'ui.tracker-done-calendar@1', 'ui.tracker-week-dots@1',
      'ui.tracker-weekdays@1', 'ui.tracker-spark@1', 'ui.tracker-hours@1', 'ui.tracker-score-calendar@1',
      'ui.spend-total@1', 'ui.spend-total-change@1', 'ui.spend-categories@1', 'ui.spend-table@1',
      'ui.spend-compare-table@1', 'ui.records-bars@1', 'ui.records-table@1', 'ui.measures-table@1'
    ]);
  });

  it('lays out every appended lego on an empty row list', () => {
    const appended = shippedBlocks.slice(waveOneCount);
    expect(appended.length).toBeGreaterThan(0);
    for (const block of appended) {
      const source = block.defaults?.source ?? 'health.daily-summary@1';
      const params = block.defaults?.params ?? {};
      const page = layoutPage({
        title: block.id,
        queries: [{ id: 'q', source, params }],
        components: [sampleComponent(block, source)]
      });
      expect(page.components.some(component => component.lego === block.id)).toBe(true);
    }
  });
});
