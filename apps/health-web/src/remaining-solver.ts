import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { selectTrackerEntries } from './store-adapter.js';
import { evaluateGoal, listGoals, resolveEffectiveGoals, tableGoal, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { readTableSettings } from './table-settings.js';
import {
  detectQuantityField,
  detectUnitField,
  listTrackers,
  saveEntry,
  trackerContract,
  type TrackerContract
} from './trackers.js';

/**
 * Pure-Math Combinatorial Remaining-Target Solver (₹0 AI cost, <50ms).
 * Given any table with daily numeric floor/ceiling/band goals, computes today's remaining room
 * and searches the person's own recurring stored items for 1-item and 2-item portion combinations
 * that land all tracked metrics inside target bounds simultaneously.
 * Code knows shapes; data knows subjects.
 */

export type GoalGapStatus = {
  field: string;
  label: string;
  unit: string;
  comparator: 'at-least' | 'at-most' | 'between';
  actual: number;
  floor: number | null;
  ceiling: number | null;
  needToFloor: number;
  roomToCeiling: number | null;
  met: boolean;
};

export type SolverOptionComponent = {
  itemLabel: string;
  quantity: number;
  unit: string;
  rowValues: Record<string, unknown>;
};

export type SolverCombinationOption = {
  optionId: string;
  rank: number;
  headline: string;
  components: SolverOptionComponent[];
  addedMetrics: Record<string, number>;
  projectedTotals: Array<{
    field: string;
    label: string;
    unit: string;
    projected: number;
    targetDisplay: string;
    inZone: boolean;
  }>;
  allGoalsMet: boolean;
  score: number;
};

export type RemainingSolverReport = {
  eligible: boolean;
  tableName: string;
  trackerId: string;
  localDate: string;
  availableTables: string[];
  gaps: GoalGapStatus[];
  allAlreadyMet: boolean;
  options: SolverCombinationOption[];
};

const numericTypes = new Set<string>(['number', 'count', 'duration', 'money', 'percent', 'rating']);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

type CandidateStaple = {
  keyLower: string;
  displayName: string;
  baseQty: number;
  unit: string;
  distinctDays: number;
  metricsPerBase: Record<string, number>;
  templateValues: Record<string, unknown>;
  multipliers: number[];
};

function candidateMultipliersForBase(baseQty: number, unit: string): number[] {
  const u = unit.trim().toLowerCase();
  // Gram / ml continuous quantities scale cleanly around 0.5x..2.5x
  if (baseQty >= 25 || u === 'g' || u === 'gm' || u === 'ml') {
    return [0.5, 1, 1.5, 2];
  }
  // Discrete counts/scoops/pieces can scale 0.5, 1, 1.5, 2, 3, 4, 5, 6
  if (baseQty <= 1.5) {
    return [0.5, 1, 1.5, 2, 3, 4, 5, 6];
  }
  return [0.5, 1, 1.5, 2];
}

function formatTargetDisplay(g: GoalGapStatus): string {
  const u = g.unit ? ` ${g.unit}` : '';
  if (g.comparator === 'between' && g.floor !== null && g.ceiling !== null) {
    return `${g.floor}–${g.ceiling}${u}`;
  }
  if (g.comparator === 'at-most' && g.ceiling !== null) {
    return `≤ ${g.ceiling}${u}`;
  }
  return `≥ ${g.floor ?? 0}${u}`;
}

function scoreAddition(
  gaps: readonly GoalGapStatus[],
  added: Record<string, number>,
  popularityBonus: number,
  itemCount: number
): { penalty: number; allMet: boolean } {
  let penalty = 0;
  let allMet = true;

  for (const g of gaps) {
    const proj = g.actual + (added[g.field] ?? 0);
    const scale = Math.max(1, g.ceiling ?? g.floor ?? 1);

    if (g.ceiling !== null && proj > g.ceiling + 1e-6) {
      const overRatio = (proj - g.ceiling) / scale;
      // Heavy penalty for exceeding upper limits
      penalty += overRatio * 4.2 + overRatio * overRatio * 8;
      if (overRatio > 0.02) allMet = false;
    }
    if (g.floor !== null && proj + 1e-6 < g.floor) {
      const shortRatio = (g.floor - proj) / scale;
      penalty += shortRatio * 2.4 + shortRatio * shortRatio * 4;
      if (shortRatio > 0.02) allMet = false;
    }
    // Gentle centering bonus inside 'between' bands
    if (g.floor !== null && g.ceiling !== null && proj >= g.floor && proj <= g.ceiling) {
      const mid = (g.floor + g.ceiling) / 2;
      const bandWidth = Math.max(1, g.ceiling - g.floor);
      penalty += (Math.abs(proj - mid) / bandWidth) * 0.08;
    }
  }

  // Slight preference for 1-2 familiar items over obscure combinations
  penalty += (itemCount - 1) * 0.035 - Math.min(0.06, popularityBonus * 0.004);
  return { penalty, allMet };
}

export async function solveRemainingDailyTargets(
  pool: Pool,
  workspace: string,
  owner: string,
  options?: { tableName?: string | undefined; localDate?: string | undefined }
): Promise<RemainingSolverReport> {
  const trackers = await listTrackers(pool, workspace, owner);
  const localDate =
    options?.localDate && /^\d{4}-\d{2}-\d{2}$/.test(options.localDate)
      ? options.localDate
      : new Date().toISOString().slice(0, 10);

  const eligibleTables: Array<{
    tracker: (typeof trackers)[number];
    contract: TrackerContract;
    dayGoals: Array<Partial<TableGoal> & Pick<TableGoal, 'comparator' | 'value' | 'period'>>;
  }> = [];

  for (const tr of trackers) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const storedGoals = await listGoals(pool, workspace, owner, tr.id).catch(() => [] as TableGoal[]);
    const dayGoals = resolveEffectiveGoals(storedGoals, contract).filter(
      g => Boolean(g.field) && g.period === 'day' && contract.fields.some(f => f.name === g.field && numericTypes.has(f.type))
    );
    if (dayGoals.length > 0) {
      eligibleTables.push({ tracker: tr, contract, dayGoals });
    }
  }

  if (!eligibleTables.length) {
    return {
      eligible: false,
      tableName: '',
      trackerId: '',
      localDate,
      availableTables: [],
      gaps: [],
      allAlreadyMet: false,
      options: []
    };
  }

  // Prefer requested table, else the table with the most daily goals (richest multi-constraint solver target)
  const chosen =
    (options?.tableName
      ? eligibleTables.find(
          e =>
            e.tracker.id === options.tableName ||
            e.tracker.name.toLowerCase() === options.tableName!.trim().toLowerCase()
        )
      : undefined) ?? [...eligibleTables].sort((a, b) => b.dayGoals.length - a.dayGoals.length)[0]!;

  const { tracker, contract, dayGoals } = chosen;
  const settings = await readTableSettings(pool, workspace, owner, tracker.id).catch(() => undefined);
  const unitField = detectUnitField(contract.fields, contract.timeField, settings?.labelField)?.name ?? null;
  const keyField =
    settings?.labelField ??
    contract.fields.find(f => f.type === 'text' && f.name !== contract.timeField && f.name !== unitField)?.name ??
    null;
  const qtyField = detectQuantityField(contract.fields, contract.timeField, keyField ?? undefined)?.name ?? null;

  const stored = await selectTrackerEntries(pool, workspace, owner, tracker.name, '1970-01-01T00:00:00.000Z', 320).catch(
    () => []
  );
  const tableRows: TableRow[] = stored.map(e => ({
    id: e.id,
    at: e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt),
    values: e.values
  }));

  // Deduplicate one goal per field
  const seenFields = new Set<string>();
  const gaps: GoalGapStatus[] = [];
  for (const g of dayGoals) {
    if (!g.field || seenFields.has(g.field)) continue;
    seenFields.add(g.field);
    const fObj = contract.fields.find(f => f.name === g.field);
    if (!fObj) continue;

    const parsed = tableGoal.safeParse({
      ...g,
      id: (g as { id?: string }).id ?? '00000000-0000-4000-8000-000000000001',
      workspace,
      owner,
      table: tracker.id,
      createdAt: `${localDate}T00:00:00.000Z`
    });
    const actual = parsed.success ? round2(evaluateGoal(contract, tableRows, parsed.data, localDate).actual ?? 0) : 0;

    let floor: number | null = null;
    let ceiling: number | null = null;
    if (g.comparator === 'between' && typeof g.valueHigh === 'number') {
      floor = g.value;
      ceiling = g.valueHigh;
    } else if (g.comparator === 'at-least') {
      floor = g.value;
    } else if (g.comparator === 'at-most') {
      ceiling = g.value;
    }

    const needToFloor = floor !== null ? round2(Math.max(0, floor - actual)) : 0;
    const roomToCeiling = ceiling !== null ? round2(ceiling - actual) : null;
    const met =
      (floor === null || actual >= floor - 1e-6) &&
      (ceiling === null || actual <= ceiling + 1e-6);

    gaps.push({
      field: g.field,
      label: fObj.label || fObj.name,
      unit: fObj.unit ?? '',
      comparator: g.comparator,
      actual,
      floor,
      ceiling,
      needToFloor,
      roomToCeiling,
      met
    });
  }

  const hasRemainingFloorNeed = gaps.some(g => g.needToFloor > 0.01);
  const allAlreadyMet = gaps.length > 0 && gaps.every(g => g.met);
  if (!keyField || !stored.length || (!hasRemainingFloorNeed && allAlreadyMet)) {
    return {
      eligible: true,
      tableName: tracker.name,
      trackerId: tracker.id,
      localDate,
      availableTables: eligibleTables.map(e => e.tracker.name),
      gaps,
      allAlreadyMet,
      options: []
    };
  }

  const goalFieldNames = gaps.map(g => g.field);
  const allNumericNames = contract.fields
    .filter(f => f.name !== contract.timeField && f.name !== qtyField && numericTypes.has(f.type))
    .map(f => f.name);

  // Build recurring item catalog from the user's own stored rows
  const byItem = new Map<
    string,
    {
      displayName: string;
      baseQty: number;
      unit: string;
      days: Set<string>;
      metricsPerBase: Record<string, number>;
      templateValues: Record<string, unknown>;
    }
  >();

  for (const r of stored) {
    const rawName = String(r.values?.[keyField] ?? '').trim();
    if (!rawName) continue;
    const qty = qtyField ? Number(r.values?.[qtyField] ?? 1) : 1;
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const unit = unitField && r.values?.[unitField] != null ? String(r.values[unitField]).trim() : '';
    const day = String(r.values?.[contract.timeField] ?? '').slice(0, 10);

    // Must contribute positively to at least one tracked goal metric
    const hasSignal = goalFieldNames.some(fn => Number(r.values?.[fn] ?? 0) > 0);
    if (!hasSignal) continue;

    const k = `${rawName.toLowerCase()}|${unit.toLowerCase()}`;
    const existing = byItem.get(k);
    if (existing) {
      if (day) existing.days.add(day);
      continue;
    }

    // Normalize to 1 unit if count/discrete <= 10, else keep typical portion (e.g. 100g)
    const uLower = unit.toLowerCase();
    const normBaseQty = qty >= 25 || uLower === 'g' || uLower === 'gm' || uLower === 'ml' ? qty : 1;
    const ratio = normBaseQty / qty;
    const metricsPerBase: Record<string, number> = {};
    for (const nf of allNumericNames) {
      const v = Number(r.values?.[nf]);
      if (Number.isFinite(v)) {
        metricsPerBase[nf] = round2(v * ratio);
      }
    }

    const templateValues: Record<string, unknown> = {};
    for (const [vk, vv] of Object.entries(r.values)) {
      if (vk === contract.timeField) continue;
      const fDef = contract.fields.find(f => f.name === vk);
      if (fDef?.type === 'time') continue;
      templateValues[vk] = vv;
    }

    byItem.set(k, {
      displayName: rawName,
      baseQty: round2(normBaseQty),
      unit,
      days: new Set(day ? [day] : []),
      metricsPerBase,
      templateValues
    });
  }

  // Pick top 18 recurring staples that actually help move open floor gaps cleanly
  const openFloorFields = gaps.filter(g => g.needToFloor > 0).map(g => g.field);
  const staples: CandidateStaple[] = [...byItem.entries()]
    .map(([k, item]) => ({
      keyLower: k,
      displayName: item.displayName,
      baseQty: item.baseQty,
      unit: item.unit,
      distinctDays: item.days.size,
      metricsPerBase: item.metricsPerBase,
      templateValues: item.templateValues,
      multipliers: candidateMultipliersForBase(item.baseQty, item.unit)
    }))
    .filter(s => (openFloorFields.length ? openFloorFields : goalFieldNames).some(fn => (s.metricsPerBase[fn] ?? 0) > 0))
    .sort((a, b) => b.distinctDays - a.distinctDays)
    .slice(0, 18);

  if (!staples.length) {
    return {
      eligible: true,
      tableName: tracker.name,
      trackerId: tracker.id,
      localDate,
      availableTables: eligibleTables.map(e => e.tracker.name),
      gaps,
      allAlreadyMet,
      options: []
    };
  }

  type RawCandidate = {
    primaryKey: string;
    components: SolverOptionComponent[];
    added: Record<string, number>;
    penalty: number;
    allMet: boolean;
  };

  const buildComponent = (s: CandidateStaple, mult: number): SolverOptionComponent => {
    const finalQty = round2(s.baseQty * mult);
    const rowValues: Record<string, unknown> = { ...s.templateValues, [keyField]: s.displayName };
    if (qtyField) rowValues[qtyField] = finalQty;
    if (unitField && s.unit) rowValues[unitField] = s.unit;
    for (const [mf, mVal] of Object.entries(s.metricsPerBase)) {
      rowValues[mf] = round2(mVal * mult);
    }
    return {
      itemLabel: s.displayName,
      quantity: finalQty,
      unit: s.unit,
      rowValues
    };
  };

  const candidates: RawCandidate[] = [];

  // 1-item candidates
  for (const s of staples) {
    for (const m of s.multipliers) {
      const added: Record<string, number> = {};
      for (const fn of goalFieldNames) {
        added[fn] = round2((s.metricsPerBase[fn] ?? 0) * m);
      }
      const { penalty, allMet } = scoreAddition(gaps, added, s.distinctDays, 1);
      candidates.push({
        primaryKey: s.keyLower,
        components: [buildComponent(s, m)],
        added,
        penalty,
        allMet
      });
    }
  }

  // 2-item combinations across top 14 staples
  const pairPool = staples.slice(0, 14);
  for (let i = 0; i < pairPool.length; i += 1) {
    const a = pairPool[i]!;
    for (let j = i + 1; j < pairPool.length; j += 1) {
      const b = pairPool[j]!;
      for (const ma of a.multipliers.slice(0, 5)) {
        for (const mb of b.multipliers.slice(0, 5)) {
          const added: Record<string, number> = {};
          for (const fn of goalFieldNames) {
            added[fn] = round2((a.metricsPerBase[fn] ?? 0) * ma + (b.metricsPerBase[fn] ?? 0) * mb);
          }
          const { penalty, allMet } = scoreAddition(gaps, added, a.distinctDays + b.distinctDays, 2);
          candidates.push({
            primaryKey: `${a.keyLower}+${b.keyLower}`,
            components: [buildComponent(a, ma), buildComponent(b, mb)],
            added,
            penalty,
            allMet
          });
        }
      }
    }
  }

  candidates.sort((x, y) => (x.allMet === y.allMet ? x.penalty - y.penalty : x.allMet ? -1 : 1));

  // Select up to 3 distinct-item options so the user gets genuine variety (Option A, Option B, Option C)
  const chosenOptions: SolverCombinationOption[] = [];
  const usedPrimarySets = new Set<string>();

  for (const cand of candidates) {
    if (chosenOptions.length >= 3) break;
    if (usedPrimarySets.has(cand.primaryKey)) continue;
    // Avoid picking two 2-item combos that share the exact same lead item if plenty of variety exists
    usedPrimarySets.add(cand.primaryKey);

    const headline = cand.components
      .map(c => `${c.quantity}${c.unit ? ' ' + c.unit : '×'} ${c.itemLabel}`)
      .join(' + ');
    const optHash = createHash('sha1')
      .update(`${tracker.id}|${localDate}|${headline}`)
      .digest('hex')
      .slice(0, 12);

    const projectedTotals = gaps.map(g => {
      const proj = round2(g.actual + (cand.added[g.field] ?? 0));
      const inZone =
        (g.floor === null || proj >= g.floor - 0.5) &&
        (g.ceiling === null || proj <= g.ceiling + 0.5);
      return {
        field: g.field,
        label: g.label,
        unit: g.unit,
        projected: proj,
        targetDisplay: formatTargetDisplay(g),
        inZone
      };
    });

    chosenOptions.push({
      optionId: `sol_${optHash}`,
      rank: chosenOptions.length + 1,
      headline,
      components: cand.components,
      addedMetrics: cand.added,
      projectedTotals,
      allGoalsMet: cand.allMet,
      score: round2(Math.max(0, 100 - cand.penalty * 25))
    });
  }

  return {
    eligible: true,
    tableName: tracker.name,
    trackerId: tracker.id,
    localDate,
    availableTables: eligibleTables.map(e => e.tracker.name),
    gaps,
    allAlreadyMet,
    options: chosenOptions
  };
}

/** Execute one solved combination option in 1 tap (<100ms, ₹0 AI cost). */
export async function executeSolvedOption(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    tableName?: string | undefined;
    optionId: string;
    timeZone?: string | undefined;
    now?: Date | undefined;
  }
): Promise<{
  ok: boolean;
  headline: string;
  insertedCount: number;
  entryIds: string[];
  updatedReport: RemainingSolverReport;
}> {
  const tz = input.timeZone || 'Asia/Kolkata';
  const now = input.now ?? new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);
  const part = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  const localDate = `${part('year')}-${part('month')}-${part('day')}`;
  const rawHour = part('hour') === '24' ? '00' : part('hour');
  const localTime = `${rawHour}:${part('minute')}`;

  const report = await solveRemainingDailyTargets(pool, workspace, owner, {
    tableName: input.tableName,
    localDate
  });
  const option = report.options.find(o => o.optionId === input.optionId);
  if (!option) {
    throw new Error('Solved option changed or expired — re-run solver to see fresh combinations.');
  }

  const trackers = await listTrackers(pool, workspace, owner);
  const tr = trackers.find(t => t.id === report.trackerId);
  if (!tr) throw new Error('Target table not found');
  const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
  const timeFieldSecondary = contract.fields.find(f => f.type === 'time')?.name ?? null;

  const entryIds: string[] = [];
  for (let i = 0; i < option.components.length; i += 1) {
    const comp = option.components[i]!;
    const values: Record<string, unknown> = {
      ...comp.rowValues,
      [contract.timeField]: localDate,
      ...(timeFieldSecondary ? { [timeFieldSecondary]: localTime } : {})
    };
    const saved = await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      tr.id,
      values,
      now.toISOString(),
      tz,
      `solver-${option.optionId}-${now.getTime()}-${i}-${randomUUID().slice(0, 8)}`
    );
    entryIds.push(saved.id);
  }

  const updatedReport = await solveRemainingDailyTargets(pool, workspace, owner, {
    tableName: tr.name,
    localDate
  });
  return {
    ok: true,
    headline: option.headline,
    insertedCount: entryIds.length,
    entryIds,
    updatedReport
  };
}
