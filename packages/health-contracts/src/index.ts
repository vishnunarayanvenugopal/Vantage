import { z } from 'zod';
import type { Contracts, Manifest } from '@life-os/kernel-contracts';

export const localDate = z.iso.date();
export const timeZone = z.string().refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return value.includes('/') || value === 'UTC'; } catch { return false; } }, 'invalid IANA time zone');
export const occurredAt = z.iso.datetime({ offset: true });
const positive = z.number().finite().positive().max(100000);
const nonnegative = z.number().finite().nonnegative().max(1000000);
export const nutrients = z.strictObject({ energyKcal: nonnegative, proteinG: nonnegative, fatG: nonnegative, carbsG: nonnegative });
export const unit = z.enum(['g', 'ml', 'count']);
export const preparation = z.enum(['raw', 'cooked', 'not-applicable']);
export const reference = z.strictObject({
  id: z.string().min(1), version: z.string().min(1), name: z.string().min(1),
  amount: positive, unit, preparation,
  nutrients, provenance: z.literal('illustrative-synthetic-fixture'), estimated: z.literal(true)
});
export const quantity = z.strictObject({ amount: positive, unit, preparation });
export const snapshot = z.strictObject({ reference, quantity, nutrients }).superRefine((value, ctx) => {
  if (value.reference.unit !== value.quantity.unit || value.reference.preparation !== value.quantity.preparation)
    ctx.addIssue({ code: 'custom', message: 'unit/preparation mismatch' });
});
export const foodEntry = z.strictObject({
  id: z.string().min(1), occurredAt, timeZone, localDate, snapshot,
  idempotencyKey: z.string().min(1), revision: z.literal(1)
});
export const weightMeasurement = z.strictObject({
  id: z.string().min(1), occurredAt, timeZone, localDate, weightKg: z.number().finite().positive().max(1000),
  idempotencyKey: z.string().min(1), source: z.literal('synthetic-manual')
});
export const dayQuery = z.strictObject({ localDate, timeZone });
export const nutritionSummary = z.strictObject({
  localDate, nutrients: nutrients.nullable(), entryCount: z.number().int().nonnegative(),
  completeness: z.enum(['missing', 'partial']), estimated: z.boolean(),
  provenance: z.array(z.literal('illustrative-synthetic-fixture'))
});
export const trend = z.strictObject({
  windowDays: z.union([z.literal(7), z.literal(28)]), startDate: localDate, endDate: localDate,
  averageKg: positive.nullable(), observedDays: z.number().int().nonnegative(),
  missingDays: z.number().int().nonnegative(), measurementCount: z.number().int().nonnegative(),
  aggregation: z.literal('mean-of-observed-daily-means')
});
export const dailyObservation = z.strictObject({
  localDate,
  weightKg: z.number().finite().positive().max(1000).nullable(),
  observed: z.boolean(),
  measurementCount: z.number().int().nonnegative()
});
export const dailyObservations = z.array(dailyObservation);
const operation = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O, semantics: string) => ({ input, output, contractVersion: 1 as const, semantics });
export const contracts = {
  'nutrition.calculate': operation(z.strictObject({ reference, quantity }), snapshot, 'reference-scaled-snapshot-v1'),
  'nutrition.summarize': operation(z.strictObject({ localDate, timeZone, entries: z.array(foodEntry) }), nutritionSummary, 'recorded-intake-not-complete-day-v1'),
  'food.create': operation(z.strictObject({ text: z.string().trim().min(1).max(200), occurredAt, timeZone, idempotencyKey: z.string().min(1).max(100) }), foodEntry, 'entry-snapshot-v1'),
  'food.list': operation(dayQuery, z.array(foodEntry), 'workspace-day-entry-snapshots-v1'),
  'weight.add': operation(z.strictObject({ occurredAt, timeZone, weightKg: z.number().finite().positive().max(1000), idempotencyKey: z.string().min(1).max(100) }), weightMeasurement, 'workspace-weight-measurement-v1'),
  'weight.trend': operation(dayQuery.extend({ windowDays: z.union([z.literal(7), z.literal(28)]) }), trend, 'calendar-window-daily-means-v1'),
  'weight.daily-observations': operation(dayQuery.extend({ days: z.number().int().min(2).max(31) }), dailyObservations, 'owner-scoped-raw-weight-daily-observations-v1'),
  'dashboard.summary': operation(dayQuery, z.strictObject({ localDate, timeZone, nutrition: nutritionSummary, weight7: trend, weight28: trend }), 'daily-health-summary-v1')
} satisfies Contracts;
export type FoodEntry = z.infer<typeof foodEntry>;
export type WeightMeasurement = z.infer<typeof weightMeasurement>;
export type FoodReference = z.infer<typeof reference>;
export type Snapshot = z.infer<typeof snapshot>;
export type Trend = z.infer<typeof trend>;
export function dateInZone(instant: string, zone: string): string {
  occurredAt.parse(instant); timeZone.parse(zone);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(instant));
  const part = (type: string) => parts.find(p => p.type === type)!.value;
  return localDate.parse(`${part('year')}-${part('month')}-${part('day')}`);
}
export function shiftDate(date: string, days: number): string {
  localDate.parse(date);
  const value = new Date(`${date}T00:00:00Z`); value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
export function round(value: number): number { return Math.round((value + Number.EPSILON) * 100) / 100; }
export function requirement(capability: keyof typeof contracts) {
  return { capability, contractVersion: 1 as const, semantics: contracts[capability].semantics };
}
export function moduleManifest(id: string, provides: string[], requires: (keyof typeof contracts)[], dependencies: Manifest['dependencies'], reads: string[], writes: string[], version = '1.0.0'): Manifest {
  return {
    id, ownerDomain: id, version, contractVersion: 1, minKernelContract: 1, executionKind: 'trusted-bundled',
    provides, requires: requires.map(requirement), dependencies, reads, writes,
    networkEgress: [], secrets: [], subprocesses: false, maxExecutionMs: 1000,
    requiredSuites: ['contracts', 'goldens', 'composition', 'negative-scenarios'], schemaRange: [1, 1],
    releasePolicy: 'human-reviewed-local-only',
    rollback: { previousVersion: version === '1.1.0' ? '1.0.0' : null, dataStrategy: 'retain-entry-snapshots' }
  };
}
