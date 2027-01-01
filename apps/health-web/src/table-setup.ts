import type { Pool } from 'pg';
import { z } from 'zod';
import { runCalculation, type Calculation, type CalculationInput, type CalculationRun, type SourceRow } from './calculation-run.js';
import { loadPendingRows, type PendingProfileValue, type PendingTableSetup } from './conversation-pending.js';
import { listStarters, starterContract } from './journal-to-tracker.js';
import { profileFixedFields, profileValueMap, readProfile, saveProfile, type ProfileValue } from './profile-read.js';
import { calculationStarters, starterAsCalculation } from './table-formulas.js';
import { goalStatusLine, listGoals, removeGoal, resolveEffectiveGoals, saveGoal, tableGoal, type TableGoal } from './table-goals.js';
import {
  calculationInput, emptyTableSettings, proposeTableSettings, readTableSettings, saveTableSettings, tableSettings, undoTableSettings,
  type PlannedTable, type SettingsCalculation, type TableSettings
} from './table-settings.js';
import { listEntries, listTrackers, saveTracker, trackerContract, type TrackerContract, type TrackerField } from './trackers.js';

/**
 * One staged change for one table: the table itself when it is new, its goals, its calculations and its
 * dashboard blocks. The person sees all of it in plain lines and one yes stores all of it.
 * This file knows tables, fields, field types, goals, calculations and blocks. Nothing else.
 */

const placeholderId = '00000000-0000-4000-8000-000000000000';
const numberTypes = new Set<string>(['number', 'count', 'duration', 'money', 'percent', 'rating']);
const periodWords: Record<string, string> = { day: 'today', week: 'this week', month: 'this month', all: 'all rows' };

const goalInput = z.strictObject({
  field: z.string().min(1).max(40).optional(),
  /** The name of a calculation stored on this table. */
  calculation: z.string().min(1).max(40).optional(),
  formula: z.string().min(1).max(40).optional(),
  comparator: z.enum(['at-most', 'at-least', 'between']),
  value: z.number().finite(),
  valueHigh: z.number().finite().optional(),
  period: z.enum(['day', 'week', 'month', 'rolling', 'until-date', 'entry']),
  windowDays: z.number().int().min(1).max(366).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  measure: z.enum(['sum', 'average', 'latest']).optional(),
  groupBy: z.string().min(1).max(40).optional(),
  filter: z.array(z.unknown()).max(12).optional(),
  note: z.string().max(500).optional()
});

const calculationRef = z.strictObject({ calculation: z.string().min(1).max(60) });
const setupValue = z.union([calculationInput, calculationRef]);

const starterCalculation = z.strictObject({
  starter: z.string().min(1).max(60),
  /** Where each input of the starter comes from. Keys are the starter's input names. */
  from: z.record(z.string(), setupValue).optional(),
  name: z.string().min(1).max(60).optional()
});

const writtenCalculation = z.strictObject({
  name: z.string().min(1).max(60),
  unit: z.string().max(24).default(''),
  expression: z.string().min(1).max(1200),
  inputs: z.record(z.string(), setupValue),
  source: z.string().max(500).optional()
});

const blockInput = z.strictObject({
  id: z.string().optional(),
  lego: z.string().optional(),
  shows: z.unknown(),
  period: z.enum(['day', 'week', 'month', 'all']).default('day'),
  title: z.string().min(1).max(80).optional(),
  source: z.string().max(500).optional()
});

const fillInput = z.strictObject({
  fields: z.array(z.string().min(1).max(40)).min(1).max(20),
  source: z.string().min(1).max(500),
  keyField: z.string().min(1).max(40),
  map: z.record(z.string().min(1).max(40), z.string().min(1).max(60)).optional()
});

export const setupInput = z.strictObject({
  name: z.string().trim().min(1).max(40),
  contract: z.unknown().optional(),
  starter: z.string().trim().min(1).max(60).optional(),
  goals: z.array(goalInput).max(12).optional(),
  calculations: z.array(z.union([starterCalculation, writtenCalculation])).max(12).optional(),
  blocks: z.array(blockInput).max(24).optional(),
  fills: z.array(fillInput).max(8).optional(),
  labelField: z.string().min(1).max(40).optional(),
  section: z.string().trim().max(40).optional(),
  /** Ordered block ids or titles for dashboard layout ordering. */
  order: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
  /** Names of calculations, ids or titles of blocks, or ids/fields/formulas of goals to remove from what is stored. */
  drop: z.array(z.string().min(1).max(80)).max(24).optional()
});
export type SetupInput = z.input<typeof setupInput>;

export type SetupProposal =
  | { ok: true; pending: PendingTableSetup; lines: string[] }
  | { ok: false; problems: string[] };

type StoredTable = { id: string; name: string; timeField: string; fields: TrackerField[] };

function issues(error: z.ZodError): string[] {
  return error.issues.flatMap(issue => {
    const nested = 'unionErrors' in issue && Array.isArray(issue.unionErrors)
      ? issue.unionErrors.flatMap((err: z.ZodError) => issues(err)).slice(0, 6)
      : [];
    const line = `${issue.path.join('.') || 'input'}: ${issue.message}`;
    return nested.length ? [`${line} (${nested.join('; ')})`] : [line];
  });
}

type DraftInput = CalculationInput | { calculation: string };
type DraftCalc = { name: string; unit: string; expression: string; inputs: Record<string, DraftInput>; source?: string };

/** A calculation input may name another calculation in the same change. Copy that expression in, with its inputs renamed, so what is stored only names tables, profile values and constants. */
function foldCalculationRefs(items: DraftCalc[], problems: string[]): void {
  const byName = new Map(items.map(item => [item.name.toLowerCase(), item]));
  const done = new Set<string>();
  const fold = (name: string, stack: string[]): boolean => {
    const keyLower = name.toLowerCase();
    const item = byName.get(keyLower);
    if (!item) { problems.push(`No calculation named ${name}.`); return false; }
    if (stack.includes(keyLower)) { problems.push(`Calculation ${item.name} refers to itself.`); return false; }
    if (done.has(keyLower)) return true;
    const inputs: Record<string, DraftInput> = {};
    let expression = item.expression;
    for (const [key, input] of Object.entries(item.inputs)) {
      if (!('calculation' in input)) { inputs[key] = input; continue; }
      if (!fold(input.calculation, [...stack, keyLower])) return false;
      const inner = byName.get(input.calculation.toLowerCase());
      if (!inner) return false;
      const prefix = `${key}_`;
      for (const [innerKey, innerInput] of Object.entries(inner.inputs)) {
        if ('calculation' in innerInput) { problems.push(`Calculation ${item.name} still points at ${input.calculation}.`); return false; }
        inputs[`${prefix}${innerKey}`] = innerInput;
      }
      const renamed = inner.expression.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, word => Object.hasOwn(inner.inputs, word) ? `${prefix}${word}` : word);
      expression = expression.replace(new RegExp(`\\b${key}\\b`, 'g'), `(${renamed})`);
    }
    item.expression = expression;
    item.inputs = inputs;
    done.add(keyLower);
    return true;
  };
  for (const item of items) fold(item.name, []);
}

/** Fold same-table calculation references so a record can be stored and run. */
export function foldStoredCalculations(calculations: DraftCalc[]): string[] {
  const draft = structuredClone(calculations);
  const problems: string[] = [];
  foldCalculationRefs(draft, problems);
  calculations.splice(0, calculations.length, ...draft);
  return problems;
}

function asRunnable(stored: { name: string; unit: string; expression: string; inputs: Record<string, z.infer<typeof calculationInput>> }): Calculation {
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
    } else inputs[name] = { constant: input.constant };
  }
  return { name: stored.name, unit: stored.unit, expression: stored.expression, inputs };
}

/** Where a missing input was meant to come from, in plain words. */
function missingWords(calculation: Calculation, names: readonly string[]): string {
  return names.map(name => {
    const input = calculation.inputs[name];
    if (!input) return name;
    if ('profile' in input) return `${name} (profile value "${input.profile}", not saved yet)`;
    if ('table' in input) {
      const least = input.min ? `, at least ${input.min} values` : '';
      const why = input.min ? 'not enough values' : 'no rows yet';
      return `${name} (${input.aggregate} of ${input.field} in ${input.table}, ${periodWords[input.period] ?? input.period}${least}: ${why})`;
    }
    return name;
  }).join('; ');
}

/** The names of the profile values a run could not find. */
export function missingProfileNames(calculation: Calculation, names: readonly string[]): string[] {
  return names.flatMap(name => {
    const input = calculation.inputs[name];
    return input && 'profile' in input ? [input.profile] : [];
  });
}

async function storedTables(pool: Pool, workspace: string, owner: string): Promise<StoredTable[]> {
  const trackers = await listTrackers(pool, workspace, owner);
  return trackers.map(item => ({ id: item.id, name: item.name, timeField: item.timeField, fields: z.array(z.custom<TrackerField>()).parse(item.fields) }));
}

/** The rows and profile values a list of calculations reads. Nothing is looked up outside the database. */
async function sourcesFor(pool: Pool, workspace: string, owner: string, day: string, calculations: readonly Calculation[], tables: readonly StoredTable[]) {
  const rows: Record<string, SourceRow[]> = {};
  for (const calculation of calculations) {
    for (const input of Object.values(calculation.inputs)) {
      if (!('table' in input)) continue;
      const key = input.table.toLowerCase();
      if (rows[key]) continue;
      const table = tables.find(item => item.name.toLowerCase() === key);
      if (!table) { rows[key] = []; continue; }
      const entries = await listEntries(pool, workspace, owner, table.name, '1970-01-01T00:00:00.000Z', 2000);
      rows[key] = [...entries].reverse().map(entry => {
        const own = entry.values[table.timeField];
        const at = entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt);
        return { day: (typeof own === 'string' && own ? own : at).slice(0, 10), values: entry.values, at };
      });
    }
  }
  const profile = await readProfile(pool, workspace, owner).then(profileValueMap).catch(() => ({} as Record<string, number | string>));
  return { rows: (table: string) => rows[table.toLowerCase()] ?? [], profile, today: day };
}

function exampleLine(calculation: Calculation, run: CalculationRun): string {
  if (run.ok) return `Example for "${calculation.name}" from your own rows: ${run.worked}.`;
  if ('missing' in run) return `Example for "${calculation.name}": not yet. It needs ${missingWords(calculation, run.missing)}.`;
  return `Example for "${calculation.name}": it cannot be worked out now (${run.error}).`;
}

function comparatorWords(goal: { comparator: string; value: number; valueHigh?: number | undefined }): string {
  if (goal.comparator === 'between') return `between ${goal.value} and ${goal.valueHigh ?? goal.value}`;
  return `${goal.comparator === 'at-least' ? 'at least' : 'at most'} ${goal.value}`;
}

function goalPeriod(goal: { period: string; windowDays?: number | undefined; endDate?: string | undefined }): string {
  if (goal.period === 'entry') return 'per row';
  if (goal.period === 'rolling') return `over the last ${goal.windowDays ?? 1} days`;
  if (goal.period === 'until-date') return `until ${goal.endDate ?? 'the end date'}`;
  return `per ${goal.period}`;
}

function slug(text: string, taken: Set<string>): string {
  const base = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'block';
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

function defaultLego(shows: unknown): string {
  if (shows && typeof shows === 'object') {
    if ('goal' in shows) return 'ui.goal@1';
    if ('calculation' in shows) return 'ui.text@1';
  }
  return 'ui.kpi@1';
}

function sameContent(left: unknown, right: unknown): boolean {
  const strip = (value: unknown) => JSON.stringify(value, (key, inner: unknown) => key === 'approvedAt' ? undefined : inner);
  return strip(left) === strip(right);
}

/**
 * Check a proposed setup and say in plain lines what one yes would store. Stores nothing.
 * `sources` is the set of public addresses the lookups of this chat returned. A calculation that names a
 * source outside it is refused, so a source is always a page that was really read.
 */
/** Tables that are waiting to be created. A calculation may read one of them before it exists. */
async function plannedTables(pool: Pool, workspace: string): Promise<PlannedTable[]> {
  const planned: PlannedTable[] = [];
  for (const row of await loadPendingRows(pool, workspace)) {
    const contract = row.pending.kind === 'table-setup' || row.pending.kind === 'tracker-create' ? row.pending.contract : undefined;
    if (!contract) continue;
    const parsed = trackerContract.safeParse(contract);
    if (parsed.success) planned.push({ name: parsed.data.name, fields: parsed.data.fields });
  }
  return planned;
}

/** The model often adds keys the check does not use, and says "today" for a day. Keep the known keys and that word. */
function normalizeSetup(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const body = raw as Record<string, unknown>;
  if (!Array.isArray(body.calculations)) return raw;
  const inputsOf = (value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const mapped: Record<string, unknown> = {};
    for (const [key, input] of Object.entries(value as Record<string, unknown>)) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) { mapped[key] = input; continue; }
      const item = { ...(input as Record<string, unknown>) };
      if (item.period === 'today') item.period = 'day';
      mapped[key] = item;
    }
    return mapped;
  };
  return {
    ...body,
    calculations: body.calculations.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const calc = item as Record<string, unknown>;
      if (typeof calc.starter === 'string') {
        const kept: Record<string, unknown> = { starter: calc.starter };
        if (calc.from !== undefined) kept.from = inputsOf(calc.from);
        if (typeof calc.name === 'string') kept.name = calc.name;
        return kept;
      }
      return { ...calc, ...(calc.inputs !== undefined ? { inputs: inputsOf(calc.inputs) } : {}) };
    })
  };
}

export async function proposeSetup(
  pool: Pool, workspace: string, owner: string, raw: unknown,
  options: { day: string; sources?: ReadonlySet<string> }
): Promise<SetupProposal> {
  const parsed = setupInput.safeParse(normalizeSetup(raw));
  if (!parsed.success) return { ok: false, problems: issues(parsed.error) };
  const input = parsed.data;
  const tables = await storedTables(pool, workspace, owner);
  const planned = await plannedTables(pool, workspace);
  const existing = tables.find(item => item.name.toLowerCase() === input.name.toLowerCase());
  const problems: string[] = [];

  let contract: TrackerContract | undefined;
  if (input.contract !== undefined || input.starter !== undefined) {
    if (existing) return { ok: false, problems: [`A table named ${existing.name} already exists. Leave out the fields to change what is stored for it.`] };
    if (input.contract !== undefined) {
      const read = trackerContract.safeParse(input.contract);
      if (!read.success) return { ok: false, problems: issues(read.error) };
      contract = read.data;
    } else {
      const starter = starterContract(input.starter ?? '');
      if (!starter) return { ok: false, problems: [`There is no starter named ${input.starter}. Starters: ${listStarters().map(item => item.name).join(', ') || 'none'}.`] };
      contract = starter;
    }
  } else if (!existing) {
    return { ok: false, problems: [tables.length ? `No table named ${input.name}. Tables: ${tables.map(item => item.name).join(', ')}. To create it, pass its fields.` : `No table named ${input.name}. To create it, pass its fields.`] };
  }
  const tableName = contract?.name ?? existing?.name ?? input.name;
  const fields = contract?.fields ?? existing?.fields ?? [];
  const fieldByName = new Map(fields.map(field => [field.name, field]));

  const current = existing ? await readTableSettings(pool, workspace, owner, existing.id).catch(() => emptyTableSettings()) : emptyTableSettings();
  const storedGoals = existing ? await listGoals(pool, workspace, owner, existing.id).catch(() => [] as TableGoal[]) : [];

  // Calculations: a starter picked by id with its inputs mapped, or an expression that was looked up or given.
  const proposedCalculations: DraftCalc[] = [];
  for (const item of input.calculations ?? []) {
    if ('starter' in item) {
      const starter = calculationStarters.find(entry => entry.id === item.starter);
      if (!starter) {
        problems.push(`There is no starting calculation with the id ${item.starter}.`);
        continue;
      }
      const plain: Record<string, z.infer<typeof calculationInput>> = {};
      const refs: Record<string, { calculation: string }> = {};
      for (const [key, value] of Object.entries(item.from ?? {})) {
        if ('calculation' in value) refs[key] = value;
        else plain[key] = value;
      }
      const made = starterAsCalculation(starter, asRunnable({ name: '', unit: '', expression: '', inputs: plain }).inputs);
      const still = made.unmapped.filter(name => !refs[name]);
      if (still.length) {
        problems.push(`The starting calculation ${starter.id} still needs a place for ${still.join(', ')}. Map each one to a table field, a profile value, or another calculation in this change.`);
        continue;
      }
      proposedCalculations.push({
        name: item.name ?? made.calculation.name, unit: made.calculation.unit, expression: made.calculation.expression,
        inputs: { ...made.calculation.inputs, ...refs } as DraftCalc['inputs'],
        ...(starter.source && /^https:\/\//.test(starter.source) ? { source: starter.source } : {})
      });
      continue;
    }
    const already = current.calculations.find(stored => stored.name.toLowerCase() === item.name.toLowerCase());
    const unchanged = already ? sameContent({ ...already, name: item.name }, { ...item }) : false;
    if (item.source && !unchanged && options.sources && !options.sources.has(item.source)) {
      problems.push(`Calculation ${item.name}: ${item.source} is not a page the lookup returned. Look it up and read it first, or leave the source out when the person gave the expression.`);
      continue;
    }
    proposedCalculations.push({
      name: item.name, unit: item.unit, expression: item.expression, inputs: item.inputs as DraftCalc['inputs'],
      ...(item.source ? { source: item.source } : {})
    });
  }
  foldCalculationRefs(proposedCalculations, problems);

  const drop = new Set((input.drop ?? []).map(name => name.toLowerCase()));
  const byName = new Map(proposedCalculations.map(item => [item.name.toLowerCase(), item]));
  const replacedCalcKeys = new Set<string>();
  const keptCalculations = current.calculations
    .filter(item => byName.has(item.name.toLowerCase()) || !drop.has(item.name.toLowerCase()))
    .map(item => {
      const replacement = byName.get(item.name.toLowerCase());
      if (!replacement) return item;
      replacedCalcKeys.add(item.name.toLowerCase());
      return replacement;
    });
  const appendedCalculations = proposedCalculations.filter(item => !replacedCalcKeys.has(item.name.toLowerCase()));
  const calculations: Array<{ name: string; [key: string]: unknown }> = [
    ...keptCalculations,
    ...appendedCalculations
  ];
  const canonicalCalcName = new Map(calculations.map(item => [item.name.toLowerCase(), item.name]));
  const droppedCalcNames = new Set(
    current.calculations
      .map(item => item.name.toLowerCase())
      .filter(key => drop.has(key) && !byName.has(key))
  );

  const normalizeBlockShows = (shows: unknown): unknown => {
    if (shows && typeof shows === 'object' && !Array.isArray(shows) && 'calculation' in shows) {
      const calcRef = (shows as { calculation?: unknown }).calculation;
      if (typeof calcRef === 'string') {
        const canonical = canonicalCalcName.get(calcRef.toLowerCase());
        if (canonical && canonical !== calcRef) {
          return { ...(shows as Record<string, unknown>), calculation: canonical };
        }
      }
    }
    return shows;
  };

  const takenIds = new Set(current.blocks.map(block => block.id));
  const existingBlockIdByLower = new Map(current.blocks.map(block => [block.id.toLowerCase(), block.id]));
  const proposedBlocks = (input.blocks ?? []).map(block => {
    const explicitId = block.id ? (existingBlockIdByLower.get(block.id.toLowerCase()) ?? block.id) : undefined;
    const resolvedId = explicitId ?? slug(block.title ?? 'block', takenIds);
    takenIds.add(resolvedId);
    const normalizedShows = normalizeBlockShows(block.shows);
    return {
      id: resolvedId,
      lego: block.lego ?? defaultLego(normalizedShows),
      shows: normalizedShows,
      period: block.period,
      ...(block.title ? { title: block.title } : {}),
      ...(block.source ? { source: block.source } : {})
    };
  });

  const proposedByIdLower = new Map(proposedBlocks.map(block => [block.id.toLowerCase(), block]));
  const replacedBlockKeys = new Set<string>();
  const keptCurrentBlocks = current.blocks
    .filter(block => {
      if (proposedByIdLower.has(block.id.toLowerCase())) return true;
      if (drop.has(block.id.toLowerCase())) return false;
      if (block.title && drop.has(block.title.toLowerCase())) return false;
      if ('calculation' in block.shows && droppedCalcNames.has(block.shows.calculation.toLowerCase())) return false;
      return true;
    })
    .map(block => {
      const replacement = proposedByIdLower.get(block.id.toLowerCase());
      if (replacement) {
        replacedBlockKeys.add(block.id.toLowerCase());
        return replacement;
      }
      const normalizedShows = normalizeBlockShows(block.shows);
      return normalizedShows === block.shows ? block : { ...block, shows: normalizedShows };
    });
  const appendedBlocks = proposedBlocks.filter(block => !replacedBlockKeys.has(block.id.toLowerCase()));
  let nextBlocks: Array<{ id: string; title?: string | undefined; [key: string]: unknown }> = [
    ...keptCurrentBlocks,
    ...appendedBlocks
  ];

  if (input.order?.length) {
    const remaining = [...nextBlocks];
    const ordered: typeof nextBlocks = [];
    for (const ref of input.order) {
      const needle = ref.trim().toLowerCase();
      if (!needle) continue;
      const idx = remaining.findIndex(
        block => block.id.toLowerCase() === needle || (block.title !== undefined && block.title.toLowerCase() === needle)
      );
      if (idx >= 0) {
        ordered.push(remaining[idx]!);
        remaining.splice(idx, 1);
      }
    }
    nextBlocks = [...ordered, ...remaining];
  }
  const blocks: unknown[] = nextBlocks;

  const fillKey = (fill: { source: string; keyField: string }) => `${fill.source.toLowerCase()}|${fill.keyField.toLowerCase()}`;
  const proposedFillsByKey = new Map((input.fills ?? []).map(fill => [fillKey(fill), fill]));
  const replacedFillKeys = new Set<string>();
  const keptFills = (current.fills ?? [])
    .filter(fill => {
      const key = fillKey(fill);
      if (proposedFillsByKey.has(key)) return true;
      return !drop.has(key) && !drop.has(fill.source.toLowerCase());
    })
    .map(fill => {
      const key = fillKey(fill);
      const replacement = proposedFillsByKey.get(key);
      if (!replacement) return fill;
      replacedFillKeys.add(key);
      return replacement;
    });
  const appendedFills = (input.fills ?? []).filter(fill => !replacedFillKeys.has(fillKey(fill)));
  const nextFills = [...keptFills, ...appendedFills];

  const labelField = input.labelField ?? current.labelField;
  const nextSection = input.section !== undefined ? (input.section || undefined) : current.section;
  const record = {
    ...(labelField ? { labelField } : {}),
    ...(nextSection ? { section: nextSection } : {}),
    blocks,
    calculations,
    ...(nextFills.length ? { fills: nextFills } : {}),
    ...(current.connectors?.length ? { connectors: current.connectors } : {})
  };
  const recordChanges = !sameContent(record, {
    ...current,
    blocks: current.blocks,
    calculations: current.calculations
  });

  // Goals: a goal on the same field or calculation and period replaces the stored one.
  const calculationNames = new Set(calculations.map(item => String((item as { name?: unknown }).name ?? '').toLowerCase()));
  const goals: Array<Record<string, unknown>> = [];
  const dropGoals: string[] = [];
  const goalLines: string[] = [];
  for (const goal of input.goals ?? []) {
    const formula = goal.calculation ?? goal.formula;
    const { calculation: _calculation, formula: _formula, ...rest } = goal;
    const body: Record<string, unknown> = { ...rest, ...(formula ? { formula } : {}) };
    const checked = tableGoal.safeParse({ ...body, id: placeholderId, workspace, owner, table: placeholderId, createdAt: new Date().toISOString() });
    if (!checked.success) {
      problems.push(...issues(checked.error).map(text => `Goal: ${text}`));
      continue;
    }
    let label = formula ?? '';
    if (goal.field) {
      const field = fieldByName.get(goal.field);
      if (!field) { problems.push(`Goal: ${tableName} has no field named ${goal.field}.`); continue; }
      if (!numberTypes.has(field.type)) { problems.push(`Goal: ${goal.field} is ${field.type}. A goal needs a number field.`); continue; }
      label = field.label;
    } else if (formula && !calculationNames.has(formula.toLowerCase())) {
      problems.push(`Goal: there is no calculation named ${formula} on ${tableName}. Add the calculation in the same change.`);
      continue;
    }
    const replaced = storedGoals.filter(stored => stored.period === goal.period && (goal.field ? stored.field === goal.field : stored.formula?.toLowerCase() === formula?.toLowerCase()));
    dropGoals.push(...replaced.map(stored => stored.id));
    goals.push(body);
    goalLines.push(`${replaced.length ? 'Change goal' : 'Add goal'}: ${label} ${comparatorWords(goal)} ${goalPeriod(goal)}.`);
  }
  for (const stored of storedGoals) {
    if (dropGoals.includes(stored.id)) continue;
    const names = [stored.id, stored.field, stored.formula].filter((value): value is string => Boolean(value)).map(value => value.toLowerCase());
    if (!names.some(name => drop.has(name))) continue;
    dropGoals.push(stored.id);
    goalLines.push(`Remove goal: ${stored.field ?? stored.formula ?? 'goal'} ${comparatorWords(stored)} ${goalPeriod(stored)}.`);
  }
  if (problems.length) return { ok: false, problems };

  // The record is checked by the same reader that later stores it. A new table is created inside a
  // transaction that is rolled back, so the check sees the real fields and nothing stays.
  let checkedRecord: TableSettings | undefined;
  let recordLines: string[] = [];
  if (existing) {
    if (recordChanges) {
      const proposal = await proposeTableSettings(pool, workspace, owner, existing.id, record, { planned });
      if (!proposal.ok) return { ok: false, problems: proposal.problems };
      checkedRecord = proposal.record;
      recordLines = proposal.lines;
    }
  } else if (contract) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const made = await saveTracker(client as unknown as Pool, workspace, owner, contract);
      const proposal = await proposeTableSettings(client as unknown as Pool, workspace, owner, made.id, record, { planned });
      if (!proposal.ok) return { ok: false, problems: proposal.problems };
      if (blocks.length || calculations.length || labelField || nextSection || nextFills.length) {
        checkedRecord = proposal.record;
        recordLines = proposal.lines;
      }
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }
  recordLines = recordLines.filter(line => line !== 'Nothing changes.');
  if (checkedRecord) {
    if (current.section !== checkedRecord.section) {
      recordLines.push(
        checkedRecord.section
          ? `Place under section "${checkedRecord.section}".`
          : `Remove section "${current.section ?? ''}".`
      );
    }
    const prevBlockOrder = current.blocks.map(block => block.id).join(',');
    const nextBlockOrder = checkedRecord.blocks.map(block => block.id).join(',');
    if (input.order?.length && prevBlockOrder !== nextBlockOrder) {
      recordLines.push(`Order blocks: ${checkedRecord.blocks.map(block => `"${block.title ?? block.id}"`).join(', ')}.`);
    }
  }
  if (!contract && !recordLines.length && !goalLines.length) return { ok: false, problems: ['Nothing would change. Nothing was staged.'] };

  // A worked example for each calculation in this change, from the person's own rows and profile.
  const runnable = proposedCalculations.map(item => asRunnable({
    name: item.name, unit: item.unit, expression: item.expression,
    inputs: Object.fromEntries(Object.entries(item.inputs).filter((entry): entry is [string, Exclude<DraftInput, { calculation: string }>] => !('calculation' in entry[1])))
  }));
  const exampleTables = contract ? [...tables] : tables;
  const sources = await sourcesFor(pool, workspace, owner, options.day, runnable, exampleTables);
  const examples = runnable.map(calculation => exampleLine(calculation, runCalculation(calculation, sources)));

  const head = contract
    ? [`Create the table "${tableName}".`, `Fields: ${contract.fields.map(field => `${field.label} (${field.type})`).join(', ')}.`]
    : [`Change what is stored for "${tableName}".`];
  const lines = [...head, ...goalLines, ...recordLines, ...examples];
  const counts = [
    goals.length ? `${goals.length} ${goals.length === 1 ? 'goal' : 'goals'}` : '',
    proposedCalculations.length ? `${proposedCalculations.length} ${proposedCalculations.length === 1 ? 'calculation' : 'calculations'}` : '',
    proposedBlocks.length ? `${proposedBlocks.length} dashboard ${proposedBlocks.length === 1 ? 'block' : 'blocks'}` : ''
  ].filter(Boolean);
  const summary = contract
    ? `This will create the ${tableName} table${counts.length ? ` with ${counts.join(', ')}` : ''}.`
    : `This will change what is stored for ${tableName}${counts.length ? `: ${counts.join(', ')}` : ''}.`;
  const pending: PendingTableSetup = {
    kind: 'table-setup',
    table: tableName,
    ...(contract ? { contract } : {}),
    goals, dropGoals,
    ...(checkedRecord ? { record: checkedRecord } : {}),
    preview: { text: [summary, ...lines.slice(1)].join('\n'), count: 0, examples: [] }
  };
  return { ok: true, pending, lines };
}

type GoalBody = Omit<TableGoal, 'id' | 'workspace' | 'owner' | 'table' | 'createdAt'>;

function goalBody(goal: TableGoal): GoalBody {
  const { id: _id, workspace: _workspace, owner: _owner, table: _table, createdAt: _createdAt, ...body } = goal;
  return body;
}

/** The same text for two goals that say the same thing, whatever their ids are. */
function goalKey(goal: TableGoal): string {
  return JSON.stringify(Object.entries(goalBody(goal)).filter(([, value]) => value !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Keep the goals a table had before a change, next to the record it had before the same change. */
async function keepEarlierGoals(inside: Pool, workspace: string, owner: string, table: string, trackerId: string, goals: readonly TableGoal[], recordSaved: boolean) {
  const kept = JSON.stringify(goals);
  if (recordSaved) {
    await inside.query('UPDATE table_settings SET previous_goals=$4::jsonb WHERE workspace=$1 AND owner=$2 AND table_name=$3', [workspace, owner, table, kept]);
    return;
  }
  // Only goals changed. The record stays, and it is also the record from before this change.
  const empty = JSON.stringify(emptyTableSettings());
  await inside.query(
    `INSERT INTO table_settings (workspace, owner, table_name, tracker_id, record, previous, previous_goals, updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$5::jsonb,$6::jsonb,now())
     ON CONFLICT (workspace, owner, table_name) DO UPDATE
       SET previous = table_settings.record, previous_goals = EXCLUDED.previous_goals, updated_at = now()`,
    [workspace, owner, table, trackerId, empty, kept]
  );
}

/**
 * Check whether the last approved change to a table can be put back, and say in plain lines what one yes would do.
 * Stores nothing. One step back is kept: the record, and the goals when they were kept with it.
 */
export async function proposeRestore(pool: Pool, workspace: string, owner: string, tableName: string): Promise<SetupProposal> {
  const found = (await storedTables(pool, workspace, owner)).find(item => item.name.toLowerCase() === tableName.toLowerCase());
  if (!found) return { ok: false, problems: [`No table named ${tableName}.`] };
  const { rows } = await pool.query(
    'SELECT previous, previous_goals FROM table_settings WHERE workspace=$1 AND owner=$2 AND table_name=$3',
    [workspace, owner, found.name]
  );
  const row = rows[0] as { previous: unknown; previous_goals: unknown } | undefined;
  if (!row || row.previous == null) return { ok: false, problems: [`There is no earlier stored record for ${found.name} to go back to.`] };
  const earlier = tableSettings.safeParse(row.previous);
  if (!earlier.success) return { ok: false, problems: [`The earlier stored record for ${found.name} cannot be read, so it cannot be put back.`] };
  const proposal = await proposeTableSettings(pool, workspace, owner, found.id, earlier.data);
  if (!proposal.ok) return { ok: false, problems: [`The earlier stored record no longer fits the fields of ${found.name}.`, ...proposal.problems] };
  const recordLines = proposal.lines.filter(line => line !== 'Nothing changes.');

  const goals: PendingTableSetup['goals'] = [];
  const dropGoals: string[] = [];
  const goalLines: string[] = [];
  const earlierGoals = z.array(tableGoal).safeParse(row.previous_goals);
  if (row.previous_goals == null || !earlierGoals.success) {
    goalLines.push('Goals are not changed: no earlier goals were kept with that change.');
  } else {
    const current = await listGoals(pool, workspace, owner, found.id);
    const labelOf = (goal: TableGoal) => (goal.field ? found.fields.find(field => field.name === goal.field)?.label : undefined) ?? goal.field ?? goal.formula ?? 'goal';
    const before = new Set(earlierGoals.data.map(goalKey));
    const now = new Set(current.map(goalKey));
    for (const goal of current) {
      if (before.has(goalKey(goal))) continue;
      dropGoals.push(goal.id);
      goalLines.push(`Remove goal: ${labelOf(goal)} ${comparatorWords(goal)} ${goalPeriod(goal)}.`);
    }
    for (const goal of earlierGoals.data) {
      if (now.has(goalKey(goal))) continue;
      goals.push({ ...goalBody(goal) });
      goalLines.push(`Put back goal: ${labelOf(goal)} ${comparatorWords(goal)} ${goalPeriod(goal)}.`);
    }
    if (!goals.length && !dropGoals.length) goalLines.push('Goals stay as they are.');
  }
  if (!recordLines.length && !goals.length && !dropGoals.length) {
    return { ok: false, problems: [`What is stored for ${found.name} is already the same as before the last approved change.`] };
  }
  const head = `Put back what was stored for "${found.name}" before the last approved change.`;
  const lines = [head, ...recordLines, ...goalLines];
  const pending: PendingTableSetup = {
    kind: 'table-setup', table: found.name, goals, dropGoals, restore: true,
    preview: { text: [`This will put back what was stored for ${found.name} before the last approved change.`, ...lines.slice(1)].join('\n'), count: 0, examples: [] }
  };
  return { ok: true, pending, lines };
}

/**
 * For each goal that points at a calculation the table does not store: one line that says so and how to add it.
 * When a starting calculation has that id, the line offers it through the normal staged change. Nothing is added here.
 */
export async function missingCalculationOffers(pool: Pool, workspace: string, owner: string, trackerId: string): Promise<string[]> {
  const table = (await storedTables(pool, workspace, owner)).find(item => item.id === trackerId);
  if (!table) return [];
  const goals = await listGoals(pool, workspace, owner, trackerId).catch(() => [] as TableGoal[]);
  const wanted = [...new Set(goals.flatMap(goal => goal.formula ? [goal.formula] : []))];
  if (!wanted.length) return [];
  const settings = await readTableSettings(pool, workspace, owner, trackerId).catch(() => emptyTableSettings());
  const stored = new Set(settings.calculations.map(item => item.name.toLowerCase()));
  return wanted.filter(name => !stored.has(name.toLowerCase())).map(name => {
    const starter = calculationStarters.find(entry => entry.id.toLowerCase() === name.toLowerCase());
    const head = `A goal on ${table.name} needs a calculation named ${name}, which is not stored on this table.`;
    if (!starter) return `${head} Ask the person for its expression, or look it up, and propose it with table.improve under that name.`;
    const open = starter.inputs.filter(input => input.constant === undefined && input.profile === undefined && input.kind === undefined).map(input => input.name);
    const call = JSON.stringify({ name: table.name, calculations: [{ starter: starter.id, name }] });
    const needs = open.length ? ` Its inputs ${open.join(', ')} each need a place in "from": a table field or a profile value.` : '';
    return `${head} There is a starting calculation with that id (${starter.title}). Offer to add it to ${table.name}. When the person agrees, call table.improve with ${call} and ask yes.${needs} Do not add it without a yes.`;
  });
}

/** Store a staged setup after the person said yes: the table when it is new, then its goals and its record, all or nothing. */
export async function saveSetup(pool: Pool, workspace: string, owner: string, pending: PendingTableSetup): Promise<{ table: string; trackerId: string; created: boolean; undoable: boolean }> {
  const client = await pool.connect();
  const inside = client as unknown as Pool;
  try {
    await client.query('BEGIN');
    let trackerId: string;
    let table = pending.table;
    if (pending.contract) {
      const made = await saveTracker(inside, workspace, owner, trackerContract.parse(pending.contract));
      trackerId = made.id;
      table = made.name;
    } else {
      const found = (await listTrackers(inside, workspace, owner)).find(item => item.name.toLowerCase() === pending.table.toLowerCase());
      if (!found) throw new Error(`no table named ${pending.table}`);
      trackerId = found.id;
      table = found.name;
    }
    const goalsBefore = pending.contract ? [] : await listGoals(inside, workspace, owner, trackerId);
    for (const id of pending.dropGoals ?? []) await removeGoal(inside, workspace, owner, id).catch(() => undefined);
    for (const goal of pending.goals ?? []) await saveGoal(inside, { ...goal, workspace, owner, table: trackerId });
    if (pending.restore) {
      // One step back: the record from before the last approved change. The goals of that change were handled above.
      await undoTableSettings(inside, workspace, owner, trackerId);
      await inside.query('UPDATE table_settings SET previous_goals=NULL WHERE workspace=$1 AND owner=$2 AND table_name=$3', [workspace, owner, table]);
      await client.query('COMMIT');
      return { table, trackerId, created: false, undoable: false };
    }
    const goalsChange = (pending.dropGoals?.length ?? 0) > 0 || (pending.goals?.length ?? 0) > 0;
    if (pending.record !== undefined) await saveTableSettings(inside, workspace, owner, trackerId, pending.record);
    if (pending.record !== undefined || goalsChange) {
      await keepEarlierGoals(inside, workspace, owner, table, trackerId, goalsBefore, pending.record !== undefined);
    }
    await client.query('COMMIT');
    return { table, trackerId, created: Boolean(pending.contract), undoable: !pending.contract && (pending.record !== undefined || goalsChange) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Put back the stored record from before the last approved change to it. Goals are not part of the record and stay. */
export async function undoSetup(pool: Pool, workspace: string, owner: string, tableName: string): Promise<{ table: string } | { problem: string }> {
  const found = (await listTrackers(pool, workspace, owner)).find(item => item.name.toLowerCase() === tableName.toLowerCase());
  if (!found) return { problem: `No table named ${tableName}.` };
  try {
    await undoTableSettings(pool, workspace, owner, found.id);
    return { table: found.name };
  } catch {
    return { problem: `There is no earlier stored record for ${found.name} to go back to.` };
  }
}

export type StoredCalculationRun = {
  table: string;
  name: string;
  run: CalculationRun;
  /** One plain sentence for the result. */
  line: string;
  /** Profile value names the run could not find. */
  missingProfile: string[];
  /** When this calculation's formula was last approved (its expression or inputs changed then). */
  approvedAt?: string | undefined;
  /** The engine's own verdict against the active goal on this calculation, when one is set. */
  goalStatus?: string | undefined;
};

/** Run the calculations stored on one table. `name` picks one; left out, every stored calculation is run. */
export async function runStoredCalculations(
  pool: Pool, workspace: string, owner: string, tableName: string, day: string, name?: string
): Promise<StoredCalculationRun[] | { problem: string }> {
  const tables = await storedTables(pool, workspace, owner);
  const table = tables.find(item => item.name.toLowerCase() === tableName.toLowerCase());
  if (!table) return { problem: tables.length ? `No table named ${tableName}. Tables: ${tables.map(item => item.name).join(', ')}.` : 'No tables yet.' };
  const settings = await readTableSettings(pool, workspace, owner, table.id);
  const wanted = name?.toLowerCase();
  const chosen = settings.calculations.filter(item => !wanted || item.name.toLowerCase() === wanted);
  if (!chosen.length) {
    const stored = settings.calculations.map(item => item.name).join(', ');
    return { problem: stored ? `${table.name} has no calculation named ${name}. Stored: ${stored}.` : `${table.name} has no stored calculations.` };
  }
  const runnable = chosen.map(asRunnable);
  const sources = await sourcesFor(pool, workspace, owner, day, runnable, tables);
  const goals = await listGoals(pool, workspace, owner, table.id).catch(() => []);
  const contract = trackerContract.parse({ name: table.name, timeField: table.timeField, fields: table.fields });
  const effective = resolveEffectiveGoals(goals, contract);
  return runnable.map((calculation, index) => {
    const run = runCalculation(calculation, sources);
    const line = run.ok
      ? `${calculation.name} is ${run.worked}.`
      : 'missing' in run
        ? `${calculation.name} needs ${missingWords(calculation, run.missing)}. Nothing was guessed.`
        : `${calculation.name} cannot be worked out now (${run.error}).`;
    // A goal on a calculation names it as its formula. The engine compares the worked-out number, never the model.
    const goal = effective.find(item => item.formula === calculation.name);
    const goalStatus = run.ok && goal ? goalStatusLine(run.value, goal, run.unit) : undefined;
    return {
      table: table.name, name: calculation.name, run, line,
      missingProfile: !run.ok && 'missing' in run ? missingProfileNames(calculation, run.missing) : [],
      approvedAt: chosen[index]?.approvedAt,
      goalStatus
    };
  });
}

/** Check a named profile value before it waits for yes. A fixed profile field that holds a number may be named too. */
export function proposeProfileValue(raw: { name?: string | undefined; value?: unknown; unit?: string | undefined }): PendingProfileValue | { problem: string } {
  const name = raw.name?.trim() ?? '';
  const value = typeof raw.value === 'number' ? raw.value : typeof raw.value === 'string' && raw.value.trim() !== '' ? Number(raw.value) : Number.NaN;
  if (!name || name.length > 40) return { problem: 'A profile value needs a name of at most 40 characters. Nothing was staged.' };
  if (!Number.isFinite(value)) return { problem: 'A profile value needs a number the person gave. Nothing was staged, and nothing was guessed.' };
  const unit = raw.unit?.trim().slice(0, 20);
  return { kind: 'profile-value', name, value, ...(unit ? { unit } : {}) };
}

/** Store one named value in the profile and return the name it was stored under. Other profile values are kept. */
export async function saveProfileValue(pool: Pool, workspace: string, owner: string, pending: PendingProfileValue): Promise<{ name: string }> {
  const profile = await readProfile(pool, workspace, owner);
  // A calculation finds a profile value by its exact name, so the spelling a stored calculation uses wins.
  let name = pending.name;
  const wanted = name.toLowerCase();
  for (const table of await storedTables(pool, workspace, owner)) {
    const settings = await readTableSettings(pool, workspace, owner, table.id).catch(() => emptyTableSettings());
    for (const calculation of settings.calculations) {
      for (const input of Object.values(calculation.inputs)) {
        if ('profile' in input && input.profile.toLowerCase() === wanted) name = input.profile;
      }
    }
  }
  const fixed = profileFixedFields.find(field => field.toLowerCase() === wanted);
  const base = { heightCm: profile.heightCm, age: profile.age, gender: profile.gender, goal: profile.goal, activity: profile.activity };
  if (fixed) {
    if (typeof profile[fixed] === 'string' || fixed === 'gender' || fixed === 'goal') throw new Error(`${fixed} is a text field. It is set in settings.`);
    await saveProfile(pool, workspace, { ...base, [fixed]: pending.value });
    return { name: fixed };
  }
  const next: ProfileValue = { name, value: pending.value, ...(pending.unit ? { unit: pending.unit } : {}) };
  const values = [...profile.values.filter(item => item.name.toLowerCase() !== wanted), next];
  await saveProfile(pool, workspace, { ...base, values });
  return { name };
}

/** After a profile value is saved: every stored calculation that reads it, run again. */
export async function calculationsReading(pool: Pool, workspace: string, owner: string, profileName: string, day: string): Promise<string[]> {
  const tables = await storedTables(pool, workspace, owner);
  const wanted = profileName.toLowerCase();
  const lines: string[] = [];
  for (const table of tables) {
    const settings = await readTableSettings(pool, workspace, owner, table.id).catch(() => emptyTableSettings());
    const reading = settings.calculations.filter(item => Object.values(item.inputs).some(input => 'profile' in input && input.profile.toLowerCase() === wanted));
    for (const stored of reading) {
      const found = await runStoredCalculations(pool, workspace, owner, table.name, day, stored.name);
      if (Array.isArray(found)) lines.push(...found.map(item => item.line));
    }
  }
  return lines;
}

/** Starter tables and starting calculations, as data the model can offer. Reading this creates nothing. */
export function starterData() {
  return {
    tables: listStarters().map(item => ({ name: item.name, description: item.description, fields: item.fields.map(field => `${field.name} ${field.type}`) })),
    calculations: calculationStarters.map(item => ({
      id: item.id, title: item.title, unit: item.unit, expression: item.expression,
      needs: item.inputs.filter(input => input.constant === undefined && input.profile === undefined && input.kind === undefined).map(input => input.name),
      ...(item.source ? { source: item.source } : {})
    }))
  };
}
