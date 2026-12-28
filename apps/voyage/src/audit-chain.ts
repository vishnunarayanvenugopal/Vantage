import { createHash } from 'node:crypto';
import { AuditEvent, type ActorKind } from '@life-os/voyage-contracts';

/**
 * Append-only audit log. Each entry carries the hash of the one before it, so changing, removing or
 * reordering any entry breaks the chain from that point on. Appending returns a new array and never
 * changes the old one. Timestamps are passed in by the caller, so these functions stay pure.
 *
 * This detects in-place edits. It does not stop someone who rewrites the whole chain; for that, the
 * latest hash has to be anchored somewhere the writer cannot change.
 */

export const GENESIS_HASH = '0'.repeat(64);

export interface AuditInput {
  at: string;
  actor: ActorKind;
  action: string;
  workId?: string;
  payload: Record<string, unknown>;
}

/** Keys sorted at every depth, no whitespace, arrays in order. Throws on values JSON cannot carry exactly. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('audit values must be finite numbers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  throw new TypeError(`audit values cannot hold a ${typeof value}`);
}

export function hashBody(body: Omit<AuditEvent, 'hash'>): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

/** Returns a new array with one more entry. The input array is not changed. */
export function appendAudit(entries: readonly AuditEvent[], input: AuditInput): AuditEvent[] {
  const last = entries[entries.length - 1];
  const body: Omit<AuditEvent, 'hash'> = {
    index: entries.length,
    at: input.at,
    actor: input.actor,
    action: input.action,
    payload: input.payload,
    prevHash: last ? last.hash : GENESIS_HASH,
    ...(input.workId !== undefined ? { workId: input.workId } : {})
  };
  const entry = AuditEvent.parse({ ...body, hash: hashBody(body) });
  return [...entries, entry];
}

export interface ChainVerdict {
  ok: boolean;
  brokenIndex?: number;
}

/** Walks the chain from the start. Reports the first index whose position, link or hash does not hold. */
export function verifyAuditChain(entries: readonly AuditEvent[]): ChainVerdict {
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const expectedPrev = index === 0 ? GENESIS_HASH : entries[index - 1]!.hash;
    if (entry.index !== index) return { ok: false, brokenIndex: index };
    if (entry.prevHash !== expectedPrev) return { ok: false, brokenIndex: index };
    const { hash, ...body } = entry;
    if (hashBody(body) !== hash) return { ok: false, brokenIndex: index };
  }
  return { ok: true };
}
