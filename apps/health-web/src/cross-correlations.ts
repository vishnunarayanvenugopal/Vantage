import type { Pool } from 'pg';
import { addCalendarDays } from './goal-forecast.js';
import { selectTrackerEntries } from './store-adapter.js';
import { listTrackers, trackerContract, type TrackerField } from './trackers.js';

/**
 * Pure-statistics Cross-Table Root-Cause & Lag Correlation Engine (₹0 AI token cost).
 * Discovers statistically meaningful relationships (lag = 0, 1, 2 calendar days) across
 * distinct user tables — including next-day level AND next-day change (Δ) effects.
 * Code knows shapes; data knows subjects. No table name, field name, or subject word lives here.
 */

export type CrossTableCorrelation = {
  driverTable: string;
  driverField: string;
  driverLabel: string;
  driverUnit: string;
  outcomeTable: string;
  outcomeField: string;
  outcomeLabel: string;
  outcomeUnit: string;
  outcomeMode: 'level' | 'daily_change';
  lagDays: 0 | 1 | 2;
  r: number;
  absR: number;
  tStat: number;
  sampleDays: number;
  driverMedian: number;
  outcomeWhenHigh: number;
  outcomeWhenLow: number;
  relativeLiftPct: number | null;
  summary: string;
};

type CandidateSeries = {
  tableId: string;
  tableName: string;
  fieldName: string;
  fieldLabel: string;
  unit: string;
  aggregateMode: 'sum' | 'latest';
  byDay: Map<string, number>;
  deltaByDay: Map<string, number>;
};

const numericFieldTypes = new Set<string>(['number', 'count', 'duration', 'money', 'percent', 'rating']);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function fmtNum(v: number, unit: string): string {
  const s = Math.abs(v - Math.round(v)) < 0.01 ? String(Math.round(v)) : String(round2(v));
  return unit ? `${s} ${unit}` : s;
}

/** Decide purely from row shape whether a numeric field is additive per day (multiple rows/day) or state (1 row/day). */
function inferDailyAggregateMode(
  rows: ReadonlyArray<{ values: Record<string, unknown> }>,
  timeField: string,
  field: TrackerField
): 'sum' | 'latest' {
  if (field.type === 'percent' || field.type === 'rating') return 'latest';
  const countsByDay = new Map<string, number>();
  for (const r of rows.slice(0, 120)) {
    const d = String(r.values?.[timeField] ?? '').slice(0, 10);
    const v = Number(r.values?.[field.name]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(v)) continue;
    countsByDay.set(d, (countsByDay.get(d) ?? 0) + 1);
  }
  const multiRowDays = [...countsByDay.values()].filter(c => c >= 2).length;
  return multiRowDays >= 2 ? 'sum' : 'latest';
}

export function pearsonCorrelation(xs: readonly number[], ys: readonly number[]): { r: number; tStat: number } | null {
  const n = xs.length;
  if (n < 6 || ys.length !== n) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  if (dx2 <= 1e-9 || dy2 <= 1e-9) return null;
  const r = Math.max(-1, Math.min(1, num / Math.sqrt(dx2 * dy2)));
  if (Math.abs(r) >= 0.9999) return { r, tStat: 99 };
  const tStat = Math.abs(r) * Math.sqrt((n - 2) / Math.max(1e-9, 1 - r * r));
  return { r, tStat };
}

function medianOf(vals: readonly number[]): number {
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Evaluate cross-table correlations from pre-loaded series (unit-testable without DB). */
export function findCorrelationsFromSeries(
  seriesList: readonly CandidateSeries[],
  options?: { minOverlapDays?: number | undefined; minAbsR?: number | undefined; maxResults?: number | undefined }
): CrossTableCorrelation[] {
  const minDays = Math.max(6, options?.minOverlapDays ?? 7);
  const minAbsR = options?.minAbsR ?? 0.42;
  const maxResults = Math.max(1, Math.min(25, options?.maxResults ?? 8));

  const candidates: CrossTableCorrelation[] = [];

  for (let i = 0; i < seriesList.length; i += 1) {
    const driver = seriesList[i]!;
    if (driver.byDay.size < minDays) continue;

    for (let j = 0; j < seriesList.length; j += 1) {
      const outcome = seriesList[j]!;
      // Only correlate across DISTINCT tables so intra-table algebraic siblings are never reported as discoveries
      if (driver.tableName.toLowerCase() === outcome.tableName.toLowerCase()) continue;
      if (outcome.byDay.size < minDays) continue;

      for (const lag of [0, 1, 2] as const) {
        // Avoid duplicate symmetric lag=0 pairs (keep i < j for lag=0)
        if (lag === 0 && i >= j) continue;

        for (const mode of ['level', 'daily_change'] as const) {
          // daily_change only makes sense for state/latest metrics at lag >= 1
          if (mode === 'daily_change' && (lag === 0 || outcome.aggregateMode !== 'latest')) continue;

          const targetMap = mode === 'daily_change' ? outcome.deltaByDay : outcome.byDay;
          const xs: number[] = [];
          const ys: number[] = [];

          for (const [day, xVal] of driver.byDay.entries()) {
            const targetDay = lag === 0 ? day : addCalendarDays(day, lag);
            const yVal = targetMap.get(targetDay);
            if (yVal !== undefined && Number.isFinite(yVal)) {
              xs.push(xVal);
              ys.push(yVal);
            }
          }

          if (xs.length < minDays) continue;
          const stats = pearsonCorrelation(xs, ys);
          if (!stats) continue;
          const absR = Math.abs(stats.r);
          // Require both meaningful correlation strength AND statistical t-threshold (~p < 0.10 for n>=7 -> t >= 1.85)
          if (absR < minAbsR || stats.tStat < 1.85) continue;

          const med = medianOf(xs);
          const highYs: number[] = [];
          const lowYs: number[] = [];
          for (let k = 0; k < xs.length; k += 1) {
            if (xs[k]! >= med) highYs.push(ys[k]!);
            else lowYs.push(ys[k]!);
          }
          if (!highYs.length || !lowYs.length) continue;

          const avgHigh = round2(highYs.reduce((a, b) => a + b, 0) / highYs.length);
          const avgLow = round2(lowYs.reduce((a, b) => a + b, 0) / lowYs.length);
          const relPct =
            mode === 'level' && Math.abs(avgLow) > 1e-3
              ? round2(((avgHigh - avgLow) / Math.abs(avgLow)) * 100)
              : null;

          const lagWord =
            lag === 0 ? 'same-day' : lag === 1 ? 'next-day' : `${lag}-day-later`;
          const outcomePhrase =
            mode === 'daily_change'
              ? `${lagWord} ${outcome.tableName} ${outcome.fieldLabel} shift`
              : `${lagWord} ${outcome.tableName} ${outcome.fieldLabel}`;
          const liftTag =
            relPct !== null && Math.abs(relPct) >= 2
              ? ` (${relPct > 0 ? '+' : ''}${relPct}%)`
              : '';
          const signHigh = mode === 'daily_change' && avgHigh > 0 ? '+' : '';
          const signLow = mode === 'daily_change' && avgLow > 0 ? '+' : '';

          const summary =
            `When ${driver.tableName} · ${driver.fieldLabel} ≥ ${fmtNum(round2(med), driver.unit)}, ` +
            `${outcomePhrase} averages ${signHigh}${fmtNum(avgHigh, outcome.unit)} vs ${signLow}${fmtNum(avgLow, outcome.unit)}${liftTag} ` +
            `(r=${stats.r > 0 ? '+' : ''}${round2(stats.r)}, n=${xs.length}d).`;

          candidates.push({
            driverTable: driver.tableName,
            driverField: driver.fieldName,
            driverLabel: driver.fieldLabel,
            driverUnit: driver.unit,
            outcomeTable: outcome.tableName,
            outcomeField: outcome.fieldName,
            outcomeLabel: outcome.fieldLabel,
            outcomeUnit: outcome.unit,
            outcomeMode: mode,
            lagDays: lag,
            r: round2(stats.r),
            absR: round2(absR),
            tStat: round2(stats.tStat),
            sampleDays: xs.length,
            driverMedian: round2(med),
            outcomeWhenHigh: avgHigh,
            outcomeWhenLow: avgLow,
            relativeLiftPct: relPct,
            summary
          });
        }
      }
    }
  }

  // Rank by t-statistic (combines correlation strength + sample size), and deduplicate same table-field pair across lags
  candidates.sort((a, b) => b.tStat - a.tStat || b.absR - a.absR);
  const picked: CrossTableCorrelation[] = [];
  const seenPairs = new Set<string>();
  for (const c of candidates) {
    const pairKey = `${c.driverTable}|${c.driverField}->${c.outcomeTable}|${c.outcomeField}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    picked.push(c);
    if (picked.length >= maxResults) break;
  }

  return picked;
}

export async function discoverWorkspaceCorrelations(
  pool: Pool,
  workspace: string,
  owner: string,
  maxResults = 8
): Promise<CrossTableCorrelation[]> {
  const trackers = await listTrackers(pool, workspace, owner);
  const seriesList: CandidateSeries[] = [];

  for (const tr of trackers) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const numFields = contract.fields
      .filter(f => f.name !== contract.timeField && numericFieldTypes.has(f.type))
      .slice(0, 6);
    if (!numFields.length) continue;

    const stored = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 350).catch(
      () => []
    );
    if (stored.length < 6) continue;

    for (const nf of numFields) {
      const mode = inferDailyAggregateMode(stored, contract.timeField, nf);
      const bucket = new Map<string, number[]>();
      for (const r of stored) {
        const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
        const v = Number(r.values?.[nf.name]);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(v)) continue;
        const arr = bucket.get(d);
        if (arr) arr.push(v);
        else bucket.set(d, [v]);
      }
      if (bucket.size < 6) continue;

      const byDay = new Map<string, number>();
      const orderedDays = [...bucket.keys()].sort();
      for (const d of orderedDays) {
        const vals = bucket.get(d)!;
        byDay.set(d, mode === 'sum' ? vals.reduce((a, b) => a + b, 0) : vals[0]!);
      }

      const deltaByDay = new Map<string, number>();
      for (let idx = 1; idx < orderedDays.length; idx += 1) {
        const prevD = orderedDays[idx - 1]!;
        const curD = orderedDays[idx]!;
        // Only treat adjacent 1-to-2 day intervals as clean daily deltas
        if (curD <= addCalendarDays(prevD, 2)) {
          deltaByDay.set(curD, byDay.get(curD)! - byDay.get(prevD)!);
        }
      }

      seriesList.push({
        tableId: tr.id,
        tableName: tr.name,
        fieldName: nf.name,
        fieldLabel: nf.label || nf.name,
        unit: nf.unit ?? '',
        aggregateMode: mode,
        byDay,
        deltaByDay
      });
    }
  }

  return findCorrelationsFromSeries(seriesList, { maxResults });
}
