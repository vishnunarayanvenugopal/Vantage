import { round, shiftDate } from '@life-os/health-contracts';
import type { Context } from '@life-os/kernel-contracts';
import type { createRouter } from '@life-os/kernel-router';
import { contracts } from '@life-os/health-contracts/current';
import { financeContracts } from '../../finance/src/contracts.js';
import { addMonths } from '../../finance/src/clock.js';
import { compareSpendAndWeight, defaultDestinationPolicy, type CombinedInput, type SpendMeasure, type SpendMonth, type WeightMeasure } from '../../combined/src/index.js';
import { syntheticWeightRepository } from '../../weight/src/fixtures.js';
import { monthWeights } from '../../weight/src/transforms.js';
import { fixtureOwner } from './fixture-owners.js';
import type { View } from './views.js';
import type { z } from 'zod';

type ViewContracts = typeof contracts & typeof financeContracts;
type Router = ReturnType<typeof createRouter<ViewContracts>>;

function monthsEndingAt(month: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => addMonths(month, index - (count - 1)));
}

export async function resolveView(view: View, day: z.infer<typeof contracts['food.current-list']['input']>, router: Router, context: Context, username: string) {
  const summaries = new Map<string, ReturnType<typeof summary>>();
  function summary(localDate: string) {
    return router.call('dashboard.current-summary', { ...day, localDate }, context);
  }
  function getSummary(localDate: string) {
    let result = summaries.get(localDate);
    if (!result) { result = summary(localDate); summaries.set(localDate, result); }
    return result;
  }

  async function spendMeasure(month: string, months: 2 | 3 | 6, timeZone: string): Promise<SpendMeasure> {
    const summary = await router.call('finance.spend.summary', { month, timeZone }, context);
    const comparison = summary.comparisons.find(item => item.currency === summary.primaryCurrency) ?? summary.comparisons[0];
    if (!comparison) throw new Error('Finance comparison unavailable for the combined view');
    let rows = comparison.rows;
    if (months !== 3) {
      const read = await router.call('finance.transactions.read', {}, context);
      const compared = await router.call('finance.spend.compare', {
        transactions: read.transactions, month, timeZone, coverageByCurrency: summary.coverageByCurrency, months
      }, context);
      const requested = compared.comparisons.find(item => item.currency === summary.primaryCurrency) ?? compared.comparisons[0];
      if (requested) rows = requested.rows;
    }
    const spendMonths: SpendMonth[] = rows.map(row => ({
      month: row.month, currency: row.currency, minorUnits: row.minorUnits,
      majorUnits: row.minorUnits === null ? null : round(row.minorUnits / 100), coverage: row.coverage
    }));
    return { kind: 'finance.net-recorded-spend', unit: 'currency', months: spendMonths, sourceRevision: summary.sourceRevision };
  }

  function weightMeasure(month: string, months: 2 | 3 | 6): WeightMeasure {
    const repository = syntheticWeightRepository();
    const owner = fixtureOwner(username);
    const observed = monthWeights(monthsEndingAt(month, months), repository.readings(owner));
    return {
      kind: 'health.mean-observed-daily-weight', unit: 'kg', sourceRevision: repository.revision,
      months: observed.map(item => ({
        month: item.month, averageKg: item.averageKg, observedDays: item.observedDays,
        measurementCount: item.measurementCount, coverage: item.coverage,
        dailyMeans: item.dailyMeans.map(day => ({ date: day.localDate, meanKg: day.meanKg, measurements: day.measurements }))
      }))
    };
  }

  const widgets = await Promise.all(view.widgets.map(async widget => {
    if (widget.metric === 'combined') {
      const timeZone = widget.timeZone ?? day.timeZone;
      const month = widget.month ?? day.localDate.slice(0, 7);
      const months = widget.months ?? 3;
      const input: CombinedInput = { month, months, timeZone, mode: 'compare' };
      const combined = await compareSpendAndWeight(input, 'first-page', 'compare-spending-and-weight', defaultDestinationPolicy, {
        readSpend: async () => spendMeasure(month, months, timeZone),
        readWeight: async () => weightMeasure(month, months)
      });
      const spend = combined.spend.months.find(row => row.month === combined.month) ?? combined.spend.months.at(-1);
      const weight = combined.weight.months.find(row => row.month === combined.month) ?? combined.weight.months.at(-1);
      return {
        ...widget, label: 'Monthly spending and observed weight', unit: 'INR + kg',
        value: spend?.majorUnits ?? null, coverage: weight ? `${weight.observedDays} observed Weight day(s)` : 'unavailable',
        period: { startDate: `${combined.spend.months[0]?.month ?? month}-01`, endDate: shiftDate(`${addMonths(combined.month, 1)}-01`, -1), timeZone },
        combined: { ...combined, owner: fixtureOwner(username) }
      };
    }
    if (widget.metric === 'weightMonthly') {
      const timeZone = widget.timeZone ?? day.timeZone;
      const month = widget.month ?? day.localDate.slice(0, 7);
      const months = widget.months ?? 3;
      const weight = weightMeasure(month, months);
      const latest = weight.months.at(-1);
      return {
        ...widget, label: 'Monthly observed weight', unit: 'kg',
        value: latest?.averageKg ?? null, coverage: latest ? `${latest.observedDays} observed day(s)` : 'unavailable',
        period: { startDate: `${weight.months[0]?.month ?? month}-01`, endDate: shiftDate(`${addMonths(month, 1)}-01`, -1), timeZone },
        weight: { ...weight, owner: fixtureOwner(username) }
      };
    }
    if (widget.metric === 'spend') {
      const timeZone = widget.timeZone ?? day.timeZone;
      const input = widget.month ? { month: widget.month, timeZone } : { timeZone };
      const spend = await router.call('finance.spend.summary', input, context);
      const finance = widget.financeFilter === 'portfolio'
        ? await (async () => {
            const started = performance.now();
            const portfolio = await router.call('finance.portfolio.snapshot', {}, context);
            return {
              ...spend,
              portfolio: { asOf: portfolio.asOf, funds: portfolio.funds },
              trace: [...spend.trace, {
                node: 'portfolio', capability: 'finance.portfolio.snapshot', version: '1.0.0',
                elapsedMs: Math.max(0, Math.round(performance.now() - started))
              }]
            };
          })()
        : spend;
      const primary = spend.totalsByCurrency[0];
      const comparison = spend.comparisons.find(item => item.currency === spend.primaryCurrency);
      const current = comparison?.rows.find(row => row.month === spend.window.month);
      return {
        ...widget, label: 'Net recorded spend', unit: spend.primaryCurrency,
        value: primary ? primary.majorUnits : null,
        coverage: current ? `${current.coverage} · ${spend.coverageByCurrency[spend.primaryCurrency]?.length ?? 0} complete month(s)` : 'unavailable',
        period: { startDate: spend.window.startDate, endDateExclusive: spend.window.endDateExclusive, timeZone: spend.window.timeZone },
        finance
      };
    }
    const days = widget.periodDays ?? 1;
    const period = { startDate: shiftDate(day.localDate, 1 - days), endDate: day.localDate, timeZone: day.timeZone };
    if (widget.metric === 'weight7' || widget.metric === 'weight28') {
      const result = await getSummary(day.localDate);
      const trend = widget.metric === 'weight7' ? result.weight7 : result.weight28;
      const series = view.schemaVersion === 2 && view.nodes.some(node => node.type === 'trend') && widget.metric === 'weight7'
        ? await Promise.all(Array.from({ length: 7 }, async (_, index) => {
            const date = shiftDate(day.localDate, index - 6);
            const point = await getSummary(date);
            return { localDate: date, value: point.weight7.averageKg, averageKg: point.weight7.averageKg, observedDays: point.weight7.observedDays };
          }))
        : undefined;
      return {
        ...widget, label: `${trend.windowDays}-day weight average`, unit: 'kg',
        value: trend.averageKg, coverage: `${trend.observedDays} of ${trend.windowDays} observed day(s)`,
        period: { ...period, startDate: trend.startDate }, series
      };
    }
    if (widget.metric === 'weightLog') {
      return { ...widget, label: 'Weight log', unit: 'kg', value: null, coverage: 'manual entry', period };
    }
    if (widget.metric === 'foodLog') {
      if (view.schemaVersion === 2 && !view.nodes.some(node => node.type === 'list')) {
        return { ...widget, label: 'Food entry', unit: '', value: null, coverage: '', period };
      }
      const records = await Promise.all(Array.from({ length: days }, (_, index) => {
        const localDate = shiftDate(day.localDate, -index);
        return router.call('food.current-list', { ...day, localDate }, context);
      }));
      return { ...widget, label: 'Food log', unit: '', value: null, coverage: '', period, entries: records.flat() };
    }
    const daily = await Promise.all(Array.from({ length: days }, (_, index) => getSummary(shiftDate(day.localDate, -index))));
    const observed = daily.filter(result => result.nutrition.entryCount > 0 || result.nutrition.completeness === 'confirmed-zero').length;
    const key = widget.metric === 'protein' ? 'proteinG' : 'energyKcal';
    const value = widget.metric === 'meals'
      ? daily.reduce((sum, result) => sum + result.nutrition.entryCount, 0)
      : observed ? round(daily.reduce((sum, result) => sum + (result.nutrition.nutrients?.[key] ?? 0), 0)) : null;
    const names = { energy: 'Logged energy', protein: 'Logged protein', meals: 'Meals logged' };
    return {
      ...widget, label: names[widget.metric], unit: widget.metric === 'energy' ? 'kcal' : widget.metric === 'protein' ? 'g' : 'entries',
      value, coverage: days === 7 ? `${observed} of 7 days with food records · logged total` : observed ? 'Logged intake' : 'No records', period
    };
  }));
  return { widgets };
}
