import { expect, it } from 'vitest';
import type { BuilderAdapter, Generation, Message } from '../../apps/builder/src/contracts.js';
import { createComposerAgent } from '../../apps/health-web/src/composer-agent.js';
import { defaultPageSpec, layoutPage, publicComposerCatalog, validatePageSpec } from '../../apps/health-web/src/page-spec.js';

it('publishes separate reusable data, UI and action catalogs', () => {
  const catalog = publicComposerCatalog();
  expect(Object.keys(catalog.data)).toEqual(expect.arrayContaining(['health.daily-summary@1', 'health.weight.rolling-average@1', 'finance.spend.monthly-summary@1', 'health.food.items@1', 'health.tracker.series@1']));
  expect(Object.keys(catalog.components)).toEqual(expect.arrayContaining(['ui.line-chart@1', 'ui.bar-chart@1', 'ui.table@1', 'ui.form@1']));
  expect(Object.keys(catalog.actions)).toEqual(['health.weight.add@1', 'health.food.log@1']);
});

it('accepts a complete page built from typed catalog LEGOs', () => {
  const spec = validatePageSpec(defaultPageSpec());
  expect(spec.components.map(component => component.lego)).toEqual(expect.arrayContaining([
    'ui.heading@1', 'ui.line-chart@1', 'ui.bar-chart@1', 'ui.table@1', 'ui.form@1'
  ]));
});

it.each([
  ['overlap', (spec: ReturnType<typeof defaultPageSpec>) => { spec.components[2]!.placement.column = 1; }],
  ['unknown field', (spec: ReturnType<typeof defaultPageSpec>) => { const chart = spec.components[1]!; if ('yField' in chart) chart.yField = 'imaginary'; }],
  ['protected shell', (spec: ReturnType<typeof defaultPageSpec>) => { const heading = spec.components[0]!; if ('text' in heading) heading.text = 'Move sign out and session token'; }],
  ['unknown property', (spec: ReturnType<typeof defaultPageSpec>) => { (spec.components[0] as unknown as Record<string, unknown>).html = '<script>bad()</script>'; }]
])('rejects unsafe or incoherent PageSpecs: %s', (_name, mutate) => {
  const spec = structuredClone(defaultPageSpec()); mutate(spec);
  expect(() => validatePageSpec(spec)).toThrow();
});

class ScriptedAdapter implements BuilderAdapter {
  readonly id = 'scripted/test-model';
  calls = 0;
  async generate(_messages: readonly Message[], _seed: number): Promise<Generation> {
    void _messages; void _seed;
    this.calls++;
    const text = this.calls === 1
      ? JSON.stringify({ action: 'tool', tool: 'catalog.describe', input: { id: 'ui.line-chart@1' } })
      : JSON.stringify({ action: 'final', pageSpec: defaultPageSpec(), gaps: [] });
    return { text, model: 'synthetic-composer-v1', usage: { total_tokens: 321 }, finishReason: 'stop', wallMs: 12 };
  }
}

it('runs a bounded model-directed tool turn and validates the final PageSpec', async () => {
  const adapter = new ScriptedAdapter();
  const result = await createComposerAgent(adapter)({ request: 'Build a useful health and finance page', current: null });
  expect(result.fallback).toBe(false);
  expect(adapter.calls).toBe(2);
  expect(result.trace.map(step => step.name)).toEqual(['catalog.list', 'synthetic-composer-v1', 'catalog.describe', 'synthetic-composer-v1', 'page.validate']);
  expect(result.pageSpec.components.some(component => component.lego === 'ui.line-chart@1')).toBe(true);
});

it('fails closed to a validated local composition when model output is hostile', async () => {
  const adapter: BuilderAdapter = { id: 'hostile/model', async generate() {
    return { text: JSON.stringify({ action: 'final', pageSpec: { html: '<script>steal()</script>' }, gaps: [] }), model: 'hostile', usage: null, finishReason: 'stop', wallMs: 1 };
  } };
  const result = await createComposerAgent(adapter)({ request: 'Build my dashboard', current: null });
  expect(result.fallback).toBe(true);
  expect(result.failure).toMatch(/^invalid-model-output:/);
  expect(() => validatePageSpec(result.pageSpec)).not.toThrow();
});

it('supplies the exact gap and query grammar to the model', async () => {
  let prompt = '';
  const adapter: BuilderAdapter = { id: 'grammar/observer', async generate(messages) {
    prompt = messages.map(message => message.content).join('\n');
    return { text: JSON.stringify({ action: 'final', pageSpec: defaultPageSpec(), gaps: [] }), model: 'observer', usage: null, finishReason: 'stop', wallMs: 1 };
  } };
  const result = await createComposerAgent(adapter)({ request: 'Show last month spending', current: null });
  expect(result.fallback).toBe(false);
  expect(prompt).toContain('missing-lego | missing-data | permission-required');
  expect(prompt).toContain('YYYY-MM');
  expect(prompt).toContain('ui.table@1');
});

it('uses one bounded repair turn after invalid model JSON and still validates the result', async () => {
  const messagesSeen: readonly Message[][] = [];
  let calls = 0;
  const adapter: BuilderAdapter = { id: 'repair/test-model', async generate(messages) {
    (messagesSeen as Message[][]).push([...messages]);
    calls++;
    const text = calls === 1
      ? JSON.stringify({ action: 'final', pageSpec: defaultPageSpec(), gaps: [{ kind: 'new-widget', description: 'Need another chart' }] })
      : JSON.stringify({ action: 'final', pageSpec: defaultPageSpec(), gaps: [{ kind: 'missing-lego', description: 'Need another chart' }] });
    return { text, model: 'repair-model', usage: null, finishReason: 'stop', wallMs: 1 };
  } };
  const result = await createComposerAgent(adapter)({ request: 'Build a useful health and finance page', current: null });
  expect(calls).toBe(2);
  expect(result.fallback).toBe(false);
  expect(result.gaps[0]?.kind).toBe('missing-lego');
  expect(messagesSeen[1]?.at(-1)?.content).toContain('invalid-model-output:gaps.0.kind');
});

it('keeps missing visualization, data and permission gaps distinct', async () => {
  const result = await createComposerAgent(null)({ request: 'Show recurring subscriptions in a Sankey and publish it', current: null });
  expect(result.gaps.map(gap => gap.kind)).toEqual(['missing-lego', 'missing-data', 'permission-required']);
});

it('reuses a privately registered raw-weight LEGO only after trusted opt-in', async () => {
  const compose = createComposerAgent(null);
  const before = await compose({ request: 'Show my raw daily weigh-ins and missing days', current: null });
  expect(before.gaps.some(gap => gap.buildRecipeId === 'raw-weight')).toBe(true);
  const after = await compose({ request: 'Show my raw daily weigh-ins and missing days', current: null }, { registered: true });
  expect(after.gaps.some(gap => gap.buildRecipeId === 'raw-weight')).toBe(false);
  expect(after.pageSpec.queries[0]?.source).toBe('health.weight.daily-observations@1');
  expect(after.pageSpec.components.some(component => component.lego === 'ui.raw-weight-line-chart@1')).toBe(true);
  expect(() => validatePageSpec(after.pageSpec)).toThrow();
  expect(() => validatePageSpec(after.pageSpec, { registered: true })).not.toThrow();
});

it('adds nutrition to an existing page without dropping its charts, table or forms', async () => {
  const compose = createComposerAgent(null);
  const first = await compose({ request: 'Build a health and finance dashboard', current: null });
  const enhanced = await compose({ request: 'Add daily calories and protein to this dashboard', current: first.pageSpec });
  expect(enhanced.pageSpec.components).toHaveLength(first.pageSpec.components.length + 3);
  expect(enhanced.pageSpec.components.map(component => component.id)).toEqual(expect.arrayContaining([
    'weight-chart', 'spend-bars', 'weight-table', 'weight-form', 'food-form', 'energy-kpi', 'protein-kpi', 'meal-kpi'
  ]));
  expect(() => validatePageSpec(enhanced.pageSpec)).not.toThrow();
  const repeat = await compose({ request: 'Add daily calories and protein to this dashboard', current: enhanced.pageSpec });
  expect(repeat.pageSpec).toEqual(enhanced.pageSpec);
});

it('makes a chart bigger once and keeps repeated follow-up layout requests stable', async () => {
  const compose = createComposerAgent(null);
  const first = await compose({ request: 'Build a dashboard', current: null });
  const bigger = await compose({ request: 'Make the weight chart bigger', current: first.pageSpec });
  const repeated = await compose({ request: 'Make the weight chart bigger', current: bigger.pageSpec });
  expect(bigger.pageSpec.components.find(component => component.id === 'weight-chart')?.placement.span).toBe(12);
  expect(repeated.pageSpec).toEqual(bigger.pageSpec);
});

it('validates multi-series tables.series@1 with between fill, donut, and good-bad columns', () => {
  const page = layoutPage({
    title: 'Reading log board',
    queries: [
      {
        id: 'pair',
        source: 'tables.series@1',
        params: {
          name: 'Reading log',
          days: 14,
          request: JSON.stringify({ series: [{ name: 'Pages', key: 'pages' }, { name: 'Minutes', key: 'minutes' }] })
        }
      },
      {
        id: 'grouped',
        source: 'tables.query@1',
        params: {
          name: 'Reading log',
          days: 14,
          request: JSON.stringify({ groupBy: [{ field: 'shelf' }], measures: [{ name: 'sum', field: 'pages' }] })
        }
      },
      {
        id: 'single',
        source: 'tables.series@1',
        params: {
          name: 'Reading log',
          days: 14,
          request: JSON.stringify({ name: 'Pages' })
        }
      }
    ],
    components: [
      {
        id: 'multi',
        lego: 'ui.line-multi@1',
        title: 'Pages vs Minutes',
        query: 'pair',
        xField: 'localDate',
        yFields: ['pages', 'minutes'],
        goalComparator: 'at-least',
        options: { fill: 'between', height: 'tall', legend: 'top' }
      },
      {
        id: 'mix',
        lego: 'ui.share-donut@1',
        title: 'Shelf share',
        query: 'grouped',
        labelField: 'shelf',
        valueField: 'sum_pages',
        unit: 'pages',
        options: { hole: 'large', centre: 'total', legend: 'right' }
      },
      {
        id: 'daily',
        lego: 'ui.columns-goal@1',
        title: 'Daily pages',
        query: 'single',
        xField: 'localDate',
        yField: 'value',
        target: 30,
        goalComparator: 'at-most',
        unit: 'pages',
        options: { palette: 'good-bad', reference: 'target', height: 'short' }
      }
    ]
  });
  expect(() => validatePageSpec(page)).not.toThrow();
  expect(() => layoutPage({
    title: 'Reading bad',
    queries: [{ id: 'pair', source: 'tables.series@1', params: { name: 'Reading log', request: JSON.stringify({ series: [{ name: 'Pages', key: 'pages' }] }) } }],
    components: [{ id: 'line', lego: 'ui.line-chart@1', title: 'Missing key', query: 'pair', xField: 'localDate', yField: 'not_declared' }]
  })).toThrow(/Field not_declared is not produced by tables\.series@1/);
});
