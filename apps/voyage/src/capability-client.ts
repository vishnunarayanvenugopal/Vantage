import type { Capability, CapabilityTool } from '@life-os/voyage-contracts';
import type { VoyageStore } from './voyage-store.js';

/**
 * Live calls to a capability that is reachable over HTTP. A tool is looked up in the capability's stored `tools`
 * list. Its method, route, access and scope come from that record, so no tool name, route or noun is written here.
 * Every call asks the store first. A refused call is audited by the store and makes no HTTP request.
 */

export type FetchLike = typeof fetch;

/** The part of the store this client uses. Tests can pass a store, or anything with the same two methods. */
export type CapabilityStore = Pick<VoyageStore, 'checkAccess' | 'snapshot'>;

export interface InvokeCapabilityInput {
  agentId: string;
  capabilityId: string;
  /** The tool's name as the capability declares it. `tool` is the same thing, and `tool` wins when both are given. */
  verb?: string | undefined;
  tool?: string | undefined;
  args?: Record<string, unknown> | undefined;
  fetchImpl?: FetchLike | undefined;
}

export type InvokeCapabilityResult =
  | { ok: false; allowed: false; reason: string }
  | { ok: boolean; allowed: true; status: number; data: unknown; error?: string };

const REQUEST_TIMEOUT_MS = 15_000;

/** The tool a capability declares under this name, or undefined. A pure lookup: nothing is checked or called. */
export function findTool(cap: Pick<Capability, 'tools'> | undefined, name: string): CapabilityTool | undefined {
  return cap?.tools?.find(tool => tool.name === name);
}

/** The value the policy checks against a grant's allow list: the argument the tool names as its scope, when it is text. */
export function scopeOf(tool: Pick<CapabilityTool, 'scopeArg'>, args: Record<string, unknown> | undefined): string | undefined {
  if (!tool.scopeArg) return undefined;
  const value = args?.[tool.scopeArg];
  return typeof value === 'string' ? value : undefined;
}

export async function invokeCapability(store: CapabilityStore, input: InvokeCapabilityInput): Promise<InvokeCapabilityResult> {
  const name = input.tool ?? input.verb;
  const cap = store.snapshot().capabilities.find(item => item.id === input.capabilityId);
  const tool = name === undefined ? undefined : findTool(cap, name);
  if (!cap || !tool) return { ok: false, allowed: false, reason: 'unknown_tool' };

  const decision = store.checkAccess(
    { agentId: input.agentId, capabilityId: cap.id, access: tool.access, table: scopeOf(tool, input.args) },
    { simulate: false }
  );
  if (!decision.allowed) return { ok: false, allowed: false, reason: decision.reason };

  if (!cap.endpoint) return { ok: false, allowed: true, status: 0, data: null, error: 'capability has no endpoint' };

  const headers: Record<string, string> = { accept: 'application/json' };
  const token = cap.config.deviceToken;
  if (token) headers.authorization = `Bearer ${token}`;
  const hasBody = tool.method !== 'GET' && tool.method !== 'DELETE';
  if (hasBody) headers['content-type'] = 'application/json';

  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${cap.endpoint}${tool.route}`, {
      method: tool.method,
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
