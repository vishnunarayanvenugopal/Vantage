import type { Pool } from 'pg';
import { z } from 'zod';
import { readHealthGoalsValue } from './store-adapter.js';
import { listGoals, saveGoal } from './table-goals.js';
import { listTrackers } from './trackers.js';

/**
 * Copy the goals a person saved in the older single goal record into goals on one of their tables.
 *
 * The caller names the table and says, as data, which old value becomes a goal on which field.
 * Nothing runs this at startup. A second run changes nothing: a goal that already exists on the
 * same field and period is left alone, whatever its number is now. The old record is not changed.
 */

export const oldGoalMapping = z.strictObject({
  /** The name of the value in the old record. */
  from: z.string().min(1).max(60),
  /** The number field of the table the goal is stored on. */
  field: z.string().min(1).max(40),
  comparator: z.enum(['at-most', 'at-least']),
  period: z.enum(['day', 'week', 'month']).default('day'),
  measure: z.enum(['sum', 'average', 'latest']).optional()
});

export const oldGoalsCopyInput = z.strictObject({
  table: z.string().trim().min(1).max(40),
  goals: z.array(oldGoalMapping).min(1).max(12)
});
export type OldGoalsCopyInput = z.input<typeof oldGoalsCopyInput>;

export type OldGoalsCopyResult = {
  table: string;
  /** Goals stored by this run. */
  copied: Array<{ from: string; field: string; value: number; period: string }>;
  /** Mappings that stored nothing, each with the reason. */
  skipped: Array<{ from: string; field: string; reason: string }>;
};

const numberTypes = new Set<string>(['number', 'count', 'duration', 'money', 'percent', 'rating']);

function oldRecord(value: unknown): Record<string, unknown> {
  let raw = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) as unknown; } catch { return {}; }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

export async function copyOldGoals(pool: Pool, workspace: string, owner: string, input: OldGoalsCopyInput): Promise<OldGoalsCopyResult> {
  const asked = oldGoalsCopyInput.parse(input);
  const table = (await listTrackers(pool, workspace, owner)).find(item => item.name.toLowerCase() === asked.table.toLowerCase());
  if (!table) throw new Error(`No table named ${asked.table}.`);
  const old = oldRecord(await readHealthGoalsValue(pool, workspace, owner));
  const stored = await listGoals(pool, workspace, owner, table.id);
  const result: OldGoalsCopyResult = { table: table.name, copied: [], skipped: [] };
  for (const mapping of asked.goals) {
    const skip = (reason: string) => { result.skipped.push({ from: mapping.from, field: mapping.field, reason }); };
    const value = old[mapping.from];
    if (typeof value !== 'number' || !Number.isFinite(value)) { skip('the old record has no number under that name'); continue; }
    const field = table.fields.find(item => item.name === mapping.field);
    if (!field) { skip(`${table.name} has no field with that name`); continue; }
    if (!numberTypes.has(field.type)) { skip(`${mapping.field} is ${field.type}; a goal needs a number field`); continue; }
    if (stored.some(goal => goal.field === mapping.field && goal.period === mapping.period)) { skip('a goal on that field and period is already stored'); continue; }
    const saved = await saveGoal(pool, {
      workspace, owner, table: table.id, field: mapping.field, comparator: mapping.comparator, value, period: mapping.period,
      ...(mapping.measure ? { measure: mapping.measure } : {}),
      note: 'Copied from the older goal record.'
    });
    stored.push(saved);
    result.copied.push({ from: mapping.from, field: mapping.field, value, period: mapping.period });
  }
  return result;
}
