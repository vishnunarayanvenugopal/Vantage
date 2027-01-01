import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { z } from 'zod';
import { readTableSettings, saveTableSettings, settingsConnector, type SettingsConnector } from './table-settings.js';
import { notifySyncedTableEntry } from './reminder-notifications.js';
import { listTrackers, reviseTracker, saveEntry, saveTracker, trackerContract, trackerField } from './trackers.js';
import { utcInstantForWallClock } from './zoned-instant.js';

/**
 * Generic optional connector sync engine.
 * Code knows shapes ({ source, metricKey, onDate, value, unit, retryKey });
 * stored table_settings.connectors knows which table & field each metric maps to.
 */

const here = dirname(fileURLToPath(import.meta.url));

export const connectorSampleSchema = z.strictObject({
  source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  metricKey: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,59}$/),
  onDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  atTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  value: z.number().finite(),
  unit: z.string().trim().max(24).optional(),
  timeZone: z.string().trim().min(1).max(64).default('UTC'),
  retryKey: z.string().trim().min(1).max(160)
});
export type ConnectorSample = z.infer<typeof connectorSampleSchema>;

export const connectorSyncRequestSchema = z.strictObject({
  samples: z.array(connectorSampleSchema).min(1).max(200)
});

export const connectorMappingRequestSchema = z.strictObject({
  table: z.string().trim().min(1).max(40),
  connector: settingsConnector
});

export const connectorMappingDeleteSchema = z.strictObject({
  table: z.string().trim().min(1).max(40),
  source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  metricKey: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,59}$/),
  field: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/)
});

export const connectorShortcutBatchSchema = z.object({
  source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).default('apple-health'),
  onDate: z.string().trim().max(40).optional(),
  atTime: z.string().trim().max(40).optional(),
  timeZone: z.string().trim().min(1).max(64).default('Asia/Kolkata'),
  coordinates: z.union([z.string(), z.number(), z.null()]).optional(),
  latitude: z.union([z.number(), z.string(), z.null()]).optional(),
  longitude: z.union([z.number(), z.string(), z.null()]).optional(),
  accuracyMeters: z.union([z.number(), z.string(), z.null()]).optional(),
  triggerContext: z.string().trim().max(80).optional(),
  capturedText: z.string().trim().max(1000).optional(),
  notifyOnDevice: z.union([z.boolean(), z.number(), z.string()]).optional(),
  metrics: z.record(z.string(), z.unknown()).optional(),
  data: z.record(z.string(), z.unknown()).optional()
});

function normalizeShortcutDate(raw: string | undefined, timeZone: string): string {
  if (raw) {
    const m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(raw);
    if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
  }
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function normalizeShortcutTime(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase();
  const m = /(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/.exec(clean);
  if (!m) return undefined;
  let hh = Number(m[1]);
  const mm = Number(m[2]);
  const mer = m[3];
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || mm > 59) return undefined;
  if (mer === 'pm' && hh < 12) hh += 12;
  if (mer === 'am' && hh === 12) hh = 0;
  if (hh > 23) return undefined;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function parseShortcutCoordinates(
  body: z.infer<typeof connectorShortcutBatchSchema>
): { latitude: number; longitude: number; accuracyMeters?: number } | null {
  let lat: number | null = null;
  let lon: number | null = null;

  if (typeof body.coordinates === 'string' && body.coordinates.includes(',')) {
    const [rawLat, rawLon] = body.coordinates.split(',', 2);
    lat = parseLooseNumber(rawLat);
    lon = parseLooseNumber(rawLon);
  }
  if (lat === null || lon === null) {
    lat = parseLooseNumber(body.latitude);
    lon = parseLooseNumber(body.longitude);
  }
  if (
    lat === null ||
    lon === null ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180 ||
    (Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001)
  ) {
    return null;
  }
  const acc = parseLooseNumber(body.accuracyMeters);
  return {
    latitude: lat,
    longitude: lon,
    ...(acc !== null && acc > 0 ? { accuracyMeters: acc } : {})
  };
}

function parseLooseNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned) return null;
  const match = /^-?\d+(?:\.\d+)?/.exec(cleaned);
  if (!match) return null;
  const num = Number(match[0]);
  return Number.isFinite(num) ? num : null;
}

/**
 * Normalizes a flat Shortcut dictionary ({ onDate, atTime, timeZone, metrics: { key: value } })
 * OR a raw Health Auto Export JSON webhook ({ data: { metrics: [...] } }) into generic ConnectorSample[].
 */
export function parseShortcutMetricPayload(
  body: z.infer<typeof connectorShortcutBatchSchema>
): ConnectorSample[] {
  const source = body.source || 'apple-health';
  const timeZone = body.timeZone || 'Asia/Kolkata';

  // Direct raw Health Auto Export webhook support ({ data: { metrics: [...] } })
  if (body.data && Array.isArray((body.data as Record<string, unknown>).metrics)) {
    return parseConnectorExportPayload(source, 'json', JSON.stringify({ data: body.data }), timeZone);
  }

  const catalog = readConnectorCatalog();
  const aliases = catalog.externalAliases ?? {};
  const onDate = normalizeShortcutDate(body.onDate, timeZone);
  const atTime = normalizeShortcutTime(body.atTime);
  const rawMetrics = body.metrics ?? {};

  const parsedMap = new Map<string, number>();
  for (const [rawKey, rawVal] of Object.entries(rawMetrics)) {
    const key = resolveMetricKey(rawKey, aliases);
    const val = parseLooseNumber(rawVal);
    if (!key || val === null || val <= 0) continue;
    parsedMap.set(key, Math.round(val * 100) / 100);
  }

  const samples: ConnectorSample[] = [];
  for (const [metricKey, value] of parsedMap.entries()) {
    samples.push({
      source,
      metricKey,
      onDate,
      ...(atTime ? { atTime } : {}),
      value,
      timeZone,
      retryKey: `${source}:${metricKey}:${onDate}`
    });
  }
  return enrichSamplesFromCatalog(samples);
}

export const connectorExportImportSchema = z.strictObject({
  source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  format: z.enum(['json', 'csv']).default('json'),
  payload: z.string().min(2).max(1_000_000),
  timeZone: z.string().trim().min(1).max(64).default('UTC')
});

type DerivedMetricSpec =
  | {
      source: string;
      outputKey: string;
      unit?: string;
      kind: 'sum';
      inputs: string[];
    }
  | {
      source: string;
      outputKey: string;
      unit?: string;
      kind: 'weighted_score';
      components: Array<{
        inputKey: string;
        floor?: number;
        target: number;
        ceiling?: number;
        direction: 'higher_better' | 'lower_better';
        share: number;
      }>;
    };

type DefaultBindingSpec = {
  source: string;
  metricKey: string;
  matchTableNames: string[];
  matchFieldNames: string[];
  fallbackTable?: string;
  fallbackField?: string;
  aggregate: 'sum' | 'latest';
};

type FallbackTableSpec = {
  name: string;
  timeField: string;
  fields: Array<{
    name: string;
    label: string;
    type: string;
    unit?: string;
    required?: boolean;
  }>;
};

type ConnectorCatalogDoc = {
  version: number;
  disclaimer: string;
  externalAliases?: Record<string, string>;
  derivedMetrics?: DerivedMetricSpec[];
  fallbackTables?: Record<string, FallbackTableSpec>;
  defaultBindings?: DefaultBindingSpec[];
  sources: Array<{
    id: string;
    label: string;
    platform: string;
    badge?: string;
    description?: string;
    metrics: Array<{ key: string; label: string; unit: string; aggregate: 'sum' | 'latest' }>;
  }>;
};

export function enrichSamplesFromCatalog(samples: readonly ConnectorSample[]): ConnectorSample[] {
  if (!samples.length) return [];
  const catalog = readConnectorCatalog();
  const specs = catalog.derivedMetrics ?? [];
  if (!specs.length) return [...samples];

  const out: ConnectorSample[] = [...samples];
  const bySourceDay = new Map<string, Map<string, ConnectorSample>>();
  for (const s of samples) {
    const k = `${s.source}|${s.onDate}`;
    const m = bySourceDay.get(k) ?? new Map<string, ConnectorSample>();
    m.set(s.metricKey, s);
    bySourceDay.set(k, m);
  }

  for (const [k, dayMap] of bySourceDay.entries()) {
    const [source, onDate] = k.split('|');
    if (!source || !onDate) continue;
    const anchor = [...dayMap.values()][0];
    if (!anchor) continue;

    for (const spec of specs) {
      if (spec.source !== source || dayMap.has(spec.outputKey)) continue;
      if (spec.kind === 'sum') {
        if (!spec.inputs.every((inp) => dayMap.has(inp))) continue;
        const total = spec.inputs.reduce((acc, inp) => acc + (dayMap.get(inp)?.value ?? 0), 0);
        if (!Number.isFinite(total) || total <= 0) continue;
        const derived: ConnectorSample = {
          source,
          metricKey: spec.outputKey,
          onDate,
          ...(anchor.atTime ? { atTime: anchor.atTime } : {}),
          value: Math.round(total * 100) / 100,
          ...(spec.unit ? { unit: spec.unit } : {}),
          timeZone: anchor.timeZone,
          retryKey: `${source}:${spec.outputKey}:${onDate}`
        };
        dayMap.set(spec.outputKey, derived);
        out.push(derived);
      } else if (spec.kind === 'weighted_score') {
        let weightedSum = 0;
        let totalShare = 0;
        for (const comp of spec.components) {
          const item = dayMap.get(comp.inputKey);
          if (!item || !Number.isFinite(item.value) || comp.share <= 0) continue;
          let ratio = 0;
          if (comp.direction === 'higher_better') {
            const floor = comp.floor ?? 0;
            const span = Math.max(0.001, comp.target - floor);
            ratio = Math.min(1, Math.max(0, (item.value - floor) / span));
          } else {
            const ceiling = comp.ceiling ?? comp.target * 1.5;
            const span = Math.max(0.001, ceiling - comp.target);
            ratio = Math.min(1, Math.max(0, (ceiling - item.value) / span));
          }
          weightedSum += ratio * comp.share;
          totalShare += comp.share;
        }
        if (totalShare <= 0) continue;
        const score = Math.max(1, Math.min(100, Math.round((weightedSum / totalShare) * 100)));
        const derived: ConnectorSample = {
          source,
          metricKey: spec.outputKey,
          onDate,
          ...(anchor.atTime ? { atTime: anchor.atTime } : {}),
          value: score,
          ...(spec.unit ? { unit: spec.unit } : {}),
          timeZone: anchor.timeZone,
          retryKey: `${source}:${spec.outputKey}:${onDate}`
        };
        dayMap.set(spec.outputKey, derived);
        out.push(derived);
      }
    }
  }
  return out;
}

export function readConnectorCatalog(): ConnectorCatalogDoc {
  return JSON.parse(readFileSync(join(here, 'connector-catalog.json'), 'utf8')) as ConnectorCatalogDoc;
}

function normalizeKeyToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function resolveMetricKey(rawKey: string, aliases: Record<string, string>): string | null {
  const token = normalizeKeyToken(rawKey);
  if (!token) return null;
  const compact = token.replace(/_/g, '');
  const mapped = aliases[token] ?? aliases[compact] ?? token;
  return /^[a-z0-9][a-z0-9_.-]{0,59}$/.test(mapped) ? mapped : null;
}

function extractIsoDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const direct = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (direct) return direct[1]!;
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

/**
 * Normalizes exported device/ecosystem JSON or CSV records into generic ConnectorSample[].
 * Supports:
 *  - { samples: [{ metricKey, onDate, value, unit? }] }
 *  - { data: { metrics: [{ name, units?, data: [{ date, qty }] }] } } (Health Auto Export shape)
 *  - [{ metricKey|metric|name, onDate|date, value|qty, unit? }]
 *  - CSV with header row containing date/onDate, metric/metricKey/name, and value/qty
 */
export function parseConnectorExportPayload(
  source: string,
  format: 'json' | 'csv',
  payload: string,
  timeZone = 'UTC'
): ConnectorSample[] {
  const catalog = readConnectorCatalog();
  const aliases = catalog.externalAliases ?? {};
  const sourceDef = catalog.sources.find((s) => s.id === source);
  const aggregateByKey = new Map<string, 'sum' | 'latest'>(
    (sourceDef?.metrics ?? []).map((m) => [m.key, m.aggregate])
  );

  type Bucket = { value: number; unit?: string; agg: 'sum' | 'latest' };
  const buckets = new Map<string, Bucket>();

  const ingest = (rawMetric: string, rawDate: unknown, rawValue: unknown, rawUnit?: unknown) => {
    const metricKey = resolveMetricKey(rawMetric, aliases);
    const onDate = extractIsoDate(rawDate);
    const num = typeof rawValue === 'number' ? rawValue : Number(String(rawValue ?? '').trim());
    if (!metricKey || !onDate || !Number.isFinite(num)) return;
    const agg = aggregateByKey.get(metricKey) ?? 'latest';
    const bKey = `${metricKey}|${onDate}`;
    const prev = buckets.get(bKey);
    const unit = typeof rawUnit === 'string' && rawUnit.trim() ? rawUnit.trim().slice(0, 24) : undefined;
    if (!prev) {
      buckets.set(bKey, { value: num, ...(unit ? { unit } : {}), agg });
    } else if (agg === 'sum') {
      prev.value = Math.round((prev.value + num) * 100) / 100;
    } else {
      prev.value = num;
      if (unit) prev.unit = unit;
    }
  };

  if (format === 'csv') {
    const lines = payload
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) throw new Error('CSV needs a header row and at least one data row.');
    const headers = lines[0]!.split(',').map((h) => normalizeKeyToken(h.replace(/^"|"$/g, '')));
    const dateIdx = headers.findIndex((h) => ['on_date', 'ondate', 'date', 'day', 'timestamp', 'start_time'].includes(h));
    const metricIdx = headers.findIndex((h) => ['metric_key', 'metrickey', 'metric', 'type', 'name', 'record_type'].includes(h));
    const valIdx = headers.findIndex((h) => ['value', 'qty', 'amount', 'count', 'reading'].includes(h));
    const unitIdx = headers.findIndex((h) => ['unit', 'units'].includes(h));
    if (dateIdx < 0 || metricIdx < 0 || valIdx < 0) {
      throw new Error('CSV header must include date, metric (or metricKey), and value columns.');
    }
    for (let i = 1; i < lines.length; i += 1) {
      const cols = lines[i]!.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
      ingest(cols[metricIdx] ?? '', cols[dateIdx], cols[valIdx], unitIdx >= 0 ? cols[unitIdx] : undefined);
    }
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw new Error('Invalid JSON export payload.');
    }
    const root = parsed as Record<string, unknown>;
    const autoMetrics = (root?.data as Record<string, unknown> | undefined)?.metrics;
    if (Array.isArray(autoMetrics)) {
      for (const m of autoMetrics) {
        if (!m || typeof m !== 'object') continue;
        const mObj = m as Record<string, unknown>;
        const metricName = String(mObj.name ?? mObj.metricKey ?? '');
        const unit = mObj.units ?? mObj.unit;
        const points = Array.isArray(mObj.data) ? mObj.data : [];
        for (const pt of points) {
          if (!pt || typeof pt !== 'object') continue;
          const pObj = pt as Record<string, unknown>;
          const val = pObj.qty ?? pObj.value ?? pObj.Avg ?? pObj.sum;
          ingest(metricName, pObj.date ?? pObj.onDate ?? pObj.startDate, val, unit);
        }
      }
    } else {
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(root?.samples)
          ? root.samples
          : Array.isArray(root?.records)
            ? root.records
            : null;
      if (!list) {
        throw new Error('JSON must be an array of samples, { samples: [...] }, or Health Auto Export { data: { metrics: [...] } }.');
      }
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const metricName = String(obj.metricKey ?? obj.metric ?? obj.name ?? obj.type ?? '');
        const onDate = obj.onDate ?? obj.date ?? obj.startTime ?? obj.timestamp;
        const val = obj.value ?? obj.qty ?? obj.amount;
        ingest(metricName, onDate, val, obj.unit ?? obj.units);
      }
    }
  }

  const samples: ConnectorSample[] = [];
  for (const [bKey, bucket] of buckets.entries()) {
    const [metricKey, onDate] = bKey.split('|');
    if (!metricKey || !onDate) continue;
    samples.push({
      source,
      metricKey,
      onDate,
      value: Math.round(bucket.value * 100) / 100,
      ...(bucket.unit ? { unit: bucket.unit } : {}),
      timeZone,
      retryKey: `${source}:${metricKey}:${onDate}`
    });
  }

  if (samples.length === 0) {
    throw new Error('No valid numeric samples found in the import payload.');
  }
  return enrichSamplesFromCatalog(samples).slice(0, 200);
}

export async function listConnectorMappings(pool: Pool, workspace: string, owner: string) {
  const trackers = await listTrackers(pool, workspace, owner);
  const mappings: Array<{ table: string; trackerId: string; connector: SettingsConnector }> = [];
  for (const tracker of trackers) {
    const settings = await readTableSettings(pool, workspace, owner, tracker.id);
    for (const connector of settings.connectors ?? []) {
      mappings.push({ table: tracker.name, trackerId: tracker.id, connector });
    }
  }
  return mappings;
}

export async function saveConnectorMapping(
  pool: Pool,
  workspace: string,
  owner: string,
  tableName: string,
  connector: SettingsConnector
) {
  const trackers = await listTrackers(pool, workspace, owner);
  const tracker = trackers.find((t) => t.name.toLowerCase() === tableName.toLowerCase());
  if (!tracker) throw new Error(`No table named "${tableName}"`);
  const fieldExists = tracker.fields.some((f) => f.name === connector.field);
  if (!fieldExists) throw new Error(`Field "${connector.field}" does not exist on "${tracker.name}"`);

  const current = await readTableSettings(pool, workspace, owner, tracker.id);
  const existing = current.connectors ?? [];
  const filtered = existing.filter((c) => !(c.source === connector.source && c.metricKey === connector.metricKey && c.field === connector.field));
  const next = {
    ...current,
    connectors: [...filtered, { ...connector, approvedAt: connector.approvedAt ?? new Date().toISOString() }]
  };
  await saveTableSettings(pool, workspace, owner, tracker.id, next);
  return { table: tracker.name, connector };
}

export async function removeConnectorMapping(
  pool: Pool,
  workspace: string,
  owner: string,
  tableName: string,
  source: string,
  metricKey: string,
  field: string
) {
  const trackers = await listTrackers(pool, workspace, owner);
  const tracker = trackers.find((t) => t.name.toLowerCase() === tableName.toLowerCase());
  if (!tracker) throw new Error(`No table named "${tableName}"`);

  const current = await readTableSettings(pool, workspace, owner, tracker.id);
  const existing = current.connectors ?? [];
  const filtered = existing.filter(
    (c) => !(c.source === source && c.metricKey === metricKey && c.field === field)
  );
  await saveTableSettings(pool, workspace, owner, tracker.id, {
    ...current,
    connectors: filtered
  });
  return { removed: existing.length - filtered.length };
}

function localClockInZone(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(new Date());
    const hh = parts.find((p) => p.type === 'hour')?.value ?? '12';
    const mm = parts.find((p) => p.type === 'minute')?.value ?? '00';
    return `${hh === '24' ? '00' : hh}:${mm}`;
  } catch {
    return new Date().toISOString().slice(11, 16);
  }
}

async function ensureDefaultConnectorMappings(
  pool: Pool,
  workspace: string,
  owner: string,
  samples: readonly ConnectorSample[]
): Promise<void> {
  const catalog = readConnectorCatalog();
  const bindings = catalog.defaultBindings ?? [];
  const fallbackTables = catalog.fallbackTables ?? {};
  if (!bindings.length) return;

  let trackers = await listTrackers(pool, workspace, owner);
  const mappedKeys = new Set<string>();
  for (const tracker of trackers) {
    const settings = await readTableSettings(pool, workspace, owner, tracker.id);
    for (const c of settings.connectors ?? []) {
      if (c.enabled) mappedKeys.add(`${c.source}:${c.metricKey}`);
    }
  }

  for (const sample of samples) {
    const key = `${sample.source}:${sample.metricKey}`;
    if (mappedKeys.has(key)) continue;
    const rule = bindings.find((b) => b.source === sample.source && b.metricKey === sample.metricKey);
    if (!rule) continue;

    let targetTracker = trackers.find((t) =>
      rule.matchTableNames.some((n) => n.toLowerCase() === t.name.toLowerCase())
    );
    let targetField = targetTracker?.fields.find((f) =>
      rule.matchFieldNames.some((fn) => fn.toLowerCase() === f.name.toLowerCase())
    )?.name;

    if ((!targetTracker || !targetField) && rule.fallbackTable && rule.fallbackField) {
      const fbSpec = fallbackTables[rule.fallbackTable];
      if (fbSpec) {
        let fbTracker = trackers.find((t) => t.name.toLowerCase() === fbSpec.name.toLowerCase());
        if (!fbTracker) {
          const parsedContract = trackerContract.parse(fbSpec);
          await saveTracker(pool, workspace, owner, parsedContract);
          trackers = await listTrackers(pool, workspace, owner);
          fbTracker = trackers.find((t) => t.name.toLowerCase() === fbSpec.name.toLowerCase());
        } else if (!fbTracker.fields.some((f) => f.name === rule.fallbackField)) {
          const fieldSpec = fbSpec.fields.find((f) => f.name === rule.fallbackField);
          if (fieldSpec) {
            await reviseTracker(pool, workspace, owner, fbTracker.name, { add: trackerField.parse(fieldSpec) });
            trackers = await listTrackers(pool, workspace, owner);
            fbTracker = trackers.find((t) => t.name.toLowerCase() === fbSpec.name.toLowerCase());
          }
        }
        if (fbTracker && fbTracker.fields.some((f) => f.name === rule.fallbackField)) {
          targetTracker = fbTracker;
          targetField = rule.fallbackField;
        }
      }
    }

    if (targetTracker && targetField) {
      await saveConnectorMapping(pool, workspace, owner, targetTracker.name, {
        source: sample.source,
        metricKey: sample.metricKey,
        field: targetField,
        aggregate: rule.aggregate,
        enabled: true,
        approvedAt: new Date().toISOString()
      });
      mappedKeys.add(key);
    }
  }
}

export async function syncConnectorSamples(
  pool: Pool,
  workspace: string,
  owner: string,
  rawSamples: readonly ConnectorSample[],
  options?: { autoProvision?: boolean }
): Promise<{ synced: number; updated: number; skipped: number; readinessScore?: number }> {
  const samples = enrichSamplesFromCatalog(rawSamples);
  if (options?.autoProvision) {
    await ensureDefaultConnectorMappings(pool, workspace, owner, samples);
  }

  const trackers = await listTrackers(pool, workspace, owner);
  const byKey = new Map<string, Array<{ tracker: (typeof trackers)[number]; connector: SettingsConnector }>>();

  for (const tracker of trackers) {
    const settings = await readTableSettings(pool, workspace, owner, tracker.id);
    for (const connector of settings.connectors ?? []) {
      if (!connector.enabled) continue;
      const key = `${connector.source}:${connector.metricKey}`;
      const list = byKey.get(key) ?? [];
      list.push({ tracker, connector });
      byKey.set(key, list);
    }
  }

  let synced = 0;
  let updated = 0;
  let skipped = 0;
  const affectedTrackers = new Map<string, { entryId: string; source: string }>();

  type PendingRowGroup = {
    tracker: (typeof trackers)[number];
    source: string;
    onDate: string;
    atTime?: string;
    timeZone: string;
    rowRetryKey: string;
    legacyRetryKeys: string[];
    fieldValues: Record<string, number>;
    sampleCount: number;
  };
  const groupedRows = new Map<string, PendingRowGroup>();

  for (const sample of samples) {
    const targets = byKey.get(`${sample.source}:${sample.metricKey}`);
    if (!targets || targets.length === 0) {
      skipped += 1;
      continue;
    }
    for (const { tracker, connector } of targets) {
      const marker = `:${sample.metricKey}:`;
      const rowRetryKey = sample.retryKey.includes(marker)
        ? sample.retryKey.replace(marker, `:${tracker.id}:`)
        : `${sample.source}:${tracker.id}:${sample.onDate}`;
      const existingGroup = groupedRows.get(rowRetryKey);
      if (existingGroup) {
        existingGroup.fieldValues[connector.field] = sample.value;
        existingGroup.legacyRetryKeys.push(sample.retryKey);
        if (!existingGroup.atTime && sample.atTime) existingGroup.atTime = sample.atTime;
        existingGroup.sampleCount += 1;
      } else {
        groupedRows.set(rowRetryKey, {
          tracker,
          source: sample.source,
          onDate: sample.onDate,
          ...(sample.atTime ? { atTime: sample.atTime } : {}),
          timeZone: sample.timeZone,
          rowRetryKey,
          legacyRetryKeys: [sample.retryKey],
          fieldValues: { [connector.field]: sample.value },
          sampleCount: 1
        });
      }
    }
  }

  for (const group of groupedRows.values()) {
    const { tracker } = group;
    const clockField = tracker.fields.find((f) => f.type === 'time');
    const clockValue = clockField ? (group.atTime ?? localClockInZone(group.timeZone)) : undefined;
    const values: Record<string, unknown> = {
      [tracker.timeField]: group.onDate,
      ...(clockField && clockValue ? { [clockField.name]: clockValue } : {}),
      ...group.fieldValues
    };
    const candidateKeys = [group.rowRetryKey, ...group.legacyRetryKeys];
    // The row's instant is the day and clock on the sample's own zone, so a late-day sync is not stored as noon UTC.
    const occurredAt = utcInstantForWallClock(group.onDate, clockValue ?? group.atTime ?? '12:00', group.timeZone);
    const existing = await pool.query<{ id: string }>(
      'SELECT id FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND tracker_id=$3 AND retry_key = ANY($4::text[]) ORDER BY occurred_at DESC LIMIT 1',
      [workspace, owner, tracker.id, candidateKeys]
    );
    if (existing.rows[0]) {
      await pool.query(
        'UPDATE tracker_entries SET values = values || $1::jsonb, retry_key = $2, occurred_at = $3::timestamptz, time_zone = $4 WHERE id=$5',
        [JSON.stringify(values), group.rowRetryKey, occurredAt, group.timeZone, existing.rows[0].id]
      );
      updated += group.sampleCount;
      affectedTrackers.set(tracker.id, { entryId: existing.rows[0].id, source: group.source });
    } else {
      try {
        const saved = await saveEntry(
          pool,
          workspace,
          owner,
          owner,
          tracker.id,
          values,
          occurredAt,
          group.timeZone,
          group.rowRetryKey
        );
        synced += group.sampleCount;
        affectedTrackers.set(tracker.id, { entryId: saved.id, source: group.source });
      } catch {
        skipped += group.sampleCount;
      }
    }
  }

  for (const [trackerId, info] of affectedTrackers.entries()) {
    void notifySyncedTableEntry(pool, workspace, owner, {
      trackerId,
      entryId: info.entryId,
      sourceKind: 'system_sync',
      sourceLabel: `Synced (${info.source})`
    }).catch(() => undefined);
  }

  const readinessSample = samples.find((s) => s.metricKey === 'readiness_score');
  return {
    synced,
    updated,
    skipped,
    ...(readinessSample ? { readinessScore: readinessSample.value } : {})
  };
}
