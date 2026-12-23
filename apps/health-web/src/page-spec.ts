import { z } from 'zod';
import { blockAccepts, blockById, knownBlock, knownRecipeShapes, legoOptions, legoPictures, optionalSlotsFor, slotsFor, type BlockConfig, type LegoOption, type LegoOptionValue } from './blocks.js';

const identifier = z.string().regex(/^[a-z][A-Za-z0-9.-]{0,63}$/);
const fieldIdentifier = z.string().regex(/^[a-z][A-Za-z0-9_]{0,39}$/);
const legoId = z.string().regex(/^[a-z][a-z0-9.-]+@\d+$/);
const label = z.string().trim().min(1).max(100);

/**
 * Every data source a page may read. An entry marked `legacy` reads one of the older fixed stores.
 * Saved pages and the old dashboard keep reading it. The chat model is never shown it and may not choose it.
 */
export const dataCatalog = {
  'health.daily-summary@1': {
    id: 'health.daily-summary@1', legacy: true, description: 'Daily logged nutrition and rolling weight summaries',
    parameters: { days: '1..31 ending on the selected local date' },
    fields: { localDate: 'date', energyKcal: 'number', proteinG: 'number', fatG: 'number', carbsG: 'number', meals: 'count', weight7Kg: 'number', weight28Kg: 'number' },
    example: { localDate: '2026-11-21', energyKcal: 1860, proteinG: 122, fatG: 60, carbsG: 180, meals: 4, weight7Kg: 82.9, weight28Kg: 83.4 }
  },
  'health.weight.rolling-average@1': {
    id: 'health.weight.rolling-average@1', legacy: true, description: 'Observed seven-day rolling weight average by local date',
    parameters: { days: '2..31 ending on the selected local date' },
    fields: { localDate: 'date', averageKg: 'number', observedDays: 'count' },
    example: { localDate: '2026-11-21', averageKg: 82.9, observedDays: 3 }
  },
  'finance.spend.monthly-summary@1': {
    id: 'finance.spend.monthly-summary@1', legacy: true, description: 'Net recorded spend grouped by category and currency for one calendar month',
    parameters: { month: 'YYYY-MM; defaults to the selected date month' },
    fields: { month: 'month', category: 'string', currency: 'string', minorUnits: 'currency-minor', share: 'number' },
    example: { month: '2026-11', category: 'Food', currency: 'INR', minorUnits: 25000, share: 0.32 }
  },
  'health.food.items@1': {
    id: 'health.food.items@1', legacy: true, description: 'Each logged food in the window, with the nutrients the server scaled',
    parameters: { days: '1..31 ending on the selected local date' },
    fields: { localDate: 'date', name: 'string', amount: 'number', energyKcal: 'number', proteinG: 'number', fatG: 'number', carbsG: 'number' },
    example: { localDate: '2026-11-25', name: 'milk', amount: 250, energyKcal: 150, proteinG: 8, fatG: 8, carbsG: 12 }
  },
  'health.tracker.series@1': {
    id: 'health.tracker.series@1', description: 'The stored rows of one saved table in a day window: localDate and every field under its own name. params.name is the table. params.field names the number field to chart; that field is also returned as value.',
    parameters: { days: '1..31 ending on the selected local date', name: 'table name', field: 'the number field returned as value' },
    fields: { localDate: 'date', value: 'number' },
    example: { localDate: '2026-11-25', value: 45 }
  },
  'tables.series@1': {
    id: 'tables.series@1',
    description: 'One point per day for a number field or a stored calculation on any saved table. params.name is the table. params.request is JSON {"name":"the field label or the calculation name"}. A day with no value is absent, not zero.',
    parameters: { name: 'table name', request: 'JSON naming the field label or the calculation', days: '1..31' },
    fields: { localDate: 'date', value: 'number' },
    example: { localDate: '2026-11-25', value: 12 }
  },
  'tables.query@1': {
    id: 'tables.query@1', description: 'The result of one read on any saved table. params.name is the table. params.request is that read, as JSON in the form table.query takes. A plain read returns each row with its own fields. A grouped read returns the group fields and one key per measure, such as sum_amount.',
    parameters: { name: 'table name', request: 'the read, as JSON', days: '1..366' },
    fields: { localDate: 'date', value: 'number', name: 'string', share: 'number' },
    example: { name: 'shelf_a', value: 42, share: 0.35 }
  },
  'health.weight.readings@1': {
    id: 'health.weight.readings@1', legacy: true, description: 'Each recorded weigh-in. Days without one are absent, not zero.',
    parameters: { days: '1..31 ending on the selected local date' },
    fields: { localDate: 'date', weightKg: 'number' },
    example: { localDate: '2026-11-23', weightKg: 87 }
  },
  'health.goals@1': {
    id: 'health.goals@1', legacy: true, description: 'Targets this person saved',
    parameters: {},
    fields: { energyKcal: 'number', proteinG: 'number' },
    example: { energyKcal: 2000, proteinG: 120 }
  },
  'records.file@1': {
    id: 'records.file@1', description: 'Numbers the person saved in the file store, one name and one value per row',
    parameters: {},
    fields: { name: 'text', value: 'number', note: 'text' },
    example: { name: 'target_pages', value: 300, note: '' }
  },
  'records.measures@1': {
    id: 'records.measures@1', description: 'Spoken measures saved for items, such as a unit conversion factor',
    parameters: {},
    fields: { item: 'text', measure: 'text', toAmount: 'number', toMeasure: 'text' },
    example: { item: 'volume', measure: 'chapter', toAmount: 20, toMeasure: 'pages' }
  },
  'health.owner-foods@1': {
    id: 'health.owner-foods@1', legacy: true, description: 'Foods stored for this person, with nutrients per basis amount',
    parameters: {},
    fields: { name: 'string', unit: 'string', basisAmount: 'number', energyKcal: 'number', proteinG: 'number', fatG: 'number', carbsG: 'number' },
    example: { name: 'milk', unit: 'ml', basisAmount: 100, energyKcal: 60, proteinG: 3.2, fatG: 3.2, carbsG: 4.8 }
  },
  'health.tracker.entries@1': {
    id: 'health.tracker.entries@1', description: 'One row per field of every stored row of one saved table. params.name is the table. field holds the field name.',
    parameters: { days: '1..31 ending on the selected local date', name: 'table name' },
    fields: { localDate: 'date', time: 'string', field: 'string', value: 'number', text: 'string', done: 'boolean' },
    example: { localDate: '2026-11-25', time: '19:30', field: 'pages', value: 25 }
  },
  'health.trackers.daily@1': {
    id: 'health.trackers.daily@1', description: 'One row per saved table per day. value is the sum of params.field on that day for each table that has that field. When no field is named, each table gives its first number field.',
    parameters: { days: '1..366 ending on the selected local date', field: 'the number field to add up' },
    fields: { localDate: 'date', tracker: 'string', value: 'number', done: 'boolean' },
    example: { localDate: '2026-11-25', tracker: 'Reading', value: 25 }
  },
  'finance.transactions@1': {
    id: 'finance.transactions@1', legacy: true, description: 'Each finance journal transaction in a month or a day window',
    parameters: { days: '1..31 ending on the selected local date', month: 'YYYY-MM; defaults to the selected date window' },
    fields: { localDate: 'date', flow: 'string', group: 'string', category: 'string', payee: 'string', account: 'string', minorUnits: 'currency-minor', status: 'string' },
    example: { localDate: '2026-11-20', flow: 'Expense', group: 'Essentials', category: 'Groceries', payee: 'Market', account: 'Bank', minorUnits: 25000, status: 'posted' }
  },
  'finance.month-totals@1': {
    id: 'finance.month-totals@1', legacy: true, description: 'Money totals per month, flow and group for up to 24 months',
    parameters: { month: 'YYYY-MM; the last month, defaults to the selected date month' },
    fields: { month: 'month', flow: 'string', group: 'string', minorUnits: 'currency-minor' },
    example: { month: '2026-11', flow: 'Income', group: 'Wealth', minorUnits: 100000 }
  },
  'finance.budgets@1': {
    id: 'finance.budgets@1', legacy: true, description: 'Planned, spent and left for one budget category in a month',
    parameters: { month: 'YYYY-MM; defaults to the selected date month' },
    fields: { month: 'month', group: 'string', category: 'string', plannedMinorUnits: 'currency-minor', spentMinorUnits: 'currency-minor', leftMinorUnits: 'currency-minor' },
    example: { month: '2026-11', group: 'Essentials', category: 'Groceries', plannedMinorUnits: 300000, spentMinorUnits: 25000, leftMinorUnits: 275000 }
  },
  'finance.holdings@1': {
    id: 'finance.holdings@1', legacy: true, description: 'Mutual fund holdings with the last entered price. Gain is value minus invested.',
    parameters: {},
    fields: { fund: 'string', bucket: 'string', units: 'number', investedMinorUnits: 'currency-minor', valueMinorUnits: 'currency-minor', gainMinorUnits: 'currency-minor', navDate: 'date' },
    example: { fund: 'Index fund', bucket: 'Long term', units: 2, investedMinorUnits: 10000, valueMinorUnits: 11100, gainMinorUnits: 1100, navDate: '2026-11-20' }
  },
  'career.records@1': {
    id: 'career.records@1', legacy: true, description: 'Career records from the owner journal',
    parameters: { days: '1..366 ending on the selected local date' },
    fields: { localDate: 'date', area: 'string', title: 'string', status: 'string', next: 'string' },
    example: { localDate: '2026-11-20', area: 'skills', title: 'Read a chapter', status: 'In progress', next: 'Finish the exercise' }
  },
  'chat.exchanges@1': {
    id: 'chat.exchanges@1', description: 'One stored question and reply per row',
    parameters: { days: '1..31 ending on the selected local date' },
    fields: { localDate: 'date', hour: 'number', weekday: 'string', outcome: 'string', channel: 'string', elapsedMs: 'number', tools: 'count', legos: 'count', question: 'string' },
    example: { localDate: '2026-11-25', hour: 19, weekday: 'Wednesday', outcome: 'answered', channel: 'typed', elapsedMs: 2100, tools: 2, legos: 0, question: 'How did today look?' }
  },
  'chat.tools@1': {
    id: 'chat.tools@1', description: 'Tool calls per day from stored chats',
    parameters: { days: '1..366 ending on the selected local date' },
    fields: { localDate: 'date', tool: 'string', calls: 'count', failed: 'count', averageMs: 'number' },
    example: { localDate: '2026-11-25', tool: 'data.read', calls: 4, failed: 0, averageMs: 120 }
  },
  'chat.learnings@1': {
    id: 'chat.learnings@1', description: 'Findings from reviewing stored chats. Empty until the store writes findings.',
    parameters: { days: '1..31 ending on the selected local date' },
    fields: { localDate: 'date', kind: 'string', body: 'string', status: 'string', count: 'count' },
    example: { localDate: '2026-11-25', kind: 'slow-tool', body: 'data.read is slower on long windows', status: 'open', count: 3 }
  }
} as const;

// Registered catalogs are admitted only after a verified artifact is registered
// through the governed registry. They are merged into the base catalog by callers
// that explicitly opt in (for example, a preview built from a registered LEGO).
export const registeredDataCatalog = {
  'health.weight.daily-observations@1': {
    id: 'health.weight.daily-observations@1', description: 'Owner-scoped raw daily weight observations with explicit missing-day semantics',
    parameters: { days: '2..31 ending on the selected local date' },
    fields: { localDate: 'date', weightKg: 'number', observed: 'boolean', measurementCount: 'count' },
    example: { localDate: '2026-11-21', weightKg: 82.4, observed: true, measurementCount: 2 }
  }
} as const;

export const registeredComponentCatalog = {
  'ui.raw-weight-line-chart@1': { id: 'ui.raw-weight-line-chart@1', description: 'Raw daily weight observations with explicit missing-day points', data: true }
} as const;

export const componentCatalog = {
  'ui.heading@1': { id: 'ui.heading@1', description: 'Section heading', data: false },
  'ui.text@1': { id: 'ui.text@1', description: 'Short explanatory text', data: false },
  'ui.kpi@1': { id: 'ui.kpi@1', description: 'Single numeric value with label and unit', data: true },
  'ui.line-chart@1': { id: 'ui.line-chart@1', description: 'Time-series line chart', data: true },
  'ui.bar-chart@1': { id: 'ui.bar-chart@1', description: 'Categorical horizontal bar chart', data: true },
  'ui.table@1': { id: 'ui.table@1', description: 'Responsive data table', data: true },
  'ui.form@1': { id: 'ui.form@1', description: 'Validated form bound to one registered action', data: false },
  'ui.progress@1': { id: 'ui.progress@1', description: 'A value against a target', data: true },
  'ui.stacked-bar@1': { id: 'ui.stacked-bar@1', description: 'Several numbers side by side for each row', data: true },
  'ui.metric-summary@1': { id: 'ui.metric-summary@1', description: 'Consolidated metric summary with progress', data: true }
} as const;

export const actionCatalog = {
  'health.weight.add@1': {
    id: 'health.weight.add@1', legacy: true, description: 'Record an owner-scoped weight observation', endpoint: '/api/weight',
    fields: [{ name: 'weightKg', type: 'number', label: 'Weight (kg)' }]
  },
  'health.food.log@1': {
    id: 'health.food.log@1', legacy: true, description: 'Record an owner-scoped food description', endpoint: '/api/food',
    fields: [{ name: 'text', type: 'string', label: 'What did you eat?' }]
  }
} as const;

const allDataSources = { ...dataCatalog, ...registeredDataCatalog };

/** True for a source or an action that only saved pages and the old dashboard may still use. */
export function isLegacyCatalogId(id: string): boolean {
  const entry = (allDataSources as Record<string, { legacy?: boolean }>)[id] ?? (actionCatalog as Record<string, { legacy?: boolean }>)[id];
  return entry?.legacy === true;
}

type CatalogSource = { id: string; description: string; parameters: Record<string, string>; fields: Record<string, string> };

/** The data sources the chat model may be shown and may choose: one read on any table, the table sources and the chat sources. */
export function modelDataSources(): CatalogSource[] {
  return (Object.values(dataCatalog) as Array<CatalogSource & { legacy?: boolean }>).filter(entry => entry.legacy !== true);
}

/** One line per source the model may choose. This is the only source list a prompt carries. */
export function modelSourceGuide(): string {
  return modelDataSources().map(entry => {
    const params = Object.entries(entry.parameters).map(([name, words]) => `${name} (${words})`).join(', ');
    return `- ${entry.id}: ${entry.description}${params ? ` Params: ${params}.` : ''}`;
  }).join('\n');
}

/** The group fields and the measure keys a tables.query@1 read declares in its own request. */
function declaredByRequest(request: string | undefined, stored: Record<string, string> | undefined): Record<string, string> {
  if (!request) return {};
  let raw: unknown;
  try { raw = JSON.parse(request); } catch { return {}; }
  if (!raw || typeof raw !== 'object') return {};
  const read = raw as { groupBy?: unknown; measures?: unknown; series?: unknown };
  const groups = Array.isArray(read.groupBy) ? read.groupBy : [];
  const measures = Array.isArray(read.measures) ? read.measures : [];
  const series = Array.isArray(read.series) ? read.series : [];
  const declared: Record<string, string> = {};
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const { field, period } = group as { field?: unknown; period?: unknown };
    if (typeof field !== 'string') continue;
    declared[field] = typeof period === 'string' ? 'date' : stored?.[field] ?? 'string';
  }
  for (const measure of measures) {
    if (!measure || typeof measure === 'object') {
      const { name, field } = (measure ?? {}) as { name?: unknown; field?: unknown };
      if (typeof name !== 'string') continue;
      declared[typeof field === 'string' ? `${name}_${field}` : name] = 'number';
    }
  }
  for (const item of series) {
    if (!item || typeof item !== 'object') continue;
    const { key, name } = item as { key?: unknown; name?: unknown };
    const fieldKey = typeof key === 'string' && key.trim() ? key.trim() : (typeof name === 'string' ? name.trim() : '');
    if (fieldKey) declared[fieldKey] = 'number';
  }
  if (groups.length && !measures.length) declared.count = 'count';
  return declared;
}
const oneRowPerDaySources = new Set<string>([
  'health.daily-summary@1',
  'health.weight.rolling-average@1',
  'health.weight.daily-observations@1',
  'health.weight.readings@1',
  'health.tracker.series@1',
  'tables.series@1',
  'tables.query@1',
  'health.trackers.daily@1',
  'career.records@1',
  'chat.tools@1'
]);
const querySchema = z.strictObject({
  id: identifier,
  source: z.enum(Object.keys(allDataSources) as [keyof typeof allDataSources, ...(keyof typeof allDataSources)[]]),
  params: z.object({
    days: z.number().int().min(1).max(366).optional(),
    windowDays: z.number().int().min(1).max(366).optional(),
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
    name: z.string().trim().min(1).max(40).optional(),
    shape: z.array(z.enum(['by-day', 'by-week', 'by-month', 'sum', 'average', 'latest', 'count', 'min', 'max', 'share', 'running', 'change', 'top5', 'sort', 'moving', 'group-by', 'unpivot', 'previous-period', 'fill-dates', 'by-weekday', 'top-n-others', 'range-by-period', 'bins', 'pivot', 'streak'])).max(3).optional(),
    field: fieldIdentifier.optional(),
    filter: z.strictObject({
      field: fieldIdentifier,
      equals: z.union([z.string().max(200), z.number().finite(), z.boolean()])
    }).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    request: z.string().min(2).max(4000).optional()
  }).strip().transform(params => {
    if (params.days == null && params.windowDays != null) return { ...params, days: params.windowDays };
    return params;
  })
}).superRefine((query, ctx) => {
  if (query.params.days != null && query.params.days > 31 && !oneRowPerDaySources.has(query.source)) {
    ctx.addIssue({ code: 'custom', path: ['params', 'days'], message: `${query.source} allows at most 31 days` });
  }
});

const spanOf = { full: 12, 'two-thirds': 8, half: 6, third: 4, quarter: 3 } as const;
export type PageSize = keyof typeof spanOf;

function isPageSize(value: unknown): value is PageSize {
  return value === 'full' || value === 'two-thirds' || value === 'half' || value === 'third' || value === 'quarter';
}

/** 12 is full, 8 is two-thirds, 6 is half, 4 is a third, 3 is a quarter. Any other number is full. */
export function sizeFromSpan(span: number): PageSize {
  if (span === 12) return 'full';
  if (span === 8) return 'two-thirds';
  if (span === 6) return 'half';
  if (span === 4) return 'third';
  if (span === 3) return 'quarter';
  return 'full';
}

export type PagePlacement = {
  row: number;
  column: number;
  span: number;
  mobileSpan: 6 | 12;
  size?: PageSize;
  x?: number;
  y?: number;
  w?: number;
};

const placementSchema = z.preprocess(input => {
  if (!input || typeof input !== 'object') return input;
  const raw = input as Record<string, unknown>;
  const named = isPageSize(raw.size) ? raw.size : undefined;
  const size = named ?? sizeFromSpan(typeof raw.span === 'number' ? raw.span : 12);
  const across = typeof raw.x === 'number' ? Math.round(raw.x) : undefined;
  const down = typeof raw.y === 'number' ? Math.round(raw.y) : undefined;
  const wide = typeof raw.w === 'number' ? Math.round(raw.w) : undefined;
  return {
    row: raw.row, column: raw.column, size, span: spanOf[size], mobileSpan: raw.mobileSpan === 6 ? 6 : 12,
    ...(across !== undefined ? { x: across } : {}),
    ...(down !== undefined ? { y: down } : {}),
    ...(wide !== undefined ? { w: wide } : {})
  };
}, z.strictObject({
  row: z.number().int().min(1).max(120), column: z.number().int().min(1).max(12),
  size: z.enum(['full', 'two-thirds', 'half', 'third', 'quarter']).optional(),
  span: z.number().int().min(1).max(12), mobileSpan: z.union([z.literal(6), z.literal(12)]),
  /** Percent across the board, and percent down it. Kept when the person places a card. */
  x: z.number().int().min(0).max(100).optional(),
  y: z.number().int().min(0).max(400).optional(),
  w: z.number().int().min(20).max(100).optional()
}).refine(value => value.column + value.span <= 13, 'Component extends beyond the row'));

const actionIds = Object.keys(actionCatalog) as [keyof typeof actionCatalog, ...(keyof typeof actionCatalog)[]];
const columnSchema = z.array(z.strictObject({
  field: fieldIdentifier,
  label: z.string().trim().min(1).max(100).optional(),
  format: z.enum(['text', 'number', 'date', 'currency', 'bar', 'heat', 'spark', 'pill', 'delta']).optional()
})).min(1).max(16).transform(columns => columns.map(column => ({
  field: column.field,
  label: column.label?.trim() ? column.label.trim() : column.field,
  format: column.format ?? 'text' as const
})));

export type PageComponent = {
  id: string;
  lego: string;
  placement: PagePlacement;
  draw?: string;
  recipe?: string[];
  text?: string;
  title?: string;
  query?: string;
  valueField?: string;
  aggregation?: 'latest' | 'sum' | 'average' | 'min' | 'max' | 'count' | 'median';
  unit?: string;
  xField?: string;
  yField?: string;
  seriesField?: string;
  yFields?: string[];
  target?: number;
  columns?: Array<{ field: string; label: string; format: 'text' | 'number' | 'date' | 'currency' | 'bar' | 'heat' | 'spark' | 'pill' | 'delta' }>;
  options?: Record<string, LegoOptionValue>;
  action?: keyof typeof actionCatalog;
  submitLabel?: string;
  tracker?: string;
};

/** Own slots win, then the base block. A lego with neither takes slots from its picture. */
function effectiveSlots(block: BlockConfig) {
  return slotsFor(block);
}

const aggregationNames = ['latest', 'sum', 'average', 'min', 'max', 'count', 'median'] as const;
type Aggregation = typeof aggregationNames[number];

function isAggregation(value: string): value is Aggregation {
  return (aggregationNames as readonly string[]).includes(value);
}

function optionValueOk(spec: LegoOption, value: unknown): value is LegoOptionValue {
  if (spec.type === 'choice') return typeof value === 'string' && (spec.values ?? []).includes(value);
  if (spec.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (spec.type === 'flag') return typeof value === 'boolean';
  if (spec.type === 'record') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const entries = Object.entries(value);
    if (entries.length > 64) return false;
    return entries.every(([key, item]) => key.trim().length > 0 && key.length <= 100 && typeof item === 'number' && Number.isFinite(item) && item > 0);
  }
  return (spec.type === 'text' || spec.type === 'icon' || spec.type === 'template') && typeof value === 'string';
}

function readOptions(draw: string, raw: unknown): Record<string, LegoOptionValue> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Bad option value');
  const allowed = new Set(legoPictures.find(picture => picture.id === draw)?.options ?? []);
  const byName = new Map(legoOptions.map(option => [option.name, option]));
  const result: Record<string, LegoOptionValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.has(key)) throw new Error('Unknown option');
    const spec = byName.get(key);
    if (!spec || !optionValueOk(spec, value)) throw new Error('Bad option value');
    result[key] = typeof value === 'object' ? { ...value } : value;
  }
  return Object.keys(result).length ? result : undefined;
}

function slotSchema(slot: string, types: string[]) {
  if (slot === 'columns' || types.includes('any')) return columnSchema;
  if (slot === 'yFields') return z.array(fieldIdentifier).min(2).max(4);
  if (slot === 'action' || types.includes('action')) return z.enum(actionIds);
  if (slot === 'target') return z.number().positive().max(1_000_000_000_000);
  if (slot.endsWith('Field')) return fieldIdentifier;
  if (slot === 'query') return identifier;
  if (slot === 'tracker') return z.string().trim().min(1).max(40);
  if (slot === 'summarySpec') return z.string().trim().min(2).max(8000);
  if (slot === 'text' || types.includes('text') || types.includes('string')) return label;
  if (types.includes('number')) return z.number().finite();
  return z.string().trim().min(1).max(200);
}

const measuredDraws = new Set(['number', 'line', 'area', 'bars', 'columns', 'donut', 'ring', 'goal', 'calendar', 'dots', 'scatter', 'places', 'recipe']);

function normalizeComponent(input: unknown): PageComponent {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Component must be an object');
  const raw = input as Record<string, unknown>;
  const lego = typeof raw.lego === 'string' ? raw.lego : '';
  const block = blockById(lego);
  if (!block) throw new Error(`Unknown block ${lego}`);
  const base = block.base ? blockById(block.base) : undefined;
  const slots = effectiveSlots(block);
  const optional = optionalSlotsFor(block);
  const allowed = new Set(['id', 'lego', 'placement', 'draw', 'recipe', 'options', ...Object.keys(slots), ...Object.keys(optional)]);
  const form = Boolean(slots.action || block.draw === 'form' || base?.draw === 'form');
  const asksQuery = Boolean(slots.query || slots.valueField || slots.xField || slots.yField || slots.yFields || slots.columns);
  if (!slots.text) allowed.add('title');
  if (asksQuery) allowed.add('query');
  if (measuredDraws.has(block.draw) || (base && measuredDraws.has(base.draw))) allowed.add('unit');
  if (slots.xField || slots.yField || slots.yFields) allowed.add('seriesField');
  if (slots.valueField && !slots.target) allowed.add('aggregation');
  if (form) allowed.add('action').add('submitLabel').add('tracker').add('title');
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`Unknown property ${key}`);
  }
  const result: PageComponent = {
    id: identifier.parse(raw.id),
    lego: base?.id ?? block.id,
    placement: placementSchema.parse(raw.placement) as PagePlacement
  };
  const draw = typeof raw.draw === 'string' && raw.draw.trim() ? raw.draw.trim().slice(0, 20) : block.draw;
  if (draw) result.draw = draw;
  const recipeInput = Array.isArray(raw.recipe) && raw.recipe.length ? raw.recipe : block.recipe;
  if (Array.isArray(recipeInput)) {
    const recipe = knownRecipeShapes(recipeInput);
    if (recipe.length) result.recipe = recipe;
  }
  for (const [slot, types] of Object.entries(slots)) {
    if (slot === 'query') continue;
    if ((raw[slot] === undefined || raw[slot] === null) && (slot === 'target' || (slot === 'yField' && Array.isArray(raw.yFields) && raw.yFields.length >= 2))) continue;
    const parsed = slotSchema(slot, types).safeParse(raw[slot]);
    if (!parsed.success) throw new Error(`${block.id} ${slot} must be ${types.join(' or ')}`);
    (result as Record<string, unknown>)[slot] = parsed.data;
  }
  for (const [slot, types] of Object.entries(optional)) {
    if (raw[slot] === undefined || raw[slot] === null) continue;
    const parsed = slotSchema(slot, types).safeParse(raw[slot]);
    if (!parsed.success) throw new Error(`${block.id} ${slot} must be ${types.join(' or ')}`);
    (result as Record<string, unknown>)[slot] = parsed.data;
  }
  const options = readOptions(block.draw, raw.options);
  if (options) result.options = options;
  if (asksQuery) result.query = identifier.parse(raw.query);
  if (!slots.text) result.title = label.parse(raw.title);
  if (measuredDraws.has(block.draw) || (base && measuredDraws.has(base.draw))) {
    result.unit = typeof raw.unit === 'string' ? raw.unit.trim().slice(0, 20) : '';
  }
  if (slots.valueField && !slots.target) {
    const fallback = block.id === 'ui.total@1' ? 'sum' : 'latest';
    const aggregation = typeof raw.aggregation === 'string' ? raw.aggregation : fallback;
    if (!isAggregation(aggregation)) throw new Error('aggregation must be latest, sum, average, min, max, count, or median');
    result.aggregation = aggregation;
  }
  if (allowed.has('seriesField') && typeof raw.seriesField === 'string') result.seriesField = fieldIdentifier.parse(raw.seriesField);
  if (slots.action || (form && typeof raw.action === 'string')) result.action = z.enum(actionIds).parse(raw.action);
  if (form) result.submitLabel = label.parse(typeof raw.submitLabel === 'string' && raw.submitLabel.trim() ? raw.submitLabel : 'Save');
  if (typeof raw.tracker === 'string' && raw.tracker.trim()) result.tracker = z.string().trim().min(1).max(40).parse(raw.tracker);
  return result;
}

export const pageComponentSchema = z.unknown().transform((input, ctx): PageComponent => {
  try { return normalizeComponent(input); }
  catch (error) {
    ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : 'Invalid component' });
    return z.NEVER;
  }
});

export const pageSpecSchema = z.strictObject({
  schemaVersion: z.literal(1), title: label,
  queries: z.array(querySchema).max(48), components: z.array(pageComponentSchema).min(1).max(128)
});
export type PageSpec = z.infer<typeof pageSpecSchema>;

const protectedText = /\b(password|session token|cookie|sign[ -]?out|log[ -]?out|authentication)\b/i;

/** The catalog a page builder is shown. With `audience: 'model'` the legacy sources and actions are left out. */
export function publicComposerCatalog(options?: { registered?: boolean; audience?: 'model' }) {
  const data: Record<string, unknown> = options?.registered ? allDataSources : dataCatalog;
  const actions: Record<string, unknown> = actionCatalog;
  const shown = (entries: Record<string, unknown>) => options?.audience === 'model'
    ? Object.fromEntries(Object.entries(entries).filter(([id]) => !isLegacyCatalogId(id)))
    : entries;
  return {
    version: 'page-lego-catalog@1',
    data: shown(data),
    components: options?.registered ? { ...componentCatalog, ...registeredComponentCatalog } : componentCatalog,
    actions: shown(actions)
  };
}

/** True when a raw PageSpec references a data source that only a registered LEGO admits. */
export function needsRegisteredCatalog(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false;
  const queries = (input as { queries?: unknown }).queries;
  if (!Array.isArray(queries)) return false;
  return queries.some(query => query && typeof query === 'object' &&
    typeof (query as { source?: unknown }).source === 'string' &&
    (query as { source: string }).source in registeredDataCatalog);
}

export type TrackerFieldTypes = Record<string, Record<string, string>>;

/**
 * `author: 'model'` is passed for a page the chat model wrote. Such a page may not name a legacy source or action.
 * A saved page is checked without it, so it keeps working.
 */
export type PageCheckOptions = { registered?: boolean; trackerFields?: TrackerFieldTypes; author?: 'model' };

export function validatePageSpec(input: unknown, options?: PageCheckOptions): PageSpec {
  const spec = pageSpecSchema.parse(input);
  if (options?.author === 'model') {
    for (const query of spec.queries) {
      if (isLegacyCatalogId(query.source)) throw new Error(`Data source ${query.source} is retired. Read a saved table with tables.query@1 and the table name.`);
    }
    for (const component of spec.components) {
      if (component.action && isLegacyCatalogId(component.action)) throw new Error(`Action ${component.action} is retired. Rows are added in the chat.`);
    }
  }
  const catalog = options?.registered ? allDataSources : dataCatalog;
  const queryIds = new Set<string>();
  for (const query of spec.queries) {
    if (queryIds.has(query.id)) throw new Error(`Duplicate query id: ${query.id}`);
    queryIds.add(query.id);
    if (!(query.source in catalog)) throw new Error(`Data source ${query.source} is not admitted without a registered LEGO`);
  }
  const componentIds = new Set<string>();
  const occupied = new Set<string>();
  const rawComponents = input && typeof input === 'object' && Array.isArray((input as { components?: unknown }).components)
    ? (input as { components: unknown[] }).components
    : [];
  for (const [index, component] of spec.components.entries()) {
    if (componentIds.has(component.id)) throw new Error(`Duplicate component id: ${component.id}`);
    componentIds.add(component.id);
    for (let column = component.placement.column; column < component.placement.column + component.placement.span; column++) {
      const cell = `${component.placement.row}:${column}`;
      if (occupied.has(cell)) throw new Error(`Components overlap at grid cell ${cell}`);
      occupied.add(cell);
    }
    const visibleText = 'text' in component ? component.text : 'title' in component ? component.title : '';
    if (protectedText.test(`${component.id} ${visibleText}`)) throw new Error('Protected shell or session controls cannot be composed');
    if (!('query' in component)) continue;
    const query = spec.queries.find(candidate => candidate.id === component.query);
    if (!query) throw new Error(`Unknown query binding: ${component.query}`);
    const trackerKnown = query.source === 'health.tracker.series@1' || query.source === 'tables.query@1'
      ? options?.trackerFields?.[String(query.params.name ?? '').toLowerCase()]
      : undefined;
    const fields = catalog[query.source as keyof typeof catalog].fields as Record<string, string>;
    const declared = query.source === 'tables.query@1' || query.source === 'tables.series@1' ? declaredByRequest(query.params.request, trackerKnown) : {};
    const shaped: Record<string, string> = {};
    let pivoted = false;
    for (const step of query.params.shape ?? []) {
      if (step === 'share') shaped.share = 'number';
      if (step === 'running') shaped.running = 'number';
      if (step === 'change') shaped.change = 'number';
      if (step === 'moving') shaped.moving = 'number';
      if (step === 'count' || step === 'by-day' || step === 'by-week' || step === 'by-month') shaped.count = 'count';
      if (step === 'by-weekday') shaped.weekday = 'string';
      if (step === 'range-by-period') Object.assign(shaped, { week: 'date', month: 'month', low: 'number', high: 'number', first: 'number', last: 'number', average: 'number' });
      if (step === 'bins') Object.assign(shaped, { name: 'string', value: 'count' });
      if (step === 'streak') Object.assign(shaped, { name: 'string', value: 'count' });
      if (step === 'unpivot') Object.assign(shaped, { name: 'string', value: 'number' });
      if (step === 'pivot') pivoted = true;
    }
    const requireField = (field: string) => {
      if (shaped[field]) return shaped[field];
      if (pivoted && !Object.hasOwn(fields, field)) return 'number';
      if (query.source === 'health.tracker.series@1' || query.source === 'tables.query@1') {
        if (field === 'localDate') return 'date';
        if (declared[field]) return declared[field];
        if (trackerKnown) {
          // `value` is the field the query names in params.field, returned a second time under that name.
          if (query.source === 'health.tracker.series@1' && field === 'value') {
            const named = query.params.field;
            if (typeof named === 'string' && Object.hasOwn(trackerKnown, named)) return trackerKnown[named]!;
            return 'number';
          }
          if (!Object.hasOwn(trackerKnown, field)) throw new Error(`Field ${field} is not on tracker ${query.params.name}`);
          return trackerKnown[field]!;
        }
        return query.source === 'tables.query@1' ? 'any' : 'number';
      }
      if (query.source === 'tables.series@1' && declared[field]) return declared[field];
      if (!Object.hasOwn(fields, field)) throw new Error(`Field ${field} is not produced by ${query.source}`);
      return fields[field]!;
    };
    const raw = rawComponents[index];
    const askedId = raw && typeof raw === 'object' && typeof (raw as { lego?: unknown }).lego === 'string'
      ? (raw as { lego: string }).lego
      : component.lego;
    const asked = blockById(askedId);
    if (asked) {
      const slots = effectiveSlots(asked);
      const sourceLock = (slots.query ?? []).filter(type => type.includes('@'));
      const boundNames = ['xField', 'yField', 'seriesField', 'valueField'].flatMap(slot => {
        const value = (raw as { [key: string]: unknown } | undefined)?.[slot];
        return typeof value === 'string' ? [value] : [];
      });
      if (sourceLock.length && !sourceLock.includes(query.source) && boundNames.length === 0) {
        throw new Error(`${asked.id} accepts ${sourceLock.join(' or ')}; query source is ${query.source}`);
      }
      const bound = (slot: string, names: string[]) => {
        const typeBlock = asked.slots?.[slot] ? asked : blockById(asked.base ?? '') ?? asked;
        const accepted = slotsFor(typeBlock)[slot] ?? optionalSlotsFor(typeBlock)[slot] ?? asked.slots?.[slot];
        for (const name of names) {
          const fieldType = requireField(name);
          if (!blockAccepts(typeBlock, slot, fieldType)) {
            throw new Error(`${asked.id} ${slot} accepts ${accepted?.join(' or ') ?? ''}; ${name} is ${fieldType}`);
          }
        }
      };
      const checkSlot = (slot: string) => {
        const value = (component as Record<string, unknown>)[slot];
        if (typeof value === 'string' && slot.endsWith('Field')) bound(slot, [value]);
        if (slot === 'yFields' && Array.isArray(value)) bound(slot, value.filter((item): item is string => typeof item === 'string'));
        if (slot === 'columns' && Array.isArray(value)) bound(slot, value.flatMap(item => item && typeof item === 'object' && 'field' in item && typeof item.field === 'string' ? [item.field] : []));
      };
      for (const slot of Object.keys(slots)) checkSlot(slot);
      for (const slot of Object.keys(optionalSlotsFor(asked))) checkSlot(slot);
      if (typeof component.seriesField === 'string') requireField(component.seriesField);
    }
  }
  if (!spec.components.some(component => component.lego === 'ui.heading@1')) throw new Error('Page needs a visible heading');
  return spec;
}

const loosePage = z.object({
  title: label,
    queries: z.array(querySchema).min(1).max(48),
    components: z.array(z.record(z.string(), z.unknown())).min(1).max(128)
});

/** Places blocks in rows. size is full, two-thirds, half, third, or quarter. The model does not choose columns. */
export function layoutPage(raw: unknown, options?: PageCheckOptions): PageSpec {
  const input = loosePage.parse(raw);
  const components: Array<Record<string, unknown>> = input.components.map(component => ({ ...component }));
  for (const component of components) {
    const config = blockById(String(component.lego ?? ''));
    if (!config) continue;
    component.draw = config.draw;
    if (config.recipe?.length) component.recipe = config.recipe;
    if (!component.size) component.size = config.size ?? 'full';
    if (component.tracker && !component.action) component.action = 'health.tracker.series@1';
  }
  if (!components.some(component => component.lego === 'ui.heading@1' || blockById(String(component.lego ?? ''))?.base === 'ui.heading@1')) {
    components.unshift({ id: 'heading', lego: 'ui.heading@1', text: input.title, draw: 'text', size: 'full' });
  }
  let row = 1;
  let column = 1;
  for (const component of components) {
    const size = isPageSize(component.size) ? component.size : 'full';
    const span = spanOf[size];
    if (column + span > 13) { row += 1; column = 1; }
    component.placement = { row, column, size, span, mobileSpan: 12 };
    column += span;
    if (column > 12) { row += 1; column = 1; }
    delete component.size;
  }
  const spec = validatePageSpec({ schemaVersion: 1, title: input.title, queries: input.queries, components }, options);
  for (const component of spec.components) {
    if (!knownBlock(component.lego)) throw new Error(`Unknown block ${component.lego}`);
  }
  return spec;
}

export function defaultPageSpec(): PageSpec {
  return validatePageSpec({ schemaVersion: 1, title: 'Health and finance review', queries: [
    { id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 7 } },
    { id: 'spend', source: 'finance.spend.monthly-summary@1', params: {} }
  ], components: [
    { id: 'heading', lego: 'ui.heading@1', text: 'Your weekly health and spending review', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
    { id: 'weight-chart', lego: 'ui.line-chart@1', title: 'Seven-day weight trend', query: 'weight', xField: 'localDate', yField: 'averageKg', unit: 'kg', placement: { row: 2, column: 1, size: 'half' } },
    { id: 'spend-bars', lego: 'ui.bar-chart@1', title: 'Spending by category', query: 'spend', xField: 'category', yField: 'minorUnits', seriesField: 'currency', unit: 'minor units', placement: { row: 2, column: 7, size: 'half' } },
    { id: 'weight-table', lego: 'ui.table@1', title: 'Weight observations', query: 'weight', columns: [
      { field: 'localDate', label: 'Date', format: 'date' }, { field: 'averageKg', label: '7-day average', format: 'number' }, { field: 'observedDays', label: 'Observed days', format: 'number' }
    ], placement: { row: 3, column: 1, span: 12, mobileSpan: 12 } },
    { id: 'weight-form', lego: 'ui.form@1', title: 'Log today’s weight', action: 'health.weight.add@1', submitLabel: 'Log weight', placement: { row: 4, column: 1, span: 6, mobileSpan: 12 } },
    { id: 'food-form', lego: 'ui.form@1', title: 'Log food', action: 'health.food.log@1', submitLabel: 'Log food', placement: { row: 4, column: 7, span: 6, mobileSpan: 12 } }
  ] });
}

/** Reviewed raw-weight recipe, admitted only after the owner enables both private LEGOs. */
export function rawWeightPageSpec(): PageSpec {
  return validatePageSpec({ schemaVersion: 1, title: 'Daily weight observations',
    queries: [{ id: 'raw-weight', source: 'health.weight.daily-observations@1', params: { days: 30 } }],
    components: [
      { id: 'heading', lego: 'ui.heading@1', text: 'Your daily weight', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
      { id: 'raw-weight-chart', lego: 'ui.raw-weight-line-chart@1', title: 'Individual weigh-ins', query: 'raw-weight', xField: 'localDate', yField: 'weightKg', unit: 'kg', placement: { row: 2, column: 1, span: 12, mobileSpan: 12 } },
      { id: 'raw-weight-table', lego: 'ui.table@1', title: 'Daily observations', query: 'raw-weight',
        columns: [{ field: 'localDate', label: 'Date', format: 'date' }, { field: 'weightKg', label: 'Weight kg', format: 'number' },
          { field: 'measurementCount', label: 'Measurements', format: 'number' }],
        placement: { row: 3, column: 1, span: 12, mobileSpan: 12 } }
    ] }, { registered: true });
}
