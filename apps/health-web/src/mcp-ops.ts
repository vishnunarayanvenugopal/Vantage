import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { dateInZone } from '@life-os/health-contracts';
import { canDeviceAccessTable, hasDeviceScope, mcpWriterTag, type DeviceTokenPublic } from './core-ingest.js';
import { coreEntries, coreGoals, coreRoutineNext, coreTables, type CoreReadIdentity, type CoreRoutineQuery } from './core-read.js';
import { runCalculation, type Calculation, type CalculationSources, type SourceRow } from './calculation-run.js';
import { documentFactView, findAnyDocument, runDocsSearch, wrapUntrustedDocumentFacts } from './document-knowledge.js';
import { VANTAGE_MCP_TOOLS, type ToolOutcome } from './life-os-mcp.js';
import { readTableSettings } from './table-settings.js';
import { deleteTrackerBatch, selectTrackerRetry, type StoredTrackerEntry } from './store-adapter.js';
import { listEntries, listTrackers, parsedEntryValues, saveEntry, trackerContract, type TrackerContract } from './trackers.js';

/**
 * Runs one Vantage MCP tool for an authenticated token. Code knows shapes only: tables, rows, goals, calculations and
 * documents are read as stored. Every read and write goes through the token's scopes and allowedTables.
 * A write is tagged with its source (mcp:<device id>:<label>) and a batch id, so undo takes back exactly that write.
 */

export type McpIdentity = { workspace: string; owner: string; device: DeviceTokenPublic };

/** Rows read for a calculation reach back to the first stored row. */
const EPOCH = '1970-01-01T00:00:00.000Z';
const CALCULATION_ROWS = 2000;
const TODAY_ROWS = 500;
const TODAY_LOOKBACK_MS = 48 * 3_600_000;

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value ?? '');
}

function findByName<T extends { name: string }>(list: readonly T[], name: string): T | undefined {
  const wanted = name.trim().toLowerCase();
  return list.find(item => item.name.trim().toLowerCase() === wanted);
}

/** The writer tag for rows one token writes. Stored in tracker_entries.writer. */
export function mcpSource(device: Pick<DeviceTokenPublic, 'id' | 'label'>): string {
  return mcpWriterTag(device);
}

const notFound = (message: string): ToolOutcome => ({ status: 404, body: { error: message } });
const refused = (message: string): ToolOutcome => ({ status: 403, body: { error: message } });
const invalid = (message: string): ToolOutcome => ({ status: 400, body: { error: message } });

function rowProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : 'the row is not valid';
  return text.replace(/\s+/g, ' ').slice(0, 200);
}

function sourceRow(entry: StoredTrackerEntry): SourceRow {
  const at = iso(entry.occurredAt);
  return { day: dateInZone(at, entry.timeZone), values: entry.values, at };
}

/** Runs one tool. The arguments have already been checked by the tool's schema in life-os-mcp.ts. */
export async function runMcpTool(pool: Pool, identity: McpIdentity, name: string, args: unknown): Promise<ToolOutcome> {
  const tool = VANTAGE_MCP_TOOLS.find(item => item.name === name);
  if (!tool || identity.device.revokedAt || !hasDeviceScope(identity.device.scopes, tool.scope)) {
    return refused('This token may not use that tool.');
  }
  const core: CoreReadIdentity = { workspace: identity.workspace, owner: identity.owner, device: identity.device };
  switch (name) {
    case 'tables.list':
      return coreTables(pool, core);
    case 'tables.describe':
      return describeTable(pool, core, args as { tableName: string });
    case 'entries.query':
      return coreEntries(pool, core, args as { tableName: string; limit?: number });
    case 'calculations.run':
      return runStoredCalculation(pool, identity, args as { tableName: string; name: string; timeZone?: string | undefined });
    case 'workspace.snapshot':
      return snapshot(pool, identity, args as { timeZone?: string | undefined });
    case 'goals.evaluate':
      return coreGoals(pool, core);
    case 'routines.next':
      return coreRoutineNext(pool, core, args as CoreRoutineQuery);
    case 'today.get':
      return todayRows(pool, identity, args as { timeZone?: string | undefined });
    case 'docs.search': {
      const input = args as { query: string; maxResults?: number | undefined };
      const result = await runDocsSearch(pool, identity.workspace, identity.owner, { query: input.query, maxResults: input.maxResults });
      return { status: 200, text: result.summary };
    }
    case 'docs.get': {
      const doc = await findAnyDocument(pool, identity.workspace, identity.owner, (args as { documentId: string }).documentId);
      if (!doc) return notFound('No stored document has that id.');
      return { status: 200, text: wrapUntrustedDocumentFacts([documentFactView(doc)]) };
    }
    case 'entries.add':
      return addRows(pool, identity, args as AddInput);
    case 'entries.undo':
      return undoBatch(pool, identity, args as { batchId: string });
    default:
      return refused('This token may not use that tool.');
  }
}

async function describeTable(pool: Pool, core: CoreReadIdentity, input: { tableName: string }): Promise<ToolOutcome> {
  const listed = await coreTables(pool, core);
  const tables = (listed.body as { tables: Array<{ name: string }> }).tables;
  const table = findByName(tables, input.tableName);
  if (!table) return notFound('Table not found, or this token may not read it.');
  return { status: 200, body: { table } };
}

async function runStoredCalculation(
  pool: Pool,
  identity: McpIdentity,
  input: { tableName: string; name: string; timeZone?: string | undefined }
): Promise<ToolOutcome> {
  const { device, workspace, owner } = identity;
  if (!canDeviceAccessTable(device, 'read:tables', input.tableName)) return refused('This token may not read that table.');
  const zone = input.timeZone ?? 'UTC';
  if (!validZone(zone)) return invalid('timeZone must be an IANA time zone name.');
  const trackers = await listTrackers(pool, workspace, owner);
  const tracker = findByName(trackers, input.tableName);
  if (!tracker) return notFound('Table not found, or this token may not read it.');
  const settings = await readTableSettings(pool, workspace, owner, tracker.id);
  const stored = findByName(settings.calculations, input.name);
  if (!stored) return notFound('No calculation with that name is stored on this table.');

  // Every table the calculation reads must be one this token may read. A table that does not exist is a missing input.
  const sources = new Map<string, SourceRow[]>();
  const readsProfile = Object.values(stored.inputs).some(item => 'profile' in item);
  for (const item of Object.values(stored.inputs)) {
    if (!('table' in item)) continue;
    if (!canDeviceAccessTable(device, 'read:tables', item.table)) return refused('This calculation reads a table this token may not read.');
    const source = findByName(trackers, item.table);
    if (!source || sources.has(source.name.toLowerCase())) continue;
    const entries = await listEntries(pool, workspace, owner, source.name, EPOCH, CALCULATION_ROWS);
    sources.set(source.name.toLowerCase(), entries.map(sourceRow));
  }
  const context: CalculationSources = {
    rows: table => sources.get(table.trim().toLowerCase()) ?? [],
    // Profile values are not shared with AI tokens yet, so a profile input is reported as missing, never guessed.
    profile: {},
    today: dateInZone(new Date().toISOString(), zone)
  };
  const run = runCalculation(stored as unknown as Calculation, context);
  return {
    status: 200,
    body: {
      tableName: tracker.name,
      run,
      ...(readsProfile ? { profileNote: 'Profile values are not shared with AI tokens yet. Profile inputs are reported as missing.' } : {})
    }
  };
}

async function snapshot(pool: Pool, identity: McpIdentity, input: { timeZone?: string | undefined }): Promise<ToolOutcome> {
  const core: CoreReadIdentity = { workspace: identity.workspace, owner: identity.owner, device: identity.device };
  const listed = await coreTables(pool, core);
  const body: Record<string, unknown> = { tables: (listed.body as { tables: unknown }).tables };
  if (hasDeviceScope(identity.device.scopes, 'read:goals')) {
    body.goals = (((await coreGoals(pool, core)).body) as { goals: unknown }).goals;
  }
  if (hasDeviceScope(identity.device.scopes, 'read:today')) {
    const today = await todayRows(pool, identity, input);
    if (today.status === 200) body.today = today.body;
  }
  return { status: 200, body };
}

async function todayRows(pool: Pool, identity: McpIdentity, input: { timeZone?: string | undefined }): Promise<ToolOutcome> {
  const zone = input.timeZone ?? 'UTC';
  if (!validZone(zone)) return invalid('timeZone must be an IANA time zone name.');
  const day = dateInZone(new Date().toISOString(), zone);
  const since = new Date(Date.now() - TODAY_LOOKBACK_MS).toISOString();
  const readable = (await listTrackers(pool, identity.workspace, identity.owner))
    .filter(tracker => canDeviceAccessTable(identity.device, 'read:tables', tracker.name));
  const tables: Array<{ tableName: string; rows: Array<{ id: string; values: unknown; occurredAt: string }> }> = [];
  for (const tracker of readable) {
    const entries = await listEntries(pool, identity.workspace, identity.owner, tracker.name, since, TODAY_ROWS);
    const rows = entries
      .filter(entry => dateInZone(iso(entry.occurredAt), zone) === day)
      .map(entry => ({ id: entry.id, values: entry.values, occurredAt: iso(entry.occurredAt) }));
    if (rows.length) tables.push({ tableName: tracker.name, rows });
  }
  return { status: 200, body: { day, timeZone: zone, tables } };
}

type AddInput = {
  tableName: string;
  rows: Array<{ values: Record<string, unknown>; occurredAt?: string | undefined; timeZone?: string | undefined; idempotencyKey?: string | undefined }>;
};

/**
 * Writes one batch of rows, all or none. Every row is checked against the table's contract before anything is saved.
 * If a save fails part way, the rows this batch already wrote are taken back.
 */
async function addRows(pool: Pool, identity: McpIdentity, input: AddInput): Promise<ToolOutcome> {
  const { device, workspace, owner } = identity;
  if (!canDeviceAccessTable(device, 'write:entries', input.tableName)) return refused('This token may not write to that table.');
  const tracker = findByName(await listTrackers(pool, workspace, owner), input.tableName);
  if (!tracker) return notFound('Table not found, or this token may not write to it.');
  const contract: TrackerContract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });

  const prepared: Array<{ index: number; values: Record<string, unknown>; occurredAt: string; timeZone: string; key: string | undefined }> = [];
  for (const [index, row] of input.rows.entries()) {
    const occurredAt = row.occurredAt ?? new Date().toISOString();
    if (Number.isNaN(Date.parse(occurredAt))) return invalid(`Row ${index + 1}: occurredAt must be a date and time.`);
    const timeZone = row.timeZone ?? 'UTC';
    if (!validZone(timeZone)) return invalid(`Row ${index + 1}: timeZone must be an IANA time zone name.`);
    try {
      parsedEntryValues(contract, row.values, occurredAt, timeZone);
    } catch (error) {
      return invalid(`Row ${index + 1}: ${rowProblem(error)}`);
    }
    prepared.push({ index, values: row.values, occurredAt, timeZone, key: row.idempotencyKey });
  }

  const batchId = randomUUID();
  const writer = mcpSource(device);
  const saved: Array<{ row: number; id: string; replayed: boolean }> = [];
  try {
    for (const item of prepared) {
      const retryKey = item.key ? `mcp:${device.id}:${item.key}` : `mcp:${device.id}:${batchId}:${item.index}`;
      const replayed = item.key ? Boolean(await selectTrackerRetry(pool, workspace, owner, retryKey)) : false;
      const result = await saveEntry(pool, workspace, owner, writer, tracker.id, item.values, item.occurredAt, item.timeZone, retryKey, batchId);
      saved.push({ row: item.index + 1, id: result.id, replayed });
    }
  } catch {
    await deleteTrackerBatch(pool, workspace, owner, writer, batchId).catch(() => 0);
    return { status: 409, body: { error: 'Nothing was saved. A row conflicts with an earlier one or could not be stored. Fix it and send the batch again.' } };
  }
  return { status: 201, body: { batchId, tableName: tracker.name, added: saved.filter(row => !row.replayed).length, rows: saved } };
}

/** Takes back the rows one batch added. Only rows this token wrote under this batch id are removed. */
async function undoBatch(pool: Pool, identity: McpIdentity, input: { batchId: string }): Promise<ToolOutcome> {
  const removed = await deleteTrackerBatch(pool, identity.workspace, identity.owner, mcpSource(identity.device), input.batchId);
  return { status: 200, body: { batchId: input.batchId, removed } };
}
