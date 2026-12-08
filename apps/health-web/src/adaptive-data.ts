import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@life-os/kernel-contracts';
import type { createRouter } from '@life-os/kernel-router';
import { contracts } from '@life-os/health-contracts/current';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import { financeContracts } from '../../finance/src/contracts.js';
import type { Pool } from 'pg';
import { daysBetween } from './calculation-run.js';
import { validatePageSpec, type PageSpec, type TrackerFieldTypes } from './page-spec.js';
import { listTrackers } from './trackers.js';
import { readTableSettings } from './table-settings.js';
import { applyShape, type ShapeStep } from './shape.js';
import { trackerPageType } from './page-from-fields.js';
import { parseCalculationView } from './page-from-settings.js';
import { normalizeCalendarDay } from './table-query.js';
import { datasetFields } from './datasets.js';
import { readPersonalJournal } from './personal-journals.js';
import { hydrateMetricSummaries } from './metric-summary.js';
import { parseDailyAuditBucket } from './daily-audit.js';
import {
  readDaily, readWeightAverage, readFoodItems, readTableQuery, readGoals, readOwnerFoods,
  readWeightReadings, readRawWeight, readFileRecordsSource, readMeasures, readSpend,
  selectTrackerEntries, selectTrackers,
  type PageReader
} from './store-adapter.js';

export type ListedPage = { title: string; legos: string[] };

/** Pages saved in pages.json. The file is the list: a title and the legos on that page. */
export function listPages(): ListedPage[] {
  const file = join(dirname(fileURLToPath(import.meta.url)), 'pages.json');
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('pages.json must list pages');
  return parsed.map(page => {
    if (!page || typeof page !== 'object' || Array.isArray(page)) throw new Error('pages.json must list pages');
    const title = (page as { title?: unknown }).title;
    const legos = (page as { legos?: unknown }).legos;
    if (typeof title !== 'string' || !Array.isArray(legos) || legos.some(lego => typeof lego !== 'string')) {
      throw new Error('pages.json must list pages');
    }
    return page as ListedPage;
  });
}

type AdaptiveContracts = typeof contracts & typeof financeContracts;
type Router = ReturnType<typeof createRouter<AdaptiveContracts>>;
type Day = { localDate: string; timeZone: string };

export type AdaptiveDataResult = {
  queries: Array<{ id: string; source: string; rows: Array<Record<string, unknown>>; meta: Record<string, unknown> }>;
  bundles?: Record<string, import('./metric-summary.js').MetricSummaryPayload>;
  warnings?: string[];
};

export async function trackerFieldTypes(pool: Pool, workspace: string, owner: string): Promise<TrackerFieldTypes> {
  const trackers = await listTrackers(pool, workspace, owner);
  return Object.fromEntries(trackers.map(tracker => [tracker.name.toLowerCase(), Object.fromEntries(tracker.fields.map(field => [field.name, trackerPageType(field.type)]))]));
}

type PageViewWindow = { mode: 'range' | 'rolling'; from: string; to: string; days: number };

const windowedSources = new Set([
  'tables.series@1',
  'health.tracker.series@1',
  'health.tracker.entries@1',
  'health.trackers.daily@1',
  'health.daily-summary@1',
  'health.weight.rolling-average@1',
  'health.food.items@1',
  'health.weight.readings@1',
  'health.weight.daily-observations@1',
  'career.records@1',
  'finance.transactions@1',
  'chat.exchanges@1',
  'chat.tools@1',
  'chat.learnings@1'
]);

function resolvePageViewWindow(spec: PageSpec, anchorDay: string): PageViewWindow | undefined {
  const summaries = spec.components.filter(component => component.lego === 'ui.metric-summary@1');
  if (!summaries.length) return undefined;
  const views = summaries.map(component => parseCalculationView(
    (component as { options?: Record<string, string | number | boolean> }).options,
    anchorDay
  ));
  const first = views[0];
  if (!first || first.mode === 'day') return undefined;
  if (first.mode === 'range') {
    if (!views.every(item => item.mode === 'range' && item.from === first.from && item.to === first.to)) return undefined;
    const days = Math.min(366, Math.max(1, daysBetween(first.from, first.to).length));
    return { mode: 'range', from: first.from, to: first.to, days };
  }
  if (!views.every(item => item.mode === 'rolling' && item.days === first.days)) return undefined;
  const from = shiftDate(anchorDay, 1 - first.days);
  return { mode: 'rolling', from, to: anchorDay, days: first.days };
}

function applyWindowToQuery(query: PageSpec['queries'][number], window: PageViewWindow | undefined): PageSpec['queries'][number] {
  if (!window) return query;
  if (query.source === 'tables.query@1' && query.params.request) {
    try {
      const request = JSON.parse(query.params.request) as Record<string, unknown>;
      const hasSingleDay = typeof request.from === 'string' && typeof request.to === 'string'
        && normalizeCalendarDay(request.from) === normalizeCalendarDay(request.to);
      const hasRelativeWindow = request.from == null && request.to == null && typeof query.params.days === 'number';
      if (!hasSingleDay && !hasRelativeWindow) return query;
      return {
        ...query,
        params: {
          ...query.params,
          days: window.days,
          request: JSON.stringify({ ...request, from: window.from, to: window.to })
        }
      };
    } catch {
      return query;
    }
  }
  if (windowedSources.has(query.source)) {
    return { ...query, params: { ...query.params, days: window.days } };
  }
  return query;
}

function referencedTables(spec: PageSpec): { allTables: boolean; names: string[] } {
  if (spec.queries.some(query => query.source === 'health.trackers.daily@1')) {
    return { allTables: true, names: [] };
  }
  const names = new Set<string>();
  for (const query of spec.queries) {
    if (typeof query.params.name === 'string' && query.params.name.trim()) {
      names.add(query.params.name.trim().toLowerCase());
    }
    if (query.source === 'tables.query@1' && query.params.request) {
      try {
        const parsed = JSON.parse(query.params.request) as { table?: unknown };
        if (typeof parsed.table === 'string' && parsed.table.trim()) names.add(parsed.table.trim().toLowerCase());
      } catch { /* ignore */ }
    }
  }
  for (const component of spec.components) {
    const table = (component as { table?: unknown }).table;
    if (typeof table === 'string' && table.trim()) names.add(table.trim().toLowerCase());
  }
  return { allTables: false, names: [...names] };
}

export async function executePageSpec(raw: unknown, day: Day, router: Router, context: Context, options?: { registered?: boolean; pool?: Pool; workspace?: string; owner?: string }): Promise<AdaptiveDataResult> {
  const tables = options?.pool && options.workspace && options.owner
    ? await listTrackers(options.pool, options.workspace, options.owner) : undefined;
  const trackerFields: TrackerFieldTypes | undefined = tables
    ? Object.fromEntries(tables.map(table => [table.name.toLowerCase(), Object.fromEntries(table.fields.map(field => [field.name, trackerPageType(field.type)]))]))
    : undefined;
  const spec: PageSpec = validatePageSpec(raw, { ...options, ...(trackerFields ? { trackerFields } : {}) });
  const pageView = resolvePageViewWindow(spec, day.localDate);
  const effectiveDay: Day = pageView?.mode === 'range' ? { ...day, localDate: pageView.to } : day;
  const effectiveQueries = spec.queries.map(query => applyWindowToQuery(query, pageView));
  // A shape step labels its rows with the label field stored for the table, when one is stored.
  const labels = new Map<string, string | undefined>();
  const storedLabel = async (source: string, name: string | undefined): Promise<string | undefined> => {
    if (!tableSources.has(source) || !name || !options?.pool || !options.workspace || !options.owner) return undefined;
    const key = name.toLowerCase();
    if (labels.has(key)) return labels.get(key);
    const table = tables?.find(item => item.name.toLowerCase() === key);
    const label = table
      ? (await readTableSettings(options.pool, options.workspace, options.owner, table.id).catch(() => undefined))?.labelField
      : undefined;
    labels.set(key, label);
    return label;
  };
  const labelFields: Array<string | undefined> = [];
  for (const query of effectiveQueries) {
    labelFields.push(query.params.shape?.length ? await storedLabel(query.source, query.params.name) : undefined);
  }
  const queries = await Promise.all(effectiveQueries.map(async query => {
    const reader: PageReader = {
      router, day: effectiveDay, query, context,
      ...(options ? { options } : {}),
      ...(options?.pool ? { pool: options.pool } : {})
    };
    const read = sourceReaders[query.source];
    if (!read) throw new Error(`Unknown data source ${query.source}`);
    const result = await read(reader);
    if (query.source === 'health.tracker.series@1') {
      const from = pageView ? pageView.from : shiftDate(effectiveDay.localDate, 1 - (query.params.days ?? 28));
      const to = effectiveDay.localDate;
      return {
        ...result,
        rows: result.rows.filter(row => {
          const rowDate = typeof row.localDate === 'string' ? row.localDate : '';
          return !rowDate || (rowDate >= from && rowDate <= to);
        })
      };
    }
    return result;
  }));
  const bundles = options?.pool && options.workspace && options.owner
    ? await hydrateMetricSummaries(options.pool, options.workspace, options.owner, spec, effectiveDay.localDate).catch(() => ({}))
    : undefined;
  const warningScope = referencedTables(spec);
  const warningWindow = pageView
    ? { from: pageView.from, to: pageView.to }
    : { from: effectiveDay.localDate, to: effectiveDay.localDate };
  const warnings = options?.pool && options.workspace && options.owner
    ? await repeatedRowWarnings(options.pool, options.workspace, options.owner, warningScope, warningWindow).catch(() => [])
    : [];
  return {
    queries: queries.map((query, index) => {
      const params = effectiveQueries[index]?.params;
      const filtered = filterRows(query.rows, params?.filter, query.source, trackerFields?.[String(params?.name ?? '').toLowerCase()]);
      const limited = limitRows(filtered, params?.limit);
      const rows = applyShape(limited, params?.shape as ShapeStep[] | undefined, params?.field, labelFields[index]);
      return { ...query, rows };
    }),
    ...(bundles && Object.keys(bundles).length ? { bundles } : {}),
    ...(warnings.length ? { warnings } : {})
  };
}

/** Extra copies of a row that share a day and the same stored values. The rows themselves are left as saved. */
async function repeatedRowWarnings(
  pool: Pool,
  workspace: string,
  owner: string,
  scope: { allTables: boolean; names: string[] },
  window: { from: string; to: string }
): Promise<string[]> {
  if (!scope.allTables && scope.names.length === 0) return [];
  const { rows } = await pool.query<{ name: string; extra: number }>(
    `SELECT latest.name AS name, sum(d.n - 1)::int AS extra
     FROM (
       SELECT lower(c.name) AS table_key,
              coalesce(
                nullif(left(e.values->>c.time_field, 10), ''),
                to_char(e.occurred_at AT TIME ZONE coalesce(nullif(e.time_zone, ''), 'UTC'), 'YYYY-MM-DD')
              ) AS day,
              e.values::text AS body,
              count(*)::int AS n
       FROM tracker_entries e
       JOIN tracker_contracts c ON c.id = e.tracker_id
       WHERE e.workspace=$1 AND e.owner=$2
         AND ($3::boolean OR lower(c.name) = ANY($4::text[]))
       GROUP BY 1, 2, 3
       HAVING count(*) > 1
     ) d
     JOIN (
       SELECT DISTINCT ON (lower(name)) lower(name) AS table_key, name
       FROM tracker_contracts
       WHERE workspace=$1 AND owner=$2
       ORDER BY lower(name), version DESC
     ) latest ON latest.table_key = d.table_key
     WHERE d.day BETWEEN $5 AND $6
     GROUP BY latest.name
     ORDER BY latest.name`,
    [workspace, owner, scope.allTables, scope.names, window.from, window.to]
  );
  return rows.map(row => `${row.name}: ${row.extra} extra row${row.extra === 1 ? '' : 's'} repeat the same day and the same values. Each was saved as its own entry, so each one is counted. Nothing was deleted.`);
}

function sameValue(value: unknown, equals: string | number | boolean) {
  if (value === equals) return true;
  if (typeof equals === 'number') return value != null && value !== '' && Number(value) === equals;
  if (typeof equals === 'string') return value != null && String(value) === equals;
  return false;
}

type FinanceTransactionRow = {
  date: string; kind: string; group: string; category: string; description: string;
  amountMinor: number; account: string; status: string;
};
type FinanceBudgetRow = { month: string; group: string; category: string; limitMinor: number };
type FinanceHoldingRow = {
  name: string; bucket: string; units: number; investedMinor: number;
  navMicros: number | null; navAsOf: string | null;
};
type CareerRecordRow = { date: string; area: string; title: string; status: string; next: string };
type ToolCall = { name?: unknown; ms?: unknown; ok?: unknown };

/** Sources that read a table the person created. The ids keep an older prefix because saved pages name them. */
const tableSources = new Set(['tables.query@1', 'health.tracker.series@1', 'health.tracker.entries@1']);
const numericTrackerTypes = new Set(['number', 'integer', 'duration', 'count', 'rating', 'money', 'percent']);
const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function ownerPool(options: PageReader['options']) {
  if (!options?.pool || !options.workspace || !options.owner) {
    throw new Error('This read needs the owner database and the signed-in owner');
  }
  return { pool: options.pool, workspace: options.workspace, owner: options.owner };
}

async function readOwnedJournal(pool: Pool, workspace: string, owner: string, domain: 'finance' | 'career') {
  try {
    const { rows } = await pool.query('SELECT current_personal_owner() AS owner');
    if (rows.length && rows[0]?.owner != null && String(rows[0].owner) !== owner) return null;
  } catch {
    // Older local databases predate the owner function; the workspace scope still applies.
  }
  const journal = await readPersonalJournal(pool, workspace, domain, owner);
  return journal.value as unknown;
}

function shiftMonth(month: string, amount: number): string {
  const [year, index] = month.split('-').map(Number);
  return new Date(Date.UTC(year!, index! - 1 + amount, 1)).toISOString().slice(0, 7);
}

function monthEnd(month: string): string {
  const [year, index] = month.split('-').map(Number);
  return new Date(Date.UTC(year!, index!, 0)).toISOString().slice(0, 10);
}

function clockInZone(instant: string, zone: string): { hour: number; time: string } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(instant));
    const part = (type: string) => parts.find(item => item.type === type)?.value;
    const hour = Number(part('hour'));
    const minute = part('minute') ?? '00';
    if (!Number.isInteger(hour)) return null;
    return { hour, time: `${String(hour).padStart(2, '0')}:${minute}` };
  } catch {
    return null;
  }
}

function dayText(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value == null ? '' : String(value).slice(0, 10);
}

function weekdayOf(day: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  return weekdays[(date.getUTCDay() + 6) % 7];
}

function jsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toolCalls(value: unknown): ToolCall[] {
  return jsonArray(value).filter((item): item is ToolCall => !!item && typeof item === 'object');
}

function flowName(kind: string): string {
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1).toLowerCase() : kind;
}

export async function readTrackerEntries({ day, options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  if (!query.params.name) throw new Error('Tracker entries need the tracker name');
  const days = query.params.days ?? 28;
  const start = shiftDate(day.localDate, 1 - days);
  const trackers = await selectTrackers(pool, workspace, owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === query.params.name!.toLowerCase());
  const since = `${shiftDate(start, -1)}T00:00:00.000Z`;
  const entries = tracker ? await selectTrackerEntries(pool, workspace, owner, tracker.name, since, 1000) : [];
  const rows: Array<Record<string, unknown>> = [];
  for (const entry of entries) {
    const instant = new Date(entry.occurredAt).toISOString();
    const ownDay = tracker ? normalizeCalendarDay(entry.values?.[tracker.timeField]) : undefined;
    const localDate = ownDay ?? dateInZone(instant, entry.timeZone);
    if (localDate < start || localDate > day.localDate) continue;
    const clock = clockInZone(instant, entry.timeZone);
    for (const [field, raw] of Object.entries(entry.values ?? {})) {
      const row: Record<string, unknown> = { localDate, field };
      if (clock) row.time = clock.time;
      if (typeof raw === 'number' && Number.isFinite(raw)) row.value = raw;
      else if (typeof raw === 'boolean') row.done = raw;
      else if (typeof raw === 'string' && raw.trim() !== '') row.text = raw;
      else continue;
      rows.push(row);
    }
  }
  return { id: query.id, source: query.source, rows, meta: { days, tracker: query.params.name, ownerScoped: true } };
}

export async function readTrackersDaily({ day, options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  const days = query.params.days ?? 31;
  const start = shiftDate(day.localDate, 1 - days);
  const since = `${shiftDate(start, -1)}T00:00:00.000Z`;
  const trackers = await selectTrackers(pool, workspace, owner);
  const rows: Array<Record<string, unknown>> = [];
  for (const tracker of trackers) {
    const fields = Array.isArray(tracker.fields) ? tracker.fields as Array<{ name: string; type: string }> : [];
    // The caller may name the number field. A table without that field is left out of the numbers.
    const asked = query.params.field;
    const numberField = asked
      ? fields.find(field => field.name === asked && numericTrackerTypes.has(field.type))?.name
      : fields.find(field => numericTrackerTypes.has(field.type))?.name;
    const booleanField = fields.find(field => field.type === 'boolean')?.name;
    const entries = await selectTrackerEntries(pool, workspace, owner, tracker.name, since, 5000);
    const byDay = new Map<string, { numbers: number[]; flags: boolean[] }>();
    for (const entry of entries) {
      const ownDay = normalizeCalendarDay(entry.values?.[tracker.timeField]);
      const localDate = ownDay ?? dateInZone(new Date(entry.occurredAt).toISOString(), entry.timeZone);
      if (localDate < start || localDate > day.localDate) continue;
      const group = byDay.get(localDate) ?? { numbers: [], flags: [] };
      const raw = numberField ? entry.values[numberField] : undefined;
      if (typeof raw === 'number' && Number.isFinite(raw)) group.numbers.push(raw);
      const flag = booleanField ? entry.values[booleanField] : undefined;
      if (typeof flag === 'boolean') group.flags.push(flag);
      byDay.set(localDate, group);
    }
    for (const [localDate, group] of [...byDay.entries()].sort((left, right) => left[0].localeCompare(right[0]))) {
      const row: Record<string, unknown> = { localDate, tracker: tracker.name };
      if (numberField && group.numbers.length) row.value = group.numbers.reduce((sum, value) => sum + value, 0);
      if (booleanField && group.flags.length) row.done = group.flags.some(Boolean);
      rows.push(row);
    }
  }
  rows.sort((left, right) => String(left.localDate).localeCompare(String(right.localDate)) ||
    String(left.tracker).localeCompare(String(right.tracker)));
  return { id: query.id, source: query.source, rows, meta: { days, ownerScoped: true } };
}

async function trackerTable(pool: Pool, workspace: string, owner: string, name: string) {
  const trackers = await selectTrackers(pool, workspace, owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === name.toLowerCase());
  if (!tracker) return undefined;
  const entries = await selectTrackerEntries(pool, workspace, owner, tracker.name, '1970-01-01T00:00:00.000Z', 5000);
  return entries.map(entry => ({ ...entry.values })) as Array<Record<string, unknown>>;
}

function spendingFromTracker(rows: Array<Record<string, unknown>>): { transactions: FinanceTransactionRow[] } {
  const transactions = rows.flatMap(row => {
    const date = typeof row.on_date === 'string' ? row.on_date : '';
    const amount = typeof row.amount === 'number' ? Math.round(row.amount * 100) : NaN;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amount)) return [];
    return [{
      date, kind: String(row.kind ?? 'expense'), group: String(row.group ?? ''), category: String(row.category ?? ''),
      description: String(row.description ?? ''), amountMinor: amount, account: String(row.account ?? ''), status: String(row.status ?? 'posted')
    }];
  });
  return { transactions };
}

export async function readFinanceTransactions({ day, options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  const saved = await trackerTable(pool, workspace, owner, 'Spending');
  const value = saved ? spendingFromTracker(saved) : await readOwnedJournal(pool, workspace, owner, 'finance') as { transactions: FinanceTransactionRow[] } | null;
  const month = query.params.month;
  const days = query.params.days ?? 31;
  if (!value) return { id: query.id, source: query.source, rows: [] as Array<Record<string, unknown>>, meta: { days, ownerScoped: true } };
  const start = month ? `${month}-01` : shiftDate(day.localDate, 1 - days);
  const end = month ? monthEnd(month) : day.localDate;
  const rows = value.transactions
    .filter(transaction => transaction.date >= start && transaction.date <= end)
    .sort((left, right) => left.date.localeCompare(right.date))
    .map(transaction => ({
      localDate: transaction.date,
      flow: flowName(transaction.kind),
      group: transaction.group,
      category: transaction.category,
      payee: transaction.description,
      account: transaction.account,
      minorUnits: transaction.amountMinor,
      status: transaction.status
    }));
  return { id: query.id, source: query.source, rows, meta: { days, ...(month ? { month } : {}), ownerScoped: true } };
}

export async function readFinanceMonthTotals({ day, options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  const saved = await trackerTable(pool, workspace, owner, 'Spending');
  const value = saved ? spendingFromTracker(saved) : await readOwnedJournal(pool, workspace, owner, 'finance') as { transactions: FinanceTransactionRow[] } | null;
  const endMonth = query.params.month ?? day.localDate.slice(0, 7);
  if (!value) return { id: query.id, source: query.source, rows: [] as Array<Record<string, unknown>>, meta: { month: endMonth, ownerScoped: true } };
  const startMonth = shiftMonth(endMonth, -23);
  const totals = new Map<string, { month: string; flow: string; group: string; minorUnits: number }>();
  for (const transaction of value.transactions) {
    if (transaction.status === 'void') continue;
    const month = transaction.date.slice(0, 7);
    if (month < startMonth || month > endMonth) continue;
    const flow = flowName(transaction.kind);
    const key = `${month}\u0000${flow}\u0000${transaction.group}`;
    const existing = totals.get(key) ?? { month, flow, group: transaction.group, minorUnits: 0 };
    existing.minorUnits += transaction.amountMinor;
    totals.set(key, existing);
  }
  const rows = [...totals.values()].sort((left, right) => left.month.localeCompare(right.month) ||
    left.flow.localeCompare(right.flow) || left.group.localeCompare(right.group));
  return { id: query.id, source: query.source, rows, meta: { month: endMonth, months: 24, ownerScoped: true } };
}

export async function readFinanceBudgets({ day, options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  const savedSpend = await trackerTable(pool, workspace, owner, 'Spending');
  const savedBudgets = await trackerTable(pool, workspace, owner, 'Budgets');
  const journal = savedSpend && savedBudgets ? null : await readOwnedJournal(pool, workspace, owner, 'finance') as { transactions: FinanceTransactionRow[]; budgets: FinanceBudgetRow[] } | null;
  const value = {
    transactions: savedSpend ? spendingFromTracker(savedSpend).transactions : (journal?.transactions ?? []),
    budgets: savedBudgets
      ? savedBudgets.flatMap(row => {
        const month = typeof row.month === 'string' ? row.month : '';
        const limit = typeof row.limit === 'number' ? Math.round(row.limit * 100) : NaN;
        if (!/^\d{4}-\d{2}$/.test(month) || !Number.isFinite(limit)) return [];
        return [{ month, group: String(row.group ?? ''), category: String(row.category ?? ''), limitMinor: limit }];
      })
      : (journal?.budgets ?? [])
  };
  const month = query.params.month ?? day.localDate.slice(0, 7);
  if (!value) return { id: query.id, source: query.source, rows: [] as Array<Record<string, unknown>>, meta: { month, ownerScoped: true } };
  const spent = new Map<string, number>();
  for (const transaction of value.transactions) {
    if (transaction.status === 'void' || transaction.kind !== 'expense' || transaction.date.slice(0, 7) !== month) continue;
    const key = `${transaction.group}\u0000${transaction.category}`;
    spent.set(key, (spent.get(key) ?? 0) + transaction.amountMinor);
  }
  const rows = value.budgets
    .filter(budget => budget.month === month)
    .sort((left, right) => left.group.localeCompare(right.group) || left.category.localeCompare(right.category))
    .map(budget => {
      const used = spent.get(`${budget.group}\u0000${budget.category}`) ?? 0;
      return {
        month: budget.month, group: budget.group, category: budget.category,
        plannedMinorUnits: budget.limitMinor, spentMinorUnits: used, leftMinorUnits: budget.limitMinor - used
      };
    });
  return { id: query.id, source: query.source, rows, meta: { month, ownerScoped: true } };
}

export async function readFinanceHoldings({ options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  const saved = await trackerTable(pool, workspace, owner, 'Investments')
    ?? await trackerTable(pool, workspace, owner, 'Holdings');
  if (saved) {
    const rows = saved.map(row => {
      const out: Record<string, unknown> = {
        fund: row.name, bucket: row.bucket ?? '', units: row.units,
        investedMinorUnits: typeof row.invested === 'number' ? Math.round(row.invested * 100) : 0
      };
      if (typeof row.on_date === 'string') out.navDate = row.on_date;
      if (typeof row.units === 'number' && typeof row.nav === 'number') out.valueMinorUnits = Math.round(row.units * row.nav);
      return out;
    });
    return { id: query.id, source: query.source, rows, meta: { ownerScoped: true } };
  }
  const value = await readOwnedJournal(pool, workspace, owner, 'finance') as { holdings: FinanceHoldingRow[] } | null;
  if (!value) return { id: query.id, source: query.source, rows: [] as Array<Record<string, unknown>>, meta: { ownerScoped: true } };
  const rows = [...value.holdings]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(holding => {
      const row: Record<string, unknown> = {
        fund: holding.name, bucket: holding.bucket, units: holding.units,
        investedMinorUnits: holding.investedMinor
      };
      if (holding.navAsOf) row.navDate = holding.navAsOf;
      if (typeof holding.navMicros === 'number' && Number.isFinite(holding.navMicros)) {
        const valueMinor = Math.round(holding.units * holding.navMicros / 100);
        row.valueMinorUnits = valueMinor;
        row.gainMinorUnits = valueMinor - holding.investedMinor;
      }
      return row;
    });
  return { id: query.id, source: query.source, rows, meta: { ownerScoped: true } };
}

export async function readCareerRecords({ day, options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  const saved = await trackerTable(pool, workspace, owner, 'Career');
  if (saved) {
    const days = query.params.days ?? 31;
    const start = shiftDate(day.localDate, 1 - days);
    const rows = saved
      .filter(row => typeof row.on_date === 'string' && row.on_date >= start && row.on_date <= day.localDate)
      .map(row => ({ localDate: row.on_date, area: row.area, title: row.title, status: row.status, next: row.next ?? '' }));
    return { id: query.id, source: query.source, rows, meta: { days, ownerScoped: true } };
  }
  const value = await readOwnedJournal(pool, workspace, owner, 'career') as { records: CareerRecordRow[] } | null;
  const days = query.params.days ?? 31;
  const start = shiftDate(day.localDate, 1 - days);
  if (!value) return { id: query.id, source: query.source, rows: [] as Array<Record<string, unknown>>, meta: { days, ownerScoped: true } };
  const rows = value.records
    .filter(record => record.date >= start && record.date <= day.localDate)
    .sort((left, right) => left.date.localeCompare(right.date))
    .map(record => ({
      localDate: record.date, area: record.area, title: record.title, status: record.status, next: record.next
    }));
  return { id: query.id, source: query.source, rows, meta: { days, ownerScoped: true } };
}

export async function readChatExchanges({ day, options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  const days = query.params.days ?? 31;
  const start = shiftDate(day.localDate, 1 - days);
  const { rows: stored } = await pool.query(
    `SELECT local_date, started_at, time_zone, outcome, channel, elapsed_ms, tools, legos, question
     FROM conversation_exchanges
     WHERE workspace=$1 AND owner=$2 AND local_date BETWEEN $3::date AND $4::date
     ORDER BY started_at, id`,
    [workspace, owner, start, day.localDate]
  );
  const rows = stored.map(row => {
    const localDate = dayText(row.local_date);
    const instant = row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at);
    const clock = clockInZone(instant, String(row.time_zone ?? day.timeZone));
    const out: Record<string, unknown> = {
      localDate,
      outcome: row.outcome == null ? '' : String(row.outcome),
      channel: row.channel == null ? '' : String(row.channel),
      tools: toolCalls(row.tools).length,
      legos: jsonArray(row.legos).length,
      question: row.question == null ? '' : String(row.question)
    };
    if (clock) out.hour = clock.hour;
    const weekday = weekdayOf(localDate);
    if (weekday) out.weekday = weekday;
    if (row.elapsed_ms != null && Number.isFinite(Number(row.elapsed_ms))) out.elapsedMs = Number(row.elapsed_ms);
    return out;
  });
  return { id: query.id, source: query.source, rows, meta: { days, ownerScoped: true } };
}

export async function readChatTools({ day, options, query }: PageReader) {
  const { pool, workspace, owner } = ownerPool(options);
  const days = query.params.days ?? 31;
  const start = shiftDate(day.localDate, 1 - days);
  const { rows: stored } = await pool.query(
    `SELECT local_date, tools FROM conversation_exchanges
     WHERE workspace=$1 AND owner=$2 AND local_date BETWEEN $3::date AND $4::date`,
    [workspace, owner, start, day.localDate]
  );
  const groups = new Map<string, { localDate: string; tool: string; calls: number; failed: number; msTotal: number; msCount: number }>();
  for (const row of stored) {
    const localDate = dayText(row.local_date);
    for (const call of toolCalls(row.tools)) {
      if (call.name == null || String(call.name).trim() === '') continue;
      const tool = String(call.name);
      const key = `${localDate}\u0000${tool}`;
      const group = groups.get(key) ?? { localDate, tool, calls: 0, failed: 0, msTotal: 0, msCount: 0 };
      group.calls += 1;
      if (call.ok === false) group.failed += 1;
      const ms = typeof call.ms === 'number' ? call.ms : Number(call.ms);
      if (Number.isFinite(ms)) { group.msTotal += ms; group.msCount += 1; }
      groups.set(key, group);
    }
  }
  const rows = [...groups.values()]
    .sort((left, right) => left.localDate.localeCompare(right.localDate) || left.tool.localeCompare(right.tool))
    .map(group => {
      const row: Record<string, unknown> = {
        localDate: group.localDate, tool: group.tool, calls: group.calls, failed: group.failed
      };
      if (group.msCount) row.averageMs = group.msTotal / group.msCount;
      return row;
    });
  return { id: query.id, source: query.source, rows, meta: { days, ownerScoped: true } };
}

export async function readChatLearnings({ day, options, query }: PageReader) {
  const days = query.params.days ?? 31;
  const start = shiftDate(day.localDate, 1 - days);
  if (!options?.pool || !options.workspace || !options.owner) {
    return { id: query.id, source: query.source, rows: [] as Array<Record<string, unknown>>, meta: { days, ownerScoped: true } };
  }
  try {
    const { pool, workspace, owner } = ownerPool(options);
    const { rows: stored } = await pool.query<{ value: unknown }>(
      'SELECT value FROM personal_profile WHERE workspace=$1 LIMIT 1',
      [workspace]
    );
    const bucket = parseDailyAuditBucket(stored[0]?.value, owner);
    const rows: Array<Record<string, unknown>> = [];
    for (const item of bucket.items) {
      if (item.localDate < start || item.localDate > day.localDate) continue;
      rows.push({
        localDate: item.localDate,
        kind: item.kind,
        body: `${item.tableName}: ${item.reason}`,
        status: item.status,
        count: 1
      });
    }
    for (const corr of bucket.corrections) {
      if (corr.localDate < start || corr.localDate > day.localDate) continue;
      rows.push({
        localDate: corr.localDate,
        kind: `sheet-${corr.action}`,
        body: `${corr.tableName}: row ${corr.action} shortly after chat save`,
        status: 'recorded',
        count: 1
      });
    }
    rows.sort((a, b) => String(a.localDate).localeCompare(String(b.localDate)) || String(a.kind).localeCompare(String(b.kind)));
    return { id: query.id, source: query.source, rows, meta: { days, ownerScoped: true } };
  } catch {
    return { id: query.id, source: query.source, rows: [] as Array<Record<string, unknown>>, meta: { days, ownerScoped: true } };
  }
}

const sourceReaders: Record<string, (reader: PageReader) => Promise<{ id: string; source: string; rows: Array<Record<string, unknown>>; meta: Record<string, unknown> }> | { id: string; source: string; rows: Array<Record<string, unknown>>; meta: Record<string, unknown> }> = {
  'health.daily-summary@1': readDaily,
  'health.weight.rolling-average@1': readWeightAverage,
  'health.food.items@1': readFoodItems,
  'health.tracker.series@1': async reader => {
    const { pool, workspace, owner } = ownerPool(reader.options);
    if (!reader.query.params.name) throw new Error('A tracker chart needs the tracker name');
    const days = reader.query.params.days ?? 28;
    const start = shiftDate(reader.day.localDate, 1 - days);
    const trackers = await selectTrackers(pool, workspace, owner);
    const tracker = trackers.find(item => item.name.toLowerCase() === reader.query.params.name!.toLowerCase());
    const since = `${shiftDate(start, -1)}T00:00:00.000Z`;
    const entries = tracker ? await selectTrackerEntries(pool, workspace, owner, tracker.name, since, 200) : [];
    const named = reader.query.params.field;
    const rows: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      const instant = new Date(entry.occurredAt).toISOString();
      const ownDay = tracker ? normalizeCalendarDay(entry.values?.[tracker.timeField]) : undefined;
      const localDate = ownDay ?? dateInZone(instant, entry.timeZone);
      if (localDate < start || localDate > reader.day.localDate) continue;
      const row: Record<string, unknown> = { localDate, ...entry.values };
      const number = named ? entry.values[named] : undefined;
      if (typeof number === 'number' && Number.isFinite(number)) row.value = number;
      rows.push(row);
    }
    return { id: reader.query.id, source: reader.query.source, rows, meta: { days, tracker: reader.query.params.name, ownerScoped: true } };
  },
  'tables.query@1': readTableQuery,
  'tables.series@1': async reader => {
    const { pool, workspace, owner } = ownerPool(reader.options);
    const { readSeriesBundle } = await import('./page-from-settings.js');
    const bundle = await readSeriesBundle(pool, workspace, owner, reader.query.params, reader.day.localDate);
    return {
      id: reader.query.id, source: reader.query.source, rows: bundle?.points ?? [],
      meta: {
        days: reader.query.params.days ?? 31, ownerScoped: true,
        entries: bundle?.entries ?? [], labels: bundle?.labels ?? {},
        ...(bundle ? { from: bundle.from, to: bundle.to } : {})
      }
    };
  },
  'health.goals@1': readGoals,
  'health.owner-foods@1': readOwnerFoods,
  'health.weight.readings@1': readWeightReadings,
  'health.weight.daily-observations@1': readRawWeight,
  'records.file@1': readFileRecordsSource,
  'records.measures@1': readMeasures,
  'finance.spend.monthly-summary@1': readSpend,
  'health.tracker.entries@1': readTrackerEntries,
  'health.trackers.daily@1': readTrackersDaily,
  'finance.transactions@1': readFinanceTransactions,
  'finance.month-totals@1': readFinanceMonthTotals,
  'finance.budgets@1': readFinanceBudgets,
  'finance.holdings@1': readFinanceHoldings,
  'career.records@1': readCareerRecords,
  'chat.exchanges@1': readChatExchanges,
  'chat.tools@1': readChatTools,
  'chat.learnings@1': readChatLearnings
};

function filterRows(
  rows: Array<Record<string, unknown>>, filter: { field: string; equals: string | number | boolean } | undefined,
  source: string, tableFields?: Record<string, string>
) {
  if (!filter) return rows;
  // A read on a table carries its own conditions and has already applied them. Its result may be groups, which no longer hold the field.
  if (source === 'tables.query@1') return rows;
  // A table source returns the table's own fields, so the filter may name any of them.
  if (tableSources.has(source) && tableFields && Object.hasOwn(tableFields, filter.field)) {
    return rows.filter(row => sameValue(row[filter.field], filter.equals));
  }
  const fields = datasetFields(source);
  if (!fields || !Object.hasOwn(fields, filter.field)) {
    throw new Error(`Unknown filter field ${filter.field} for source ${source}`);
  }
  return rows.filter(row => sameValue(row[filter.field], filter.equals));
}

function limitRows(rows: Array<Record<string, unknown>>, limit: number | undefined) {
  return limit ? rows.slice(0, limit) : rows;
}
