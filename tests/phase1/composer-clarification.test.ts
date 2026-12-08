import { expect, it, vi } from 'vitest';
import { createComposerAgent } from '../../apps/health-web/src/composer-agent.js';

it('asks for scope before a broad dashboard request', async () => {
  const agent = createComposerAgent(null);
  const answer = await agent({ request: 'Build me a useful health dashboard', current: null });
  expect(answer.status).toBe('clarify');
  expect(answer.question).toMatch(/Which two areas/);
});

it('continues after the user clarifies a broad request', async () => {
  const agent = createComposerAgent(null);
  const answer = await agent({ request: 'Build me a useful health dashboard. User clarified: weight and protein, 30 days', current: null });
  expect(answer.status).toBe('preview');
  expect(answer.pageSpec.queries.some(query => query.params.days === 30)).toBe(true);
});

it.each([
  ['Do whatever you think is best', 'Which two areas'],
  ['Add a dark theme', 'reviewed UI LEGO'],
  ['Create a Christmas theme with a reindeer', 'reviewed UI LEGO'],
  ['Publish it for all users', 'reviewer decision']
])('asks or explains before acting on %s', async (request, expected) => {
  const agent = createComposerAgent(null);
  const answer = await agent({ request, current: null });
  expect(answer.status).toBe('clarify');
  expect(answer.question).toContain(expected);
});

it('preserves a usable validated plan when the model transport fails', async () => {
  const agent = createComposerAgent({ id: 'unavailable', async generate() { throw new Error('model unavailable'); } });
  const answer = await agent({ request: 'Show my weight trend', current: null });
  expect(answer.status).toBe('preview');
  expect(answer.fallback).toBe(true);
  expect(answer.pageSpec.components.length).toBeGreaterThan(0);
});

it('adds a logged-energy card while preserving a weight chart', async () => {
  const agent = createComposerAgent(null);
  const before = await agent({ request: 'Show my seven-day weight trend', current: null });
  const chart = before.pageSpec.components.find(component => component.lego === 'ui.line-chart@1');
  expect(chart).toBeDefined();
  const after = await agent({ request: 'Add logged energy to this dashboard', current: before.pageSpec });
  expect(after.pageSpec.components).toContainEqual(chart);
  expect(after.pageSpec.components).toHaveLength(before.pageSpec.components.length + 1);
  expect(after.pageSpec.components).toContainEqual(expect.objectContaining({ lego: 'ui.kpi@1', valueField: 'energyKcal' }));
  const removed = await agent({ request: 'Remove logged energy', current: after.pageSpec });
  expect(removed.pageSpec).toEqual(before.pageSpec);
});

it('binds last-month spending to the previous calendar month', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-23T12:00:00Z'));
  try {
    const agent = createComposerAgent(null);
    const answer = await agent({ request: 'Show my spending by category last month', current: null });
    expect(answer.pageSpec.queries.find(query => query.source === 'finance.spend.monthly-summary@1')?.params.month).toBe('2026-10');
  } finally { vi.useRealTimers(); }
});
