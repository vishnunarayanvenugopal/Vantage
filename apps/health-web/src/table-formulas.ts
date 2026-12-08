/**
 * The starting calculations, read from calculation-starters.json and worked out by calculation-run.ts.
 * This file holds no formula and no constant of its own. It only reads the data file, checks the
 * inputs the way each entry asks, and hands the arithmetic to the evaluator.
 */
import startersJson from './calculation-starters.json' with { type: 'json' };
import {
  aggregateValues, evaluate,
  type Calculation, type CalculationAggregate, type CalculationInput, type DatedValue
} from './calculation-run.js';

export type FormulaInputFrom = 'profile' | 'table' | 'number';

export type FormulaInputSpec = {
  name: string;
  unit: string;
  from: FormulaInputFrom;
};

export type FormulaSpec = {
  id: string;
  title: string;
  inputs: FormulaInputSpec[];
  explain: string;
};

export type FormulaValue =
  | number
  | string
  | { [part: string]: number | string | null }
  | { shares: Array<{ name: string; total: number; share: number }>; top: string }
  | null;

export type FormulaResult = {
  value: FormulaValue;
  unit: string;
  formula: string;
  inputsUsed: Record<string, unknown>;
  missing: string[];
  warning: string | null;
};

/** One input of a starting entry. Either the person supplies it (`from`) or it is a stored number (`constant`). */
export type StarterInput = {
  name: string;
  unit: string;
  from?: FormulaInputFrom;
  constant?: number;
  /** The profile value that usually supplies this input. */
  profile?: string;
  /** Outside this range nothing is calculated. */
  range?: { min: number; max: number; unit?: string };
  /** The number each allowed text stands for. */
  options?: Record<string, number>;
  /** Shown beside the input name when the text given is not one of the options. */
  optionsHint?: string;
  /** A plain number is accepted as well as one of the option texts. */
  orNumber?: boolean;
  /** `date` is a YYYY-MM-DD text. `groups` is a list of { name, total }. Left out for a number or a series. */
  kind?: 'date' | 'groups';
  /** For a series: how its points become one number. */
  aggregate?: CalculationAggregate;
  /** For a series: the name of the input that says how many of the latest points to use. */
  last?: string;
  /** For a series: fewer points than this means the input is missing. */
  atLeast?: number;
  /** For a series: what to say when the points are there but give no number. */
  otherwise?: string;
  /** For groups: the name the expression uses for one group's total. */
  each?: string;
  /** For groups: the name the expression uses for the sum of all totals. */
  sum?: string;
};

/**
 * A condition on the inputs, itself an expression. When it does not hold:
 * with `then: "note"` the value is still worked out and the warning is attached;
 * with `result` that value is given instead; otherwise nothing is calculated.
 */
export type StarterCheck = {
  mustBe: 'positive' | 'notNegative' | 'notZero' | 'whole';
  of: string;
  warning?: string;
  worked?: string;
  result?: number | string | null;
  then?: 'note';
};

export type CalculationStarter = {
  id: string;
  title: string;
  unit: string;
  expression: string;
  inputs: StarterInput[];
  explain: string;
  /** Plain words for how the value is worked out. */
  worked: string;
  source?: string;
  checks?: StarterCheck[];
  /** Entries with the same group are shown together as one result with one value per part. */
  group?: string;
  part?: string;
  /** The number is a count of days. It is shown as the date that many days after the named date input. */
  resultAs?: { daysAfter: string; unit: string };
};

export type StarterGroup = { id: string; title: string; unit: string; explain: string; worked: string };

const file = startersJson as unknown as { groups: StarterGroup[]; entries: CalculationStarter[] };

/** Every starting entry, exactly as stored. */
export const calculationStarters: CalculationStarter[] = file.entries;
export const calculationStarterGroups: StarterGroup[] = file.groups;

const groupsById = new Map(file.groups.map(group => [group.id, group]));

type LibraryItem = { id: string; title: string; unit: string; explain: string; worked: string; entries: CalculationStarter[] };

const library = new Map<string, LibraryItem>();
for (const entry of file.entries) {
  const group = entry.group === undefined ? undefined : groupsById.get(entry.group);
  const id = group?.id ?? entry.id;
  const item = library.get(id);
  if (item) item.entries.push(entry);
  else {
    const head = group ?? entry;
    library.set(id, { id, title: head.title, unit: entry.resultAs?.unit ?? head.unit, explain: head.explain, worked: head.worked, entries: [entry] });
  }
}

function personInputs(item: LibraryItem): StarterInput[] {
  const seen = new Map<string, StarterInput>();
  for (const entry of item.entries) {
    for (const input of entry.inputs) {
      if (input.from !== undefined && !seen.has(input.name)) seen.set(input.name, input);
    }
  }
  return [...seen.values()];
}

export const formulaLibrary: FormulaSpec[] = [...library.values()].map(item => ({
  id: item.id,
  title: item.title,
  inputs: personInputs(item).map(input => ({ name: input.name, unit: input.unit, from: input.from ?? 'number' })),
  explain: item.explain
}));

/**
 * Turns a starting entry into a calculation that can be stored on a table.
 * Stored numbers and profile inputs come from the entry. Every other input needs a place in `from`.
 * Inputs that still have no place are returned by name.
 */
export function starterAsCalculation(
  starter: CalculationStarter,
  from: Record<string, CalculationInput> = {}
): { calculation: Calculation; unmapped: string[] } {
  const inputs: Record<string, CalculationInput> = {};
  const unmapped: string[] = [];
  for (const input of starter.inputs) {
    const given = Object.hasOwn(from, input.name) ? from[input.name] : undefined;
    if (given) {
      // The option list belongs to the starter. A mapping that only names the profile value keeps it.
      inputs[input.name] = 'profile' in given && input.options && !given.options
        ? { ...given, options: input.options }
        : given;
    }
    else if (input.constant !== undefined) inputs[input.name] = { constant: input.constant };
    else if (input.profile !== undefined) inputs[input.name] = { profile: input.profile, ...(input.options ? { options: input.options } : {}) };
    else if (input.kind === undefined) unmapped.push(input.name);
  }
  return { calculation: { name: starter.title, unit: starter.unit, expression: starter.expression, inputs }, unmapped };
}

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const needsDays = new Set<CalculationAggregate>(['days', 'changePerWeek', 'dayRun']);

function usable(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isFinite(raw);
}

function readPoints(raw: unknown, dated: boolean): DatedValue[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const points: DatedValue[] = [];
  for (const item of raw as unknown[]) {
    if (dated) {
      if (typeof item === 'string' && dayPattern.test(item)) {
        points.push({ day: item, value: 1 });
        continue;
      }
      if (!item || typeof item !== 'object' || !('at' in item)) return null;
      const value = 'value' in item ? item.value : 1;
      if (typeof item.at !== 'string' || !dayPattern.test(item.at) || !usable(value)) return null;
      points.push({ day: item.at, value });
      continue;
    }
    if (usable(item)) points.push({ day: '', value: item });
    else if (item && typeof item === 'object' && 'value' in item && usable(item.value)) points.push({ day: '', value: item.value });
    else return null;
  }
  return points;
}

function readGroups(raw: unknown): Array<{ name: string; total: number }> | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const groups: Array<{ name: string; total: number }> = [];
  for (const item of raw as unknown[]) {
    if (!item || typeof item !== 'object' || !('name' in item) || !('total' in item)) return null;
    if (typeof item.name !== 'string' || item.name.length === 0 || !usable(item.total)) return null;
    groups.push({ name: item.name, total: item.total });
  }
  return groups;
}

function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function holds(check: StarterCheck, value: number): boolean {
  if (check.mustBe === 'positive') return value > 0;
  if (check.mustBe === 'notNegative') return value >= 0;
  if (check.mustBe === 'notZero') return value !== 0;
  return Number.isInteger(value);
}

function fill(text: string, words: Record<string, unknown>): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = Object.hasOwn(words, name) ? words[name] : undefined;
    return typeof value === 'number' || typeof value === 'string' ? String(value) : whole;
  });
}

/** The entry in the form the evaluator takes. The numbers are handed over by the caller, so each input is only declared by name here. */
function asCalculation(entry: CalculationStarter, expression: string, extraNames: string[]): Calculation {
  const inputs: Record<string, CalculationInput> = {};
  for (const input of entry.inputs) {
    inputs[input.name] = input.constant !== undefined ? { constant: input.constant } : { profile: input.name };
  }
  for (const name of extraNames) inputs[name] = { profile: name };
  return { name: entry.id, unit: entry.unit, expression, inputs };
}

export function runFormula(id: string, inputs: Record<string, unknown>): FormulaResult {
  const item = library.get(id);
  if (!item) {
    return {
      value: null,
      unit: '',
      formula: 'Unknown formula. This is an estimate.',
      inputsUsed: {},
      missing: [id],
      warning: 'Unknown formula.'
    };
  }
  const used: Record<string, unknown> = {};
  const missing: string[] = [];
  const rangeWarnings: string[] = [];
  /** The number each input stands for in the expression. */
  const numbers: Record<string, number> = {};
  const words: Record<string, unknown> = {};
  const blank = (names: string[], warning: string | null, usedNow: Record<string, unknown> = used): FormulaResult =>
    ({ value: null, unit: item.unit, formula: item.explain, inputsUsed: usedNow, missing: names, warning });

  const all = personInputs(item);
  const plain = all.filter(input => input.kind === undefined && input.aggregate === undefined);
  const shaped = all.filter(input => !plain.includes(input));

  for (const input of plain) {
    const raw = Object.hasOwn(inputs, input.name) ? inputs[input.name] : undefined;
    let value: number | undefined;
    if (input.options) {
      if (input.orNumber && usable(raw)) value = raw;
      else if (typeof raw === 'string' && Object.hasOwn(input.options, raw)) value = input.options[raw];
      if (value === undefined) {
        const hint = raw === undefined || raw === '' || !input.optionsHint ? '' : ` (${input.optionsHint})`;
        missing.push(`${input.name}${hint}`);
        continue;
      }
    } else if (usable(raw)) value = raw;
    else {
      missing.push(input.name);
      continue;
    }
    used[input.name] = raw;
    numbers[input.name] = value;
    if (input.range && (value < input.range.min || value > input.range.max)) {
      const unit = input.range.unit ? ` ${input.range.unit}` : '';
      rangeWarnings.push(`${input.name} ${String(raw)} is outside ${input.range.min}..${input.range.max}${unit}. This is an estimate and was not calculated.`);
    }
  }

  /** Series that are readable but have not given a number yet. */
  const pending: Array<{ input: StarterInput; points: DatedValue[] }> = [];
  let groups: Array<{ name: string; total: number }> | null = null;
  let eachName: string | undefined;
  const extraNames: string[] = [];
  for (const input of shaped) {
    const raw = Object.hasOwn(inputs, input.name) ? inputs[input.name] : undefined;
    if (input.kind === 'date') {
      if (typeof raw === 'string' && dayPattern.test(raw)) used[input.name] = raw;
      else missing.push(input.name);
      continue;
    }
    if (input.kind === 'groups') {
      groups = readGroups(raw);
      if (!groups) {
        missing.push(input.name);
        continue;
      }
      used[input.name] = raw;
      eachName = input.each;
      if (input.each) extraNames.push(input.each);
      if (input.sum) {
        extraNames.push(input.sum);
        numbers[input.sum] = groups.reduce((total, group) => total + group.total, 0);
      }
      continue;
    }
    const aggregate = input.aggregate ?? 'latest';
    const points = readPoints(raw, needsDays.has(aggregate));
    if (!points || points.length < (input.atLeast ?? 1)) {
      missing.push(input.name);
      continue;
    }
    used[input.name] = raw;
    const latestDay = points.reduce((latest, point) => point.day > latest ? point.day : latest, '');
    if (latestDay) words.latestDay = latestDay;
    pending.push({ input, points });
  }

  if (missing.length > 0) {
    const onlyShaped = plain.length === 0;
    return blank(missing, null, onlyShaped ? {} : used);
  }
  if (rangeWarnings.length > 0) return blank([], rangeWarnings.join(' '));

  const notes: string[] = [];
  let worked = item.worked;
  const parts: Record<string, number | string | null> = {};
  let single: FormulaValue = null;
  let seriesDone = false;

  for (const entry of item.entries) {
    let outcome: { value: number | string | null } | undefined;
    for (const check of entry.checks ?? []) {
      const tested = evaluate(asCalculation(entry, check.of, extraNames), numbers);
      if (!tested.ok && 'missing' in tested) continue;
      if (tested.ok && holds(check, tested.value)) continue;
      if (check.worked) worked = check.worked;
      if (check.then === 'note') {
        if (check.warning) notes.push(check.warning);
        continue;
      }
      if (!('result' in check)) return blank([], check.warning ?? (tested.ok ? 'This was not calculated.' : tested.error));
      if (check.warning) notes.push(check.warning);
      outcome = { value: check.result ?? null };
      break;
    }

    if (!seriesDone) {
      seriesDone = true;
      for (const { input, points } of pending) {
        const lastRaw = input.last === undefined ? undefined : numbers[input.last];
        if (input.last !== undefined && lastRaw === undefined) return blank([input.last], null);
        const value = aggregateValues(points, input.aggregate ?? 'latest', lastRaw);
        if (value !== undefined) numbers[input.name] = value;
        else if (input.otherwise && (lastRaw === undefined || points.length >= lastRaw)) return blank([], input.otherwise);
        else return blank([input.name], null);
      }
    }

    let value: FormulaValue;
    if (outcome) value = outcome.value;
    else if (groups && eachName) {
      const shares: Array<{ name: string; total: number; share: number }> = [];
      for (const group of groups) {
        const share = evaluate(asCalculation(entry, entry.expression, extraNames), { ...numbers, [eachName]: group.total });
        if (!share.ok) return blank('missing' in share ? share.missing : [], 'missing' in share ? null : share.error);
        shares.push({ name: group.name, total: group.total, share: share.value });
      }
      shares.sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : 1));
      const top = shares[0]?.name ?? '';
      words.top = top;
      value = { shares, top };
    } else {
      const result = evaluate(asCalculation(entry, entry.expression, extraNames), numbers);
      if (!result.ok) return blank('missing' in result ? result.missing : [], 'missing' in result ? null : result.error);
      value = result.value;
    }

    if (entry.resultAs && typeof value === 'number') {
      const start = used[entry.resultAs.daysAfter];
      if (typeof start !== 'string') return blank([entry.resultAs.daysAfter], null);
      value = addDays(start, value);
    }
    if (entry.group !== undefined && entry.part !== undefined && (value === null || typeof value !== 'object')) parts[entry.part] = value;
    else single = value;
  }

  const grouped = item.entries.some(entry => entry.group !== undefined);
  return {
    value: grouped ? parts : single,
    unit: item.unit,
    formula: fill(worked, { ...used, ...words }),
    inputsUsed: used,
    missing: [],
    warning: notes.length > 0 ? notes.join(' ') : null
  };
}
