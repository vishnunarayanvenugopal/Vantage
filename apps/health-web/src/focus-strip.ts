import type { Pool } from 'pg';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import {
  runCalculation,
  type Calculation,
  type CalculationInput,
  type SourceRow
} from './calculation-run.js';
import { profileValueMap, readProfile } from './profile-read.js';
import {
  evaluateGoal,
  goalSatisfied,
  listGoals,
  resolveEffectiveGoals,
  tableGoal,
  type GoalRelation,
  type TableGoal
} from './table-goals.js';
import { normalizeCalendarDay, type TableRow } from './table-query.js';
import { emptyTableSettings, readTableSettings, type SettingsCalculation, type TableSettings } from './table-settings.js';
import { listEntries, listTrackers, trackerContract } from './trackers.js';

/**
 * Deterministic Today's Focus Strip derived strictly from stored table contracts,
 * stored goals/limits, stored calculations, and stored rows. Zero subject words or English word lists.
 */

export type FocusStripPeriod = 'day' | 'week' | 'month' | 'rolling' | 'until-date';

export type FocusStripItem = {
  id: string;
  table: string;
  label: string;
  unit: string;
  comparator: 'at-most' | 'at-least' | 'between';
  period: FocusStripPeriod;
  actual: number;
  target: number;
  upperTarget?: number | undefined;
  remaining: number;
  satisfied: boolean;
  endDate?: string | undefined;
};

const PLACEHOLDER_UUID = '00000000-0000-4000-8000-000000000009';
const SUPPORTED_PERIODS = new Set<string>(['day', 'week', 'month', 'rolling', 'until-date']);

function round2(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

function isSupportedPeriod(period: string): period is FocusStripPeriod {
  return SUPPORTED_PERIODS.has(period);
}

function toRunnableCalculation(stored: SettingsCalculation): Calculation {
  const inputs: Record<string, CalculationInput> = {};
  for (const [name, input] of Object.entries(stored.inputs)) {
    if ('table' in input) {
      inputs[name] = {
        table: input.table,
        field: input.field,
        aggregate: input.aggregate,
        period: input.period,
        ...(input.last !== undefined ? { last: input.last } : {}),
        ...(input.min !== undefined ? { min: input.min } : {}),
        ...(input.ago !== undefined ? { ago: input.ago } : {})
      };
    } else if ('profile' in input) {
      inputs[name] = { profile: input.profile, ...(input.options ? { options: input.options } : {}) };
    } else {
      inputs[name] = { constant: input.constant };
    }
  }
  return { name: stored.name, unit: stored.unit, expression: stored.expression, inputs };
}

function sourceDay(
  timeField: string,
  entry: { occurredAt: Date | string; timeZone?: string; values: Record<string, unknown> }
): string {
  const rawOwn = entry.values?.[timeField];
  if (typeof rawOwn === 'string' && rawOwn.trim()) {
    return normalizeCalendarDay(rawOwn) ?? rawOwn.trim().slice(0, 10);
  }
  const iso = entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt);
  if (entry.timeZone) {
    try {
      return dateInZone(iso, entry.timeZone);
    } catch {
      // fall through to ISO date prefix
    }
  }
  return iso.slice(0, 10);
}

function formulaRelation(actual: number, goal: TableGoal): GoalRelation {
  if (goal.comparator === 'between') {
    const high = goal.valueHigh ?? goal.value;
    return actual >= goal.value && actual <= high ? 'inside' : 'outside';
  }
  if (actual === goal.value) return 'met';
  return actual > goal.value ? 'over' : 'under';
}

function formulaRemaining(actual: number, goal: TableGoal): number {
  if (goal.comparator === 'between') {
    const high = goal.valueHigh ?? goal.value;
    if (actual < goal.value) return goal.value - actual;
    if (actual > high) return high - actual;
    return 0;
  }
  return goal.value - actual;
}

export async function readTodayFocusStrip(
  pool: Pool,
  workspace: string,
  owner: string,
  today: string,
  maxItems = 4
): Promise<{ today: string; items: FocusStripItem[] }> {
  const [trackers, allStoredGoals] = await Promise.all([
    listTrackers(pool, workspace, owner).catch(() => []),
    listGoals(pool, workspace, owner).catch(() => [] as TableGoal[])
  ]);
  if (!trackers.length) return { today, items: [] };

  const trackerByLower = new Map(trackers.map(item => [item.name.toLowerCase(), item]));
  const entriesCache = new Map<string, Awaited<ReturnType<typeof listEntries>>>();
  const fullHistoryLoaded = new Set<string>();
  const settingsCache = new Map<string, TableSettings>();
  let cachedProfile: Record<string, number | string> | undefined;

  const getEntries = async (tableName: string, fullHistory: boolean) => {
    const key = tableName.toLowerCase();
    if (entriesCache.has(key) && (!fullHistory || fullHistoryLoaded.has(key))) {
      return entriesCache.get(key)!;
    }
    const since = fullHistory ? '1970-01-01T00:00:00.000Z' : `${shiftDate(today, -35)}T00:00:00.000Z`;
    const limit = 2000;
    const loaded = await listEntries(pool, workspace, owner, tableName, since, limit).catch(() => []);
    entriesCache.set(key, loaded);
    if (fullHistory) fullHistoryLoaded.add(key);
    return loaded;
  };

  const getSourceRows = async (tableName: string): Promise<SourceRow[]> => {
    const target = trackerByLower.get(tableName.toLowerCase());
    if (!target) return [];
    const entries = await getEntries(target.name, true);
    return entries.map(entry => ({
      day: sourceDay(target.timeField, entry),
      values: entry.values ?? {},
      at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt)
    }));
  };

  const getSettings = async (trackerId: string): Promise<TableSettings> => {
    const existing = settingsCache.get(trackerId);
    if (existing) return existing;
    const loaded = await readTableSettings(pool, workspace, owner, trackerId).catch(() => emptyTableSettings());
    settingsCache.set(trackerId, loaded);
    return loaded;
  };

  const getProfile = async (): Promise<Record<string, number | string>> => {
    if (cachedProfile !== undefined) return cachedProfile;
    cachedProfile = await readProfile(pool, workspace, owner)
      .then(profileValueMap)
      .catch(() => ({} as Record<string, number | string>));
    return cachedProfile;
  };

  const collected: FocusStripItem[] = [];
  const seenKeys = new Set<string>();

  for (const tracker of trackers) {
    const parsedContract = trackerContract.safeParse({
      name: tracker.name,
      timeField: tracker.timeField,
      fields: tracker.fields
    });
    if (!parsedContract.success) continue;
    const contract = parsedContract.data;

    const trackerGoals = allStoredGoals.filter(g => g.table === tracker.id);
    const mergedCandidates = resolveEffectiveGoals(trackerGoals, contract);
    const relevant = mergedCandidates.filter(
      g => (Boolean(g.field) || Boolean(g.formula)) && isSupportedPeriod(g.period)
    );
    if (!relevant.length) continue;

    const needsFullHistory = relevant.some(
      g => Boolean(g.formula) || g.period === 'until-date' || (g.period === 'rolling' && (g.windowDays ?? 0) > 35)
    );
    let tableRows: TableRow[] | undefined;

    for (const candidate of relevant) {
      const targetName = candidate.field ?? candidate.formula?.toLowerCase();
      if (!targetName) continue;
      const dedupeKey = `${tracker.id}:${candidate.field ? `field:${candidate.field}` : `formula:${targetName}`}:${candidate.period}:${candidate.comparator}`;
      if (seenKeys.has(dedupeKey)) continue;

      let fullGoal: TableGoal;
      try {
        fullGoal = tableGoal.parse({
          ...candidate,
          id: 'id' in candidate && typeof candidate.id === 'string' ? candidate.id : PLACEHOLDER_UUID,
          workspace,
          owner,
          table: tracker.id,
          createdAt:
            'createdAt' in candidate && typeof candidate.createdAt === 'string'
              ? candidate.createdAt
              : `${today}T00:00:00.000Z`
        });
      } catch {
        continue;
      }

      if (fullGoal.formula) {
        const settings = await getSettings(tracker.id);
        const calcDef = settings.calculations.find(
          item => item.name.toLowerCase() === fullGoal.formula!.toLowerCase()
        );
        if (!calcDef) continue;

        const runnable = toRunnableCalculation(calcDef);
        const rowsByTable = new Map<string, SourceRow[]>();
        for (const input of Object.values(runnable.inputs)) {
          if (!('table' in input)) continue;
          const lower = input.table.toLowerCase();
          if (!rowsByTable.has(lower)) {
            rowsByTable.set(lower, await getSourceRows(input.table));
          }
        }
        const profile = await getProfile();
        const asOf =
          fullGoal.period === 'until-date' && fullGoal.endDate && fullGoal.endDate < today
            ? fullGoal.endDate
            : today;
        const run = runCalculation(runnable, {
          rows: (table: string) => rowsByTable.get(table.toLowerCase()) ?? [],
          profile,
          today: asOf
        });
        if (!run.ok) continue;

        const actualNum = round2(run.value);
        const targetNum = round2(fullGoal.value);
        const upperTarget = fullGoal.valueHigh !== undefined ? round2(fullGoal.valueHigh) : undefined;
        const relation = formulaRelation(run.value, fullGoal);
        const remainingNum = round2(formulaRemaining(run.value, fullGoal));
        const satisfied = goalSatisfied(relation, fullGoal.comparator);

        seenKeys.add(dedupeKey);
        collected.push({
          id: `${tracker.id}:${calcDef.name}:${fullGoal.period}`,
          table: tracker.name,
          label: calcDef.name,
          unit: calcDef.unit ?? '',
          comparator: fullGoal.comparator,
          period: fullGoal.period as FocusStripPeriod,
          actual: actualNum,
          target: targetNum,
          ...(upperTarget !== undefined ? { upperTarget } : {}),
          remaining: remainingNum,
          satisfied,
          ...(fullGoal.endDate ? { endDate: fullGoal.endDate } : {})
        });
        continue;
      }

      if (!fullGoal.field) continue;
      if (!tableRows) {
        const rawEntries = await getEntries(tracker.name, needsFullHistory);
        tableRows = rawEntries.map(entry => ({
          id: entry.id,
          at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
          ...(entry.timeZone ? { timeZone: entry.timeZone } : {}),
          values: entry.values ?? {}
        }));
      }

      let evalRes;
      try {
        evalRes = evaluateGoal(contract, tableRows, fullGoal, today);
      } catch {
        continue;
      }

      const fieldDef = contract.fields.find(f => f.name === fullGoal.field);
      const actualNum = evalRes.actual === null ? 0 : round2(evalRes.actual);
      const targetNum = round2(fullGoal.value);
      const upperTarget = fullGoal.valueHigh !== undefined ? round2(fullGoal.valueHigh) : undefined;
      const remainingNum =
        evalRes.remaining !== null
          ? round2(evalRes.remaining)
          : Math.max(0, round2(targetNum - actualNum));

      const satisfied =
        evalRes.actual === null && fullGoal.comparator === 'at-least'
          ? false
          : evalRes.actual === null && fullGoal.comparator === 'at-most'
            ? false // nothing logged yet today -> keep visible as active cap
            : goalSatisfied(evalRes.relation, fullGoal.comparator);

      seenKeys.add(dedupeKey);
      collected.push({
        id: `${tracker.id}:${fullGoal.field}:${fullGoal.period}`,
        table: tracker.name,
        label: fieldDef?.label ?? fullGoal.field ?? tracker.name,
        unit: fieldDef?.unit ?? '',
        comparator: fullGoal.comparator,
        period: fullGoal.period as FocusStripPeriod,
        actual: actualNum,
        target: targetNum,
        ...(upperTarget !== undefined ? { upperTarget } : {}),
        remaining: remainingNum,
        satisfied,
        ...(fullGoal.endDate ? { endDate: fullGoal.endDate } : {})
      });
    }
  }

  // Prioritize: (1) unfinished daily goals, (2) until-date goals, (3) unfinished weekly/rolling/monthly goals, (4) satisfied goals
  const priorityScore = (item: FocusStripItem): number => {
    if (!item.satisfied && item.period === 'day' && item.comparator === 'at-least') return 0;
    if (!item.satisfied && item.period === 'day') return 1;
    if (!item.satisfied && item.period === 'until-date') return 2;
    if (!item.satisfied && (item.period === 'week' || item.period === 'rolling' || item.period === 'month')) return 3;
    return 4;
  };
  collected.sort((a, b) => priorityScore(a) - priorityScore(b));

  return {
    today,
    items: collected.slice(0, maxItems)
  };
}

export const buildFocusStrip = readTodayFocusStrip;
