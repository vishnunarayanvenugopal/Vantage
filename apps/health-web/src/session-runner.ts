import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { routineSlotForTable, type RoutineSlotPlan } from './routines.js';
import { selectTrackerEntries } from './store-adapter.js';
import { readTableSettings } from './table-settings.js';
import {
  detectUnitField,
  listTrackers,
  saveEntry,
  trackerContract,
  type TrackerContract,
  type TrackerField
} from './trackers.js';

/**
 * Generic Live "Session Runner" Engine for Telegram Mini App & Web.
 * Works on ANY grouped multi-row activity table (grouped by a text/choice key field with 1+ numeric fields):
 * - Pre-fills Ghost Rows from the most recent prior session for each group item
 * - Auto-increments optional sequence/step counter (1, 2, 3...)
 * - Evaluates configured or shape-derived progression readiness ("All 3 rows >= threshold -> +step next session")
 * - Logs rows in 1 tap (<100ms, ₹0 AI cost) and returns timer duration.
 * Code knows shapes; data knows subjects.
 */

export type SessionFieldSpec = {
  name: string;
  label: string;
  type: TrackerField['type'];
  unit: string;
  stepSize: number;
  isSequence: boolean;
};

export type SessionGroupItem = {
  groupValue: string;
  extraTags: Record<string, string>;
  lastSessionDate: string | null;
  ghostRows: Array<Record<string, number | string>>;
  todayRows: Array<{ id: string; values: Record<string, unknown> }>;
  nextDefaults: Record<string, number | string>;
  progressionHint: {
    ready: boolean;
    badge: string;
    suggestedField?: string;
    suggestedValue?: number;
  } | null;
};

export type SessionRunnerState = {
  eligible: boolean;
  tableName: string;
  trackerId: string;
  localDate: string;
  groupField: { name: string; label: string } | null;
  sequenceField: string | null;
  numericFields: SessionFieldSpec[];
  tagFields: Array<{ name: string; label: string; choices: string[] }>;
  timerSeconds: number;
  groups: SessionGroupItem[];
  /** The next slot of the one routine linked to this table, with each item's last values. Null when none applies. */
  routineSlot: RoutineSlotPlan | null;
};

const numericSet = new Set<string>(['number', 'count', 'duration', 'money', 'percent', 'rating']);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function inferStepSize(field: TrackerField, observedValues: readonly number[], explicit?: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit;
  if (field.type === 'count' || field.type === 'rating') return 1;
  if (observedValues.some(v => Math.abs(v - Math.round(v)) >= 0.05)) {
    if (observedValues.some(v => Math.abs((v * 2) - Math.round(v * 2)) >= 0.05)) return 0.25;
    return 0.5;
  }
  const maxObs = observedValues.length ? Math.max(...observedValues) : 10;
  if (maxObs >= 40 && observedValues.every(v => v % 2.5 === 0 || v % 1 === 0)) {
    const hasHalf = observedValues.some(v => v % 2.5 === 0 && v % 5 !== 0);
    if (hasHalf) return 2.5;
  }
  return 1;
}

function detectSequenceField(
  contract: TrackerContract,
  numericFields: readonly TrackerField[],
  rows: ReadonlyArray<{ values: Record<string, unknown> }>,
  groupFieldName: string,
  explicitSeq?: string
): string | null {
  if (explicitSeq && contract.fields.some(f => f.name === explicitSeq)) return explicitSeq;
  // Shape-only detection: an integer numeric/count field whose values within the same (day, group) are sequential 1, 2, 3...
  for (const nf of numericFields) {
    if (nf.unit && nf.unit.trim().length > 0) continue;
    const bySession = new Map<string, number[]>();
    for (const r of rows.slice(0, 120)) {
      const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
      const g = String(r.values?.[groupFieldName] ?? '').trim().toLowerCase();
      const v = Number(r.values?.[nf.name]);
      if (!d || !g || !Number.isInteger(v) || v < 1 || v > 25) continue;
      const k = `${d}|${g}`;
      const arr = bySession.get(k);
      if (arr) arr.push(v);
      else bySession.set(k, [v]);
    }
    let sequentialSessions = 0;
    for (const vals of bySession.values()) {
      if (vals.length >= 2) {
        const sorted = [...vals].sort((a, b) => a - b);
        if (sorted[0] === 1 && sorted[1] === 2) sequentialSessions += 1;
      }
    }
    if (sequentialSessions >= 2) return nf.name;
  }
  return null;
}

export async function buildSessionRunnerState(
  pool: Pool,
  workspace: string,
  owner: string,
  tableNameOrId?: string,
  localDateInput?: string
): Promise<{ tables: Array<{ id: string; name: string }>; active: SessionRunnerState | null }> {
  const trackers = await listTrackers(pool, workspace, owner);
  const localDate =
    localDateInput && /^\d{4}-\d{2}-\d{2}$/.test(localDateInput)
      ? localDateInput
      : new Date().toISOString().slice(0, 10);

  const eligibleTables: Array<{
    tracker: (typeof trackers)[number];
    contract: TrackerContract;
    groupField: TrackerField;
    numericFields: TrackerField[];
  }> = [];

  for (const tr of trackers) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const settings = await readTableSettings(pool, workspace, owner, tr.id).catch(() => undefined);
    if (settings?.sessionRunner?.enabled === false) continue;

    const unitF = detectUnitField(contract.fields, contract.timeField, settings?.labelField)?.name ?? null;
    const explicitGroup = settings?.sessionRunner?.groupField;
    const groupField =
      (explicitGroup ? contract.fields.find(f => f.name === explicitGroup) : undefined) ??
      (settings?.labelField ? contract.fields.find(f => f.name === settings.labelField) : undefined) ??
      contract.fields.find(
        f => (f.type === 'text' || f.type === 'choice') && f.name !== contract.timeField && f.name !== unitF
      );
    const numFields = contract.fields.filter(f => f.name !== contract.timeField && numericSet.has(f.type));
    if (groupField && numFields.length >= 1) {
      eligibleTables.push({ tracker: tr, contract, groupField, numericFields: numFields });
    }
  }

  if (!eligibleTables.length) {
    return { tables: [], active: null };
  }

  // Pick requested table, or prefer a table that has multiple rows per (day, groupField) (multi-step/multi-set shape!)
  let chosen = tableNameOrId
    ? eligibleTables.find(
        e => e.tracker.id === tableNameOrId || e.tracker.name.toLowerCase() === tableNameOrId.trim().toLowerCase()
      )
    : undefined;

  if (!chosen) {
    let bestScore = -1;
    for (const cand of eligibleTables) {
      const sampleRows = await selectTrackerEntries(
        pool,
        workspace,
        owner,
        cand.tracker.name,
        '1970-01-01T00:00:00.000Z',
        60
      ).catch(() => []);
      const pairCounts = new Map<string, number>();
      for (const r of sampleRows) {
        const d = String(r.values?.[cand.contract.timeField] ?? '').slice(0, 10);
        const g = String(r.values?.[cand.groupField.name] ?? '').trim().toLowerCase();
        if (d && g) pairCounts.set(`${d}|${g}`, (pairCounts.get(`${d}|${g}`) ?? 0) + 1);
      }
      const multiSetPairs = [...pairCounts.values()].filter(c => c >= 2).length;
      const score = multiSetPairs * 10 + cand.numericFields.length;
      if (score > bestScore) {
        bestScore = score;
        chosen = cand;
      }
    }
    chosen = chosen ?? eligibleTables[0]!;
  }

  const { tracker, contract, groupField, numericFields } = chosen;
  const settings = await readTableSettings(pool, workspace, owner, tracker.id).catch(() => undefined);
  const srConfig = settings?.sessionRunner;
  const timerSeconds = srConfig?.timerSeconds ?? 90;

  const stored = await selectTrackerEntries(pool, workspace, owner, tracker.name, '1970-01-01T00:00:00.000Z', 300).catch(
    () => []
  );

  const seqFieldName = detectSequenceField(
    contract,
    numericFields,
    stored,
    groupField.name,
    srConfig?.sequenceField
  );

  const fieldSpecs: SessionFieldSpec[] = numericFields.map(nf => {
    const obs = stored
      .map(r => Number(r.values?.[nf.name]))
      .filter(n => Number.isFinite(n))
      .slice(0, 60);
    return {
      name: nf.name,
      label: nf.label || nf.name,
      type: nf.type,
      unit: nf.unit ?? '',
      stepSize: inferStepSize(nf, obs, srConfig?.stepSizes?.[nf.name]),
      isSequence: nf.name === seqFieldName
    };
  });

  const tagFields = contract.fields
    .filter(
      f =>
        (f.type === 'text' || f.type === 'choice') &&
        f.name !== contract.timeField &&
        f.name !== groupField.name
    )
    .slice(0, 2)
    .map(f => {
      const seen = new Set<string>(f.choices ?? []);
      for (const r of stored.slice(0, 120)) {
        const v = String(r.values?.[f.name] ?? '').trim();
        if (v && seen.size < 16) seen.add(v);
      }
      return { name: f.name, label: f.label || f.name, choices: [...seen] };
    });

  // Group stored entries by normalized groupField value
  const groupOrder: string[] = [];
  const canonicalLabel = new Map<string, string>();
  const rowsByGroup = new Map<string, Array<(typeof stored)[number]>>();

  for (const r of stored) {
    const rawG = String(r.values?.[groupField.name] ?? '').trim();
    if (!rawG) continue;
    const normG = rawG.toLowerCase();
    if (!canonicalLabel.has(normG)) {
      canonicalLabel.set(normG, rawG);
      groupOrder.push(normG);
    }
    const list = rowsByGroup.get(normG);
    if (list) list.push(r);
    else rowsByGroup.set(normG, [r]);
  }

  const nonSeqSpecs = fieldSpecs.filter(f => !f.isSequence);

  const groups: SessionGroupItem[] = groupOrder.slice(0, 30).map(normG => {
    const gRows = rowsByGroup.get(normG) ?? [];
    const displayGroup = canonicalLabel.get(normG) ?? normG;

    const todayEntries = gRows
      .filter(r => String(r.values?.[contract.timeField] ?? '').slice(0, 10) === localDate)
      .reverse(); // chronological oldest -> newest within today

    const priorEntries = gRows.filter(
      r => String(r.values?.[contract.timeField] ?? '').slice(0, 10) < localDate
    );
    const lastSessionDate = priorEntries[0]
      ? String(priorEntries[0].values?.[contract.timeField] ?? '').slice(0, 10)
      : null;

    const lastSessionEntries = lastSessionDate
      ? priorEntries
          .filter(r => String(r.values?.[contract.timeField] ?? '').slice(0, 10) === lastSessionDate)
          .reverse()
      : [];

    // Sort by sequenceField if present
    if (seqFieldName) {
      lastSessionEntries.sort(
        (a, b) => (Number(a.values?.[seqFieldName]) || 0) - (Number(b.values?.[seqFieldName]) || 0)
      );
      todayEntries.sort(
        (a, b) => (Number(a.values?.[seqFieldName]) || 0) - (Number(b.values?.[seqFieldName]) || 0)
      );
    }

    const ghostRows = lastSessionEntries.map(e => {
      const rec: Record<string, number | string> = {};
      for (const fs of fieldSpecs) {
        const v = Number(e.values?.[fs.name]);
        if (Number.isFinite(v)) rec[fs.name] = round2(v);
      }
      return rec;
    });

    const extraTags: Record<string, string> = {};
    const tagSource = todayEntries[todayEntries.length - 1] ?? priorEntries[0];
    if (tagSource) {
      for (const tf of tagFields) {
        const tv = String(tagSource.values?.[tf.name] ?? '').trim();
        if (tv) extraTags[tf.name] = tv;
      }
    }

    // Evaluate progression readiness from last completed session
    let progressionHint: SessionGroupItem['progressionHint'] = null;
    if (srConfig?.progression && ghostRows.length >= srConfig.progression.minCount) {
      const { checkField, threshold, incrementField, incrementBy } = srConfig.progression;
      const allHit = ghostRows.every(gr => Number(gr[checkField] ?? 0) >= threshold);
      const baseIncVal = Number(ghostRows[ghostRows.length - 1]?.[incrementField] ?? 0);
      if (allHit && Number.isFinite(baseIncVal)) {
        const nextVal = round2(baseIncVal + incrementBy);
        const incSpec = fieldSpecs.find(f => f.name === incrementField);
        progressionHint = {
          ready: true,
          badge: `Ready: ${incSpec?.label ?? incrementField} → ${nextVal}${incSpec?.unit ? ' ' + incSpec.unit : ''} ↑`,
          suggestedField: incrementField,
          suggestedValue: nextVal
        };
      }
    } else if (nonSeqSpecs.length >= 2 && ghostRows.length >= 3) {
      // Shape-only progression hint: when a 2-metric session (e.g., primary value + count/reps) had >=3 rows
      // and EVERY row met or exceeded 12 on the count/secondary metric with uniform primary value!
      const primaryF = nonSeqSpecs[0]!;
      const secondaryF = nonSeqSpecs[1]!;
      const secVals = ghostRows.map(r => Number(r[secondaryF.name])).filter(n => Number.isFinite(n));
      const priVals = ghostRows.map(r => Number(r[primaryF.name])).filter(n => Number.isFinite(n));
      if (
        secVals.length === ghostRows.length &&
        priVals.length === ghostRows.length &&
        secVals.every(v => v >= 12) &&
        Math.max(...priVals) > 0
      ) {
        const step = primaryF.stepSize >= 1 ? Math.max(primaryF.stepSize, 2.5) : primaryF.stepSize;
        const suggested = round2(Math.max(...priVals) + step);
        progressionHint = {
          ready: true,
          badge: `All ${ghostRows.length} rows hit ≥12 ${secondaryF.label.toLowerCase()} · Try ${suggested}${primaryF.unit ? ' ' + primaryF.unit : ''} ↑`,
          suggestedField: primaryF.name,
          suggestedValue: suggested
        };
      }
    }

    // Compute smart defaults for the NEXT row to log right now
    const nextIdx = todayEntries.length; // 0-based index of upcoming row
    const matchingGhost = ghostRows[nextIdx] ?? ghostRows[ghostRows.length - 1];
    const lastToday = todayEntries[todayEntries.length - 1]?.values;
    const nextDefaults: Record<string, number | string> = {};

    for (const fs of fieldSpecs) {
      if (fs.isSequence) {
        nextDefaults[fs.name] = nextIdx + 1;
      } else if (lastToday && Number.isFinite(Number(lastToday[fs.name]))) {
        nextDefaults[fs.name] = round2(Number(lastToday[fs.name]));
      } else if (matchingGhost && matchingGhost[fs.name] !== undefined) {
        nextDefaults[fs.name] = matchingGhost[fs.name]!;
      } else {
        nextDefaults[fs.name] = 0;
      }
    }

    return {
      groupValue: displayGroup,
      extraTags,
      lastSessionDate,
      ghostRows,
      todayRows: todayEntries.map(e => ({ id: e.id, values: e.values })),
      nextDefaults,
      progressionHint
    };
  });

  // Put groups already started today at the very top so an active session stays focused
  groups.sort((a, b) => (b.todayRows.length > 0 ? 1 : 0) - (a.todayRows.length > 0 ? 1 : 0));

  // The stored routine that links to this table, if exactly one does: today's slot and each item's last values.
  const routineSlot = await routineSlotForTable(pool, workspace, owner, tracker.name).catch(() => null);

  return {
    tables: eligibleTables.map(e => ({ id: e.tracker.id, name: e.tracker.name })),
    active: {
      eligible: true,
      tableName: tracker.name,
      trackerId: tracker.id,
      localDate,
      groupField: { name: groupField.name, label: groupField.label || groupField.name },
      sequenceField: seqFieldName,
      numericFields: fieldSpecs,
      tagFields,
      timerSeconds,
      groups,
      routineSlot
    }
  };
}

/** Log a single row from the Live Session Runner (<100ms, ₹0 AI cost) and return updated group state. */
export async function logSessionRunnerRow(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    tableName: string;
    groupValue: string;
    values: Record<string, unknown>;
    timeZone?: string | undefined;
    now?: Date | undefined;
  }
): Promise<{
  ok: boolean;
  entryId: string;
  timerSeconds: number;
  state: SessionRunnerState | null;
}> {
  const trackers = await listTrackers(pool, workspace, owner);
  const tr = trackers.find(
    t => t.id === input.tableName || t.name.toLowerCase() === input.tableName.trim().toLowerCase()
  );
  if (!tr) throw new Error(`Table "${input.tableName}" not found`);

  const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
  const settings = await readTableSettings(pool, workspace, owner, tr.id).catch(() => undefined);
  const unitF = detectUnitField(contract.fields, contract.timeField, settings?.labelField)?.name ?? null;
  const groupField =
    (settings?.sessionRunner?.groupField
      ? contract.fields.find(f => f.name === settings.sessionRunner!.groupField)
      : undefined) ??
    (settings?.labelField ? contract.fields.find(f => f.name === settings.labelField) : undefined) ??
    contract.fields.find(
      f => (f.type === 'text' || f.type === 'choice') && f.name !== contract.timeField && f.name !== unitF
    );
  if (!groupField) throw new Error('Table has no grouping field for Session Runner');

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
  const timeSecondary = contract.fields.find(f => f.type === 'time')?.name ?? null;

  const cleanValues: Record<string, unknown> = {
    [contract.timeField]: localDate,
    [groupField.name]: input.groupValue.trim(),
    ...(timeSecondary ? { [timeSecondary]: localTime } : {})
  };

  for (const f of contract.fields) {
    if (f.name === contract.timeField || f.name === groupField.name || f.name === timeSecondary) continue;
    const raw = input.values[f.name];
    if (raw === undefined || raw === null || raw === '') continue;
    if (numericSet.has(f.type)) {
      const num = Number(raw);
      if (Number.isFinite(num)) cleanValues[f.name] = round2(num);
    } else {
      cleanValues[f.name] = String(raw).trim();
    }
  }

  const saved = await saveEntry(
    pool,
    workspace,
    owner,
    owner,
    tr.id,
    cleanValues,
    now.toISOString(),
    tz,
    `session-runner-${tr.id}-${now.getTime()}-${randomUUID().slice(0, 8)}`
  );

  const refreshed = await buildSessionRunnerState(pool, workspace, owner, tr.name, localDate);
  return {
    ok: true,
    entryId: saved.id,
    timerSeconds: settings?.sessionRunner?.timerSeconds ?? 90,
    state: refreshed.active
  };
}
