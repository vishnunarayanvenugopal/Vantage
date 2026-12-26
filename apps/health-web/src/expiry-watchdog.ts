import type { Pool } from 'pg';
import { listIndexedDocuments, searchDocumentArchives, type DocumentArchive } from './drive-vault.js';
import { dayToEpochDays } from './goal-forecast.js';
import { selectTrackerEntries } from './store-adapter.js';
import { listTrackers, trackerContract } from './trackers.js';

/**
 * Proactive due-date watchdog. Pure date arithmetic, no model call.
 * Code knows a table, a field, a field type, a date and a document record. It knows no subject.
 * A field counts as a due date when its name or label matches the pattern below, or when it is a
 * secondary date column that is still ahead. The pattern is the only place words appear and it can be replaced by the caller.
 */

export const DUE_FIELD_PATTERN = /due|expir|renew|valid_until|maturity/i;
export const WATCH_HORIZON_DAYS = 30;
export const OVERDUE_LOOKBACK_DAYS = 90;

export type Urgency = 'overdue' | 'due_1d' | 'due_7d' | 'due_30d';

export type WatchDocument = { archiveId: string; name: string; webViewLink: string };

export type WatchItem = {
  kind: 'row' | 'document';
  title: string;
  /** `YYYY-MM-DD`. */
  date: string;
  daysAway: number;
  urgency: Urgency;
  tableName?: string;
  fieldName?: string;
  entryId?: string;
  document?: WatchDocument;
};

export type WatchTable = {
  name: string;
  timeField: string;
  fields: Array<{ name: string; label?: string; type: string }>;
  rows: Array<{ id: string; values: Record<string, unknown> }>;
};

export function urgencyFor(daysAway: number): Urgency {
  if (daysAway < 0) return 'overdue';
  if (daysAway <= 1) return 'due_1d';
  if (daysAway <= 7) return 'due_7d';
  return 'due_30d';
}

function asDay(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim().slice(0, 10) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(dayToEpochDays(text)) ? text : null;
}

function inRange(daysAway: number, lookback: number, horizon: number): boolean {
  return daysAway >= -lookback && daysAway <= horizon;
}

export type ScanOptions = { today: string; horizonDays?: number; overdueLookbackDays?: number; fieldPattern?: RegExp };

/** Pure scan over rows and document records already loaded. */
export function scanExpiries(input: { tables: WatchTable[]; documents: DocumentArchive[] }, opts: ScanOptions): { totalUpcoming: number; items: WatchItem[] } {
  const horizon = opts.horizonDays ?? WATCH_HORIZON_DAYS;
  const lookback = opts.overdueLookbackDays ?? OVERDUE_LOOKBACK_DAYS;
  const pattern = opts.fieldPattern ?? DUE_FIELD_PATTERN;
  const todayEpoch = dayToEpochDays(opts.today);
  const items: WatchItem[] = [];

  for (const table of input.tables) {
    const labelField = table.fields.find(f => f.type === 'text' && f.name !== table.timeField)?.name;
    for (const field of table.fields) {
      if (field.type !== 'date' || field.name === table.timeField) continue;
      const named = pattern.test(field.name) || pattern.test(field.label ?? '');
      // The newest date per named item wins, so a renewed item is not reported for its old date.
      const best = new Map<string, WatchItem>();
      for (const row of table.rows) {
        const date = asDay(row.values[field.name]);
        if (!date) continue;
        const daysAway = dayToEpochDays(date) - todayEpoch;
        const title = (labelField && row.values[labelField] != null ? String(row.values[labelField]).trim() : '') || `${table.name} (${field.label || field.name})`;
        const key = title.toLowerCase();
        const prior = best.get(key);
        if (prior && prior.daysAway >= daysAway) continue;
        best.set(key, { kind: 'row', title, date, daysAway, urgency: urgencyFor(daysAway), tableName: table.name, fieldName: field.name, entryId: row.id });
      }
      for (const item of best.values()) {
        // A column not named like a due date only counts while it is still ahead.
        if (inRange(item.daysAway, named ? lookback : 0, horizon)) items.push(item);
      }
    }
  }

  for (const doc of input.documents) {
    const raw = doc as DocumentArchive & { expiryDate?: unknown };
    const date = asDay(raw.expiryDate) ?? asDay(doc.documentDate);
    if (!date) continue;
    const daysAway = dayToEpochDays(date) - todayEpoch;
    // A plain document date counts only while it is ahead; an explicit expiry date may also be overdue.
    if (!inRange(daysAway, asDay(raw.expiryDate) ? lookback : 0, horizon)) continue;
    items.push({
      kind: 'document',
      title: doc.name,
      date,
      daysAway,
      urgency: urgencyFor(daysAway),
      document: { archiveId: doc.archiveId, name: doc.name, webViewLink: doc.webViewLink }
    });
  }

  for (const item of items) {
    if (item.kind !== 'row' || item.document) continue;
    const hit = searchDocumentArchives(input.documents, item.title, 1)[0];
    if (hit && hit.score > 0) item.document = { archiveId: hit.archiveId, name: hit.name, webViewLink: hit.webViewLink };
  }

  items.sort((a, b) => a.daysAway - b.daysAway || a.title.localeCompare(b.title));
  return { totalUpcoming: items.length, items };
}

/** Loads one person's tables and document index, then scans them. */
export async function runExpiryWatchdogForUser(pool: Pool, workspace: string, owner: string, today: string): Promise<{ totalUpcoming: number; items: WatchItem[] }> {
  const trackers = await listTrackers(pool, workspace, owner);
  const tables: WatchTable[] = [];
  for (const tr of trackers) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    if (!contract.fields.some(f => f.type === 'date' && f.name !== contract.timeField)) continue;
    const rows = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 500).catch(() => []);
    tables.push({
      name: tr.name,
      timeField: contract.timeField,
      fields: contract.fields.map(f => ({ name: f.name, label: f.label, type: f.type })),
      rows: rows.map(r => ({ id: String(r.id), values: (r.values ?? {}) as Record<string, unknown> }))
    });
  }
  const documents = await listIndexedDocuments(pool, workspace, owner).catch(() => []);
  return scanExpiries({ tables, documents }, { today });
}
