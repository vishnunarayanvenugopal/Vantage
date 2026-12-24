import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { dateInZone, round, shiftDate } from '@life-os/health-contracts';
import type { Message } from '../../builder/src/contracts.js';
import { fillFromRules } from './field-fill.js';
import { measureById, measureId } from './measures.js';
import { insertConversationSignal, selectTrackerEntry } from './store-adapter.js';
import { readTableSettings, type TableSettings } from './table-settings.js';
import {
  correctEntry,
  detectQuantityField,
  detectUnitField,
  listTrackers,
  namesMatch,
  parseEntryValues,
  removeEntry,
  saveEntry,
  scaleFromStored,
  trackerContract,
  type FieldType,
  type TrackerContract,
  type TrackerField
} from './trackers.js';

/**
 * Low-Token Generic Daily AI Audit Engine.
 * Inspects table schemas, stored entries, and conversation records generically.
 * Never writes to conversation_turns, conversation_exchanges, or conversation_pending.
 */

export type AuditGenerate = (
  messages: readonly Message[],
  seed: number
) => Promise<{ text: string; model: string | null; usage?: Record<string, unknown> | null | undefined }>;

export type DailyAuditDiff = {
  field: string;
  label: string;
  unit?: string;
  type: string;
  before: unknown;
  after: unknown;
};

export type DailyAuditItem = {
  id: string;
  localDate: string;
  kind: 'update_entry' | 'create_entry' | 'delete_entry';
  status: 'pending' | 'approved' | 'dismissed';
  confidence: 'high' | 'medium';
  source: 'rules' | 'ai' | 'ai+rules';
  model: string | null;
  trackerId: string;
  tableName: string;
  entryId: string | null;
  reason: string;
  evidenceQuote?: string;
  beforeValues: Record<string, unknown> | null;
  proposedValues: Record<string, unknown> | null;
  diffs: DailyAuditDiff[];
  createdAt: string;
  decidedAt?: string;
};

export type DailyAuditConfig = {
  enabled: boolean;
  hour: number;
  timeZone: string;
  lastCheckedDate?: string;
  updatedAt: string;
};

export type ImplicitCorrectionItem = {
  id: string;
  localDate: string;
  trackerId: string;
  tableName: string;
  entryId: string;
  action: 'edited' | 'removed';
  beforeValues: Record<string, unknown> | null;
  afterValues: Record<string, unknown> | null;
  createdAt: string;
};

export type DailyAuditNotification = {
  id: string;
  message: string;
};

export type DailyAuditRunSummary = {
  localDate: string;
  checkedAt: string;
  proposedCount: number;
  stageACount: number;
  stageBCount: number;
  silent: boolean;
  model: string | null;
};

export type DailyAuditTrustMetrics = {
  totalRunsTracked: number;
  silentRunsCount: number;
  totalDecided: number;
  approvedCount: number;
  dismissedCount: number;
  destructiveFalsePositivesLast14d: number;
  recent14dDecided: number;
  recent14dApproved: number;
  precision14dPct: number | null;
  handoverReady: boolean;
};

export type DailyAuditPublicState = {
  config: DailyAuditConfig;
  pendingCount: number;
  notification: DailyAuditNotification | null;
  items: DailyAuditItem[];
  recentResolved: DailyAuditItem[];
  runs?: DailyAuditRunSummary[];
  trust?: DailyAuditTrustMetrics;
};

type StoredDailyAuditBucket = {
  config: DailyAuditConfig;
  items: DailyAuditItem[];
  corrections: ImplicitCorrectionItem[];
  runs?: DailyAuditRunSummary[];
};

export const dailyAuditSettingsPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  hour: z.number().int().min(0).max(23).optional(),
  timeZone: z.string().trim().min(1).max(64).optional()
});
export type DailyAuditSettingsPatch = z.infer<typeof dailyAuditSettingsPatchSchema>;

export const dailyAuditDecideInputSchema = z.strictObject({
  action: z.enum(['approve', 'dismiss', 'approve_all']),
  itemId: z.string().min(1).max(80).optional(),
  overrideValues: z.record(z.string(), z.unknown()).optional()
});
export type DailyAuditDecideInput = z.infer<typeof dailyAuditDecideInputSchema>;

const numericTypes = new Set<FieldType>(['number', 'count', 'duration', 'money', 'percent', 'rating']);
const discreteCountUnits = new Set([
  'count', 'piece', 'pieces', 'serving', 'servings', 'scoop', 'scoops', 'portion', 'portions', 'item', 'items', 'unit', 'units'
]);

const NOTIFICATION_MESSAGE =
  'We analysed your recent entries and found inaccurate data — we have prepared corrections for you. Approve these changes?';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function blank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function asNum(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeUnitKey(raw: unknown): string {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return '';
  if (discreteCountUnits.has(text)) return 'count';
  const mapped = measureId(text);
  if (!mapped) return text.endsWith('s') && text.length > 3 ? text.slice(0, -1) : text;
  const known = measureById(mapped);
  if (known) return known.id;
  return mapped.endsWith('s') && mapped.length > 3 ? mapped.slice(0, -1) : mapped;
}

function normalizeKeyText(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function safeDateInZone(iso: string, timeZone: string): string {
  try {
    return dateInZone(iso, timeZone);
  } catch {
    return dateInZone(iso, 'UTC');
  }
}

function entryLocalDate(
  values: Record<string, unknown>,
  timeField: string,
  occurredAt: Date | string,
  timeZone: string
): string {
  const rawTime = values[timeField];
  if (typeof rawTime === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rawTime.trim())) {
    return rawTime.trim().slice(0, 10);
  }
  const iso = occurredAt instanceof Date ? occurredAt.toISOString() : new Date(occurredAt).toISOString();
  return safeDateInZone(iso, timeZone || 'UTC');
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function parseStoredConfig(raw: unknown): DailyAuditConfig {
  const rec = isPlainRecord(raw) ? raw : {};
  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true;
  const hour =
    typeof rec.hour === 'number' && Number.isInteger(rec.hour) && rec.hour >= 0 && rec.hour <= 23
      ? rec.hour
      : 21;
  const timeZone = typeof rec.timeZone === 'string' && rec.timeZone.trim() ? rec.timeZone.trim() : 'Asia/Kolkata';
  const out: DailyAuditConfig = {
    enabled,
    hour,
    timeZone,
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date(0).toISOString()
  };
  if (typeof rec.lastCheckedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rec.lastCheckedDate)) {
    out.lastCheckedDate = rec.lastCheckedDate;
  }
  return out;
}

function parseStoredDiff(raw: unknown): DailyAuditDiff | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.field !== 'string' || typeof raw.label !== 'string' || typeof raw.type !== 'string') return null;
  const out: DailyAuditDiff = {
    field: raw.field,
    label: raw.label,
    type: raw.type,
    before: raw.before ?? null,
    after: raw.after ?? null
  };
  if (typeof raw.unit === 'string' && raw.unit) out.unit = raw.unit;
  return out;
}

function parseStoredItem(raw: unknown): DailyAuditItem | null {
  if (!isPlainRecord(raw)) return null;
  const kind = raw.kind;
  const status = raw.status;
  const confidence = raw.confidence;
  const source = raw.source;
  if (kind !== 'update_entry' && kind !== 'create_entry' && kind !== 'delete_entry') return null;
  if (status !== 'pending' && status !== 'approved' && status !== 'dismissed') return null;
  if (confidence !== 'high' && confidence !== 'medium') return null;
  if (source !== 'rules' && source !== 'ai' && source !== 'ai+rules') return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.localDate !== 'string' ||
    typeof raw.trackerId !== 'string' ||
    typeof raw.tableName !== 'string' ||
    typeof raw.reason !== 'string' ||
    typeof raw.createdAt !== 'string'
  ) {
    return null;
  }
  const diffs = Array.isArray(raw.diffs)
    ? raw.diffs.map(parseStoredDiff).filter((item): item is DailyAuditDiff => item !== null)
    : [];
  const item: DailyAuditItem = {
    id: raw.id,
    localDate: raw.localDate,
    kind,
    status,
    confidence,
    source,
    model: typeof raw.model === 'string' ? raw.model : null,
    trackerId: raw.trackerId,
    tableName: raw.tableName,
    entryId: typeof raw.entryId === 'string' ? raw.entryId : null,
    reason: raw.reason,
    beforeValues: isPlainRecord(raw.beforeValues) ? raw.beforeValues : null,
    proposedValues: isPlainRecord(raw.proposedValues) ? raw.proposedValues : null,
    diffs,
    createdAt: raw.createdAt
  };
  if (typeof raw.evidenceQuote === 'string' && raw.evidenceQuote) item.evidenceQuote = raw.evidenceQuote;
  if (typeof raw.decidedAt === 'string' && raw.decidedAt) item.decidedAt = raw.decidedAt;
  return item;
}

function parseStoredCorrection(raw: unknown): ImplicitCorrectionItem | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.localDate !== 'string' ||
    typeof raw.trackerId !== 'string' ||
    typeof raw.tableName !== 'string' ||
    typeof raw.entryId !== 'string' ||
    (raw.action !== 'edited' && raw.action !== 'removed') ||
    typeof raw.createdAt !== 'string'
  ) {
    return null;
  }
  return {
    id: raw.id,
    localDate: raw.localDate,
    trackerId: raw.trackerId,
    tableName: raw.tableName,
    entryId: raw.entryId,
    action: raw.action,
    beforeValues: isPlainRecord(raw.beforeValues) ? raw.beforeValues : null,
    afterValues: isPlainRecord(raw.afterValues) ? raw.afterValues : null,
    createdAt: raw.createdAt
  };
}

function parseStoredRun(raw: unknown): DailyAuditRunSummary | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.localDate !== 'string' || typeof raw.checkedAt !== 'string') return null;
  return {
    localDate: raw.localDate,
    checkedAt: raw.checkedAt,
    proposedCount: Number.isFinite(Number(raw.proposedCount)) ? Math.max(0, Number(raw.proposedCount)) : 0,
    stageACount: Number.isFinite(Number(raw.stageACount)) ? Math.max(0, Number(raw.stageACount)) : 0,
    stageBCount: Number.isFinite(Number(raw.stageBCount)) ? Math.max(0, Number(raw.stageBCount)) : 0,
    silent: Boolean(raw.silent),
    model: typeof raw.model === 'string' ? raw.model : null
  };
}

export function parseDailyAuditBucket(rawProfileValue: unknown, username: string): StoredDailyAuditBucket {
  const root = isPlainRecord(rawProfileValue) ? rawProfileValue : {};
  const byUser = isPlainRecord(root.dailyAuditByUser) ? root.dailyAuditByUser : {};
  const userBucket = isPlainRecord(byUser[username]) ? byUser[username] : {};
  const config = parseStoredConfig(userBucket.config);
  const items = Array.isArray(userBucket.items)
    ? userBucket.items.map(parseStoredItem).filter((item): item is DailyAuditItem => item !== null)
    : [];
  const corrections = Array.isArray(userBucket.corrections)
    ? userBucket.corrections.map(parseStoredCorrection).filter((item): item is ImplicitCorrectionItem => item !== null)
    : [];
  const runs = Array.isArray(userBucket.runs)
    ? userBucket.runs.map(parseStoredRun).filter((run): run is DailyAuditRunSummary => run !== null)
    : [];
  return { config, items, corrections, runs };
}

function trimRuns(runs: readonly DailyAuditRunSummary[] | undefined): DailyAuditRunSummary[] {
  if (!runs?.length) return [];
  const byDate = new Map<string, DailyAuditRunSummary>();
  for (const run of [...runs].sort((a, b) => a.checkedAt.localeCompare(b.checkedAt))) {
    byDate.set(run.localDate, run);
  }
  return [...byDate.values()]
    .sort((a, b) => b.localDate.localeCompare(a.localDate))
    .slice(0, 45);
}

function computeTrustMetrics(
  resolvedItems: readonly DailyAuditItem[],
  runs: readonly DailyAuditRunSummary[],
  refDateStr: string
): DailyAuditTrustMetrics {
  const cutoff14d = shiftDate(refDateStr, -13);
  const cutoff21d = shiftDate(refDateStr, -20);
  let approvedCount = 0;
  let dismissedCount = 0;
  let recent14dDecided = 0;
  let recent14dApproved = 0;
  let destructiveFalsePositivesLast14d = 0;
  let recent21dDecided = 0;
  let recent21dApproved = 0;
  let destructiveFalsePositivesLast21d = 0;

  for (const item of resolvedItems) {
    if (item.status === 'approved') approvedCount += 1;
    else if (item.status === 'dismissed') dismissedCount += 1;
    if (item.localDate >= cutoff14d) {
      recent14dDecided += 1;
      if (item.status === 'approved') recent14dApproved += 1;
      if (item.status === 'dismissed' && item.kind === 'delete_entry') {
        destructiveFalsePositivesLast14d += 1;
      }
    }
    if (item.localDate >= cutoff21d) {
      recent21dDecided += 1;
      if (item.status === 'approved') recent21dApproved += 1;
      if (item.status === 'dismissed' && item.kind === 'delete_entry') {
        destructiveFalsePositivesLast21d += 1;
      }
    }
  }

  const precision14dPct =
    recent14dDecided > 0 ? Math.round((recent14dApproved / recent14dDecided) * 1000) / 10 : null;
  const runsIn21d = runs.filter(r => r.localDate >= cutoff21d);
  const precision21d = recent21dDecided > 0 ? recent21dApproved / recent21dDecided : 1;
  const handoverReady =
    runsIn21d.length >= 18 &&
    destructiveFalsePositivesLast21d === 0 &&
    precision21d >= 0.95;

  return {
    totalRunsTracked: runs.length,
    silentRunsCount: runs.filter(r => r.silent).length,
    totalDecided: approvedCount + dismissedCount,
    approvedCount,
    dismissedCount,
    destructiveFalsePositivesLast14d,
    recent14dDecided,
    recent14dApproved,
    precision14dPct,
    handoverReady
  };
}

function trimItems(items: readonly DailyAuditItem[]): DailyAuditItem[] {
  const pending = items
    .filter(item => item.status === 'pending')
    .sort((a, b) => b.localDate.localeCompare(a.localDate) || b.createdAt.localeCompare(a.createdAt));
  const resolved = items
    .filter(item => item.status !== 'pending')
    .sort((a, b) => (b.decidedAt ?? b.createdAt).localeCompare(a.decidedAt ?? a.createdAt))
    .slice(0, 50);
  return [...pending, ...resolved];
}

function trimCorrections(corrections: readonly ImplicitCorrectionItem[]): ImplicitCorrectionItem[] {
  return [...corrections]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 60);
}

function toPublicState(bucket: StoredDailyAuditBucket): DailyAuditPublicState {
  const ordered = trimItems(bucket.items);
  const pending = ordered.filter(item => item.status === 'pending');
  const recentResolved = ordered.filter(item => item.status !== 'pending');
  const runs = trimRuns(bucket.runs);
  const refDate = bucket.config.lastCheckedDate ?? safeDateInZone(new Date().toISOString(), bucket.config.timeZone);
  const trust = computeTrustMetrics(recentResolved, runs, refDate);
  const pendingCount = pending.length;
  const latestPendingLocalDate = pending[0]?.localDate ?? '';
  const notification: DailyAuditNotification | null =
    pendingCount > 0
      ? {
          id: `batch-${latestPendingLocalDate}-${pendingCount}`,
          message: NOTIFICATION_MESSAGE
        }
      : null;
  return {
    config: bucket.config,
    pendingCount,
    notification,
    items: pending,
    recentResolved,
    runs,
    trust
  };
}

async function loadProfileRoot(pool: Pool, workspace: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  return isPlainRecord(rows[0]?.value) ? { ...rows[0].value } : {};
}

async function saveDailyAuditBucket(
  pool: Pool,
  workspace: string,
  username: string,
  updater: (prev: StoredDailyAuditBucket) => StoredDailyAuditBucket
): Promise<StoredDailyAuditBucket> {
  const root = await loadProfileRoot(pool, workspace);
  const prevByUser = isPlainRecord(root.dailyAuditByUser) ? { ...root.dailyAuditByUser } : {};
  const prevBucket = parseDailyAuditBucket(root, username);
  const nextRaw = updater(prevBucket);
  const nextBucket: StoredDailyAuditBucket = {
    config: nextRaw.config,
    items: trimItems(nextRaw.items),
    corrections: trimCorrections(nextRaw.corrections),
    runs: trimRuns(nextRaw.runs)
  };
  const nextRoot: Record<string, unknown> = {
    ...root,
    dailyAuditByUser: {
      ...prevByUser,
      [username]: nextBucket
    }
  };
  await pool.query(
    `INSERT INTO personal_profile (workspace, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (workspace)
     DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [workspace, JSON.stringify(nextRoot)]
  );
  return nextBucket;
}

async function emitAuditTelemetry(
  pool: Pool,
  workspace: string,
  username: string,
  eventType: string,
  payload: Record<string, unknown>
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO product_telemetry_events (workspace, username, event_type, payload)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [workspace, username, eventType.slice(0, 80), JSON.stringify(payload)]
    );
  } catch {
    // Best-effort telemetry; never block audit or row operations.
  }
}

export async function readDailyAuditState(
  pool: Pool,
  workspace: string,
  username: string
): Promise<DailyAuditPublicState> {
  const root = await loadProfileRoot(pool, workspace);
  let bucket = parseDailyAuditBucket(root, username);

  // Auto-prune stale pending update/delete items whose underlying row was already deleted or undone
  const pendingWithEntry = bucket.items.filter(
    item => item.status === 'pending' && item.entryId && (item.kind === 'update_entry' || item.kind === 'delete_entry')
  );
  if (pendingWithEntry.length > 0) {
    const entryIds = [...new Set(pendingWithEntry.map(item => item.entryId!))];
    const existingIds = await pool
      .query<{ id: string }>(
        `SELECT id FROM tracker_entries WHERE workspace = $1 AND owner = $2 AND id = ANY($3::uuid[])`,
        [workspace, username, entryIds]
      )
      .then(res => new Set(res.rows.map(r => r.id)))
      .catch(() => null);
    if (existingIds && pendingWithEntry.some(item => !existingIds.has(item.entryId!))) {
      const nowIso = new Date().toISOString();
      bucket = await saveDailyAuditBucket(pool, workspace, username, prev => ({
        ...prev,
        items: prev.items.map(item =>
          item.status === 'pending' && item.entryId && !existingIds.has(item.entryId)
            ? { ...item, status: 'dismissed', decidedAt: nowIso }
            : item
        )
      }));
    }
  }

  return toPublicState(bucket);
}

export async function saveDailyAuditSettings(
  pool: Pool,
  workspace: string,
  username: string,
  patch: unknown
): Promise<DailyAuditPublicState> {
  const parsed = dailyAuditSettingsPatchSchema.parse(patch);
  if (parsed.timeZone !== undefined) {
    // Validate IANA time zone
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: parsed.timeZone }).format(new Date());
    } catch {
      throw new Error('Invalid timeZone');
    }
  }
  const updated = await saveDailyAuditBucket(pool, workspace, username, prev => ({
    ...prev,
    config: {
      enabled: parsed.enabled ?? prev.config.enabled,
      hour: parsed.hour ?? prev.config.hour,
      timeZone: parsed.timeZone ?? prev.config.timeZone,
      ...(prev.config.lastCheckedDate ? { lastCheckedDate: prev.config.lastCheckedDate } : {}),
      updatedAt: new Date().toISOString()
    }
  }));
  return toPublicState(updated);
}

type TableMeta = {
  id: string;
  name: string;
  timeField: string;
  fields: TrackerField[];
  contract: TrackerContract;
  settings: TableSettings;
  keyField: string | undefined;
  qtyField: TrackerField | undefined;
  unitField: TrackerField | undefined;
  derivedNumericFields: TrackerField[];
};

type StoredAuditEntry = {
  id: string;
  trackerId: string;
  tableName: string;
  occurredAt: Date;
  createdAt: Date;
  timeZone: string;
  values: Record<string, unknown>;
  retryKey: string;
  localDate: string;
};

type KeyBaseline = {
  keyLabel: string;
  unit: string;
  sampleCount: number;
  basisRow: Record<string, unknown>;
  perUnitMedians: Record<string, number>;
  rawMedians: Record<string, number>;
};

type ExchangeDigest = {
  at: string;
  channel: string;
  outcome: string;
  question: string;
  reply: string;
  tools: string[];
};

function detectKeyFieldForTable(fields: readonly TrackerField[], timeField: string, settings: TableSettings): string | undefined {
  if (settings.labelField && fields.some(f => f.name === settings.labelField)) return settings.labelField;
  const fillKey = settings.fills?.[0]?.keyField;
  if (fillKey && fields.some(f => f.name === fillKey)) return fillKey;
  const byRole = fields.find(f => f.type === 'text' && f.name !== timeField && f.role === 'label');
  if (byRole) return byRole.name;
  const unitCandidate = detectUnitField(fields, timeField);
  const firstText = fields.find(f => f.type === 'text' && f.name !== timeField && f.name !== unitCandidate?.name);
  return firstText?.name;
}

function valuesEqualForField(field: TrackerField, left: unknown, right: unknown): boolean {
  const leftBlank = blank(left);
  const rightBlank = blank(right);
  if (leftBlank && rightBlank) return true;
  if (leftBlank !== rightBlank) return false;
  if (numericTypes.has(field.type)) {
    const a = asNum(left);
    const b = asNum(right);
    if (a !== null && b !== null) return Math.abs(a - b) < 1e-6;
  }
  return String(left).trim() === String(right).trim();
}

function buildDiffs(
  contract: TrackerContract,
  kind: DailyAuditItem['kind'],
  beforeValues: Record<string, unknown> | null,
  proposedValues: Record<string, unknown> | null
): DailyAuditDiff[] {
  const diffs: DailyAuditDiff[] = [];
  for (const field of contract.fields) {
    const before = beforeValues ? (beforeValues[field.name] ?? null) : null;
    const after = proposedValues ? (proposedValues[field.name] ?? null) : null;
    if (kind === 'delete_entry') {
      if (!blank(before)) {
        diffs.push({
          field: field.name,
          label: field.label,
          ...(field.unit ? { unit: field.unit } : {}),
          type: field.type,
          before,
          after: null
        });
      }
      continue;
    }
    if (kind === 'create_entry') {
      if (!blank(after)) {
        diffs.push({
          field: field.name,
          label: field.label,
          ...(field.unit ? { unit: field.unit } : {}),
          type: field.type,
          before: null,
          after
        });
      }
      continue;
    }
    if (!valuesEqualForField(field, before, after)) {
      diffs.push({
        field: field.name,
        label: field.label,
        ...(field.unit ? { unit: field.unit } : {}),
        type: field.type,
        before,
        after
      });
    }
  }
  return diffs;
}

function computeKeyBaselines(
  meta: TableMeta,
  historyEntries: readonly StoredAuditEntry[]
): Map<string, KeyBaseline> {
  const map = new Map<string, KeyBaseline>();
  if (!meta.keyField || meta.derivedNumericFields.length === 0) return map;

  const groups = new Map<string, { label: string; unit: string; rows: StoredAuditEntry[] }>();
  for (const entry of historyEntries) {
    const rawKey = entry.values[meta.keyField];
    if (blank(rawKey)) continue;
    const normKey = normalizeKeyText(rawKey);
    if (!normKey) continue;
    const unitVal = meta.unitField ? normalizeUnitKey(entry.values[meta.unitField.name]) : '';
    const groupKey = `${normKey}|${unitVal}`;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.rows.push(entry);
    } else {
      groups.set(groupKey, { label: String(rawKey).trim(), unit: unitVal, rows: [entry] });
    }
  }

  for (const [groupKey, group] of groups) {
    const sortedRows = [...group.rows].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
    const positiveDerivedRows = sortedRows.filter(row =>
      meta.derivedNumericFields.some(f => {
        const val = asNum(row.values[f.name]);
        return val !== null && val > 0;
      })
    );
    const basisEntry = positiveDerivedRows[0] ?? sortedRows[0]!;
    const activeBaselineRows = positiveDerivedRows.length > 0 ? positiveDerivedRows : sortedRows;

    const perUnitMedians: Record<string, number> = {};
    const rawMedians: Record<string, number> = {};

    for (const field of meta.derivedNumericFields) {
      const perUnitSamples: number[] = [];
      const rawSamples: number[] = [];
      for (const row of activeBaselineRows) {
        const val = asNum(row.values[field.name]);
        // Keep explicit 0s on otherwise-healthy rows so one old mis-logged outlier cannot fabricate a positive median for a zero-valued column!
        if (val === null || val < 0) continue;
        rawSamples.push(val);
        if (meta.qtyField) {
          const qty = asNum(row.values[meta.qtyField.name]);
          if (qty !== null && qty > 0) {
            perUnitSamples.push(val / qty);
          }
        }
      }
      const rawMed = median(rawSamples);
      if (rawMed !== null) rawMedians[field.name] = rawMed;
      const perUnitMed = median(perUnitSamples);
      if (perUnitMed !== null) perUnitMedians[field.name] = perUnitMed;
    }

    map.set(groupKey, {
      keyLabel: group.label,
      unit: group.unit,
      sampleCount: sortedRows.length,
      basisRow: basisEntry.values,
      perUnitMedians,
      rawMedians
    });
  }

  return map;
}

function findMatchingBaseline(
  baselines: Map<string, KeyBaseline>,
  meta: TableMeta,
  values: Record<string, unknown>
): KeyBaseline | undefined {
  if (!meta.keyField) return undefined;
  const rawKey = values[meta.keyField];
  if (blank(rawKey)) return undefined;
  const normKey = normalizeKeyText(rawKey);
  const unitVal = meta.unitField ? normalizeUnitKey(values[meta.unitField.name]) : '';
  const exact = baselines.get(`${normKey}|${unitVal}`);
  if (exact) return exact;
  for (const candidate of baselines.values()) {
    if (namesMatch(rawKey, candidate.keyLabel) && candidate.unit === unitVal) {
      return candidate;
    }
  }
  if (!unitVal) {
    for (const candidate of baselines.values()) {
      if (namesMatch(rawKey, candidate.keyLabel)) return candidate;
    }
  }
  return undefined;
}

function scaleValuesFromBaseline(
  meta: TableMeta,
  incoming: Record<string, unknown>,
  baseline: KeyBaseline
): Record<string, unknown> {
  if (meta.keyField && meta.unitField && meta.qtyField) {
    const scaled = scaleFromStored(meta.fields, meta.timeField, meta.keyField, incoming, baseline.basisRow);
    if ('values' in scaled && scaled.scaled.length > 0) {
      // Override with proportional per-unit medians when multiple historical samples exist for steadier accuracy
      const next = { ...scaled.values };
      const qty = asNum(next[meta.qtyField.name]);
      if (qty !== null && qty > 0) {
        for (const field of meta.derivedNumericFields) {
          const perUnit = baseline.perUnitMedians[field.name];
          if (perUnit !== undefined && perUnit > 0) {
            next[field.name] = round(perUnit * qty);
          }
        }
      }
      return next;
    }
  }
  const next = { ...incoming };
  const qty = meta.qtyField ? asNum(next[meta.qtyField.name]) : null;
  for (const field of meta.derivedNumericFields) {
    if (qty !== null && qty > 0 && baseline.perUnitMedians[field.name] !== undefined) {
      next[field.name] = round(baseline.perUnitMedians[field.name]! * qty);
    } else if (blank(next[field.name]) && baseline.rawMedians[field.name] !== undefined) {
      next[field.name] = round(baseline.rawMedians[field.name]!);
    }
  }
  return next;
}

type RawCandidateFinding = {
  kind: 'update_entry' | 'create_entry' | 'delete_entry';
  confidence: 'high' | 'medium';
  source: 'rules' | 'ai' | 'ai+rules';
  model: string | null;
  trackerId: string;
  tableName: string;
  entryId: string | null;
  reason: string;
  evidenceQuote?: string;
  proposedValues: Record<string, unknown> | null;
};

const stageBFindingSchema = z.object({
  findings: z.array(
    z.object({
      kind: z.enum(['update_entry', 'create_entry', 'delete_entry']),
      confidence: z.enum(['high', 'medium']).default('high'),
      table: z.string().min(1).max(80),
      entryId: z.string().nullable().optional(),
      reason: z.string().min(3).max(280),
      evidenceQuote: z.string().max(220).optional(),
      proposedValues: z.record(z.string(), z.unknown()).nullable().optional()
    })
  ).max(16)
});

const AUDIT_SYSTEM_PROMPT = [
  'You are a precision data-integrity verifier for a generic personal table platform.',
  'Given table schemas, todayExchanges (user messages + assistant replies), todayEntries (saved rows), keyBaselines (historical per-unit medians), and stageAHints, check whether todayEntries accurately and completely reflect what the user stated on targetDate.',
  'Report ONLY genuine inaccuracies:',
  '1. create_entry: User clearly asked to record an entry on targetDate, and it is missing from todayEntries.',
  '2. update_entry: User stated a different quantity, unit, date, choice, or correction than what is stored in todayEntries, OR derived numeric fields are zero/unscaled relative to keyBaselines.',
  '3. delete_entry: User asked to remove an entry that still remains, OR an accidental duplicate row exists.',
  'Never flag normal questions, chart/view requests, pending proposals the user declined, or accurate rows.',
  'CRITICAL FOR delete_entry: NEVER propose delete_entry unless either (a) an identical duplicate row exists on targetDate with matching values, OR (b) the user explicitly asked to undo/delete/remove THAT EXACT item and never re-confirmed or re-logged it afterward. When a user says "Yes" or "Log them" to confirm a proposed item, that item IS supposed to be saved — NEVER confuse an earlier undo on different items with a later confirmed item! When an item was accidentally duplicated and the user said "undo" to remove the duplicate (leaving only the one original entry), that undo ALREADY succeeded — NEVER propose delete_entry on the remaining original entry! And when the user declined a proposed deletion ("No..."), NEVER re-propose deleting those rows! When an item IS present in todayEntries with the wrong quantity or unit, ALWAYS propose update_entry (never delete_entry).',
  'When a table has no keyField (a keyless daily reading/summary table) and already has a saved row on targetDate, an earlier number mentioned in todayExchanges that differs from the saved row was superseded by a later update — never propose create_entry for an earlier superseded reading.',
  'NEVER propose update_entry that merely renames a row’s keyField away from an existing canonical name in keyBaselines back to raw or uncanonical phrasing when the row’s numbers are already accurate.',
  'Never flag legitimately zero-valued items whose primary derived numeric field has a 0 baseline.',
  'Keep values strictly aligned to the table field names and types. Return JSON only: {"findings":[{"kind":"update_entry|create_entry|delete_entry","confidence":"high|medium","table":"TableName","entryId":"uuid-or-null","reason":"concise explanation","evidenceQuote":"short user quote","proposedValues":{...}}]}'
].join('\n');

function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('Audit model did not return valid JSON');
  }
}

export type RunDailyAuditResult = {
  ran: boolean;
  localDate: string;
  silent: boolean;
  newFindings: number;
  stageACount: number;
  stageBCount: number;
  model: string | null;
  tokenEstimate: number;
  items: DailyAuditItem[];
  audit: DailyAuditPublicState;
};

export async function runDailyAuditForUser(
  pool: Pool,
  workspace: string,
  username: string,
  options?: {
    localDate?: string | undefined;
    dryRun?: boolean | undefined;
    generate?: AuditGenerate | undefined;
    fallbackGenerate?: AuditGenerate | undefined;
  }
): Promise<RunDailyAuditResult> {
  const dryRun = options?.dryRun === true;
  const root = await loadProfileRoot(pool, workspace);
  const bucket = parseDailyAuditBucket(root, username);
  const config = bucket.config;
  const targetDate =
    options?.localDate && /^\d{4}-\d{2}-\d{2}$/.test(options.localDate)
      ? options.localDate
      : safeDateInZone(new Date().toISOString(), config.timeZone);

  const trackers = await listTrackers(pool, workspace, username);
  const tableMetas: TableMeta[] = [];
  const metaByName = new Map<string, TableMeta>();
  const metaById = new Map<string, TableMeta>();

  for (const tracker of trackers) {
    const contract = trackerContract.parse({
      name: tracker.name,
      timeField: tracker.timeField,
      fields: tracker.fields
    });
    const settings = await readTableSettings(pool, workspace, username, tracker.id).catch(() => ({
      blocks: [],
      calculations: []
    } as TableSettings));
    const keyField = detectKeyFieldForTable(contract.fields, contract.timeField, settings);
    const qtyField = detectQuantityField(contract.fields, contract.timeField, keyField);
    const unitField = detectUnitField(contract.fields, contract.timeField, keyField);
    const derivedNumericFields = contract.fields.filter(
      field =>
        numericTypes.has(field.type) &&
        field.name !== contract.timeField &&
        field.name !== keyField &&
        field.name !== qtyField?.name &&
        field.name !== unitField?.name
    );
    const meta: TableMeta = {
      id: tracker.id,
      name: tracker.name,
      timeField: contract.timeField,
      fields: contract.fields,
      contract,
      settings,
      keyField,
      qtyField,
      unitField,
      derivedNumericFields
    };
    tableMetas.push(meta);
    metaByName.set(tracker.name.toLowerCase(), meta);
    metaById.set(tracker.id, meta);
  }

  // Load exchanges on targetDate (up to 160 so full active days from morning through night are visible without dropping morning turns!)
  const exchangeRows = await pool
    .query<{
      started_at: Date | string;
      channel: string;
      outcome: string;
      question: string;
      reply: string;
      tools: unknown;
    }>(
      `SELECT started_at, channel, outcome, question, reply, tools
       FROM conversation_exchanges
       WHERE workspace = $1 AND owner = $2 AND local_date = $3::date
       ORDER BY started_at ASC, id ASC
       LIMIT 160`,
      [workspace, username, targetDate]
    )
    .then(res => res.rows)
    .catch(() => []);

  let turnRows: Array<{ role: string; body: string; created_at: Date | string }> = [];
  if (exchangeRows.length === 0) {
    const fromIso = `${shiftDate(targetDate, -1)}T00:00:00.000Z`;
    const toIso = `${shiftDate(targetDate, 2)}T00:00:00.000Z`;
    const rawTurns = await pool
      .query<{ role: string; body: string; created_at: Date | string }>(
        `SELECT role, body, created_at
         FROM conversation_turns
         WHERE workspace = $1 AND owner = $2
           AND created_at >= $3::timestamptz AND created_at < $4::timestamptz
         ORDER BY id ASC
         LIMIT 120`,
        [workspace, username, fromIso, toIso]
      )
      .then(res => res.rows)
      .catch(() => []);
    turnRows = rawTurns.filter(row => {
      const iso = row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString();
      return safeDateInZone(iso, config.timeZone) === targetDate;
    });
  }

  // Load tracker_entries across last 90 days up to targetDate + 1 day
  const windowStart = shiftDate(targetDate, -90);
  const windowEnd = shiftDate(targetDate, 2);
  const rawEntries = tableMetas.length
    ? await pool
        .query<{
          id: string;
          tracker_id: string;
          table_name: string;
          time_field: string;
          occurred_at: Date | string;
          created_at: Date | string;
          time_zone: string;
          values: unknown;
          retry_key: string;
        }>(
          `SELECT e.id,
                  e.tracker_id,
                  c.name AS table_name,
                  c.time_field,
                  e.occurred_at,
                  e.created_at,
                  e.time_zone,
                  e.values,
                  e.retry_key
           FROM tracker_entries e
           JOIN tracker_contracts c ON c.id = e.tracker_id
           WHERE e.workspace = $1 AND e.owner = $2
             AND e.occurred_at >= $3::timestamptz
             AND e.occurred_at < $4::timestamptz
           ORDER BY e.occurred_at ASC, e.created_at ASC
           LIMIT 4000`,
          [workspace, username, `${windowStart}T00:00:00.000Z`, `${windowEnd}T00:00:00.000Z`]
        )
        .then(res => res.rows)
        .catch(() => [])
    : [];

  const todayEntries: StoredAuditEntry[] = [];
  const historyByTable = new Map<string, StoredAuditEntry[]>();

  for (const row of rawEntries) {
    const meta = metaByName.get(row.table_name.toLowerCase()) ?? metaById.get(row.tracker_id);
    if (!meta) continue;
    const values = isPlainRecord(row.values) ? row.values : {};
    const occurredAt = row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at);
    const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
    const localDate = entryLocalDate(values, meta.timeField, occurredAt, row.time_zone || config.timeZone);
    const entry: StoredAuditEntry = {
      id: row.id,
      trackerId: meta.id,
      tableName: meta.name,
      occurredAt,
      createdAt,
      timeZone: row.time_zone || config.timeZone,
      values,
      retryKey: row.retry_key ?? '',
      localDate
    };
    if (localDate === targetDate) {
      todayEntries.push(entry);
    } else if (localDate < targetDate) {
      const list = historyByTable.get(meta.name.toLowerCase()) ?? [];
      list.push(entry);
      historyByTable.set(meta.name.toLowerCase(), list);
    }
  }

  // Short-circuit (0 LLM tokens) when there is zero activity on targetDate
  if (exchangeRows.length === 0 && turnRows.length === 0 && todayEntries.length === 0) {
    let finalBucket = bucket;
    if (!dryRun) {
      const nowRunIso = new Date().toISOString();
      finalBucket = await saveDailyAuditBucket(pool, workspace, username, prev => ({
        ...prev,
        config: {
          ...prev.config,
          lastCheckedDate: targetDate,
          updatedAt: nowRunIso
        },
        runs: [
          ...(prev.runs ?? []),
          {
            localDate: targetDate,
            checkedAt: nowRunIso,
            proposedCount: 0,
            stageACount: 0,
            stageBCount: 0,
            silent: true,
            model: null
          }
        ]
      }));
    }
    return {
      ran: true,
      localDate: targetDate,
      silent: true,
      newFindings: 0,
      stageACount: 0,
      stageBCount: 0,
      model: null,
      tokenEstimate: 0,
      items: [],
      audit: toPublicState(finalBucket)
    };
  }

  // Precompute deterministic historical baselines per table
  const baselinesByTable = new Map<string, Map<string, KeyBaseline>>();
  for (const meta of tableMetas) {
    const hist = historyByTable.get(meta.name.toLowerCase()) ?? [];
    baselinesByTable.set(meta.name.toLowerCase(), computeKeyBaselines(meta, hist));
  }

  const todayEntryById = new Map<string, StoredAuditEntry>(todayEntries.map(e => [e.id, e]));

  // Stage A — Deterministic Scanner (0 LLM tokens)
  const stageACandidates: RawCandidateFinding[] = [];
  const stageAHints: string[] = [];
  const duplicateFlaggedIds = new Set<string>();

  // Rule A1: duplicate_entry within 10 minutes
  const entriesByTable = new Map<string, StoredAuditEntry[]>();
  for (const entry of todayEntries) {
    const key = entry.tableName.toLowerCase();
    const list = entriesByTable.get(key) ?? [];
    list.push(entry);
    entriesByTable.set(key, list);
  }

  for (const [tableKey, entries] of entriesByTable) {
    const meta = metaByName.get(tableKey);
    if (!meta || entries.length < 2) continue;
    const ordered = [...entries].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (let i = 0; i < ordered.length; i += 1) {
      const first = ordered[i]!;
      if (duplicateFlaggedIds.has(first.id)) continue;
      for (let j = i + 1; j < ordered.length; j += 1) {
        const second = ordered[j]!;
        if (duplicateFlaggedIds.has(second.id)) continue;
        const dtMs = Math.abs(second.createdAt.getTime() - first.createdAt.getTime());
        if (dtMs > 10 * 60_000) continue;
        if (String(first.values[meta.timeField] ?? '') !== String(second.values[meta.timeField] ?? '')) continue;

        let sameIdentity = false;
        if (meta.keyField) {
          sameIdentity = namesMatch(first.values[meta.keyField], second.values[meta.keyField]);
        } else {
          const numFields = meta.fields.filter(f => numericTypes.has(f.type) && f.name !== meta.timeField);
          sameIdentity =
            numFields.length > 0 &&
            numFields.every(f => valuesEqualForField(f, first.values[f.name], second.values[f.name]));
        }
        if (!sameIdentity) continue;

        if (meta.qtyField && !valuesEqualForField(meta.qtyField, first.values[meta.qtyField.name], second.values[meta.qtyField.name])) {
          continue;
        }
        if (meta.unitField) {
          const u1 = normalizeUnitKey(first.values[meta.unitField.name]);
          const u2 = normalizeUnitKey(second.values[meta.unitField.name]);
          if (u1 !== u2) continue;
        }
        // Distinct numeric fields (e.g. sequential set/lap numbers or different counts) are never identical duplicates.
        const allNumFields = meta.fields.filter(f => numericTypes.has(f.type) && f.name !== meta.timeField);
        if (allNumFields.some(f => !valuesEqualForField(f, first.values[f.name], second.values[f.name]))) {
          continue;
        }

        duplicateFlaggedIds.add(second.id);
        const labelText = meta.keyField ? String(second.values[meta.keyField] ?? meta.name) : meta.name;
        stageACandidates.push({
          kind: 'delete_entry',
          confidence: 'high',
          source: 'rules',
          model: null,
          trackerId: meta.id,
          tableName: meta.name,
          entryId: second.id,
          reason: `Duplicate ${meta.name} row for "${labelText}" saved within ${Math.max(1, Math.round(dtMs / 60_000))} min with identical values.`,
          proposedValues: null
        });
        stageAHints.push(`Rule A1: entryId=${second.id} in ${meta.name} repeats entryId=${first.id} within 10 min.`);
      }
    }
  }

  // Rule A2: scale_or_zero_outlier & Rule A3: unresolved_fill
  for (const entry of todayEntries) {
    if (duplicateFlaggedIds.has(entry.id)) continue;
    const meta = metaByName.get(entry.tableName.toLowerCase());
    if (!meta) continue;
    const baselines = baselinesByTable.get(meta.name.toLowerCase());
    const baseline = baselines ? findMatchingBaseline(baselines, meta, entry.values) : undefined;

    let flaggedByA2 = false;
    if (meta.keyField && meta.derivedNumericFields.length > 0 && baseline) {
      const primaryDerived = meta.derivedNumericFields[0]!;
      const primaryHasPositiveBaseline =
        (baseline.rawMedians[primaryDerived.name] ?? 0) > 0 ||
        (baseline.perUnitMedians[primaryDerived.name] ?? 0) > 0;
      if (primaryHasPositiveBaseline) {
        const allZeroOrBlank = meta.derivedNumericFields.every(f => {
          const v = asNum(entry.values[f.name]);
          return v === null || v === 0;
        });

        let ratioOutlierReason = '';
        if (!allZeroOrBlank && meta.qtyField) {
          const qty = asNum(entry.values[meta.qtyField.name]);
          const perUnitExpected = baseline.perUnitMedians[primaryDerived.name];
          const actualPrimary = asNum(entry.values[primaryDerived.name]);
          if (qty !== null && qty > 0 && perUnitExpected !== undefined && perUnitExpected > 0 && actualPrimary !== null) {
            const expectedVal = perUnitExpected * qty;
            if (expectedVal >= 5) {
              const ratio = actualPrimary / expectedVal;
              if (ratio > 2.5 || ratio < 0.35) {
                ratioOutlierReason = `${primaryDerived.label} (${actualPrimary}) deviates from proportional historical baseline (${round(expectedVal)}) for ${qty}${meta.unitField && entry.values[meta.unitField.name] ? ` ${String(entry.values[meta.unitField.name])}` : ''}.`;
              }
            }
          }
        }

        if (allZeroOrBlank || ratioOutlierReason) {
          const scaledValues = scaleValuesFromBaseline(meta, entry.values, baseline);
          const diffsCheck = buildDiffs(meta.contract, 'update_entry', entry.values, scaledValues);
          if (diffsCheck.length > 0) {
            flaggedByA2 = true;
            const keyText = String(entry.values[meta.keyField] ?? '').trim();
            const reason = allZeroOrBlank
              ? `Derived values on "${keyText}" were left empty or zero; scaled from your stored history.`
              : ratioOutlierReason;
            stageACandidates.push({
              kind: 'update_entry',
              confidence: 'high',
              source: 'rules',
              model: null,
              trackerId: meta.id,
              tableName: meta.name,
              entryId: entry.id,
              reason,
              proposedValues: scaledValues
            });
            stageAHints.push(`Rule A2: entryId=${entry.id} (${keyText}) in ${meta.name}: ${reason}`);
          }
        }
      }
    }

    // Rule A3: unresolved_fill
    if (!flaggedByA2 && meta.settings.fills && meta.settings.fills.length > 0) {
      const missingFillFields = meta.settings.fills.some(rule =>
        rule.fields.some(fName => blank(entry.values[fName]))
      );
      if (missingFillFields) {
        const tableFieldNames = meta.fields.map(f => f.name);
        const outcome = await fillFromRules(
          meta.settings.fills,
          entry.values,
          { pool, workspace, owner: username },
          tableFieldNames
        ).catch(() => null);
        if (outcome && 'filled' in outcome && outcome.filled.length > 0) {
          const diffsCheck = buildDiffs(meta.contract, 'update_entry', entry.values, outcome.values);
          const hasMeaningfulNonZeroDiff = diffsCheck.some(d =>
            typeof d.after === 'number' ? d.after !== 0 : d.after != null && d.after !== ''
          );
          if (diffsCheck.length > 0 && hasMeaningfulNonZeroDiff) {
            stageACandidates.push({
              kind: 'update_entry',
              confidence: 'high',
              source: 'rules',
              model: null,
              trackerId: meta.id,
              tableName: meta.name,
              entryId: entry.id,
              reason: `Populated missing ${outcome.filled.map(f => f.field).join(', ')} from registered source ${outcome.filled[0]!.source}.`,
              proposedValues: outcome.values
            });
            stageAHints.push(`Rule A3: entryId=${entry.id} filled missing fields via ${outcome.filled[0]!.source}.`);
          }
        }
      }
    }
  }

  const localClockInZone = (isoStr: string) => {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: config.timeZone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
      }).format(new Date(isoStr));
    } catch {
      return isoStr.slice(11, 16);
    }
  };

  // Build compact exchanges digest and Rule A4 chat_save_gap hints
  const todayExchanges: ExchangeDigest[] = [];
  if (exchangeRows.length > 0) {
    for (const ex of exchangeRows) {
      const iso = ex.started_at instanceof Date ? ex.started_at.toISOString() : new Date(ex.started_at).toISOString();
      const atLocal = localClockInZone(iso);
      const rawTools = Array.isArray(ex.tools) ? ex.tools : [];
      const toolNames = rawTools
        .map(t => (isPlainRecord(t) && typeof t.name === 'string' ? t.name : ''))
        .filter(Boolean);
      const q = String(ex.question ?? '').trim().slice(0, 260);
      const r = String(ex.reply ?? '').trim().slice(0, 160);
      todayExchanges.push({
        at: atLocal,
        channel: ex.channel,
        outcome: ex.outcome,
        question: q,
        reply: r,
        tools: toolNames
      });

      const hasDigits = /\d/.test(q);
      const hasMultiList = (q.match(/,/g)?.length ?? 0) >= 1 || /\band\b/i.test(q);
      const mutatingToolRan = toolNames.some(name =>
        name === 'tracker.propose' ||
        name === 'entry.propose' ||
        name === 'tracker.correct' ||
        name === 'entry.remove' ||
        name === 'change.confirm' ||
        name === 'record.add'
      );
      if (ex.outcome === 'error' || ex.outcome === 'fallback' || ((hasDigits || hasMultiList) && !mutatingToolRan && !/\?$/.test(q))) {
        stageAHints.push(`Rule A4: exchange at ${atLocal} outcome=${ex.outcome} tools=[${toolNames.join(',')}] q="${q.slice(0, 90)}"`);
      }
    }
  } else if (turnRows.length > 0) {
    for (let i = 0; i < turnRows.length; i += 1) {
      const cur = turnRows[i]!;
      if (cur.role !== 'user') continue;
      const next = turnRows[i + 1]?.role === 'assistant' ? turnRows[i + 1] : undefined;
      const iso = cur.created_at instanceof Date ? cur.created_at.toISOString() : new Date(cur.created_at).toISOString();
      const atLocal = localClockInZone(iso);
      const q = String(cur.body ?? '').trim().slice(0, 260);
      const r = next ? String(next.body ?? '').trim().slice(0, 160) : '';
      todayExchanges.push({
        at: atLocal,
        channel: 'typed',
        outcome: 'turn',
        question: q,
        reply: r,
        tools: []
      });
      if (/\d/.test(q) && !/\?$/.test(q)) {
        stageAHints.push(`Rule A4: turn at ${atLocal} q="${q.slice(0, 90)}"`);
      }
    }
  }

  // Stage B — 1 Low-Token High-Model Verification Call (<= 1,200 input tokens)
  const stageBCandidates: RawCandidateFinding[] = [];
  let modelUsed: string | null = null;
  let tokenEstimate = 0;
  const activeGenerate = options?.generate ?? options?.fallbackGenerate;

  const shouldCallStageB =
    Boolean(activeGenerate) &&
    tableMetas.length > 0 &&
    (todayExchanges.length > 0 || stageAHints.length > 0);

  if (shouldCallStageB && activeGenerate) {
    // Collect keyBaselines only for keys seen today or mentioned in today's exchanges
    const chatLower = todayExchanges.map(e => e.question.toLowerCase()).join(' ');
    const compactBaselines: Array<Record<string, unknown>> = [];
    for (const meta of tableMetas) {
      const bMap = baselinesByTable.get(meta.name.toLowerCase());
      if (!bMap) continue;
      const seenKeys = new Set<string>();
      for (const entry of todayEntries) {
        if (entry.tableName.toLowerCase() !== meta.name.toLowerCase() || !meta.keyField) continue;
        const matched = findMatchingBaseline(bMap, meta, entry.values);
        if (matched && !seenKeys.has(matched.keyLabel.toLowerCase())) {
          seenKeys.add(matched.keyLabel.toLowerCase());
          compactBaselines.push({
            table: meta.name,
            key: matched.keyLabel,
            unit: matched.unit || undefined,
            perUnit: matched.perUnitMedians,
            median: matched.rawMedians
          });
        }
      }
      for (const b of bMap.values()) {
        if (compactBaselines.length >= 16) break;
        const lowerKey = b.keyLabel.toLowerCase();
        if (seenKeys.has(lowerKey)) continue;
        if (lowerKey.length >= 3 && chatLower.includes(lowerKey)) {
          seenKeys.add(lowerKey);
          compactBaselines.push({
            table: meta.name,
            key: b.keyLabel,
            unit: b.unit || undefined,
            perUnit: b.perUnitMedians,
            median: b.rawMedians
          });
        }
      }
    }

    const digestPayload = {
      targetDate,
      tables: tableMetas.slice(0, 12).map(m => ({
        name: m.name,
        timeField: m.timeField,
        keyField: m.keyField,
        fields: m.fields.map(f => `${f.name}:${f.type}${f.unit ? `(${f.unit})` : ''}`)
      })),
      todayExchanges: todayExchanges.slice(-120),
      todayEntries: todayEntries.slice(0, 160).map(e => ({
        entryId: e.id,
        table: e.tableName,
        values: e.values
      })),
      ...(compactBaselines.length ? { keyBaselines: compactBaselines } : {}),
      ...(stageAHints.length ? { stageAHints: stageAHints.slice(0, 10) } : {})
    };

    const userContent = JSON.stringify(digestPayload);
    const messages: Message[] = [
      { role: 'system', content: AUDIT_SYSTEM_PROMPT },
      { role: 'user', content: userContent }
    ];
    tokenEstimate = Math.ceil((AUDIT_SYSTEM_PROMPT.length + userContent.length) / 4);

    let generation: { text: string; model: string | null } | null = null;
    try {
      generation = await activeGenerate(messages, 73);
    } catch {
      if (options?.fallbackGenerate && options.fallbackGenerate !== activeGenerate) {
        try {
          generation = await options.fallbackGenerate(messages, 74);
        } catch {
          generation = null;
        }
      }
    }

    if (generation) {
      modelUsed = generation.model;
      try {
        const parsedJson = extractJsonObject(generation.text);
        const validated = stageBFindingSchema.safeParse(parsedJson);
        if (validated.success) {
          for (const rawFinding of validated.data.findings) {
            const meta = metaByName.get(rawFinding.table.trim().toLowerCase());
            if (!meta) continue;
            stageBCandidates.push({
              kind: rawFinding.kind,
              confidence: rawFinding.confidence,
              source: 'ai',
              model: modelUsed,
              trackerId: meta.id,
              tableName: meta.name,
              entryId: rawFinding.entryId ?? null,
              reason: rawFinding.reason.trim(),
              ...(rawFinding.evidenceQuote ? { evidenceQuote: rawFinding.evidenceQuote.trim() } : {}),
              proposedValues: rawFinding.proposedValues ? { ...rawFinding.proposedValues } : null
            });
          }
        }
      } catch {
        // Malformed AI JSON is ignored cleanly; Stage A rules still stand.
      }
    }
  }

  // Step 8: Post-Validation, Engine Math & Deduplication of Stage A + Stage B
  const mergedCandidates: RawCandidateFinding[] = [];
  const byEntryKey = new Map<string, RawCandidateFinding>();

  for (const cand of stageACandidates) {
    const key = cand.entryId ? `entry:${cand.entryId}` : `create:${cand.tableName}:${JSON.stringify(cand.proposedValues)}`;
    byEntryKey.set(key, cand);
  }

  for (const cand of stageBCandidates) {
    if (cand.entryId) {
      const key = `entry:${cand.entryId}`;
      const existingA = byEntryKey.get(key);
      if (existingA) {
        // Merge into ai+rules; prefer Stage A's deterministic values unless Stage B adds explicit user-requested edits
        const combinedValues =
          cand.kind === 'delete_entry' || existingA.kind === 'delete_entry'
            ? null
            : { ...(existingA.proposedValues ?? {}), ...(cand.proposedValues ?? {}) };
        byEntryKey.set(key, {
          ...existingA,
          kind: cand.kind === 'delete_entry' ? 'delete_entry' : existingA.kind,
          source: 'ai+rules',
          model: cand.model ?? existingA.model,
          reason: cand.reason || existingA.reason,
          ...(cand.evidenceQuote ? { evidenceQuote: cand.evidenceQuote } : {}),
          proposedValues: combinedValues
        });
        continue;
      }
    }
    mergedCandidates.push(cand);
  }

  const allCandidates = [...byEntryKey.values(), ...mergedCandidates];
  const validatedItems: DailyAuditItem[] = [];
  const nowIso = new Date().toISOString();

  for (const cand of allCandidates) {
    const meta = metaById.get(cand.trackerId) ?? metaByName.get(cand.tableName.toLowerCase());
    if (!meta) continue;

    if (cand.kind === 'delete_entry') {
      if (!cand.entryId) continue;
      const existingEntry = todayEntryById.get(cand.entryId);
      if (!existingEntry || existingEntry.tableName.toLowerCase() !== meta.name.toLowerCase()) continue;
      const diffs = buildDiffs(meta.contract, 'delete_entry', existingEntry.values, null);
      if (diffs.length === 0) continue;
      validatedItems.push({
        id: randomUUID(),
        localDate: targetDate,
        kind: 'delete_entry',
        status: 'pending',
        confidence: cand.confidence,
        source: cand.source,
        model: cand.model,
        trackerId: meta.id,
        tableName: meta.name,
        entryId: existingEntry.id,
        reason: cand.reason,
        ...(cand.evidenceQuote ? { evidenceQuote: cand.evidenceQuote } : {}),
        beforeValues: existingEntry.values,
        proposedValues: null,
        diffs,
        createdAt: nowIso
      });
      continue;
    }

    if (cand.kind === 'update_entry') {
      if (!cand.entryId || !cand.proposedValues) continue;
      const existingEntry = todayEntryById.get(cand.entryId);
      if (!existingEntry || existingEntry.tableName.toLowerCase() !== meta.name.toLowerCase()) continue;

      let candidateValues: Record<string, unknown> = {
        ...existingEntry.values,
        ...cand.proposedValues
      };

      // Engine math: scale derived numeric fields from baseline if quantity changed or derived fields are zero/blank
      const baselines = baselinesByTable.get(meta.name.toLowerCase());
      const baseline = baselines ? findMatchingBaseline(baselines, meta, candidateValues) : undefined;
      if (baseline && meta.derivedNumericFields.length > 0) {
        const qtyChanged =
          meta.qtyField != null &&
          !valuesEqualForField(meta.qtyField, existingEntry.values[meta.qtyField.name], candidateValues[meta.qtyField.name]);
        const derivedBlankOrZero = meta.derivedNumericFields.every(f => {
          const v = asNum(candidateValues[f.name]);
          return v === null || v === 0;
        });
        const derivedUnchangedFromBefore = meta.derivedNumericFields.every(f =>
          valuesEqualForField(f, existingEntry.values[f.name], candidateValues[f.name])
        );
        if (derivedBlankOrZero || (qtyChanged && derivedUnchangedFromBefore) || cand.source === 'ai+rules') {
          candidateValues = scaleValuesFromBaseline(meta, candidateValues, baseline);
        }
      } else if (meta.qtyField && meta.derivedNumericFields.length > 0) {
        const beforeQty = asNum(existingEntry.values[meta.qtyField.name]);
        const afterQty = asNum(candidateValues[meta.qtyField.name]);
        const unitChanged =
          meta.unitField != null &&
          !valuesEqualForField(meta.unitField, existingEntry.values[meta.unitField.name], candidateValues[meta.unitField.name]);
        const derivedUnchangedFromBefore = meta.derivedNumericFields.every(f =>
          valuesEqualForField(f, existingEntry.values[f.name], candidateValues[f.name])
        );
        if (
          beforeQty !== null &&
          beforeQty > 0 &&
          afterQty !== null &&
          afterQty > 0 &&
          beforeQty !== afterQty &&
          !unitChanged &&
          derivedUnchangedFromBefore
        ) {
          const ratio = afterQty / beforeQty;
          const scaled: Record<string, unknown> = { ...candidateValues };
          for (const f of meta.derivedNumericFields) {
            const cur = asNum(existingEntry.values[f.name]);
            if (cur !== null) {
              scaled[f.name] = Math.round(cur * ratio * 100) / 100;
            }
          }
          candidateValues = scaled;
        }
      }

      // Run deterministic registered fill rules when fill fields are still blank
      if (meta.settings.fills?.length) {
        const fillRes = await fillFromRules(
          meta.settings.fills,
          candidateValues,
          { pool, workspace, owner: username },
          meta.fields.map(f => f.name)
        ).catch(() => null);
        if (fillRes && 'values' in fillRes) {
          candidateValues = fillRes.values;
        }
      }

      let parsedValues: Record<string, unknown>;
      try {
        parsedValues = parseEntryValues(meta.contract, candidateValues);
      } catch {
        continue;
      }

      const diffs = buildDiffs(meta.contract, 'update_entry', existingEntry.values, parsedValues);
      if (diffs.length === 0) continue;

      // Never flag a pure keyField rename when the stored row ALREADY uses an established canonical label from historical keyBaselines
      // and the proposed label is NOT an established baseline (e.g., reverting a unified series label back to casual chat wording).
      if (
        meta.keyField &&
        diffs.length === 1 &&
        diffs[0]?.field === meta.keyField &&
        baselines &&
        baselines.size > 0
      ) {
        const beforeKeyNorm = normalizeKeyText(existingEntry.values[meta.keyField]);
        const afterKeyNorm = normalizeKeyText(parsedValues[meta.keyField]);
        const beforeIsEstablished = [...baselines.values()].some(b => normalizeKeyText(b.keyLabel) === beforeKeyNorm);
        const afterIsEstablished = [...baselines.values()].some(b => normalizeKeyText(b.keyLabel) === afterKeyNorm);
        if (beforeIsEstablished && !afterIsEstablished) {
          continue;
        }
      }

      validatedItems.push({
        id: randomUUID(),
        localDate: targetDate,
        kind: 'update_entry',
        status: 'pending',
        confidence: cand.confidence,
        source: cand.source,
        model: cand.model,
        trackerId: meta.id,
        tableName: meta.name,
        entryId: existingEntry.id,
        reason: cand.reason,
        ...(cand.evidenceQuote ? { evidenceQuote: cand.evidenceQuote } : {}),
        beforeValues: existingEntry.values,
        proposedValues: parsedValues,
        diffs,
        createdAt: nowIso
      });
      continue;
    }

    if (cand.kind === 'create_entry') {
      if (!cand.proposedValues) continue;
      let candidateValues: Record<string, unknown> = {
        [meta.timeField]: targetDate,
        ...cand.proposedValues
      };

      // Guard against creating an entry that already exists in todayEntries (including keyless daily summary/reading tables)
      const alreadyLogged = todayEntries.some(existing => {
        if (existing.tableName.toLowerCase() !== meta.name.toLowerCase()) return false;
        if (meta.keyField) {
          return namesMatch(existing.values[meta.keyField], candidateValues[meta.keyField]);
        }
        const numFields = meta.fields.filter(f => numericTypes.has(f.type) && f.name !== meta.timeField);
        return numFields.length > 0 && numFields.some(f => !blank(existing.values[f.name]));
      });
      if (alreadyLogged) continue;

      // Engine math: scale derived numeric fields from historical baseline if missing/zero
      const baselines = baselinesByTable.get(meta.name.toLowerCase());
      const baseline = baselines ? findMatchingBaseline(baselines, meta, candidateValues) : undefined;
      if (baseline && meta.derivedNumericFields.length > 0) {
        const derivedMissing = meta.derivedNumericFields.every(f => {
          const v = asNum(candidateValues[f.name]);
          return v === null || v === 0;
        });
        if (derivedMissing) {
          candidateValues = scaleValuesFromBaseline(meta, candidateValues, baseline);
        }
      }

      // Run registered fill rules when configured
      if (meta.settings.fills?.length) {
        const fillRes = await fillFromRules(
          meta.settings.fills,
          candidateValues,
          { pool, workspace, owner: username, ...(cand.evidenceQuote ? { text: cand.evidenceQuote } : {}) },
          meta.fields.map(f => f.name)
        ).catch(() => null);
        if (fillRes && 'values' in fillRes) {
          candidateValues = fillRes.values;
        }
      }

      let parsedValues: Record<string, unknown>;
      try {
        parsedValues = parseEntryValues(meta.contract, candidateValues);
      } catch {
        continue;
      }

      const diffs = buildDiffs(meta.contract, 'create_entry', null, parsedValues);
      if (diffs.length === 0) continue;

      validatedItems.push({
        id: randomUUID(),
        localDate: targetDate,
        kind: 'create_entry',
        status: 'pending',
        confidence: cand.confidence,
        source: cand.source,
        model: cand.model,
        trackerId: meta.id,
        tableName: meta.name,
        entryId: null,
        reason: cand.reason,
        ...(cand.evidenceQuote ? { evidenceQuote: cand.evidenceQuote } : {}),
        beforeValues: null,
        proposedValues: parsedValues,
        diffs,
        createdAt: nowIso
      });
    }
  }

  const stageACount = validatedItems.filter(i => i.source === 'rules' || i.source === 'ai+rules').length;
  const stageBCount = validatedItems.filter(i => i.source === 'ai' || i.source === 'ai+rules').length;

  if (dryRun) {
    const previewBucket: StoredDailyAuditBucket = {
      ...bucket,
      items: [...validatedItems, ...bucket.items]
    };
    return {
      ran: true,
      localDate: targetDate,
      silent: validatedItems.length === 0 && bucket.items.filter(i => i.status === 'pending').length === 0,
      newFindings: validatedItems.length,
      stageACount,
      stageBCount,
      model: modelUsed,
      tokenEstimate,
      items: validatedItems,
      audit: toPublicState(previewBucket)
    };
  }

  // Deduplicate against existing pending OR previously dismissed items for targetDate so dismissed items never pop back up on re-run!
  let addedCount = 0;
  const savedBucket = await saveDailyAuditBucket(pool, workspace, username, prev => {
    const existingForDate = prev.items.filter(
      item => (item.status === 'pending' || item.status === 'dismissed') && item.localDate === targetDate
    );
    const dedupedNew: DailyAuditItem[] = [];
    for (const candidate of validatedItems) {
      const duplicate = existingForDate.some(existing => {
        if (existing.kind !== candidate.kind) return false;
        if (existing.tableName.toLowerCase() !== candidate.tableName.toLowerCase()) return false;
        if (candidate.entryId && existing.entryId) return candidate.entryId === existing.entryId;
        return JSON.stringify(existing.proposedValues) === JSON.stringify(candidate.proposedValues);
      });
      if (!duplicate) {
        dedupedNew.push(candidate);
      }
    }
    addedCount = dedupedNew.length;
    const checkedIso = new Date().toISOString();
    return {
      ...prev,
      config: {
        ...prev.config,
        lastCheckedDate: targetDate,
        updatedAt: checkedIso
      },
      items: [...dedupedNew, ...prev.items],
      runs: [
        ...(prev.runs ?? []),
        {
          localDate: targetDate,
          checkedAt: checkedIso,
          proposedCount: dedupedNew.length,
          stageACount,
          stageBCount,
          silent: dedupedNew.length === 0,
          model: modelUsed
        }
      ]
    };
  });

  const publicState = toPublicState(savedBucket);
  return {
    ran: true,
    localDate: targetDate,
    silent: addedCount === 0 && publicState.pendingCount === 0,
    newFindings: addedCount,
    stageACount,
    stageBCount,
    model: modelUsed,
    tokenEstimate,
    items: validatedItems,
    audit: publicState
  };
}

export async function decideDailyAuditItem(
  pool: Pool,
  workspace: string,
  username: string,
  rawInput: unknown
): Promise<{ applied: number; dismissed: number; audit: DailyAuditPublicState }> {
  const input = dailyAuditDecideInputSchema.parse(rawInput);
  if ((input.action === 'approve' || input.action === 'dismiss') && !input.itemId) {
    throw new Error('itemId is required for approve or dismiss');
  }

  const root = await loadProfileRoot(pool, workspace);
  const bucket = parseDailyAuditBucket(root, username);
  const nowIso = new Date().toISOString();

  const targetItems = bucket.items.filter(item => {
    if (item.status !== 'pending') return false;
    if (input.action === 'approve_all') return true;
    return item.id === input.itemId;
  });

  if (input.action !== 'approve_all' && targetItems.length === 0) {
    throw new Error('Audit item not found or already decided');
  }

  const statusUpdates = new Map<string, { status: 'approved' | 'dismissed'; proposedValues?: Record<string, unknown> | null }>();
  let applied = 0;
  let dismissed = 0;

  for (const item of targetItems) {
    if (input.action === 'dismiss') {
      statusUpdates.set(item.id, { status: 'dismissed' });
      dismissed += 1;
      continue;
    }

    const mergedValues: Record<string, unknown> = {
      ...(item.proposedValues ?? {}),
      ...(input.action === 'approve' && input.overrideValues ? input.overrideValues : {})
    };

    if (item.kind === 'update_entry') {
      if (!item.entryId) {
        statusUpdates.set(item.id, { status: 'dismissed' });
        dismissed += 1;
        continue;
      }
      try {
        const updated = await correctEntry(pool, workspace, username, item.entryId, mergedValues);
        statusUpdates.set(item.id, { status: 'approved', proposedValues: updated.values });
        applied += 1;
      } catch (err) {
        if (err instanceof Error && err.message === 'entry unavailable') {
          statusUpdates.set(item.id, { status: 'dismissed' });
          dismissed += 1;
        } else {
          throw err;
        }
      }
    } else if (item.kind === 'create_entry') {
      const trackers = await listTrackers(pool, workspace, username).catch(() => []);
      const tracker = trackers.find(t => t.id === item.trackerId || t.name.toLowerCase() === item.tableName.toLowerCase());
      if (tracker) {
        const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
        const settings = await readTableSettings(pool, workspace, username, tracker.id).catch(() => ({ blocks: [], calculations: [] } as TableSettings));
        const keyField = detectKeyFieldForTable(contract.fields, contract.timeField, settings);
        const existingRows = await pool
          .query<{ values: Record<string, unknown> }>(
            `SELECT values FROM tracker_entries WHERE workspace = $1 AND tracker_id = $2 AND values->>$3 = $4 LIMIT 80`,
            [workspace, tracker.id, contract.timeField, item.localDate]
          )
          .then(res => res.rows)
          .catch(() => []);
        const alreadyPresent = existingRows.some(r => {
          const vals = isPlainRecord(r.values) ? r.values : {};
          if (keyField) return namesMatch(vals[keyField], mergedValues[keyField]);
          const numFields = contract.fields.filter(f => numericTypes.has(f.type) && f.name !== contract.timeField);
          return numFields.length > 0 && numFields.some(f => !blank(vals[f.name]));
        });
        if (alreadyPresent) {
          statusUpdates.set(item.id, { status: 'dismissed' });
          dismissed += 1;
          continue;
        }
      }
      const saved = await saveEntry(
        pool,
        workspace,
        username,
        username,
        item.trackerId,
        mergedValues,
        `${item.localDate}T12:00:00.000Z`,
        bucket.config.timeZone || 'Asia/Kolkata',
        `audit-create-${item.id}`
      );
      statusUpdates.set(item.id, { status: 'approved', proposedValues: saved.values });
      applied += 1;
    } else if (item.kind === 'delete_entry') {
      if (!item.entryId) {
        statusUpdates.set(item.id, { status: 'dismissed' });
        dismissed += 1;
        continue;
      }
      try {
        await removeEntry(pool, workspace, username, item.entryId);
        statusUpdates.set(item.id, { status: 'approved' });
        applied += 1;
      } catch (err) {
        if (err instanceof Error && err.message === 'entry unavailable') {
          statusUpdates.set(item.id, { status: 'dismissed' });
          dismissed += 1;
        } else {
          throw err;
        }
      }
    }
  }

  const nextBucket = await saveDailyAuditBucket(pool, workspace, username, prev => ({
    ...prev,
    items: prev.items.map(existing => {
      const decision = statusUpdates.get(existing.id);
      if (!decision) return existing;
      return {
        ...existing,
        status: decision.status,
        ...(decision.proposedValues !== undefined ? { proposedValues: decision.proposedValues } : {}),
        decidedAt: nowIso
      };
    })
  }));

  await emitAuditTelemetry(pool, workspace, username, 'daily_audit_decision', {
    action: input.action,
    itemId: input.itemId ?? null,
    applied,
    dismissed
  });

  return {
    applied,
    dismissed,
    audit: toPublicState(nextBucket)
  };
}

export async function recordImplicitRowCorrection(
  pool: Pool,
  workspace: string,
  username: string,
  params: {
    entryId: string;
    trackerId: string;
    action: 'edited' | 'removed';
    beforeValues?: Record<string, unknown> | null | undefined;
    afterValues?: Record<string, unknown> | null | undefined;
    existingEntry?: {
      createdAt?: Date | string | undefined;
      occurredAt?: Date | string | undefined;
      retryKey?: string | undefined;
      timeZone?: string | undefined;
      values?: Record<string, unknown> | undefined;
    } | null | undefined;
  }
): Promise<boolean> {
  try {
    let createdAtDate: Date | undefined;
    let retryKey = params.existingEntry?.retryKey;
    let timeZone = params.existingEntry?.timeZone ?? 'UTC';
    let beforeVals = params.beforeValues ?? params.existingEntry?.values ?? null;

    if (params.existingEntry?.createdAt) {
      createdAtDate =
        params.existingEntry.createdAt instanceof Date
          ? params.existingEntry.createdAt
          : new Date(params.existingEntry.createdAt);
    }

    if (!createdAtDate || retryKey === undefined) {
      const { rows } = await pool.query<{
        created_at: Date | string;
        retry_key: string;
        time_zone: string;
        values: unknown;
      }>(
        `SELECT created_at, retry_key, time_zone, values
         FROM tracker_entries
         WHERE id = $1 AND workspace = $2 AND owner = $3
         LIMIT 1`,
        [params.entryId, workspace, username]
      );
      const row = rows[0];
      if (row) {
        createdAtDate = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
        retryKey = row.retry_key;
        timeZone = row.time_zone || timeZone;
        if (!beforeVals && isPlainRecord(row.values)) beforeVals = row.values;
      } else if (params.existingEntry?.occurredAt && !createdAtDate) {
        createdAtDate =
          params.existingEntry.occurredAt instanceof Date
            ? params.existingEntry.occurredAt
            : new Date(params.existingEntry.occurredAt);
      }
    }

    if (!createdAtDate || Number.isNaN(createdAtDate.getTime())) return false;
    const ageMs = Date.now() - createdAtDate.getTime();
    if (ageMs < -60_000 || ageMs > 15 * 60 * 1000) return false;
    const cleanRetry = String(retryKey ?? '');
    if (cleanRetry.startsWith('sheet-') || cleanRetry.startsWith('audit-')) return false;

    const trackers = await listTrackers(pool, workspace, username).catch(() => []);
    const tracker = trackers.find(t => t.id === params.trackerId);
    const tableName = tracker?.name ?? 'Table';
    const nowIso = new Date().toISOString();
    const localDate = tracker && beforeVals
      ? entryLocalDate(beforeVals, tracker.timeField, createdAtDate, timeZone)
      : safeDateInZone(nowIso, timeZone);

    const record: ImplicitCorrectionItem = {
      id: randomUUID(),
      localDate,
      trackerId: params.trackerId,
      tableName,
      entryId: params.entryId,
      action: params.action,
      beforeValues: beforeVals,
      afterValues: params.afterValues ?? null,
      createdAt: nowIso
    };

    await saveDailyAuditBucket(pool, workspace, username, prev => ({
      ...prev,
      corrections: [record, ...prev.corrections]
    }));

    // Attach implicit thumb-down signal to most recent conversation_exchanges row within 15 minutes
    try {
      const { rows: recentEx } = await pool.query<{ id: string }>(
        `SELECT id
         FROM conversation_exchanges
         WHERE workspace = $1 AND owner = $2
           AND started_at >= now() - interval '15 minutes'
         ORDER BY started_at DESC
         LIMIT 1`,
        [workspace, username]
      );
      const exId = recentEx[0]?.id;
      if (exId) {
        await insertConversationSignal(pool, workspace, username, exId, 'thumb-down', 'implicit-sheet-correction');
      }
    } catch {
      // Best-effort conversation signal
    }

    await emitAuditTelemetry(pool, workspace, username, 'chat_row_corrected', {
      trackerId: params.trackerId,
      tableName,
      entryId: params.entryId,
      action: params.action,
      ageMs
    });

    return true;
  } catch {
    return false;
  }
}

export async function inspectEntryBeforeSheetMutation(
  pool: Pool,
  workspace: string,
  username: string,
  entryId: string
): Promise<{
  id: string;
  trackerId: string;
  values: Record<string, unknown>;
  occurredAt: Date;
  createdAt?: Date;
  retryKey?: string;
  timeZone: string;
} | undefined> {
  try {
    const { rows } = await pool.query<{
      id: string;
      trackerId: string;
      values: Record<string, unknown>;
      occurredAt: Date;
      createdAt: Date;
      retryKey: string;
      timeZone: string;
    }>(
      `SELECT id,
              tracker_id AS "trackerId",
              values,
              occurred_at AS "occurredAt",
              created_at AS "createdAt",
              retry_key AS "retryKey",
              time_zone AS "timeZone"
       FROM tracker_entries
       WHERE id = $1 AND workspace = $2 AND owner = $3
       LIMIT 1`,
      [entryId, workspace, username]
    );
    if (rows[0]) return rows[0];
  } catch {
    // Fallback to selectTrackerEntry if created_at/retry_key query fails
  }
  return selectTrackerEntry(pool, workspace, username, entryId).catch(() => undefined);
}

function currentHourInZone(now: Date, timeZone: string): number {
  try {
    const formatted = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hour12: false
    }).format(now);
    const hr = Number.parseInt(formatted, 10);
    return Number.isFinite(hr) ? hr % 24 : now.getUTCHours();
  } catch {
    return now.getUTCHours();
  }
}

export async function runScheduledDailyAudits(
  pool: Pool,
  generate?: AuditGenerate,
  fallbackGenerate?: AuditGenerate,
  now = new Date()
): Promise<number> {
  const candidates = new Map<string, { workspace: string; username: string; value: unknown }>();

  const profileRows = await pool
    .query<{ workspace: string; value: unknown }>(
      `SELECT workspace, value FROM personal_profile LIMIT 200`
    )
    .then(res => res.rows)
    .catch(() => []);

  const profileByWorkspace = new Map<string, unknown>();
  for (const row of profileRows) {
    profileByWorkspace.set(row.workspace, row.value);
    if (isPlainRecord(row.value) && isPlainRecord(row.value.dailyAuditByUser)) {
      for (const username of Object.keys(row.value.dailyAuditByUser)) {
        candidates.set(`${row.workspace}\0${username}`, {
          workspace: row.workspace,
          username,
          value: row.value
        });
      }
    }
  }

  const deviceRows = await pool
    .query<{ workspace: string; username: string }>(
      `SELECT DISTINCT workspace, username FROM device_logins LIMIT 200`
    )
    .then(res => res.rows)
    .catch(() => []);

  for (const dev of deviceRows) {
    const key = `${dev.workspace}\0${dev.username}`;
    if (!candidates.has(key)) {
      candidates.set(key, {
        workspace: dev.workspace,
        username: dev.username,
        value: profileByWorkspace.get(dev.workspace) ?? {}
      });
    }
  }

  const ownerRows = await pool
    .query<{ workspace: string; owner: string }>(
      `SELECT workspace, owner FROM personal_runtime_owner LIMIT 200`
    )
    .then(res => res.rows)
    .catch(() => []);

  for (const own of ownerRows) {
    const key = `${own.workspace}\0${own.owner}`;
    if (!candidates.has(key)) {
      candidates.set(key, {
        workspace: own.workspace,
        username: own.owner,
        value: profileByWorkspace.get(own.workspace) ?? {}
      });
    }
  }

  let executed = 0;
  for (const target of candidates.values()) {
    const bucket = parseDailyAuditBucket(target.value, target.username);
    if (!bucket.config.enabled) continue;
    const localDate = safeDateInZone(now.toISOString(), bucket.config.timeZone);
    if (bucket.config.lastCheckedDate === localDate) continue;
    const hour = currentHourInZone(now, bucket.config.timeZone);
    if (hour < bucket.config.hour) continue;

    try {
      await runDailyAuditForUser(pool, target.workspace, target.username, {
        localDate,
        dryRun: false,
        ...(generate ? { generate } : {}),
        ...(fallbackGenerate ? { fallbackGenerate } : {})
      });
      executed += 1;
    } catch {
      // Non-fatal per-user scheduled audit error
    }
  }

  return executed;
}

const AUDIT_CHECK_INTERVAL_MS = 15 * 60 * 1000;
let auditTimer: ReturnType<typeof setInterval> | undefined;

export function startDailyAudits(
  pool: Pool,
  generate?: AuditGenerate,
  fallbackGenerate?: AuditGenerate
): void {
  if (auditTimer) return;
  auditTimer = setInterval(() => {
    void runScheduledDailyAudits(pool, generate, fallbackGenerate).catch(() => {
      // Non-fatal background audit check
    });
  }, AUDIT_CHECK_INTERVAL_MS);
  auditTimer.unref();
}

export function stopDailyAudits(): void {
  if (auditTimer) clearInterval(auditTimer);
  auditTimer = undefined;
}
