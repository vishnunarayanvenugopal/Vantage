import { z } from 'zod';
import type { Broker, Context, Manifest, ModuleDefinition } from '@life-os/kernel-contracts';
import { dateInZone, round } from '@life-os/health-contracts';
import { defaultFinanceMonth } from './clock.js';
import type { FinanceRepository } from './fixtures.js';
import type { SpendSummary } from './contracts.js';
import { financeContracts, spendSummarySchema, transactionsReadSchema, drilldownResultSchema, coverageResultSchema, monthlySchema, categoriesSchema, comparisonResultSchema } from './contracts.js';
import { categoryBreakdown, coverageByCurrency, drilldown, monthWindow, monthlyComparison, monthlyTotals } from './transforms.js';

type TraceEntry = SpendSummary['trace'][number];
type ReadResult = z.infer<typeof transactionsReadSchema>;
type MonthlyResult = z.infer<typeof monthlySchema>;
type CategoriesResult = z.infer<typeof categoriesSchema>;
type ComparisonResult = z.infer<typeof comparisonResultSchema>;
type DrilldownResult = z.infer<typeof drilldownResultSchema>;
type CoverageResult = z.infer<typeof coverageResultSchema>;

const summaryRequires = [
  'finance.transactions.read', 'finance.spend.by-month', 'finance.spend.by-category',
  'finance.spend.compare', 'finance.spend.drilldown', 'finance.spend.coverage'
] as const;

function financeManifest(provides: string[]): Manifest {
  return {
    id: 'finance.spend', ownerDomain: 'finance.spend', version: '1.0.0', contractVersion: 1, minKernelContract: 1,
    executionKind: 'trusted-bundled', provides,
    requires: summaryRequires.map(capability => ({ capability, contractVersion: 1 as const, semantics: financeContracts[capability].semantics })),
    dependencies: [], reads: ['finance.transactions.own'], writes: [], networkEgress: [], secrets: [], subprocesses: false,
    maxExecutionMs: 1000, requiredSuites: ['contracts', 'goldens', 'composition', 'negative-scenarios'],
    schemaRange: [1, 1], releasePolicy: 'human-reviewed-local-only',
    rollback: { previousVersion: null, dataStrategy: 'retain-entry-snapshots' }
  };
}

export function financeModule(
  repository: FinanceRepository,
  owner: (context: Context) => string,
  alias: (username: string) => string = username => username
): ModuleDefinition {
  const financeOwner = (context: Context) => alias(owner(context));
  const cache = new Map<string, SpendSummary>();
  const provides = Object.keys(financeContracts);

  async function call<T>(broker: Broker, trace: TraceEntry[], node: string, capability: string, value: unknown): Promise<T> {
    const started = performance.now();
    const result = await broker.call(capability, value);
    trace.push({ node, capability, version: '1.0.0', elapsedMs: Math.max(0, Math.round(performance.now() - started)) });
    return result as T;
  }

  return {
    manifest: financeManifest(provides),
    handlers: {
      async 'finance.transactions.read'(input, context) {
        financeContracts['finance.transactions.read'].input.parse(input);
        const scopedOwner = financeOwner(context);
        return { owner: scopedOwner, sourceRevision: repository.revision, transactions: repository.transactions(scopedOwner).map(transaction => ({ ...transaction })) };
      },
      async 'finance.spend.by-month'(input) {
        const parsed = financeContracts['finance.spend.by-month'].input.parse(input);
        return { month: parsed.month, timeZone: parsed.timeZone, window: monthWindow(parsed.month, parsed.timeZone), totalsByCurrency: monthlyTotals(parsed.transactions, parsed.month, parsed.timeZone) };
      },
      async 'finance.spend.by-category'(input) {
        const parsed = financeContracts['finance.spend.by-category'].input.parse(input);
        return { month: parsed.month, timeZone: parsed.timeZone, categoriesByCurrency: categoryBreakdown(parsed.transactions, parsed.month, parsed.timeZone) };
      },
      async 'finance.spend.compare'(input) {
        const parsed = financeContracts['finance.spend.compare'].input.parse(input);
        return { month: parsed.month, timeZone: parsed.timeZone, comparisons: monthlyComparison(parsed.transactions, parsed.coverageByCurrency, parsed.month, parsed.timeZone, parsed.months ?? 3) };
      },
      async 'finance.spend.drilldown'(input) {
        const parsed = financeContracts['finance.spend.drilldown'].input.parse(input);
        return { month: parsed.month, timeZone: parsed.timeZone, ...drilldown(parsed.transactions, parsed.month, parsed.timeZone) };
      },
      async 'finance.spend.coverage'(input, context) {
        financeContracts['finance.spend.coverage'].input.parse(input);
        const scopedOwner = financeOwner(context);
        return { owner: scopedOwner, byCurrency: coverageByCurrency(repository.coverage(scopedOwner)) };
      },
      async 'finance.portfolio.snapshot'(input, context) {
        financeContracts['finance.portfolio.snapshot'].input.parse(input);
        const scopedOwner = financeOwner(context);
        const rows = repository.portfolio(scopedOwner);
        const total = rows.reduce((sum, row) => sum + row.valuationINR, 0);
        const funds = rows.map(row => {
          const allocationPercent = total ? round(row.valuationINR / total * 100) : 0;
          return { fund: row.syntheticFund, valuationINR: row.valuationINR, targetPercent: row.targetPercent, allocationPercent, allocationGapPercentagePoints: round(allocationPercent - row.targetPercent) };
        });
        return { owner: scopedOwner, asOf: rows[0]?.asOf ?? dateInZone(repository.clock, repository.zone), funds };
      },
      async 'finance.spend.summary'(input, context, broker) {
        const parsed = financeContracts['finance.spend.summary'].input.parse(input);
        const month = parsed.month ?? defaultFinanceMonth(repository.clock, parsed.timeZone);
        const cacheKey = `${financeOwner(context)}|${month}|${parsed.timeZone}|${repository.revision}`;
        const cached = cache.get(cacheKey);
        if (cached) return spendSummarySchema.parse({ ...cached, cacheHit: true });
        const trace: TraceEntry[] = [];
        const read = await call<ReadResult>(broker, trace, 'read', 'finance.transactions.read', {});
        const coverage = await call<CoverageResult>(broker, trace, 'coverage', 'finance.spend.coverage', {});
        const monthly = await call<MonthlyResult>(broker, trace, 'by-month', 'finance.spend.by-month', { transactions: read.transactions, month, timeZone: parsed.timeZone });
        const categories = await call<CategoriesResult>(broker, trace, 'by-category', 'finance.spend.by-category', { transactions: read.transactions, month, timeZone: parsed.timeZone });
        const comparison = await call<ComparisonResult>(broker, trace, 'compare', 'finance.spend.compare', { transactions: read.transactions, coverageByCurrency: coverage.byCurrency, month, timeZone: parsed.timeZone, months: 3 });
        const detail = await call<DrilldownResult>(broker, trace, 'drilldown', 'finance.spend.drilldown', { transactions: read.transactions, month, timeZone: parsed.timeZone });
        const primaryCurrency = monthly.totalsByCurrency[0]?.currency ?? read.transactions[0]?.currency ?? 'INR';
        const primaryCategories = categories.categoriesByCurrency.find(group => group.currency === primaryCurrency);
        const uncategorized = primaryCategories?.categories.find(category => category.category === 'Uncategorized');
        const refund = detail.entries.find(entry => entry.kind === 'refund' && entry.category === 'Food');
        const observations = [
          ...(uncategorized ? [{ kind: 'uncategorized' as const, label: 'Uncategorized spend', minorUnits: uncategorized.minorUnits, currency: primaryCurrency, sourceIds: uncategorized.sources }] : []),
          ...(refund ? [{ kind: 'refund' as const, label: 'Food refund', minorUnits: Math.abs(refund.spendMinorUnits), currency: primaryCurrency, sourceIds: [refund.sourceId] }] : [])
        ];
        const summary: SpendSummary = {
          measure: 'finance.spend.net-recorded', measureVersion: '1.0.0', owner: read.owner, sourceRevision: read.sourceRevision,
          window: monthly.window, primaryCurrency, totalsByCurrency: monthly.totalsByCurrency, categoriesByCurrency: categories.categoriesByCurrency,
          comparisons: comparison.comparisons,
          drilldown: { entries: detail.entries, duplicatesSuppressed: detail.duplicatesSuppressed, excluded: detail.excluded },
          coverageByCurrency: coverage.byCurrency, observations, budget: null,
          trace, cacheKey, cacheHit: false
        };
        cache.set(cacheKey, summary);
        return spendSummarySchema.parse(summary);
      }
    }
  };
}
