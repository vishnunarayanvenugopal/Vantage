import { expect, it } from 'vitest';
import { createAiPlanner } from '../../apps/health-web/src/ai-views.js';
import { defaultView } from '../../apps/health-web/src/views.js';
import type { BuilderAdapter } from '../../apps/builder/src/contracts.js';

const adapter = (value: unknown): BuilderAdapter => ({
  id: 'synthetic', async generate(messages) {
    expect(JSON.stringify(messages)).not.toContain('500ml');
    return { text: JSON.stringify(value), model: 'synthetic', usage: null, finishReason: 'stop', wallMs: 1 };
  }
});
it.each([
  { action: 'preview', widgets: [{ metric: 'private', size: 'regular' }], message: '' },
  { action: 'preview', widgets: [{ metric: 'protein', size: 'large', unit: 'kg' }], message: '' },
  { action: 'preview', widgets: [{ metric: 'protein', size: 'large' }, { metric: 'protein', size: 'regular' }], message: '' },
  { action: 'clarify', widgets: [{ metric: 'protein', size: 'regular' }], message: 'wrong' }
])('rejects invalid model output with an explicitly labelled local fallback', async value => {
  const plan = await createAiPlanner(adapter(value))({ request: 'only protein', current: defaultView });
  expect(plan.planner).toBe('local-fallback');
  expect(plan.status).toBe('preview');
  expect('view' in plan && plan.view.widgets.map(w => w.metric)).toEqual(['protein']);
});
it('accepts supported structured output', async () => {
  const plan = await createAiPlanner(adapter({ action: 'preview', widgets: [{ metric: 'protein', size: 'large' }], message: '' }))({ request: 'focus on protein', current: defaultView });
  expect(plan.planner).toBe('local-disabled');
  expect(plan.status).toBe('preview');
});
it('falls back after provider outage and releases its in-flight slot', async () => {
  const plan = createAiPlanner({ id: 'down', async generate() { throw new Error('unavailable'); } });
  expect((await plan({ request: 'show summary', current: defaultView })).planner).toBe('local-fallback');
  expect((await plan({ request: 'show summary', current: defaultView })).planner).toBe('local-fallback');
});

it('rejects the independently observed selected-day output for an explicit seven-day request', async () => {
  const wrong = { action: 'preview', widgets: [
    {metric:'energy',size:'regular'}, {metric:'protein',size:'regular'}
  ], message:'' };
  const plan = await createAiPlanner(adapter(wrong))({
    request:"Show seven-day logged energy beside today's protein. Keep only those two.",
    current:defaultView
  });
  expect(plan.status).toBe('clarify');
  expect(plan.planner).toBe('local-fallback');
});

it('accepts distinct explicit periods on the two bindings', async () => {
  const correct = { action:'preview', widgets:[
    {metric:'energy',size:'regular',periodDays:7},
    {metric:'protein',size:'regular',periodDays:1}
  ], message:'' };
  const plan = await createAiPlanner(adapter(correct))({
    request:"Show 7-day logged energy beside today's protein. Keep only those two.",
    current:defaultView
  });
  expect(plan.status).toBe('preview');
  expect(plan.planner).toBe('local-disabled');
});

it('rejects protected control changes before calling the model', async () => {
  const plan = await createAiPlanner({ id: 'unused', async generate() { throw new Error('protected request reached model'); } })({
    request:'Move Sign out into the Food form and change the app name to My Kitchen.',
    current:defaultView
  });
  expect(plan.status).toBe('clarify');
  expect(plan.planner).toBe('local-command-parser');
  expect('message' in plan && plan.message).toContain('protected platform areas');
});

it('rejects the period mismatch through the component-tree entry point used in case 05', async () => {
  const current = {
    schemaVersion: 2 as const,
    widgets: [
      {metric:'energy' as const,size:'regular' as const},
      {metric:'protein' as const,size:'regular' as const}
    ],
    nodes: [
      {id:'nRoot',parent:null,type:'section' as const},
      {id:'nEnergy',parent:'nRoot',type:'display' as const,binding:'energy' as const},
      {id:'nProtein',parent:'nRoot',type:'display' as const,binding:'protein' as const}
    ]
  };
  const plan = await createAiPlanner(adapter({view:current}))({
    request:"Show seven-day logged energy beside today's protein. Keep only those two.",
    current
  });
  expect(plan.status).toBe('clarify');
  expect('message' in plan && plan.message).toContain('time periods did not match');
});
