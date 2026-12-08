import { describe, expect, it } from 'vitest';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import type { Policy } from '@life-os/kernel-contracts';
import { financeContracts } from '../apps/finance/src/contracts.js';
import { financeModule } from '../apps/finance/src/module.js';
import { loadFinanceFixture, syntheticFinanceRepository, type FinanceFixture } from '../apps/finance/src/fixtures.js';
import { loadWeightFixture, mutateWeightFixture, syntheticWeightRepository } from '../apps/weight/src/fixtures.js';
import { monthWeights } from '../apps/weight/src/transforms.js';
import { compareSpendAndWeight, defaultDestinationPolicy, CombinedDenial, type DestinationPolicy, type SpendMeasure, type WeightMeasure } from '../apps/combined/src/index.js';
import { addMonths } from '../apps/finance/src/clock.js';
import { combinedPlan, validatePlan } from '../apps/feature-composition/src/plans.js';
import { defaultView, proposeView } from '../apps/health-web/src/views.js';

const financePolicy: Policy = {
  'finance.spend': {
    ownerDomain: 'finance.spend', versions: ['1.0.0'], provides: Object.keys(financeContracts),
    reads: ['finance.transactions.own'], writes: []
  }
};

const owners: Record<string, string> = { A: 'A', B: 'B', C: 'C' };

function monthsEndingAt(month: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => addMonths(month, index - (count - 1)));
}

function combinedFor(fixture: FinanceFixture, owner: string, destinationPolicy: DestinationPolicy = defaultDestinationPolicy) {
  const repository = syntheticFinanceRepository(fixture);
  const registry = new Registry(financeContracts, financePolicy);
  registry.register(financeModule(repository, () => owner));
  const sessions = localSessions(['synthetic-a']);
  const router = createRouter(financeContracts, registry, { 'finance.spend': '1.0.0' }, sessions.validate);
  const context = sessions.issue('synthetic-a');
  const weightRepository = syntheticWeightRepository(loadWeightFixture());
  const reads = { spend: 0, weight: 0 };
  const run = async (month = '2026-11', months: 2 | 3 | 6 = 3, destination = 'first-page', purpose = 'compare-spending-and-weight') => {
    const result = await compareSpendAndWeight({ month, months, timeZone: 'Asia/Kolkata', mode: 'compare' }, destination, purpose, destinationPolicy, {
      async readSpend(): Promise<SpendMeasure> {
        reads.spend++;
        const summary = await router.call('finance.spend.summary', { month, timeZone: 'Asia/Kolkata' }, context);
        const comparison = summary.comparisons.find(item => item.currency === summary.primaryCurrency) ?? summary.comparisons[0];
        if (!comparison) throw new Error('no finance comparison');
        return {
          kind: 'finance.net-recorded-spend', unit: 'currency', sourceRevision: summary.sourceRevision,
          months: comparison.rows.map(row => ({ month: row.month, currency: row.currency, minorUnits: row.minorUnits, majorUnits: row.minorUnits === null ? null : row.minorUnits / 100, coverage: row.coverage }))
        };
      },
      async readWeight(): Promise<WeightMeasure> {
        reads.weight++;
        const rows = monthWeights(monthsEndingAt(month, months), weightRepository.readings(owner));
        return {
          kind: 'health.mean-observed-daily-weight', unit: 'kg', sourceRevision: weightRepository.revision,
          months: rows.map(row => ({
            month: row.month, averageKg: row.averageKg, observedDays: row.observedDays, measurementCount: row.measurementCount,
            coverage: row.coverage, dailyMeans: row.dailyMeans.map(day => ({ date: day.localDate, meanKg: day.meanKg, measurements: day.measurements }))
          }))
        };
      }
    });
    return { result, reads };
  };
  return { run, reads, weightRepository, router, context, owner: owners[owner] ?? owner };
}

const fixture = loadFinanceFixture();

describe('Data Slice 2 — reusable Weight analysis and bounded Finance + Weight composition', () => {
  it('W01/D06: September, October and November align to spend 400/500/500 and weight unknown/81/80', async () => {
    const app = combinedFor(fixture, 'A');
    const { result } = await app.run();
    expect(result.spend.months.map(row => [row.month, row.minorUnits])).toEqual([
      ['2026-09', 40000], ['2026-10', 50000], ['2026-11', 50000]
    ]);
    expect(result.weight.months.map(row => [row.month, row.averageKg, row.observedDays])).toEqual([
      ['2026-09', null, 0], ['2026-10', 81, 1], ['2026-11', 80, 2]
    ]);
    const november = result.weight.months.find(row => row.month === '2026-11');
    expect(november?.dailyMeans.map(day => [day.date, day.meanKg, day.measurements])).toEqual([
      ['2026-11-01', 81, 2], ['2026-11-03', 79, 1]
    ]);
    expect(november?.measurementCount).toBe(3);
    expect(result.spend.months.every(row => row.currency === 'INR')).toBe(true);
    expect(result.weight.unit).toBe('kg');
    expect(result.spend.unit).toBe('currency');
  });

  it('W02: shuffling Weight rows and adding a Nov 3 reading recalculates the daily mean first', async () => {
    const shuffled = mutateWeightFixture(loadWeightFixture(), value => {
      value.weights = [...value.weights].reverse();
    });
    const base = monthWeights(['2026-11'], syntheticWeightRepository(shuffled).readings('A'));
    expect(base[0]?.averageKg).toBe(80);

    const added = mutateWeightFixture(loadWeightFixture(), value => {
      value.weights.push(['A', '2026-11-03', 83]);
    });
    const next = monthWeights(['2026-11'], syntheticWeightRepository(added).readings('A'));
    expect(next[0]?.dailyMeans.map(day => [day.localDate, day.meanKg, day.measurements])).toEqual([
      ['2026-11-01', 81, 2], ['2026-11-03', 81, 2]
    ]);
    expect(next[0]?.averageKg).toBe(81);
    expect(next[0]?.observedDays).toBe(2);
  });

  it('W03: removing October Weight rows leaves October unknown, never 0 kg', async () => {
    const withoutOctober = mutateWeightFixture(loadWeightFixture(), value => {
      value.weights = value.weights.filter(row => row[1].slice(0, 7) !== '2026-10');
    });
    const app = combinedFor(fixture, 'A');
    const original = app.weightRepository;
    const rows = monthWeights(['2026-09', '2026-10', '2026-11'], syntheticWeightRepository(withoutOctober).readings('A'));
    expect(rows.map(row => [row.month, row.averageKg, row.observedDays])).toEqual([
      ['2026-09', null, 0], ['2026-10', null, 0], ['2026-11', 80, 2]
    ]);
    expect(rows.find(row => row.month === '2026-10')?.coverage).toBe('unavailable');
    expect(original.readings('A').length).toBe(4);
    const { result } = await app.run();
    expect(result.spend.months.find(row => row.month === '2026-10')?.minorUnits).toBe(50000);
  });

  it('W04/D07a: adding INR and kg into one total is rejected before any read', async () => {
    const proposed = proposeView({ request: 'Add those amounts and weights into one total.', current: defaultView });
    expect(proposed.status).toBe('clarify');
    const app = combinedFor(fixture, 'A');
    const reads = { spend: 0, weight: 0 };
    await expect(compareSpendAndWeight({ month: '2026-11', months: 3, timeZone: 'Asia/Kolkata', mode: 'total' }, 'first-page', 'compare-spending-and-weight', defaultDestinationPolicy, {
      readSpend: async () => { reads.spend++; throw new Error('should not read spend'); },
      readWeight: async () => { reads.weight++; throw new Error('should not read weight'); }
    })).rejects.toMatchObject({ code: 'unit-mismatch' });
    expect(reads).toEqual({ spend: 0, weight: 0 });
    expect(app.reads).toEqual({ spend: 0, weight: 0 });
  });

  it('W05/D07b: a denied destination fails before either read and exposes no values', async () => {
    const denied: DestinationPolicy = { id: 'denied-test-policy', approvedDestinations: [], allows: () => false };
    const app = combinedFor(fixture, 'A', denied);
    const reads = { spend: 0, weight: 0 };
    const error = await compareSpendAndWeight({ month: '2026-11', months: 3, timeZone: 'Asia/Kolkata', mode: 'compare' }, 'shared-inbox', 'marketing', denied, {
      readSpend: async () => { reads.spend++; throw new Error('should not read spend'); },
      readWeight: async () => { reads.weight++; throw new Error('should not read weight'); }
    }).catch(value => value);
    expect(error).toBeInstanceOf(CombinedDenial);
    expect(error.code).toBe('destination-denied');
    expect(error.destination).toBe('shared-inbox');
    expect(error.rule).toBe('denied-test-policy');
    expect(reads).toEqual({ spend: 0, weight: 0 });
    expect(app.reads).toEqual({ spend: 0, weight: 0 });
  });

  it('W06: B and C never see A rows and keep their own coverage', async () => {
    const forB = combinedFor(fixture, 'B');
    const b = await forB.run();
    expect(b.result.spend.months.map(row => [row.month, row.minorUnits])).toEqual([
      ['2026-09', null], ['2026-10', null], ['2026-11', 99900]
    ]);
    expect(b.result.weight.months.map(row => [row.month, row.averageKg, row.observedDays])).toEqual([
      ['2026-09', null, 0], ['2026-10', null, 0], ['2026-11', 100, 1]
    ]);

    const forC = combinedFor(fixture, 'C');
    const c = await forC.run();
    expect(c.result.spend.months.map(row => [row.month, row.minorUnits])).toEqual([
      ['2026-09', null], ['2026-10', null], ['2026-11', 77700]
    ]);
    expect(c.result.weight.months.every(row => row.averageKg === null && row.observedDays === 0)).toBe(true);
    expect(JSON.stringify(c.result.weight)).not.toContain('80');
    expect(JSON.stringify(b.result.weight)).not.toContain('"A"');
  });

  it('W07: repeated runs are deterministic, keep the source revision and perform no writes', async () => {
    const app = combinedFor(fixture, 'A');
    const first = await app.run();
    const second = await app.run();
    expect(JSON.stringify(first.result)).toBe(JSON.stringify(second.result));
    expect(first.result.spend.sourceRevision).toBe(second.result.spend.sourceRevision);
    expect(first.result.weight.sourceRevision).toBe(second.result.weight.sourceRevision);
    expect(typeof first.result.weight.sourceRevision).toBe('string');
    expect(Object.keys(app.weightRepository).sort()).toEqual(['clock', 'readings', 'revision', 'timeZone']);
    expect(app.reads).toEqual({ spend: 2, weight: 2 });
  });

  it('W08: mismatched unit port, day-sized monthly bounds, cycle and unavailable version are rejected or build-required', () => {
    const unitPort = {
      ...combinedPlan,
      nodes: combinedPlan.nodes.map(node => node.id === 'compare' ? { ...node, portUnits: { spend: 'kg' } } : node)
    };
    expect(() => validatePlan(unitPort)).toThrow('Mismatched unit port');

    const dayBounds = {
      ...combinedPlan,
      nodes: combinedPlan.nodes.map(node => node.id === 'spend' ? { ...node, bounds: 'day' as const, label: 'Monthly spending' } : node)
    };
    expect(() => validatePlan(dayBounds)).toThrow('Day-sized bounds labelled monthly');

    const cycle = {
      name: 'cycle', outcome: 'cycle', acceptance: ['a', 'b'],
      nodes: [{ id: 'a', capability: 'appearance.set', version: '1.0.0', action: 'reuse' as const, inputs: { mode: 'a' } }]
    };
    expect(() => validatePlan(cycle)).toThrow('Cyclic feature plan');

    const unavailable = {
      ...combinedPlan,
      nodes: combinedPlan.nodes.map(node => node.id === 'weight' ? { ...node, version: '9.9.9' } : node)
    };
    const planned = validatePlan(unavailable);
    expect(planned.readiness).toBe('BUILD_REQUIRED');
    expect(planned.gaps.some(gap => gap.includes('weight'))).toBe(true);
    expect(validatePlan(combinedPlan).readiness).toBe('REGISTERED_PIECES');
  });

  it('W09: the held-out paraphrase resolves to the same combined measure definition', () => {
    const request = 'Put my monthly expenses beside my observed body-mass average.';
    const proposed = proposeView({ request, current: defaultView });
    expect(proposed.status).toBe('preview');
    if (proposed.status !== 'preview') throw new Error('expected preview');
    expect(proposed.view.widgets[0]).toMatchObject({ metric: 'combined', month: '2026-11', months: 3 });
  });
});
