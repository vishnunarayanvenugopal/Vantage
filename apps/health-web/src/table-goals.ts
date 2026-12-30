import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { runTableQuery, type TableRow } from './table-query.js';
import type { TrackerContract } from './trackers.js';

const comparisons = ['equals', 'not-equals', 'contains', 'greater', 'less', 'between', 'in', 'missing'] as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const goalFilter = z.strictObject({
  field: z.string().min(1).max(40),
  comparison: z.enum(comparisons),
  value: z.unknown().optional(),
  valueTo: z.unknown().optional()
});

export const tableGoal = z.strictObject({
  id: z.string().uuid(),
  workspace: z.string().min(1),
  owner: z.string().min(1),
  table: z.string().uuid(),
  field: z.string().min(1).max(40).optional(),
  formula: z.string().min(1).max(40).optional(),
  filter: z.array(goalFilter).max(12).optional(),
  groupBy: z.string().min(1).max(40).optional(),
  comparator: z.enum(['at-most', 'at-least', 'between']),
  value: z.number().finite(),
  valueHigh: z.number().finite().optional(),
  period: z.enum(['day', 'week', 'month', 'rolling', 'until-date', 'entry']),
  windowDays: z.number().int().min(1).max(366).optional(),
  endDate: day.optional(),
  measure: z.enum(['sum', 'average', 'latest']).optional(),
  note: z.string().max(500).optional(),
  createdAt: z.string().min(1),
  /** Where a resolved goal came from (see resolveEffectiveGoals). Set in memory only; never written to the store. */
  source: z.enum(['goal', 'limit']).optional()
}).superRefine((goal, ctx) => {
  if (!goal.field && !goal.formula) ctx.addIssue({ code: 'custom', message: 'a goal needs a field or a formula id' });
  if (goal.field && goal.formula) ctx.addIssue({ code: 'custom', message: 'a goal names a field or a formula id, not both' });
  if (goal.comparator === 'between' && goal.valueHigh === undefined) {
    ctx.addIssue({ code: 'custom', message: 'between needs a high value' });
  }
  if (goal.valueHigh !== undefined && goal.valueHigh < goal.value) {
    ctx.addIssue({ code: 'custom', message: 'the high value is below the low value' });
  }
  if (goal.period === 'rolling' && goal.windowDays === undefined) {
    ctx.addIssue({ code: 'custom', message: 'rolling needs a number of days' });
  }
  if (goal.period === 'until-date' && !goal.endDate) {
    ctx.addIssue({ code: 'custom', message: 'until-date needs an end date' });
  }
});
export type TableGoal = z.infer<typeof tableGoal>;

export type GoalRelation = 'under' | 'met' | 'over' | 'inside' | 'outside';

export type GoalGroupResult = {
  group: unknown;
  actual: number | null;
  target: number;
  relation: GoalRelation;
  remaining: number | null;
};

export type GoalEvaluation = {
  actual: number | null;
  target: number;
  relation: GoalRelation;
  remaining: number | null;
  pacePerDay?: number;
  neededPerDay?: number;
  projected?: number;
  byGroup?: GoalGroupResult[];
  note?: string;
};

const averageNote = 'Average uses days that have a number. A day with no row is left out, not counted as zero.';

function shiftDate(dayText: string, days: number): string {
  const date = new Date(`${dayText}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function daysFrom(start: string, end: string): number {
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

function weekStart(dayText: string): string {
  const date = new Date(`${dayText}T00:00:00Z`);
  const dayOfWeek = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - dayOfWeek + 1);
  return date.toISOString().slice(0, 10);
}

function monthEnd(dayText: string): string {
  const [year, month] = dayText.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${dayText.slice(0, 7)}-${String(last).padStart(2, '0')}`;
}

function windowFor(goal: TableGoal, today: string): { from?: string; to?: string; elapsed?: number; daysLeft?: number; daysInMonth?: number; dayOfMonth?: number } {
  if (goal.period === 'entry') return {};
  if (goal.period === 'day') return { from: today, to: today, elapsed: 1 };
  if (goal.period === 'week') {
    const start = weekStart(today);
    const end = shiftDate(start, 6);
    const to = today < end ? today : end;
    return { from: start, to, elapsed: daysFrom(start, to) + 1 };
  }
  if (goal.period === 'month') {
    const start = `${today.slice(0, 7)}-01`;
    const end = monthEnd(today);
    const to = today < end ? today : end;
    const dayOfMonth = Number(today.slice(8, 10));
    const daysInMonth = Number(end.slice(8, 10));
    return { from: start, to, elapsed: dayOfMonth, dayOfMonth, daysInMonth };
  }
  if (goal.period === 'rolling') {
    const span = goal.windowDays ?? 1;
    const start = shiftDate(today, -(span - 1));
    return { from: start, to: today, elapsed: span };
  }
  const end = goal.endDate ?? today;
  const to = today < end ? today : end;
  const daysLeft = today <= end ? daysFrom(today, end) + 1 : 0;
  return { to, daysLeft };
}

function measureName(goal: TableGoal): 'sum' | 'average' | 'latest' {
  if (goal.period === 'entry') return 'latest';
  return goal.measure ?? 'sum';
}

function relationOf(actual: number | null, goal: TableGoal): GoalRelation {
  if (goal.comparator === 'between') {
    if (actual === null || goal.valueHigh === undefined) return 'outside';
    return actual >= goal.value && actual <= goal.valueHigh ? 'inside' : 'outside';
  }
  if (actual === null) return 'under';
  if (actual === goal.value) return 'met';
  return actual > goal.value ? 'over' : 'under';
}

function plainNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 100) / 100);
}

/**
 * The engine's own verdict on one worked-out value against a goal, as one plain sentence. The chat model quotes
 * this rather than judging the colour itself. Only comparators and numbers are used; no subject is known here.
 */
export function goalStatusLine(value: number, goal: Pick<TableGoal, 'comparator' | 'value' | 'valueHigh'>, unit = ''): string {
  const suffix = unit ? ` ${unit}` : '';
  const shown = `${plainNumber(value)}${suffix}`;
  if (goal.comparator === 'between') {
    const high = goal.valueHigh ?? goal.value;
    const range = `${plainNumber(goal.value)}–${plainNumber(high)}${suffix}`;
    if (value > high) return `${shown} is outside ${range} (above by ${plainNumber(value - high)}${suffix})`;
    if (value < goal.value) return `${shown} is outside ${range} (below by ${plainNumber(goal.value - value)}${suffix})`;
    return `${shown} is inside ${range}`;
  }
  if (goal.comparator === 'at-least') {
    if (value >= goal.value) return `${shown} meets the goal of at least ${plainNumber(goal.value)}${suffix}`;
    return `${shown} is below the goal of at least ${plainNumber(goal.value)}${suffix} (short by ${plainNumber(goal.value - value)}${suffix})`;
  }
  if (value <= goal.value) return `${shown} is within the limit of at most ${plainNumber(goal.value)}${suffix}`;
  return `${shown} is over the limit of at most ${plainNumber(goal.value)}${suffix} (over by ${plainNumber(value - goal.value)}${suffix})`;
}

/** True when the value stands on the good side of the goal, using the same comparator rules as table goals. */
export function goalSatisfied(relation: GoalRelation, comparator: TableGoal['comparator']): boolean {
  if (comparator === 'between') return relation === 'inside';
  if (comparator === 'at-least') return relation === 'met' || relation === 'over';
  return relation === 'met' || relation === 'under';
}

function remainingOf(actual: number | null, goal: TableGoal): number | null {
  if (actual === null) return null;
  if (goal.comparator === 'between') {
    if (goal.valueHigh === undefined) return null;
    if (actual < goal.value) return goal.value - actual;
    if (actual > goal.valueHigh) return goal.valueHigh - actual;
    return 0;
  }
  return goal.value - actual;
}

function readActual(row: Record<string, unknown> | undefined, measure: string, field: string): number | null {
  if (!row) return null;
  const value = row[`${measure}_${field}`];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Read a saved per-field limit as a goal body. Identity is filled by the caller before saving. */
export function limitsAsGoals(contract: TrackerContract): Array<Omit<TableGoal, 'id' | 'workspace' | 'owner' | 'table' | 'createdAt'>> {
  const goals: Array<Omit<TableGoal, 'id' | 'workspace' | 'owner' | 'table' | 'createdAt'>> = [];
  for (const field of contract.fields) {
    if (!field.limit) continue;
    const entry = field.limit.period === 'entry';
    goals.push({
      field: field.name,
      comparator: field.limit.direction,
      value: field.limit.value,
      period: entry ? 'entry' : field.limit.period,
      measure: entry ? 'latest' : 'sum',
      ...(entry ? { note: 'Taken from the limit on each entry.' } : {})
    });
  }
  return goals;
}

export type GoalProvenance = NonNullable<TableGoal['source']>;

/** A goal as the readers use it, tagged with where it came from. Limits carry no id, table or creation time. */
export type EffectiveGoal = Partial<TableGoal> & Pick<TableGoal, 'comparator' | 'value' | 'period'> & { source: GoalProvenance };

function goalIdentityKey(goal: Partial<TableGoal>): string {
  const filterKey = goal.filter?.length ? JSON.stringify(goal.filter) : '';
  return `${goal.field ?? ''}|${goal.formula ?? ''}|${goal.period ?? ''}|${goal.groupBy ?? ''}|${filterKey}`;
}

/**
 * The one list of goals a table's readers use: stored goals, plus each field limit that no stored goal already covers.
 * A stored goal with the same field, formula, period, group and filter wins over the limit, so a limit that was
 * replaced by a goal never reappears. Stored goals come back in their stored order.
 */
export function resolveEffectiveGoals(storedGoals: readonly TableGoal[], contract: TrackerContract): EffectiveGoal[] {
  const resolved: EffectiveGoal[] = storedGoals.map(goal => ({ ...goal, source: 'goal' as const }));
  const covered = new Set(resolved.map(goalIdentityKey));
  for (const limit of limitsAsGoals(contract)) {
    if (covered.has(goalIdentityKey(limit))) continue;
    resolved.push({ ...limit, source: 'limit' });
  }
  return resolved;
}

export function evaluateGoal(contract: TrackerContract, rows: TableRow[], goal: TableGoal, today: string): GoalEvaluation {
  const parsed = tableGoal.parse(goal);
  if (!day.safeParse(today).success) throw new Error('today must be a calendar date');
  if (!parsed.field) throw new Error('A formula goal is evaluated by the formula library, not from table rows.');
  const field = parsed.field;
  const measure = measureName(parsed);
  const window = windowFor(parsed, today);
  const where = parsed.filter;
  const requestBase = {
    table: contract.name,
    ...(where ? { where } : {}),
    ...(window.from ? { from: window.from } : {}),
    ...(window.to ? { to: window.to } : {}),
    measures: [{ name: measure, field }]
  };
  const overall = runTableQuery(contract, rows, requestBase);
  let actual = readActual(overall.rows[0], measure, field);
  if (actual === null && measure === 'sum') actual = 0;
  const notes: string[] = [];
  if (parsed.note) notes.push(parsed.note);
  if (measure === 'average') {
    notes.push(actual === null ? 'No days with a number, so there is no average. A missing day is not treated as zero.' : averageNote);
  }
  if (parsed.period === 'until-date' && window.daysLeft === 0) notes.push('The end date is already past.');
  const result: GoalEvaluation = {
    actual,
    target: parsed.value,
    relation: relationOf(actual, parsed),
    remaining: remainingOf(actual, parsed)
  };
  if (measure === 'sum' && window.elapsed && window.elapsed > 0 && actual !== null) {
    result.pacePerDay = actual / window.elapsed;
  }
  if (parsed.period === 'until-date' && window.daysLeft && window.daysLeft > 0 && result.remaining !== null) {
    result.neededPerDay = result.remaining / window.daysLeft;
  }
  if (parsed.period === 'month' && measure === 'sum' && actual !== null && window.dayOfMonth && window.daysInMonth) {
    result.projected = (actual / window.dayOfMonth) * window.daysInMonth;
  }
  if (parsed.groupBy) {
    const grouped = runTableQuery(contract, rows, {
      ...requestBase,
      groupBy: [{ field: parsed.groupBy }]
    });
    result.byGroup = grouped.rows.map(row => {
      let groupActual = readActual(row, measure, field);
      if (groupActual === null && measure === 'sum') groupActual = 0;
      return {
        group: row[parsed.groupBy as string],
        actual: groupActual,
        target: parsed.value,
        relation: relationOf(groupActual, parsed),
        remaining: remainingOf(groupActual, parsed)
      };
    });
  }
  if (notes.length) result.note = notes.join(' ');
  return result;
}

function asIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function asDay(value: unknown): string {
  if (value instanceof Date) {
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const date = String(value.getDate()).padStart(2, '0');
    return `${value.getFullYear()}-${month}-${date}`;
  }
  return String(value).slice(0, 10);
}

function asFilter(value: unknown): TableGoal['filter'] {
  if (value == null) return undefined;
  const parsed = z.array(goalFilter).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function rowToGoal(row: Record<string, unknown>): TableGoal {
  return tableGoal.parse({
    id: String(row.id),
    workspace: String(row.workspace),
    owner: String(row.owner),
    table: String(row.tracker_id),
    ...(row.field ? { field: String(row.field) } : {}),
    ...(row.formula ? { formula: String(row.formula) } : {}),
    ...(asFilter(row.filter) ? { filter: asFilter(row.filter) } : {}),
    ...(row.group_by ? { groupBy: String(row.group_by) } : {}),
    comparator: row.comparator,
    value: Number(row.value),
    ...(row.value_high !== null && row.value_high !== undefined ? { valueHigh: Number(row.value_high) } : {}),
    period: row.period,
    ...(row.window_days !== null && row.window_days !== undefined ? { windowDays: Number(row.window_days) } : {}),
    ...(row.end_date ? { endDate: asDay(row.end_date) } : {}),
    ...(row.measure ? { measure: row.measure } : {}),
    ...(row.note ? { note: String(row.note) } : {}),
    createdAt: asIso(row.created_at)
  });
}

export async function saveGoal(pool: Pool, goal: unknown): Promise<TableGoal> {
  const parsed = tableGoal.parse({ ...(goal as object), id: (goal as { id?: string }).id ?? randomUUID(), createdAt: (goal as { createdAt?: string }).createdAt ?? new Date().toISOString() });
  await pool.query(
    `INSERT INTO table_goals
      (id, workspace, owner, tracker_id, field, formula, filter, group_by, comparator, value, value_high, period, window_days, end_date, measure, note, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      parsed.id, parsed.workspace, parsed.owner, parsed.table,
      parsed.field ?? null, parsed.formula ?? null,
      parsed.filter ? JSON.stringify(parsed.filter) : null,
      parsed.groupBy ?? null, parsed.comparator, parsed.value, parsed.valueHigh ?? null,
      parsed.period, parsed.windowDays ?? null, parsed.endDate ?? null,
      parsed.measure ?? null, parsed.note ?? null, parsed.createdAt
    ]
  );
  return parsed;
}

function dedupeGoalsByTarget(goals: TableGoal[]): TableGoal[] {
  const byKey = new Map<string, TableGoal>();
  for (const goal of goals) {
    const subject = (goal.field ?? goal.formula ?? goal.id).toLowerCase();
    const filterKey = goal.filter?.length ? JSON.stringify(goal.filter) : '';
    const key = `${goal.table}:${subject}:${goal.period}:${goal.groupBy ?? ''}:${filterKey}`;
    // Goals arrive ordered by created_at ASC, so later entries supersede older versions for the same target.
    byKey.set(key, goal);
  }
  return [...byKey.values()];
}

export async function listGoals(pool: Pool, workspace: string, owner: string, trackerId?: string): Promise<TableGoal[]> {
  const contractsResult = await pool
    .query<{ id: unknown; name: unknown; version?: unknown }>(
      `SELECT id, name, version FROM tracker_contracts
       WHERE workspace=$1 AND owner=$2
       ORDER BY version DESC`,
      [workspace, owner]
    )
    .catch(() => ({ rows: [] as Array<{ id: unknown; name: unknown; version?: unknown }> }));

  const orderedContracts = [...contractsResult.rows].sort(
    (left, right) => Number(right.version ?? 0) - Number(left.version ?? 0)
  );
  const latestIdByLowerName = new Map<string, string>();
  const idsByLowerName = new Map<string, Set<string>>();
  const lowerNameById = new Map<string, string>();

  for (const row of orderedContracts) {
    if (!row.id || !row.name) continue;
    const id = String(row.id);
    const lower = String(row.name).toLowerCase();
    lowerNameById.set(id, lower);
    if (!latestIdByLowerName.has(lower)) latestIdByLowerName.set(lower, id);
    const family = idsByLowerName.get(lower) ?? new Set<string>();
    family.add(id);
    idsByLowerName.set(lower, family);
  }

  if (trackerId) {
    const targetLower = lowerNameById.get(trackerId);
    const familyIds = targetLower ? [...(idsByLowerName.get(targetLower) ?? [trackerId])] : [trackerId];
    const latestId = targetLower ? (latestIdByLowerName.get(targetLower) ?? trackerId) : trackerId;
    const { rows } = await pool.query(
      `SELECT * FROM table_goals
       WHERE workspace=$1 AND owner=$2 AND (
         tracker_id = ANY($3::uuid[])
         OR tracker_id IN (
           SELECT c2.id FROM tracker_contracts c1
           JOIN tracker_contracts c2
             ON c2.workspace = c1.workspace AND c2.owner = c1.owner AND lower(c2.name) = lower(c1.name)
           WHERE c1.id = $4 AND c1.workspace = $1 AND c1.owner = $2
         )
       )
       ORDER BY created_at ASC, id ASC`,
      [workspace, owner, familyIds, trackerId]
    );
    return dedupeGoalsByTarget(rows.map(row => rowToGoal({ ...row, tracker_id: latestId })));
  }

  const { rows } = await pool.query(
    `SELECT * FROM table_goals
     WHERE workspace=$1 AND owner=$2
     ORDER BY created_at ASC, id ASC`,
    [workspace, owner]
  );
  return dedupeGoalsByTarget(rows.map(row => {
    const rawId = String(row.tracker_id);
    const lower = lowerNameById.get(rawId);
    const normalizedId = lower ? (latestIdByLowerName.get(lower) ?? rawId) : rawId;
    return rowToGoal({ ...row, tracker_id: normalizedId });
  }));
}

export async function removeGoal(pool: Pool, workspace: string, owner: string, id: string): Promise<void> {
  const removed = await pool.query(
    'DELETE FROM table_goals WHERE workspace=$1 AND owner=$2 AND id=$3',
    [workspace, owner, id]
  );
  if (!removed.rowCount) throw new Error('no goal with that id');
}
