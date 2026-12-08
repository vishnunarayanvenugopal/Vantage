import { z } from 'zod';
import type { BuilderAdapter, Generation, Message } from '../../builder/src/contracts.js';
import { defaultPageSpec, publicComposerCatalog, rawWeightPageSpec, validatePageSpec, type PageSpec } from './page-spec.js';

const gapSchema = z.strictObject({
  kind: z.enum(['missing-data', 'missing-lego', 'permission-required']),
  description: z.string().trim().min(1).max(200),
  buildRecipeId: z.enum(['raw-weight', 'weight-volatility', 'weight-heatmap', 'weight-consistency', 'finance-concentration']).optional()
});
const modelAnswerSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('tool'), tool: z.enum(['catalog.list', 'catalog.describe', 'page.validate']), input: z.unknown() }),
  z.strictObject({ action: z.literal('final'), pageSpec: z.unknown(), gaps: z.array(gapSchema).max(5) })
]);
const requestSchema = z.strictObject({ request: z.string().trim().min(3).max(500), current: z.unknown().nullable().optional() });
export type ComposerRequest = z.infer<typeof requestSchema>;
export type ComposerTrace = { kind: 'tool' | 'model'; name: string; durationMs: number; digest?: string };
export type ComposerResult = {
  status: 'preview' | 'clarify'; question?: string; pageSpec: PageSpec; gaps: z.infer<typeof gapSchema>[]; planner: string; model: string | null;
  elapsedMs: number; usage: Record<string, unknown> | null; trace: ComposerTrace[]; fallback: boolean; failure?: string;
};

const systemInstruction = `You are the bounded Life OS page composer. Create the entire content area using only the supplied catalog. Return JSON only.
You may either call one registered tool as {"action":"tool","tool":"catalog.list|catalog.describe|page.validate","input":{...}} or finish as {"action":"final","pageSpec":{...},"gaps":[]}.
Never emit HTML, CSS, JavaScript, formulas, data values, authentication/session controls or unregistered IDs. Use a 12-column grid; no overlaps; mobileSpan is 6 or 12. Put a heading first. Bind each data component to a declared query and real output fields. Prefer a useful visualization plus a table or input form when requested. Missing support belongs in gaps and must not be invented.`;

const composerGrammar = {
  final: { action: 'final', pageSpec: 'PageSpec', gaps: 'AdaptiveGap[] (maximum 5)' },
  gap: {
    kind: 'exactly one of: missing-lego | missing-data | permission-required',
    description: 'non-empty string, maximum 200 characters'
  },
  query: {
    required: ['id', 'source', 'params'],
    params: {
      'health.daily-summary@1': 'days is an optional integer 1..31; month is forbidden',
      'health.weight.rolling-average@1': 'days is an optional integer 2..31; month is forbidden',
      'health.weight.daily-observations@1': 'only when registered in the supplied catalog; days is an optional integer 2..31',
      'finance.spend.monthly-summary@1': 'month is optional YYYY-MM, for example 2026-11; days is forbidden'
    }
  },
  placement: { row: 'integer 1..20', column: 'integer 1..12', span: 'integer 1..12', mobileSpan: 'exactly 6 or 12' },
  components: {
    'ui.heading@1|ui.text@1': ['id', 'lego', 'text', 'placement'],
    'ui.kpi@1': ['id', 'lego', 'title', 'query', 'valueField', 'aggregation: exactly latest | sum | average', 'unit', 'placement'],
    'ui.line-chart@1|ui.bar-chart@1': ['id', 'lego', 'title', 'query', 'xField', 'yField', 'optional seriesField', 'unit', 'placement'],
    'ui.raw-weight-line-chart@1': ['only when registered in the supplied catalog', 'id', 'lego', 'title', 'query bound to health.weight.daily-observations@1', 'unit', 'placement'],
    'ui.table@1': ['id', 'lego', 'title', 'query', 'columns: [{field,label,format: exactly text | number | date | currency}]', 'placement'],
    'ui.form@1': ['id', 'lego', 'title', 'action', 'submitLabel', 'placement']
  },
  examples: {
    gap: { kind: 'missing-lego', description: 'A Sankey renderer is not registered in the supplied catalog.' },
    financeQuery: { id: 'spend', source: 'finance.spend.monthly-summary@1', params: { month: '2026-11' } }
  }
} as const;

function modelFailure(error: unknown): string {
  return error instanceof z.ZodError
    ? `invalid-model-output:${error.issues[0]?.path.join('.') || 'root'}:${error.issues[0]?.code ?? 'schema'}:${error.issues[0]?.message ?? 'invalid value'}`
    : error instanceof SyntaxError ? 'invalid-model-output:json-syntax'
    : error instanceof Error ? error.message : 'composer-failed';
}

function digest(value: unknown) {
  const source = JSON.stringify(value);
  let hash = 2166136261;
  for (let index = 0; index < source.length; index++) hash = Math.imul(hash ^ source.charCodeAt(index), 16777619);
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function runComposerTool(name: 'catalog.list' | 'catalog.describe' | 'page.validate', input: unknown, registered = false) {
  if (name === 'catalog.list') return publicComposerCatalog({ registered });
  if (name === 'catalog.describe') {
    const id = z.strictObject({ id: z.string() }).parse(input).id;
    const catalog = publicComposerCatalog({ registered });
    const entries = { ...catalog.data, ...catalog.components, ...catalog.actions } as Record<string, unknown>;
    if (!Object.hasOwn(entries, id)) throw new Error(`Unknown catalog LEGO: ${id}`);
    return entries[id];
  }
  return { valid: true, pageSpec: validatePageSpec(z.strictObject({ pageSpec: z.unknown() }).parse(input).pageSpec, { registered }) };
}

const rawWeightRequest = (request: string) => /\b(raw|individual)\b.{0,40}\b(weigh|weight)|\b(weigh-?ins?|daily observations?)\b/i.test(request);

function deterministicPage(request: string, current?: unknown, registered = false): PageSpec {
  if (registered && rawWeightRequest(request)) return rawWeightPageSpec();
  const prior = current == null ? null : validatePageSpec(current, { registered });
  const spec = structuredClone(prior ?? defaultPageSpec());
  if (prior && /^(?:remove|hide|erase) (?:the )?(?:logged energy|(?:seven-day )?weight (?:trend|chart))(?: card)?[.!]?$/i.test(request)) {
    spec.components = spec.components.filter(component => /logged energy/i.test(request)
      ? !(component.lego === 'ui.kpi@1' && component.valueField === 'energyKcal')
      : !(component.lego === 'ui.raw-weight-line-chart@1' || (component.lego === 'ui.line-chart@1' &&
          spec.queries.some(query => query.id === component.query && query.source.includes('weight')))));
    spec.queries = spec.queries.filter(query => spec.components.some(component => 'query' in component && component.query === query.id));
    return validatePageSpec(spec, { registered });
  }
  const wantsWeight = /\b(weight|weigh|weigh-ins?|health)\b/i.test(request);
  const wantsFinance = /\b(spend|spending|finance|budget|category|categories)\b/i.test(request);
  const additive = /\b(add|also|include|plus)\b/i.test(request);
  // Semantic accuracy: a weight-only request must not introduce spending, and a
  // spending-only request must not introduce weight. Schema validity alone is
  // not enough. An additive request keeps what is already on the page.
  if (wantsWeight && !wantsFinance) {
    if (!additive) {
      if (!prior) {
        spec.title = 'Weekly weight review';
        const heading = spec.components.find(component => component.lego === 'ui.heading@1');
        if (heading?.lego === 'ui.heading@1') heading.text = spec.title;
      }
      spec.queries = spec.queries.filter(query => !query.source.includes('finance'));
      spec.components = spec.components.filter(component =>
        !(component.lego === 'ui.form@1' && component.action === 'health.food.log@1'));
      const existingWeightIds = new Set(spec.queries.filter(query => query.source.includes('weight')).map(query => query.id));
      spec.components = spec.components.filter(component =>
        !('query' in component && !existingWeightIds.has(component.query)) &&
        !(component.id === 'spend-bars'));
    }
    if (!spec.queries.some(query => query.source.includes('weight')))
      spec.queries.push({ id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 7 } });
    const weightQuery = spec.queries.find(query => query.source.includes('weight'));
    if (weightQuery && !spec.components.some(component => 'query' in component && component.query === weightQuery.id)) {
      const row = Array.from({ length: 20 }, (_, index) => index + 1).find(candidate =>
        !spec.components.some(component => component.placement.row === candidate));
      if (row) spec.components.push({ id: 'weight-chart', lego: 'ui.line-chart@1', title: 'Seven-day weight trend',
        query: weightQuery.id, xField: 'localDate', yField: 'averageKg', unit: 'kg',
        placement: { row, column: 1, span: 12, mobileSpan: 12 } });
    }
  }
  if (wantsFinance && !wantsWeight) {
    if (!additive) {
      const heading = spec.components[0];
      if (prior?.queries.length === 0 && prior.components.length === 1 && heading?.lego === 'ui.heading@1') {
        spec.title = 'Monthly spending overview';
        heading.text = 'Monthly spending overview';
      }
      spec.queries = spec.queries.filter(query => !query.source.includes('weight'));
      spec.components = spec.components.filter(component =>
        !(component.lego === 'ui.form@1' && component.action === 'health.weight.add@1'));
      const existingFinanceIds = new Set(spec.queries.filter(query => query.source.includes('finance')).map(query => query.id));
      spec.components = spec.components.filter(component =>
        !('query' in component && !existingFinanceIds.has(component.query)));
    }
    if (!spec.queries.some(query => query.source === 'finance.spend.monthly-summary@1'))
      spec.queries.push({ id: 'spend', source: 'finance.spend.monthly-summary@1', params: {} });
    const financeIds = new Set(spec.queries.filter(query => query.source.includes('finance')).map(query => query.id));
    if (!spec.components.some(component => 'query' in component && financeIds.has(component.query))) {
      const row = Array.from({ length: 20 }, (_, index) => index + 1).find(candidate =>
        !spec.components.some(component => component.placement.row === candidate));
      if (row) spec.components.push({ id: 'spend-bars', lego: 'ui.bar-chart@1', title: 'Recorded spending by category',
        query: [...financeIds][0]!, xField: 'category', yField: 'minorUnits', seriesField: 'currency', unit: 'minor units',
        placement: { row, column: 1, span: 12, mobileSpan: 12 } });
    }
  }
  const requestedDays = /\b(thirty|30)[ -]?day/i.test(request) ? 30 : /\b(seven|7)[ -]?day/i.test(request) ? 7 : null;
  if (requestedDays) {
    for (const query of spec.queries) {
      if (!query.source.includes('weight')) continue;
      query.params = { ...query.params, days: requestedDays };
    }
  }
  if (/\blogged energy\b/i.test(request) && additive) {
    const freeSlot = Array.from({ length: 20 * 9 }, (_, index) => ({ row: Math.floor(index / 9) + 1, column: index % 9 + 1 }))
      .find(({ row, column }) => !spec.components.some(({ placement }) =>
        placement.row === row && column < placement.column + placement.span && placement.column < column + 4));
    if (freeSlot && !spec.components.some(component => component.id === 'energy-kpi')) {
      const query = spec.queries.find(item => item.source === 'health.daily-summary@1');
      const queryId = query?.id ?? Array.from({ length: 20 }, (_, index) => `daily-energy-${index + 1}`)
        .find(id => !spec.queries.some(item => item.id === id));
      if (queryId) {
        if (!query) spec.queries.push({ id: queryId, source: 'health.daily-summary@1', params: { days: 1 } });
        spec.components.push({
          id: 'energy-kpi', lego: 'ui.kpi@1', title: 'Logged energy', query: queryId,
          valueField: 'energyKcal', aggregation: 'latest', unit: 'kcal',
          placement: { ...freeSlot, span: 4, mobileSpan: 12 }
        });
      }
    }
  } else if (/daily|calorie|protein/i.test(request)) {
    if (!spec.queries.some(query => query.id === 'daily')) spec.queries.unshift({ id: 'daily', source: 'health.daily-summary@1', params: { days: /month|30 day/i.test(request) ? 30 : 7 } });
    if (!spec.components.some(component => component.id === 'energy-kpi')) {
      for (const component of spec.components.filter(item => item.placement.row >= 2)) component.placement.row++;
      spec.components.splice(1, 0,
      { id: 'energy-kpi', lego: 'ui.kpi@1', title: 'Logged energy', query: 'daily', valueField: 'energyKcal', aggregation: 'latest', unit: 'kcal', placement: { row: 2, column: 1, span: 4, mobileSpan: 6 } },
      { id: 'protein-kpi', lego: 'ui.kpi@1', title: 'Logged protein', query: 'daily', valueField: 'proteinG', aggregation: 'latest', unit: 'g', placement: { row: 2, column: 5, span: 4, mobileSpan: 6 } },
      { id: 'meal-kpi', lego: 'ui.kpi@1', title: 'Meals logged', query: 'daily', valueField: 'meals', aggregation: 'latest', unit: 'entries', placement: { row: 2, column: 9, span: 4, mobileSpan: 6 } });
    }
  }
  if (/bigger|full width/i.test(request)) {
    const weight = spec.components.find(component => component.id === 'weight-chart');
    const spend = spec.components.find(component => component.id === 'spend-bars');
    if (weight && weight.placement.span < 12) {
      const row = weight.placement.row;
      if (spend && spend.placement.row === row) {
        for (const component of spec.components.filter(item => item.placement.row > row)) component.placement.row++;
        spend.placement = { row: row + 1, column: 1, span: 12, mobileSpan: 12 };
      }
      weight.placement = { row, column: 1, span: 12, mobileSpan: 12 };
    }
  }
  return validatePageSpec(resolveRelativeMonth(request, spec), { registered });
}

// A model may create a valid spending chart while silently changing “last
// month” into the current month. Resolve that relative period in trusted code.
function resolveRelativeMonth(request: string, pageSpec: PageSpec): PageSpec {
  if (!/\blast (?:calendar )?month\b/i.test(request)) return pageSpec;
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  const year = Number(parts.find(part => part.type === 'year')?.value);
  const month = Number(parts.find(part => part.type === 'month')?.value);
  const previous = new Date(Date.UTC(year, month - 2, 1));
  const priorMonth = `${previous.getUTCFullYear()}-${String(previous.getUTCMonth() + 1).padStart(2, '0')}`;
  const spec = structuredClone(pageSpec);
  for (const query of spec.queries) {
    if (query.source === 'finance.spend.monthly-summary@1') query.params = { month: priorMonth };
  }
  return spec;
}

function componentLabel(component: PageSpec['components'][number]) {
  return `${component.id} ${'title' in component ? component.title : 'text' in component ? component.text : ''}`;
}

function matchesWords(label: string, words: string[]) {
  const lower = label.toLowerCase();
  return words.every(word => lower.includes(word));
}

/** Bounded deterministic edits for common add/remove/rearrange follow-ups. */
function applyLayoutEdits(request: string, input: PageSpec, registered = false): PageSpec {
  const spec = structuredClone(input);
  const ordered = () => [...spec.components].sort((a, b) => a.placement.row - b.placement.row || a.placement.column - b.placement.column);
  if (/\b(?:remove|hide|delete)\b/i.test(request)) {
    const removeEnergy = /\b(?:logged )?energy\b|\bcalorie/i.test(request);
    const removeSpending = /\b(?:spending|finance)\b/i.test(request);
    const removeWeight = /\bweight\s+(?:chart|trend)\b/i.test(request);
    spec.components = spec.components.filter(component => {
      const label = componentLabel(component);
      if (component.lego === 'ui.heading@1' || component.lego === 'ui.text@1') return true;
      if (removeEnergy) {
        if (component.lego === 'ui.kpi@1' && ((('valueField' in component) && /energy|calorie/i.test(component.valueField)) || /energy/i.test(label))) return false;
        if ((component.lego === 'ui.line-chart@1' || component.lego === 'ui.bar-chart@1') && /energy/i.test(label) && !/weight/i.test(label)) return false;
        if (component.lego === 'ui.table@1' && /energy/i.test(label) && !/weight|daily detail/i.test(label)) return false;
      }
      if (removeSpending && /spend|finance|category/i.test(label)) return false;
      if (removeWeight && component.lego === 'ui.line-chart@1' && /weight|trend/i.test(label)) return false;
      return true;
    });
    const used = new Set(spec.components.flatMap(component => 'query' in component ? [component.query] : []));
    spec.queries = spec.queries.filter(query => used.has(query.id));
    if (!spec.components.length) return input;
  }
  const move = request.match(/\bmove (?:the )?(.+?) (above|below|to the top of|to the bottom of) (?:the )?(.+?)[.!]?$/i);
  if (move && move[1] && move[2] && move[3]) {
    const [, subject, direction, anchorName] = move;
    const words = (value: string) => value.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 2);
    const find = (value: string) => ordered().find(component => matchesWords(componentLabel(component), words(value)));
    const target = find(subject);
    const anchor = find(anchorName);
    if (target && anchor && target.id !== anchor.id) {
      const targetSpec = spec.components.find(component => component.id === target.id)!;
      const anchorSpec = spec.components.find(component => component.id === anchor.id)!;
      const before = /above|top/i.test(direction);
      const newRow = before ? anchorSpec.placement.row : anchorSpec.placement.row + 1;
      for (const component of spec.components) {
        if (component.id !== targetSpec.id && component.placement.row >= newRow) component.placement.row += 1;
      }
      targetSpec.placement.row = newRow;
      targetSpec.placement.column = 1;
    }
  }
  try { return validatePageSpec(spec, { registered }); } catch { return input; }
}

/** A raw-weight request must still return a useful rolling partial, not only a gap and a form. */
function ensureRawWeightPartial(request: string, input: PageSpec, registered = false): PageSpec {
  if (registered || !rawWeightRequest(request)) return input;
  const spec = structuredClone(input);
  let query = spec.queries.find(item => item.source === 'health.weight.rolling-average@1');
  if (!query) {
    query = { id: 'weight-partial', source: 'health.weight.rolling-average@1', params: { days: 7 } };
    spec.queries.push(query);
  }
  const bound = spec.components.some(component => 'query' in component && component.query === query!.id);
  const nextRow = () => Math.max(0, ...spec.components.map(component => component.placement.row)) + 1;
  if (!spec.components.some(component => component.lego === 'ui.line-chart@1' && component.query === query!.id)) {
    const row = nextRow();
    if (row <= 20) spec.components.push({ id: 'weight-partial-chart', lego: 'ui.line-chart@1', title: 'Seven-day rolling weight average',
      query: query.id, xField: 'localDate', yField: 'averageKg', unit: 'kg', placement: { row, column: 1, span: 12, mobileSpan: 12 } });
  }
  if (!spec.components.some(component => component.lego === 'ui.table@1' && component.query === query!.id)) {
    const row = nextRow();
    if (row <= 20) spec.components.push({ id: 'weight-partial-table', lego: 'ui.table@1', title: 'Rolling weight average by day',
      query: query.id, columns: [{ field: 'localDate', label: 'Date', format: 'date' }, { field: 'averageKg', label: '7-day average', format: 'number' }, { field: 'observedDays', label: 'Observed days', format: 'number' }],
      placement: { row, column: 1, span: 12, mobileSpan: 12 } });
  }
  if (!bound && !spec.components.some(component => 'query' in component && component.query === query!.id)) return input;
  try { return validatePageSpec(spec, { registered }); } catch { return input; }
}

function detectedGaps(request: string, registered = false): z.infer<typeof gapSchema>[] {
  const gaps: z.infer<typeof gapSchema>[] = [];
  if (/\b(spend|spending|finance)\b/i.test(request) && /\b(concentration|top categor(?:y|ies)|category share)\b/i.test(request))
    gaps.push({ kind: 'missing-lego', description: 'A per-currency spending concentration panel needs a separate verified backend and UI LEGO.', buildRecipeId: 'finance-concentration' });
  if (rawWeightRequest(request) && !registered)
    gaps.push({ kind: 'missing-lego', description: 'Raw daily weight observations and their renderer need a separate verified build.', buildRecipeId: 'raw-weight' });
  else if (/\b(composite|combined|consistency)\b/i.test(request) && /\b(heatmap|volatility|variability)\b/i.test(request))
    gaps.push({ kind: 'missing-lego', description: 'The weight consistency composition needs a separate verified build.', buildRecipeId: 'weight-consistency' });
  else if (/\b(volatility|variability|fluctuation)\b/i.test(request) && /\bweight\b/i.test(request))
    gaps.push({ kind: 'missing-lego', description: 'Weight volatility needs a separate verified backend LEGO.', buildRecipeId: 'weight-volatility' });
  else if (/\b(heatmap|calendar view)\b/i.test(request) && /\bweight\b/i.test(request))
    gaps.push({ kind: 'missing-lego', description: 'The weight heatmap needs a separate verified UI LEGO.', buildRecipeId: 'weight-heatmap' });
  if (/\b(sankey|pie|map|animation|reindeer)\b/i.test(request)) gaps.push({ kind: 'missing-lego', description: 'The requested visualization is not registered in the current UI LEGO catalog.' });
  if (/\b(recurring|subscription|merchant)\b/i.test(request)) gaps.push({ kind: 'missing-data', description: 'Recurring and merchant identifiers are not available in the registered monthly spending data.' });
  if (/\b(publish|public(?:ly)?|sync)\b|\bshare (?:it |this |the page |my view )?(?:with|to|externally|publicly)\b/i.test(request))
    gaps.push({ kind: 'permission-required', description: 'External publication or synchronization requires a separately reviewed capability.' });
  return gaps;
}

function validateRequestCoverage(request: string, spec: PageSpec, registered = false): void {
  const sources = new Set(spec.queries.map(query => query.source));
  const legos = new Set(spec.components.map(component => component.lego));
  const actions = new Set(spec.components.flatMap(component => component.lego === 'ui.form@1' ? [component.action] : []));
  if (/\bweight\b/i.test(request) && ![...sources].some(source => source.includes('weight'))) throw new Error('requested weight data is absent');
  if (registered && rawWeightRequest(request) && !sources.has('health.weight.daily-observations@1'))
    throw new Error('registered raw daily weight data is absent');
  if (/\b(spend|spending|finance|category)\b/i.test(request) && ![...sources].some(source => source.includes('finance'))) throw new Error('requested finance data is absent');
  if (/\btable\b/i.test(request) && !legos.has('ui.table@1')) throw new Error('requested table is absent');
  if (/\b(form|log|enter|input)\b/i.test(request) && !legos.has('ui.form@1')) throw new Error('requested input form is absent');
  if (/log.*weight|weight.*form/i.test(request) && !actions.has('health.weight.add@1')) throw new Error('requested weight action is absent');
  if (/log.*food|food.*form/i.test(request) && !actions.has('health.food.log@1')) throw new Error('requested food action is absent');
}

export function createComposerAgent(adapter: BuilderAdapter | null) {
  let busy = false;
  return async (raw: unknown, options?: { registered?: boolean }): Promise<ComposerResult> => {
    const input = requestSchema.parse(raw);
    const registered = options?.registered === true;
    const restrictedRequest = /\b(publish (?:it )?(?:for all users|to all users|for everyone)|share with all users|release for everyone)\b/i.test(input.request);
    if (restrictedRequest) return { status: 'clarify', question: 'Publishing for other users needs a separate reviewer decision. What would you like to preview for your own account?',
      pageSpec: defaultPageSpec(), gaps: [], planner: 'authority-policy', model: null,
      elapsedMs: 0, usage: null, trace: [], fallback: false };
    const unsupportedTheme = /\b(dark theme|christmas theme|reindeer)\b/i.test(input.request);
    if (unsupportedTheme) return { status: 'clarify', question: 'This theme needs a reviewed UI LEGO. Describe the colors and motion you want, then I can prepare a separate enhancement request.',
      pageSpec: defaultPageSpec(), gaps: [], planner: 'catalogue-gap', model: null,
      elapsedMs: 0, usage: null, trace: [], fallback: false };
    const broad = /\b(do whatever|whatever you think|do what you think|build me a useful health dashboard)\b/i.test(input.request);
    if (broad && !input.request.includes('User clarified:')) return { status: 'clarify', question: 'Which two areas matter most, and should I use 7 or 30 days?',
      pageSpec: defaultPageSpec(), gaps: [], planner: 'clarification-policy', model: null,
      elapsedMs: 0, usage: null, trace: [], fallback: false };
    if (busy) throw new Error('composer is busy');
    busy = true;
    const started = performance.now();
    const trace: ComposerTrace[] = [];
    let observedModel: string | null = null;
    let observedUsage: Record<string, unknown> | null = null;
    try {
      if (!adapter) { const base = deterministicPage(input.request, input.current, registered); return { status: 'preview', pageSpec: validatePageSpec(ensureRawWeightPartial(input.request, applyLayoutEdits(input.request, base, registered), registered), { registered }), gaps: detectedGaps(input.request, registered), planner: 'deterministic-fallback', model: null,
        elapsedMs: Math.round(performance.now() - started), usage: null, trace, fallback: true, failure: 'model-not-configured' }; }
      const catalogStarted = performance.now();
      const catalog = runComposerTool('catalog.list', {}, registered);
      trace.push({ kind: 'tool', name: 'catalog.list', durationMs: Math.round(performance.now() - catalogStarted), digest: digest(catalog) });
      const messages: Message[] = [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: JSON.stringify({ request: input.request, current: input.current ?? null, catalog,
          requiredPageSpecRules: { schemaVersion: 1, rootKeys: ['schemaVersion', 'title', 'queries', 'components'],
            grammar: composerGrammar,
            note: 'All objects are strict: use exactly the fields for that LEGO. Copy the reference shape and change only catalog-valid composition decisions.' },
          referencePageSpec: defaultPageSpec() }) }
      ];
      for (let turn = 0; turn < 3; turn++) {
        const generation = await adapter.generate(messages, 17 + turn);
        observedModel = generation.model; observedUsage = generation.usage;
        trace.push({ kind: 'model', name: generation.model, durationMs: generation.wallMs });
        messages.push({ role: 'assistant', content: generation.text });
        let answer: z.infer<typeof modelAnswerSchema>;
        try {
          answer = modelAnswerSchema.parse(JSON.parse(generation.text));
        } catch (error) {
          if (turn === 2) throw error;
          messages.push({ role: 'user', content: JSON.stringify({
            validationError: modelFailure(error),
            instruction: 'Repair the JSON to match this exact strict grammar. Do not explain the correction and do not invent a new catalog ID.',
            grammar: composerGrammar
          }) });
          continue;
        }
        if (answer.action === 'tool') {
          const toolStarted = performance.now();
          const output = runComposerTool(answer.tool, answer.input, registered);
          trace.push({ kind: 'tool', name: answer.tool, durationMs: Math.round(performance.now() - toolStarted), digest: digest(output) });
          messages.push({ role: 'user', content: JSON.stringify({ toolResult: output, instruction: 'Continue. Return a final PageSpec or one more justified tool call.' }) });
          continue;
        }
        const validateStarted = performance.now();
        try {
          const edited = applyLayoutEdits(input.request, validatePageSpec(answer.pageSpec, { registered }), registered);
          const partial = ensureRawWeightPartial(input.request, edited, registered);
          const pageSpec = validatePageSpec(resolveRelativeMonth(input.request, partial), { registered });
          validateRequestCoverage(input.request, pageSpec, registered);
          trace.push({ kind: 'tool', name: 'page.validate', durationMs: Math.round(performance.now() - validateStarted), digest: digest(pageSpec) });
          const gaps = answer.gaps.filter(gap => !(registered && rawWeightRequest(input.request) &&
            (gap.buildRecipeId === 'raw-weight' || /raw|weigh|unlogged date|missing day/i.test(gap.description))) && !(!rawWeightRequest(input.request) && !/registered/i.test(input.request) &&
            (gap.buildRecipeId === 'raw-weight' || /raw|individual|daily observation|unlogged date|missing day/i.test(gap.description))) && !(/\blast (?:calendar )?month\b/i.test(input.request) &&
            /(?:last|prior|previous).*month|month parameter/i.test(gap.description) && gap.kind === 'missing-data'));
          return { status: 'preview', pageSpec, gaps: [...gaps, ...detectedGaps(input.request, registered)], planner: adapter.id, model: observedModel, elapsedMs: Math.round(performance.now() - started), usage: observedUsage, trace, fallback: false };
        } catch (error) {
          if (turn === 2) throw error;
          messages.push({ role: 'user', content: JSON.stringify({
            validationError: modelFailure(error),
            instruction: 'Repair the final PageSpec using only the catalog and exact strict grammar. Return action=final JSON only.',
            grammar: composerGrammar
          }) });
        }
      }
      throw new Error('agent tool-turn limit exceeded');
    } catch (error) {
      const failure = modelFailure(error);
      const base = deterministicPage(input.request, input.current, registered);
      return { status: 'preview', pageSpec: validatePageSpec(ensureRawWeightPartial(input.request, applyLayoutEdits(input.request, base, registered), registered), { registered }), gaps: detectedGaps(input.request, registered), planner: 'deterministic-fallback', model: observedModel,
        elapsedMs: Math.round(performance.now() - started), usage: observedUsage, trace, fallback: true, failure };
    } finally { busy = false; }
  };
}

export type AdaptiveComposer = ReturnType<typeof createComposerAgent>;

export type ConversationAgent = ((request: unknown) => Promise<{ reply: string; model: string | null }>) & {
  generate?: (messages: readonly Message[], seed: number, onPartial?: (text: string) => void) => Promise<Generation>;
};

export function createConversationAgent(adapter: BuilderAdapter | null): ConversationAgent {
  const agent = async (raw: unknown) => {
    const request = z.string().trim().min(1).max(500).parse(raw);
    if (!adapter) return { reply: 'The conversational model is unavailable. Dashboard planning can still be reviewed separately.', model: null };
    const generation = await adapter.generate([
      { role: 'system', content: 'You are the Life OS conversational responder. Reply as JSON only: {"reply":"..."}. Be warm and concise. The workspace has trusted commands for journal summaries, visual previews and reviewed logging in this same conversation. This individual generation has no journal values or tool results. Never invent records or claim a change executed. If a request needs records, suggest a concrete supported question such as “How much did I spend last month?” or “What did I eat yesterday?”. Never ask for credentials.' },
      { role: 'user', content: request }
    ], 42);
    const answer = z.strictObject({ reply: z.string().trim().min(1).max(600) }).parse(JSON.parse(generation.text));
    return { reply: answer.reply, model: generation.model };
  };
  if (adapter) agent.generate = (messages: readonly Message[], seed: number, onPartial?: (text: string) => void) => adapter.generate(messages, seed, onPartial);
  return agent;
}
