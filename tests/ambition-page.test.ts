import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validatePageSpec, type TrackerFieldTypes } from '../apps/health-web/src/page-spec.js';

const specPath = join(import.meta.dirname, '..', 'apps', 'health-web', 'src', 'ambition-page.json');
const rawText = readFileSync(specPath, 'utf8');
const rawJson: unknown = JSON.parse(rawText);

const lifeTrackerFields: TrackerFieldTypes = {
  actions: {
    on_date: 'date',
    name: 'string',
    parent: 'string',
    due_date: 'date',
    status: 'string',
    frequency: 'string',
    minutes: 'number'
  },
  'goals and projects': {
    on_date: 'date',
    name: 'string',
    kind: 'string',
    description: 'string',
    success: 'string',
    start_date: 'date',
    target_date: 'date',
    status: 'string',
    priority: 'number'
  },
  milestones: {
    on_date: 'date',
    name: 'string',
    parent: 'string',
    kind: 'string',
    description: 'string',
    notes: 'string'
  },
  dreams: {
    on_date: 'date',
    name: 'string',
    description: 'string',
    status: 'string'
  }
};

describe('calm Goals and ambitions page spec', () => {
  it('validates standalone, for model authorship, and against tracker field types', () => {
    const spec = validatePageSpec(rawJson);
    expect(spec.title).toBe('Goals and ambitions');
    expect(() => validatePageSpec(rawJson, { author: 'model' })).not.toThrow();
    expect(() => validatePageSpec(rawJson, { trackerFields: lifeTrackerFields })).not.toThrow();
  });

  it('connects Dreams, Goals and projects, Milestones, and Actions with ui.focus-now@1 hero', () => {
    const spec = validatePageSpec(rawJson, { trackerFields: lifeTrackerFields });
    const tableNames = [...new Set(spec.queries.map(query => query.params.name))].sort();
    expect(tableNames).toEqual([
      'Actions',
      'Dreams',
      'Goals and projects',
      'Milestones'
    ]);

    const hero = spec.components.find(component => component.id === 'focus-now');
    expect(hero?.lego).toBe('ui.focus-now@1');
    expect(hero?.draw).toBe('focus-now');
    expect(spec.components.some(component => component.lego === 'ui.matrix@1')).toBe(true);
    expect(spec.components.some(component => component.draw === 'calendar')).toBe(true);
    expect(spec.components.some(component => component.id === 'shipped-kpi')).toBe(true);
    expect(spec.components.some(component => component.id === 'dreams-summary')).toBe(true);
  });

  it('contains zero health or money subject words', () => {
    for (const forbidden of ['Meals', 'Weight', 'Spending', 'Budgets', 'Investments', 'energy_kcal', 'protein', 'calorie']) {
      expect(rawText.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});
