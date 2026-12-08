import { layoutPage, type PageSpec } from './page-spec.js';
import { applyShape, type ShapeStep } from './shape.js';

export type FieldBrief = { name: string; type: string };

const numericTypes = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating']);
const dateTypes = new Set(['date', 'date-time', 'month']);
const allowedSteps = new Set<ShapeStep>(['sum', 'average', 'latest', 'count', 'min', 'max', 'share', 'running', 'change', 'moving', 'streak']);
const singleValueSteps = new Set<ShapeStep>(['sum', 'average', 'latest', 'count', 'min', 'max', 'streak', 'change']);
const rowSteps = new Set<ShapeStep>(['share', 'running', 'change', 'moving']);

const pageTypes: Record<string, string> = {
  number: 'number',
  integer: 'number',
  count: 'number',
  duration: 'number',
  money: 'number',
  percent: 'number',
  rating: 'number',
  date: 'date',
  'date-time': 'date',
  month: 'date',
  instant: 'date',
  boolean: 'string',
  choice: 'string',
  text: 'string',
  note: 'string'
};

/** Page field type for a saved tracker field. Numeric kinds stay numbers. Dates stay dates. */
export function trackerPageType(type: string): string {
  return pageTypes[type] ?? 'string';
}

function trackerTypes(tableName: string, fields: FieldBrief[]) {
  return { [tableName.toLowerCase()]: Object.fromEntries(fields.map(field => [field.name, trackerPageType(field.type)])) };
}

function chartComponents(tableName: string, fields: FieldBrief[]): Array<Record<string, unknown>> {
  const dates = fields.filter(field => dateTypes.has(field.type));
  const numbers = fields.filter(field => numericTypes.has(field.type));
  if (dates.length === 1 && numbers.length === 1) {
    const date = dates[0]!;
    const number = numbers[0]!;
    return [{ id: 'line', lego: 'ui.line-chart@1', title: tableName, query: 'q', xField: date.name, yField: number.name }];
  }
  if (!fields.length) return [];
  return [{
    id: 'rows', lego: 'ui.table@1', title: tableName, query: 'q',
    columns: fields.map(field => ({ field: field.name, label: field.name }))
  }];
}

function baseQuery(tableName: string, source: string) {
  return { id: 'q', source, params: { name: tableName, days: 28 } };
}

/** A page for a table, chosen from its field types. */
export function pageFromFields(tableName: string, source: string, fields: FieldBrief[]): PageSpec {
  return layoutPage({
    title: tableName,
    queries: [baseQuery(tableName, source)],
    components: chartComponents(tableName, fields)
  }, { trackerFields: trackerTypes(tableName, fields) });
}

function canRun(step: ShapeStep, fields: FieldBrief[]): boolean {
  if (!allowedSteps.has(step)) return false;
  if (step === 'count' || step === 'streak') return fields.some(field => dateTypes.has(field.type));
  return fields.some(field => numericTypes.has(field.type));
}

function valueKey(step: ShapeStep, fieldName: string | undefined): string {
  if (step === 'streak' || step === 'change') return step === 'streak' ? 'value' : 'change';
  return fieldName ?? 'value';
}

function scalarFrom(step: ShapeStep, shaped: Array<Record<string, unknown>>, fieldName: string | undefined): number | null {
  const row = step === 'streak' ? shaped[0] : shaped.length === 1 ? shaped[0] : shaped.at(-1);
  const value = row?.[valueKey(step, fieldName)];
  return typeof value === 'number' ? value : null;
}

function detailName(step: ShapeStep): string {
  if (step === 'latest') return 'Latest';
  if (step === 'average') return 'Average';
  if (step === 'min') return 'Min';
  if (step === 'max') return 'Max';
  if (step === 'sum') return 'Sum';
  if (step === 'count') return 'Count';
  if (step === 'change') return 'Change';
  if (step === 'streak') return 'Streak';
  if (step === 'share') return 'Share';
  if (step === 'running') return 'Running total';
  return 'Moving average';
}

/** `named` is set when the table has more than one number field, so each sentence says which field it is about. */
function detailSentence(step: ShapeStep, shaped: Array<Record<string, unknown>>, fieldName: string | undefined, named = false): string {
  const of = named && fieldName ? ` of ${fieldName}` : '';
  if (rowSteps.has(step) && step !== 'change') return `${detailName(step)}${of} is on the rows.`;
  if (step === 'streak') {
    const value = scalarFrom(step, shaped, fieldName);
    if (value === null || value === 0) return 'No dated rows, so there is no streak.';
    return `Streak is ${value}.`;
  }
  const value = scalarFrom(step, shaped, fieldName);
  if (step === 'count') return value === null ? 'Count is missing.' : `Count is ${value}.`;
  if (step === 'change') return value === null ? `Change${of} is missing.` : `Change${of} is ${value}.`;
  const subject = fieldName ?? 'value';
  return value === null ? `${detailName(step)} ${subject} is missing.` : `${detailName(step)} ${subject} is ${value}.`;
}

/** One detail to work out. `field` names the number field it is about. Left out, it is worked out for every number field. */
export type TrackerDetail = string | { step: string; field?: string };

type Planned = { step: ShapeStep; field: string | undefined; index: number };

/** Reads `sum`, `sum:pages`, or `{ step, field }`. */
function readDetail(detail: TrackerDetail): { step: string; field?: string; text: string } {
  if (typeof detail !== 'string') {
    return { step: detail.step, ...(detail.field ? { field: detail.field } : {}), text: detail.field ? `${detail.step}:${detail.field}` : detail.step };
  }
  const at = detail.indexOf(':');
  if (at < 0) return { step: detail.trim(), text: detail };
  const field = detail.slice(at + 1).trim();
  return { step: detail.slice(0, at).trim(), ...(field ? { field } : {}), text: detail };
}

/**
 * Calculate the named details from this person's rows. Public sample values are not an input.
 * A detail names its field (`sum:pages`). A detail with no field is worked out for every number field.
 * `labelField` is the label field stored for the table.
 */
export function presentTracker(input: { tableName: string; source: string; fields: FieldBrief[]; rows: Array<Record<string, unknown>>; details: TrackerDetail[]; notes?: string[]; labelField?: string }): { page: PageSpec; rows: Array<Record<string, unknown>>; omitted: string[]; summary: string } {
  const numbers = input.fields.filter(field => numericTypes.has(field.type)).map(field => field.name);
  const planned: Planned[] = [];
  const omitted: string[] = [];
  for (const detail of input.details) {
    const asked = readDetail(detail);
    const step = asked.step as ShapeStep;
    if (!allowedSteps.has(step) || !canRun(step, input.fields)) {
      omitted.push(asked.text);
      continue;
    }
    // Counting rows and counting days in a row are about the rows, not about one field.
    const targets: Array<string | undefined> = step === 'count' || step === 'streak'
      ? [asked.field && numbers.includes(asked.field) ? asked.field : numbers[0]]
      : asked.field ? (numbers.includes(asked.field) ? [asked.field] : []) : numbers;
    if (!targets.length) {
      omitted.push(asked.text);
      continue;
    }
    for (const field of targets) {
      if (planned.some(item => item.step === step && item.field === field)) continue;
      planned.push({ step, field, index: planned.filter(item => item.step === step).length });
    }
  }
  const several = (step: ShapeStep) => planned.filter(item => item.step === step).length > 1;
  const computed = new Map<Planned, Array<Record<string, unknown>>>();
  let rows = input.rows.map(row => ({ ...row }));
  for (const item of planned) {
    const shaped = applyShape(input.rows, [item.step], item.field, input.labelField);
    computed.set(item, shaped);
    if (rowSteps.has(item.step)) {
      const key = several(item.step) && item.field ? `${item.step}_${item.field}` : item.step;
      rows = rows.map((row, index) => {
        const extra = shaped[index];
        return extra ? { ...row, [key]: extra[item.step] } : row;
      });
    }
  }
  const only = planned.length === 1 ? planned[0] : undefined;
  if (only && !rowSteps.has(only.step)) {
    const shaped = computed.get(only) ?? rows;
    const emptyStreak = only.step === 'streak' && scalarFrom(only.step, shaped, only.field) === 0;
    if (!emptyStreak) rows = shaped;
  }
  const components = chartComponents(input.tableName, input.fields);
  const queries: Array<Record<string, unknown>> = [baseQuery(input.tableName, input.source)];
  const sentences = planned.map(item => detailSentence(item.step, computed.get(item) ?? [], item.field, numbers.length > 1));
  let room = 7;
  for (const [position, item] of planned.entries()) {
    const text = sentences[position] ?? '';
    const suffix = item.index ? `-${item.index + 1}` : '';
    const streakMissing = item.step === 'streak' && (scalarFrom(item.step, computed.get(item) ?? [], item.field) ?? 0) === 0;
    if (!singleValueSteps.has(item.step) || streakMissing || room <= 0 || components.length >= 14) {
      if (components.length < 14) components.push({ id: `note-${item.step}${suffix}`, lego: 'ui.text@1', text });
      continue;
    }
    room -= 1;
    const id = `calc-${item.step}${suffix}`;
    queries.push({
      id,
      source: input.source,
      params: {
        name: input.tableName,
        days: 28,
        shape: [item.step],
        ...(item.field ? { field: item.field } : {})
      }
    });
    components.push({
      id: `kpi-${item.step}${suffix}`,
      lego: 'ui.kpi@1',
      title: text,
      query: id,
      valueField: valueKey(item.step, item.field),
      aggregation: 'latest'
    });
  }
  for (const [index, note] of (input.notes ?? []).slice(0, 8).entries()) {
    components.push({ id: `said-${index}`, lego: 'ui.text@1', text: note, size: 'full' });
  }
  const page = layoutPage({
    title: input.tableName,
    queries,
    components: components.length ? components : [{ id: 'note-empty', lego: 'ui.text@1', text: `${input.tableName}: ${input.rows.length} rows.` }]
  }, { trackerFields: trackerTypes(input.tableName, input.fields) });
  const summary = [
    `${input.tableName}: ${input.rows.length} rows.`,
    ...sentences,
    omitted.length ? `Not calculated: ${omitted.join(', ')}.` : ''
  ].filter(Boolean).join(' ');
  return { page, rows, omitted, summary };
}
