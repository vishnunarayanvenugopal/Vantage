import type { Pool } from 'pg';
import { blockById, slotsFor } from './blocks.js';
import {
  calculationSeries, daysBetween, daysEnding, runCalculation, runCalculationAcrossDays,
  type BoardLine, type Calculation, type CalculationInput, type SourceRow
} from './calculation-run.js';
import type { CompactNumber } from './page-compact.js';
import { layoutPage, type PageSpec } from './page-spec.js';
import { profileValueMap, readProfile } from './profile-read.js';
import { evaluateGoal, goalSatisfied, limitsAsGoals, listGoals, tableGoal, type GoalRelation, type TableGoal } from './table-goals.js';
import { selectTrackerContract } from './store-adapter.js';
import { normalizeCalendarDay, runTableQuery, tableQueryRequest, type TableQueryRequest, type TableRow } from './table-query.js';
import {
  emptyTableSettings, readTableSettings,
  type BlockAggregate, type SettingsBlock, type SettingsCalculation, type TableSettings
} from './table-settings.js';
import { flattenRows } from './chart-window.js';
import { listEntries, listTrackers, trackerContract, type TrackerContract, type TrackerField } from './trackers.js';

/**
 * One page for one table, built from what is stored for it: its record, its goals and its rows.
 * This file knows tables, fields, field types, goals, calculations and blocks. Nothing else.
 */

export type SettingsPagePeriod = 'day' | 'week' | 'month' | 'all';

export type CalculationView =
  | { mode: 'day' }
  | { mode: 'rolling'; days: number }
  | { mode: 'range'; from: string; to: string };

export function parseCalculationView(raw?: Record<string, string | number | boolean>, anchorDay?: string): CalculationView {
  const period = typeof raw?.viewPeriod === 'string' ? raw.viewPeriod : 'day';
  if (period === 'rolling-7') return { mode: 'rolling', days: 7 };
  if (period === 'rolling-30') return { mode: 'rolling', days: 30 };
  if (period === 'range') {
    const from = normalizeCalendarDay(raw?.rangeFrom) ?? '';
    const to = normalizeCalendarDay(raw?.rangeTo) ?? normalizeCalendarDay(anchorDay) ?? '';
    if (from && to && from <= to) return { mode: 'range', from, to };
  }
  return { mode: 'day' };
}

export function viewCaption(view: CalculationView): string {
  if (view.mode === 'day') return 'Today';
  if (view.mode === 'rolling') return `${view.days}-day average`;
  return `${view.from} – ${view.to}`;
}

function daysForView(view: CalculationView, anchorDay: string): string[] {
  if (view.mode === 'day') return [anchorDay];
  if (view.mode === 'rolling') return daysEnding(anchorDay, view.days);
  return daysBetween(view.from, view.to);
}

function runCalculationForView(
  stored: SettingsCalculation, sources: Parameters<typeof runCalculation>[1], view: CalculationView, anchorDay: string
) {
  const calc = asCalculation(stored);
  const days = daysForView(view, anchorDay);
  if (days.length <= 1) return runCalculation(calc, { ...sources, today: days[0] ?? anchorDay });
  const multi = runCalculationAcrossDays(calc, sources, days);
  if (!multi.ok) return multi;
  const spanNote = multi.observedDays ? `avg of ${multi.observedDays} days` : `${days.length}d span`;
  return {
    ok: true as const, name: stored.name, unit: stored.unit, value: tidy(multi.value),
    used: multi.used, worked: `${viewCaption(view)} · ${spanNote} · ${multi.worked}`
  };
}

/** A goal as stored, or a limit read as a goal. The identity fields may be left out. */
export type SettingsPageGoal = Omit<TableGoal, 'id' | 'workspace' | 'owner' | 'table' | 'createdAt'> & { id?: string };

/** One number on the page. It is also the shape the in-chat card draws. */
export type PageNumber = CompactNumber & {
  id: string;
  kind: 'field' | 'calculation' | 'goal';
  /** Plain words for the days the number covers. */
  period: string;
  /** Input names a calculation could not find. The value is then null. */
  missing?: string[];
  /** Where the value stands against its target. */
  relation?: GoalRelation;
  /** How the target is read, when a goal is linked. */
  comparator?: 'at-most' | 'at-least' | 'between';
  /** Stored calculation name when this number came from one calculation. */
  calculation?: string;
};

export type SettingsPageInput = {
  contract: TrackerContract;
  /** Every stored row of the table. The page picks the days it needs. */
  rows: TableRow[];
  /** The stored record. Left out or empty, the page is built from the field types. */
  settings?: TableSettings;
  goals?: readonly SettingsPageGoal[];
  /** Profile values by name, as profileValueMap returns them. */
  profile?: Record<string, number | string | null | undefined>;
  /** Rows of other tables a calculation reads, keyed by table name in lower case. */
  otherRows?: Record<string, SourceRow[]>;
  /** YYYY-MM-DD. The day the page is about. Periods end on it. */
  day: string;
  /** Which rows are listed under the numbers. Day when left out. */
  period?: SettingsPagePeriod;
  /** Short lines shown under the rows. */
  notes?: string[];
  /** How stored calculations are averaged when the page is built. Day when left out. */
  calculationView?: CalculationView;
  /** Number of trailing days to include in series lines (default 90). */
  seriesDays?: number;
  /** Additional stored calculation names to evaluate into series lines beyond the default first eight. */
  seriesNames?: string[];
};

export type SettingsPage = {
  page: PageSpec;
  /** Every number on the page, in page order, with the value worked out from the rows handed in. */
  numbers: PageNumber[];
  /** One line per stored calculation that has a value on at least two days. Each point is that calculation on that day. */
  lines: BoardLine[];
  /** The rows listed on the page. */
  rows: Array<Record<string, unknown>>;
  /** The numbers as one line of plain sentences. */
  summary: string;
  /** False when nothing is stored for the table and the page came from the field types. */
  fromRecord: boolean;
  /** Tables this page read. The card lists a few rows of each at the bottom. */
  sources?: Array<{ name: string; columns: string[]; rows: Array<Record<string, string>> }>;
};

type Window = { from?: string; to?: string };
type Item = { number: PageNumber; component?: Record<string, unknown> };

const fieldName = /^[a-z][A-Za-z0-9_]{0,39}$/;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const numericTypes = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating']);
const addedTypes = new Set(['count', 'duration', 'money']);
const readingTypes = new Set(['percent', 'rating']);
const dateTypes = new Set(['date', 'date-time', 'month']);
const maxQueries = 48;
const maxNumbers = 96;
const placeholderId = '00000000-0000-4000-8000-000000000000';

function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** A week starts on Monday. `all` has no edges. */
function periodWindow(period: SettingsPagePeriod, day: string): Window {
  if (period === 'all') return {};
  if (period === 'day') return { from: day, to: day };
  if (period === 'month') return { from: `${day.slice(0, 7)}-01`, to: day };
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay() || 7;
  return { from: shiftDay(day, 1 - weekday), to: day };
}

function goalWindow(goal: SettingsPageGoal, day: string): Window {
  if (goal.period === 'entry') return {};
  if (goal.period === 'day' || goal.period === 'week' || goal.period === 'month') return periodWindow(goal.period, day);
  if (goal.period === 'rolling') return { from: shiftDay(day, 1 - (goal.windowDays ?? 1)), to: day };
  const end = goal.endDate ?? day;
  return { to: day < end ? day : end };
}

function goalPeriodWords(goal: SettingsPageGoal): string {
  if (goal.period === 'entry') return 'latest row';
  if (goal.period === 'rolling') return `last ${goal.windowDays ?? 1} days`;
  if (goal.period === 'until-date') return `until ${goal.endDate ?? 'the end date'}`;
  return goal.period;
}

function periodWords(period: SettingsPagePeriod): string {
  return period === 'all' ? 'all rows' : period;
}

function windowDays(window: Window): number {
  if (window.from && window.to) {
    const days = Math.round((Date.parse(`${window.to}T00:00:00Z`) - Date.parse(`${window.from}T00:00:00Z`)) / 86_400_000) + 1;
    if (Number.isFinite(days)) return Math.min(366, Math.max(1, days));
  }
  return 366;
}

function pageType(type: string): string {
  if (numericTypes.has(type)) return 'number';
  if (dateTypes.has(type)) return 'date';
  return 'string';
}

function tidy(value: number): number {
  return Number(value.toFixed(3));
}

function clip(text: string, length: number): string {
  const trimmed = text.trim();
  return trimmed.length > length ? `${trimmed.slice(0, length - 1)}…` : trimmed;
}

function rowDay(contract: TrackerContract, row: TableRow): string {
  const own = row.values?.[contract.timeField];
  const raw = typeof own === 'string' && own ? own : row.at ?? '';
  return normalizeCalendarDay(raw) ?? raw.slice(0, 10);
}

function numbersIn(rows: Array<Record<string, unknown>>, field: string): number[] {
  return rows.map(row => row[field]).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
}

function aggregateOf(rows: Array<Record<string, unknown>>, field: string, aggregate: BlockAggregate): number | null {
  if (aggregate === 'count') return rows.length;
  const values = numbersIn(rows, field);
  if (!values.length) return null;
  if (aggregate === 'sum') return values.reduce((sum, value) => sum + value, 0);
  if (aggregate === 'average') return values.reduce((sum, value) => sum + value, 0) / values.length;
  if (aggregate === 'min') return Math.min(...values);
  if (aggregate === 'max') return Math.max(...values);
  return values.at(-1) ?? null;
}

function relationOf(value: number, goal: SettingsPageGoal): GoalRelation {
  if (goal.comparator === 'between') return value >= goal.value && value <= (goal.valueHigh ?? goal.value) ? 'inside' : 'outside';
  if (value === goal.value) return 'met';
  return value > goal.value ? 'over' : 'under';
}

/** A stored calculation in the shape the runner takes. Keys that were left out stay left out. */
function asCalculation(stored: SettingsCalculation): Calculation {
  const inputs: Record<string, CalculationInput> = {};
  for (const [name, input] of Object.entries(stored.inputs)) {
    if ('table' in input) {
      inputs[name] = {
        table: input.table, field: input.field, aggregate: input.aggregate, period: input.period,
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

/**
 * A text or choice field named unit, written directly after a number field, is that number's unit.
 * The number's own unit, when it has one, is used instead. Any other text field is not a unit.
 */
function unitBeside(contract: TrackerContract, field: TrackerField): TrackerField | undefined {
  if (field.unit) return undefined;
  const index = contract.fields.findIndex(item => item.name === field.name);
  const next = contract.fields[index + 1];
  if (!next || (next.type !== 'text' && next.type !== 'choice')) return undefined;
  if (next.name.toLowerCase() !== 'unit' && next.label.toLowerCase() !== 'unit') return undefined;
  return next;
}

/** True when the rows that carry this number do not all use the same unit, so one total would mix them. */
function mixedUnits(field: TrackerField, unit: TrackerField, rows: TableRow[]): boolean {
  const values = new Set<string>();
  for (const row of rows) {
    const number = row.values[field.name];
    if (typeof number !== 'number' || !Number.isFinite(number)) continue;
    const text = row.values[unit.name];
    if (typeof text === 'string' && text.trim()) values.add(text.trim().toLowerCase());
  }
  return values.size > 1;
}

/**
 * With nothing stored, a number field is added up when its type is an amount of something, or when one day has
 * several values. Otherwise its latest value is shown. A number whose rows use more than one unit is left out:
 * those rows stay in the table, and no single total is drawn.
 */
function plainAggregate(field: TrackerField, contract: TrackerContract, rows: TableRow[], settings?: TableSettings): 'sum' | 'latest' | 'omit' {
  const unit = unitBeside(contract, field);
  if (unit && mixedUnits(field, unit, rows)) return 'omit';
  const mapped = settings?.connectors?.find(item => item.enabled && item.field === field.name);
  if (mapped?.aggregate === 'latest' || mapped?.aggregate === 'sum') return mapped.aggregate;
  if (addedTypes.has(field.type)) return 'sum';
  if (readingTypes.has(field.type)) return 'latest';
  const days = new Set<string>();
  for (const row of rows) {
    const value = row.values[field.name];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const day = rowDay(contract, row);
    if (days.has(day)) return 'sum';
    days.add(day);
  }
  return 'latest';
}

/** One point per day for a number field, over the trailing window. Sum when the field is added up, otherwise the latest that day. */
function fieldPoints(field: TrackerField, contract: TrackerContract, rows: TableRow[], day: string, windowDays = 90, settings?: TableSettings): Array<{ day: string; value: number }> {
  const aggregate = plainAggregate(field, contract, rows, settings);
  if (aggregate === 'omit') return [];
  const window = new Set(daysEnding(day, windowDays));
  const byDay = new Map<string, number[]>();
  for (const row of rows) {
    const value = row.values[field.name];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const pointDay = rowDay(contract, row);
    if (!window.has(pointDay)) continue;
    const list = byDay.get(pointDay) ?? [];
    list.push(value);
    byDay.set(pointDay, list);
  }
  return [...byDay.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([pointDay, values]) => ({
      day: pointDay,
      value: aggregate === 'sum' ? values.reduce((sum, item) => sum + item, 0) : values[values.length - 1] ?? 0
    }));
}

function sentence(number: PageNumber): string {
  if (number.value === null) return `${number.label} ${number.note ?? 'has no value'}.`;
  const unit = number.unit ? ` ${number.unit}` : '';
  const high = number.targetHigh !== undefined ? ` to ${number.targetHigh}` : '';
  const target = number.target !== undefined ? `, ${number.relation ?? 'against'} the target of ${number.target}${high}` : '';
  return `${number.label} is ${number.value}${unit}${target}.`;
}

function standIn(number: PageNumber): string {
  if (number.value === null) return clip(`${number.label} ${number.note ?? 'has no value'}`, 100);
  const unit = number.unit ? ` ${number.unit}` : '';
  const high = number.targetHigh !== undefined ? `–${number.targetHigh}` : '';
  const target = number.target !== undefined ? ` of ${number.target}${high}` : '';
  return clip(`${number.label}: ${number.value}${unit}${target}`, 100);
}

type GoalTone = 'good' | 'danger' | 'warn';

function toneOfNumber(number: PageNumber): GoalTone | undefined {
  if (number.missing?.length) return 'warn';
  if (number.value === null || !number.relation || !number.comparator) return undefined;
  return goalSatisfied(number.relation, number.comparator) ? 'good' : 'danger';
}

function textComponent(number: PageNumber, extra?: { calculation?: string; table?: string }) {
  const tone = toneOfNumber(number);
  return {
    id: `num-${number.id}`,
    lego: 'ui.text@1',
    text: standIn(number),
    size: 'third',
    ...(tone ? { options: { tone } } : {}),
    ...(extra?.calculation ? { calculation: extra.calculation } : {}),
    ...(extra?.table ? { table: extra.table } : {}),
    ...(number.comparator ? { goalComparator: number.comparator } : {})
  };
}

const chartDrawings = new Set(['ui.line-chart@1', 'ui.bar-chart@1', 'ui.area@1']);
const numberDrawings = new Set(['ui.text@1', 'ui.total@1', 'ui.latest@1', 'ui.kpi@1', 'ui.goal@1']);

/**
 * The drawing for one series. A stored chart block is kept. A number block means no chart.
 * An amount added up over days is a filled line. A reading, or a calculation, is a line.
 */
function drawingFor(
  settings: TableSettings | undefined, contract: TrackerContract, lineName: string, kind: 'amount' | 'reading'
): string | null {
  const block = settings?.blocks.find(item => {
    const shows = item.shows;
    if ('calculation' in shows) return shows.calculation === lineName;
    if ('field' in shows) return contract.fields.some(field => field.name === shows.field && field.label === lineName);
    return false;
  });
  const fallback = kind === 'amount' ? 'ui.area@1' : 'ui.line-chart@1';
  if (!block) return fallback;
  if (chartDrawings.has(block.lego)) return block.lego;
  if ('calculation' in block.shows) return 'ui.line-chart@1';
  if (numberDrawings.has(block.lego) || block.lego.startsWith('ui.kpi') || block.lego.startsWith('ui.goal')) return null;
  return fallback;
}

/** A stored block that draws a chart: it has a sideways axis or a number axis. A number block does not. */
function isChartLego(lego: string): boolean {
  const config = blockById(lego);
  if (!config) return false;
  const slots = slotsFor(config);
  return Boolean(slots.xField || slots.yField || slots.yFields);
}

function blockSize(lego: string): string {
  const size = blockById(lego)?.size;
  if (size === 'full' || size === 'two-thirds' || size === 'half' || size === 'third' || size === 'quarter') return size;
  return 'half';
}

/** True when a block draws one number from a field. `target` asks for a block that also takes a target. */
function drawsNumber(lego: string, target: boolean): boolean {
  const block = blockById(lego);
  if (!block) return false;
  const slots = slotsFor(block);
  const others = Object.keys(slots).filter(slot => slot !== 'valueField' && slot !== 'target' && slot !== 'query');
  return Boolean(slots.valueField) && Boolean(slots.target) === target && others.length === 0;
}

/**
 * Build the page. Reads nothing: rows, goals, the record and the profile are all handed in.
 *
 * With a stored record: one number per stored block, then one per calculation and per goal that no block shows.
 * With nothing stored: one number per number field, then one per goal.
 * Under the numbers come the rows of the chosen period.
 * A calculation with a missing input shows its name and `needs: <input name>`. No number is guessed.
 */
export function pageFromSettings(input: SettingsPageInput): SettingsPage {
  const { contract, rows, day } = input;
  if (!dayPattern.test(day)) throw new Error('day must be a calendar date');
  const period = input.period ?? 'day';
  const calculationView = input.calculationView ?? { mode: 'day' as const };
  const effectiveDay = calculationView.mode === 'range' ? calculationView.to : day;
  const seriesDays = Math.max(90, input.seriesDays ?? 90);
  const settings = input.settings ?? emptyTableSettings();
  const goals = [...(input.goals ?? [])];
  const fromRecord = settings.blocks.length > 0 || settings.calculations.length > 0;
  const fields = new Map(contract.fields.map(field => [field.name, field]));
  const ownName = contract.name.toLowerCase();
  const chronologicalRows = [...rows].sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
  const ownSource: SourceRow[] = chronologicalRows.map(row => ({ day: rowDay(contract, row), values: row.values, at: row.at }));
  const sources = {
    rows: (table: string) => table.toLowerCase() === ownName ? ownSource : input.otherRows?.[table.toLowerCase()] ?? [],
    profile: input.profile ?? {},
    today: effectiveDay
  };

  const effectiveWindow = (blockPeriod: SettingsPagePeriod): Window => {
    if (calculationView.mode === 'range' && blockPeriod === 'day') {
      return { from: calculationView.from, to: calculationView.to };
    }
    return periodWindow(blockPeriod, effectiveDay);
  };

  const requestFor = (window: Window, where?: SettingsPageGoal['filter']): TableQueryRequest | undefined => {
    const parsed = tableQueryRequest.safeParse({
      table: contract.name,
      ...(window.from ? { from: window.from } : {}),
      ...(window.to ? { to: window.to } : {}),
      ...(where?.length ? { where } : {}),
      orderBy: { field: contract.timeField, direction: 'asc' }
    });
    return parsed.success ? parsed.data : undefined;
  };
  const rowsIn = (window: Window, where?: SettingsPageGoal['filter']): Array<Record<string, unknown>> => {
    const request = requestFor(window, where);
    if (!request) return [];
    try { return runTableQuery(contract, rows, request).rows; } catch { return []; }
  };

  const listed = rowsIn(effectiveWindow(period)).map(row => {
    const values = { ...row };
    if (!fields.has('id')) delete values.id;
    return values;
  });

  // The numbers first, without any page parts, so they are the same whatever the page can hold.
  type Plan =
    | { kind: 'field'; number: PageNumber; field: string; aggregate: BlockAggregate; window: Window; lego?: string }
    | { kind: 'goal'; number: PageNumber; goal: SettingsPageGoal; lego?: string }
    | { kind: 'text'; number: PageNumber; calculation?: string; lego?: string };
  const plans: Plan[] = [];
  const shownCalculations = new Set<string>();
  const shownGoals = new Set<SettingsPageGoal>();
  let count = 0;
  const nextId = () => `n${++count}`;
  const suffix = (words: string, same: boolean) => same ? '' : `, ${words}`;

  const fieldPlan = (name: string, aggregate: BlockAggregate, blockPeriod: SettingsPagePeriod, title?: string, lego?: string) => {
    const field = fields.get(name);
    if (!field || !fieldName.test(name)) return;
    const window = effectiveWindow(blockPeriod);
    const value = aggregateOf(rowsIn(window), name, aggregate);
    plans.push({
      kind: 'field', field: name, aggregate, window, ...(lego ? { lego } : {}),
      number: {
        id: nextId(), kind: 'field', period: periodWords(blockPeriod),
        label: clip(title ?? `${field.label}${suffix(periodWords(blockPeriod), blockPeriod === period)}`, 80),
        value: value === null ? null : tidy(value),
        ...(field.unit ? { unit: field.unit } : {}),
        ...(value === null ? { note: 'no value' } : {})
      }
    });
  };

  const goalForCalculation = (stored: SettingsCalculation) =>
    goals.find(item => item.formula?.toLowerCase() === stored.name.toLowerCase());

  const calculationPlan = (stored: SettingsCalculation, title?: string, goal?: SettingsPageGoal, lego?: string) => {
    const linked = goal ?? goalForCalculation(stored);
    const run = calculationView.mode === 'day'
      ? runCalculation(asCalculation(stored), sources)
      : runCalculationForView(stored, sources, calculationView, effectiveDay);
    const base = {
      id: nextId(), kind: linked ? 'goal' as const : 'calculation' as const,
      period: calculationView.mode === 'day'
        ? (linked ? goalPeriodWords(linked) : 'stored inputs')
        : viewCaption(calculationView),
      label: clip(title ?? stored.name, 80),
      ...(stored.unit ? { unit: stored.unit } : {}),
      ...(linked ? { target: linked.value, comparator: linked.comparator } : {}),
      ...(linked?.valueHigh !== undefined ? { targetHigh: linked.valueHigh } : {})
    };
    if (run.ok) {
      plans.push({
        kind: 'text', calculation: stored.name, ...(lego ? { lego } : {}),
        number: {
          ...base, value: tidy(run.value), calculation: stored.name,
          ...(linked ? { relation: relationOf(run.value, linked) } : {}),
          ...(stored.method ? { note: stored.method } : {})
        }
      });
    } else if ('missing' in run) {
      const needs = `needs: ${run.missing.join(', ')}`;
      plans.push({
        kind: 'text', calculation: stored.name, ...(lego ? { lego } : {}),
        number: {
          ...base, value: null, calculation: stored.name, missing: run.missing,
          note: stored.method ? `${needs} ${stored.method}` : needs
        }
      });
    } else {
      plans.push({
        kind: 'text', calculation: stored.name, ...(lego ? { lego } : {}),
        number: { ...base, value: null, calculation: stored.name, note: stored.method ? `${clip(run.error, 80)} ${stored.method}` : clip(run.error, 80) }
      });
    }
  };

  const goalPlan = (goal: SettingsPageGoal, title?: string, lego?: string) => {
    shownGoals.add(goal);
    if (!goal.field) {
      const wanted = (goal.formula ?? '').toLowerCase();
      const stored = settings.calculations.find(item => item.name.toLowerCase() === wanted);
      if (stored) {
        calculationPlan(stored, title, goal, lego);
        return;
      }
      plans.push({
        kind: 'text',
        number: {
          id: nextId(), kind: 'goal', period: goalPeriodWords(goal), label: clip(title ?? goal.formula ?? 'Goal', 80),
          value: null, target: goal.value, ...(goal.valueHigh !== undefined ? { targetHigh: goal.valueHigh } : {}),
          missing: [goal.formula ?? ''], note: `needs: a calculation named ${goal.formula ?? ''}. Ask to add it.`
        }
      });
      return;
    }
    const field = fields.get(goal.field);
    if (!field) return;
    let actual: number | null = null;
    let relation: GoalRelation | undefined;
    try {
      const full = tableGoal.parse({ ...goal, id: goal.id ?? placeholderId, workspace: 'page', owner: 'page', table: placeholderId, createdAt: `${effectiveDay}T00:00:00.000Z` });
      const result = evaluateGoal(contract, rows, full, effectiveDay);
      actual = result.actual;
      relation = result.relation;
    } catch {
      actual = null;
    }
    const words = goalPeriodWords(goal);
    plans.push({
      kind: 'goal', goal, ...(lego ? { lego } : {}),
      number: {
        id: nextId(), kind: 'goal', period: words,
        label: clip(title ?? `${field.label}${suffix(words, goal.period === period)}`, 80),
        value: actual === null ? null : tidy(actual),
        ...(field.unit ? { unit: field.unit } : {}),
        target: goal.value,
        comparator: goal.comparator,
        ...(goal.valueHigh !== undefined ? { targetHigh: goal.valueHigh } : {}),
        ...(relation && actual !== null ? { relation } : {}),
        ...(actual === null ? { note: 'no value' } : {})
      }
    });
  };

  const findGoal = (ref: string) => goals.find(goal => !shownGoals.has(goal) && (goal.id === ref || goal.field === ref || goal.formula === ref))
    ?? goals.find(goal => goal.id === ref || goal.field === ref || goal.formula === ref);

  if (fromRecord) {
    for (const block of settings.blocks as SettingsBlock[]) {
      if (isChartLego(block.lego)) {
        if ('calculation' in block.shows) shownCalculations.add(block.shows.calculation);
        continue;
      }
      if ('field' in block.shows) fieldPlan(block.shows.field, block.shows.aggregate, block.period, block.title, block.lego);
      else if ('calculation' in block.shows) {
        const name = block.shows.calculation;
        const stored = settings.calculations.find(item => item.name === name);
        if (stored) {
          shownCalculations.add(stored.name);
          const linked = goalForCalculation(stored);
          if (linked && block.lego.startsWith('ui.goal')) shownGoals.add(linked);
          calculationPlan(stored, block.title, linked, block.lego);
        }
      } else {
        const goal = findGoal(block.shows.goal);
        if (goal) goalPlan(goal, block.title, block.lego);
      }
    }
    for (const stored of settings.calculations) {
      if (!shownCalculations.has(stored.name)) calculationPlan(stored, undefined, goalForCalculation(stored));
    }
  } else {
    for (const field of contract.fields) {
      if (!numericTypes.has(field.type)) continue;
      const aggregate = plainAggregate(field, contract, rows, settings);
      if (aggregate === 'omit') continue;
      fieldPlan(field.name, aggregate, period, undefined, aggregate === 'sum' ? 'ui.total@1' : 'ui.latest@1');
    }
  }
  for (const goal of goals) {
    if (!shownGoals.has(goal)) goalPlan(goal);
  }
  const kept = plans.slice(0, maxNumbers);
  const numbers = kept.map(plan => plan.number);
  const lines: BoardLine[] = [];
  const trendKinds = new Map<string, 'amount' | 'reading'>();
  const requestedSeries = new Set((input.seriesNames ?? []).map(name => name.toLowerCase()));
  const lineCalculations = [
    ...settings.calculations.slice(0, 8),
    ...settings.calculations.slice(8).filter(item => requestedSeries.has(item.name.toLowerCase()))
  ];
  for (const stored of lineCalculations) {
    const points = calculationSeries(asCalculation(stored), sources, daysEnding(effectiveDay, seriesDays))
      .map(point => ({ day: point.day, value: tidy(point.value) }));
    const explicitlyRequested = requestedSeries.has(stored.name.toLowerCase());
    if (points.length < (explicitlyRequested ? 1 : 2)) continue;
    const goal = goals.find(item => item.formula?.toLowerCase() === stored.name.toLowerCase());
    lines.push({
      name: stored.name, unit: stored.unit, points,
      ...(goal ? { target: goal.value } : {}),
      ...(goal?.valueHigh !== undefined ? { targetHigh: goal.valueHigh } : {})
    });
    trendKinds.set(stored.name, 'reading');
  }
  for (const field of contract.fields) {
    if (!numericTypes.has(field.type)) continue;
    const explicitlyRequested = requestedSeries.has(field.label.toLowerCase()) || requestedSeries.has(field.name.toLowerCase());
    if (lines.length >= 12 && !explicitlyRequested) continue;
    if (lines.some(line => line.name === field.label)) continue;
    const points = fieldPoints(field, contract, rows, effectiveDay, seriesDays, settings).map(point => ({ day: point.day, value: tidy(point.value) }));
    if (points.length < (explicitlyRequested ? 1 : 2)) continue;
    lines.push({ name: field.label, unit: field.unit ?? '', points });
    trendKinds.set(field.label, plainAggregate(field, contract, rows, settings) === 'sum' ? 'amount' : 'reading');
  }
  const window = new Set(daysEnding(effectiveDay, seriesDays));
  const named = new Map<string, Set<string>>();
  for (const calculation of settings.calculations) {
    for (const item of Object.values(calculation.inputs)) {
      if (!('table' in item) || item.table.toLowerCase() === ownName) continue;
      const set = named.get(item.table.toLowerCase()) ?? new Set<string>();
      set.add(item.field);
      named.set(item.table.toLowerCase(), set);
    }
  }
  for (const [table, listed] of Object.entries(input.otherRows ?? {})) {
    if (lines.length >= 12 && requestedSeries.size === 0) break;
    const fields = named.get(table) ?? new Set<string>();
    for (const name of fields) {
      if ((lines.length >= 12 && !requestedSeries.has(name.toLowerCase())) || lines.some(line => line.name === name)) continue;
      const byDay = new Map<string, number>();
      for (const row of listed) {
        const value = row.values[name];
        if (typeof value !== 'number' || !Number.isFinite(value) || !window.has(row.day)) continue;
        byDay.set(row.day, value);
      }
      if (byDay.size < 2) continue;
      lines.push({
        name, unit: '',
        points: [...byDay.entries()].sort(([left], [right]) => left < right ? -1 : 1).map(([pointDay, value]) => ({ day: pointDay, value: tidy(value) }))
      });
    }
  }

  const typed: Record<string, string> = {};
  for (const field of contract.fields) typed[field.name] = pageType(field.type);
  const columns = contract.fields.filter(field => fieldName.test(field.name)).map(field => field.name);
  const label = settings.labelField;
  if (label && columns.indexOf(label) >= 8) {
    columns.splice(columns.indexOf(label), 1);
    columns.splice(1, 0, label);
  }

  const build = (storedLegos: boolean): PageSpec => {
    const queries: Array<Record<string, unknown>> = [];
    const known = new Map<string, string>();
    const queryFor = (window: Window, where?: SettingsPageGoal['filter'], shape?: { step: string; field: string }, table?: string): string | undefined => {
      const request = table
        ? tableQueryRequest.safeParse({
          table,
          ...(window.from ? { from: window.from } : {}),
          ...(window.to ? { to: window.to } : {})
        }).data
        : requestFor(window, where);
      if (!request) return undefined;
      const text = JSON.stringify(request);
      const key = JSON.stringify([text, shape ?? null, table ?? null]);
      const existing = known.get(key);
      if (existing) return existing;
      if (queries.length >= maxQueries || text.length > 4000) return undefined;
      const id = queries.length === 0 ? 'rows' : `q${queries.length}`;
      queries.push({
        id, source: 'tables.query@1',
        params: { name: table ?? contract.name, days: windowDays(window), request: text, ...(shape ? { shape: [shape.step], field: shape.field } : {}) }
      });
      known.set(key, id);
      return id;
    };
    const barForLinkedReading = (plan: Extract<Plan, { kind: 'text' }>) => {
      if (!plan.lego?.startsWith('ui.goal') || plan.number.target == null || plan.number.target <= 0 || !plan.calculation) return;
      const stored = settings.calculations.find(item => item.name === plan.calculation);
      if (!stored || Object.keys(stored.inputs).length !== 1) return;
      const input = Object.values(stored.inputs)[0];
      if (!input || !('table' in input) || !('field' in input) || input.aggregate !== 'latest') return;
      const query = queryFor(effectiveWindow(period), undefined, undefined, input.table.toLowerCase() === ownName ? undefined : input.table);
      if (!query) return;
      const tone = toneOfNumber(plan.number);
      return {
        id: `num-${plan.number.id}`,
        lego: 'ui.goal@1',
        title: plan.number.label,
        query,
        valueField: input.field,
        target: plan.number.target,
        unit: plan.number.unit ?? '',
        size: 'third',
        ...(plan.number.comparator ? { goalComparator: plan.number.comparator } : {}),
        ...(tone ? { options: { tone } } : {})
      };
    };
    const rowsQuery = queryFor(effectiveWindow(period));
    const items: Item[] = kept.map(plan => {
      const number = plan.number;
      if (plan.kind === 'text') {
        const bar = barForLinkedReading(plan);
        if (bar) return { number, component: bar };
        return {
          number,
          component: textComponent(number, plan.calculation ? { calculation: plan.calculation, table: contract.name } : undefined)
        };
      }
      const text = textComponent(number);
      if (plan.kind === 'field') {
        const query = queryFor(plan.window);
        if (!query) return { number, component: text };
        return {
          number,
          component: {
            id: `num-${number.id}`,
            lego: storedLegos && plan.lego && drawsNumber(plan.lego, false) ? plan.lego : 'ui.kpi@1',
            title: number.label, query, valueField: plan.field, aggregation: plan.aggregate, unit: number.unit ?? ''
          }
        };
      }
      const goal = plan.goal;
      const field = goal.field ?? '';
      const measure = goal.period === 'entry' ? 'latest' : goal.measure ?? 'sum';
      const query = fieldName.test(field) ? queryFor(goalWindow(goal, effectiveDay), goal.filter, { step: measure, field }) : undefined;
      if (!query) return { number, component: text };
      const drawable = goal.value > 0 && goal.value <= 1_000_000_000_000;
      const tone = toneOfNumber(number);
      const toneOption = tone ? { options: { tone } } : {};
      return {
        number,
        component: drawable
          ? {
              id: `num-${number.id}`,
              lego: storedLegos && plan.lego && drawsNumber(plan.lego, true) ? plan.lego : 'ui.goal@1',
              title: number.label, query, valueField: field, target: goal.value, unit: number.unit ?? '',
              size: 'third',
              goalComparator: goal.comparator, ...toneOption
            }
          : {
              id: `num-${number.id}`, lego: 'ui.kpi@1', title: number.label, query, valueField: field,
              aggregation: 'latest', unit: number.unit ?? '', goalComparator: goal.comparator, ...toneOption
            }
      };
    });
    const numbered = items.flatMap(item => {
      const component = item.component;
      if (!component || component.xField || !component.valueField || component.lego === 'ui.text@1') return [];
      return [component];
    });
    const numberSize = numbered.length <= 2 ? 'half' : numbered.length === 4 ? 'quarter' : 'third';
    for (const component of numbered) component.size = numberSize;
    const distinctLabels = (fieldName: string, blockPeriod: SettingsPagePeriod = period): number => {
      const seen = new Set<string>();
      const window = effectiveWindow(blockPeriod);
      for (const row of rows) {
        const pointDay = rowDay(contract, row);
        if (window.from && pointDay < window.from) continue;
        if (window.to && pointDay > window.to) continue;
        const value = row.values[fieldName];
        if (typeof value === 'string' && value.trim()) seen.add(value.trim().toLowerCase());
      }
      return seen.size;
    };
    const breakdownChart = (): Record<string, unknown> | undefined => {
      const labels = contract.fields.filter(field =>
        (field.type === 'text' || field.type === 'choice')
        && field.name !== contract.timeField
        && field.name.toLowerCase() !== 'unit'
        && field.label.toLowerCase() !== 'unit');
      const wider: SettingsPagePeriod[] = ['day', 'week', 'month', 'all'];
      const from = Math.max(0, wider.indexOf(period));
      const spanFor = (fieldName: string): SettingsPagePeriod | undefined => {
        for (const candidate of wider.slice(from)) {
          const count = distinctLabels(fieldName, candidate);
          if (count >= 2 && count <= 24) return candidate;
        }
        return undefined;
      };
      const named = settings.labelField ? labels.find(field => field.name === settings.labelField) : undefined;
      const label = named && spanFor(named.name) ? named : labels.find(field => spanFor(field.name));
      const span = label ? spanFor(label.name) : undefined;
      const number = contract.fields.find(field => numericTypes.has(field.type) && plainAggregate(field, contract, rows, settings) === 'sum');
      if (!label || !span || !number || queries.length >= maxQueries) return undefined;
      const window = effectiveWindow(span);
      const request = tableQueryRequest.safeParse({
        table: contract.name,
        ...(window.from ? { from: window.from } : {}),
        ...(window.to ? { to: window.to } : {}),
        groupBy: [{ field: label.name }],
        measures: [{ name: 'sum', field: number.name }]
      });
      if (!request.success) return undefined;
      const id = queries.length === 0 ? 'rows' : `q${queries.length}`;
      queries.push({
        id, source: 'tables.query@1',
        params: { name: contract.name, days: windowDays(window), request: JSON.stringify(request.data) }
      });
      return {
        id: `bars-${id}`, lego: 'ui.bar-chart@1', title: `${number.label} by ${label.label}`,
        size: 'full', query: id, xField: label.name, yField: `sum_${number.name}`, unit: (number.unit ?? '').slice(0, 20)
      };
    };
    const components: Array<Record<string, unknown>> = items.flatMap(item => item.component ? [item.component] : []);
    const designed = (input.settings?.blocks ?? []).filter(block => isChartLego(block.lego));
    const labelFieldFor = (blockPeriod: SettingsPagePeriod) => {
      const labels = contract.fields.filter(field =>
        (field.type === 'text' || field.type === 'choice')
        && field.name !== contract.timeField
        && field.name.toLowerCase() !== 'unit'
        && field.label.toLowerCase() !== 'unit');
      const named = settings.labelField ? labels.find(field => field.name === settings.labelField) : undefined;
      if (named && distinctLabels(named.name, blockPeriod) >= 2) return named;
      return labels.find(field => {
        const count = distinctLabels(field.name, blockPeriod);
        return count >= 2 && count <= 24;
      });
    };
    let placedCharts = 0;
    const placeDesigned = () => {
      for (const block of designed) {
        if (queries.length >= maxQueries || !('field' in block.shows) && !('calculation' in block.shows)) continue;
        const field = 'field' in block.shows ? fields.get(block.shows.field) : undefined;
        const seriesName = field?.label ?? ('calculation' in block.shows ? block.shows.calculation : '');
        if (!seriesName) continue;
        const title = block.title ?? seriesName;
        const alone = designed.length === 1;
        const draw = blockById(block.lego)?.draw;
        const label = draw === 'bars' && field ? labelFieldFor(block.period) : undefined;
        if (label && field && 'field' in block.shows) {
          const window = effectiveWindow(block.period);
          const request = tableQueryRequest.safeParse({
            table: contract.name,
            ...(window.from ? { from: window.from } : {}),
            ...(window.to ? { to: window.to } : {}),
            groupBy: [{ field: label.name }],
            measures: [{ name: block.shows.aggregate, field: field.name }]
          });
          if (request.success) {
            const id = queries.length === 0 ? 'rows' : `q${queries.length}`;
            queries.push({
              id, source: 'tables.query@1',
              params: { name: contract.name, days: windowDays(window), request: JSON.stringify(request.data) }
            });
            components.push({
              id: `bars-${id}`, lego: block.lego, title, size: alone ? 'full' : blockSize(block.lego),
              query: id, xField: label.name, yField: `${block.shows.aggregate}_${field.name}`, unit: (field.unit ?? '').slice(0, 20)
            });
            placedCharts += 1;
            continue;
          }
        }
        const id = `s${queries.length}`;
        queries.push({
          id, source: 'tables.series@1',
          params: { name: contract.name, days: 90, request: JSON.stringify({ name: seriesName }) }
        });
        const chartOptions: Record<string, string> = {};
        if (draw === 'line') chartOptions.fill = 'none';
        const matchedGoal =
          draw === 'forecast'
            ? goals.find(
                g =>
                  (field && g.field === field.name) ||
                  (g.formula && g.formula.toLowerCase() === seriesName.toLowerCase())
              )
            : undefined;
        components.push({
          id: `line-${id}`, lego: block.lego, title, size: alone ? 'full' : blockSize(block.lego),
          query: id, xField: 'localDate', yField: 'value', unit: (field?.unit ?? '').slice(0, 20),
          ...(matchedGoal && Number.isFinite(matchedGoal.value) ? { target: matchedGoal.value } : {}),
          ...(Object.keys(chartOptions).length ? { options: chartOptions } : {})
        });
        placedCharts += 1;
      }
    };
    if (designed.length) placeDesigned();
    if (!placedCharts) {
      const breakdown = breakdownChart();
      if (breakdown) components.push(breakdown);
    }
    const table = rowsQuery && columns.length ? {
      id: 'rows', lego: 'ui.table@1', title: contract.name, query: rowsQuery,
      columns: columns.slice(0, 8).map(name => {
        const type = typed[name];
        return { field: name, label: fields.get(name)?.label ?? name, format: type === 'date' ? 'date' : type === 'number' ? 'number' : 'text' };
      })
    } : undefined;
    for (const [index, note] of (input.notes ?? []).slice(0, 4).entries()) {
      if (note.trim()) components.push({ id: `note-${index}`, lego: 'ui.text@1', text: clip(note, 100), size: 'full' });
    }
    let filledTrend = false;
    let drawnTrends = 0;
    if (!placedCharts) for (const line of lines) {
      if (drawnTrends >= 4) break;
      const kind = trendKinds.get(line.name) ?? 'reading';
      let drawing = drawingFor(input.settings, contract, line.name, kind);
      if (drawing === 'ui.area@1') {
        if (filledTrend) drawing = 'ui.line-chart@1';
        else filledTrend = true;
      }
      if (!drawing || queries.length >= maxQueries) continue;
      const id = `s${queries.length}`;
      queries.push({
        id, source: 'tables.series@1',
        params: { name: contract.name, days: 90, request: JSON.stringify({ name: line.name }) }
      });
      const goal = goals.find(item => item.formula?.toLowerCase() === line.name.toLowerCase())
        ?? (line.target !== undefined
          ? goals.find(item => item.field && item.value === line.target)
          : undefined);
      const latest = line.points.at(-1)?.value;
      const lineTone: GoalTone | undefined = goal && latest !== undefined
        ? (goalSatisfied(relationOf(latest, goal), goal.comparator) ? 'good' : 'danger')
        : undefined;
      const chartOptions: Record<string, string> = {};
      if (drawing === 'ui.line-chart@1') chartOptions.fill = 'none';
      if (lineTone) chartOptions.tone = lineTone;
      components.push({
        id: `line-${id}`, lego: drawing, title: line.name, size: drawing === 'ui.area@1' ? 'full' : 'half', query: id,
        xField: 'localDate', yField: 'value', unit: line.unit.slice(0, 20),
        ...(line.target !== undefined ? { target: line.target } : {}),
        ...(goal ? { goalComparator: goal.comparator } : {}),
        ...(Object.keys(chartOptions).length ? { options: chartOptions } : {})
      });
      drawnTrends += 1;
    }
    const trends = components.filter(item => item.xField === 'localDate' && (item.lego === 'ui.area@1' || item.lego === 'ui.line-chart@1' || item.lego === 'ui.bar-chart@1'));
    if (trends.length === 1) trends[0]!.size = 'full';
    if (table) components.push(table);
    return layoutPage({ title: contract.name, queries, components }, { trackerFields: { [ownName]: typed } });
  };

  let page: PageSpec;
  try { page = build(true); } catch { page = build(false); }
  return { page, numbers, lines, rows: listed, summary: numbers.map(sentence).join(' '), fromRecord };
}

export type LoadedSettingsPage = SettingsPage & { trackerId: string; contract: TrackerContract };

/**
 * Read what is stored for one table and build its page. No lookup, no network.
 * `day` is the day the page is about (after a save: the day that was saved).
 */
export async function loadSettingsPage(
  pool: Pool, workspace: string, owner: string, trackerId: string,
  options: { day: string; period?: SettingsPagePeriod; notes?: string[]; calculationView?: CalculationView; seriesDays?: number; seriesNames?: string[] }
): Promise<LoadedSettingsPage> {
  const asked = await selectTrackerContract(pool, workspace, owner, trackerId);
  if (!asked) throw new Error('no table with that id');
  // The id may be an older version of the table. The newest version of the same name is the table.
  const trackers = await listTrackers(pool, workspace, owner);
  const stored = trackers.find(item => item.name.toLowerCase() === asked.name.toLowerCase());
  if (!stored) throw new Error('no table with that id');
  const settings = await readTableSettings(pool, workspace, owner, trackerId).catch(() => emptyTableSettings());
  const contract = trackerContract.parse({ name: stored.name, timeField: stored.timeField, fields: stored.fields });
  const since = '1970-01-01T00:00:00.000Z';
  const toRows = (entries: Awaited<ReturnType<typeof listEntries>>): TableRow[] => entries.map(entry => ({
    id: entry.id,
    at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
    ...(entry.timeZone ? { timeZone: entry.timeZone } : {}),
    values: entry.values
  }));
  const rows = toRows(await listEntries(pool, workspace, owner, contract.name, since, 2000));

  const storedGoals = await listGoals(pool, workspace, owner, trackerId).catch(() => [] as TableGoal[]);
  if (stored.id !== trackerId) {
    const have = new Set(storedGoals.map(goal => goal.id));
    const newer = await listGoals(pool, workspace, owner, stored.id).catch(() => [] as TableGoal[]);
    storedGoals.push(...newer.filter(goal => !have.has(goal.id)));
  }
  const covered = new Set(storedGoals.map(goal => `${goal.field ?? ''}:${goal.period}`));
  const goals: SettingsPageGoal[] = [
    ...storedGoals,
    ...limitsAsGoals(contract).filter(goal => goal.field && !covered.has(`${goal.field}:${goal.period}`))
  ];

  const profile = await readProfile(pool, workspace, owner).then(profileValueMap).catch(() => ({}));

  const otherRows: Record<string, SourceRow[]> = {};
  const own = contract.name.toLowerCase();
  for (const calculation of settings.calculations) {
    for (const item of Object.values(calculation.inputs)) {
      if (!('table' in item)) continue;
      const name = item.table.toLowerCase();
      if (name === own || otherRows[name]) continue;
      const other = trackers.find(tracker => tracker.name.toLowerCase() === name);
      if (!other) continue;
      const otherContract = trackerContract.parse({ name: other.name, timeField: other.timeField, fields: other.fields });
      otherRows[name] = toRows([...await listEntries(pool, workspace, owner, other.name, since, 2000)].reverse())
        .map(row => ({ day: rowDay(otherContract, row), values: row.values, at: row.at }));
    }
  }

  const built = pageFromSettings({
    contract, rows, settings, goals, profile, otherRows, day: options.day,
    ...(options.period ? { period: options.period } : {}),
    ...(options.notes ? { notes: options.notes } : {}),
    ...(options.calculationView ? { calculationView: options.calculationView } : {}),
    ...(options.seriesDays !== undefined ? { seriesDays: options.seriesDays } : {}),
    ...(options.seriesNames?.length ? { seriesNames: options.seriesNames } : {})
  });
  const sources = [
    previewOf(contract.name, contract.fields, rows.map(row => ({ day: rowDay(contract, row), values: row.values }))),
    ...Object.entries(otherRows).map(([key, listed]) => {
      const other = trackers.find(tracker => tracker.name.toLowerCase() === key);
      const otherContract = other ? trackerContract.parse({ name: other.name, timeField: other.timeField, fields: other.fields }) : undefined;
      return previewOf(otherContract?.name ?? key, otherContract?.fields ?? [], listed);
    })
  ];
  return { ...built, trackerId: stored.id, contract, sources };
}

/** The points for one named line, plus the rows in that window so a chart can list them. */
type SeriesRequestItem = { name: string; key: string; table?: string };

export async function readSeriesBundle(
  pool: Pool, workspace: string, owner: string,
  asked: { name?: string | undefined; request?: string | undefined; days?: number | undefined; from?: string | undefined; to?: string | undefined },
  day: string
): Promise<{
  points: Array<Record<string, string | number>>;
  entries: Array<Record<string, string | number>>;
  labels: Record<string, string>;
  from: string;
  to: string;
} | undefined> {
  if (!asked.name) return undefined;
  let lineName = '';
  let seriesSpec: SeriesRequestItem[] = [];
  let reqFrom: unknown;
  let reqTo: unknown;
  try {
    const body = JSON.parse(asked.request ?? '') as { name?: unknown; series?: unknown; from?: unknown; to?: unknown };
    lineName = typeof body.name === 'string' ? body.name.trim() : '';
    if (Array.isArray(body.series)) {
      seriesSpec = body.series
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map(item => ({
          name: typeof item.name === 'string' ? item.name.trim() : '',
          key: typeof item.key === 'string' && item.key.trim() ? item.key.trim() : (typeof item.name === 'string' ? item.name.trim() : ''),
          ...(typeof item.table === 'string' && item.table.trim() ? { table: item.table.trim() } : {})
        }))
        .filter(item => item.name.length > 0 && item.key.length > 0)
        .slice(0, 8);
    }
    reqFrom = body.from;
    reqTo = body.to;
  } catch { return undefined; }
  if (!lineName && !seriesSpec.length) return undefined;
  const trackers = await listTrackers(pool, workspace, owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === asked.name!.toLowerCase());
  if (!tracker) return undefined;
  const from = normalizeCalendarDay(asked.from ?? reqFrom);
  const to = normalizeCalendarDay(asked.to ?? reqTo);
  const anchorDay = (from && to && from <= to ? to : normalizeCalendarDay(day)) ?? day;
  const span = from && to && from <= to ? daysBetween(from, to) : daysEnding(anchorDay, asked.days ?? 31);
  const seriesDays = Math.max(90, span.length);
  const requestedNames = seriesSpec.length ? seriesSpec.map(item => item.name) : [lineName];
  const loadedByTable = new Map<string, Awaited<ReturnType<typeof loadSettingsPage>>>();
  const primaryLoaded = await loadSettingsPage(pool, workspace, owner, tracker.id, { day: anchorDay, seriesDays, seriesNames: requestedNames });
  loadedByTable.set(tracker.name.toLowerCase(), primaryLoaded);
  const window = new Set(span);
  let points: Array<Record<string, string | number>> = [];
  const seriesLabels: Record<string, string> = {};
  if (seriesSpec.length) {
    const rowsByDay = new Map<string, Record<string, string | number>>();
    for (const item of seriesSpec) {
      seriesLabels[item.key] = item.name;
      const targetTable = item.table ?? tracker.name;
      const tableKey = targetTable.toLowerCase();
      let tableLoaded = loadedByTable.get(tableKey);
      if (!tableLoaded) {
        const found = trackers.find(candidate => candidate.name.toLowerCase() === tableKey);
        if (found) {
          tableLoaded = await loadSettingsPage(pool, workspace, owner, found.id, { day: anchorDay, seriesDays, seriesNames: requestedNames });
          loadedByTable.set(tableKey, tableLoaded);
        }
      }
      const fieldMeta = tableLoaded?.contract.fields.find(f => f.name.toLowerCase() === item.name.toLowerCase() || f.label.toLowerCase() === item.name.toLowerCase());
      const line = tableLoaded?.lines.find(candidate =>
        candidate.name === item.name
        || candidate.name.toLowerCase() === item.name.toLowerCase()
        || (fieldMeta && candidate.name.toLowerCase() === fieldMeta.label.toLowerCase())
      );
      if (fieldMeta?.label && !seriesLabels[item.key]?.includes(' ')) seriesLabels[item.key] = fieldMeta.label;
      for (const point of line?.points ?? []) {
        if (!window.has(point.day)) continue;
        const row = rowsByDay.get(point.day) ?? { localDate: point.day };
        row[item.key] = point.value;
        rowsByDay.set(point.day, row);
      }
    }
    points = span.flatMap(dayKey => {
      const row = rowsByDay.get(dayKey);
      return row ? [row] : [];
    });
  } else {
    const line = primaryLoaded.lines.find(item => item.name === lineName || item.name.toLowerCase() === lineName.toLowerCase());
    points = (line?.points ?? []).filter(point => window.has(point.day)).map(point => ({ localDate: point.day, value: point.value }));
  }
  const startDay = span[0] ?? anchorDay;
  // Pad the UTC timestamp lower bound by 1 day so early-morning entries in UTC+ zones are not dropped before local-day filtering.
  const stored = await listEntries(pool, workspace, owner, tracker.name, `${shiftDay(startDay, -1)}T00:00:00.000Z`, 500);
  const tableRows: TableRow[] = stored.map(entry => ({
    id: entry.id,
    at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
    ...(entry.timeZone ? { timeZone: entry.timeZone } : {}),
    values: entry.values ?? {}
  }));
  const detail = flattenRows(tableRows, primaryLoaded.contract.fields, primaryLoaded.contract.timeField, row => rowDay(primaryLoaded.contract, row as TableRow), {
    from: span[0], to: span.at(-1)
  });
  return { points, entries: detail.entries, labels: { ...detail.labels, ...seriesLabels }, from: span[0] ?? anchorDay, to: span.at(-1) ?? anchorDay };
}

/** The points for one named line on a table: a stored calculation, or a number field. The page and the card both read this. */
export async function readTableSeries(
  pool: Pool, workspace: string, owner: string,
  asked: { name?: string | undefined; request?: string | undefined; days?: number | undefined },
  day: string
): Promise<Array<{ localDate: string; value: number }>> {
  const points = (await readSeriesBundle(pool, workspace, owner, asked, day))?.points ?? [];
  return points.filter((point): point is { localDate: string; value: number } =>
    typeof point.localDate === 'string' && typeof point.value === 'number'
  );
}

const previewColumns = 4;
const previewRows = 20;

/** The newest rows of one table, a few columns, as text. Nothing here is specific to a subject. */
function previewOf(
  name: string,
  fields: Array<{ name: string; label: string }>,
  rows: Array<{ day: string; values: Record<string, unknown> }>
): { name: string; columns: string[]; rows: Array<Record<string, string>> } {
  const picked = fields.slice(0, previewColumns);
  const columns = picked.map(field => field.label || field.name);
  const sorted = [...rows].sort((left, right) => right.day < left.day ? -1 : right.day > left.day ? 1 : 0).slice(0, previewRows);
  return {
    name,
    columns,
    rows: sorted.map(row => Object.fromEntries(picked.map((field, index) => {
      const raw = row.values[field.name];
      const column = columns[index] ?? field.name;
      if (raw == null || raw === '') return [column, ''];
      if (typeof raw === 'number' && Number.isFinite(raw)) return [column, String(Math.round(raw * 100) / 100)];
      return [column, String(raw).slice(0, 40)];
    })))
  };
}
