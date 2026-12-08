import { expect, it } from 'vitest';
import { defaultView, proposeView, viewSchema, type View } from '../../apps/health-web/src/views.js';

it('composes a weekly weight trend and a separate calendar-month spending view', () => {
  const result = proposeView({ request: 'Show my weekly weight trend and last month’s spending by category', current: defaultView });
  expect(result.status).toBe('preview');
  if (result.status !== 'preview') throw new Error('Expected a preview');
  const validated = viewSchema.parse(result.view);
  expect(validated.schemaVersion).toBe(2);
  expect(validated.widgets.map(widget => [widget.metric, widget.month])).toEqual([['weight7', undefined], ['spend', '2026-11']]);
  expect(validated.schemaVersion === 2 && validated.nodes.map(node => node.type)).toEqual(['section', 'trend', 'display']);
});

it.each([
  'Combine weekly weight trend and last month spending by category into one total',
  'Show weekly weight trend and spending by category for the last year',
  'Show weekly weight trend and last month spending by category and export the data'
])('clarifies an unsupported cross-domain request: %s', request => {
  expect(proposeView({ request, current: defaultView }).status).toBe('clarify');
});

it('enlarges each time until the limit, then explains the limit without proposing another change', () => {
  let view: View = { schemaVersion: 1, widgets: [{ metric: 'protein', size: 'regular' }] };
  for (const size of ['large', 'extra-large', 'maximum']) {
    const result = proposeView({ request: 'make it bigger', current: view });
    expect(result.status).toBe('preview');
    if (result.status !== 'preview') throw new Error('expected preview');
    expect(result.view.widgets[0]?.size).toBe(size);
    view = result.view;
  }
  const limit = proposeView({ request: 'make it bigger', current: view });
  expect(limit.status).toBe('clarify');
  if (limit.status === 'clarify') expect(limit.message).toContain('largest supported size');
  expect(viewSchema.parse(view).widgets[0]?.size).toBe('maximum');
});

it('keeps existing saved sizes valid and only enlarges protein when explicitly targeted', () => {
  const current = viewSchema.parse({ schemaVersion: 1, widgets: [
    { metric: 'protein', size: 'large' }, { metric: 'energy', size: 'regular' }
  ] });
  const result = proposeView({ request: 'make protein bigger', current });
  expect(result.status === 'preview' && result.view.widgets.map(widget => widget.size)).toEqual(['extra-large', 'regular']);
});

it('refines the composed dashboard while preserving its Finance month and binding', () => {
  const initial = proposeView({ request: 'Show my weekly weight trend and last month spending by category', current: defaultView });
  if (initial.status !== 'preview') throw new Error('expected initial preview');
  const refined = proposeView({ request: 'Make the weight chart bigger and put spending below it', current: initial.view });
  expect(refined.status).toBe('preview');
  if (refined.status !== 'preview') throw new Error('expected refined preview');
  expect(refined.view.widgets.find(widget => widget.metric === 'weight7')?.size).toBe('maximum');
  expect(refined.view.widgets.find(widget => widget.metric === 'spend')?.month).toBe('2026-11');
  expect(refined.view.schemaVersion === 2 && refined.view.nodes.at(-1)).toMatchObject({ binding: 'spend' });
});
