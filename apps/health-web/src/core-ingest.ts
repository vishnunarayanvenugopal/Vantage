import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { selectTrackerRetry } from './store-adapter.js';
import { listTrackers, saveEntry } from './trackers.js';

/**
 * Core ingest: scoped device tokens that let a device, an adapter or an external AI client (kind 'mcp') use one person's tables.
 * Core knows shapes only (a table, its rows, a token, its scopes). It imports no Layer 2 assistant or adapter module.
 * Tokens are stored per owner in personal_profile.value.deviceTokensByUser[owner]. Only sha256(token) is stored.
 */

/**
 * Granular scopes. The two older names stay valid: 'tables:read' grants read:tables, read:goals and read:routines
 * (what it always gave), and 'ingest' grants write:entries.
 */
export const deviceScopes = [
  'ingest', 'tables:read', 'events:read',
  'read:tables', 'read:goals', 'read:routines', 'read:today', 'read:docs', 'write:entries'
] as const;
export type DeviceScope = (typeof deviceScopes)[number];
export const deviceKinds = ['device', 'mcp'] as const;
export type DeviceKind = (typeof deviceKinds)[number];

export type DeviceTokenRecord = {
  id: string;
  label: string;
  scopes: DeviceScope[];
  allowedTables?: string[];
  /** 'mcp' marks a token made for an external AI client. Absent on older device tokens. */
  kind?: DeviceKind;
  tokenHash: string;
  createdAt: string;
  /** When the token stops working. Absent means it does not expire. */
  expiresAt?: string;
  lastSeenAt?: string;
  revokedAt?: string;
};

export type DeviceTokenPublic = Omit<DeviceTokenRecord, 'tokenHash'>;

export const DEVICE_TOKEN_PREFIX = 'vnt_dev_';
const DEVICE_TOKEN_PATTERN = /^vnt_dev_[a-f0-9]{64}$/;
const MAX_ACTIVE_DEVICES = 50;
const MAX_ALLOWED_TABLES = 50;
const MAX_TOKEN_DAYS = 366;
/** How long a verified token is trusted without reading storage again. Revoking a token clears it here at once. */
const VERIFY_CACHE_MS = 30_000;
const VERIFY_CACHE_MAX = 500;
/** lastSeenAt is written at most this often per device, so busy clients do not race on the profile row. */
const SEEN_WRITE_MS = 60_000;

export const createDeviceTokenInput = z.strictObject({
  label: z.string().trim().min(1).max(80),
  scopes: z.array(z.enum(deviceScopes)).min(1).max(deviceScopes.length),
  allowedTables: z.array(z.string().trim().min(1).max(80)).max(MAX_ALLOWED_TABLES).optional(),
  kind: z.enum(deviceKinds).optional(),
  expiresAt: z.string().trim().min(10).max(40).optional()
});

export const deviceIngestInput = z.strictObject({
  tableName: z.string().trim().min(1).max(80),
  values: z.record(z.string().trim().min(1).max(40), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])),
  occurredAt: z.string().trim().min(10).max(40).optional(),
  timeZone: z.string().trim().min(1).max(64).optional(),
  idempotencyKey: z.string().trim().min(8).max(100).optional()
});

/** An error with the HTTP status the route should return. */
export class CoreIngestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'CoreIngestError';
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDeviceRecord(value: unknown): value is DeviceTokenRecord {
  return isRecord(value) && typeof value.id === 'string' && typeof value.tokenHash === 'string' && Array.isArray(value.scopes);
}

export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Drops the hash so a record is safe to return. */
export function sanitizeDevice(record: DeviceTokenRecord): DeviceTokenPublic {
  const { tokenHash: _hash, ...open } = record;
  return open;
}

/** The key stored on a row written by a device. Prefixed with the device id so two devices never share a retry. */
export function deviceRetryKey(deviceId: string, idempotencyKey: string): string {
  return `dev:${deviceId}:${idempotencyKey}`;
}

/** The source tag stored on every row an AI token writes. Stored in tracker_entries.writer. */
export function mcpWriterTag(device: Pick<DeviceTokenPublic, 'id' | 'label'>): string {
  return `mcp:${device.id}:${device.label}`;
}

/** Maps an older scope name to the granular one it means. Other names map to themselves. */
function canonicalScope(scope: DeviceScope): DeviceScope {
  if (scope === 'tables:read') return 'read:tables';
  if (scope === 'ingest') return 'write:entries';
  return scope;
}

/** The granular scopes a token holds. 'tables:read' also holds the goal and routine reads it always gave. */
export function grantedScopes(scopes: readonly DeviceScope[]): Set<DeviceScope> {
  const granted = new Set<DeviceScope>();
  for (const scope of scopes) {
    granted.add(canonicalScope(scope));
    if (scope === 'tables:read') {
      granted.add('read:goals');
      granted.add('read:routines');
    }
  }
  return granted;
}

/** True when the token holds the scope, counting the older names. */
export function hasDeviceScope(scopes: readonly DeviceScope[], wanted: DeviceScope): boolean {
  return grantedScopes(scopes).has(canonicalScope(wanted));
}

export function isDeviceExpired(device: Pick<DeviceTokenRecord, 'expiresAt'>, now = Date.now()): boolean {
  return device.expiresAt !== undefined && Date.parse(device.expiresAt) <= now;
}

/** Pure check: may this device use the scope on this table? A revoked or expired device may use nothing. */
export function canDeviceAccessTable(
  device: Pick<DeviceTokenRecord, 'scopes' | 'allowedTables' | 'revokedAt' | 'expiresAt'>,
  scope: DeviceScope,
  tableName: string
): boolean {
  if (device.revokedAt) return false;
  if (isDeviceExpired(device)) return false;
  if (!hasDeviceScope(device.scopes, scope)) return false;
  if (!device.allowedTables?.length) return true;
  const wanted = tableName.trim().toLowerCase();
  return device.allowedTables.some(name => name.trim().toLowerCase() === wanted);
}

async function readProfile(pool: Pool, workspace: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  return isRecord(rows[0]?.value) ? { ...rows[0].value } : {};
}

async function writeProfile(pool: Pool, workspace: string, profile: Record<string, unknown>): Promise<void> {
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(profile)]
  );
}

function devicesFor(byUser: unknown, owner: string): DeviceTokenRecord[] {
  if (!isRecord(byUser) || !Object.hasOwn(byUser, owner)) return [];
  const list = byUser[owner];
  return Array.isArray(list) ? list.filter(isDeviceRecord) : [];
}

function withDevices(profile: Record<string, unknown>, owner: string, list: DeviceTokenRecord[]): Record<string, unknown> {
  const byUser = isRecord(profile.deviceTokensByUser) ? { ...profile.deviceTokensByUser } : {};
  byUser[owner] = list;
  return { ...profile, deviceTokensByUser: byUser };
}

function normalizeTables(names: readonly string[] | undefined): string[] {
  return [...new Set((names ?? []).map(name => name.trim()).filter(Boolean))];
}

export async function createDeviceToken(
  pool: Pool,
  input: {
    workspace: string; owner: string; label: string; scopes: readonly DeviceScope[]; allowedTables?: readonly string[] | undefined;
    kind?: DeviceKind | undefined; expiresAt?: string | undefined;
  }
): Promise<{ device: DeviceTokenPublic; token: string }> {
  const label = input.label.trim();
  if (!label) throw new CoreIngestError(400, 'A device needs a label.');
  const scopes = [...new Set(input.scopes)];
  if (!scopes.length) throw new CoreIngestError(400, 'A device needs at least one scope.');
  const allowedTables = normalizeTables(input.allowedTables);
  let expiresAt: string | undefined;
  if (input.expiresAt !== undefined) {
    const at = Date.parse(input.expiresAt);
    if (Number.isNaN(at) || at <= Date.now()) throw new CoreIngestError(400, 'expiresAt must be a future date and time.');
    if (at > Date.now() + MAX_TOKEN_DAYS * 86_400_000) throw new CoreIngestError(400, `A device token lasts at most ${MAX_TOKEN_DAYS} days.`);
    expiresAt = new Date(at).toISOString();
  }
  const profile = await readProfile(pool, input.workspace);
  const existing = devicesFor(profile.deviceTokensByUser, input.owner);
  if (existing.filter(device => !device.revokedAt).length >= MAX_ACTIVE_DEVICES) {
    throw new CoreIngestError(409, 'Revoke an old device before adding another.');
  }
  const token = `${DEVICE_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
  const record: DeviceTokenRecord = {
    id: randomUUID(),
    label,
    scopes,
    ...(allowedTables.length ? { allowedTables } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    tokenHash: hashDeviceToken(token),
    createdAt: new Date().toISOString()
  };
  await writeProfile(pool, input.workspace, withDevices(profile, input.owner, [...existing, record]));
  return { device: sanitizeDevice(record), token };
}

export async function listDeviceTokens(pool: Pool, input: { workspace: string; owner: string }): Promise<DeviceTokenPublic[]> {
  const profile = await readProfile(pool, input.workspace);
  return devicesFor(profile.deviceTokensByUser, input.owner).map(sanitizeDevice);
}

type Verified = { workspace: string; owner: string; device: DeviceTokenPublic };
const verifyCache = new Map<string, Verified & { at: number }>();
const lastSeenWrite = new Map<string, number>();

/** Drops every cached verification for one device, so a revoke takes effect at once in this process. */
function evictDevice(deviceId: string): void {
  for (const [digest, entry] of verifyCache) if (entry.device.id === deviceId) verifyCache.delete(digest);
}

export async function revokeDeviceToken(
  pool: Pool,
  input: { workspace: string; owner: string; id: string }
): Promise<DeviceTokenPublic> {
  const profile = await readProfile(pool, input.workspace);
  const list = devicesFor(profile.deviceTokensByUser, input.owner);
  const at = list.findIndex(device => device.id === input.id);
  if (at < 0) throw new CoreIngestError(404, 'Device not found.');
  const current = list[at]!;
  const next = current.revokedAt ? current : { ...current, revokedAt: new Date().toISOString() };
  list[at] = next;
  await writeProfile(pool, input.workspace, withDevices(profile, input.owner, list));
  evictDevice(input.id);
  return sanitizeDevice(next);
}

function sameDigest(stored: string, digest: string): boolean {
  const left = Buffer.from(stored, 'utf8');
  const right = Buffer.from(digest, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Finds the active device that holds this raw token. Returns null for a malformed, unknown, revoked or expired token.
 * A verified token is remembered for a short time, so a busy client does not read every profile on each call.
 */
export async function verifyDeviceToken(
  pool: Pool,
  rawToken: string
): Promise<{ workspace: string; owner: string; device: DeviceTokenPublic } | null> {
  if (typeof rawToken !== 'string' || !DEVICE_TOKEN_PATTERN.test(rawToken)) return null;
  const digest = hashDeviceToken(rawToken);
  const cached = verifyCache.get(digest);
  if (cached && Date.now() - cached.at < VERIFY_CACHE_MS && !isDeviceExpired(cached.device) && !cached.device.revokedAt) {
    return { workspace: cached.workspace, owner: cached.owner, device: cached.device };
  }
  verifyCache.delete(digest);
  const { rows } = await pool.query<{ workspace: string; value: unknown }>(
    "SELECT workspace, value FROM personal_profile WHERE value->'deviceTokensByUser' IS NOT NULL"
  );
  for (const row of rows) {
    if (!isRecord(row.value)) continue;
    const byUser = row.value.deviceTokensByUser;
    if (!isRecord(byUser)) continue;
    for (const owner of Object.keys(byUser)) {
      for (const record of devicesFor(byUser, owner)) {
        if (record.revokedAt || isDeviceExpired(record)) continue;
        if (sameDigest(record.tokenHash, digest)) {
          const verified = { workspace: row.workspace, owner, device: sanitizeDevice(record) };
          if (verifyCache.size >= VERIFY_CACHE_MAX) verifyCache.delete(verifyCache.keys().next().value as string);
          verifyCache.set(digest, { ...verified, at: Date.now() });
          return verified;
        }
      }
    }
  }
  return null;
}

function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Records that a device was used. Written at most once a minute per device. */
export async function recordDeviceSeen(pool: Pool, input: { workspace: string; owner: string; device: DeviceTokenPublic }): Promise<void> {
  const last = lastSeenWrite.get(input.device.id) ?? Number.NEGATIVE_INFINITY;
  if (Date.now() - last < SEEN_WRITE_MS) return;
  const profile = await readProfile(pool, input.workspace);
  const list = devicesFor(profile.deviceTokensByUser, input.owner);
  const at = list.findIndex(device => device.id === input.device.id);
  if (at < 0) return;
  list[at] = { ...list[at]!, lastSeenAt: new Date().toISOString() };
  await writeProfile(pool, input.workspace, withDevices(profile, input.owner, list));
  lastSeenWrite.set(input.device.id, Date.now());
}

export async function ingestDeviceEvent(
  pool: Pool,
  input: {
    workspace: string;
    owner: string;
    device: DeviceTokenPublic;
    tableName: string;
    values: Record<string, unknown>;
    occurredAt?: string | undefined;
    timeZone?: string | undefined;
    idempotencyKey?: string | undefined;
  }
): Promise<{ saved: Awaited<ReturnType<typeof saveEntry>>; replayed: boolean; batchId?: string }> {
  if (!canDeviceAccessTable(input.device, 'ingest', input.tableName)) {
    throw new CoreIngestError(403, 'This device may not write to that table.');
  }
  const wanted = input.tableName.trim().toLowerCase();
  const tracker = (await listTrackers(pool, input.workspace, input.owner)).find(item => item.name.trim().toLowerCase() === wanted);
  if (!tracker) throw new CoreIngestError(404, 'Table not found.');
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(occurredAt))) throw new CoreIngestError(400, 'occurredAt must be a date and time.');
  const timeZone = input.timeZone ?? 'UTC';
  if (!isValidTimeZone(timeZone)) throw new CoreIngestError(400, 'timeZone must be an IANA time zone name.');
  const retryKey = input.idempotencyKey
    ? deviceRetryKey(input.device.id, input.idempotencyKey)
    : `dev:${input.device.id}:${randomUUID()}`;
  const replayed = input.idempotencyKey
    ? Boolean(await selectTrackerRetry(pool, input.workspace, input.owner, retryKey))
    : false;
  // An AI token's row is tagged with its source and a batch id, so entries.undo can take it back. A device's row is not.
  const isAi = input.device.kind === 'mcp';
  const batchId = isAi ? randomUUID() : undefined;
  const writer = isAi ? mcpWriterTag(input.device) : input.owner;
  const saved = await saveEntry(pool, input.workspace, input.owner, writer, tracker.id, input.values, occurredAt, timeZone, retryKey, batchId);
  await recordDeviceSeen(pool, input);
  return { saved, replayed, ...(batchId ? { batchId } : {}) };
}
