import type { Pool } from 'pg';
import type { NotificationPreferencesPatch, ReminderProposalOperation } from './reminder-notifications.js';
import type { FieldChangePreview, FieldChangeRequest } from './table-field-change.js';
import type { TableChangeRequest, ChangePreview } from './table-change.js';
import type { TableRow } from './table-query.js';
import type { TrackerChoiceChange, TrackerField, TrackerFieldConvert, TrackerLimitChange } from './trackers.js';

type NonTrackerInitial =
  | 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h' | 'i' | 'j' | 'k' | 'l' | 'm'
  | 'n' | 'o' | 'p' | 'q' | 'r' | 's' | 'u' | 'v' | 'w' | 'x' | 'y' | 'z';

/** Retired legacy pending records kept loadable so older stored rows clear cleanly. */
export type PendingRetiredCommit = { kind: `${NonTrackerInitial}${string}-commit`; [key: string]: unknown };
export type PendingRetiredDraft = { kind: `${string}-draft`; [key: string]: unknown };
export type PendingRetired = { kind: 'retired'; [key: string]: unknown } | PendingRetiredCommit | PendingRetiredDraft;

export type PendingTracker = { kind: 'tracker-commit'; trackerId: string; name: string; values: Record<string, unknown>; occurredAt: string; timeZone: string; idempotencyKey: string };
export type PendingTrackerEntry = { values: Record<string, unknown>; occurredAt: string; timeZone: string; idempotencyKey: string };
export type PendingTrackerBatch = { kind: 'tracker-batch'; trackerId: string; name: string; entries: PendingTrackerEntry[] };
export type PendingTrackerCreate = { kind: 'tracker-create'; contract: { name: string; timeField: string; fields: unknown[] } };
export type PendingTrackerCorrect = { kind: 'tracker-correct'; entryId: string; name: string; values: Record<string, unknown> };
export type PendingTrackerRevise = {
  kind: 'tracker-revise';
  name: string;
  add?: TrackerField;
  remove?: string;
  limit?: TrackerLimitChange;
  choices?: TrackerChoiceChange;
  convert?: TrackerFieldConvert;
};
export type PendingRemove = { kind: 'entry-remove'; table: string; id?: string; date?: string };
export type PendingBlock = { kind: 'block-save'; id: string; draw: string; base: string; describe: string; recipe?: string[] };
export type PendingRecord = { kind: 'record-add'; name: string; value: number; note: string };
export type PendingMeasureLink = { kind: 'measure-link'; item: string; measure: string; perAmount: number; unit: string };
export type PendingBlockPromote = { kind: 'block-promote'; name: string };
export type ChangePreviewView = { text: string; count: number; examples: ChangePreview['examples'] };
export type PendingTableChange = {
  kind: 'table-change';
  trackerId: string;
  table: string;
  request: TableChangeRequest;
  before: TableRow[];
  after: TableRow[];
  preview: ChangePreviewView;
};
export type PendingTableFieldChange = {
  kind: 'table-field-change';
  table: string;
  request: FieldChangeRequest;
  preview: ChangePreviewView;
  field: FieldChangePreview;
};
/** A goal as proposed with a table: the stored goal without its id, owner and table. */
export type PendingSetupGoal = Record<string, unknown>;
/**
 * One staged change to what is stored for a table: the table itself when it is new, its goals,
 * and its stored record (label field, blocks, calculations). One yes saves all of it.
 */
export type PendingTableSetup = {
  kind: 'table-setup';
  table: string;
  /** Set when the table does not exist yet. */
  contract?: { name: string; timeField: string; fields: unknown[] };
  goals: PendingSetupGoal[];
  /** Ids of stored goals this change removes. */
  dropGoals: string[];
  /** The whole record as it will be stored. Left out when the record does not change. */
  record?: unknown;
  /** Set when this change puts back what was stored before the last approved change. */
  restore?: true;
  preview: ChangePreviewView;
};
/** One named number for the profile. */
export type PendingProfileValue = { kind: 'profile-value'; name: string; value: number; unit?: string };
export type PendingTableUndo = { kind: 'table-undo'; tableName: string; trackerId?: string; column?: boolean; summary?: string };
export type PendingTrackerRename = { kind: 'tracker-rename'; from: string; to: string };
export type PendingTrackerRemove = { kind: 'tracker-remove'; name: string; rows?: number; goals?: number };
export type PendingTrackerRecover = { kind: 'tracker-recover'; name: string };
export type PendingPageUpdate = { kind: 'page-update'; board: string; nextName?: string; expectedRevision: number; pageSpec: unknown; summary: string };
export type PendingPageRemove = { kind: 'page-remove'; board: string };
export type PendingReminderChange = {
  kind: 'reminder-change';
  preferencesPatch?: NotificationPreferencesPatch;
  operations: ReminderProposalOperation[];
  summary: string;
};
export type PendingRelationshipChange = {
  kind: 'relationship-change';
  op: 'share' | 'revoke';
  contact: string;
  relationLabel: string;
  ownerDisplayName?: string;
  ownerAlias?: string;
  summary: string;
};

export type Pending =
  | PendingTableSetup
  | PendingProfileValue
  | PendingTableUndo
  | PendingTrackerRename
  | PendingTrackerRemove
  | PendingTrackerRecover
  | PendingPageUpdate
  | PendingPageRemove
  | PendingReminderChange
  | PendingRelationshipChange
  | PendingRetired
  | PendingTracker
  | PendingTrackerBatch
  | PendingTrackerCreate
  | PendingTrackerCorrect
  | PendingTrackerRevise
  | PendingRemove
  | PendingBlock
  | PendingRecord
  | PendingMeasureLink
  | PendingBlockPromote
  | PendingTableChange
  | PendingTableFieldChange;

const dbColumnKinds = new Set<string>([
  'tracker-commit', 'tracker-batch', 'tracker-create', 'tracker-correct', 'tracker-revise',
  'entry-remove', 'block-save', 'record-add', 'measure-link', 'block-promote',
  'table-change', 'table-field-change', 'table-setup', 'profile-value'
]);

const extendedActiveKinds = new Set<string>([
  'table-undo', 'tracker-rename', 'tracker-remove', 'tracker-recover', 'page-update', 'page-remove', 'reminder-change', 'relationship-change'
]);

function isRetiredStoreKind(kind: string): boolean {
  return /^[a-z]+-(?:commit|draft)$/.test(kind) && kind !== 'tracker-commit';
}

function decodePendingRow(rowKind: unknown, rawPayload: unknown): Pending | undefined {
  const kind = String(rowKind ?? '');
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) return undefined;
  const payload = rawPayload as Pending;
  if (typeof payload.kind !== 'string') return undefined;
  if (extendedActiveKinds.has(payload.kind) && (kind === 'table-setup' || kind === payload.kind)) {
    return payload;
  }
  if ((dbColumnKinds.has(kind) || isRetiredStoreKind(kind)) && payload.kind === kind) {
    return payload;
  }
  return undefined;
}

export const retiredPendingNotice = 'An older waiting change can no longer be saved here and was cleared. Nothing was saved from it.';

export function isRetiredPending(pending: { kind: string; table?: unknown }): boolean {
  if (extendedActiveKinds.has(pending.kind)) return false;
  if (!dbColumnKinds.has(pending.kind)) return true;
  return pending.kind === 'entry-remove' && pending.table !== 'tracker';
}

/** Remove every waiting change of a retired kind. Returns how many were removed. */
export async function clearRetiredPending(pool: Pool, workspace: string): Promise<number> {
  const { rows } = await pool.query('SELECT kind, payload, table_key FROM conversation_pending WHERE workspace=$1', [workspace]);
  let cleared = 0;
  for (const row of rows) {
    const payload = (row.payload ?? {}) as { kind?: unknown; table?: unknown };
    const effectiveKind = typeof payload.kind === 'string' && extendedActiveKinds.has(payload.kind)
      ? payload.kind
      : String(row.kind);
    if (!isRetiredPending({ kind: effectiveKind, table: payload.table })) continue;
    await pool.query('DELETE FROM conversation_pending WHERE workspace=$1 AND table_key=$2', [workspace, String(row.table_key ?? 'workspace')]);
    cleared += 1;
  }
  return cleared;
}

export async function loadPending(pool: Pool, workspace: string): Promise<Pending | undefined> {
  const row = await loadPendingRow(pool, workspace);
  return row?.pending;
}

export async function loadPendingRow(pool: Pool, workspace: string): Promise<{ pending: Pending; tableKey: string; threadId?: string } | undefined> {
  const { rows } = await pool.query('SELECT kind, payload, table_key, thread_id FROM conversation_pending WHERE workspace=$1 ORDER BY updated_at DESC', [workspace]);
  const row = rows[0];
  if (!row) return undefined;
  const pending = decodePendingRow(row.kind, row.payload);
  if (!pending) return undefined;
  return {
    pending,
    tableKey: String(row.table_key ?? 'workspace'),
    ...(row.thread_id ? { threadId: String(row.thread_id) } : {})
  };
}

/** Every waiting change of a workspace, oldest first. */
export async function loadPendingRows(pool: Pool, workspace: string): Promise<Array<{ pending: Pending; tableKey: string; threadId?: string }>> {
  const { rows } = await pool.query('SELECT kind, payload, table_key, thread_id FROM conversation_pending WHERE workspace=$1 AND updated_at > now() - interval \'180 minutes\' ORDER BY updated_at ASC', [workspace]);
  return rows.flatMap(row => {
    const pending = decodePendingRow(row.kind, row.payload);
    if (!pending) return [];
    return [{ pending, tableKey: String(row.table_key ?? 'workspace'), ...(row.thread_id ? { threadId: String(row.thread_id) } : {}) }];
  });
}

export async function loadPendingByKey(pool: Pool, workspace: string, tableKey: string): Promise<Pending | undefined> {
  const { rows } = await pool.query('SELECT kind, payload FROM conversation_pending WHERE workspace=$1 AND table_key=$2 AND updated_at > now() - interval \'180 minutes\'', [workspace, tableKey]);
  const row = rows[0];
  if (!row) return undefined;
  return decodePendingRow(row.kind, row.payload);
}

function pendingFamily(kind: string): string {
  const retired = /^([a-z]+)-(?:draft|commit)$/.exec(kind);
  if (retired && retired[1] !== 'tracker') return `${retired[1]}-retired`;
  return kind;
}

export async function stagePending(pool: Pool, workspace: string, owner: string, pending: Pending, tableKey?: string, threadId?: string): Promise<{ staged: true } | { staged: false; waiting: string }> {
  if (!tableKey) {
    const current = await loadPending(pool, workspace);
    if (current && pendingFamily(current.kind) !== pendingFamily(pending.kind)) {
      return { staged: false, waiting: `Another change is already waiting (${current.kind}). It was kept. Ask yes or no before proposing a different change.` };
    }
    await pool.query('DELETE FROM conversation_pending WHERE workspace=$1', [workspace]);
    await savePending(pool, workspace, owner, pending, 'workspace', threadId);
    return { staged: true };
  }
  await savePending(pool, workspace, owner, pending, tableKey, threadId);
  return { staged: true };
}

export async function savePending(pool: Pool, workspace: string, owner: string, pending: Pending, tableKey = 'workspace', threadId?: string) {
  const storedKind = extendedActiveKinds.has(pending.kind) ? 'table-setup' : pending.kind;
  await pool.query(
    `INSERT INTO conversation_pending(workspace, owner, kind, payload, table_key, thread_id)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (workspace, table_key) DO UPDATE SET owner=EXCLUDED.owner, kind=EXCLUDED.kind, payload=EXCLUDED.payload, thread_id=EXCLUDED.thread_id, updated_at=now()`,
    [workspace, owner, storedKind, JSON.stringify(pending), tableKey, threadId ?? null]
  );
}

/** A change nobody confirmed for 180 minutes is dropped, giving plenty of time for gym/meeting follow-up nudges. */
export const pendingLifetimeMinutes = 180;

export async function clearPending(pool: Pool, workspace: string, tableKey?: string) {
  if (tableKey) await pool.query('DELETE FROM conversation_pending WHERE workspace=$1 AND table_key=$2', [workspace, tableKey]);
  else await pool.query('DELETE FROM conversation_pending WHERE workspace=$1', [workspace]);
}
