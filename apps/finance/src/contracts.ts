import { z } from 'zod';
import { timeZone as timeZoneSchema } from '@life-os/health-contracts';
import { financeKind } from './fixtures.js';

export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a calendar month such as 2026-11.');
export const currencySchema = z.string().regex(/^[A-Z]{3}$/, 'Use an ISO 4217 currency code.');

export const rawTransactionSchema = z.strictObject({
  owner: z.string().min(1), sourceId: z.string().min(1), postedAtUTC: z.string().min(1), kind: financeKind,
  category: z.string().nullable(), currency: currencySchema, signedMinorUnits: z.number().int()
});
export const monthWindowSchema = z.strictObject({
  month: monthSchema, timeZone: timeZoneSchema, startDate: z.iso.date(), endDateExclusive: z.iso.date(),
  start: z.string().min(1), endExclusive: z.string().min(1)
});
export const moneySchema = z.strictObject({ currency: currencySchema, minorUnits: z.number().int(), majorUnits: z.number() });
export const categoryRowSchema = z.strictObject({
  category: z.string().min(1), currency: currencySchema, minorUnits: z.number().int(), share: z.number(), sources: z.array(z.string())
});
export const categoryGroupSchema = z.strictObject({
  currency: currencySchema, categories: z.array(categoryRowSchema), totalMinorUnits: z.number().int(), shareTotal: z.number()
});
export const monthRowSchema = z.strictObject({
  month: monthSchema, currency: currencySchema, minorUnits: z.number().int().nullable(),
  coverage: z.enum(['complete', 'unavailable']), note: z.string().nullable()
});
export const comparisonSchema = z.strictObject({
  currency: currencySchema, currentMonth: monthSchema, previousMonth: monthSchema.nullable(),
  currentMinorUnits: z.number().int().nullable(), previousMinorUnits: z.number().int().nullable(),
  absoluteChangeMinorUnits: z.number().int().nullable(), percentChange: z.number().nullable(), percentReason: z.string().nullable(),
  rows: z.array(monthRowSchema)
});
export const drilldownEntrySchema = z.strictObject({
  sourceId: z.string(), postedAtUTC: z.string(), localDate: z.iso.date(), kind: financeKind,
  category: z.string().nullable(), currency: currencySchema, signedMinorUnits: z.number().int(), spendMinorUnits: z.number().int()
});
export const excludedEntrySchema = z.strictObject({
  kind: financeKind, category: z.string().nullable(), currency: currencySchema, minorUnits: z.number().int()
});
export const drilldownSchema = z.strictObject({
  entries: z.array(drilldownEntrySchema), duplicatesSuppressed: z.number().int().nonnegative(), excluded: z.array(excludedEntrySchema)
});
export const coverageSchema = z.record(currencySchema, z.array(monthSchema));
export const portfolioFundSchema = z.strictObject({
  fund: z.string().min(1), valuationINR: z.number(), targetPercent: z.number(),
  allocationPercent: z.number(), allocationGapPercentagePoints: z.number()
});
export const portfolioSchema = z.strictObject({ asOf: z.iso.date(), funds: z.array(portfolioFundSchema) });
export const observationSchema = z.strictObject({
  kind: z.enum(['uncategorized', 'refund']), label: z.string().min(1), minorUnits: z.number().int(),
  currency: currencySchema, sourceIds: z.array(z.string())
});
export const traceEntrySchema = z.strictObject({
  node: z.string().min(1), capability: z.string().min(1), version: z.string().min(1), elapsedMs: z.number().int().nonnegative()
});
export const transactionsReadSchema = z.strictObject({
  owner: z.string().min(1), sourceRevision: z.string().min(1), transactions: z.array(rawTransactionSchema)
});
export const monthlySchema = z.strictObject({
  month: monthSchema, timeZone: timeZoneSchema, window: monthWindowSchema, totalsByCurrency: z.array(moneySchema)
});
export const categoriesSchema = z.strictObject({
  month: monthSchema, timeZone: timeZoneSchema, categoriesByCurrency: z.array(categoryGroupSchema)
});
export const comparisonResultSchema = z.strictObject({
  month: monthSchema, timeZone: timeZoneSchema, comparisons: z.array(comparisonSchema)
});
export const drilldownResultSchema = z.strictObject({
  month: monthSchema, timeZone: timeZoneSchema, entries: z.array(drilldownEntrySchema),
  duplicatesSuppressed: z.number().int().nonnegative(), excluded: z.array(excludedEntrySchema)
});
export const coverageResultSchema = z.strictObject({ owner: z.string().min(1), byCurrency: coverageSchema });
export const portfolioResultSchema = z.strictObject({ owner: z.string().min(1), asOf: z.iso.date(), funds: z.array(portfolioFundSchema) });
export const spendSummarySchema = z.strictObject({
  measure: z.string().min(1), measureVersion: z.string().min(1), owner: z.string().min(1), sourceRevision: z.string().min(1),
  window: monthWindowSchema, primaryCurrency: currencySchema,
  totalsByCurrency: z.array(moneySchema), categoriesByCurrency: z.array(categoryGroupSchema), comparisons: z.array(comparisonSchema),
  drilldown: drilldownSchema, coverageByCurrency: coverageSchema, observations: z.array(observationSchema), budget: z.null(),
  trace: z.array(traceEntrySchema),
  cacheKey: z.string().min(1), cacheHit: z.boolean()
});

const operation = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O, semantics: string) => ({ input, output, contractVersion: 1 as const, semantics });

const monthInput = z.strictObject({ month: monthSchema.optional(), timeZone: timeZoneSchema });
const seriesInput = z.strictObject({ transactions: z.array(rawTransactionSchema).max(10000), month: monthSchema, timeZone: timeZoneSchema });

export const financeContracts = {
  'finance.transactions.read': operation(z.strictObject({}), transactionsReadSchema, 'owner-scoped-synthetic-transactions-v1'),
  'finance.spend.by-month': operation(seriesInput, monthlySchema, 'calendar-month-net-spend-v1'),
  'finance.spend.by-category': operation(seriesInput, categoriesSchema, 'calendar-month-category-net-spend-v1'),
  'finance.spend.compare': operation(seriesInput.extend({ coverageByCurrency: coverageSchema, months: z.number().int().min(2).max(12).optional() }), comparisonResultSchema, 'multi-month-net-spend-comparison-v1'),
  'finance.spend.drilldown': operation(seriesInput, drilldownResultSchema, 'calendar-month-spend-drilldown-v1'),
  'finance.spend.coverage': operation(z.strictObject({}), coverageResultSchema, 'owner-ledger-coverage-v1'),
  'finance.portfolio.snapshot': operation(z.strictObject({}), portfolioResultSchema, 'owner-synthetic-portfolio-snapshot-v1'),
  'finance.spend.summary': operation(monthInput, spendSummarySchema, 'composed-net-spend-summary-with-trace-v1')
} as const;

export type SpendSummary = z.infer<typeof spendSummarySchema>;
