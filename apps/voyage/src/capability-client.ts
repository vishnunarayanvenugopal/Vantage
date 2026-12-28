import { z } from 'zod';
import { VoyageError, type VoyageStore } from './voyage-store.js';

/**
 * Live calls to a capability that is reachable over HTTP. Every call asks the store first. A refused call is
 * audited by the store and makes no HTTP request. The verbs are generic: a verb names a shape of call, and the
 * endpoint, the route and the device token come from the stored capability.
 */

interface VerbSpec {
  method: 'GET' | 'POST';
  route: string;
  access: 'read' | 'write';
}

const VERBS = {
  'tables.list': { method: 'GET', route: '/tables', access: 'read' },
  'entries.query': { method: 'POST', route: '/entries/query', access: 'read' },
  'entries.ingest': { method: 'POST', route: '/ingest', access: 'write' },
  'goals.evaluate': { method: 'GET', route: '/goals', access: 'read' },
  'routines.next': { method: 'GET', route: '/routines/next', access: 'read' }
} as const satisfies Record<string, VerbSpec>;

export const CapabilityVerb = z.enum(['tables.list', 'entries.query', 'entries.ingest', 'goals.evaluate', 'routines.next']);
export type CapabilityVerb = z.infer<typeof CapabilityVerb>;

/** The access a verb needs. A write verb is decided by the store as a write, never as a read. */
export function verbAccess(verb: CapabilityVerb): 'read' | 'write' {
  return VERBS[verb].access;
}

export type FetchLike = typeof fetch;

/** The part of the store this client uses. Tests can pass a store, or anything with the same two methods. */
export type CapabilityStore = Pick<VoyageStore, 'checkAccess' | 'snapshot'>;

export interface InvokeCapabilityInput {
  agentId: string;
  capabilityId: string;
  verb: CapabilityVerb;
  args?: Record<string, unknown> | undefined;
  fetchImpl?: FetchLike | undefined;
}

export type InvokeCapabilityResult =
  | { ok: false; allowed: false; reason: string }
  | { ok: boolean; allowed: true; status: number; data: unknown; error?: string };

const REQUEST_TIMEOUT_MS = 15_000;

export async function invokeCapability(store: CapabilityStore, input: InvokeCapabilityInput): Promise<InvokeCapabilityResult> {
  const parsedVerb = CapabilityVerb.safeParse(input.verb);
  if (!parsedVerb.success) throw new VoyageError(400, 'unknown capability verb');
  const spec: VerbSpec = VERBS[parsedVerb.data];

  const tableName = typeof input.args?.tableName === 'string' ? input.args.tableName : undefined;
  const decision = store.checkAccess(
    { agentId: input.agentId, capabilityId: input.capabilityId, access: spec.access, table: tableName },
    { simulate: false }
  );
  if (!decision.allowed) return { ok: false, allowed: false, reason: decision.reason };

  const cap = store.snapshot().capabilities.find(item => item.id === input.capabilityId);
  if (!cap) throw new VoyageError(404, 'capability not found');
  if (!cap.endpoint) return { ok: false, allowed: true, status: 0, data: null, error: 'capability has no endpoint' };

  const headers: Record<string, string> = { accept: 'application/json' };
  const token = cap.config.deviceToken;
  if (token) headers.authorization = `Bearer ${token}`;
  const hasBody = spec.method === 'POST';
  if (hasBody) headers['content-type'] = 'application/json';

  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${cap.endpoint}${spec.route}`, {
      method: spec.method,
      headers,
      ...(hasBody ? { body: JSON.stringify(input.args ?? {}) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    return { ok: res.ok, allowed: true, status: res.status, data: parseBody(await res.text()) };
  } catch {
    return { ok: false, allowed: true, status: 0, data: null, error: 'capability could not be reached' };
  }
}

/** JSON when it parses, otherwise the text as it came. Empty bodies are null. */
function parseBody(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
