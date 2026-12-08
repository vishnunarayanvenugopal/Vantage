import { layoutPage, type PageSpec } from './page-spec.js';
import { tableQueryRequest, type TableQueryRequest, type TableQueryResult } from './table-query.js';
import type { TrackerContract } from './trackers.js';

/** A target the chart can draw. `field` matches a measure field; `value` is the target number. */
export type PageGoal = { field?: string | undefined; value: number };

const fieldName = /^[a-z][A-Za-z0-9_]{0,39}$/;
const dateTypes = new Set(['date', 'date-time', 'month']);
const numericTypes = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating']);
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
const aggregations = new Set(['latest', 'sum', 'average', 'min', 'max', 'count']);

type Group = { field: string; period?: 'day' | 'week' | 'month' | undefined };
type Measure = { name: string; field?: string | undefined };

function pageType(type: string): string {
  return pageTypes[type] ?? 'string';
}

function named(value: string): boolean {
  return fieldName.test(value);
}

function measureKey(measure: Measure): string {
  return measure.field ? `${measure.name}_${measure.field}` : measure.name;
}

function contractField(contract: TrackerContract, name: string) {
  return contract.fields.find(field => field.name === name);
}

function isDateGroup(contract: TrackerContract, group: Group): boolean {
  if (group.period) return true;
  const field = contractField(contract, group.field);
  return Boolean(field && dateTypes.has(field.type));
}

/** Date groups stay dates. Everything else is text, unless the field itself is numeric. */
function axisType(contract: TrackerContract, group: Group): string {
  if (isDateGroup(contract, group)) return 'date';
  const field = contractField(contract, group.field);
  if (field && numericTypes.has(field.type)) return 'number';
  return 'string';
}

function goalFor(goals: readonly PageGoal[] | undefined, field: string | undefined): PageGoal | undefined {
  return goals?.find(goal => Number.isFinite(goal.value) && goal.value > 0 && goal.value <= 1_000_000_000_000 && (!goal.field || goal.field === field));
}

function oneDay(request: TableQueryRequest): boolean {
  return Boolean(request.from && request.to && request.from === request.to);
}

function windowDays(request: TableQueryRequest): number {
  if (request.from && request.to) {
    const start = Date.parse(`${request.from}T00:00:00Z`);
    const end = Date.parse(`${request.to}T00:00:00Z`);
    const days = Math.round((end - start) / 86_400_000) + 1;
    if (Number.isFinite(days)) return Math.min(366, Math.max(1, days));
  }
  return 28;
}

function pageFilter(request: TableQueryRequest): { field: string; equals: string | number | boolean } | undefined {
  const where = request.where ?? [];
  const item = where.length === 1 ? where[0] : undefined;
  if (!item || item.comparison !== 'equals' || !named(item.field)) return undefined;
  const value = item.value;
  if (typeof value === 'number' && Number.isFinite(value)) return { field: item.field, equals: value };
  if (typeof value === 'boolean') return { field: item.field, equals: value };
  if (typeof value === 'string' && value.length > 0 && value.length <= 200) return { field: item.field, equals: value };
  return undefined;
}

function columnReady(result: TableQueryResult, key: string): boolean {
  if (!result.rows.length) return true;
  return result.fields.includes(key);
}

function columnType(contract: TrackerContract, result: TableQueryResult, name: string, known: Record<string, string>): string {
  if (known[name]) return known[name];
  const field = contractField(contract, name);
  if (field) return pageType(field.type);
  const values = result.rows.map(row => row[name]).filter(value => value !== undefined && value !== null);
  return values.length > 0 && values.every(value => typeof value === 'number') ? 'number' : 'string';
}

/**
 * A column is offered only when the page can check it: a field of this table, or a group or measure of this read.
 * A plain read also returns each row's own id, which is neither.
 */
function tableComponent(contract: TrackerContract, result: TableQueryResult, columns: string[], known: Record<string, string>, asked: readonly string[] = []): Record<string, unknown> {
  const picked = columns
    .filter(named)
    .filter(name => Boolean(contractField(contract, name)) || Object.hasOwn(known, name) || asked.includes(name))
    .slice(0, 8);
  const list = picked.length ? picked : contract.fields.map(field => field.name).filter(named).slice(0, 8);
  if (!list.length) return { id: 'note', lego: 'ui.text@1', text: `${contract.name} has no columns to show.` };
  return {
    id: 'rows',
    lego: 'ui.table@1',
    title: contract.name,
    query: 'q',
    columns: list.map(field => {
      const type = columnType(contract, result, field, known);
      known[field] = type;
      const format = type === 'date' ? 'date' : type === 'number' ? 'number' : 'text';
      const label = contractField(contract, field)?.label ?? field;
      return { field, label, format };
    })
  };
}

function shareQuestion(contract: TrackerContract, group: Group, measure: Measure, result: TableQueryResult): boolean {
  if (isDateGroup(contract, group)) return false;
  const field = contractField(contract, measure.field ?? '');
  return measure.field === 'share' || field?.type === 'percent' || result.fields.includes('share');
}

/**
 * A page for one query result.
 * The page spec has no place for inline rows. The query names `tables.query@1` and carries the read in params.request.
 * Result columns are declared as that tracker's fields so the page validator accepts them.
 */
export function pageFromQuery(contract: TrackerContract, request: TableQueryRequest, result: TableQueryResult, goals?: readonly PageGoal[], notes: string[] = []): PageSpec {
  const parsed = tableQueryRequest.parse(request);
  const groups = parsed.groupBy ?? [];
  const measures = parsed.measures ?? [];
  const measure = measures.length === 1 ? measures[0] : undefined;
  const key = measure ? measureKey(measure) : '';
  const keyOk = Boolean(measure && named(key) && columnReady(result, key));
  const known: Record<string, string> = {};
  for (const group of groups) {
    if (named(group.field)) known[group.field] = axisType(contract, group);
  }
  if (keyOk) known[key] = 'number';

  const goal = measure ? goalFor(goals, measure.field) : undefined;
  const group = groups.length === 1 ? groups[0] : undefined;
  const left = groups.length === 2 ? groups[0] : undefined;
  const right = groups.length === 2 ? groups[1] : undefined;
  let shape: string[] = [];
  let component: Record<string, unknown>;

  if (group && measure && keyOk && isDateGroup(contract, group)) {
    component = {
      id: 'chart',
      lego: goal ? 'ui.line-goal@1' : 'ui.line-chart@1',
      title: contract.name,
      query: 'q',
      xField: group.field,
      yField: key,
      ...(goal ? { target: goal.value, options: { reference: 'target' } } : {})
    };
  } else if (group && measure && keyOk && shareQuestion(contract, group, measure, result) && axisType(contract, group) !== 'number') {
    shape = ['share'];
    known.share = 'number';
    component = {
      id: 'chart',
      lego: 'ui.share-bars@1',
      title: contract.name,
      query: 'q',
      xField: group.field,
      yField: 'share'
    };
  } else if (group && measure && keyOk && axisType(contract, group) !== 'number') {
    component = {
      id: 'chart',
      lego: 'ui.bar-chart@1',
      title: contract.name,
      query: 'q',
      xField: group.field,
      yField: key
    };
  } else if (left && right && measure && keyOk) {
    const leftDate = isDateGroup(contract, left);
    const rightDate = isDateGroup(contract, right);
    const x = leftDate && !rightDate ? left : rightDate && !leftDate ? right : left;
    const series = x === left ? right : left;
    const xType = axisType(contract, x);
    const seriesType = axisType(contract, series);
    if ((xType === 'date' || xType === 'string') && seriesType === 'string' && named(x.field) && named(series.field)) {
      known[x.field] = xType;
      known[series.field] = 'string';
      component = {
        id: 'chart',
        lego: 'ui.bars-stacked@1',
        title: contract.name,
        query: 'q',
        xField: x.field,
        yField: key,
        seriesField: series.field,
        options: { stack: 'stacked', legend: 'top', palette: 'categorical' }
      };
    } else {
      component = tableComponent(contract, result, result.fields.length ? result.fields : [left.field, right.field, key], known, [left.field, right.field, key]);
    }
  } else if (!groups.length && measure && keyOk) {
    if (goal) {
      component = {
        id: 'chart',
        lego: 'ui.goal@1',
        title: contract.name,
        query: 'q',
        valueField: key,
        target: goal.value
      };
    } else {
      component = {
        id: 'chart',
        lego: 'ui.kpi@1',
        title: contract.name,
        query: 'q',
        valueField: key,
        aggregation: aggregations.has(measure.name) ? measure.name : 'latest'
      };
    }
  } else {
    const expected = [...groups.map(item => item.field), ...measures.map(measureKey)];
    const asked = groups.length && !measures.length ? [...expected, 'count'] : expected;
    component = tableComponent(contract, result, result.fields.length ? result.fields : expected, known, asked);
  }

  if (oneDay(parsed) && groups.length === 0) {
    component = tableComponent(contract, result, result.fields.length ? result.fields : contract.fields.map(field => field.name), known);
  }
  const texts = notes.slice(0, 8).map((text, index) => ({ id: `note-${index}`, lego: 'ui.text@1', text, size: 'full' }));

  const params: Record<string, unknown> = { name: contract.name, days: windowDays(parsed), request: JSON.stringify(parsed) };
  const filter = pageFilter(parsed);
  if (filter) params.filter = filter;
  if (measure?.field && named(measure.field)) params.field = measure.field;
  if (shape.length) params.shape = shape;
  const fields: Record<string, string> = {};
  for (const field of contract.fields) fields[field.name] = pageType(field.type);
  Object.assign(fields, known);
  return layoutPage({
    title: contract.name,
    queries: [{ id: 'q', source: 'tables.query@1', params }],
    components: [component, ...texts]
  }, { trackerFields: { [contract.name.toLowerCase()]: fields } });
}
