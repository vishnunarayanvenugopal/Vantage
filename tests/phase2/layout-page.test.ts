import { describe, expect, it } from 'vitest';
import { dataCatalog } from '../../apps/health-web/src/page-spec.js';
import { layoutPage } from '../../apps/health-web/src/page-spec.js';
import { assistantConfig } from '../../apps/health-web/src/assistant-config.js';
import { blockGuide, knownBlock } from '../../apps/health-web/src/blocks.js';
import { applyShape } from '../../apps/health-web/src/shape.js';

describe('pages from the data list', () => {
  it('places blocks and adds a heading when the model leaves them out', () => {
    const page = layoutPage({
      title: 'Practice',
      queries: [{ id: 'play', source: 'health.tracker.series@1', params: { name: 'Badminton', days: 30 } }],
      components: [{ id: 'minutes', lego: 'ui.line-chart@1', title: 'Minutes', query: 'play', xField: 'localDate', yField: 'duration_min', unit: 'min' }]
    }, { trackerFields: { badminton: { duration_min: 'number', localDate: 'date' } } });
    expect(page.components[0]?.lego).toBe('ui.heading@1');
    expect(page.components[1] && 'yField' in page.components[1] && page.components[1].yField).toBe('duration_min');
  });

  it('lists food items, trackers, goals and stored foods as sources', () => {
    expect(dataCatalog['health.food.items@1'].fields).toHaveProperty('carbsG');
    expect(dataCatalog['health.tracker.series@1'].fields).toHaveProperty('localDate');
    expect(dataCatalog['health.goals@1'].fields).toHaveProperty('proteinG');
    expect(dataCatalog['health.owner-foods@1'].fields).toHaveProperty('name');
  });

  it('builds the block list from config', () => {
    expect(knownBlock('ui.line-chart@1')).toBe(true);
    expect(knownBlock('ui.invented@1')).toBe(false);
    expect(blockGuide()).toContain('Line over time');
    expect(() => layoutPage({
      title: 'Bad line',
      queries: [{ id: 'q', source: 'health.food.items@1', params: { days: 1 } }],
      components: [{ id: 'h', lego: 'ui.heading@1', text: 'Bad line' }, { id: 'line', lego: 'ui.line-chart@1', title: 'Names', query: 'q', xField: 'name', yField: 'energyKcal', unit: 'kcal' }]
    })).toThrow(/accepts/);
    expect(() => layoutPage({
      title: 'Bad',
      queries: [{ id: 'q', source: 'health.daily-summary@1', params: { days: 1 } }],
      components: [{ id: 'h', lego: 'ui.heading@1', text: 'Bad' }, { id: 'x', lego: 'ui.invented@1', text: 'no' }]
    })).toThrow();
  });

  it('packs a ring into a third of a row and can sum rows by day', () => {
    const page = layoutPage({
      title: 'Energy',
      queries: [{ id: 'q', source: 'health.daily-summary@1', params: { days: 7, shape: ['by-day', 'sum'], field: 'energyKcal' } }],
      components: [{ id: 'ring', lego: 'ui.ring@1', title: 'Energy', query: 'q', valueField: 'energyKcal', target: 2000, unit: 'kcal' }]
    });
    const ring = page.components.find(item => item.id === 'ring');
    expect(ring && 'draw' in ring && ring.draw).toBe('ring');
    expect(ring?.placement.span).toBe(4);
    const running = layoutPage({
      title: 'Running',
      queries: [{ id: 'w', source: 'health.weight.readings@1', params: { days: 7, shape: ['running'], field: 'weightKg' } }],
      components: [{ id: 'line', lego: 'ui.line-chart@1', title: 'Running', query: 'w', xField: 'localDate', yField: 'running', unit: 'kg' }]
    });
    expect(running.components.some(item => item.id === 'line')).toBe(true);
    expect(layoutPage({
      title: 'Today',
      queries: [{ id: 'w', source: 'health.weight.readings@1', params: { days: 1, ignored: true } }],
      components: [{ id: 'h', lego: 'ui.heading@1', text: 'Today' }]
    }).queries[0]?.params.days).toBe(1);
    expect(layoutPage({
      title: 'Spend',
      queries: [{ id: 's', source: 'finance.spend.monthly-summary@1', params: { days: 30 } }],
      components: [{ id: 'h', lego: 'ui.heading@1', text: 'Spend' }]
    }).queries[0]?.source).toBe('finance.spend.monthly-summary@1');
    expect(applyShape([{ localDate: '2026-11-01', energyKcal: 10 }, { localDate: '2026-11-01', energyKcal: 5 }], ['by-day'], 'energyKcal')).toEqual([
      { localDate: '2026-11-01', energyKcal: 15, count: 2 }
    ]);
  });

  it('rejects a scatter whose x is a date, which a line would allow', () => {
    const page = layoutPage({
      title: 'Points',
      queries: [{ id: 'q', source: 'health.daily-summary@1', params: { days: 7 } }],
      components: [{ id: 's', lego: 'ui.scatter@1', title: 'Points', query: 'q', xField: 'energyKcal', yField: 'proteinG', unit: 'kcal' }]
    });
    const points = page.components.find(item => item.id === 's');
    expect(points?.lego).toBe('ui.line-chart@1');
    expect(points && 'draw' in points && points.draw).toBe('scatter');
    expect(() => layoutPage({
      title: 'Points',
      queries: [{ id: 'q', source: 'health.daily-summary@1', params: { days: 7 } }],
      components: [{ id: 's', lego: 'ui.scatter@1', title: 'Points', query: 'q', xField: 'localDate', yField: 'energyKcal', unit: 'kcal' }]
    })).toThrow(/ui\.scatter@1 xField accepts number/);
  });

  it('reads assistant wording and aliases from config', () => {
    const config = assistantConfig();
    expect(config.instructions.length).toBeGreaterThan(20);
    expect(config.instructions).toMatch(/look up/);
    expect(config.limits.steps).toBeGreaterThan(0);
  });
});
