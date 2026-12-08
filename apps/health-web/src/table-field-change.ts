import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { insertTrackerContract, selectTrackers } from './store-adapter.js';
import { fieldTypes, trackerContract, type FieldType, type TrackerContract, type TrackerField } from './trackers.js';

const fieldName = z.string().trim().regex(/^[a-z][a-z0-9_]{0,31}$/);
const option = z.string().trim().min(1).max(60);
const numericTypes = new Set<FieldType>(['number', 'count', 'duration', 'money', 'percent', 'rating']);
const dateTypes = new Set<FieldType>(['date', 'date-time']);

const fieldBand = z.strictObject({
  choice: z.string().trim().min(1).max(60),
  from: z.string().regex(/^\d{2}:\d{2}$/),
  to: z.string().regex(/^\d{2}:\d{2}$/)
});

export const fieldChangeRequest = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('rename'),
    table: z.string().trim().min(1).max(40),
    from: fieldName,
    to: fieldName,
    label: z.string().trim().min(1).max(80).optional()
  }),
  z.strictObject({
    kind: z.literal('retype'),
    table: z.string().trim().min(1).max(40),
    field: fieldName,
    type: z.enum(fieldTypes)
  }),
  z.strictObject({
    kind: z.literal('set-options'),
    table: z.string().trim().min(1).max(40),
    field: fieldName,
    options: z.array(option).min(1).max(100),
    mode: z.enum(['replace', 'extend'])
  }),
  z.strictObject({
    kind: z.literal('set-field-meta'),
    table: z.string().trim().min(1).max(40),
    field: fieldName,
    label: z.string().trim().min(1).max(80).optional(),
    unit: z.string().trim().max(24).nullable().optional(),
    required: z.boolean().optional(),
    bands: z.array(fieldBand).max(12).nullable().optional()
  }),
  z.strictObject({
    kind: z.literal('fill'),
    table: z.string().trim().min(1).max(40),
    field: fieldName,
    from: fieldName,
    mapping: z.record(z.string(), z.string())
  })
]);
export type FieldChangeRequest = z.infer<typeof fieldChangeRequest>;

export type FieldChangeRow = { id: string; at: string; values: Record<string, unknown> };

export type FieldChangePreview = {
  kind: FieldChangeRequest['kind'];
  count: number;
  examples: Array<{ before: Record<string, unknown>; after: Record<string, unknown> | null }>;
  contract: TrackerContract;
  rows: FieldChangeRow[];
  problems: string[];
  from?: string;
  to?: string;
};

function named(contract: TrackerContract, name: string): TrackerField {
  const field = contract.fields.find(item => item.name === name);
  if (!field) throw new Error(`No field named ${name}.`);
  return field;
}

function sameContract(left: TrackerContract, right: TrackerContract): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function listed(values: unknown[]): string {
  return values.slice(0, 5).map(value => JSON.stringify(value)).join(', ');
}

function blank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) return undefined;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function coerce(value: unknown, type: FieldType, choices: readonly string[] | undefined): unknown | undefined {
  if (numericTypes.has(type)) {
    const parsed = asNumber(value);
    if (parsed === undefined || parsed < 0 || parsed > 1_000_000_000_000) return undefined;
    if ((type === 'count' || type === 'rating') && !Number.isInteger(parsed)) return undefined;
    return parsed;
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return undefined;
  }
  if (type === 'choice') {
    if (typeof value !== 'string' || !choices?.includes(value)) return undefined;
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value) && type === 'text') return String(value);
  if (typeof value === 'boolean' && type === 'text') return value ? 'true' : 'false';
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : undefined;
  if (type === 'month') return /^\d{4}-\d{2}$/.test(text) ? text : undefined;
  if (type === 'time') return /^\d{2}:\d{2}$/.test(text) ? text : undefined;
  if (type === 'date-time') return text.length >= 10 && text.length <= 40 ? text : undefined;
  if (text.length < 1 || text.length > 300) return undefined;
  return text;
}

function withField(
  field: TrackerField,
  change: {
    name?: string;
    label?: string;
    type?: FieldType;
    choices?: string[];
    unit?: string | null;
    required?: boolean;
    bands?: TrackerField['bands'] | null;
  }
): TrackerField {
  const type = change.type ?? field.type;
  const next: TrackerField = {
    name: change.name ?? field.name,
    label: change.label ?? field.label,
    type,
    required: change.required ?? field.required
  };
  const nextUnit = change.unit === undefined ? field.unit : (change.unit?.trim() || undefined);
  if (nextUnit) next.unit = nextUnit;
  if (type === 'choice') {
    const choices = change.choices ?? field.choices;
    if (choices) next.choices = choices;
    const rawBands = change.bands === undefined
      ? field.bands?.filter(band => choices?.includes(band.choice))
      : (change.bands && change.bands.length ? change.bands : undefined);
    if (rawBands?.length) next.bands = rawBands;
  } else if (change.bands && change.bands.length) {
    next.bands = change.bands;
  }
  if (field.limit && numericTypes.has(type)) next.limit = field.limit;
  return next;
}

function finish(
  kind: FieldChangeRequest['kind'],
  before: TrackerContract,
  contract: TrackerContract,
  rows: FieldChangeRow[],
  examples: FieldChangePreview['examples'],
  problems: string[]
): FieldChangePreview {
  const parsed = trackerContract.parse(contract);
  if (examples.length === 0 && sameContract(before, parsed)) throw new Error('Nothing would change.');
  return { kind, count: examples.length, examples: examples.slice(0, 5), contract: parsed, rows, problems };
}

function rename(contract: TrackerContract, rows: FieldChangeRow[], request: Extract<FieldChangeRequest, { kind: 'rename' }>): FieldChangePreview {
  const source = named(contract, request.from);
  if (contract.fields.some(field => field.name === request.to)) throw new Error(`A field named ${request.to} already exists.`);
  if (source.name === contract.timeField && !dateTypes.has(source.type)) {
    throw new Error('Renaming the time field is allowed only when it stays a date.');
  }
  const nextField = request.label === undefined
    ? withField(source, { name: request.to })
    : withField(source, { name: request.to, label: request.label });
  const nextContract = trackerContract.parse({
    ...contract,
    timeField: contract.timeField === request.from ? request.to : contract.timeField,
    fields: contract.fields.map(field => field.name === request.from ? nextField : field)
  });
  const examples: FieldChangePreview['examples'] = [];
  const nextRows = rows.map(row => {
    if (!Object.hasOwn(row.values, request.from)) return row;
    if (Object.hasOwn(row.values, request.to)) throw new Error(`A stored row already has ${request.to}.`);
    const values = { ...row.values, [request.to]: row.values[request.from] };
    delete values[request.from];
    examples.push({ before: row.values, after: values });
    return { ...row, values };
  });
  const built = finish('rename', contract, nextContract, nextRows, examples, []);
  return { ...built, from: request.from, to: request.to };
}

function retype(contract: TrackerContract, rows: FieldChangeRow[], request: Extract<FieldChangeRequest, { kind: 'retype' }>): FieldChangePreview {
  const source = named(contract, request.field);
  if (source.name === contract.timeField && !dateTypes.has(request.type)) {
    throw new Error('The time field must stay a date.');
  }
  const stored: unknown[] = [];
  for (const row of rows) {
    const value = row.values[request.field];
    if (!blank(value)) stored.push(value);
  }
  let choices = source.choices;
  if (request.type === 'choice') {
    const distinct: string[] = [];
    for (const value of stored) {
      if (typeof value === 'string' && !distinct.includes(value)) distinct.push(value);
    }
    choices = source.choices ?? distinct;
  }
  const bad = stored.filter(value => coerce(value, request.type, choices) === undefined);
  if (bad.length) throw new Error(`Cannot convert ${bad.length} values to ${request.type}: ${listed(bad)}`);
  const nextContract = trackerContract.parse({
    ...contract,
    fields: contract.fields.map(field => field.name === request.field ? withField(field, { type: request.type, ...(choices ? { choices } : {}) }) : field)
  });
  const examples: FieldChangePreview['examples'] = [];
  const nextRows = rows.map(row => {
    const value = row.values[request.field];
    if (blank(value)) return row;
    const converted = coerce(value, request.type, choices);
    if (JSON.stringify(converted) === JSON.stringify(value)) return row;
    const values = { ...row.values, [request.field]: converted };
    examples.push({ before: row.values, after: values });
    return { ...row, values };
  });
  return finish('retype', contract, nextContract, nextRows, examples, []);
}

function setOptions(contract: TrackerContract, rows: FieldChangeRow[], request: Extract<FieldChangeRequest, { kind: 'set-options' }>): FieldChangePreview {
  const source = named(contract, request.field);
  if (source.type !== 'choice' || !source.choices) throw new Error('Only a choice field has options.');
  const incoming = [...new Set(request.options)];
  const choices = request.mode === 'extend'
    ? [...source.choices, ...incoming.filter(item => !source.choices?.includes(item))]
    : incoming;
  if (choices.length > 100) throw new Error('A choice field can list at most 100 options.');
  if (request.mode === 'replace') {
    const dropped: unknown[] = [];
    for (const row of rows) {
      const value = row.values[request.field];
      if (blank(value)) continue;
      if (!choices.includes(String(value))) dropped.push(value);
    }
    if (dropped.length) throw new Error(`Replacing options would drop stored values (${dropped.length}): ${listed(dropped)}`);
  }
  const nextContract = trackerContract.parse({
    ...contract,
    fields: contract.fields.map(field => field.name === request.field ? withField(field, { choices }) : field)
  });
  return finish('set-options', contract, nextContract, rows, [], []);
}

function setFieldMeta(
  contract: TrackerContract,
  rows: FieldChangeRow[],
  request: Extract<FieldChangeRequest, { kind: 'set-field-meta' }>
): FieldChangePreview {
  named(contract, request.field);
  if (request.required === true) {
    const missingCount = rows.filter(row => blank(row.values[request.field])).length;
    if (missingCount > 0) {
      throw new Error(
        `Cannot mark ${request.field} required because ${missingCount} stored ${missingCount === 1 ? 'row leaves' : 'rows leave'} it blank.`
      );
    }
  }
  const nextContract = trackerContract.parse({
    ...contract,
    fields: contract.fields.map(field =>
      field.name === request.field
        ? withField(field, {
            ...(request.label !== undefined ? { label: request.label } : {}),
            ...(request.unit !== undefined ? { unit: request.unit } : {}),
            ...(request.required !== undefined ? { required: request.required } : {}),
            ...(request.bands !== undefined ? { bands: request.bands } : {})
          })
        : field
    )
  });
  return finish('set-field-meta', contract, nextContract, rows, [], []);
}

function lookupKey(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return undefined;
}

function fill(contract: TrackerContract, rows: FieldChangeRow[], request: Extract<FieldChangeRequest, { kind: 'fill' }>): FieldChangePreview {
  const target = named(contract, request.field);
  named(contract, request.from);
  const rejected: unknown[] = [];
  for (const mapped of new Set(Object.values(request.mapping))) {
    if (coerce(mapped, target.type, target.choices) === undefined) rejected.push(mapped);
  }
  if (rejected.length) {
    const why = target.type === 'choice' ? 'that are not options' : `to ${target.type}`;
    throw new Error(`Fill would write values ${why} (${rejected.length}): ${listed(rejected)}`);
  }
  let unmapped = 0;
  const examples: FieldChangePreview['examples'] = [];
  const nextRows = rows.map(row => {
    const key = lookupKey(row.values[request.from]);
    if (key === undefined || !Object.hasOwn(request.mapping, key)) {
      unmapped += 1;
      return row;
    }
    const mapped = request.mapping[key];
    if (mapped === undefined) {
      unmapped += 1;
      return row;
    }
    const converted = coerce(mapped, target.type, target.choices);
    if (JSON.stringify(converted) === JSON.stringify(row.values[request.field])) return row;
    const values = { ...row.values, [request.field]: converted };
    examples.push({ before: row.values, after: values });
    return { ...row, values };
  });
  const problems = unmapped ? [`${unmapped} ${unmapped === 1 ? 'row was' : 'rows were'} left unchanged because the source value was not in the mapping.`] : [];
  return finish('fill', contract, contract, nextRows, examples, problems);
}

/** Preview a column change. A no-op throws, so nothing is staged. */
export function previewFieldChange(contract: TrackerContract, rows: FieldChangeRow[], request: FieldChangeRequest): FieldChangePreview {
  const parsed = fieldChangeRequest.parse(request);
  const current = trackerContract.parse(contract);
  if (parsed.table.toLowerCase() !== current.name.toLowerCase()) throw new Error(`This change is for ${parsed.table}.`);
  if (parsed.kind === 'rename') return rename(current, rows, parsed);
  if (parsed.kind === 'retype') return retype(current, rows, parsed);
  if (parsed.kind === 'set-options') return setOptions(current, rows, parsed);
  if (parsed.kind === 'set-field-meta') return setFieldMeta(current, rows, parsed);
  return fill(current, rows, parsed);
}

type SavedGoalBefore = {
  id: string;
  tracker_id: string;
  field: string | null;
  group_by: string | null;
  filter: unknown;
};

type SavedSettingsBefore = {
  table_name: string;
  tracker_id: string;
  record: Record<string, unknown>;
};

type UndoBody = {
  contractVersionBefore: number;
  updated: Array<{ id: string; values: Record<string, unknown> }>;
  goalsBefore?: SavedGoalBefore[];
  settingsBefore?: SavedSettingsBefore[];
};

function cascadeSettingsRename(
  rawRecord: unknown,
  targetTableLower: string,
  isSameTable: boolean,
  from: string,
  to: string
): { changed: boolean; record: Record<string, unknown> } {
  if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
    return { changed: false, record: {} };
  }
  const source = rawRecord as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...source };

  if (isSameTable && next.labelField === from) {
    next.labelField = to;
    changed = true;
  }

  if (isSameTable && Array.isArray(next.blocks)) {
    const nextBlocks = next.blocks.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const block = item as Record<string, unknown>;
      const shows = block.shows;
      if (!shows || typeof shows !== 'object' || Array.isArray(shows)) return item;
      const showsRec = shows as Record<string, unknown>;
      if (showsRec.field === from) {
        changed = true;
        return { ...block, shows: { ...showsRec, field: to } };
      }
      if (showsRec.goal === from) {
        changed = true;
        return { ...block, shows: { ...showsRec, goal: to } };
      }
      return item;
    });
    next.blocks = nextBlocks;
  }

  if (Array.isArray(next.calculations)) {
    const nextCalcs = next.calculations.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const calc = item as Record<string, unknown>;
      const inputs = calc.inputs;
      if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return item;
      let calcChanged = false;
      const nextInputs: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(inputs as Record<string, unknown>)) {
        if (
          val &&
          typeof val === 'object' &&
          !Array.isArray(val) &&
          typeof (val as Record<string, unknown>).table === 'string' &&
          ((val as Record<string, unknown>).table as string).toLowerCase() === targetTableLower &&
          (val as Record<string, unknown>).field === from
        ) {
          calcChanged = true;
          nextInputs[key] = { ...(val as Record<string, unknown>), field: to };
        } else {
          nextInputs[key] = val;
        }
      }
      if (!calcChanged) return item;
      changed = true;
      return { ...calc, inputs: nextInputs };
    });
    next.calculations = nextCalcs;
  }

  if (isSameTable && Array.isArray(next.fills)) {
    const nextFills = next.fills.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const fill = item as Record<string, unknown>;
      let fillChanged = false;
      const updatedFill: Record<string, unknown> = { ...fill };
      if (updatedFill.keyField === from) {
        updatedFill.keyField = to;
        fillChanged = true;
      }
      if (Array.isArray(updatedFill.fields)) {
        const mappedFields = updatedFill.fields.map(field => {
          if (field === from) {
            fillChanged = true;
            return to;
          }
          return field;
        });
        updatedFill.fields = mappedFields;
      }
      if (updatedFill.map && typeof updatedFill.map === 'object' && !Array.isArray(updatedFill.map)) {
        const mapRec = updatedFill.map as Record<string, unknown>;
        if (Object.hasOwn(mapRec, from)) {
          const nextMap: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(mapRec)) {
            nextMap[k === from ? to : k] = v;
          }
          updatedFill.map = nextMap;
          fillChanged = true;
        }
      }
      if (fillChanged) changed = true;
      return fillChanged ? updatedFill : item;
    });
    next.fills = nextFills;
  }

  if (isSameTable && Array.isArray(next.connectors)) {
    const nextConnectors = next.connectors.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const conn = item as Record<string, unknown>;
      if (conn.field === from) {
        changed = true;
        return { ...conn, field: to };
      }
      return item;
    });
    next.connectors = nextConnectors;
  }

  return { changed, record: next };
}

function readUndo(value: unknown): UndoBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Undo record is unreadable.');
  const body = value as {
    contractVersionBefore?: unknown;
    updated?: unknown;
    goalsBefore?: unknown;
    settingsBefore?: unknown;
  };
  if (typeof body.contractVersionBefore !== 'number' || !Array.isArray(body.updated)) throw new Error('Undo record is unreadable.');
  const updated: UndoBody['updated'] = [];
  for (const item of body.updated) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Undo record is unreadable.');
    const row = item as { id?: unknown; values?: unknown };
    if (typeof row.id !== 'string' || !row.values || typeof row.values !== 'object' || Array.isArray(row.values)) {
      throw new Error('Undo record is unreadable.');
    }
    updated.push({ id: row.id, values: row.values as Record<string, unknown> });
  }
  const goalsBefore = Array.isArray(body.goalsBefore)
    ? body.goalsBefore.filter(
        (item): item is SavedGoalBefore =>
          Boolean(item && typeof item === 'object' && !Array.isArray(item) && typeof (item as { id?: unknown }).id === 'string')
      )
    : undefined;
  const settingsBefore = Array.isArray(body.settingsBefore)
    ? body.settingsBefore.filter(
        (item): item is SavedSettingsBefore =>
          Boolean(
            item &&
              typeof item === 'object' &&
              !Array.isArray(item) &&
              typeof (item as { table_name?: unknown }).table_name === 'string'
          )
      )
    : undefined;
  return {
    contractVersionBefore: body.contractVersionBefore,
    updated,
    ...(goalsBefore ? { goalsBefore } : {}),
    ...(settingsBefore ? { settingsBefore } : {})
  };
}

async function inTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* the connection may already be aborted */ }
    throw error;
  } finally {
    client.release();
  }
}

export async function applyFieldChange(
  pool: Pool, workspace: string, owner: string, trackerName: string, preview: FieldChangePreview
) {
  const rows = await selectTrackers(pool, workspace, owner);
  const current = rows.find(row => row.name.toLowerCase() === trackerName.toLowerCase());
  if (!current) throw new Error('tracker unavailable');
  const contract = trackerContract.parse(preview.contract);
  const version = Number(current.version) + 1;
  const id = randomUUID();
  const currentFields = z.array(z.custom<TrackerField>()).parse(current.fields);
  let renamePair: { from: string; to: string } | undefined =
    preview.from && preview.to ? { from: preview.from, to: preview.to } : undefined;
  if (!renamePair && preview.kind === 'rename' && currentFields.length === contract.fields.length) {
    for (let i = 0; i < currentFields.length; i += 1) {
      const prevField = currentFields[i];
      const nextField = contract.fields[i];
      if (prevField && nextField && prevField.name !== nextField.name) {
        renamePair = { from: prevField.name, to: nextField.name };
        break;
      }
    }
  }

  return inTransaction(pool, async client => {
    const priorContracts = await client.query<{ id: string }>(
      `SELECT id FROM tracker_contracts WHERE workspace=$1 AND owner=$2 AND lower(name)=lower($3)`,
      [workspace, owner, trackerName]
    );
    const oldContractIds = priorContracts.rows.map(item => String(item.id));
    if (!oldContractIds.includes(current.id)) oldContractIds.push(current.id);

    await insertTrackerContract(client as unknown as Pool, workspace, owner, {
      id, name: contract.name, timeField: contract.timeField, fields: contract.fields, version
    });
    const stored = await client.query(
      `SELECT e.id, e.values
       FROM tracker_entries e
       JOIN tracker_contracts c ON c.id = e.tracker_id
       WHERE e.workspace=$1 AND e.owner=$2 AND c.workspace=$1 AND c.owner=$2 AND lower(c.name)=lower($3)`,
      [workspace, owner, trackerName]
    );
    const after = new Map(preview.rows.map(row => [row.id, row.values]));
    const updated: UndoBody['updated'] = [];
    for (const row of stored.rows as Array<{ id: string; values: Record<string, unknown> }>) {
      const next = after.get(String(row.id));
      if (!next || JSON.stringify(next) === JSON.stringify(row.values)) continue;
      updated.push({ id: String(row.id), values: row.values });
      await client.query(
        'UPDATE tracker_entries SET values=$4::jsonb WHERE id=$1 AND workspace=$2 AND owner=$3',
        [row.id, workspace, owner, JSON.stringify(next)]
      );
    }

    const reg = await client.query<{ undo: string | null; goals: string | null; settings: string | null }>(
      `SELECT
         to_regclass('public.table_undo') AS undo,
         to_regclass('public.table_goals') AS goals,
         to_regclass('public.table_settings') AS settings`
    );
    const hasUndo = Boolean(reg.rows[0]?.undo);
    const hasGoals = Boolean(reg.rows[0]?.goals);
    const hasSettings = Boolean(reg.rows[0]?.settings);

    const goalsBefore: SavedGoalBefore[] = [];
    if (hasGoals && oldContractIds.length > 0) {
      const existingGoals = await client.query<{
        id: string;
        tracker_id: string;
        field: string | null;
        group_by: string | null;
        filter: unknown;
      }>(
        `SELECT id, tracker_id, field, group_by, filter
         FROM table_goals
         WHERE workspace=$1 AND owner=$2 AND tracker_id = ANY($3::uuid[])`,
        [workspace, owner, oldContractIds]
      );
      for (const goal of existingGoals.rows) {
        goalsBefore.push({
          id: String(goal.id),
          tracker_id: String(goal.tracker_id),
          field: goal.field ?? null,
          group_by: goal.group_by ?? null,
          filter: goal.filter ?? null
        });
        let nextField = goal.field ?? null;
        let nextGroupBy = goal.group_by ?? null;
        let nextFilter = goal.filter ?? null;
        if (renamePair) {
          if (nextField === renamePair.from) nextField = renamePair.to;
          if (nextGroupBy === renamePair.from) nextGroupBy = renamePair.to;
          if (Array.isArray(nextFilter)) {
            nextFilter = nextFilter.map(item =>
              item && typeof item === 'object' && !Array.isArray(item) && (item as { field?: unknown }).field === renamePair.from
                ? { ...(item as Record<string, unknown>), field: renamePair.to }
                : item
            );
          }
        }
        await client.query(
          `UPDATE table_goals
           SET tracker_id=$4, field=$5, group_by=$6, filter=$7::jsonb
           WHERE id=$1 AND workspace=$2 AND owner=$3`,
          [goal.id, workspace, owner, id, nextField, nextGroupBy, nextFilter ? JSON.stringify(nextFilter) : null]
        );
      }
    }

    const settingsBefore: SavedSettingsBefore[] = [];
    if (hasSettings) {
      const targetLower = contract.name.toLowerCase();
      const existingSettings = await client.query<{
        table_name: string;
        tracker_id: string;
        record: Record<string, unknown>;
      }>(
        `SELECT table_name, tracker_id, record
         FROM table_settings
         WHERE workspace=$1 AND owner=$2`,
        [workspace, owner]
      );
      for (const row of existingSettings.rows) {
        const isSameTable = String(row.table_name).toLowerCase() === targetLower;
        const cascaded = renamePair
          ? cascadeSettingsRename(row.record, targetLower, isSameTable, renamePair.from, renamePair.to)
          : { changed: false, record: row.record };
        const nextTrackerId = isSameTable ? id : String(row.tracker_id);
        if (!cascaded.changed && nextTrackerId === String(row.tracker_id)) continue;
        settingsBefore.push({
          table_name: String(row.table_name),
          tracker_id: String(row.tracker_id),
          record: row.record
        });
        await client.query(
          `UPDATE table_settings
           SET tracker_id=$4, record=$5::jsonb, updated_at=now()
           WHERE workspace=$1 AND owner=$2 AND table_name=$3`,
          [workspace, owner, row.table_name, nextTrackerId, JSON.stringify(cascaded.record)]
        );
      }
    }

    if (hasUndo) {
      await client.query(
        `INSERT INTO table_undo (id, workspace, owner, tracker_id, kind, before, created_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
        [randomUUID(), workspace, owner, id, preview.kind, JSON.stringify({
          contractVersionBefore: Number(current.version),
          updated,
          ...(goalsBefore.length ? { goalsBefore } : {}),
          ...(settingsBefore.length ? { settingsBefore } : {})
        }), new Date().toISOString()]
      );
    }
    return { id, version, ...contract };
  });
}

export async function undoFieldChange(pool: Pool, workspace: string, owner: string, trackerName: string) {
  return inTransaction(pool, async client => {
    const reg = await client.query<{ undo: string | null; goals: string | null; settings: string | null }>(
      `SELECT
         to_regclass('public.table_undo') AS undo,
         to_regclass('public.table_goals') AS goals,
         to_regclass('public.table_settings') AS settings`
    );
    if (!reg.rows[0]?.undo) throw new Error('No undo is available.');
    const found = await client.query(
      `SELECT u.id, u.tracker_id, u.before
       FROM table_undo u
       JOIN tracker_contracts c ON c.id = u.tracker_id
       WHERE u.workspace=$1 AND u.owner=$2 AND lower(c.name)=lower($3)
       ORDER BY u.created_at DESC
       LIMIT 1`,
      [workspace, owner, trackerName]
    );
    const row = found.rows[0] as { id: string; tracker_id: string; before: unknown } | undefined;
    if (!row) throw new Error('No undo is available.');
    const body = readUndo(row.before);
    for (const entry of body.updated) {
      await client.query(
        'UPDATE tracker_entries SET values=$4::jsonb WHERE id=$1 AND workspace=$2 AND owner=$3',
        [entry.id, workspace, owner, JSON.stringify(entry.values)]
      );
    }
    if (reg.rows[0]?.goals) {
      if (body.goalsBefore?.length) {
        for (const goal of body.goalsBefore) {
          await client.query(
            `UPDATE table_goals
             SET tracker_id=$4, field=$5, group_by=$6, filter=$7::jsonb
             WHERE id=$1 AND workspace=$2 AND owner=$3`,
            [goal.id, workspace, owner, goal.tracker_id, goal.field, goal.group_by, goal.filter ? JSON.stringify(goal.filter) : null]
          );
        }
      } else {
        const priorContract = await client.query<{ id: string }>(
          `SELECT id FROM tracker_contracts WHERE workspace=$1 AND owner=$2 AND lower(name)=lower($3) AND version=$4`,
          [workspace, owner, trackerName, body.contractVersionBefore]
        );
        if (priorContract.rows[0]?.id) {
          await client.query(
            `UPDATE table_goals SET tracker_id=$4 WHERE workspace=$1 AND owner=$2 AND tracker_id=$3`,
            [workspace, owner, row.tracker_id, priorContract.rows[0].id]
          );
        }
      }
    }
    if (reg.rows[0]?.settings && body.settingsBefore?.length) {
      for (const item of body.settingsBefore) {
        await client.query(
          `UPDATE table_settings
           SET tracker_id=$4, record=$5::jsonb, updated_at=now()
           WHERE workspace=$1 AND owner=$2 AND table_name=$3`,
          [workspace, owner, item.table_name, item.tracker_id, JSON.stringify(item.record)]
        );
      }
    }
    const removed = await client.query(
      'DELETE FROM tracker_contracts WHERE id=$1 AND workspace=$2 AND owner=$3 AND version=$4',
      [row.tracker_id, workspace, owner, body.contractVersionBefore + 1]
    );
    if ((removed.rowCount ?? 0) !== 1) throw new Error('The newer contract version is unavailable.');
    await client.query('DELETE FROM table_undo WHERE id=$1 AND workspace=$2 AND owner=$3', [row.id, workspace, owner]);
    return { version: body.contractVersionBefore, restored: body.updated.length };
  });
}
