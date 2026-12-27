import type { Pool } from 'pg';
import { localDayOf } from './calendar-sync.js';
import { selectTrackerEntries } from './store-adapter.js';
import { evaluateGoal, listGoals, type GoalRelation, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { listTrackers, trackerContract, type TrackerContract } from './trackers.js';

/**
 * Generic reads shared by the morning brief and the Today screen: active goals with their progress, and tables
 * whose latest entry is old. Code knows a goal, a table, a date field and a count of days. It knows no subject:
 * every name and unit shown is the person's own stored text.
 */

const EPOCH = '1970-01-01T00:00:00.000Z';
const MAX_TABLES_SCANNED = 30;
const dayPattern = /^(\d{4}-\d{2}-\d{2})/;

export type GoalLine = {
  id: string;
  tableName: string;
  label: string;
  target: string;
  actual: number | null;
  relation: GoalRelation | null;
  unit: string;
};

export type StaleTracker = { trackerId: string; trackerName: string; lastDay: string; daysAgo: number };

/** Whole calendar days between two `YYYY-MM-DD` days. Pure. */
export function daysBetween(earlier: string, later: string): number {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000);
}

const COMPARATOR_WORDS: Record<TableGoal['comparator'], string> = { 'at-most': 'at most', 'at-least': 'at least', between: 'between' };
const PERIOD_WORDS: Record<TableGoal['period'], string> = {
  day: 'per day', week: 'per week', month: 'per month', rolling: 'over the last days', 'until-date': 'by the end date', entry: 'per entry'
};

/** The goal's target in words, from its stored comparison, value and period. Pure. */
export function goalTargetText(goal: TableGoal, unit: string): string {
  const unitText = unit ? ` ${unit}` : '';
  const amount = goal.comparator === 'between'
    ? `${goal.value}${unitText} and ${goal.valueHigh ?? goal.value}${unitText}`
    : `${goal.value}${unitText}`;
  const period = goal.period === 'rolling' && goal.windowDays
    ? `over the last ${goal.windowDays} days`
    : goal.period === 'until-date' && goal.endDate
      ? `by ${goal.endDate}`
      : PERIOD_WORDS[goal.period];
  return `${COMPARATOR_WORDS[goal.comparator]} ${amount} ${period}`;
}

/** A goal is still active until its end date has passed. Goals with no end date stay active. */
function stillActive(goal: TableGoal, today: string): boolean {
  return !(goal.period === 'until-date' && goal.endDate && goal.endDate < today);
}

function rowsOf(entries: Array<{ id: string; values: Record<string, unknown>; occurredAt: Date | string }>): TableRow[] {
  return entries.map(entry => ({
    id: entry.id,
    at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
    values: entry.values
  }));
}

/**
 * The person's active goals, each with its target in words and, for a goal on a field, its progress today.
 * A goal on a formula has no progress here: formulas are worked out by the calculation engine, not from rows.
 */
export async function readActiveGoals(pool: Pool, workspace: string, owner: string, today: string): Promise<GoalLine[]> {
  const goals = (await listGoals(pool, workspace, owner)).filter(goal => stillActive(goal, today));
  if (!goals.length) return [];
  const trackers = await listTrackers(pool, workspace, owner);
  const lines: GoalLine[] = [];
  for (const goal of goals) {
    const tracker = trackers.find(item => item.id === goal.table);
    if (!tracker) continue;
    const contract: TrackerContract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
    const field = goal.field ? contract.fields.find(item => item.name === goal.field) : undefined;
    const unit = field?.unit ?? '';
    const label = goal.field ? (field?.label || goal.field) : (goal.formula ?? 'calculation');
    let actual: number | null = null;
    let relation: GoalRelation | null = null;
    if (goal.field) {
      const entries = await selectTrackerEntries(pool, workspace, owner, tracker.name, EPOCH, 1000).catch(() => []);
      try {
        const evaluation = evaluateGoal(contract, rowsOf(entries), goal, today);
        actual = evaluation.actual;
        relation = evaluation.relation;
      } catch { /* A goal that cannot be read today is listed without progress. */ }
    }
    lines.push({ id: goal.id, tableName: tracker.name, label, target: goalTargetText(goal, unit), actual, relation, unit });
  }
  return lines;
}

/** The day a stored row falls on: the time field when it holds a date, else the local day of its stored time. */
function entryDay(values: Record<string, unknown>, timeField: string, occurredAt: Date | string, timeZone: string): string | undefined {
  const raw = values[timeField];
  const match = typeof raw === 'string' ? dayPattern.exec(raw.trim()) : null;
  if (match) return match[1];
  const ms = occurredAt instanceof Date ? occurredAt.getTime() : Date.parse(String(occurredAt));
  return Number.isFinite(ms) ? localDayOf(ms, timeZone) : undefined;
}

/**
 * Tables whose newest entry is at least `days` old, as of `today`. A table with no entries has no latest entry, so it
 * is not listed. Only the newest entry of each table is read.
 */
export async function readStaleTrackers(pool: Pool, workspace: string, owner: string, today: string, timeZone: string, days = 3): Promise<StaleTracker[]> {
  const trackers = (await listTrackers(pool, workspace, owner)).slice(0, MAX_TABLES_SCANNED);
  const stale: StaleTracker[] = [];
  for (const tracker of trackers) {
    const latest = (await selectTrackerEntries(pool, workspace, owner, tracker.name, EPOCH, 1).catch(() => []))[0];
    if (!latest) continue;
    const lastDay = entryDay(latest.values as Record<string, unknown>, tracker.timeField, latest.occurredAt, timeZone);
    if (!lastDay) continue;
    const daysAgo = daysBetween(lastDay, today);
    if (daysAgo >= days) stale.push({ trackerId: tracker.id, trackerName: tracker.name, lastDay, daysAgo });
  }
  return stale.sort((a, b) => b.daysAgo - a.daysAgo);
}
