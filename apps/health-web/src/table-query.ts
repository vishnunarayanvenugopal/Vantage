import { dateInZone } from '@life-os/health-contracts';
import { z } from 'zod';
import type { TrackerContract } from './trackers.js';

const comparisons = ['equals', 'not-equals', 'contains', 'greater', 'less', 'between', 'in', 'missing'] as const;
const measures = ['sum', 'average', 'min', 'max', 'count', 'count-distinct', 'latest', 'earliest'] as const;

function validCalendarDate(year: number, month: number, day: number): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Normalize YYYY-MM-DD, ISO date-time prefixes, or DD/MM/YYYY into YYYY-MM-DD. */
export function normalizeCalendarDay(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(text);
  if (iso) return validCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (dmy) return validCalendarDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  return undefined;
}

const calendarDayInput = z.preprocess(
  value => (typeof value === 'string' ? normalizeCalendarDay(value) ?? value : value),
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
);

const condition = z.strictObject({
  field: z.string().min(1).max(40),
  comparison: z.enum(comparisons),
  value: z.unknown().optional(),
  valueTo: z.unknown().optional()
});

export const tableQueryRequest = z.strictObject({
  table: z.string().min(1).max(40),
  where: z.array(condition).max(12).optional(),
  match: z.enum(['all', 'any']).optional(),
  from: calendarDayInput.optional(),
  to: calendarDayInput.optional(),
  groupBy: z.array(z.strictObject({
    field: z.string().min(1).max(40),
    period: z.enum(['day', 'week', 'month']).optional()
  })).max(4).optional(),
  measures: z.array(z.strictObject({
    name: z.enum(measures),
    field: z.string().min(1).max(40).optional()
  })).max(8).optional(),
  orderBy: z.strictObject({ field: z.string().min(1).max(40), direction: z.enum(['asc', 'desc']) }).optional(),
  limit: z.number().int().min(1).max(500).optional()
});
export type TableQueryRequest = z.infer<typeof tableQueryRequest>;

export type TableRow = { id: string; at: string; values: Record<string, unknown>; timeZone?: string };

export type TableQueryResult = {
  rows: Array<Record<string, unknown>>;
  total: number;
  fields: string[];
};

function fieldOf(contract: TrackerContract, name: string) {
  const field = contract.fields.find(item => item.name === name);
  if (!field) throw new Error(`No field named ${name}. Fields: ${contract.fields.map(item => item.name).join(', ')}`);
  return field;
}

/** Minutes from midnight, or null when the cell has no clock time. */
function clockMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function localMinutes(iso: string, timeZone: string): number | null {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(when);
  const hour = Number(parts.find(part => part.type === 'hour')?.value);
  const minute = Number(parts.find(part => part.type === 'minute')?.value);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return hour * 60 + minute;
}

/** A written clock time, otherwise the local time the row was saved. */
function rowMinutes(row: Record<string, unknown>, field: string | undefined): number | null {
  const written = field ? clockMinutes(row[field]) : null;
  if (written !== null) return written;
  if (typeof row._at !== 'string') return null;
  const zone = typeof row._zone === 'string' && row._zone ? row._zone : 'UTC';
  return localMinutes(row._at, zone);
}

function compareMinutes(left: number | null, right: number | null): number {
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left - right;
}

function plainText(raw: unknown): string {
  return String(raw ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The words of a label in lower case, with a plural s dropped, so "Item" and "Items" are one word. */
function labelWords(raw: unknown): string[] {
  const words = String(raw ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return [...new Set(words.map(word => (word.length >= 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word)))];
}

/** The words of a label in lower case, as written. Used to join words that the person may have split or merged. */
function rawWords(raw: unknown): string[] {
  return String(raw ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** Whether some run of whole words in `words`, joined with no space, is exactly `target`. */
function wordRunJoinsTo(words: readonly string[], target: string): boolean {
  for (let start = 0; start < words.length; start += 1) {
    let joined = '';
    for (let end = start; end < words.length; end += 1) {
      joined += words[end];
      if (joined === target) return true;
      if (joined.length >= target.length) break;
    }
  }
  return false;
}

/**
 * Compound words: "alpha pull down" and "Alpha Pulldown" are the same label once spaces are dropped. A run of whole
 * words must join to the other label exactly, so "Alpha Pull Down Machine" carries "alpha pull down", while
 * "Alpha Pressure" does not carry "Alpha Press". Needles under three characters never match.
 */
function compoundMatches(stored: unknown, asked: unknown): boolean {
  const storedWords = rawWords(stored);
  const askedWords = rawWords(asked);
  const storedJoined = storedWords.join('');
  const askedJoined = askedWords.join('');
  if (askedJoined.length >= 3 && wordRunJoinsTo(storedWords, askedJoined)) return true;
  return storedJoined.length >= 3 && wordRunJoinsTo(askedWords, storedJoined);
}

/**
 * Whether a stored label is the asked label: the same text in any case and spacing, a label that carries every
 * word of the asked one (the asked "Alpha Press" is carried by "Alpha Press Machine"), or the same words joined
 * without spaces (the asked "alpha pull down" is "Alpha Pulldown"). Blank text never matches.
 */
export function labelMatchesLoosely(stored: unknown, asked: unknown): boolean {
  if (stored === null || stored === undefined || stored === '') return false;
  const wanted = labelWords(asked);
  if (!plainText(asked) || wanted.length === 0) return false;
  if (plainText(stored) === plainText(asked)) return true;
  const carried = new Set(labelWords(stored));
  if (wanted.every(word => carried.has(word))) return true;
  return compoundMatches(stored, asked);
}

/**
 * The rows whose text passes every condition loosely. A "contains" condition also keeps every row it keeps exactly,
 * so the loose set always includes the exact one.
 */
export function rowsWithLabelsLike(
  rows: readonly TableRow[],
  conditions: ReadonlyArray<{ field: string; value: unknown; comparison: 'equals' | 'contains' }>
): TableRow[] {
  return rows.filter(row => conditions.every(cond => {
    const stored = row.values[cond.field];
    if (labelMatchesLoosely(stored, cond.value)) return true;
    return cond.comparison === 'contains' && stored !== null && stored !== undefined
      && plainText(stored).includes(plainText(cond.value));
  }));
}

/**
 * The loose read for a query that asks a text field for one label. Only text fields widen, never choice or select
 * fields. Measures and row results both widen, because the widened rows feed the measures. Returns null when no
 * text label is asked. `variants` lists every distinct label the widened read matched, so none is hidden.
 */
export function widenedLabelRead(
  contract: TrackerContract,
  rows: readonly TableRow[],
  request: TableQueryRequest,
  exact: TableQueryResult
): { result: TableQueryResult; changed: boolean; variants: string[] } | null {
  const where = request.where ?? [];
  const labelConds = where.filter(cond => (cond.comparison === 'equals' || cond.comparison === 'contains')
    && typeof cond.value === 'string' && cond.value.trim().length > 0
    && contract.fields.some(field => field.name === cond.field && field.type === 'text'));
  if (labelConds.length === 0 || request.groupBy?.length) return null;
  const labelled = rowsWithLabelsLike(rows, labelConds.map(cond => ({ field: cond.field, value: cond.value, comparison: cond.comparison as 'equals' | 'contains' })));
  const rest = where.filter(cond => !labelConds.includes(cond));
  const { where: _exactWhere, ...base } = request;
  const result = runTableQuery(contract, labelled, rest.length ? { ...base, where: rest } : base);
  // A measure is one row, so its total never moves; the rows are compared as well.
  const changed = result.total !== exact.total || JSON.stringify(result.rows) !== JSON.stringify(exact.rows);
  const variantRows: Array<Record<string, unknown>> = rest.length
    ? runTableQuery(contract, labelled, { table: request.table, where: rest }).rows
    : labelled.map(row => row.values);
  const variants = [...new Set(variantRows.flatMap(values => labelConds.map(cond => String(values[cond.field] ?? '').trim()).filter(Boolean)))].slice(0, 8);
  return { result, changed, variants };
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function matches(row: Record<string, unknown>, item: z.infer<typeof condition>): boolean {
  const value = row[item.field];
  const missing = value === undefined || value === null || value === '';
  if (item.comparison === 'missing') return missing;
  if (missing) return false;
  if (item.comparison === 'equals') return value === item.value;
  if (item.comparison === 'not-equals') return value !== item.value;
  if (item.comparison === 'contains') return String(value).toLowerCase().includes(String(item.value ?? '').toLowerCase());
  if (item.comparison === 'in') return Array.isArray(item.value) && item.value.includes(value);
  if (item.comparison === 'greater') return asNumber(value) !== null && asNumber(item.value) !== null && (asNumber(value) as number) > (asNumber(item.value) as number);
  if (item.comparison === 'less') return asNumber(value) !== null && asNumber(item.value) !== null && (asNumber(value) as number) < (asNumber(item.value) as number);
  const number = asNumber(value);
  const from = asNumber(item.value);
  const to = asNumber(item.valueTo);
  return number !== null && from !== null && to !== null && number >= from && number <= to;
}

function weekOf(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const dayOfWeek = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - dayOfWeek + 1);
  return date.toISOString().slice(0, 10);
}

function groupValue(row: Record<string, unknown>, field: string, period: 'day' | 'week' | 'month' | undefined): unknown {
  const value = row[field];
  if (!period || typeof value !== 'string') return value;
  if (period === 'month') return value.slice(0, 7);
  if (period === 'week') return weekOf(value.slice(0, 10));
  return value.slice(0, 10);
}

/** Day, then a clock on the row, then the moment it was stored. Same-day rows stay in the order they were given when neither is set. */
function rowWhen(row: Record<string, unknown>, index: number, timeField: string): string {
  const day = rowCalendarDay(row, timeField);
  const clock = Object.values(row).find(value => typeof value === 'string' && /^\d{2}:\d{2}$/.test(value));
  const storedAt =
    typeof row._at === 'string' && row._at
      ? row._at
      : typeof row[timeField] === 'string' && row[timeField].length > 10
        ? row[timeField]
        : '';
  return `${day} ${typeof clock === 'string' ? clock : ''} ${storedAt} ${String(index).padStart(6, '0')}`;
}

function measureOf(rows: Array<Record<string, unknown>>, name: z.infer<typeof measures>, field: string | undefined, timeField: string): number | null {
  if (name === 'count') return rows.length;
  if (!field) return null;
  if (name === 'count-distinct') return new Set(rows.map(row => row[field]).filter(value => value !== undefined && value !== null)).size;
  const numbers = rows.map(row => asNumber(row[field])).filter((value): value is number => value !== null);
  if (name === 'latest' || name === 'earliest') {
    const ordered = rows.map((row, index) => ({ row, index }))
      .sort((left, right) => rowWhen(left.row, left.index, timeField).localeCompare(rowWhen(right.row, right.index, timeField)))
      .map(item => item.row);
    const chosen = name === 'latest' ? ordered.at(-1) : ordered[0];
    return chosen ? asNumber(chosen[field]) : null;
  }
  if (!numbers.length) return null;
  if (name === 'sum') return numbers.reduce((sum, value) => sum + value, 0);
  if (name === 'average') return numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
  if (name === 'min') return Math.min(...numbers);
  return Math.max(...numbers);
}

function zonedDay(raw: unknown, zone: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const text = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(text) && typeof zone === 'string' && zone) {
    try { return dateInZone(text, zone); } catch { /* fall through */ }
  }
  return normalizeCalendarDay(text);
}

function rowCalendarDay(row: Record<string, unknown>, timeField: string): string {
  return zonedDay(row[timeField], row._zone) ?? zonedDay(row._at, row._zone) ?? '';
}

/** Run a read against rows already loaded. Unknown fields throw with the real field list. */
export function runTableQuery(contract: TrackerContract, rows: TableRow[], request: TableQueryRequest): TableQueryResult {
  const parsed = tableQueryRequest.parse(request);
  if (parsed.table.toLowerCase() !== contract.name.toLowerCase()) throw new Error(`This read is for ${contract.name}.`);
  for (const item of parsed.where ?? []) fieldOf(contract, item.field);
  for (const item of parsed.groupBy ?? []) fieldOf(contract, item.field);
  for (const item of parsed.measures ?? []) if (item.field) fieldOf(contract, item.field);
  const measureNames = (parsed.measures ?? []).map(item => item.field ? `${item.name}_${item.field}` : item.name);
  if (parsed.orderBy && !measureNames.includes(parsed.orderBy.field)) fieldOf(contract, parsed.orderBy.field);
  const flat: Array<Record<string, unknown>> = rows.map(row => ({
    ...row.values,
    id: row.id,
    ...(row.at ? { _at: row.at } : {}),
    ...(row.timeZone ? { _zone: row.timeZone } : {})
  }));
  const filtered = flat.filter(row => {
    const day = rowCalendarDay(row, contract.timeField);
    if (parsed.from && (!day || day < parsed.from)) return false;
    if (parsed.to && (!day || day > parsed.to)) return false;
    const checks = (parsed.where ?? []).map(item => matches(row, item));
    if (!checks.length) return true;
    return parsed.match === 'any' ? checks.some(Boolean) : checks.every(Boolean);
  });
  const groups = new Map<string, { key: Record<string, unknown>; rows: Array<Record<string, unknown>> }>();
  for (const row of filtered) {
    const key: Record<string, unknown> = {};
    for (const item of parsed.groupBy ?? []) key[item.field] = groupValue(row, item.field, item.period);
    const id = JSON.stringify(key);
    const existing = groups.get(id);
    if (existing) existing.rows.push(row);
    else groups.set(id, { key, rows: [row] });
  }
  let out = [...groups.values()].map(({ key, rows: group }) => {
    const result: Record<string, unknown> = { ...key };
    if (parsed.measures?.length) {
      for (const item of parsed.measures) result[item.field ? `${item.name}_${item.field}` : item.name] = measureOf(group, item.name, item.field, contract.timeField);
    } else if (parsed.groupBy?.length) {
      result.count = group.length;
    } else {
      return group.map(row => ({ ...row }));
    }
    return [result];
  }).flat();
  const clockField = contract.fields.find(item => item.type === 'time')?.name;
  const multiDaySpan = Boolean(parsed.from && parsed.to && parsed.from !== parsed.to);
  if (parsed.orderBy) {
    const { field, direction } = parsed.orderBy;
    const orderingField = contract.fields.find(item => item.name === field);
    const tie = clockField && clockField !== field ? clockField : undefined;
    out = [...out].sort((left, right) => {
      if (multiDaySpan && orderingField?.type === 'time' && !parsed.groupBy?.length) {
        const dayOrder = String(right[contract.timeField] ?? '').localeCompare(String(left[contract.timeField] ?? ''));
        if (dayOrder !== 0) return dayOrder;
      }
      const primary = orderingField?.type === 'time'
        ? compareMinutes(rowMinutes(left, field), rowMinutes(right, field))
        : String(left[field] ?? '').localeCompare(String(right[field] ?? ''), undefined, { numeric: true });
      const directed = direction === 'desc' ? -primary : primary;
      if (directed !== 0 || !tie) return directed;
      return compareMinutes(rowMinutes(left, tie), rowMinutes(right, tie));
    });
  } else if (clockField && out.some(row => rowMinutes(row, clockField) !== null)) {
    out = [...out].sort((left, right) => {
      if (multiDaySpan && !parsed.groupBy?.length) {
        const dayOrder = String(right[contract.timeField] ?? '').localeCompare(String(left[contract.timeField] ?? ''));
        if (dayOrder !== 0) return dayOrder;
      }
      return compareMinutes(rowMinutes(left, clockField), rowMinutes(right, clockField));
    });
  }
  for (const row of out) {
    if (clockField && (row[clockField] === undefined || row[clockField] === null || row[clockField] === '') && typeof row._at === 'string') {
      const minutes = localMinutes(row._at, typeof row._zone === 'string' && row._zone ? row._zone : 'UTC');
      if (minutes !== null) {
        const hour = Math.floor(minutes / 60);
        const minute = minutes % 60;
        row[clockField] = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      }
    }
    delete row._at;
    delete row._zone;
  }
  const total = out.length;
  if (parsed.limit) out = out.slice(0, parsed.limit);
  const fields = [...new Set(out.flatMap(row => Object.keys(row)))];
  const rounded = out.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return [key, value];
    return [key, Math.round((value + Number.EPSILON) * 100) / 100];
  })));
  return { rows: rounded, total, fields };
}
