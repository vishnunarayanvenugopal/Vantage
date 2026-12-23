import { z } from 'zod';
import type { Pool } from 'pg';
import type { PageSpec } from './page-spec.js';
import { listTrackers } from './trackers.js';
import { listGoals, goalSatisfied, type TableGoal } from './table-goals.js';
import { loadSettingsPage, parseCalculationView, viewCaption, type PageNumber } from './page-from-settings.js';

export type SummaryTone = 'good' | 'warn' | 'danger' | 'neutral';

export type MetricSummaryPayload = {
  title: string;
  primaryLabel: string;
  primaryValue: number | null;
  primaryDisplay: string;
  unit: string;
  targetLabel?: string;
  targetDisplay?: string;
  targetValue?: number | null;
  progress: number | null;
  progressCapped: boolean;
  tone: SummaryTone;
  missing?: boolean;
  footnote?: string | undefined;
  periodCaption?: string | undefined;
  /** How the number was worked out, or why it is missing. */
  detail?: string;
  rangeLow?: number;
  rangeHigh?: number;
  percent?: number | null;
  progressBaseline?: number | null;
  secondaries: Array<{ label: string; display: string; tone?: SummaryTone }>;
};

const fieldRef = z.object({ table: z.string().min(1).max(40), field: z.string().min(1).max(40) });

const secondarySchema = z.object({
  calculation: z.string().min(1).max(80),
  label: z.string().min(1).max(40).optional(),
  variant: z.enum(['plain', 'variance', 'remaining']).optional(),
  against: z.string().min(1).max(80).optional(),
  againstField: fieldRef.optional()
});

export const summarySpecSchema = z.object({
  primary: z.string().min(1).max(80),
  progress: z.string().min(1).max(80).optional(),
  progressField: fieldRef.optional(),
  primaryLabel: z.string().min(1).max(40).optional(),
  targetLabel: z.string().min(1).max(40).optional(),
  footnote: z.array(z.string().min(1).max(80)).max(6).optional(),
  role: z.string().min(1).max(20).optional(),
  /** fill: more is fine past target. cap: past target is over. range: inside a low–high band. */
  direction: z.enum(['fill', 'cap', 'range']).optional(),
  /** For range: colour when the value is above the high end. Default danger. */
  rangePast: z.enum(['good', 'warn', 'danger']).optional(),
  /** For range: colour when the value is below the low end. Default danger. */
  rangeShort: z.enum(['good', 'warn', 'danger']).optional(),
  /** Number that fills the bar. When omitted, the primary number fills it. */
  progressFrom: z.string().min(1).max(80).optional(),
  /** Starting reference calculation name for directional progress (e.g. baseline -> target). */
  baseline: z.string().min(1).max(80).optional(),
  size: z.enum(['lead', 'stat']).optional(),
  targetFrom: z.string().min(1).max(80).optional(),
  secondaries: z.array(secondarySchema).max(6)
});

export type SummarySpec = z.infer<typeof summarySpecSchema>;

export function parseSummarySpec(raw: unknown): SummarySpec | null {
  if (typeof raw === 'string') {
    try { return summarySpecSchema.parse(JSON.parse(raw)); } catch { return null; }
  }
  try { return summarySpecSchema.parse(raw); } catch { return null; }
}

function num(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10 ** digits) / 10 ** digits;
  return rounded.toLocaleString('en-IN', { maximumFractionDigits: digits });
}

function smartNum(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const digits = Math.abs(value) < 10 ? 2 : 1;
  return num(value, digits);
}

function signed(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10 ** digits) / 10 ** digits;
  const prefix = rounded > 0 ? '+' : '';
  return `${prefix}${rounded.toLocaleString('en-IN', { maximumFractionDigits: digits })}`;
}

function progressRatio(actual: number | null, target: number | null): { ratio: number | null; capped: boolean } {
  if (actual === null || target === null || !Number.isFinite(actual) || !Number.isFinite(target) || target <= 0) {
    return { ratio: null, capped: false };
  }
  const raw = actual / target;
  return { ratio: Math.min(1, Math.max(0, raw)), capped: raw > 1 };
}

export function pickNumber(numbers: PageNumber[], name: string): PageNumber | undefined {
  return numbers.find(item => item.calculation === name) ?? numbers.find(item => item.label === name);
}

export function toneFromNumber(number: PageNumber | undefined): SummaryTone {
  if (!number || number.value === null) return 'neutral';
  if (number.missing?.length) return 'warn';
  if (!number.comparator || !number.relation) return 'neutral';
  return goalSatisfied(number.relation, number.comparator) ? 'good' : 'danger';
}

function toneFromRange(spec: SummarySpec, number: PageNumber | undefined): SummaryTone {
  if (!number || number.value === null || number.target === undefined || number.targetHigh === undefined) {
    return toneFromNumber(number);
  }
  if (number.value < number.target) return spec.rangeShort ?? 'danger';
  if (number.value > number.targetHigh) return spec.rangePast ?? 'danger';
  return 'good';
}

function fieldGoalValue(goals: readonly TableGoal[], field: string, period = 'day'): number | null {
  const goal = goals.find(item => !item.formula && item.field === field && item.period === period);
  return goal?.value ?? null;
}

function resolveTarget(
  numbers: PageNumber[],
  spec: SummarySpec,
  goals: readonly TableGoal[],
  against?: string,
  againstField?: z.infer<typeof fieldRef>
): number | null {
  const primaryNumber = pickNumber(numbers, spec.primary);
  if (spec.targetFrom && primaryNumber?.value != null) {
    const remain = pickNumber(numbers, spec.targetFrom);
    if (remain?.value != null) return primaryNumber.value + remain.value;
  }
  if (againstField) {
    const fromGoal = fieldGoalValue(goals, againstField.field);
    if (fromGoal !== null) return fromGoal;
  }
  if (against) {
    const other = pickNumber(numbers, against);
    if (other?.target !== undefined) return other.target;
    if (other?.value !== null && other?.value !== undefined) return other.value;
  }
  if (spec.progress) {
    const progress = pickNumber(numbers, spec.progress);
    if (progress?.value !== null && progress?.value !== undefined) return progress.value;
  }
  if (spec.progressField) return fieldGoalValue(goals, spec.progressField.field);
  const primary = pickNumber(numbers, spec.primary);
  if (primary?.target !== undefined) return primary.target;
  return null;
}

function formatFootnote(numbers: PageNumber[], names: string[]): string | undefined {
  const parts = names.map(name => {
    const item = pickNumber(numbers, name);
    if (!item || item.value === null) return null;
    return `${item.label} ${num(item.value, 0)}`;
  }).filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(' · ') : undefined;
}

function secondaryTone(number: PageNumber | undefined): SummaryTone {
  const tone = toneFromNumber(number);
  return tone === 'neutral' && number && number.value !== null && number.comparator === 'at-most' && (number.value ?? 0) < 0
    ? 'danger'
    : tone;
}

function buildSecondary(
  numbers: PageNumber[],
  spec: SummarySpec,
  goals: readonly TableGoal[],
  row: z.infer<typeof secondarySchema>
): { label: string; display: string; tone?: SummaryTone } {
  const label = row.label ?? row.calculation;
  const source = pickNumber(numbers, row.calculation);
  const unit = source?.unit ?? '';
  const variant = row.variant ?? 'plain';
  if (variant === 'plain') {
    return { label, display: source?.value === null || source?.value === undefined ? '—' : `${smartNum(source.value)} ${unit}`.trim() };
  }
  const actual = source?.value ?? null;
  const target = resolveTarget(numbers, spec, goals, row.against, row.againstField);
  if (variant === 'remaining') {
    const remaining = actual !== null && target !== null ? target - actual : null;
    const number = pickNumber(numbers, row.calculation);
    return {
      label,
      display: remaining === null ? '—' : `${signed(remaining, 1)} ${unit}`.trim(),
      tone: secondaryTone(number)
    };
  }
  const variance = actual !== null && target !== null ? actual - target : null;
  return {
    label,
    display: variance === null ? '—' : `${signed(variance, 1)} ${unit}`.trim(),
    tone: variance === null ? 'neutral' : toneFromNumber(source)
  };
}

export function buildMetricSummary(
  spec: SummarySpec,
  numbers: PageNumber[],
  goals: readonly TableGoal[],
  periodCaption: string,
  title: string
): MetricSummaryPayload {
  const found = pickNumber(numbers, spec.primary);
  const progressTarget = resolveTarget(numbers, spec, goals);
  const fillEmpty = spec.direction === 'fill'
    && found
    && found.value === null
    && (progressTarget !== null || found.target !== undefined);
  const primary = fillEmpty ? { ...found, value: 0 } : found;
  const unit = primary?.unit ?? '';
  const progressActual = spec.progressFrom
    ? (pickNumber(numbers, spec.progressFrom)?.value ?? (progressTarget !== null ? 0 : null))
    : (primary?.value ?? null);
  const baselineValue = spec.baseline ? (pickNumber(numbers, spec.baseline)?.value ?? null) : null;
  const baselineSpan = baselineValue !== null && progressTarget !== null ? progressTarget - baselineValue : null;
  let ratio: number | null;
  let capped: boolean;
  let percent: number | null;
  if (baselineValue !== null && progressActual !== null && progressTarget !== null && baselineSpan !== null && Math.abs(baselineSpan) > 1e-9) {
    const raw = (progressActual - baselineValue) / baselineSpan;
    ratio = Math.min(1, Math.max(0, raw));
    capped = raw > 1;
    percent = Math.round(raw * 100);
  } else {
    const computed = progressRatio(progressActual, progressTarget);
    ratio = computed.ratio;
    capped = computed.capped;
    percent = progressTarget && progressActual != null ? Math.round((progressActual / progressTarget) * 100) : null;
  }
  let tone = spec.direction === 'range' ? toneFromRange(spec, primary) : toneFromNumber(primary);
  if (baselineValue !== null && progressActual !== null && progressTarget !== null && baselineSpan !== null && Math.abs(baselineSpan) > 1e-9) {
    const raw = (progressActual - baselineValue) / baselineSpan;
    tone = raw >= 1 ? 'good' : raw > 0 ? 'neutral' : 'warn';
  } else if (tone === 'neutral' && primary?.comparator == null && progressTarget !== null && progressActual !== null) {
    if (spec.direction === 'cap') tone = progressActual <= progressTarget ? 'good' : 'danger';
    else if (spec.direction === 'fill') tone = progressActual >= progressTarget ? 'good' : 'neutral';
  }
  let targetDisplay: string | undefined;
  if (primary?.comparator === 'between' && primary.target !== undefined) {
    const high = primary.targetHigh !== undefined ? `–${num(primary.targetHigh, 0)}` : '';
    targetDisplay = `${num(primary.target, 0)}${high}`;
  } else if (progressTarget !== null) {
    targetDisplay = num(progressTarget, 0);
  } else if (primary?.target !== undefined) {
    targetDisplay = num(primary.target, 0);
  }
  return {
    title,
    primaryLabel: spec.primaryLabel ?? primary?.label ?? spec.primary,
    primaryValue: primary?.value ?? null,
    primaryDisplay: smartNum(primary?.value ?? null),
    unit,
    targetLabel: spec.targetLabel ?? 'Target',
    targetDisplay: targetDisplay ?? '—',
    targetValue: progressTarget,
    progress: ratio,
    progressCapped: capped,
    tone,
    missing: fillEmpty ? false : primary?.value === null,
    footnote: spec.footnote ? formatFootnote(numbers, spec.footnote) : undefined,
    periodCaption,
    percent,
    ...(baselineValue !== null ? { progressBaseline: baselineValue } : {}),
    ...(primary?.target !== undefined ? { rangeLow: primary.target } : {}),
    ...(primary?.targetHigh !== undefined ? { rangeHigh: primary.targetHigh } : {}),
    secondaries: spec.secondaries.map(row => buildSecondary(
      fillEmpty && primary ? numbers.map(item => item.calculation === spec.primary ? primary : item) : numbers,
      spec, goals, row
    )),
    ...(!fillEmpty && primary?.note ? { detail: primary.note } : {})
  };
}

export async function hydrateMetricSummaries(
  pool: Pool,
  workspace: string,
  owner: string,
  spec: PageSpec,
  day: string
): Promise<Record<string, MetricSummaryPayload>> {
  const wanted = spec.components.filter(component => component.lego === 'ui.metric-summary@1');
  if (!wanted.length) return {};
  const trackers = await listTrackers(pool, workspace, owner);
  const numbersForView = new Map<string, PageNumber[]>();
  const goalsForTable = new Map<string, TableGoal[]>();
  const out: Record<string, MetricSummaryPayload> = {};
  for (const component of wanted) {
    const raw = component as {
      summarySpec?: string;
      table?: string;
      title?: string;
      options?: Record<string, string | number | boolean>;
    };
    const summary = parseSummarySpec(raw.summarySpec);
    if (!summary) continue;
    const tableName = String(raw.table ?? '').trim();
    if (!tableName) continue;
    const tracker = trackers.find(item => item.name.toLowerCase() === tableName.toLowerCase());
    if (!tracker) continue;
    const rawOptions = raw.options;
    const view = parseCalculationView(rawOptions, day);
    const viewKey = `${tracker.id}:${JSON.stringify(view)}`;
    if (!numbersForView.has(viewKey)) {
      const loaded = await loadSettingsPage(pool, workspace, owner, tracker.id, { day, period: 'day', calculationView: view });
      numbersForView.set(viewKey, loaded.numbers);
    }
    let goals = goalsForTable.get(tracker.id);
    if (!goals) {
      goals = await listGoals(pool, workspace, owner, tracker.id);
      goalsForTable.set(tracker.id, goals);
    }
    const payload = buildMetricSummary(
      summary,
      numbersForView.get(viewKey) ?? [],
      goals,
      viewCaption(view),
      String(raw.title ?? summary.primary)
    );
    out[component.id] = payload;
  }
  return out;
}