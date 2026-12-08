import { expect, it } from 'vitest';
import { adaptiveProposalFor, classifyAdaptiveGaps, eligibleAdaptiveCatalog, validateAdaptiveProposal } from '../../apps/health-web/src/adaptive-proposal.js';
import { defaultView, proposeView } from '../../apps/health-web/src/views.js';

const result = proposeView({
  request: 'Show my weekly weight trend and last month spending by category',
  current: defaultView
});
if (result.status !== 'preview') throw new Error('Expected a supported dashboard preview');
const layout = result.view;
const gaps = [
  { kind: 'missing-capability', id: 'finance.spend.category-bars@1', description: 'Render a compact spending category bar card', inputs: ['spend'], acceptance: ['Display the supplied currency and reconcile category amounts against the monthly total.'] },
  { kind: 'missing-data', description: 'Transaction-level recurring identifiers are unavailable' }
];

it('keeps the immediate view, build proposals, and data blockers separate', () => {
  const accepted = validateAdaptiveProposal({ layoutNow: layout, gaps }, ['trend-chart@1']);
  expect(accepted.layoutNow?.widgets.map(widget => widget.metric)).toEqual(['weight7', 'spend']);
  expect(accepted.buildProposals.map(gap => gap.kind)).toEqual(['missing-capability']);
  expect(accepted.blockers.map(gap => gap.kind)).toEqual(['missing-data']);
});

it('rejects disabled components, write controls, and spoofed release authority', () => {
  expect(() => validateAdaptiveProposal({ layoutNow: layout, gaps: [] }, [])).toThrow('disabled component');
  expect(() => validateAdaptiveProposal({ layoutNow: defaultView, gaps: [] }, [])).toThrow('catalog read models');
  expect(() => validateAdaptiveProposal({ layoutNow: layout, gaps, approved: true }, ['trend-chart@1'])).toThrow();
  expect(() => validateAdaptiveProposal({ layoutNow: layout, gaps: [{ ...gaps[0], inputs: ['raw-transactions'] }] }, ['trend-chart@1'])).toThrow();
});

it('publishes only account-eligible catalog entries', () => {
  expect(Object.keys(eligibleAdaptiveCatalog([]))).toEqual(['spend']);
  expect(Object.keys(eligibleAdaptiveCatalog(['trend-chart@1']))).toEqual(['weight7', 'spend']);
});

it.each([
  'use a compact spending category bar chart',
  'make the category breakdown a compact card',
  'show spend using a bar chart'
])('classifies paraphrases as the same reusable LEGO candidate: %s', request => {
  expect(classifyAdaptiveGaps(request).find(gap => gap.kind === 'missing-capability' && gap.id === 'finance.spend.category-bars@1')).toBeTruthy();
});

it('keeps capability, data and permission gaps distinct', () => {
  const gaps = classifyAdaptiveGaps('Compact spend bar chart for recurring merchant subscriptions and publish it');
  expect(gaps.map(gap => gap.kind)).toEqual(['missing-capability', 'missing-data', 'permission-required']);
});

it('protects platform shell controls even when a layout was planned', () => {
  const denied = adaptiveProposalFor('Move sign out into my chart', layout, ['trend-chart@1']);
  expect(denied.status).toBe('clarify');
});

it('explains an ineligible account feature without attempting a preview', () => {
  const result = adaptiveProposalFor('Show weekly weight and spending', layout, []);
  expect(result.status).toBe('clarify');
  expect(result.status === 'clarify' && result.gaps?.at(-1)?.kind).toBe('permission-required');
});
