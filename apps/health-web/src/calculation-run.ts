/**
 * Runs a calculation that is stored as data.
 *
 * A calculation is a name, a unit, an arithmetic expression over named inputs, and a note for each
 * input saying where its number comes from. This file knows names, numbers, tables, fields and
 * periods. Nothing else. The expression is read by the tokenizer and parser below. No code is run.
 */

/** A named bucket, or a count of calendar days ending on the day being worked out. */
export type CalculationPeriod = 'day' | 'week' | 'month' | 'all' | number;

/**
 * How the rows of one field become one number.
 * sum, average, latest, first and count are the plain ones.
 * days is the number of different days that have a value.
 * changePerWeek is (latest - first) spread over the weeks between their days, and only when those days are at least 7 apart.
 * dayRun is how many days in a row have a value, ending on the latest day.
 */
export type CalculationAggregate = 'sum' | 'average' | 'latest' | 'first' | 'count' | 'days' | 'changePerWeek' | 'dayRun';

export type TableInput = {
  table: string;
  field: string;
  aggregate: CalculationAggregate;
  period: CalculationPeriod;
  /** Use only the most recent this-many values. With fewer values than this, the input is missing. */
  last?: number;
  /** Leave the input missing when the period has fewer values than this. */
  min?: number;
  /** End the period this many days before today. */
  ago?: number;
};

export type ProfileInput = {
  profile: string;
  /** When the stored profile value is text, the number each allowed text stands for. Any other text is missing. */
  options?: Record<string, number>;
};

export type ConstantInput = { constant: number };

export type CalculationInput = TableInput | ProfileInput | ConstantInput;

export type Calculation = {
  name: string;
  unit: string;
  expression: string;
  inputs: Record<string, CalculationInput>;
};

export type Expression =
  | { kind: 'number'; value: number }
  | { kind: 'input'; name: string }
  | { kind: 'negate'; operand: Expression }
  | { kind: 'binary'; operator: '+' | '-' | '*' | '/'; left: Expression; right: Expression }
  | { kind: 'call'; name: 'min' | 'max' | 'round'; args: Expression[] };

export type ParseResult =
  | { ok: true; expression: Expression; inputs: string[] }
  | { ok: false; error: string };

export type EvaluateResult =
  | { ok: true; value: number; used: Record<string, number> }
  | { ok: false; missing: string[] }
  | { ok: false; error: string };

export type SourceRow = { day: string; values: Record<string, unknown>; /** When the row happened, as an ISO instant. Orders rows that share a day. */ at?: string };

export type CalculationSources = {
  rows: (table: string) => SourceRow[];
  profile: Record<string, number | string | null | undefined>;
  /** YYYY-MM-DD. */
  today: string;
};

export type ResolvedInputs = { values: Record<string, number>; missing: string[] };

export type CalculationRun =
  | { ok: true; name: string; value: number; unit: string; used: Record<string, number>; worked: string }
  | { ok: false; name: string; unit: string; missing: string[] }
  | { ok: false; name: string; unit: string; error: string };

export type DatedValue = { day: string; value: number; /** When the value happened, as an ISO instant. Orders values that share a day. */ at?: string };

/**
 * One line any screen can draw. The points are already worked out.
 * A phone app draws this. It does not work the formula out again.
 */
export type BoardLine = {
  name: string;
  unit: string;
  points: DatedValue[];
  /** A stored goal for this line, drawn as a dashed mark. Not a second scale. */
  target?: number;
  /** Upper end of a stored range goal. */
  targetHigh?: number;
};

const functionNames = new Set(['min', 'max', 'round']);
const refusedNames = new Set(['__proto__', 'constructor', 'prototype']);
const maxLength = 600;
const maxDepth = 40;

type Token =
  | { kind: 'number'; value: number; text: string }
  | { kind: 'name'; text: string }
  | { kind: 'symbol'; text: '+' | '-' | '*' | '/' | '(' | ')' | ',' };

class ExpressionError extends Error {}

function fail(message: string): never {
  throw new ExpressionError(message);
}

function tokenize(text: string): Token[] {
  if (text.length > maxLength) fail(`The expression is longer than ${maxLength} characters.`);
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const rest = text.slice(at);
    const space = /^\s+/.exec(rest);
    if (space) {
      at += space[0].length;
      continue;
    }
    const number = /^(\d+(\.\d+)?|\.\d+)/.exec(rest);
    if (number) {
      tokens.push({ kind: 'number', value: Number(number[0]), text: number[0] });
      at += number[0].length;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (name) {
      tokens.push({ kind: 'name', text: name[0] });
      at += name[0].length;
      continue;
    }
    const symbol = rest[0];
    if (symbol === '+' || symbol === '-' || symbol === '*' || symbol === '/' || symbol === '(' || symbol === ')' || symbol === ',') {
      tokens.push({ kind: 'symbol', text: symbol });
      at += 1;
      continue;
    }
    fail(`"${symbol ?? ''}" is not allowed in an expression.`);
  }
  if (tokens.length === 0) fail('The expression is empty.');
  return tokens;
}

function parseTokens(tokens: Token[], declared: ReadonlySet<string> | undefined): { expression: Expression; inputs: string[] } {
  let at = 0;
  let depth = 0;
  const inputs: string[] = [];

  const isSymbol = (text: string): boolean => {
    const token = tokens[at];
    return token !== undefined && token.kind === 'symbol' && token.text === text;
  };
  const expectSymbol = (text: string): void => {
    if (!isSymbol(text)) fail(`Expected "${text}" ${describeAt()}.`);
    at += 1;
  };
  const describeAt = (): string => {
    const token = tokens[at];
    return token ? `before "${token.text}"` : 'at the end';
  };
  const deeper = <T>(read: () => T): T => {
    depth += 1;
    if (depth > maxDepth) fail('The expression is nested too deeply.');
    const value = read();
    depth -= 1;
    return value;
  };

  const sum = (): Expression => {
    let left = product();
    for (;;) {
      const operator = isSymbol('+') ? '+' : isSymbol('-') ? '-' : null;
      if (!operator) return left;
      at += 1;
      left = { kind: 'binary', operator, left, right: product() };
    }
  };
  const product = (): Expression => {
    let left = unary();
    for (;;) {
      const operator = isSymbol('*') ? '*' : isSymbol('/') ? '/' : null;
      if (!operator) return left;
      at += 1;
      left = { kind: 'binary', operator, left, right: unary() };
    }
  };
  const unary = (): Expression => {
    if (isSymbol('-')) {
      at += 1;
      return deeper(() => ({ kind: 'negate', operand: unary() }));
    }
    return primary();
  };
  const primary = (): Expression => {
    const token = tokens[at];
    if (!token) fail('The expression ends too early.');
    if (token.kind === 'number') {
      at += 1;
      return { kind: 'number', value: token.value };
    }
    if (token.kind === 'name') {
      at += 1;
      if (isSymbol('(')) return call(token.text);
      if (refusedNames.has(token.text)) fail(`"${token.text}" cannot be used as an input name.`);
      if (declared && !declared.has(token.text)) fail(`"${token.text}" is not one of the inputs of this calculation.`);
      if (!inputs.includes(token.text)) inputs.push(token.text);
      return { kind: 'input', name: token.text };
    }
    if (token.text === '(') {
      at += 1;
      const inner = deeper(sum);
      expectSymbol(')');
      return inner;
    }
    return fail(`"${token.text}" is not expected here.`);
  };
  const call = (name: string): Expression => {
    if (name !== 'min' && name !== 'max' && name !== 'round') {
      fail(`"${name}" is not a function. Only ${[...functionNames].join(', ')} can be used.`);
    }
    expectSymbol('(');
    const args: Expression[] = [];
    if (!isSymbol(')')) {
      args.push(deeper(sum));
      while (isSymbol(',')) {
        at += 1;
        args.push(deeper(sum));
      }
    }
    expectSymbol(')');
    if (name === 'round' && args.length !== 1 && args.length !== 2) fail('round takes a number, or a number and how many decimal places.');
    if (name !== 'round' && args.length < 1) fail(`${name} needs at least one number.`);
    return { kind: 'call', name, args };
  };

  const expression = sum();
  if (at < tokens.length) fail(`"${tokens[at]?.text ?? ''}" is not expected here.`);
  return { expression, inputs };
}

/**
 * Reads an expression. Returns its tree and the input names it uses, in the order they first appear.
 * When `declared` is given, any name outside that list is an error.
 */
export function parseExpression(expression: string, declared?: readonly string[]): ParseResult {
  try {
    const parsed = parseTokens(tokenize(expression), declared ? new Set(declared) : undefined);
    return { ok: true, expression: parsed.expression, inputs: parsed.inputs };
  } catch (error) {
    if (error instanceof ExpressionError) return { ok: false, error: error.message };
    throw error;
  }
}

function finite(value: number, what: string): number {
  if (!Number.isFinite(value)) fail(`${what} did not give a usable number.`);
  return value;
}

function compute(node: Expression, values: ReadonlyMap<string, number>): number {
  switch (node.kind) {
    case 'number': return node.value;
    case 'input': {
      const value = values.get(node.name);
      if (value === undefined) fail(`"${node.name}" has no value.`);
      return value;
    }
    case 'negate': return -compute(node.operand, values);
    case 'binary': {
      const left = compute(node.left, values);
      const right = compute(node.right, values);
      if (node.operator === '+') return finite(left + right, 'An addition');
      if (node.operator === '-') return finite(left - right, 'A subtraction');
      if (node.operator === '*') return finite(left * right, 'A multiplication');
      if (right === 0) fail('The expression divides by zero.');
      return finite(left / right, 'A division');
    }
    case 'call': {
      const args = node.args.map(arg => compute(arg, values));
      if (node.name === 'min') return Math.min(...args);
      if (node.name === 'max') return Math.max(...args);
      const digits = args[1] ?? 0;
      if (!Number.isInteger(digits) || digits < 0 || digits > 10) fail('round takes a whole number of decimal places from 0 to 10.');
      const scale = 10 ** digits;
      return finite(Math.round((args[0] ?? 0) * scale) / scale, 'A rounding');
    }
  }
}

function usableNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Works out one calculation from the numbers given for its inputs.
 * A stored constant is used as it is. An input with no number is returned by name. Nothing is guessed.
 */
export function evaluate(calculation: Calculation, values: Record<string, number>): EvaluateResult {
  const declared = Object.keys(calculation.inputs);
  const parsed = parseExpression(calculation.expression, declared);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const known = new Map<string, number>();
  const missing: string[] = [];
  for (const name of parsed.inputs) {
    const given = Object.hasOwn(values, name) ? values[name] : undefined;
    const mapping = calculation.inputs[name];
    if (usableNumber(given)) known.set(name, given);
    else if (mapping && 'constant' in mapping && usableNumber(mapping.constant)) known.set(name, mapping.constant);
    else missing.push(name);
  }
  if (missing.length > 0) return { ok: false, missing };
  try {
    const value = finite(compute(parsed.expression, known), 'The expression');
    return { ok: true, value, used: Object.fromEntries(known) };
  } catch (error) {
    if (error instanceof ExpressionError) return { ok: false, error: error.message };
    throw error;
  }
}

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;

function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function daysApart(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000);
}

/** First and last day of a period that ends today. A week starts on Monday. A number is that many calendar days. `all` has no edges. */
function periodEdges(period: CalculationPeriod, today: string): { from: string; to: string } | null {
  if (period === 'all') return null;
  if (typeof period === 'number') {
    const span = Math.min(366, Math.max(1, Math.floor(period)));
    return { from: shiftDay(today, 1 - span), to: today };
  }
  if (period === 'day') return { from: today, to: today };
  if (period === 'month') return { from: `${today.slice(0, 7)}-01`, to: today };
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
  return { from: shiftDay(today, 1 - weekday), to: today };
}

function numberIn(raw: unknown): number | undefined {
  if (usableNumber(raw)) return raw;
  if (typeof raw === 'string' && /^-?(\d+(\.\d+)?|\.\d+)$/.test(raw.trim())) return Number(raw.trim());
  return undefined;
}

function instantOf(at: string | undefined): number {
  const time = at ? Date.parse(at) : Number.NaN;
  return Number.isFinite(time) ? time : 0;
}

/**
 * Turns dated values into one number. Returns undefined when there is not enough to work it out.
 * Values are taken in day order. Values on the same day are taken in the order they happened (`at`, oldest first),
 * so "latest" is the latest of that day whatever order the rows came in. Without `at`, they keep the order given.
 */
export function aggregateValues(points: readonly DatedValue[], aggregate: CalculationAggregate, last?: number): number | undefined {
  let ordered = points.map((point, index) => ({ point, index }))
    .sort((a, b) => a.point.day < b.point.day ? -1 : a.point.day > b.point.day ? 1
      : (instantOf(a.point.at) - instantOf(b.point.at)) || a.index - b.index)
    .map(item => item.point);
  if (last !== undefined) {
    if (!Number.isInteger(last) || last < 1 || ordered.length < last) return undefined;
    ordered = ordered.slice(ordered.length - last);
  }
  const first = ordered[0];
  const latest = ordered[ordered.length - 1];
  if (aggregate === 'count') return ordered.length;
  if (aggregate === 'sum') return ordered.reduce((total, point) => total + point.value, 0);
  if (aggregate === 'days') return new Set(ordered.map(point => point.day)).size;
  if (!first || !latest) return undefined;
  if (aggregate === 'average') return ordered.reduce((total, point) => total + point.value, 0) / ordered.length;
  if (aggregate === 'latest') return latest.value;
  if (aggregate === 'first') return first.value;
  if (!dayPattern.test(first.day) || !dayPattern.test(latest.day)) return undefined;
  if (aggregate === 'changePerWeek') {
    const days = daysApart(first.day, latest.day);
    if (ordered.length < 2 || days < 7) return undefined;
    return (latest.value - first.value) / (days / 7);
  }
  const present = new Set(ordered.map(point => point.day));
  let run = 0;
  for (let day = latest.day; present.has(day); day = shiftDay(day, -1)) run += 1;
  return run;
}

function tableValue(input: TableInput, sources: CalculationSources): number | undefined {
  const all: DatedValue[] = [];
  for (const row of sources.rows(input.table)) {
    const value = Object.hasOwn(row.values, input.field) ? numberIn(row.values[input.field]) : undefined;
    if (value !== undefined) all.push({ day: row.day, value, ...(row.at ? { at: row.at } : {}) });
  }
  // A field with no number in any row is missing, even for a sum or a count. An empty period of a field that has numbers is a true 0.
  if (all.length === 0) return undefined;
  const today = input.ago ? shiftDay(sources.today, -input.ago) : sources.today;
  const edges = periodEdges(input.period, today);
  // `all` still stops at today, so a later row cannot change an earlier day.
  const inPeriod = edges
    ? all.filter(point => point.day >= edges.from && point.day <= edges.to)
    : all.filter(point => !dayPattern.test(today) || point.day <= today);
  if (input.min !== undefined && inPeriod.length < input.min) return undefined;
  const value = aggregateValues(inPeriod, input.aggregate, input.last);
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

function profileValue(input: ProfileInput, sources: CalculationSources): number | undefined {
  const raw = Object.hasOwn(sources.profile, input.profile) ? sources.profile[input.profile] : undefined;
  if (typeof raw === 'string' && input.options && Object.hasOwn(input.options, raw)) {
    const mapped = input.options[raw];
    return usableNumber(mapped) ? mapped : undefined;
  }
  if (input.options && typeof raw === 'string') return undefined;
  return numberIn(raw);
}

/** Finds the number for each input from the data handed in. Reads nothing else. An input with no number is listed in `missing`. */
export function resolveInputs(mapping: Record<string, CalculationInput>, sources: CalculationSources): ResolvedInputs {
  const values: Record<string, number> = {};
  const missing: string[] = [];
  for (const [name, input] of Object.entries(mapping)) {
    const value = 'constant' in input
      ? (usableNumber(input.constant) ? input.constant : undefined)
      : 'profile' in input ? profileValue(input, sources) : tableValue(input, sources);
    if (value === undefined) missing.push(name);
    else values[name] = value;
  }
  return { values, missing };
}

function shown(value: number): string {
  const text = String(Number(value.toPrecision(12)));
  return value < 0 ? `(${text})` : text;
}

/** The expression with each input name replaced by its number, for showing how a result was worked out. */
export function substituted(expression: string, values: Record<string, number>): string {
  let tokens: Token[];
  try {
    tokens = tokenize(expression);
  } catch {
    return expression;
  }
  let text = '';
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    const previous = tokens[index - 1];
    if (token.kind === 'symbol') {
      if (token.text === ',') text += ', ';
      else if (token.text === '(' || token.text === ')') text += token.text;
      else {
        const startsValue = previous === undefined || (previous.kind === 'symbol' && previous.text !== ')');
        text += startsValue ? token.text : ` ${token.text} `;
      }
      return;
    }
    if (token.kind === 'number') {
      text += token.text;
      return;
    }
    const isFunction = next !== undefined && next.kind === 'symbol' && next.text === '(';
    const value = Object.hasOwn(values, token.text) ? values[token.text] : undefined;
    text += isFunction || value === undefined ? token.text : shown(value);
  });
  return text;
}

/** The calendar days ending on `today`, oldest first. At most 366. */
export function daysEnding(today: string, count: number): string[] {
  if (!dayPattern.test(today)) return [];
  const span = Math.min(366, Math.max(1, Math.floor(count)));
  const days: string[] = [];
  for (let back = span - 1; back >= 0; back -= 1) days.push(shiftDay(today, -back));
  return days;
}

/** Every calendar day from `from` through `to`, inclusive. Empty when the range is invalid. */
export function daysBetween(from: string, to: string): string[] {
  if (!dayPattern.test(from) || !dayPattern.test(to) || from > to) return [];
  const days: string[] = [];
  for (let cursor = from; ; cursor = shiftDay(cursor, 1)) {
    days.push(cursor);
    if (cursor === to) break;
  }
  return days;
}

/**
 * The same calculation on each day, so it can be drawn as a line.
 * Each day is `today` for that point, so a period of "day" is that day and a period of "all" is everything up to that day.
 * A day whose inputs are missing is left out. Nothing is guessed.
 */
export function calculationSeries(calculation: Calculation, sources: CalculationSources, days: readonly string[]): DatedValue[] {
  const parsed = parseExpression(calculation.expression, Object.keys(calculation.inputs));
  const dailyTableInputs = parsed.ok
    ? parsed.inputs
        .map(name => calculation.inputs[name])
        .filter((item): item is TableInput => Boolean(item && 'table' in item && item.period === 'day'))
    : [];
  const points: DatedValue[] = [];
  for (const day of days) {
    if (!dayPattern.test(day)) continue;
    if (dailyTableInputs.length > 0) {
      const missingDayRow = dailyTableInputs.some(input => {
        const target = input.ago ? shiftDay(day, -input.ago) : day;
        return !sources.rows(input.table).some(
          row => row.day === target && Object.hasOwn(row.values, input.field) && numberIn(row.values[input.field]) !== undefined
        );
      });
      if (missingDayRow) continue;
    }
    const run = runCalculation(calculation, { ...sources, today: day });
    if (run.ok) points.push({ day, value: run.value });
  }
  return points;
}

/** Finds the inputs, works out the value, and says how it was worked out. */
export function runCalculation(calculation: Calculation, sources: CalculationSources): CalculationRun {
  const { name, unit } = calculation;
  const parsed = parseExpression(calculation.expression, Object.keys(calculation.inputs));
  if (!parsed.ok) return { ok: false, name, unit, error: parsed.error };
  const needed = Object.fromEntries(parsed.inputs.flatMap(input => {
    const mapping = calculation.inputs[input];
    return mapping ? [[input, mapping] as const] : [];
  }));
  const resolved = resolveInputs(needed, sources);
  if (resolved.missing.length > 0) return { ok: false, name, unit, missing: resolved.missing };
  const result = evaluate(calculation, resolved.values);
  if (!result.ok) return 'missing' in result ? { ok: false, name, unit, missing: result.missing } : { ok: false, name, unit, error: result.error };
  const worked = `${substituted(calculation.expression, result.used)} = ${shown(result.value).replace(/^\((.*)\)$/, '$1')}${unit ? ` ${unit}` : ''}`;
  return { ok: true, name, value: result.value, unit, used: result.used, worked };
}

function tableValueAcrossDays(
  input: TableInput,
  sources: CalculationSources,
  days: readonly string[]
): { value: number | undefined; observedDays: number } {
  const validDays = days.filter(day => dayPattern.test(day));
  const latestDay = validDays[validDays.length - 1] ?? sources.today;
  if (input.period !== 'day') {
    const single = tableValue(input, { ...sources, today: latestDay });
    return { value: single, observedDays: single === undefined ? 0 : validDays.length };
  }
  const all: DatedValue[] = [];
  for (const row of sources.rows(input.table)) {
    const value = Object.hasOwn(row.values, input.field) ? numberIn(row.values[input.field]) : undefined;
    if (value !== undefined) all.push({ day: row.day, value, ...(row.at ? { at: row.at } : {}) });
  }
  if (all.length === 0) return { value: undefined, observedDays: 0 };
  const dailyValues: number[] = [];
  for (const cursor of validDays) {
    const targetDay = input.ago ? shiftDay(cursor, -input.ago) : cursor;
    const dayPoints = all.filter(point => point.day === targetDay);
    if (dayPoints.length === 0) continue;
    if (input.min !== undefined && dayPoints.length < input.min) continue;
    const aggregated = aggregateValues(dayPoints, input.aggregate, input.last);
    if (aggregated !== undefined && Number.isFinite(aggregated)) dailyValues.push(aggregated);
  }
  if (dailyValues.length === 0) return { value: undefined, observedDays: 0 };
  const mean = dailyValues.reduce((sum, item) => sum + item, 0) / dailyValues.length;
  return { value: mean, observedDays: dailyValues.length };
}

/**
 * Evaluates a calculation across multiple calendar days with algebraic consistency:
 * - Each `period: "day"` table input is averaged across days in the span that have recorded rows (unlogged days are omitted, never treated as zero).
 * - Rolling/cumulative inputs (`period !== "day"`) are anchored once at the end of the span rather than double-averaged.
 * - The expression is evaluated once on those resolved inputs so derived differences/ratios match the displayed summary inputs.
 */
export function runCalculationAcrossDays(
  calculation: Calculation,
  sources: CalculationSources,
  days: readonly string[]
): CalculationRun & { observedDays?: number } {
  const validDays = days.filter(day => dayPattern.test(day));
  if (validDays.length <= 1) {
    return runCalculation(calculation, { ...sources, today: validDays[0] ?? sources.today });
  }
  const { name, unit } = calculation;
  const parsed = parseExpression(calculation.expression, Object.keys(calculation.inputs));
  if (!parsed.ok) return { ok: false, name, unit, error: parsed.error };
  const needed = Object.fromEntries(parsed.inputs.flatMap(input => {
    const mapping = calculation.inputs[input];
    return mapping ? [[input, mapping] as const] : [];
  }));
  const values: Record<string, number> = {};
  const missing: string[] = [];
  let maxObserved = 0;
  for (const [inputName, mapping] of Object.entries(needed)) {
    let resolved: number | undefined;
    if ('constant' in mapping) {
      resolved = usableNumber(mapping.constant) ? mapping.constant : undefined;
    } else if ('profile' in mapping) {
      resolved = profileValue(mapping, sources);
    } else {
      const multi = tableValueAcrossDays(mapping, sources, validDays);
      resolved = multi.value;
      if (multi.observedDays > maxObserved) maxObserved = multi.observedDays;
    }
    if (resolved === undefined) missing.push(inputName);
    else values[inputName] = resolved;
  }
  if (missing.length > 0) return { ok: false, name, unit, missing };
  const result = evaluate(calculation, values);
  if (!result.ok) {
    return 'missing' in result
      ? { ok: false, name, unit, missing: result.missing }
      : { ok: false, name, unit, error: result.error };
  }
  const worked = `${substituted(calculation.expression, result.used)} = ${shown(result.value).replace(/^\((.*)\)$/, '$1')}${unit ? ` ${unit}` : ''}`;
  return { ok: true, name, value: result.value, unit, used: result.used, worked, ...(maxObserved > 0 ? { observedDays: maxObserved } : {}) };
}
