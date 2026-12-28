import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { selectTrackerRetry } from './store-adapter.js';
import { listTrackers, saveEntry } from './trackers.js';

/**
 * Core ingest: scoped device tokens that let a device or adapter write rows into one person's tables.
 * Core knows shapes only (a table, its rows, a token, its scopes). It imports no Layer 2 assistant or adapter module.
 * Tokens are stored per owner in personal_profile.value.deviceTokensByUser[owner]. Only sha256(token) is stored.
 */

export const deviceScopes = ['ingest', 'tables:read', 'events:read'] as const;
export type DeviceScope = (typeof deviceScopes)[number];

export type DeviceTokenRecord = {
  id: string;
  label: string;
  scopes: DeviceScope[];
  allowedTables?: string[];
  tokenHash: string;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
};

export type DeviceTokenPublic = Omit<DeviceTokenRecord, 'tokenHash'>;

export const DEVICE_TOKEN_PREFIX = 'vnt_dev_';
const DEVICE_TOKEN_PATTERN = /^vnt_dev_[a-f0-9]{64}$/;
const MAX_ACTIVE_DEVICES = 50;
const MAX_ALLOWED_TABLES = 50;

export const createDeviceTokenInput = z.strictObject({
  label: z.string().trim().min(1).max(80),
  scopes: z.array(z.enum(deviceScopes)).min(1).max(deviceScopes.length),
  allowedTables: z.array(z.string().trim().min(1).max(80)).max(MAX_ALLOWED_TABLES).optional()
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

/** Pure check: may this device use the scope on this table? */
export function canDeviceAccessTable(
  device: Pick<DeviceTokenRecord, 'scopes' | 'allowedTables' | 'revokedAt'>,
  scope: DeviceScope,
  tableName: string
): boolean {
  if (device.revokedAt) return false;
  if (!device.scopes.includes(scope)) return false;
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
  input: { workspace: string; owner: string; label: string; scopes: readonly DeviceScope[]; allowedTables?: readonly string[] | undefined }
): Promise<{ device: DeviceTokenPublic; token: string }> {
  const label = input.label.trim();
  if (!label) throw new CoreIngestError(400, 'A device needs a label.');
  const scopes = [...new Set(input.scopes)];
  if (!scopes.length) throw new CoreIngestError(400, 'A device needs at least one scope.');
  const allowedTables = normalizeTables(input.allowedTables);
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
  return sanitizeDevice(next);
}

function sameDigest(stored: string, digest: string): boolean {
  const left = Buffer.from(stored, 'utf8');
  const right = Buffer.from(digest, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Finds the active device that holds this raw token. Returns null for a malformed, unknown or revoked token. */
export async function verifyDeviceToken(
  pool: Pool,
  rawToken: string
): Promise<{ workspace: string; owner: string; device: DeviceTokenPublic } | null> {
  if (typeof rawToken !== 'string' || !DEVICE_TOKEN_PATTERN.test(rawToken)) return null;
  const digest = hashDeviceToken(rawToken);
  const { rows } = await pool.query<{ workspace: string; value: unknown }>(
    "SELECT workspace, value FROM personal_profile WHERE value->'deviceTokensByUser' IS NOT NULL"
  );
  for (const row of rows) {
    if (!isRecord(row.value)) continue;
    const byUser = row.value.deviceTokensByUser;
    if (!isRecord(byUser)) continue;
    for (const owner of Object.keys(byUser)) {
      for (const record of devicesFor(byUser, owner)) {
        if (record.revokedAt) continue;
        if (sameDigest(record.tokenHash, digest)) {
          return { workspace: row.workspace, owner, device: sanitizeDevice(record) };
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

async function touchDevice(pool: Pool, workspace: string, owner: string, deviceId: string): Promise<void> {
  const profile = await readProfile(pool, workspace);
  const list = devicesFor(profile.deviceTokensByUser, owner);
  const at = list.findIndex(device => device.id === deviceId);
  if (at < 0) return;
  list[at] = { ...list[at]!, lastSeenAt: new Date().toISOString() };
  await writeProfile(pool, workspace, withDevices(profile, owner, list));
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
): Promise<{ saved: Awaited<ReturnType<typeof saveEntry>>; replayed: boolean }> {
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
  const saved = await saveEntry(pool, input.workspace, input.owner, input.owner, tracker.id, input.values, occurredAt, timeZone, retryKey);
  await touchDevice(pool, input.workspace, input.owner, input.device.id);
  return { saved, replayed };
}
