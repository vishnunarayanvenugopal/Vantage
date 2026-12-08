import { z } from 'zod';
import { contracts as legacy, foodEntry, dayQuery, occurredAt, timeZone, nutrients, reference } from './index.js';
export const currentEntry = foodEntry.extend({ revision: z.number().int().positive(), deleted: z.boolean() });
const key = z.string().min(1).max(100);
const text = z.string().trim().min(1).max(200);
export const dailyContext = z.strictObject({ mode: z.enum(['normal', 'busy', 'travel', 'recovery']), completeness: z.enum(['partial', 'complete', 'confirmed-zero', 'skipped']), note: z.string().max(300) });
export const goals = z.strictObject({ energyKcal: z.number().finite().positive().max(10000), proteinG: z.number().finite().positive().max(1000) });
export const template = z.strictObject({ name: z.string().trim().min(1).max(40), items: z.array(text).min(1).max(10) });
const op = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O, semantics: string) => ({ input, output, semantics, contractVersion: 1 as const });
export const contracts = {
    ...legacy,
    'food.catalog': op(z.strictObject({}),z.array(reference.extend({aliases:z.array(z.string())})),'illustrative-food-library-v1'),
    'food.current-list': op(dayQuery, z.array(currentEntry), 'current-nondeleted-entry-snapshots-v1'),
    'food.history': op(z.union([z.strictObject({ entryId: z.string().min(1).max(300) }), dayQuery]), z.array(currentEntry), 'immutable-entry-history-v1'),
    'food.revise': op(z.strictObject({ entryId: z.string().min(1).max(300), expectedRevision: z.number().int().positive(), action: z.enum(['replace', 'delete']), text: text.optional(), idempotencyKey: key }), currentEntry, 'optimistic-entry-revision-v1'),
    'food.save-template': op(template.extend({ idempotencyKey: key }), template.extend({ version: z.number().int().positive() }), 'immutable-usual-meal-v1'),
    'food.list-templates': op(z.strictObject({}), z.array(template.extend({ version: z.number().int().positive() })), 'latest-workspace-usual-meals-v1'),
    'food.log-template': op(z.strictObject({ name: template.shape.name, version: z.number().int().positive(), occurredAt, timeZone, idempotencyKey: key }), z.array(currentEntry), 'atomic-usual-meal-log-v1'),
    'context.set': op(dayQuery.extend({ value: dailyContext }), dailyContext, 'workspace-day-context-v1'),
    'context.get': op(dayQuery, dailyContext.nullable(), 'workspace-day-context-v1'),
    'goals.set': op(z.strictObject({ value: goals }), goals, 'workspace-explicit-targets-v1'),
    'goals.get': op(z.strictObject({}), goals.nullable(), 'workspace-explicit-targets-v1'),
    'nutrition.summarize-current': op(dayQuery.extend({ entries: z.array(currentEntry) }), legacy['nutrition.summarize'].output, 'current-recorded-intake-v1'),
    'dashboard.current-summary': op(dayQuery, legacy['dashboard.summary'].output.extend({ nutrition: legacy['nutrition.summarize'].output.extend({ completeness: z.enum(['missing', 'partial', 'complete', 'confirmed-zero', 'skipped']) }), context: dailyContext.nullable(), goals: goals.nullable(), contextConflict: z.boolean() }), 'current-health-summary-v1')
};
export const currentNutrients = nutrients;
