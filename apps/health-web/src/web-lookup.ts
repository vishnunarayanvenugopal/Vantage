/** A public lookup. The query text is the only input sent out. A new table searches public pages, then reads one result. A food number uses the nutrition source. */
import { fieldTypeIds } from './field-types.js';

export type LookupHit = { title: string; snippet: string; url: string };

const SEARCH = 'https://search.openfoodfacts.org/search';
const MAX_GAP = 20;

const STOP = new Set([
  'how', 'many', 'much', 'what', 'whats', 'is', 'are', 'was', 'were', 'in', 'of', 'a', 'an', 'the',
  'for', 'does', 'do', 'to', 'and', 'per', 'calories', 'calorie', 'kcal', 'energy', 'grams', 'gram',
  'millilitres', 'milliliters', 'millilitre', 'milliliter', 'ml', 'mg', 'with', 'about', 'please',
  'me', 'my', 'i', 'one', 'there', 'from', 'on', 'at', 'it', 'its', 'be', 'or', 'has', 'have'
]);

type Unit = 'g' | 'ml';
type Kind = 'cup' | 'teaspoon' | 'tablespoon' | 'scoop' | 'lemon';
type Amount = { amount: number; unit: Unit; start: number; end: number };
type Span = { start: number; end: number; count: number };
type Product = {
  code?: string;
  product_name?: string;
  serving_size?: string;
  nutriments?: Record<string, unknown>;
};
type Cited = { name: string; url: string; amount: number; unit: Unit; serving: string };

const KINDS: Kind[] = ['tablespoon', 'teaspoon', 'cup', 'scoop', 'lemon'];

function kindBody(kind: Kind, counted: boolean): string {
  const word = {
    cup: 'cups?',
    teaspoon: '(?:teaspoons?|tsp)',
    tablespoon: '(?:tablespoons?|tbsp|tbs)',
    scoop: 'scoops?',
    lemon: 'lemons?'
  }[kind];
  return counted ? `(\\d+(?:\\.\\d+)?|a|an|one)\\s+${word}` : word;
}

function spansOf(text: string, kind: Kind): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(new RegExp(`\\b${kindBody(kind, true)}\\b`, 'gi'))) {
    const raw = (match[1] ?? '1').toLowerCase();
    const count = raw === 'a' || raw === 'an' || raw === 'one' ? 1 : Number(raw);
    const start = match.index ?? 0;
    spans.push({ start, end: start + match[0].length, count });
  }
  if (kind === 'lemon') return spans;
  for (const match of text.matchAll(new RegExp(`\\b${kindBody(kind, false)}\\b`, 'gi'))) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (spans.some(span => start < span.end && end > span.start)) continue;
    spans.push({ start, end, count: 1 });
  }
  return spans;
}

function kindFrom(text: string): Kind | null {
  let best: { kind: Kind; start: number } | null = null;
  for (const kind of KINDS) {
    for (const span of spansOf(text, kind)) {
      if (!best || span.start < best.start) best = { kind, start: span.start };
    }
  }
  return best?.kind ?? null;
}

function amountSpans(text: string): Amount[] {
  const found: Amount[] = [];
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*(g|grams?|ml|millilitres?|milliliters?)\b/gi)) {
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 5000) continue;
    const start = match.index ?? 0;
    found.push({
      amount,
      unit: /^g/i.test(match[2] ?? '') ? 'g' : 'ml',
      start,
      end: start + match[0].length
    });
  }
  return found;
}

function gap(left: { start: number; end: number }, right: { start: number; end: number }): number {
  if (left.end <= right.start) return right.start - left.end;
  if (right.end <= left.start) return left.start - right.end;
  return 0;
}

function amountsNear(text: string, kind: Kind): Amount[] {
  const hits: Amount[] = [];
  for (const span of spansOf(text, kind)) {
    if (span.count !== 1) continue;
    for (const amount of amountSpans(text)) {
      if (gap(span, amount) <= MAX_GAP) hits.push(amount);
    }
  }
  const unique = new Map<string, Amount>();
  for (const hit of hits) unique.set(`${hit.unit}:${hit.amount}`, hit);
  return [...unique.values()];
}

function closestAmount(text: string, kind: Kind): Amount | null {
  const hits = amountsNear(text, kind);
  return hits.length === 1 ? hits[0] ?? null : null;
}

function asMeasure(hit: Amount | null): { amount: number; unit: Unit } | null {
  return hit ? { amount: hit.amount, unit: hit.unit } : null;
}

/** The weight or volume the question asks about. A leading "100 g" is not used when the question is a cup, spoon, or scoop. */
export function publicMeasure(text: string, asked?: string): { amount: number; unit: Unit } | null {
  if (asked) {
    const wanted = kindFrom(asked);
    if (wanted) return asMeasure(closestAmount(text, wanted));
  } else {
    const inText = kindFrom(text);
    if (inText) return asMeasure(closestAmount(text, inText));
  }
  return asMeasure(amountSpans(text)[0] ?? null);
}

function userGaveAddress(query: string): boolean {
  return /https?:\/\//i.test(query) || /\bwww\.\S+/i.test(query);
}

function foodWords(query: string): string {
  return query
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(word => word.length >= 3 && !STOP.has(word) && !/^(?:teaspoons?|tsp|tablespoons?|tbsp|tbs|cups?|scoops?)$/.test(word) && !/^\d+$/.test(word))
    .slice(0, 6)
    .join(' ');
}

function servingField(kind: Kind): string {
  if (kind === 'teaspoon') return 'tsp';
  if (kind === 'tablespoon') return 'tbsp';
  if (kind === 'scoop') return 'scoop';
  return 'cup';
}

function searchUrl(query: string): string | null {
  const food = foodWords(query);
  if (food.length < 3) return null;
  const kind = kindFrom(query);
  const q = kind && kind !== 'lemon' ? `${food} serving_size:${servingField(kind)}` : food;
  const params = new URLSearchParams({
    q,
    page_size: '12',
    fields: 'code,product_name,serving_size,nutriments'
  });
  return `${SEARCH}?${params.toString()}`;
}

function productUrl(code: string): string | null {
  return /^[0-9]{5,20}$/.test(code) ? `https://world.openfoodfacts.org/product/${code}` : null;
}

function labelOf(name: string): string {
  return name.replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

function nameHas(name: string, word: string): boolean {
  const hay = name.toLowerCase();
  if (hay.includes(word)) return true;
  const stem = word.endsWith('s') ? word.slice(0, -1) : word;
  return stem.length >= 3 && hay.includes(stem);
}

function matching(query: string, products: Product[]): Product[] {
  const words = foodWords(query).split(' ').filter(Boolean);
  return products.filter(product => {
    const name = product.product_name ?? '';
    return Boolean(name) && Boolean(productUrl(String(product.code ?? ''))) && words.every(word => nameHas(name, word));
  });
}

function show(amount: number): string {
  const rounded = Math.round(amount * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function parseProducts(body: string): Product[] {
  const parsed = JSON.parse(body) as { hits?: Product[]; products?: Product[] };
  const rows = parsed.hits ?? parsed.products ?? [];
  return Array.isArray(rows) ? rows : [];
}

function citedFrom(product: Product, amount: number, unit: Unit): Cited | null {
  const url = productUrl(String(product.code ?? ''));
  const name = labelOf(product.product_name ?? '');
  if (!url || !name) return null;
  return { name, url, amount, unit, serving: labelOf(product.serving_size ?? '') };
}

function hitsFrom(rows: Cited[], snippetFor: (row: Cited) => string): LookupHit[] {
  return rows.slice(0, 5).map(row => ({
    title: row.name,
    snippet: snippetFor(row).slice(0, 280),
    url: row.url
  }));
}

function listRows(rows: Cited[], phrase: (row: Cited) => string): string {
  return rows.slice(0, 5).map(row => `${phrase(row)} Source: Open Food Facts, ${row.url}.`).join(' ');
}

function kcalOf(product: Product): number | null {
  const raw = product.nutriments?.['energy-kcal_100g'];
  const amount = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 900) return null;
  return Math.round(amount * 10) / 10;
}

function summarizeCalories(query: string, products: Product[]): { summary: string; hits: LookupHit[] } {
  const food = foodWords(query);
  const rows = matching(query, products).flatMap(product => {
    const kcal = kcalOf(product);
    return kcal == null ? [] : [citedFrom(product, kcal, 'g')].filter((row): row is Cited => row != null);
  });
  if (!rows.length) {
    return {
      summary: matching(query, products).length
        ? 'Open Food Facts did not state a calorie figure for that.'
        : 'Nothing public came back for that.',
      hits: []
    };
  }
  const asked = query.match(/(\d+(?:\.\d+)?)\s*(g|grams?)\b/i);
  const grams = asked ? Number(asked[1]) : 100;
  const unique = [...new Set(rows.map(row => row.amount))].sort((a, b) => a - b);
  const lead = unique.length === 1
    ? `${show(unique[0] ?? 0)} kcal per 100 g`
    : `${show(unique[0] ?? 0)}–${show(unique[unique.length - 1] ?? 0)} kcal per 100 g`;
  const scaled = grams !== 100
    ? ` For ${show(grams)} g, that is ${unique.map(value => show(value * grams / 100)).join('–')} kcal.`
    : '';
  const summary = `${food}: ${lead}.${scaled} ${listRows(rows, row => `${row.name}: ${show(row.amount)} kcal per 100 g.`)}`.replace(/\s+/g, ' ').trim();
  return { summary, hits: hitsFrom(rows, row => `${show(row.amount)} kcal per 100 g`) };
}

function summarizeMeasure(query: string, kind: Kind, products: Product[]): { summary: string; hits: LookupHit[] } {
  const food = foodWords(query);
  const rows = matching(query, products).flatMap(product => {
    const hit = closestAmount(product.serving_size ?? '', kind);
    if (!hit) return [];
    const row = citedFrom(product, hit.amount, hit.unit);
    return row ? [row] : [];
  });
  if (!rows.length) {
    return { summary: `Open Food Facts did not state how many g or ml are in 1 ${kind} of ${food}.`, hits: [] };
  }
  const distinct = [...new Set([...rows].sort((a, b) => a.amount - b.amount).map(row => `${show(row.amount)} ${row.unit}`))];
  const summary = distinct.length === 1
    ? listRows(rows, row => `${row.name}: 1 ${kind} is ${show(row.amount)} ${row.unit}.`)
    : `1 ${kind} of ${food} is listed as ${distinct.join(', ')}. ${rows.slice(0, 5).map(row => `${row.name}: ${show(row.amount)} ${row.unit}. Source: Open Food Facts, ${row.url}.`).join(' ')}`;
  return { summary, hits: hitsFrom(rows, row => `1 ${kind} is ${show(row.amount)} ${row.unit}`) };
}

function summarizeLemon(products: Product[], query: string): { summary: string; hits: LookupHit[] } {
  const matched = matching(query, products);
  const whole = matched.flatMap(product => {
    const hit = closestAmount(product.serving_size ?? '', 'lemon');
    if (!hit || hit.unit !== 'ml') return [];
    const row = citedFrom(product, hit.amount, 'ml');
    return row ? [row] : [];
  });
  if (whole.length) {
    const summary = listRows(whole, row => `${row.name}: 1 lemon is ${show(row.amount)} ml.`);
    return { summary, hits: hitsFrom(whole, row => `1 lemon is ${show(row.amount)} ml`) };
  }
  const labelled = matched.flatMap(product => {
    const hit = amountSpans(product.serving_size ?? '').find(amount => amount.unit === 'ml');
    if (!hit) return [];
    const row = citedFrom(product, hit.amount, 'ml');
    return row ? [row] : [];
  });
  if (!labelled.length) {
    return { summary: 'Open Food Facts did not state how many ml of juice are in one lemon.', hits: [] };
  }
  const summary = `${listRows(labelled, row => `${row.name}: labelled serving ${row.serving || `${show(row.amount)} ml`}.`)} No serving was labelled as the juice of a whole lemon.`;
  return { summary, hits: hitsFrom(labelled, row => `labelled serving ${show(row.amount)} ml`) };
}

function summarize(query: string, products: Product[]): { summary: string; hits: LookupHit[] } {
  const kind = kindFrom(query);
  if (kind === 'lemon') return summarizeLemon(products, query);
  if (kind) return summarizeMeasure(query, kind, products);
  return summarizeCalories(query, products);
}

export async function lookupNutrition(query: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<{ summary: string; data: LookupHit[] }> {
  const q = query.trim().slice(0, 200);
  if (q.length < 2) return { summary: 'Say what to look up.', data: [] };
  if (userGaveAddress(q)) return { summary: 'I do not open an address you type.', data: [] };
  const target = searchUrl(q);
  if (!target) return { summary: 'Say what to look up.', data: [] };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetchImpl(target, {
      signal: controller.signal,
      headers: { 'user-agent': 'LifeOS/1.0 (nutrition lookup)', accept: 'application/json' }
    });
    if (response.status !== 200) return { summary: 'The lookup did not answer.', data: [] };
    const body = (await response.text()).slice(0, 500_000);
    if (!body.trim().startsWith('{')) return { summary: 'The lookup did not answer.', data: [] };
    let products: Product[] = [];
    try {
      products = parseProducts(body);
    } catch {
      return { summary: 'The lookup did not answer.', data: [] };
    }
    const built = summarize(q, products);
    return { summary: built.summary, data: built.hits };
  } catch {
    return { summary: 'The lookup did not answer.', data: [] };
  } finally {
    clearTimeout(timer);
  }
}

const detailSteps = ['sum', 'average', 'latest', 'count', 'min', 'max', 'share', 'running', 'change', 'moving', 'streak'] as const;
const drawWords = ['line', 'table', 'bars', 'calendar', 'number'] as const;
const fieldTypeSet = new Set<string>(fieldTypeIds);

export type TrackerFieldBrief = { name: string; type: string; source: string };
export type TrackerSample = { field: string; value: string; source: string };
export type PublicTracker = {
  summary: string;
  data: LookupHit[];
  shape: TrackerFieldBrief[];
  sample: TrackerSample[];
  dashboard: string[];
  details: string[];
  dropped: string[];
};

function macro(product: Product, key: string): number | null {
  const raw = product.nutriments?.[key];
  const amount = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(amount) || amount < 0) return null;
  return Math.round(amount * 10) / 10;
}

export type PublishedFoodBasis = {
  basisAmount: 100;
  unit: 'g';
  product: string;
  nutrients: { energyKcal: number; proteinG: number; fatG: number; carbsG: number; fiberG?: number };
};

/** Published nutrients per 100 g. A missing macro means that product is not used. More than one complete product is not a match. */
export async function publishedFoodBasis(name: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<PublishedFoodBasis | { several: string[] } | null> {
  const target = searchUrl(name);
  if (!target) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetchImpl(target, { signal: controller.signal, headers: { 'user-agent': 'LifeOS/1.0 (nutrition lookup)', accept: 'application/json' } });
    if (response.status !== 200) return null;
    const body = (await response.text()).slice(0, 500_000);
    if (!body.trim().startsWith('{')) return null;
    const found: PublishedFoodBasis[] = [];
    for (const product of matching(name, parseProducts(body))) {
      const energyKcal = macro(product, 'energy-kcal_100g');
      const proteinG = macro(product, 'proteins_100g');
      const fatG = macro(product, 'fat_100g');
      const carbsG = macro(product, 'carbohydrates_100g');
      if (energyKcal == null || proteinG == null || fatG == null || carbsG == null) continue;
      if (energyKcal <= 0 || energyKcal > 900) continue;
      const fiberG = macro(product, 'fiber_100g');
      const productName = labelOf(product.product_name ?? name);
      found.push({
        basisAmount: 100,
        unit: 'g',
        product: productName,
        nutrients: { energyKcal, proteinG, fatG, carbsG, ...(fiberG == null ? {} : { fiberG }) }
      });
    }
    const first = found[0];
    if (!first) return null;
    if (found.length > 1) return { several: found.map(item => item.product).slice(0, 6) };
    return first;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Read a public page that describes a tracker. Sample values are examples, not rows. */
export function readTrackerPage(text: string, source: string): Omit<PublicTracker, 'data'> {
  const shape: TrackerFieldBrief[] = [];
  const dropped: string[] = [];
  for (const match of text.matchAll(/\b([A-Za-z][A-Za-z0-9_]{0,40})\s*\(([^)]+)\)/g)) {
    const name = match[1]!.toLowerCase();
    const type = match[2]!.trim().toLowerCase();
    if (fieldTypeSet.has(type)) shape.push({ name, type, source });
    else if (!/^\d/.test(type)) dropped.push(`${name} (${type})`);
  }
  const sample: TrackerSample[] = [];
  const sampleText = text.split(/sample\s*:/i)[1] ?? '';
  for (const match of sampleText.matchAll(/\b([A-Za-z][A-Za-z0-9_]{0,40})\s*=\s*([^,.;]+)/g)) {
    sample.push({ field: match[1]!.toLowerCase(), value: match[2]!.trim(), source });
  }
  const dashboard = drawWords.filter(draw => new RegExp(`\\b${draw}\\b`, 'i').test(text));
  const details = detailSteps.filter(step => new RegExp(`\\b${step}\\b`, 'i').test(text));
  const summary = shape.length
    ? `${source}. Fields: ${shape.map(field => `${field.name} (${field.type})`).join(', ')}. ${dropped.length ? `Left out: ${dropped.join(', ')}. ` : ''}Sample values are examples, not rows to save. Dashboard: ${dashboard.join(', ') || 'none listed'}. Details: ${details.join(', ') || 'none listed'}.`
    : `${source} did not list tracker fields. ${text.replace(/\s+/g, ' ').trim().slice(0, 400)}`;
  return { summary, shape, sample, dashboard: [...dashboard], details: [...details], dropped };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

export function htmlToText(html: string): string {
  return decodeEntities(html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** A public https address. A private host, a credential, or a typed file address is refused. */
export function publicHttps(raw: string): string | null {
  let parsed: URL;
  try { parsed = new URL(raw); }
  catch { return null; }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return null;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const parts = ipv4.slice(1).map(Number);
    if (parts.some(part => part > 255)) return null;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168) || a! >= 224) return null;
  }
  if (host.includes(':') && (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80'))) return null;
  parsed.hash = '';
  parsed.hostname = host;
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) parsed.pathname = parsed.pathname.slice(0, -1);
  return parsed.toString();
}

/** Titles, short text, and addresses from a search page. The model chooses which address to read. */
export function readSearchResults(html: string): LookupHit[] {
  const hits: LookupHit[] = [];
  for (const block of html.split('class="result__a"').slice(1)) {
    if (hits.length >= 5) break;
    const href = decodeEntities(block.match(/href="([^"]+)"/)?.[1] ?? '');
    const encoded = href.match(/[?&]uddg=([^&]+)/)?.[1] ?? '';
    let url = '';
    try { url = decodeURIComponent(encoded); }
    catch { url = ''; }
    const safe = publicHttps(url);
    const title = htmlToText((block.split('</a>')[0] ?? '').replace(/^[^>]*>/, ''));
    const snippet = htmlToText(block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? '');
    if (!title || !safe) continue;
    hits.push({ title: title.slice(0, 180), snippet: snippet.slice(0, 400), url: safe });
  }
  return hits;
}

const emptyTracker = (summary: string): PublicTracker => ({ summary, data: [], shape: [], sample: [], dashboard: [], details: [], dropped: [] });

export async function lookupPublic(query: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<PublicTracker> {
  const q = query.trim().slice(0, 200);
  if (q.length < 2) return emptyTracker('Say what to look up.');
  if (userGaveAddress(q)) return emptyTracker('I do not open an address you type.');
  const search = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const found = await fetchImpl(search, { signal: controller.signal, headers: { 'user-agent': 'LifeOS/1.0 (tracker lookup)', accept: 'text/html' } });
    if (found.status !== 200) return emptyTracker('The lookup did not answer.');
    const html = (await found.text()).slice(0, 500_000);
    const hits = readSearchResults(html);
    if (!hits.length) return emptyTracker('Nothing public came back for that.');
    const summary = [
      'Search results. These pages are not a finished table. Call web.read on one address before you propose fields. If they do not say what to record, how to draw it, or what to calculate, say so and ask. Sample values are examples, not rows.',
      ...hits.map((hit, index) => `${index + 1}. ${hit.title} — ${hit.snippet} — ${hit.url}`)
    ].join('\n');
    return { ...emptyTracker(summary), data: hits };
  } catch {
    return emptyTracker('The lookup did not answer.');
  } finally {
    clearTimeout(timer);
  }
}

/** Read one public https page. The caller only passes an address that search just returned. */
export async function readPublic(url: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<PublicTracker> {
  let current = publicHttps(url);
  if (!current) return emptyTracker('I only read a public https page.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    for (let hop = 0; hop < 3; hop += 1) {
      const page: Response = await fetchImpl(current, { signal: controller.signal, redirect: 'manual', headers: { 'user-agent': 'LifeOS/1.0 (tracker lookup)', accept: 'text/html, text/plain' } });
      if (page.status >= 300 && page.status < 400) {
        const next: string | null = page.headers.get('location');
        current = next ? publicHttps(new URL(next, current).toString()) : null;
        if (!current) return emptyTracker('The page pointed at an address I do not open.');
        continue;
      }
      if (page.status !== 200) return emptyTracker('The page did not answer.');
      const type = page.headers.get('content-type') ?? '';
      if (type && !/text\/html|text\/plain|application\/xhtml/i.test(type)) return emptyTracker('That page is not text.');
      const raw = (await page.text()).slice(0, 200_000);
      const text = htmlToText(raw).slice(0, 1800);
      if (!text) return emptyTracker('The page did not include readable text. Use the lookup snippets, or ask what to record.');
      const brief = readTrackerPage(text, current);
      const summary = [
        text,
        `Address: ${current}`,
        brief.shape.length ? `Fields written on the page: ${brief.shape.map(field => `${field.name} (${field.type})`).join(', ')}.` : 'The page did not write fields as name (type). Propose fields from the text, using only supported field types.',
        brief.dropped.length ? `Left out: ${brief.dropped.join(', ')}.` : '',
        `Supported field types: ${fieldTypeIds.join(', ')}.`,
        `Drawings: ${drawWords.join(', ')}. Calculations: ${detailSteps.join(', ')}.`,
        'Sample values are examples, not rows. If the text does not say what to record, say so and ask.'
      ].filter(Boolean).join('\n');
      return { ...brief, summary, data: [{ title: current, snippet: text.slice(0, 280), url: current }] };
    }
    return emptyTracker('The page did not answer.');
  } catch {
    return emptyTracker('The page did not answer.');
  } finally {
    clearTimeout(timer);
  }
}
