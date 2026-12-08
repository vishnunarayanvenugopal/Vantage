/**
 * Starter tables and the import of old journal rows into tables.
 *
 * The starters (name, fields, and how an old row maps to those fields) are data in table-starters.json.
 * Nothing here creates a table on its own. A table is created only by importJournalIntoTables, which the
 * person starts. syncJournalIntoExistingTables only adds rows to a table the person already has.
 *
 * What is still code, and why:
 * - "Readers of the old stores" below: three readers, one per place the old app kept rows
 *   (food_entries, weight_measurements, personal_journals). Each needs its own SQL and scoping.
 * - The value conversions (day, month, month-start, trimmed, clipped, as-is, number, hundredths).
 *   They are general, but the set is fixed here; a starter can only pick from it.
 */
import type { Pool } from 'pg';
import { z, ZodError } from 'zod';
import { personalDomain, readPersonalJournal } from './personal-journals.js';
import startersJson from './table-starters.json' with { type: 'json' };
import { listTrackers, reviseTracker, saveEntry, saveTracker, trackerContract, trackerField, type TrackerContract, type TrackerField } from './trackers.js';

// ---------------------------------------------------------------------------------------------------
// Starters: read from data
// ---------------------------------------------------------------------------------------------------

const valueRule = z.strictObject({
  /** Field on the table that receives the value. */
  field: z.string().min(1),
  /** Dotted path of the value inside the old row. */
  from: z.string().min(1),
  as: z.enum(['day', 'month', 'month-start', 'trimmed', 'clipped', 'as-is', 'number', 'hundredths']),
  /** Lowest accepted number, checked before conversion. */
  min: z.number().optional(),
  /** Highest accepted number, checked after conversion. */
  max: z.number().optional(),
  /** A row without this value is not copied. An optional value that is missing is left out. */
  required: z.boolean().default(false)
});

const importRule = z.strictObject({
  source: z.union([
    z.strictObject({ store: z.literal('food-entries') }),
    z.strictObject({ store: z.literal('weight-measurements') }),
    z.strictObject({ store: z.literal('journal'), domain: personalDomain, list: z.string().min(1) })
  ]),
  /** Start of the retry key that marks a copied row, so a second run does not copy it again. */
  keyPrefix: z.string().min(1),
  /** The table must have these fields, or nothing is copied into it. */
  needsFields: z.array(z.string().min(1)).min(1),
  /** Starter fields the explicit import adds to an existing table that lacks them. The sync never does. */
  addMissingFields: z.array(z.string().min(1)).optional(),
  /** Write newly available values onto a row that was copied earlier. */
  refreshCopied: z.boolean().optional(),
  /** 'stored' reads occurredAt and timeZone from the old row. Otherwise noon UTC on the named date field. */
  when: z.union([z.literal('stored'), z.strictObject({ noonUtcOn: z.string().min(1) })]),
  values: z.array(valueRule).min(1)
});

const starterSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().min(1),
  timeField: z.string().min(1),
  fields: z.array(trackerField).min(1),
  import: importRule.optional()
});

type ImportRule = z.infer<typeof importRule>;
type ValueRule = z.infer<typeof valueRule>;
type StarterRecord = { name: string; description: string; contract: TrackerContract; import?: ImportRule };

const starterRecords: StarterRecord[] = z.strictObject({ starters: z.array(starterSchema) }).parse(startersJson).starters.map(item => {
  const contract = trackerContract.parse({ name: item.name, timeField: item.timeField, fields: item.fields });
  return { name: contract.name, description: item.description, contract, ...(item.import ? { import: item.import } : {}) };
});

export type Starter = { name: string; description: string; timeField: string; fields: TrackerField[] };

/** The starter tables a person can ask for. Nothing is created by reading this list. */
export function listStarters(): Starter[] {
  return starterRecords.map(item => ({
    name: item.name, description: item.description, timeField: item.contract.timeField,
    fields: item.contract.fields.map(field => ({ ...field }))
  }));
}

/** The table definition for one starter, ready for saveTracker. Undefined when no starter has that name. */
export function starterContract(name: string): TrackerContract | undefined {
  const found = starterRecords.find(item => item.name.toLowerCase() === name.trim().toLowerCase());
  return found ? trackerContract.parse(found.contract) : undefined;
}

// ---------------------------------------------------------------------------------------------------
// Value conversions a starter can name
// ---------------------------------------------------------------------------------------------------

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function words(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function at(row: Record<string, unknown>, path: string): unknown {
  let current: unknown = row;
  for (const part of path.split('.')) current = record(current)?.[part];
  return current;
}

function convert(rule: ValueRule, raw: unknown): unknown {
  if (rule.as === 'day') return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined;
  if (rule.as === 'month' || rule.as === 'month-start') {
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}$/.test(raw)) return undefined;
    return rule.as === 'month' ? raw : `${raw}-01`;
  }
  if (rule.as === 'trimmed') return words(raw);
  if (rule.as === 'clipped') return words(raw)?.slice(0, 300);
  if (rule.as === 'as-is') return words(raw) ? raw : undefined;
  const number = finiteNumber(raw);
  if (number === undefined || (rule.min !== undefined && number < rule.min)) return undefined;
  const result = rule.as === 'hundredths' ? Math.round(number) / 100 : number;
  return rule.max !== undefined && result > rule.max ? undefined : result;
}

type MappedRow = { values: Record<string, unknown>; occurredAt: string; timeZone: string; retryKey: string };
type OldRow = { key: unknown; row: Record<string, unknown> };

/** One old row as table values, or undefined when a required value, the time, or the key is missing. */
function mapRow(rule: ImportRule, old: OldRow): MappedRow | undefined {
  const values: Record<string, unknown> = {};
  for (const item of rule.values) {
    const value = convert(item, at(old.row, item.from));
    if (value === undefined) {
      if (item.required) return undefined;
      continue;
    }
    values[item.field] = value;
  }
  const rawKey = words(old.key) ?? words(old.row.idempotencyKey);
  if (!rawKey) return undefined;
  let occurredAt: string | undefined;
  let timeZone: string | undefined;
  if (rule.when === 'stored') {
    occurredAt = words(old.row.occurredAt);
    timeZone = words(old.row.timeZone);
  } else {
    const day = values[rule.when.noonUtcOn];
    occurredAt = typeof day === 'string' ? `${day}T12:00:00.000Z` : undefined;
    timeZone = 'UTC';
  }
  if (!occurredAt || !timeZone) return undefined;
  return { values, occurredAt, timeZone, retryKey: `${rule.keyPrefix}:${rawKey}` };
}

// ---------------------------------------------------------------------------------------------------
// Readers of the old stores (code: each old store has its own table and scoping)
// ---------------------------------------------------------------------------------------------------

async function readOldRows(pool: Pool, workspace: string, owner: string, source: ImportRule['source']): Promise<OldRow[]> {
  if (source.store === 'food-entries') {
    const { rows } = await pool.query('SELECT retry_key, entry FROM food_entries WHERE workspace=$1', [workspace]);
    return rows.flatMap(row => { const entry = record(row.entry); return entry ? [{ key: row.retry_key, row: entry }] : []; });
  }
  if (source.store === 'weight-measurements') {
    try {
      const { rows } = await pool.query(
        'SELECT retry_key, entry FROM weight_measurements WHERE workspace=$1 AND owner=$2',
        [workspace, owner]
      );
      return rows.flatMap(row => { const entry = record(row.entry); return entry ? [{ key: row.retry_key, row: entry }] : []; });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
      if (code === '42703') return [];
      throw error;
    }
  }
  let journal: Awaited<ReturnType<typeof readPersonalJournal>> | undefined;
  try { journal = await readPersonalJournal(pool, workspace, source.domain, owner); }
  catch { return []; }
  const list = record(journal?.value)?.[source.list];
  if (!Array.isArray(list)) return [];
  return list.flatMap(item => { const row = record(item); return row ? [{ key: row.id, row }] : []; });
}

// ---------------------------------------------------------------------------------------------------
// Copying rows into a table
// ---------------------------------------------------------------------------------------------------

type StoredTracker = Awaited<ReturnType<typeof listTrackers>>[number];

function hasFields(tracker: StoredTracker, names: string[]): boolean {
  const present = new Set(tracker.fields.map(field => field.name));
  return names.every(name => present.has(name));
}

function uniqueViolation(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === '23505';
}

function skipRow(error: unknown): boolean {
  if (error instanceof ZodError) return true;
  if (error instanceof Error && error.message === 'idempotency conflict') return false;
  if (error instanceof Error && /^Missing /.test(error.message)) return true;
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code);
    return code === '22007' || code === '22008';
  }
  return false;
}

async function trackerNamed(pool: Pool, workspace: string, owner: string, name: string) {
  const rows = await listTrackers(pool, workspace, owner);
  return rows.find(row => row.name.toLowerCase() === name.toLowerCase());
}

function sameValues(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) if (left[key] !== right[key]) return false;
  return true;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function storedSignature(occurredAt: Date | string, values: unknown): string | undefined {
  const time = occurredAt instanceof Date ? occurredAt.getTime() : Date.parse(String(occurredAt));
  if (!Number.isFinite(time)) return undefined;
  return `${new Date(time).toISOString()}\u0000${canonicalJson(values)}`;
}

/** A row already copied under this retry key keeps that row. Values it lacks are written onto it. */
async function refreshCopied(
  pool: Pool, workspace: string, owner: string, values: Record<string, unknown>, retryKey: string
): Promise<boolean> {
  const present = await pool.query(
    'SELECT id, values FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND retry_key=$3',
    [workspace, owner, retryKey]
  );
  const row = present.rows[0] as { id: string; values: unknown } | undefined;
  if (!row) return false;
  const current = record(row.values) ?? {};
  const next = { ...current, ...values };
  if (!sameValues(current, next)) {
    await pool.query(
      'UPDATE tracker_entries SET values=$4::jsonb WHERE id=$1 AND workspace=$2 AND owner=$3',
      [row.id, workspace, owner, JSON.stringify(next)]
    );
  }
  return true;
}

async function copyRow(
  pool: Pool, workspace: string, owner: string, trackerId: string, row: MappedRow, seenStored?: Set<string>
): Promise<'added' | 'present' | 'skipped'> {
  const present = await pool.query(
    'SELECT 1 FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND retry_key=$3',
    [workspace, owner, row.retryKey]
  );
  if ((present.rowCount ?? 0) > 0) return 'present';
  const signature = seenStored ? storedSignature(row.occurredAt, row.values) : undefined;
  if (signature && seenStored?.has(signature)) return 'present';
  try {
    await saveEntry(pool, workspace, owner, owner, trackerId, row.values, row.occurredAt, row.timeZone, row.retryKey);
    if (signature) seenStored?.add(signature);
    return 'added';
  } catch (error) {
    if (uniqueViolation(error) || (error instanceof Error && error.message === 'idempotency conflict')) return 'present';
    if (skipRow(error)) return 'skipped';
    throw error;
  }
}

/** Copy mapped rows into one existing table. Only values for fields the table has are written. */
async function copyInto(
  pool: Pool, workspace: string, owner: string, tracker: StoredTracker, rule: ImportRule, mapped: MappedRow[]
): Promise<{ copied: number; added: number }> {
  if (!hasFields(tracker, rule.needsFields)) return { copied: 0, added: 0 };
  const onTable = new Set(tracker.fields.map(field => field.name));
  let seenStored: Set<string> | undefined;
  if (rule.when === 'stored' && mapped.length > 0) {
    const existing = await pool.query<{ occurred_at: Date; values: unknown }>(
      `SELECT e.occurred_at, e.values
       FROM tracker_entries e
       JOIN tracker_contracts c ON c.id = e.tracker_id
       WHERE e.workspace=$1 AND e.owner=$2 AND lower(c.name)=lower($3)`,
      [workspace, owner, tracker.name]
    );
    seenStored = new Set<string>();
    for (const row of existing.rows) {
      const signature = storedSignature(row.occurred_at, row.values);
      if (signature) seenStored.add(signature);
    }
  }
  let copied = 0;
  let added = 0;
  for (const item of mapped) {
    const values = Object.fromEntries(Object.entries(item.values).filter(([name]) => onTable.has(name)));
    const row = { ...item, values };
    if (rule.refreshCopied && await refreshCopied(pool, workspace, owner, values, row.retryKey)) {
      copied += 1;
      continue;
    }
    const outcome = await copyRow(pool, workspace, owner, tracker.id, row, seenStored);
    if (outcome === 'skipped') continue;
    copied += 1;
    if (outcome === 'added') added += 1;
  }
  return { copied, added };
}

async function mappedRows(pool: Pool, workspace: string, owner: string, rule: ImportRule): Promise<MappedRow[]> {
  const old = await readOldRows(pool, workspace, owner, rule.source);
  return old.flatMap(item => { const row = mapRow(rule, item); return row ? [row] : []; });
}

async function createFromStarter(pool: Pool, workspace: string, owner: string, contract: TrackerContract): Promise<StoredTracker> {
  try {
    const saved = await saveTracker(pool, workspace, owner, contract);
    return { id: saved.id, name: saved.name, version: saved.version, timeField: saved.timeField, fields: saved.fields };
  } catch (error) {
    const again = await trackerNamed(pool, workspace, owner, contract.name);
    if (again) return again;
    throw error;
  }
}

export type JournalImportResult = {
  tables: Array<{
    /** Starter name. */
    name: string;
    /** True when this run created the table. */
    created: boolean;
    /** Old rows that are in the table after this run. */
    copied: number;
    /** Old rows this run added. Zero on a repeat run with no new old rows. */
    added: number;
  }>;
};

/**
 * The one-time import the person starts. For each named starter (all of them when none is named):
 * creates the table when it is missing and the old store has rows for it, adds the starter fields
 * listed under addMissingFields, and copies each old row once. Running it again adds nothing.
 */
export async function importJournalIntoTables(
  pool: Pool, workspace: string, owner: string, starterNames?: string[]
): Promise<JournalImportResult> {
  const chosen = starterNames
    ? starterNames.map(name => {
      const found = starterRecords.find(item => item.name.toLowerCase() === name.trim().toLowerCase());
      if (!found) throw new Error(`No starter named ${name}.`);
      return found;
    })
    : starterRecords;
  const tables = await Promise.all(chosen.map(async starter => {
    const rule = starter.import;
    if (!rule) return { name: starter.name, created: false, copied: 0, added: 0 };
    const mapped = await mappedRows(pool, workspace, owner, rule);
    let tracker = await trackerNamed(pool, workspace, owner, starter.name);
    let created = false;
    if (!tracker) {
      if (mapped.length === 0) return { name: starter.name, created: false, copied: 0, added: 0 };
      tracker = await createFromStarter(pool, workspace, owner, starter.contract);
      created = true;
    }
    for (const name of rule.addMissingFields ?? []) {
      if (tracker.fields.some(present => present.name === name)) continue;
      const field = starter.contract.fields.find(item => item.name === name);
      if (!field) continue;
      const revised = await reviseTracker(pool, workspace, owner, tracker.name, { add: field });
      tracker = { id: revised.id, name: revised.name, version: revised.version, timeField: revised.timeField, fields: revised.fields };
    }
    return { name: starter.name, created, ...(await copyInto(pool, workspace, owner, tracker, rule, mapped)) };
  }));
  return { tables };
}

/**
 * Keeps a table the person already has in step with the old stores. It never creates a table and never
 * changes a table's fields. A person with no tables gets nothing from this.
 */
export async function syncJournalIntoExistingTables(pool: Pool, workspace: string, owner: string): Promise<JournalImportResult> {
  const existing = await listTrackers(pool, workspace, owner);
  if (existing.length === 0) return { tables: [] };
  const tables = await Promise.all(starterRecords.flatMap(starter => {
    const rule = starter.import;
    const tracker = existing.find(row => row.name.toLowerCase() === starter.name.toLowerCase());
    if (!rule || !tracker) return [];
    return [(async () => {
      const mapped = await mappedRows(pool, workspace, owner, rule);
      return { name: starter.name, created: false, ...(await copyInto(pool, workspace, owner, tracker, rule, mapped)) };
    })()];
  }));
  return { tables };
}
