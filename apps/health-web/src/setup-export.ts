import type { Pool } from 'pg';
import { z } from 'zod';
import { needsRegisteredCatalog, validatePageSpec, type PageSpec } from './page-spec.js';
import { personalActivate, personalActive, personalLatest, personalList, personalSave } from './personal-adaptive.js';
import { readStoredProfile, saveProfile, type ProfileValue } from './profile-read.js';
import { listGoals, removeGoal, saveGoal, tableGoal } from './table-goals.js';
import { readTableSettings, saveTableSettings, tableSettings, type TableSettings } from './table-settings.js';
import { listTrackers, reviseTracker, saveTracker, trackerContract, trackerField, type TrackerContract, type TrackerField } from './trackers.js';

const kind = 'tables-and-dashboards' as const;

const exportedGoal = z.strictObject({
  tableName: z.string().trim().min(1).max(40),
  field: z.string().min(1).max(40).optional(),
  formula: z.string().min(1).max(40).optional(),
  filter: tableGoal.shape.filter,
  groupBy: tableGoal.shape.groupBy,
  comparator: tableGoal.shape.comparator,
  value: tableGoal.shape.value,
  valueHigh: tableGoal.shape.valueHigh,
  period: tableGoal.shape.period,
  windowDays: tableGoal.shape.windowDays,
  endDate: tableGoal.shape.endDate,
  measure: tableGoal.shape.measure,
  note: tableGoal.shape.note
}).superRefine((goal, ctx) => {
  if (!goal.field && !goal.formula) ctx.addIssue({ code: 'custom', message: 'a goal needs a field or a formula id' });
  if (goal.field && goal.formula) ctx.addIssue({ code: 'custom', message: 'a goal names a field or a formula id, not both' });
});

const exportedValue = z.strictObject({
  name: z.string().trim().min(1).max(40),
  value: z.number().finite(),
  unit: z.string().trim().max(20).optional()
});

export const setupFile = z.strictObject({
  kind: z.literal(kind),
  version: z.literal(1),
  exportedAt: z.string().min(1).max(40).optional(),
  defaultLayoutName: z.string().trim().min(1).max(80).optional(),
  trackers: z.array(trackerContract).max(80),
  settings: z.array(z.strictObject({
    table: z.string().trim().min(1).max(40),
    record: tableSettings
  })).max(80),
  goals: z.array(exportedGoal).max(200),
  layouts: z.array(z.strictObject({
    name: z.string().trim().min(1).max(80),
    description: z.unknown()
  })).max(40),
  values: z.array(exportedValue).max(40).optional()
});
export type SetupFile = z.infer<typeof setupFile>;

export type ImportSetupResult = {
  createdTables: string[];
  updatedTables: string[];
  settings: string[];
  goals: string[];
  layouts: string[];
  values: number;
  notes: string[];
};

function emptySettings(record: TableSettings): boolean {
  return !record.labelField && !record.section &&
    record.blocks.length === 0 && record.calculations.length === 0 &&
    !(record.fills && record.fills.length) &&
    !(record.connectors && record.connectors.length);
}

function byName(trackers: Awaited<ReturnType<typeof listTrackers>>, name: string) {
  return trackers.find(item => item.name.toLowerCase() === name.toLowerCase());
}

function fieldPayload(field: TrackerField): TrackerField {
  return trackerField.parse(field);
}

/** Copy table shapes, calculations, goals, dashboards, and named numbers. Omit rows, chat, and body details. */
export async function exportSetup(pool: Pool, workspace: string, owner: string): Promise<SetupFile> {
  const trackers = await listTrackers(pool, workspace, owner);
  const contracts: TrackerContract[] = trackers.map(item => trackerContract.parse({
    name: item.name,
    timeField: item.timeField,
    fields: item.fields.map(fieldPayload)
  }));
  const settings: SetupFile['settings'] = [];
  for (const item of trackers) {
    const record = tableSettings.parse(await readTableSettings(pool, workspace, owner, item.id));
    if (emptySettings(record)) continue;
    settings.push({ table: item.name, record });
  }
  const latestNameByLower = new Map(trackers.map(item => [item.name.toLowerCase(), item.name]));
  const idToName = new Map(trackers.map(item => [item.id, item.name]));
  const allContractRows = await pool
    .query<{ id: unknown; name: unknown }>(
      'SELECT id, name FROM tracker_contracts WHERE workspace=$1 AND owner=$2 ORDER BY version DESC',
      [workspace, owner]
    )
    .catch(() => ({ rows: [] as Array<{ id: unknown; name: unknown }> }));
  for (const row of allContractRows.rows) {
    if (!row.id || !row.name) continue;
    const rawName = String(row.name);
    idToName.set(String(row.id), latestNameByLower.get(rawName.toLowerCase()) ?? rawName);
  }
  const goals: SetupFile['goals'] = [];
  for (const goal of await listGoals(pool, workspace, owner)) {
    const tableName = idToName.get(goal.table);
    if (!tableName) continue;
    goals.push(exportedGoal.parse({
      tableName,
      ...(goal.field ? { field: goal.field } : {}),
      ...(goal.formula ? { formula: goal.formula } : {}),
      ...(goal.filter ? { filter: goal.filter } : {}),
      ...(goal.groupBy ? { groupBy: goal.groupBy } : {}),
      comparator: goal.comparator,
      value: goal.value,
      ...(goal.valueHigh !== undefined ? { valueHigh: goal.valueHigh } : {}),
      period: goal.period,
      ...(goal.windowDays !== undefined ? { windowDays: goal.windowDays } : {}),
      ...(goal.endDate ? { endDate: goal.endDate } : {}),
      ...(goal.measure ? { measure: goal.measure } : {}),
      ...(goal.note ? { note: goal.note } : {})
    }));
  }
  const layouts: SetupFile['layouts'] = [];
  for (const item of await personalList(pool, workspace, owner, { includePageSpec: true })) {
    if (!item.pageSpec) continue;
    layouts.push({ name: item.name, description: item.pageSpec });
  }
  const { rows } = await pool.query('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  const stored = rows[0] ? readStoredProfile(rows[0].value) : { values: [] as ProfileValue[] };
  const values = stored.values.map(item => exportedValue.parse(item.unit ? item : { name: item.name, value: item.value }));
  const active = await personalActive(pool, workspace, owner);
  return {
    kind,
    version: 1,
    exportedAt: new Date().toISOString(),
    ...(active ? { defaultLayoutName: active.name } : {}),
    trackers: contracts,
    settings,
    goals,
    layouts,
    ...(values.length ? { values } : {})
  };
}

async function applyTracker(
  pool: Pool, workspace: string, owner: string, incoming: TrackerContract, notes: string[]
): Promise<'created' | 'updated' | 'unchanged'> {
  const existing = byName(await listTrackers(pool, workspace, owner), incoming.name);
  if (!existing) {
    await saveTracker(pool, workspace, owner, incoming);
    return 'created';
  }
  if (existing.timeField !== incoming.timeField) {
    notes.push(`Kept the date field on "${existing.name}"; the file used a different one.`);
  }
  const have = new Set(existing.fields.map(field => field.name));
  let added = 0;
  let currentCount = existing.fields.length;
  for (const field of incoming.fields) {
    if (have.has(field.name)) continue;
    if (currentCount >= 20) {
      notes.push(`Skipped extra fields on "${existing.name}"; a table holds at most 20 fields.`);
      break;
    }
    await reviseTracker(pool, workspace, owner, existing.name, { add: field });
    have.add(field.name);
    currentCount += 1;
    added += 1;
  }
  return added ? 'updated' : 'unchanged';
}

async function replaceGoals(
  pool: Pool, workspace: string, owner: string, trackerId: string, incoming: Array<z.infer<typeof exportedGoal>>
) {
  for (const goal of await listGoals(pool, workspace, owner, trackerId)) {
    await removeGoal(pool, workspace, owner, goal.id);
  }
  for (const goal of incoming) {
    await saveGoal(pool, {
      workspace,
      owner,
      table: trackerId,
      field: goal.field,
      formula: goal.formula,
      filter: goal.filter,
      groupBy: goal.groupBy,
      comparator: goal.comparator,
      value: goal.value,
      valueHigh: goal.valueHigh,
      period: goal.period,
      windowDays: goal.windowDays,
      endDate: goal.endDate,
      measure: goal.measure,
      note: goal.note
    });
  }
}

async function mergeNamedValues(pool: Pool, workspace: string, incoming: ProfileValue[]) {
  const { rows } = await pool.query('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  const current = rows[0] ? readStoredProfile(rows[0].value) : readStoredProfile(undefined);
  const merged = new Map(current.values.map(item => [item.name.toLowerCase(), item]));
  for (const item of incoming) merged.set(item.name.toLowerCase(), item);
  await saveProfile(pool, workspace, {
    heightCm: current.heightCm,
    age: current.age,
    gender: current.gender,
    goal: current.goal,
    activity: current.activity,
    values: [...merged.values()]
  });
  return incoming.length;
}

/** Apply a file from exportSetup. Never copies logged rows. Adds missing fields; does not delete fields or rows. */
export async function importSetup(
  pool: Pool, workspace: string, owner: string, payload: unknown
): Promise<ImportSetupResult> {
  const file = setupFile.parse(payload);
  const notes: string[] = [];
  const createdTables: string[] = [];
  const updatedTables: string[] = [];
  for (const contract of file.trackers) {
    const change = await applyTracker(pool, workspace, owner, contract, notes);
    if (change === 'created') createdTables.push(contract.name);
    if (change === 'updated') updatedTables.push(contract.name);
  }
  const trackers = await listTrackers(pool, workspace, owner);
  const settings: string[] = [];
  for (const item of file.settings) {
    const table = byName(trackers, item.table);
    if (!table) {
      notes.push(`Skipped settings for "${item.table}"; that table is not on this account.`);
      continue;
    }
    try {
      await saveTableSettings(pool, workspace, owner, table.id, item.record);
      settings.push(table.name);
    } catch (error) {
      notes.push(`Could not store settings for "${item.table}": ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }
  const goalsByTable = new Map<string, Array<z.infer<typeof exportedGoal>>>();
  for (const goal of file.goals) {
    const key = goal.tableName.toLowerCase();
    const list = goalsByTable.get(key) ?? [];
    list.push(goal);
    goalsByTable.set(key, list);
  }
  const goals: string[] = [];
  for (const [key, list] of goalsByTable) {
    const table = byName(trackers, key);
    if (!table) {
      notes.push(`Skipped goals for "${list[0]?.tableName}"; that table is not on this account.`);
      continue;
    }
    await replaceGoals(pool, workspace, owner, table.id, list);
    goals.push(table.name);
  }
  const layouts: string[] = [];
  let defaultRevision: number | undefined;
  for (const layout of file.layouts) {
    let pageSpec: PageSpec;
    try {
      pageSpec = validatePageSpec(layout.description, { registered: needsRegisteredCatalog(layout.description) });
    } catch (error) {
      notes.push(`Skipped dashboard "${layout.name}": ${error instanceof Error ? error.message : 'invalid page'}`);
      continue;
    }
    const latest = await personalLatest(pool, workspace, owner, layout.name);
    const saved = await personalSave(pool, {
      workspace, username: owner, name: layout.name, pageSpec, expectedRevision: latest?.revision ?? 0
    });
    if (!saved.ok) {
      notes.push(`Could not save dashboard "${layout.name}"; it changed while importing.`);
      continue;
    }
    layouts.push(layout.name);
    if (file.defaultLayoutName && layout.name === file.defaultLayoutName) defaultRevision = saved.revision;
  }
  if (defaultRevision !== undefined) {
    try {
      await personalActivate(pool, workspace, owner, defaultRevision);
    } catch (error) {
      notes.push(`Dashboards were saved, but the default view could not be switched: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }
  let values = 0;
  if (file.values?.length) {
    const normalizedValues: ProfileValue[] = file.values.map(item =>
      item.unit ? { name: item.name, value: item.value, unit: item.unit } : { name: item.name, value: item.value }
    );
    values = await mergeNamedValues(pool, workspace, normalizedValues);
  }
  return { createdTables, updatedTables, settings, goals, layouts, values, notes };
}
