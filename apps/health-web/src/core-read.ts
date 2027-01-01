import type { Pool } from 'pg';
import { dateInZone } from '@life-os/health-contracts';
import { z } from 'zod';
import { canDeviceAccessTable, hasDeviceScope, type DeviceScope, type DeviceTokenPublic } from './core-ingest.js';
import { listGoals, resolveEffectiveGoals } from './table-goals.js';
import { routineNext } from './routines.js';
import { listEntries, listTrackers, type TrackerContract } from './trackers.js';

/**
 * Core read-only REST: tables, recent rows, goals and the next routine slot.
 * Callers are either a scoped device token (needs read:tables, read:goals or read:routines for the route) or a personal session.
 * A device token with allowedTables sees only those tables. Core knows shapes only; it imports no Layer 2 module.
 */

export const CORE_READ_PATHS = [
  '/api/core/v1/tables',
  '/api/core/v1/entries/query',
  '/api/core/v1/goals',
  '/api/core/v1/routines/next'
] as const;

export type CoreReadIdentity = { workspace: string; owner: string; device?: DeviceTokenPublic | undefined };
export type CoreReadResult = { status: number; body: unknown };

export const DEFAULT_QUERY_LIMIT = 50;
export const MAX_QUERY_LIMIT = 500;

export const entriesQueryInput = z.strictObject({
  tableName: z.string().trim().min(1).max(80),
  limit: z.number().int().min(1).max(MAX_QUERY_LIMIT).optional()
});

/** True for the four read routes. The method must match each route. */
export function isCoreReadRoute(method: string, pathname: string): boolean {
  if (method === 'GET') return pathname === '/api/core/v1/tables' || pathname === '/api/core/v1/goals' || pathname === '/api/core/v1/routines/next';
  if (method === 'POST') return pathname === '/api/core/v1/entries/query';
  return false;
}

function denied(): CoreReadResult {
  return { status: 403, body: { error: 'This device may not read that table.' } };
}

/** A device token may read a table only with the read:tables scope, and only a table on its allowedTables list. */
function readable(identity: CoreReadIdentity, tableName: string): boolean {
  if (!identity.device) return true;
  return canDeviceAccessTable(identity.device, 'read:tables', tableName);
}

/** The scope each read route needs from a device token. A personal session needs none. */
export function coreReadScope(pathname: string): DeviceScope {
  if (pathname === '/api/core/v1/goals') return 'read:goals';
  if (pathname === '/api/core/v1/routines/next') return 'read:routines';
  return 'read:tables';
}

function isoText(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value ?? '');
}

/** The tables the caller may read: id, name, time field, version and fields. */
export async function coreTables(pool: Pool, identity: CoreReadIdentity): Promise<CoreReadResult> {
  const trackers = await listTrackers(pool, identity.workspace, identity.owner);
  const tables = trackers
    .filter(tracker => readable(identity, tracker.name))
    .map(tracker => ({ id: tracker.id, name: tracker.name, timeField: tracker.timeField, version: tracker.version, fields: tracker.fields }));
  return { status: 200, body: { tables } };
}

/** The newest rows of one table the caller may read. Rows are the stored values, unchanged. */
export async function coreEntries(pool: Pool, identity: CoreReadIdentity, input: z.infer<typeof entriesQueryInput>): Promise<CoreReadResult> {
  if (!readable(identity, input.tableName)) return denied();
  const wanted = input.tableName.trim().toLowerCase();
  const tracker = (await listTrackers(pool, identity.workspace, identity.owner)).find(item => item.name.trim().toLowerCase() === wanted);
  if (!tracker) return { status: 404, body: { error: 'Table not found.' } };
  const entries = await listEntries(pool, identity.workspace, identity.owner, tracker.name, '1970-01-01T00:00:00.000Z', input.limit ?? DEFAULT_QUERY_LIMIT);
  return {
    status: 200,
    body: {
      table: tracker.name,
      rows: entries.map(entry => ({ id: entry.id, values: entry.values, occurredAt: isoText(entry.occurredAt), timeZone: entry.timeZone }))
    }
  };
}

/** The goals in force across the caller's readable tables: stored goals plus the limits set on fields. */
export async function coreGoals(pool: Pool, identity: CoreReadIdentity): Promise<CoreReadResult> {
  const trackers = (await listTrackers(pool, identity.workspace, identity.owner)).filter(tracker => readable(identity, tracker.name));
  const goals: Array<Record<string, unknown>> = [];
  for (const tracker of trackers) {
    const stored = await listGoals(pool, identity.workspace, identity.owner, tracker.id);
    const contract = { name: tracker.name, timeField: tracker.timeField, fields: tracker.fields } as unknown as TrackerContract;
    for (const goal of resolveEffectiveGoals(stored, contract)) goals.push({ ...goal, tableName: tracker.name });
  }
  return { status: 200, body: { goals } };
}

export type CoreRoutineQuery = {
  routineId?: string | undefined;
  routineName?: string | undefined;
  slot?: string | undefined;
  day?: string | undefined;
  timeZone?: string | undefined;
};

/**
 * The next slot for one routine, as routine.next reads it. `day` is the person's local date; when absent it is
 * today in `timeZone`, or in UTC. A routine linked to a table the device may not read is not listed.
 */
export async function coreRoutineNext(pool: Pool, identity: CoreReadIdentity, query: CoreRoutineQuery): Promise<CoreReadResult> {
  const timeZone = query.timeZone ?? 'UTC';
  let today: string;
  try {
    today = dateInZone(new Date().toISOString(), timeZone);
  } catch {
    return { status: 400, body: { error: 'timeZone must be an IANA time zone name.' } };
  }
  const asOfDate = query.day ?? today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) return { status: 400, body: { error: 'day must be a calendar date (YYYY-MM-DD).' } };
  const result = await routineNext({
    pool,
    workspace: identity.workspace,
    owner: identity.owner,
    asOfDate,
    ...(query.routineId ? { routineId: query.routineId } : {}),
    ...(query.routineName ? { routineName: query.routineName } : {}),
    ...(query.slot ? { slotOverride: query.slot } : {}),
    ...(identity.device ? { canReadTable: (tableName: string) => readable(identity, tableName) } : {})
  });
  return { status: 200, body: result };
}

/** Routes one read request for an already-verified identity. `body` is the parsed JSON body of a POST, else undefined. */
export async function runCoreRead(
  pool: Pool,
  identity: CoreReadIdentity,
  request: { pathname: string; search: URLSearchParams; body: unknown }
): Promise<CoreReadResult> {
  const { pathname, search } = request;
  if (identity.device && (identity.device.revokedAt || !hasDeviceScope(identity.device.scopes, coreReadScope(pathname)))) {
    return { status: 403, body: { error: `This device has no ${coreReadScope(pathname)} scope.` } };
  }
  if (pathname === '/api/core/v1/tables') return coreTables(pool, identity);
  if (pathname === '/api/core/v1/goals') return coreGoals(pool, identity);
  if (pathname === '/api/core/v1/routines/next') {
    return coreRoutineNext(pool, identity, {
      routineId: search.get('routineId') || undefined,
      routineName: search.get('routineName') || undefined,
      slot: search.get('slot') || undefined,
      day: search.get('day') || undefined,
      timeZone: search.get('timeZone') || undefined
    });
  }
  if (pathname === '/api/core/v1/entries/query') {
    const parsed = entriesQueryInput.safeParse(request.body);
    if (!parsed.success) return { status: 400, body: { error: 'Invalid entries query. Send tableName and an optional limit from 1 to 500.' } };
    return coreEntries(pool, identity, parsed.data);
  }
  return { status: 404, body: { error: 'Unknown core route.' } };
}
