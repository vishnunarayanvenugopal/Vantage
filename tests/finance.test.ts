import { describe, expect, it } from 'vitest';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import type { Policy } from '@life-os/kernel-contracts';
import { financeContracts } from '../apps/finance/src/contracts.js';
import { financeModule } from '../apps/finance/src/module.js';
import { loadFinanceFixture, mutateFinanceFixture, syntheticFinanceRepository, type FinanceFixture } from '../apps/finance/src/fixtures.js';
import { financePlan, validatePlan } from '../apps/feature-composition/src/plans.js';
import { defaultView, proposeView, viewSchema } from '../apps/health-web/src/views.js';

const policy: Policy = {
  'finance.spend': {
    ownerDomain: 'finance.spend', versions: ['1.0.0'], provides: Object.keys(financeContracts),
    reads: ['finance.transactions.own'], writes: []
  }
};

function appFor(fixture: FinanceFixture, owner = 'A') {
  const repository = syntheticFinanceRepository(fixture);
  const registry = new Registry(financeContracts, policy);
  registry.register(financeModule(repository, () => owner));
  const sessions = localSessions(['synthetic-a']);
  const router = createRouter(financeContracts, registry, { 'finance.spend': '1.0.0' }, sessions.validate);
  const ctx = sessions.issue('synthetic-a');
  return {
    repository,
    summary: (month = '2026-11', timeZone = 'Asia/Kolkata') => router.call('finance.spend.summary', { month, timeZone }, ctx),
    portfolio: () => router.call('finance.portfolio.snapshot', {}, ctx)
  };
}

const fixture = loadFinanceFixture();

describe('Finance Slice 1 — net recorded spend', () => {
  it('D01: November reconciles to ₹500 with 50/40/10 categories and a month-sized window', async () => {
    const app = appFor(fixture);
    const summary = await app.summary();
    expect(summary.window.month).toBe('2026-11');
    expect(summary.window.startDate).toBe('2026-11-01');
    expect(summary.window.endDateExclusive).toBe('2026-12-01');
    expect(summary.window.timeZone).toBe('Asia/Kolkata');
    expect(summary.totalsByCurrency).toEqual([{ currency: 'INR', minorUnits: 50000, majorUnits: 500 }]);
    const inr = summary.categoriesByCurrency.find(group => group.currency === 'INR');
    expect(inr?.categories.map(category => [category.category, category.minorUnits, category.share])).toEqual([
      ['Food', 25000, 50], ['Travel', 20000, 40], ['Uncategorized', 5000, 10]
    ]);
    expect(inr?.shareTotal).toBe(100);
    const comparison = summary.comparisons.find(item => item.currency === 'INR');
    expect(comparison?.rows.map(row => [row.month, row.minorUnits])).toEqual([
      ['2026-09', 40000], ['2026-10', 50000], ['2026-11', 50000]
    ]);
    expect(comparison?.absoluteChangeMinorUnits).toBe(0);
    expect(comparison?.percentChange).toBe(0);
    expect(comparison?.percentReason).toBeNull();
    expect(summary.drilldown.entries.map(entry => entry.sourceId)).toEqual(['n1', 'n2', 'n3', 'n4']);
    expect(summary.drilldown.duplicatesSuppressed).toBe(1);
    expect(summary.drilldown.entries.find(entry => entry.sourceId === 'n2')?.spendMinorUnits).toBe(20000);
    expect(summary.drilldown.entries.find(entry => entry.sourceId === 'n3')?.spendMinorUnits).toBe(-5000);
    expect(summary.observations.map(item => [item.kind, item.minorUnits, item.sourceIds])).toEqual([
      ['uncategorized', 5000, ['n4']], ['refund', 5000, ['n3']]
    ]);
    expect(summary.budget).toBeNull();
    expect(summary.trace.map(entry => entry.capability)).toEqual([
      'finance.transactions.read', 'finance.spend.coverage', 'finance.spend.by-month',
      'finance.spend.by-category', 'finance.spend.compare', 'finance.spend.drilldown'
    ]);
    expect('portfolio' in summary).toBe(false);
  });

  it('D02: investments and transfers appear separately and are not consumption', async () => {
    const current = viewSchema.parse({ schemaVersion: 1, widgets: [{ metric: 'spend', size: 'maximum', month: '2026-11', timeZone: 'Asia/Kolkata' }] });
    const proposed = proposeView({ request: 'Show only my monthly investments and transfers.', current });
    expect(proposed.status).toBe('preview');
    if (proposed.status !== 'preview') throw new Error('expected preview');
    expect(proposed.view.widgets[0]).toMatchObject({ metric: 'spend', financeFilter: 'excluded', month: '2026-11' });
    const summary = await appFor(fixture).summary();
    expect(summary.totalsByCurrency[0]?.minorUnits).toBe(50000);
    expect(summary.drilldown.excluded.map(entry => [entry.kind, entry.minorUnits])).toEqual([
      ['transfer', 90000], ['contribution', 10000], ['income', 200000]
    ]);
  });

  it('D03: shuffling does not change spend, and UTC gives ₹299', async () => {
    const shuffled = mutateFinanceFixture(fixture, value => { value.transactions = [...value.transactions].reverse(); });
    const asia = await appFor(shuffled).summary('2026-11', 'Asia/Kolkata');
    expect(asia.totalsByCurrency[0]?.minorUnits).toBe(50000);
    const utc = await appFor(fixture).summary('2026-11', 'UTC');
    expect(utc.totalsByCurrency[0]?.minorUnits).toBe(29900);
    expect(utc.window.timeZone).toBe('UTC');
    expect(utc.drilldown.entries.map(entry => entry.sourceId)).toEqual(['n2', 'n3', 'n4', 'd1']);
  });

  it('D04: INR and USD stay separate with no implicit conversion', async () => {
    const usd = mutateFinanceFixture(fixture, value => {
      value.transactions.push(['A', 'u1', '2026-11-15T10:00:00Z', 'purchase', 'Food', 'USD', -1000]);
    });
    const summary = await appFor(usd).summary();
    expect(summary.totalsByCurrency).toEqual([
      { currency: 'INR', minorUnits: 50000, majorUnits: 500 },
      { currency: 'USD', minorUnits: 1000, majorUnits: 10 }
    ]);
    expect(summary.totalsByCurrency.some(total => total.minorUnits === 51000)).toBe(false);
    const usdComparison = summary.comparisons.find(item => item.currency === 'USD');
    expect(usdComparison?.previousMinorUnits).toBeNull();
    expect(usdComparison?.percentReason).toBe('previous-unavailable');
    expect(summary.primaryCurrency).toBe('INR');
  });

  it('D05: missing October is unavailable; a complete empty October gives ₹0 base and undefined percent', async () => {
    const unavailable = mutateFinanceFixture(fixture, value => { value.ledgerCoverage.A!.INR = ['2026-09', '2026-11']; });
    const first = await appFor(unavailable).summary();
    const firstComparison = first.comparisons.find(item => item.currency === 'INR');
    expect(firstComparison?.previousMinorUnits).toBeNull();
    expect(firstComparison?.percentReason).toBe('previous-unavailable');
    expect(firstComparison?.rows.find(row => row.month === '2026-10')?.coverage).toBe('unavailable');
    const emptyOctober = mutateFinanceFixture(fixture, value => { value.transactions = value.transactions.filter(row => row[1] !== 'o1'); });
    const second = await appFor(emptyOctober).summary();
    const secondComparison = second.comparisons.find(item => item.currency === 'INR');
    expect(secondComparison?.previousMinorUnits).toBe(0);
    expect(secondComparison?.currentMinorUnits).toBe(50000);
    expect(secondComparison?.absoluteChangeMinorUnits).toBe(50000);
    expect(secondComparison?.percentChange).toBeNull();
    expect(secondComparison?.percentReason).toBe('base-is-zero');
  });

  it('D08: the synthetic portfolio shows allocation versus target without inventing returns', async () => {
    const portfolio = await appFor(fixture).portfolio();
    expect(portfolio.asOf).toBe('2026-11-30');
    expect(portfolio.funds.map(fund => [fund.fund, fund.allocationPercent, fund.targetPercent, fund.allocationGapPercentagePoints])).toEqual([
      ['P', 75, 60, 15], ['Q', 25, 40, -15]
    ]);
    expect(portfolio.funds.every(fund => !('returnPercent' in fund))).toBe(true);
  });

  it('resolves explicit Finance dates and asks for unsupported ranges', () => {
    const currentMonth = proposeView({ request: 'Show my spending this month.', current: defaultView });
    expect(currentMonth.status).toBe('preview');
    if (currentMonth.status === 'preview') expect(currentMonth.view.widgets[0]).toMatchObject({ month: '2026-12' });
    const prior = proposeView({ request: 'Show my spending for 2026-10.', current: defaultView });
    expect(prior.status).toBe('preview');
    if (prior.status === 'preview') expect(prior.view.widgets[0]).toMatchObject({ month: '2026-10' });
    const quarter = proposeView({ request: 'Show my spending last quarter.', current: defaultView });
    expect(quarter.status).toBe('clarify');
  });

  it('keeps all three synthetic Finance owners distinct', async () => {
    expect((await appFor(fixture, 'A').summary()).totalsByCurrency[0]?.majorUnits).toBe(500);
    expect((await appFor(fixture, 'B').summary()).totalsByCurrency[0]?.majorUnits).toBe(999);
    expect((await appFor(fixture, 'C').summary()).totalsByCurrency[0]?.majorUnits).toBe(777);
  });

  it('D10: owners and source revisions cannot satisfy each other’s lookups, and the cache key follows both', async () => {
    const a = appFor(fixture, 'A');
    const first = await a.summary();
    const cached = await a.summary();
    expect(first.totalsByCurrency[0]?.minorUnits).toBe(50000);
    expect(cached.cacheHit).toBe(true);
    expect(cached.cacheKey).toBe(first.cacheKey);
    const b = appFor(fixture, 'B');
    const bFirst = await b.summary();
    expect(bFirst.totalsByCurrency[0]?.minorUnits).toBe(99900);
    expect(bFirst.cacheKey).not.toBe(first.cacheKey);
    const corrected = mutateFinanceFixture(fixture, value => { value.transactions.find(row => row[1] === 'n4')![6] = -7000; });
    const aCorrected = appFor(corrected, 'A');
    const correctedSummary = await aCorrected.summary();
    expect(correctedSummary.totalsByCurrency[0]?.minorUnits).toBe(52000);
    expect(correctedSummary.categoriesByCurrency[0]?.categories.find(category => category.category === 'Uncategorized')?.minorUnits).toBe(7000);
    expect(correctedSummary.sourceRevision).not.toBe(first.sourceRevision);
    expect(correctedSummary.cacheKey).not.toBe(first.cacheKey);
    const bCorrected = await appFor(corrected, 'B').summary();
    expect(bCorrected.totalsByCurrency[0]?.minorUnits).toBe(99900);
  });

  it('D11: the finance plan is registered, and a selected-day, cyclic, mismatched or unavailable graph is blocked', () => {
    const accepted = validatePlan(financePlan);
    expect(accepted.readiness).toBe('REGISTERED_PIECES');
    const selectedDay = {
      ...financePlan,
      nodes: financePlan.nodes.map(node => node.id === 'read'
        ? { id: 'read', capability: 'day.context' as const, version: '1.0.0', action: 'reuse' as const, inputs: {} }
        : node)
    };
    expect(() => validatePlan(selectedDay)).toThrow(/Incompatible plan edge/);
    const cyclic = {
      ...financePlan,
      nodes: [
        { id: 'a', capability: 'finance.spend.new-a', version: '1.0.0', action: 'new' as const, inputs: { next: 'b' } },
        { id: 'b', capability: 'finance.spend.new-b', version: '1.0.0', action: 'new' as const, inputs: { next: 'a' } }
      ]
    };
    expect(() => validatePlan(cyclic)).toThrow(/Cyclic feature plan/);
    const mismatched = {
      ...financePlan,
      nodes: financePlan.nodes.map(node => node.id === 'current'
        ? { id: 'current', capability: 'dashboard.current-summary' as const, version: '1.0.0', action: 'reuse' as const, inputs: { day: 'read' } }
        : node)
    };
    expect(() => validatePlan(mismatched)).toThrow(/Incompatible plan edge/);
    const unavailable = {
      ...financePlan,
      nodes: financePlan.nodes.map(node => node.id === 'current' ? { ...node, version: '9.9.9' } : node)
    };
    const unavailableResult = validatePlan(unavailable);
    expect(unavailableResult.readiness).toBe('BUILD_REQUIRED');
    expect(unavailableResult.gaps.some(gap => gap.includes('9.9.9'))).toBe(true);
  });
});
