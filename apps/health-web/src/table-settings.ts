import type { Pool } from 'pg';
import { z } from 'zod';
import { knownBlock } from './blocks.js';
import { parseExpression } from './calculation-run.js';
import { selectTrackerContract, selectTrackers } from './store-adapter.js';
import { trackerField, type TrackerField } from './trackers.js';

/**
 * One stored record per table: what the person approved for it.
 * This file knows tables, fields, field types, goals, calculations and blocks. Nothing else.
 */

const fieldRef = z.string().min(1).max(40);
const inputName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/);
const httpsAddress = z.string().max(500).regex(/^https:\/\/[^\s]+$/);
const isoDate = z.string().max(40)
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/)
  .refine(value => !Number.isNaN(Date.parse(value)), 'not a real date');

export const settingsPeriod = z.enum(['day', 'week', 'month', 'all']);
export type SettingsPeriod = z.infer<typeof settingsPeriod>;
/** A named period, or a count of calendar days ending on the day being worked out. */
export const settingsSpan = z.union([settingsPeriod, z.number().int().min(1).max(366)]);

export const blockAggregate = z.enum(['sum', 'average', 'latest', 'count', 'min', 'max']);
export type BlockAggregate = z.infer<typeof blockAggregate>;

/** The same list calculation-run.ts works out. */
export const inputAggregate = z.enum(['sum', 'average', 'latest', 'first', 'count', 'days', 'changePerWeek', 'dayRun']);
export type InputAggregate = z.infer<typeof inputAggregate>;

export const blockShows = z.union([
  z.strictObject({ field: fieldRef, aggregate: blockAggregate }),
  z.strictObject({ calculation: z.string().min(1).max(60) }),
  z.strictObject({ goal: z.string().min(1).max(80) })
]);
export type BlockShows = z.infer<typeof blockShows>;

export const settingsBlock = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
  lego: z.string().regex(/^[a-z][a-z0-9.-]+@\d+$/),
  shows: blockShows,
  period: settingsPeriod,
  title: z.string().min(1).max(80).optional(),
  source: httpsAddress.optional(),
  approvedAt: isoDate.optional()
});
export type SettingsBlock = z.infer<typeof settingsBlock>;

export const calculationInput = z.union([
  z.strictObject({
    table: z.string().min(1).max(40), field: fieldRef, aggregate: inputAggregate, period: settingsSpan,
    /** Use only the most recent this-many values. */
    last: z.number().int().min(1).max(366).optional(),
    /** Leave the input missing when the period has fewer values than this. */
    min: z.number().int().min(1).max(366).optional(),
    /** End the period this many days before today. */
    ago: z.number().int().min(1).max(366).optional()
  }),
  z.strictObject({
    profile: z.string().min(1).max(60),
    /** When the profile value is text, the number each allowed text stands for. */
    options: z.record(z.string().min(1).max(60), z.number().finite()).optional()
  }),
  z.strictObject({ constant: z.number().finite() })
]);
export type CalculationInput = z.infer<typeof calculationInput>;

export const settingsCalculation = z.strictObject({
  name: z.string().min(1).max(60),
  unit: z.string().max(24),
  expression: z.string().min(1).max(1200),
  inputs: z.record(inputName, calculationInput),
  source: httpsAddress.optional(),
  /** A short sentence saying how the number was worked out. */
  method: z.string().min(1).max(180).optional(),
  approvedAt: isoDate
});
export type SettingsCalculation = z.infer<typeof settingsCalculation>;

/** These fields are filled from this public source, keyed by that field. `source` is the source's name or address. */
export const settingsFill = z.strictObject({
  fields: z.array(fieldRef).min(1).max(20),
  source: z.string().min(1).max(500),
  keyField: fieldRef,
  /** Table field name -> the name the source uses for that value. */
  map: z.record(fieldRef, z.string().min(1).max(60)).optional(),
  approvedAt: isoDate.optional()
});
export type SettingsFill = z.infer<typeof settingsFill>;

/** Optional external connector mapping: syncs generic { source, metricKey, onDate, value } samples into a field. */
export const settingsConnector = z.strictObject({
  source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  metricKey: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,59}$/),
  field: fieldRef,
  aggregate: z.enum(['sum', 'latest']).default('latest'),
  enabled: z.boolean().default(true),
  approvedAt: isoDate.optional()
});
export type SettingsConnector = z.infer<typeof settingsConnector>;

/** Optional generic live session runner configuration for grouped multi-row activity logging. */
export const settingsSessionRunner = z.strictObject({
  enabled: z.boolean().default(true),
  groupField: fieldRef.optional(),
  sequenceField: fieldRef.optional(),
  timerSeconds: z.number().int().min(5).max(3600).default(90),
  stepSizes: z.record(fieldRef, z.number().positive()).optional(),
  progression: z.strictObject({
    checkField: fieldRef,
    minCount: z.number().int().min(1).max(30).default(3),
    threshold: z.number().finite(),
    incrementField: fieldRef,
    incrementBy: z.number().finite()
  }).optional(),
  approvedAt: isoDate.optional()
});
export type SettingsSessionRunner = z.infer<typeof settingsSessionRunner>;

/** Optional generic date-column alert rule (reminds leadDays before a scheduled date column). */
export const settingsDateAlert = z.strictObject({
  field: fieldRef,
  leadDays: z.array(z.number().int().min(0).max(365)).min(1).max(10).default([30, 7, 1, 0]),
  enabled: z.boolean().default(true),
  approvedAt: isoDate.optional()
});
export type SettingsDateAlert = z.infer<typeof settingsDateAlert>;

export const tableSettings = z.strictObject({
  labelField: fieldRef.optional(),
  /** A short group name so the table list can sit under a heading. */
  section: z.string().trim().min(1).max(40).optional(),
  blocks: z.array(settingsBlock).max(32).default([]),
  calculations: z.array(settingsCalculation).max(64).default([]),
  fills: z.array(settingsFill).max(8).optional(),
  connectors: z.array(settingsConnector).max(32).optional(),
  sessionRunner: settingsSessionRunner.optional(),
  dateAlerts: z.array(settingsDateAlert).max(12).optional()
});
export type TableSettings = z.infer<typeof tableSettings>;

export type TableSettingsProposal =
  | { ok: true; table: string; record: TableSettings; lines: string[] }
  | { ok: false; table: string; problems: string[]; unknownFields: string[] };

export function emptyTableSettings(): TableSettings {
  return { blocks: [], calculations: [] };
}

type KnownTable = { id: string; name: string; fields: TrackerField[] };

const numberTypes = new Set<string>(['number', 'count', 'duration', 'money', 'percent', 'rating']);
const expressionWords = new Set(['min', 'max', 'round']);
const numberAggregates = new Set(['sum', 'average', 'min', 'max', 'first', 'changePerWeek']);

/** A table that does not exist yet, but is already waiting to be created. It counts for input checks only. */
export type PlannedTable = { name: string; fields: TrackerField[] };

/** The table behind an id, at its newest version, plus every other table by name. */
async function loadTables(
  pool: Pool, workspace: string, owner: string, trackerId: string, planned: readonly PlannedTable[] = []
): Promise<{ table: KnownTable; all: Map<string, KnownTable> }> {
  const asked = await selectTrackerContract(pool, workspace, owner, trackerId);
  if (!asked) throw new Error('no table with that id');
  const all = new Map<string, KnownTable>();
  for (const row of await selectTrackers(pool, workspace, owner)) {
    all.set(row.name.toLowerCase(), { id: row.id, name: row.name, fields: z.array(trackerField).parse(row.fields) });
  }
  for (const extra of planned) {
    const key = extra.name.toLowerCase();
    if (!all.has(key)) all.set(key, { id: 'planned', name: extra.name, fields: extra.fields });
  }
  const table = all.get(asked.name.toLowerCase());
  if (!table) throw new Error('no table with that id');
  return { table, all };
}

async function tableName(pool: Pool, workspace: string, owner: string, trackerId: string): Promise<string> {
  const asked = await selectTrackerContract(pool, workspace, owner, trackerId);
  if (!asked) throw new Error('no table with that id');
  return asked.name;
}

async function readStored(pool: Pool, workspace: string, owner: string, name: string): Promise<{ record: TableSettings; previous: TableSettings | null } | undefined> {
  const { rows } = await pool.query(
    'SELECT record, previous FROM table_settings WHERE workspace=$1 AND owner=$2 AND table_name=$3',
    [workspace, owner, name]
  );
  const row = rows[0] as { record: unknown; previous: unknown } | undefined;
  if (!row) return undefined;
  return {
    record: tableSettings.parse(row.record),
    previous: row.previous == null ? null : tableSettings.parse(row.previous)
  };
}

/** Same text for the same content, whatever order the keys were written in. */
function stableText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableText).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, inner]) => inner !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${stableText(inner)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function without<T extends { approvedAt?: string | undefined }>(item: T): string {
  return stableText({ ...item, approvedAt: undefined });
}

/**
 * The part of a calculation that decides its number. A change to it is a new formula, so it gets a new approval time
 * even when the caller sends back the old one.
 */
function formulaBody(item: { expression?: unknown; inputs?: unknown }): string {
  return stableText({ expression: item.expression, inputs: item.inputs });
}

/** A new or changed item gets the approval time. An unchanged item keeps the time it already has. */
export function stampApproval(input: unknown, current: TableSettings, at: string): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const raw = input as Record<string, unknown>;
  const stamp = (list: unknown, stored: Array<{ approvedAt?: string | undefined }>) => {
    if (!Array.isArray(list)) return list;
    const known = new Map(stored.map(item => [without(item), item.approvedAt]));
    return list.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const entry = item as { approvedAt?: string };
      if (entry.approvedAt !== undefined) return entry;
      return { ...entry, approvedAt: known.get(without(entry)) ?? at };
    });
  };
  const stampCalculations = (list: unknown) => {
    if (!Array.isArray(list)) return list;
    return list.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const entry = item as { name?: string; approvedAt?: string; expression?: unknown; inputs?: unknown };
      const before = current.calculations.find(stored => stored.name === entry.name);
      if (!before) return { ...entry, approvedAt: at };
      if (formulaBody(before) !== formulaBody(entry)) return { ...entry, approvedAt: at };
      if (entry.approvedAt !== undefined) return entry;
      return { ...entry, approvedAt: before.approvedAt ?? at };
    });
  };
  return {
    ...raw,
    ...('blocks' in raw ? { blocks: stamp(raw.blocks, current.blocks) } : {}),
    ...('calculations' in raw ? { calculations: stampCalculations(raw.calculations) } : {}),
    ...('fills' in raw ? { fills: stamp(raw.fills, current.fills ?? []) } : {})
  };
}

const periodWords: Record<SettingsPeriod, string> = { day: 'today', week: 'this week', month: 'this month', all: 'all rows' };

function showsLine(shows: BlockShows, period: SettingsPeriod): string {
  if ('field' in shows) return `${shows.aggregate} of ${shows.field}, ${periodWords[period]}`;
  if ('calculation' in shows) return `calculation "${shows.calculation}", ${periodWords[period]}`;
  return `goal "${shows.goal}", ${periodWords[period]}`;
}

function blockLine(block: SettingsBlock): string {
  const from = block.source ? `, from ${block.source}` : '';
  return `"${block.title ?? block.id}" (${block.lego}): ${showsLine(block.shows, block.period)}${from}`;
}

function inputLine(name: string, input: CalculationInput): string {
  if ('table' in input) {
    const last = input.last ? `, last ${input.last} values` : '';
    const periodText = typeof input.period === 'number' ? `over ${input.period} days` : periodWords[input.period];
    return `${name} = ${input.aggregate} of ${input.field} in ${input.table}, ${periodText}${last}`;
  }
  if ('profile' in input) {
    const options = input.options ? ` (${Object.entries(input.options).map(([text, value]) => `${text} = ${value}`).join(', ')})` : '';
    return `${name} = profile value "${input.profile}"${options}`;
  }
  return `${name} = ${input.constant}`;
}

function calculationLine(calculation: SettingsCalculation): string {
  const unit = calculation.unit ? ` (${calculation.unit})` : '';
  const inputs = Object.entries(calculation.inputs).map(([name, input]) => inputLine(name, input)).join('; ');
  const from = calculation.source ? ` Source: ${calculation.source}.` : '';
  return `"${calculation.name}"${unit} = ${calculation.expression}${inputs ? `, where ${inputs}` : ''}.${from}`;
}

function fillLine(fill: SettingsFill): string {
  return `${fill.fields.join(', ')} from ${fill.source}, looked up by ${fill.keyField}`;
}

function listLines<T extends { approvedAt?: string | undefined }>(
  noun: string, before: T[], after: T[], key: (item: T) => string, line: (item: T) => string
): string[] {
  const lines: string[] = [];
  const old = new Map(before.map(item => [key(item), item]));
  const kept = new Set<string>();
  for (const item of after) {
    const id = key(item);
    kept.add(id);
    const previous = old.get(id);
    if (!previous) lines.push(`Add ${noun} ${line(item)}`);
    else if (without(previous) !== without(item)) lines.push(`Change ${noun} ${line(item)}`);
  }
  for (const item of before) {
    if (!kept.has(key(item))) lines.push(`Remove ${noun} ${line(item)}`);
  }
  return lines;
}

function previewLines(before: TableSettings, after: TableSettings): string[] {
  const lines: string[] = [];
  if (before.labelField !== after.labelField) {
    lines.push(after.labelField ? `Use ${after.labelField} as the row label.` : `Stop using ${before.labelField} as the row label.`);
  }
  lines.push(...listLines('block', before.blocks, after.blocks, block => block.id, blockLine));
  lines.push(...listLines('calculation', before.calculations, after.calculations, item => item.name, calculationLine));
  lines.push(...listLines('fill', before.fills ?? [], after.fills ?? [], fill => `${fill.source}|${fill.keyField}`, fillLine));
  if (!lines.length) lines.push('Nothing changes.');
  return lines;
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function checkRecord(record: TableSettings, table: KnownTable, all: Map<string, KnownTable>): { problems: string[]; unknownFields: string[] } {
  const problems: string[] = [];
  const unknownFields: string[] = [];
  const own = new Map(table.fields.map(field => [field.name, field]));
  const needField = (name: string, where: string, fields = own, tableLabel = table.name): TrackerField | undefined => {
    const field = fields.get(name);
    if (!field) {
      unknownFields.push(name);
      problems.push(`${where}: ${tableLabel} has no field named ${name}.`);
    }
    return field;
  };
  const needNumber = (field: TrackerField | undefined, aggregate: string, where: string) => {
    if (field && numberAggregates.has(aggregate) && !numberTypes.has(field.type)) {
      problems.push(`${where}: ${aggregate} needs a number field, and ${field.name} is ${field.type}.`);
    }
  };

  if (record.labelField) needField(record.labelField, 'Row label');
  if (record.sessionRunner) {
    if (record.sessionRunner.groupField) needField(record.sessionRunner.groupField, 'Session group');
    if (record.sessionRunner.sequenceField) needField(record.sessionRunner.sequenceField, 'Session sequence');
    if (record.sessionRunner.progression) {
      needField(record.sessionRunner.progression.checkField, 'Session progression check');
      needField(record.sessionRunner.progression.incrementField, 'Session progression increment');
    }
  }
  for (const alert of record.dateAlerts ?? []) {
    const df = needField(alert.field, 'Date alert');
    if (df && df.type !== 'date') {
      problems.push(`Date alert: ${df.name} must be a date field, and it is ${df.type}.`);
    }
  }

  const calculationNames = record.calculations.map(item => item.name);
  if (unique(calculationNames).length !== calculationNames.length) problems.push('Two calculations have the same name.');
  const blockIds = record.blocks.map(block => block.id);
  if (unique(blockIds).length !== blockIds.length) problems.push('Two blocks have the same id.');

  for (const block of record.blocks) {
    const where = `Block ${block.id}`;
    if (!knownBlock(block.lego)) problems.push(`${where}: there is no block named ${block.lego}.`);
    if ('field' in block.shows) {
      needNumber(needField(block.shows.field, where), block.shows.aggregate, where);
    } else if ('calculation' in block.shows && !calculationNames.includes(block.shows.calculation)) {
      problems.push(`${where}: there is no calculation named ${block.shows.calculation} in this record.`);
    }
  }

  for (const calculation of record.calculations) {
    const where = `Calculation ${calculation.name}`;
    // The same reader that later runs the calculation, so what is stored can always be run.
    const read = parseExpression(calculation.expression);
    if (!read.ok) problems.push(`${where}: ${read.error}`);
    for (const word of read.ok ? read.inputs : []) {
      if (!(word in calculation.inputs)) problems.push(`${where}: the expression uses ${word}, which is not one of its inputs.`);
    }
    for (const [name, input] of Object.entries(calculation.inputs)) {
      if (expressionWords.has(name)) problems.push(`${where}: an input cannot be named ${name}.`);
      if (!('table' in input)) continue;
      const source = all.get(input.table.toLowerCase());
      if (!source) {
        problems.push(`${where}: input ${name} reads a table named ${input.table}, which does not exist.`);
        continue;
      }
      const fields = new Map(source.fields.map(field => [field.name, field]));
      needNumber(needField(input.field, `${where}, input ${name}`, fields, source.name), input.aggregate, `${where}, input ${name}`);
    }
  }

  for (const fill of record.fills ?? []) {
    const where = `Fill from ${fill.source}`;
    needField(fill.keyField, where);
    for (const name of fill.fields) needField(name, where);
    if (fill.fields.includes(fill.keyField)) problems.push(`${where}: ${fill.keyField} cannot be both the key and a filled field.`);
  }

  return { problems, unknownFields: unique(unknownFields) };
}

type Checked =
  | { ok: true; table: KnownTable; current: TableSettings; record: TableSettings }
  | { ok: false; table: KnownTable; problems: string[]; unknownFields: string[] };

async function check(
  pool: Pool, workspace: string, owner: string, trackerId: string, proposed: unknown, at: string, planned: readonly PlannedTable[] = []
): Promise<Checked> {
  const { table, all } = await loadTables(pool, workspace, owner, trackerId, planned);
  const current = (await readStored(pool, workspace, owner, table.name))?.record ?? emptyTableSettings();
  const parsed = tableSettings.safeParse(stampApproval(proposed, current, at));
  if (!parsed.success) {
    const problems = parsed.error.issues.map(issue => `${issue.path.join('.') || 'record'}: ${issue.message}`);
    return { ok: false, table, problems, unknownFields: [] };
  }
  const found = checkRecord(parsed.data, table, all);
  if (found.problems.length) return { ok: false, table, ...found };
  return { ok: true, table, current, record: parsed.data };
}

/** The stored record for a table. A table with nothing stored reads as the empty record. */
export async function readTableSettings(pool: Pool, workspace: string, owner: string, trackerId: string): Promise<TableSettings> {
  const name = await tableName(pool, workspace, owner, trackerId);
  return (await readStored(pool, workspace, owner, name))?.record ?? emptyTableSettings();
}

/** Check a proposed record against the table's current fields and say in plain lines what would change. Stores nothing. */
export async function proposeTableSettings(
  pool: Pool, workspace: string, owner: string, trackerId: string, proposed: unknown,
  options: { now?: string; planned?: readonly PlannedTable[] } = {}
): Promise<TableSettingsProposal> {
  const result = await check(pool, workspace, owner, trackerId, proposed, options.now ?? new Date().toISOString(), options.planned ?? []);
  if (!result.ok) return { ok: false, table: result.table.name, problems: result.problems, unknownFields: result.unknownFields };
  return { ok: true, table: result.table.name, record: result.record, lines: previewLines(result.current, result.record) };
}

/** Store the record after the person said yes. The record it replaces is kept, so this save can be undone once. */
export async function saveTableSettings(
  pool: Pool, workspace: string, owner: string, trackerId: string, proposed: unknown,
  options: { now?: string } = {}
): Promise<TableSettings> {
  const result = await check(pool, workspace, owner, trackerId, proposed, options.now ?? new Date().toISOString());
  if (!result.ok) throw new Error(result.problems.join(' '));
  await pool.query(
    `INSERT INTO table_settings (workspace, owner, table_name, tracker_id, record, previous, updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,now())
     ON CONFLICT (workspace, owner, table_name) DO UPDATE
       SET previous = table_settings.record, record = EXCLUDED.record, tracker_id = EXCLUDED.tracker_id, updated_at = now()`,
    [workspace, owner, result.table.name, result.table.id, JSON.stringify(result.record), JSON.stringify(emptyTableSettings())]
  );
  return result.record;
}

/** Put back the record from before the last save. Only one step back is kept. */
export async function undoTableSettings(pool: Pool, workspace: string, owner: string, trackerId: string): Promise<TableSettings> {
  const name = await tableName(pool, workspace, owner, trackerId);
  const { rows } = await pool.query(
    `UPDATE table_settings SET record = previous, previous = NULL, updated_at = now()
     WHERE workspace=$1 AND owner=$2 AND table_name=$3 AND previous IS NOT NULL
     RETURNING record`,
    [workspace, owner, name]
  );
  const row = rows[0] as { record: unknown } | undefined;
  if (!row) throw new Error('nothing to undo');
  return tableSettings.parse(row.record);
}
