import type { Pool } from 'pg';
import { calculationSeries, daysEnding, type CalculationInput, type SourceRow } from './calculation-run.js';
import { profileValueMap, readProfile } from './profile-read.js';
import { selectTrackerEntries } from './store-adapter.js';
import { evaluateGoal, listGoals, resolveEffectiveGoals, tableGoal, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { readTableSettings, type SettingsCalculation } from './table-settings.js';
import { listTrackers, trackerContract, type TrackerContract, type TrackerField } from './trackers.js';

/**
 * Pure-math Goal Trajectory & Exact ETA Forecast Engine (₹0 AI token cost).
 * Code knows shapes; data knows subjects. No table name, field name, or subject word lives here.
 */

export type DailyPoint = {
  day: string;
  value: number;
};

export type GoalForecastStatus =
  | 'achieved'
  | 'on_track'
  | 'steady'
  | 'drifting'
  | 'long_horizon'
  | 'insufficient_data';

export type GoalForecastResult = {
  tableName: string;
  label: string;
  fieldOrFormula: string;
  unit: string;
  comparator: 'at-most' | 'at-least' | 'between';
  period: string;
  currentValue: number;
  targetValue: number;
  targetHigh: number | null;
  remainingAbs: number;
  velocityPerDay: number;
  velocityPerWeek: number;
  velocity14dPerWeek: number | null;
  velocity28dPerWeek: number | null;
  rSquared: number;
  observedDays: number;
  status: GoalForecastStatus;
  /** True when the last 14 days have stalled next to the 28 days before, so no single date is given. */
  plateau?: boolean;
  etaDate: string | null;
  daysRemaining: number | null;
  coneEarlyDate: string | null;
  coneLateDate: string | null;
  progressRatio: number;
  points: DailyPoint[];
};

const numericFieldTypes = new Set<string>(['number', 'count', 'duration', 'money', 'percent', 'rating']);

/** A confident ETA needs at least this many observed days and a trend that explains enough of the spread. */
export const MIN_TREND_DAYS = 7;
export const MIN_TREND_R2 = 0.15;

/**
 * A day goal whose declared measure is a sum is a daily total, checked once for the anchor day.
 * Every other goal reads a series. The route follows the declared measure, never how many rows the day has.
 */
export function goalUsesDailyTotal(goal: Pick<TableGoal, 'period' | 'measure'>): boolean {
  return goal.period === 'day' && goal.measure === 'sum';
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round3(n: number): number {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

export function dayToEpochDays(isoDay: string): number {
  const ms = Date.parse(`${isoDay.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / 86_400_000) : 0;
}

export function addCalendarDays(isoDay: string, deltaDays: number): string {
  const base = Date.parse(`${isoDay.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(base)) return isoDay.slice(0, 10);
  return new Date(base + Math.round(deltaDays) * 86_400_000).toISOString().slice(0, 10);
}

/** Ordinary least-squares regression over (dayOffset, value) points. Returns slope per day & R^2. */
export function linearTrend(points: readonly DailyPoint[]): {
  slopePerDay: number;
  intercept: number;
  rSquared: number;
} | null {
  if (points.length < 2) return null;
  const t0 = dayToEpochDays(points[0]!.day);
  const xs = points.map(p => dayToEpochDays(p.day) - t0);
  const ys = points.map(p => p.value);
  const n = points.length;
  const spanDays = xs[n - 1]! - xs[0]!;
  if (spanDays <= 0) return null;

  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX <= 1e-9) return null;
  const slopePerDay = num / denX;
  const intercept = meanY - slopePerDay * meanX;
  const rSquared = denY <= 1e-9 ? 1 : Math.max(0, Math.min(1, (num * num) / (denX * denY)));
  return { slopePerDay, intercept, rSquared };
}

/** Aggregate raw table rows into one numeric value per calendar day based on field/goal shape. */
export function buildDailySeriesForField(
  rows: readonly TableRow[],
  timeField: string,
  field: TrackerField,
  aggregateMode: 'sum' | 'latest' | 'average'
): DailyPoint[] {
  const byDay = new Map<string, Array<{ num: number; at: number }>>();
  for (const r of rows) {
    const day = String(r.values?.[timeField] ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const raw = r.values?.[field.name];
    if (raw === undefined || raw === null || raw === '') continue;
    const num = Number(raw);
    if (!Number.isFinite(num)) continue;
    const at = r.at ? Date.parse(r.at) : Number.NaN;
    const item = { num, at: Number.isFinite(at) ? at : 0 };
    const arr = byDay.get(day);
    if (arr) arr.push(item);
    else byDay.set(day, [item]);
  }

  const out: DailyPoint[] = [];
  for (const [day, vals] of [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!vals.length) continue;
    let v = vals[0]!.num;
    if (aggregateMode === 'sum') {
      v = vals.reduce((a, b) => a + b.num, 0);
    } else if (aggregateMode === 'average') {
      v = vals.reduce((a, b) => a + b.num, 0) / vals.length;
    } else {
      // "latest" is the reading that happened last on that day, whatever order the rows came in.
      let last = vals[0]!;
      for (const item of vals) if (item.at > last.at) last = item;
      v = last.num;
    }
    out.push({ day, value: round3(v) });
  }
  return out;
}

/**
 * The last 14 days have stalled next to the 28 days before them, or the 14-day line explains almost nothing
 * while the 28-day line does. A single date would then claim more than the recent days show.
 */
function recentlyPlateaued(
  tr14: { slopePerDay: number; rSquared: number } | null,
  points14: number,
  tr28: { slopePerDay: number; rSquared: number } | null,
  points28: number
): boolean {
  if (!tr14 || !tr28 || points14 < 4 || points28 < 6) return false;
  if (Math.abs(tr28.slopePerDay) <= 1e-4) return false;
  const stalled = Math.abs(tr14.slopePerDay) < 0.25 * Math.abs(tr28.slopePerDay);
  const unexplained = tr14.rSquared < 0.1 && tr28.rSquared >= MIN_TREND_R2;
  return stalled || unexplained;
}

/** Compute a deterministic goal trajectory & projected ETA date from a daily series. */
export function computeForecastFromSeries(input: {
  tableName: string;
  label: string;
  fieldOrFormula: string;
  unit: string;
  comparator: 'at-most' | 'at-least' | 'between';
  period: string;
  targetValue: number;
  targetHigh?: number | null | undefined;
  anchorDate: string;
  /** The declared measure of the series. A sum series is daily totals; the anchor day's total is still filling in. */
  measure?: 'sum' | 'average' | 'latest';
  points: readonly DailyPoint[];
}): GoalForecastResult | null {
  const cleanPoints = input.points
    .filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.day) && p.day <= input.anchorDate && Number.isFinite(p.value))
    .filter(p => !(input.measure === 'sum' && p.day === input.anchorDate))
    .sort((a, b) => a.day.localeCompare(b.day));

  if (!cleanPoints.length) return null;

  const latest = cleanPoints[cleanPoints.length - 1]!;
  const currentValue = round2(latest.value);
  const targetHigh = typeof input.targetHigh === 'number' && Number.isFinite(input.targetHigh) ? input.targetHigh : null;

  // Determine whether already satisfied & which boundary is the active target
  let satisfied = false;
  let activeBoundary = input.targetValue;
  let neededDirection: 'up' | 'down' | 'none' = 'none';

  if (input.comparator === 'between' && targetHigh !== null) {
    if (currentValue >= input.targetValue && currentValue <= targetHigh) {
      satisfied = true;
      activeBoundary = currentValue;
    } else if (currentValue > targetHigh) {
      activeBoundary = targetHigh;
      neededDirection = 'down';
    } else {
      activeBoundary = input.targetValue;
      neededDirection = 'up';
    }
  } else if (input.comparator === 'at-most') {
    if (currentValue <= input.targetValue) {
      satisfied = true;
    } else {
      neededDirection = 'down';
    }
  } else {
    if (currentValue >= input.targetValue) {
      satisfied = true;
    } else {
      neededDirection = 'up';
    }
  }

  const remainingAbs = satisfied ? 0 : round2(Math.abs(activeBoundary - currentValue));
  const cut14 = addCalendarDays(latest.day, -14);
  const cut28 = addCalendarDays(latest.day, -28);
  const cut60 = addCalendarDays(latest.day, -60);

  const pts14 = cleanPoints.filter(p => p.day >= cut14);
  const pts28 = cleanPoints.filter(p => p.day >= cut28);
  const pts60 = cleanPoints.filter(p => p.day >= cut60);

  const tr14 = linearTrend(pts14);
  const tr28 = linearTrend(pts28);
  const trAll = linearTrend(pts60.length >= 2 ? pts60 : cleanPoints);

  const primaryTrend =
    tr14 && pts14.length >= 4
      ? tr28 && pts28.length >= 6
        ? {
            slopePerDay: tr14.slopePerDay * 0.6 + tr28.slopePerDay * 0.4,
            rSquared: Math.max(tr14.rSquared, tr28.rSquared)
          }
        : tr14
      : tr28 ?? trAll;

  const velocityPerDay = primaryTrend ? primaryTrend.slopePerDay : 0;
  const velocityPerWeek = round2(velocityPerDay * 7);
  const v14Wk = tr14 ? round2(tr14.slopePerDay * 7) : null;
  const v28Wk = tr28 ? round2(tr28.slopePerDay * 7) : null;
  const rSquared = round2(primaryTrend ? primaryTrend.rSquared : 0);

  // Compute progress ratio [0..1] relative to earliest observed baseline in last 60 days
  const firstVal = (pts60[0] ?? cleanPoints[0])!.value;
  let progressRatio = satisfied ? 1 : 0.5;
  if (!satisfied) {
    const totalSpan = Math.abs(activeBoundary - firstVal);
    if (totalSpan > 1e-6) {
      const covered =
        neededDirection === 'down' ? firstVal - currentValue : currentValue - firstVal;
      progressRatio = Math.max(0.05, Math.min(0.98, covered / totalSpan));
    } else if (activeBoundary > 0) {
      progressRatio =
        neededDirection === 'down'
          ? Math.max(0.1, Math.min(0.98, activeBoundary / Math.max(currentValue, 1e-6)))
          : Math.max(0.1, Math.min(0.98, currentValue / activeBoundary));
    }
  }

  if (satisfied) {
    return {
      tableName: input.tableName,
      label: input.label,
      fieldOrFormula: input.fieldOrFormula,
      unit: input.unit,
      comparator: input.comparator,
      period: input.period,
      currentValue,
      targetValue: input.targetValue,
      targetHigh,
      remainingAbs: 0,
      velocityPerDay: round3(velocityPerDay),
      velocityPerWeek,
      velocity14dPerWeek: v14Wk,
      velocity28dPerWeek: v28Wk,
      rSquared,
      observedDays: cleanPoints.length,
      status: 'achieved',
      etaDate: latest.day,
      daysRemaining: 0,
      coneEarlyDate: latest.day,
      coneLateDate: latest.day,
      progressRatio: 1,
      points: cleanPoints.slice(-30)
    };
  }

  if (cleanPoints.length < 3 || !primaryTrend) {
    return {
      tableName: input.tableName,
      label: input.label,
      fieldOrFormula: input.fieldOrFormula,
      unit: input.unit,
      comparator: input.comparator,
      period: input.period,
      currentValue,
      targetValue: input.targetValue,
      targetHigh,
      remainingAbs,
      velocityPerDay: 0,
      velocityPerWeek: 0,
      velocity14dPerWeek: v14Wk,
      velocity28dPerWeek: v28Wk,
      rSquared: 0,
      observedDays: cleanPoints.length,
      status: 'insufficient_data',
      etaDate: null,
      daysRemaining: null,
      coneEarlyDate: null,
      coneLateDate: null,
      progressRatio: round2(progressRatio),
      points: cleanPoints.slice(-30)
    };
  }

  const movingRightWay =
    (neededDirection === 'down' && velocityPerDay < -1e-4) ||
    (neededDirection === 'up' && velocityPerDay > 1e-4);

  if (!movingRightWay) {
    const isFlat = Math.abs(velocityPerDay * 7) < Math.max(0.02, Math.abs(currentValue) * 0.001);
    return {
      tableName: input.tableName,
      label: input.label,
      fieldOrFormula: input.fieldOrFormula,
      unit: input.unit,
      comparator: input.comparator,
      period: input.period,
      currentValue,
      targetValue: input.targetValue,
      targetHigh,
      remainingAbs,
      velocityPerDay: round3(velocityPerDay),
      velocityPerWeek,
      velocity14dPerWeek: v14Wk,
      velocity28dPerWeek: v28Wk,
      rSquared,
      observedDays: cleanPoints.length,
      status: isFlat ? 'steady' : 'drifting',
      etaDate: null,
      daysRemaining: null,
      coneEarlyDate: null,
      coneLateDate: null,
      progressRatio: round2(progressRatio),
      points: cleanPoints.slice(-30)
    };
  }

  // Noise and plateau gate: no confident ETA from too few days, or from a line that explains little of the spread.
  const noiseStatus: GoalForecastStatus | null =
    cleanPoints.length < MIN_TREND_DAYS ? 'insufficient_data'
      : primaryTrend.rSquared < MIN_TREND_R2 ? 'steady'
        : null;
  if (noiseStatus) {
    return {
      tableName: input.tableName,
      label: input.label,
      fieldOrFormula: input.fieldOrFormula,
      unit: input.unit,
      comparator: input.comparator,
      period: input.period,
      currentValue,
      targetValue: input.targetValue,
      targetHigh,
      remainingAbs,
      velocityPerDay: round3(velocityPerDay),
      velocityPerWeek,
      velocity14dPerWeek: v14Wk,
      velocity28dPerWeek: v28Wk,
      rSquared,
      observedDays: cleanPoints.length,
      status: noiseStatus,
      etaDate: null,
      daysRemaining: null,
      coneEarlyDate: null,
      coneLateDate: null,
      progressRatio: round2(progressRatio),
      points: cleanPoints.slice(-30)
    };
  }

  if (recentlyPlateaued(tr14, pts14.length, tr28, pts28.length)) {
    return {
      tableName: input.tableName,
      label: input.label,
      fieldOrFormula: input.fieldOrFormula,
      unit: input.unit,
      comparator: input.comparator,
      period: input.period,
      currentValue,
      targetValue: input.targetValue,
      targetHigh,
      remainingAbs,
      velocityPerDay: round3(velocityPerDay),
      velocityPerWeek,
      velocity14dPerWeek: v14Wk,
      velocity28dPerWeek: v28Wk,
      rSquared,
      observedDays: cleanPoints.length,
      status: 'steady',
      plateau: true,
      etaDate: null,
      daysRemaining: null,
      coneEarlyDate: null,
      coneLateDate: null,
      progressRatio: round2(progressRatio),
      points: cleanPoints.slice(-30)
    };
  }

  const rawDays = Math.ceil(remainingAbs / Math.abs(velocityPerDay));
  if (rawDays > 1460) {
    return {
      tableName: input.tableName,
      label: input.label,
      fieldOrFormula: input.fieldOrFormula,
      unit: input.unit,
      comparator: input.comparator,
      period: input.period,
      currentValue,
      targetValue: input.targetValue,
      targetHigh,
      remainingAbs,
      velocityPerDay: round3(velocityPerDay),
      velocityPerWeek,
      velocity14dPerWeek: v14Wk,
      velocity28dPerWeek: v28Wk,
      rSquared,
      observedDays: cleanPoints.length,
      status: 'long_horizon',
      etaDate: null,
      daysRemaining: rawDays,
      coneEarlyDate: null,
      coneLateDate: null,
      progressRatio: round2(progressRatio),
      points: cleanPoints.slice(-30)
    };
  }

  const etaDate = addCalendarDays(input.anchorDate, rawDays);

  // Confidence cone from faster vs slower observed window slopes (±20% fallback)
  const candidateSlopes = [tr14?.slopePerDay, tr28?.slopePerDay, trAll?.slopePerDay]
    .filter((s): s is number => typeof s === 'number' && ((neededDirection === 'down' && s < -1e-4) || (neededDirection === 'up' && s > 1e-4)))
    .map(s => Math.abs(s));
  const fastSlope = Math.max(...candidateSlopes, Math.abs(velocityPerDay) * 1.18);
  const slowSlope = Math.max(1e-4, Math.min(...candidateSlopes, Math.abs(velocityPerDay) * 0.82));

  const earlyDays = Math.max(1, Math.floor(remainingAbs / fastSlope));
  const lateDays = Math.min(1460, Math.ceil(remainingAbs / slowSlope));

  return {
    tableName: input.tableName,
    label: input.label,
    fieldOrFormula: input.fieldOrFormula,
    unit: input.unit,
    comparator: input.comparator,
    period: input.period,
    currentValue,
    targetValue: input.targetValue,
    targetHigh,
    remainingAbs,
    velocityPerDay: round3(velocityPerDay),
    velocityPerWeek,
    velocity14dPerWeek: v14Wk,
    velocity28dPerWeek: v28Wk,
    rSquared,
    observedDays: cleanPoints.length,
    status: 'on_track',
    etaDate,
    daysRemaining: rawDays,
    coneEarlyDate: addCalendarDays(input.anchorDate, earlyDays),
    coneLateDate: addCalendarDays(input.anchorDate, lateDays),
    progressRatio: round2(progressRatio),
    points: cleanPoints.slice(-30)
  };
}

/** Evaluate all trajectory-eligible goals across a workspace, plus today's daily goal completion status. */
export async function computeWorkspaceGoalForecasts(
  pool: Pool,
  workspace: string,
  owner: string,
  anchorDate: string
): Promise<{
  anchorDate: string;
  dailyGoals: Array<{
    tableName: string;
    label: string;
    unit: string;
    comparator: string;
    actual: number;
    target: number;
    valueHigh: number | null;
    met: boolean;
  }>;
  forecasts: GoalForecastResult[];
  activeTablesToday: Array<{ tableName: string; todayCount: number }>;
}> {
  const trackers = await listTrackers(pool, workspace, owner);
  const prof = await readProfile(pool, workspace, owner).catch(() => null);
  const profile = prof ? profileValueMap(prof) : {};

  const rowsByTable = new Map<string, { contract: TrackerContract; trackerId: string; rows: TableRow[]; sourceRows: SourceRow[] }>();
  for (const tracker of trackers) {
    const contract = trackerContract.parse({
      name: tracker.name,
      timeField: tracker.timeField,
      fields: tracker.fields
    });
    // 60 days of a table with ~30 rows a day is about 1,800 rows, so the cap covers the whole window.
    const stored = await selectTrackerEntries(pool, workspace, owner, tracker.name, '1970-01-01T00:00:00.000Z', 2000).catch(
      () => []
    );
    const rows: TableRow[] = stored.map(e => ({
      id: e.id,
      at: e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt),
      values: e.values
    }));
    const sourceRows: SourceRow[] = stored.map(e => ({
      day: String(e.values?.[contract.timeField] ?? '').slice(0, 10),
      values: e.values,
      at: e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt)
    }));
    rowsByTable.set(tracker.name.toLowerCase(), {
      contract,
      trackerId: tracker.id,
      rows,
      sourceRows
    });
  }

  const allSourceTables: Record<string, SourceRow[]> = {};
  for (const [k, v] of rowsByTable.entries()) {
    allSourceTables[k] = v.sourceRows;
  }

  const dailyGoals: Array<{
    tableName: string;
    label: string;
    unit: string;
    comparator: string;
    actual: number;
    target: number;
    valueHigh: number | null;
    met: boolean;
  }> = [];
  const forecasts: GoalForecastResult[] = [];
  const activeTablesToday: Array<{ tableName: string; todayCount: number }> = [];

  for (const tracker of trackers) {
    const bundle = rowsByTable.get(tracker.name.toLowerCase());
    if (!bundle) continue;
    const { contract, rows } = bundle;
    const todayRows = rows.filter(r => String(r.values?.[contract.timeField] ?? '').slice(0, 10) === anchorDate);
    if (todayRows.length > 0) {
      activeTablesToday.push({ tableName: tracker.name, todayCount: todayRows.length });
    }

    const settings = await readTableSettings(pool, workspace, owner, tracker.id).catch(() => undefined);
    const storedGoals = await listGoals(pool, workspace, owner, tracker.id).catch(() => [] as TableGoal[]);
    const combinedGoals = resolveEffectiveGoals(storedGoals, contract);

    const seenKeys = new Set<string>();
    for (const g of combinedGoals) {
      const key = `${g.field ?? ''}|${g.formula ?? ''}|${g.period}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      if (g.field) {
        const fObj = contract.fields.find(f => f.name === g.field);
        if (!fObj || !numericFieldTypes.has(fObj.type)) continue;

        // Evaluate daily goal if period === 'day' and measure === 'sum' (additive daily intake/activity)
        const isAdditiveDaily = goalUsesDailyTotal(g);
        if (isAdditiveDaily) {
          const parsedGoal = tableGoal.safeParse({
            ...g,
            id: g.id ?? '00000000-0000-4000-8000-000000000001',
            workspace,
            owner,
            table: tracker.id,
            createdAt: `${anchorDate}T00:00:00.000Z`
          });
          if (parsedGoal.success) {
            const ev = evaluateGoal(contract, rows, parsedGoal.data, anchorDate);
            if (ev.actual !== null && (todayRows.length > 0 || ev.actual > 0)) {
              dailyGoals.push({
                tableName: tracker.name,
                label: fObj.label || fObj.name,
                unit: fObj.unit ?? '',
                comparator: g.comparator,
                actual: round2(ev.actual),
                target: g.value,
                valueHigh: g.valueHigh ?? null,
                met: ev.relation === 'met' || ev.relation === 'inside'
              });
            }
          }
          continue;
        }

        // State/trajectory metric (latest per day across multiple days)
        const series = buildDailySeriesForField(
          rows,
          contract.timeField,
          fObj,
          g.measure === 'sum' ? 'sum' : 'latest'
        );
        if (series.length >= 2) {
          const fc = computeForecastFromSeries({
            tableName: tracker.name,
            label: fObj.label || fObj.name,
            fieldOrFormula: fObj.name,
            unit: fObj.unit ?? '',
            comparator: g.comparator,
            period: g.period,
            targetValue: g.value,
            targetHigh: g.valueHigh,
            anchorDate,
            ...(g.measure ? { measure: g.measure } : {}),
            points: series
          });
          if (fc) forecasts.push(fc);
        }
      } else if (g.formula && settings?.calculations?.length) {
        const calc: SettingsCalculation | undefined = settings.calculations.find(
          c => c.name.toLowerCase() === g.formula!.toLowerCase()
        );
        if (!calc) continue;
        const usesDailySum = Object.values(calc.inputs).some(
          inp => 'table' in inp && inp.period === 'day' && inp.aggregate === 'sum'
        );
        const cleanInputs: Record<string, CalculationInput> = {};
        for (const [inName, inp] of Object.entries(calc.inputs)) {
          if ('table' in inp) {
            cleanInputs[inName] = {
              table: inp.table,
              field: inp.field,
              aggregate: inp.aggregate,
              period: inp.period,
              ...(inp.last !== undefined ? { last: inp.last } : {}),
              ...(inp.min !== undefined ? { min: inp.min } : {}),
              ...(inp.ago !== undefined ? { ago: inp.ago } : {})
            };
          } else if ('profile' in inp) {
            cleanInputs[inName] = {
              profile: inp.profile,
              ...(inp.options !== undefined ? { options: inp.options } : {})
            };
          } else {
            cleanInputs[inName] = { constant: inp.constant };
          }
        }
        const points = calculationSeries(
          {
            name: calc.name,
            unit: calc.unit,
            expression: calc.expression,
            inputs: cleanInputs
          },
          {
            rows: t => allSourceTables[t.toLowerCase()] ?? [],
            profile,
            today: anchorDate
          },
          daysEnding(anchorDate, 60)
        );
        if (!points.length) continue;

        if (usesDailySum && g.period === 'day') {
          const todayPt = points.find(p => p.day === anchorDate);
          if (todayPt) {
            const met =
              g.comparator === 'between' && typeof g.valueHigh === 'number'
                ? todayPt.value >= g.value && todayPt.value <= g.valueHigh
                : g.comparator === 'at-most'
                  ? todayPt.value <= g.value
                  : todayPt.value >= g.value;
            dailyGoals.push({
              tableName: tracker.name,
              label: calc.name,
              unit: calc.unit,
              comparator: g.comparator,
              actual: round2(todayPt.value),
              target: g.value,
              valueHigh: g.valueHigh ?? null,
              met
            });
          }
          continue;
        }

        if (points.length >= 2) {
          const fc = computeForecastFromSeries({
            tableName: tracker.name,
            label: calc.name,
            fieldOrFormula: calc.name,
            unit: calc.unit,
            comparator: g.comparator,
            period: g.period,
            targetValue: g.value,
            targetHigh: g.valueHigh,
            anchorDate,
            points
          });
          if (fc) forecasts.push(fc);
        }
      }
    }
  }

  // Sort forecasts: on_track with concrete ETA soonest first, then drifting/steady, then achieved
  const rankStatus = (s: GoalForecastStatus) =>
    s === 'on_track' ? 0 : s === 'drifting' ? 1 : s === 'steady' ? 2 : s === 'achieved' ? 3 : 4;
  forecasts.sort((a, b) => {
    const dr = rankStatus(a.status) - rankStatus(b.status);
    if (dr !== 0) return dr;
    return (a.daysRemaining ?? 9999) - (b.daysRemaining ?? 9999);
  });

  return {
    anchorDate,
    dailyGoals,
    forecasts,
    activeTablesToday
  };
}
