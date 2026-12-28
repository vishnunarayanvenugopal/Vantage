import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { Message } from '../../builder/src/contracts.js';
import { readProfile, saveProfile } from './profile-read.js';
import { selectTrackerEntries } from './store-adapter.js';
import { evaluateGoal, listGoals, removeGoal, saveGoal, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { readTableSettings } from './table-settings.js';
import { listTrackers, reviseTracker, saveEntry, trackerContract } from './trackers.js';

/**
 * Generic Target Evaluation & Objective-Based Parameter Alignment Engine.
 *
 * Code knows tables, fields, units, rolling trends, formulas, profile parameters,
 * and goals. It knows zero subjects, table names, or domain formulas.
 * Every proposed change waits in memory until the person approves it.
 */

export type AlignmentGenerate = (
  messages: readonly Message[],
  seed: number
) => Promise<{ text: string; model: string | null }>;

export type TargetAlignmentChange = {
  id: string;
  kind: 'update_goal' | 'create_goal' | 'remove_goal' | 'update_profile_value';
  goalId?: string | undefined;
  trackerId?: string | undefined;
  tableName: string;
  field?: string | undefined;
  formula?: string | undefined;
  label: string;
  unit: string;
  period: 'day' | 'week' | 'month' | 'entry';
  measure?: 'sum' | 'average' | 'latest' | undefined;
  currentDisplay: string;
  comparator?: 'at-least' | 'at-most' | 'between' | undefined;
  value?: number | undefined;
  valueHigh?: number | undefined;
  proposedDisplay: string;
  profileValueName?: string | undefined;
  reason: string;
};

export type TargetAlignmentProposal = {
  proposalId: string;
  workspace: string;
  owner: string;
  localDate: string;
  requestedObjective: string;
  model: string | null;
  headline: string;
  diagnosis: string;
  currentGoalText: string | null;
  proposedGoalText: string | null;
  currentActivity: number | null;
  proposedActivity: number | null;
  changes: TargetAlignmentChange[];
  keptCount: number;
  keptSummary: string;
  driftSignals: string[];
  createdAt: string;
  expiresAt: number;
};

const PROPOSAL_TTL_MS = 45 * 60 * 1000;
const proposalStore = new Map<string, TargetAlignmentProposal>();

function pruneProposals(now = Date.now()): void {
  for (const [id, rec] of proposalStore) {
    if (rec.expiresAt <= now) proposalStore.delete(id);
  }
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function shiftIsoDay(dayText: string, deltaDays: number): string {
  const dt = new Date(`${dayText}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function formatGoalDisplay(
  comparator: string,
  val: number,
  valHigh?: number | undefined,
  unit = '',
  period = 'day'
): string {
  const u = unit ? ` ${unit}` : '';
  const p = period ? ` / ${period}` : '';
  if (comparator === 'between' && valHigh !== undefined) {
    return `${round2(val)} – ${round2(valHigh)}${u}${p}`;
  }
  if (comparator === 'at-most') {
    return `≤ ${round2(val)}${u}${p}`;
  }
  return `≥ ${round2(val)}${u}${p}`;
}

export async function collectWorkspaceTargetStatus(
  pool: Pool,
  workspace: string,
  owner: string,
  localDate: string,
  scopeTable?: string
) {
  const profile = await readProfile(pool, workspace, owner);
  const allTrackers = await listTrackers(pool, workspace, owner);
  const trackers = scopeTable
    ? allTrackers.filter(t => t.name.toLowerCase() === scopeTable.trim().toLowerCase())
    : allTrackers;

  const day7Start = shiftIsoDay(localDate, -6);
  const day21Start = shiftIsoDay(localDate, -20);

  const tableSummaries = [];
  const driftSignals: string[] = [];
  let totalGoals = 0;

  for (const tracker of trackers) {
    const contract = trackerContract.parse({
      name: tracker.name,
      timeField: tracker.timeField,
      fields: tracker.fields
    });
    const settings = await readTableSettings(pool, workspace, owner, tracker.id).catch(() => undefined);
    const storedEntries = await selectTrackerEntries(
      pool,
      workspace,
      owner,
      tracker.name,
      '1970-01-01T00:00:00.000Z',
      350
    ).catch(() => []);

    const rows: TableRow[] = storedEntries.map(e => ({
      id: e.id,
      at: e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt),
      values: e.values ?? {}
    }));

    const goals = await listGoals(pool, workspace, owner, tracker.id).catch(() => [] as TableGoal[]);
    totalGoals += goals.length;

    const numericFields = contract.fields.filter(
      f => ['number', 'count', 'money', 'percent', 'duration'].includes(f.type) && f.name !== contract.timeField
    );

    const hasTextKey = contract.fields.some(f => f.type === 'text' && f.name !== contract.timeField);
    const fieldStats = [];

    for (const nf of numericFields.slice(0, 14)) {
      const byDay = new Map<string, number[]>();
      for (const entry of storedEntries) {
        const d = String(entry.values?.[contract.timeField] ?? '').slice(0, 10);
        const raw = entry.values?.[nf.name];
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || raw === null || raw === undefined || raw === '') continue;
        const num = Number(raw);
        if (!Number.isFinite(num)) continue;
        const arr = byDay.get(d) ?? [];
        arr.push(num);
        byDay.set(d, arr);
      }
      if (!byDay.size) continue;

      const sortedDays = [...byDay.keys()].sort();
      // Multi-entry keyed logs aggregate daily sum; single-reading logs use daily latest
      const dailyVal = (d: string) => {
        const list = byDay.get(d) ?? [];
        if (!list.length) return 0;
        return hasTextKey && nf.type !== 'percent'
          ? list.reduce((a, b) => a + b, 0)
          : list[list.length - 1]!;
      };

      const earliestDay = sortedDays[0]!;
      const latestDay = sortedDays[sortedDays.length - 1]!;
      const earliestVal = round2(dailyVal(earliestDay));
      const latestVal = round2(dailyVal(latestDay));

      const recent7Days = sortedDays.filter(d => d >= day7Start && d <= localDate);
      const prior14Days = sortedDays.filter(d => d >= day21Start && d < day7Start);
      const mean7d = recent7Days.length
        ? round2(recent7Days.reduce((acc, d) => acc + dailyVal(d), 0) / recent7Days.length)
        : null;
      const meanPrior14d = prior14Days.length
        ? round2(prior14Days.reduce((acc, d) => acc + dailyVal(d), 0) / prior14Days.length)
        : null;

      if (
        !hasTextKey &&
        sortedDays.length >= 4 &&
        earliestVal !== 0 &&
        mean7d !== null &&
        Math.abs((mean7d - earliestVal) / Math.abs(earliestVal)) >= 0.025
      ) {
        const pct = round2(((mean7d - earliestVal) / Math.abs(earliestVal)) * 100);
        if (driftSignals.length < 6) {
          driftSignals.push(
            `${tracker.name} · ${nf.label}: shifted ${pct > 0 ? '+' : ''}${pct}% (${earliestVal} → ${mean7d}${nf.unit ? ' ' + nf.unit : ''})`
          );
        }
      }

      fieldStats.push({
        field: nf.name,
        label: nf.label,
        unit: nf.unit ?? '',
        dailyAggregation: hasTextKey && nf.type !== 'percent' ? 'sum' : 'latest',
        activeDaysTotal: sortedDays.length,
        earliest: { date: earliestDay, value: earliestVal },
        latest: { date: latestDay, value: latestVal },
        recent7dMean: mean7d,
        recent7dActiveDays: recent7Days.length,
        prior14dMean: meanPrior14d
      });
    }

    const goalSummaries = goals.map(g => {
      let actual: number | null = null;
      let relation: string | null = null;
      if (g.field) {
        try {
          const ev = evaluateGoal(contract, rows, g, localDate);
          actual = ev.actual !== null ? round2(ev.actual) : null;
          relation = ev.relation;
        } catch {
          /* formula or cross-table goal */
        }
      }
      const fldMeta = g.field ? contract.fields.find(f => f.name === g.field) : undefined;
      const unit = fldMeta?.unit ?? '';
      return {
        goalId: g.id,
        field: g.field ?? null,
        formula: g.formula ?? null,
        label: fldMeta?.label ?? g.formula ?? g.field ?? 'Target',
        unit,
        comparator: g.comparator,
        value: g.value,
        valueHigh: g.valueHigh ?? null,
        period: g.period,
        measure: g.measure ?? null,
        note: g.note ?? '',
        createdAt: g.createdAt.slice(0, 10),
        currentActual: actual,
        currentRelation: relation,
        display: formatGoalDisplay(g.comparator, g.value, g.valueHigh, unit, g.period)
      };
    });

    if (fieldStats.length > 0 || goalSummaries.length > 0 || (settings?.calculations?.length ?? 0) > 0) {
      tableSummaries.push({
        trackerId: tracker.id,
        tableName: tracker.name,
        entryCount: storedEntries.length,
        fields: fieldStats,
        calculations: (settings?.calculations ?? []).map(c => ({
          name: c.name,
          unit: c.unit ?? '',
          expression: c.expression
        })),
        goals: goalSummaries
      });
    }
  }

  return {
    localDate,
    profile: {
      heightCm: profile.heightCm,
      age: profile.age,
      gender: profile.gender,
      activity: profile.activity,
      goal: profile.goal,
      values: profile.values,
      facts: profile.facts.slice(0, 16)
    },
    activeGoalCount: totalGoals,
    tableCount: tableSummaries.length,
    driftSignals,
    tables: tableSummaries
  };
}

const rawModelChangeSchema = z.object({
  kind: z.enum(['update_goal', 'create_goal', 'remove_goal', 'update_profile_value']),
  goalId: z.string().optional().nullable(),
  tableName: z.string().min(1).max(80),
  field: z.string().max(40).optional().nullable(),
  formula: z.string().max(40).optional().nullable(),
  label: z.string().min(1).max(80),
  unit: z.string().max(24).optional().nullable(),
  period: z.enum(['day', 'week', 'month', 'entry']).optional().nullable(),
  measure: z.enum(['sum', 'average', 'latest']).optional().nullable(),
  currentDisplay: z.string().max(120).optional().nullable(),
  comparator: z.enum(['at-least', 'at-most', 'between']).optional().nullable(),
  value: z.number().finite().optional().nullable(),
  valueHigh: z.number().finite().optional().nullable(),
  profileValueName: z.string().max(40).optional().nullable(),
  reason: z.string().min(3).max(260)
});

const rawModelResponseSchema = z.object({
  headline: z.string().min(3).max(140),
  diagnosis: z.string().min(10).max(900),
  proposedGoalText: z.string().max(200).optional().nullable(),
  proposedActivity: z.number().min(1).max(2.5).optional().nullable(),
  changes: z.array(rawModelChangeSchema).max(20),
  keptCount: z.number().int().nonnegative().optional().nullable(),
  keptSummary: z.string().max(400).optional().nullable()
});

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const s = trimmed.indexOf('{');
  const e = trimmed.lastIndexOf('}');
  const slice = s >= 0 && e > s ? trimmed.slice(s, e + 1) : trimmed;
  return JSON.parse(slice);
}

export async function evaluateWorkspaceTargets(options: {
  pool: Pool;
  workspace: string;
  owner: string;
  localDate: string;
  objective?: string | undefined;
  scopeTable?: string | undefined;
  generate: AlignmentGenerate;
}): Promise<TargetAlignmentProposal> {
  pruneProposals();
  const digest = await collectWorkspaceTargetStatus(
    options.pool,
    options.workspace,
    options.owner,
    options.localDate,
    options.scopeTable
  );

  const requestedObjective = (options.objective ?? '').trim();

  const systemPrompt = [
    '[HIGH_REASONING_TASK]',
    'You are Vantage Target Alignment Auditor, a rigorous quantitative parameter-calibration engine.',
    'You inspect a user workspace containing profile parameters, tracked tables, rolling 7-day vs prior-14-day vs baseline numeric trends, cross-table calculations, and stored goals.',
    'Your task:',
    '1. Audit whether current stored goals and profile parameters remain coherent and optimal given:',
    '   (a) Any user-requested objective shift (for example: switching from reduction to maintenance, switching to sustainable balance, stepping up performance, or adjusting a specific table), OR',
    '   (b) Measured progress/drift in underlying tracked series since baseline, mathematical contradictions between two or more targets, missing lower/upper bounds (`between` vs single-sided `at-most`/`at-least`), or empirical discrepancy between assumed profile multipliers and actual observed rates of change.',
    '2. Propose ONLY concrete, mathematically consistent parameter adjustments backed by the provided numbers. Keep well-calibrated targets untouched.',
    '3. Every `update_goal` or `remove_goal` MUST cite an exact `goalId` and `tableName` from the input digest. Every `create_goal` MUST name an exact `tableName` and either an existing `field` or an existing `formula` on that table.',
    '4. For `between` comparator, provide both `value` (low) and `valueHigh` (high) with `value <= valueHigh`. For `at-least` or `at-most`, omit `valueHigh` (or set null).',
    '5. If the user is changing their overall objective (or if stored profile goal text contradicts the aligned parameters), provide an updated concise `proposedGoalText` (<= 200 chars); otherwise null. Only set `proposedActivity` (1.0 to 2.5) if observed multi-week trends clearly show the stored activity multiplier is miscalibrated; otherwise null.',
    '6. Return JSON ONLY matching shape:',
    '{"headline":"string","diagnosis":"2-3 plain sentences with concrete figures from their data","proposedGoalText":"string|null","proposedActivity":number|null,"changes":[{"kind":"update_goal"|"create_goal"|"remove_goal"|"update_profile_value","goalId":"uuid|null","tableName":"string","field":"string|null","formula":"string|null","label":"string","unit":"string","period":"day"|"week"|"month"|"entry","measure":"sum"|"average"|"latest"|null,"currentDisplay":"string","comparator":"at-least"|"at-most"|"between","value":number,"valueHigh":number|null,"profileValueName":"string|null","reason":"1 concise plain-English sentence"}],"keptCount":number,"keptSummary":"short plain sentence"}'
  ].join('\n');

  const userPayload = JSON.stringify({
    requestedObjective: requestedObjective || 'Audit current targets against latest measurements, rolling trends, and check for mathematical consistency or needed realignment.',
    scopeTable: options.scopeTable || null,
    workspaceDigest: digest
  });

  const gen = await options.generate(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPayload }
    ],
    73
  );

  const parsed = rawModelResponseSchema.parse(extractJsonObject(gen.text));
  const tableByLower = new Map(digest.tables.map(t => [t.tableName.toLowerCase(), t]));

  const validChanges: TargetAlignmentChange[] = [];
  for (const [idx, ch] of parsed.changes.entries()) {
    if (ch.kind === 'update_profile_value') {
      if (!ch.profileValueName || ch.value == null) continue;
      const existingPv = digest.profile.values.find(
        v => v.name.toLowerCase() === ch.profileValueName!.toLowerCase()
      );
      const u = (ch.unit ?? existingPv?.unit ?? '').trim();
      validChanges.push({
        id: `chg-${idx + 1}`,
        kind: 'update_profile_value',
        tableName: 'Profile',
        label: ch.label || ch.profileValueName,
        unit: u,
        period: 'day',
        currentDisplay: existingPv ? `${existingPv.value}${u ? ' ' + u : ''}` : 'Not set',
        value: round2(ch.value),
        proposedDisplay: `${round2(ch.value)}${u ? ' ' + u : ''}`,
        profileValueName: ch.profileValueName,
        reason: ch.reason
      });
      continue;
    }

    const tbl = tableByLower.get(ch.tableName.toLowerCase());
    if (!tbl) continue;

    const existingGoal = ch.goalId ? tbl.goals.find(g => g.goalId === ch.goalId) : undefined;
    if ((ch.kind === 'update_goal' || ch.kind === 'remove_goal') && !existingGoal) continue;

    const period = (ch.period ?? existingGoal?.period ?? 'day') as 'day' | 'week' | 'month' | 'entry';
    const unit = (ch.unit ?? existingGoal?.unit ?? '').trim();

    if (ch.kind === 'remove_goal' && existingGoal) {
      validChanges.push({
        id: `chg-${idx + 1}`,
        kind: 'remove_goal',
        goalId: existingGoal.goalId,
        trackerId: tbl.trackerId,
        tableName: tbl.tableName,
        ...(existingGoal.field ? { field: existingGoal.field } : {}),
        ...(existingGoal.formula ? { formula: existingGoal.formula } : {}),
        label: ch.label || existingGoal.label,
        unit,
        period,
        currentDisplay: existingGoal.display,
        proposedDisplay: 'Remove target',
        reason: ch.reason
      });
      continue;
    }

    const comp = (ch.comparator ?? existingGoal?.comparator ?? 'at-least') as 'at-least' | 'at-most' | 'between';
    if (ch.value == null) continue;
    const lowVal = round2(ch.value);
    const highVal = comp === 'between'
      ? round2(ch.valueHigh != null ? ch.valueHigh : lowVal)
      : undefined;
    if (comp === 'between' && (highVal === undefined || highVal < lowVal)) continue;

    const fieldName = (ch.field ?? existingGoal?.field ?? '') || undefined;
    const formulaName = !fieldName ? ((ch.formula ?? existingGoal?.formula ?? '') || undefined) : undefined;
    if (!fieldName && !formulaName) continue;

    const measure = (ch.measure ?? existingGoal?.measure ?? undefined) as 'sum' | 'average' | 'latest' | undefined;

    validChanges.push({
      id: `chg-${idx + 1}`,
      kind: existingGoal ? 'update_goal' : 'create_goal',
      ...(existingGoal ? { goalId: existingGoal.goalId } : {}),
      trackerId: tbl.trackerId,
      tableName: tbl.tableName,
      ...(fieldName ? { field: fieldName } : {}),
      ...(formulaName ? { formula: formulaName } : {}),
      label: ch.label || existingGoal?.label || fieldName || formulaName || 'Target',
      unit,
      period,
      ...(measure ? { measure } : {}),
      currentDisplay: existingGoal ? existingGoal.display : (ch.currentDisplay || 'None'),
      comparator: comp,
      value: lowVal,
      ...(highVal !== undefined ? { valueHigh: highVal } : {}),
      proposedDisplay: formatGoalDisplay(comp, lowVal, highVal, unit, period),
      reason: ch.reason
    });
  }

  const proposalId = randomUUID();
  const proposal: TargetAlignmentProposal = {
    proposalId,
    workspace: options.workspace,
    owner: options.owner,
    localDate: options.localDate,
    requestedObjective,
    model: gen.model,
    headline: parsed.headline,
    diagnosis: parsed.diagnosis,
    currentGoalText: digest.profile.goal,
    proposedGoalText:
      parsed.proposedGoalText && parsed.proposedGoalText.trim() && parsed.proposedGoalText.trim() !== digest.profile.goal
        ? parsed.proposedGoalText.trim().slice(0, 200)
        : null,
    currentActivity: digest.profile.activity,
    proposedActivity:
      parsed.proposedActivity != null &&
      Number.isFinite(parsed.proposedActivity) &&
      parsed.proposedActivity !== digest.profile.activity
        ? round2(parsed.proposedActivity)
        : null,
    changes: validChanges,
    keptCount: parsed.keptCount ?? Math.max(0, digest.activeGoalCount - validChanges.length),
    keptSummary: parsed.keptSummary ?? '',
    driftSignals: digest.driftSignals,
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + PROPOSAL_TTL_MS
  };

  proposalStore.set(proposalId, proposal);
  return proposal;
}

/**
 * A realigned goal on a field replaces that field's limit. Clear the limit in the table's contract first,
 * so the old limit cannot come back as a second target. Returns the table id the goal should be saved under.
 */
async function clearShadowedLimit(
  pool: Pool,
  workspace: string,
  owner: string,
  tableName: string,
  field: string,
  fallbackTableId: string
): Promise<string> {
  const trackers = await listTrackers(pool, workspace, owner).catch(() => []);
  const current = trackers.find(t => t.name.toLowerCase() === tableName.toLowerCase());
  if (!current || !current.fields.some(f => f.name === field && f.limit)) return fallbackTableId;
  const revised = await reviseTracker(pool, workspace, owner, current.name, { unlimit: field });
  return revised.id;
}

export async function applyTargetAlignmentProposal(options: {
  pool: Pool;
  workspace: string;
  owner: string;
  proposalId: string;
  selectedIds?: string[] | undefined;
  applyProfileChanges?: boolean | undefined;
}): Promise<{
  appliedCount: number;
  profileUpdated: boolean;
  loggedDecisionRow: boolean;
  headline: string;
}> {
  pruneProposals();
  const proposal = proposalStore.get(options.proposalId);
  if (!proposal || proposal.workspace !== options.workspace || proposal.owner !== options.owner) {
    throw new Error('This alignment proposal expired or was already applied. Run a fresh evaluation.');
  }

  const chosenSet = Array.isArray(options.selectedIds)
    ? new Set(options.selectedIds)
    : new Set(proposal.changes.map(c => c.id));
  const shouldApplyProfile = options.applyProfileChanges !== false;

  const selected = proposal.changes.filter(c => chosenSet.has(c.id));
  let appliedCount = 0;

  for (const ch of selected) {
    if (ch.kind === 'remove_goal' && ch.goalId) {
      await removeGoal(options.pool, options.workspace, options.owner, ch.goalId).catch(() => undefined);
      appliedCount += 1;
      continue;
    }

    if ((ch.kind === 'update_goal' || ch.kind === 'create_goal') && ch.trackerId && ch.comparator && ch.value !== undefined) {
      if (ch.kind === 'update_goal' && ch.goalId) {
        await removeGoal(options.pool, options.workspace, options.owner, ch.goalId).catch(() => undefined);
      }
      const tableId = ch.field
        ? await clearShadowedLimit(options.pool, options.workspace, options.owner, ch.tableName, ch.field, ch.trackerId)
        : ch.trackerId;
      await saveGoal(options.pool, {
        workspace: options.workspace,
        owner: options.owner,
        table: tableId,
        ...(ch.field ? { field: ch.field } : {}),
        ...(ch.formula ? { formula: ch.formula } : {}),
        comparator: ch.comparator,
        value: ch.value,
        ...(ch.comparator === 'between' && ch.valueHigh !== undefined ? { valueHigh: ch.valueHigh } : {}),
        period: ch.period,
        ...(ch.measure ? { measure: ch.measure } : {}),
        note: `Aligned ${proposal.localDate}: ${ch.reason}`.slice(0, 480)
      });
      appliedCount += 1;
    }
  }

  const profileValueUpdates = selected.filter(c => c.kind === 'update_profile_value' && c.profileValueName && c.value !== undefined);
  let profileUpdated = false;
  if (
    shouldApplyProfile &&
    (proposal.proposedGoalText !== null || proposal.proposedActivity !== null || profileValueUpdates.length > 0)
  ) {
    const current = await readProfile(options.pool, options.workspace, options.owner);
    const nextValues = [...current.values];
    for (const pv of profileValueUpdates) {
      const idx = nextValues.findIndex(v => v.name.toLowerCase() === pv.profileValueName!.toLowerCase());
      const entry = {
        name: pv.profileValueName!,
        value: pv.value!,
        ...(pv.unit ? { unit: pv.unit } : {})
      };
      if (idx >= 0) nextValues[idx] = entry;
      else nextValues.push(entry);
      appliedCount += 1;
    }
    await saveProfile(options.pool, options.workspace, {
      heightCm: current.heightCm,
      age: current.age,
      gender: current.gender,
      goal: proposal.proposedGoalText ?? current.goal,
      activity: proposal.proposedActivity ?? current.activity,
      values: nextValues
    });
    profileUpdated = true;
  }

  // Generic audit-trail logging: if the workspace has any tracker with `decision`, `before_state`, and `after_state` fields, record an entry automatically.
  let loggedDecisionRow = false;
  if (appliedCount > 0 || profileUpdated) {
    const trackers = await listTrackers(options.pool, options.workspace, options.owner).catch(() => []);
    const logTable = trackers.find(t => {
      const names = new Set(t.fields.map(f => f.name));
      return names.has('decision') && names.has('before_state') && names.has('after_state');
    });
    if (logTable) {
      const fieldNames = new Set(logTable.fields.map(f => f.name));
      const beforeSummary = selected.map(c => `${c.label}: ${c.currentDisplay}`).join('; ').slice(0, 190);
      const afterSummary = selected.map(c => `${c.label}: ${c.proposedDisplay}`).join('; ').slice(0, 190);
      const rowValues: Record<string, unknown> = {
        [logTable.timeField]: proposal.localDate,
        decision: (proposal.requestedObjective || proposal.headline).slice(0, 160),
        before_state: beforeSummary || (proposal.currentGoalText ?? '').slice(0, 190),
        after_state: afterSummary || (proposal.proposedGoalText ?? '').slice(0, 190)
      };
      if (fieldNames.has('review_on')) rowValues.review_on = shiftIsoDay(proposal.localDate, 21);
      if (fieldNames.has('status')) rowValues.status = 'Active';
      if (fieldNames.has('evaluation_notes')) rowValues.evaluation_notes = proposal.diagnosis.slice(0, 190);

      await saveEntry(
        options.pool,
        options.workspace,
        options.owner,
        options.owner,
        logTable.id,
        rowValues,
        new Date().toISOString(),
        'UTC',
        `target-align-${proposal.proposalId}`
      ).then(() => { loggedDecisionRow = true; }).catch(() => undefined);
    }
  }

  proposalStore.delete(options.proposalId);
  return {
    appliedCount,
    profileUpdated,
    loggedDecisionRow,
    headline: proposal.headline
  };
}
