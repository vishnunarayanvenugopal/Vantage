import { MCP_SUPPORTED_VERSIONS, VANTAGE_MCP_TOOLS, handleMcpRequest, type McpDeps, type McpRequest } from './life-os-mcp.js';
import type { McpIdentity } from './mcp-ops.js';

/**
 * Vantage MCP over HTTP: stateless Streamable HTTP, one JSON-RPC message per POST, answered as JSON.
 * Authentication is a Bearer device token only. A cookie never authenticates here.
 * Browser requests from another origin are refused, so a web page cannot drive a token it does not hold.
 * Requests with no Origin header (native and command-line clients) are allowed.
 * Logs hold the token id, the tool name and the status. Never the arguments, never the token.
 */

export const MCP_PATH = '/mcp';
export const MCP_BODY_LIMIT_BYTES = 16 * 1024;
export const MCP_READS_PER_MINUTE = 60;
export const MCP_WRITES_PER_MINUTE = 20;
const WINDOW_MS = 60_000;
const PRUNE_AT = 5_000;
const WRITE_TOOLS = new Set(VANTAGE_MCP_TOOLS.filter(tool => tool.write).map(tool => tool.name));
const BEARER = /^Bearer (vnt_dev_[a-f0-9]{64})$/;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

export type McpRateLimiter = {
  take: (key: string, limit: number) => { ok: true } | { ok: false; retryAfterSeconds: number };
};

/** Fixed one-minute windows, kept in memory per process. */
export function createRateLimiter(now: () => number = Date.now): McpRateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    take(key, limit) {
      const at = now();
      const current = windows.get(key);
      if (current && at - current.start < WINDOW_MS) {
        if (current.count < limit) {
          current.count += 1;
          return { ok: true };
        }
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((current.start + WINDOW_MS - at) / 1000)) };
      }
      if (windows.size >= PRUNE_AT) {
        for (const [known, value] of windows) if (at - value.start >= WINDOW_MS) windows.delete(known);
      }
      windows.set(key, { start: at, count: 1 });
      return { ok: true };
    }
  };
}

const defaultLimiter = createRateLimiter();

export type McpHttpRequest = {
  method: string;
  /** The address this server answers on, such as https://host. */
  expectedOrigin: string;
  origin?: string | undefined;
  authorization?: string | undefined;
  contentType?: string | undefined;
  protocolVersion?: string | undefined;
  /** The body as text, or null when it was larger than MCP_BODY_LIMIT_BYTES. */
  body: string | null;
};

export type McpHttpResponse = { status: number; headers: Record<string, string>; body: string };

export type McpLogLine = { event: 'mcp'; status: number; tokenId?: string; tool?: string };

export type McpHttpDeps = {
  /** Returns who holds this token, or null when it is unknown, revoked or expired. */
  verify: (rawToken: string) => Promise<McpIdentity | null>;
  /** Records that the token was used. Throttled by the caller. Errors are ignored. */
  touch?: ((identity: McpIdentity) => Promise<void>) | undefined;
  /** The tool and scope checks for one verified token. */
  runFor: (identity: McpIdentity) => McpDeps;
  limiter?: McpRateLimiter | undefined;
  log?: ((line: McpLogLine) => void) | undefined;
};

function rpcError(status: number, id: string | number | null, code: number, message: string, headers: Record<string, string> = {}): McpHttpResponse {
  return { status, headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) };
}

function isJsonType(contentType: string | undefined): boolean {
  return contentType?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Answers one HTTP request to /mcp. Pure apart from the injected dependencies. */
export async function handleMcpHttp(req: McpHttpRequest, deps: McpHttpDeps): Promise<McpHttpResponse> {
  const log = deps.log ?? (() => undefined);
  if (req.method !== 'POST') return rpcError(405, null, -32000, 'Send JSON-RPC messages with POST.', { allow: 'POST' });
  if (req.origin !== undefined && req.origin !== req.expectedOrigin) return rpcError(403, null, -32003, 'This origin is not allowed.');

  const raw = BEARER.exec(req.authorization ?? '')?.[1];
  const identity = raw ? await deps.verify(raw) : null;
  if (!identity) {
    log({ event: 'mcp', status: 401 });
    return rpcError(401, null, -32001, 'The token is missing, invalid, expired or revoked.', { 'www-authenticate': 'Bearer' });
  }
  const tokenId = identity.device.id;

  if (!isJsonType(req.contentType)) return rpcError(415, null, -32700, 'Send the request as application/json.');
  if (req.protocolVersion !== undefined && !(MCP_SUPPORTED_VERSIONS as readonly string[]).includes(req.protocolVersion)) {
    return rpcError(400, null, -32600, 'Unsupported MCP protocol version.');
  }
  if (req.body === null) return rpcError(413, null, -32600, 'The request is larger than 16 KB.');

  let parsed: unknown;
  try {
    parsed = JSON.parse(req.body);
  } catch {
    log({ event: 'mcp', tokenId, status: 400 });
    return rpcError(400, null, -32700, 'Parse error');
  }
  if (Array.isArray(parsed)) return rpcError(400, null, -32600, 'Batch requests are not supported.');
  if (!isObject(parsed)) return rpcError(400, null, -32600, 'Invalid request.');
  const message = parsed as McpRequest;

  const named = message.method === 'tools/call' && typeof message.params?.name === 'string' ? message.params.name : undefined;
  const tool = named && VANTAGE_MCP_TOOLS.some(item => item.name === named) ? named : undefined;
  const bucket = tool && WRITE_TOOLS.has(tool) ? 'write' : 'read';
  const verdict = (deps.limiter ?? defaultLimiter).take(`${tokenId}:${bucket}`, bucket === 'write' ? MCP_WRITES_PER_MINUTE : MCP_READS_PER_MINUTE);
  if (!verdict.ok) {
    log({ event: 'mcp', tokenId, ...(tool ? { tool } : {}), status: 429 });
    return rpcError(429, message.id ?? null, -32029, 'Too many requests. Wait and try again.', { 'retry-after': String(verdict.retryAfterSeconds) });
  }

  if (deps.touch) await deps.touch(identity).catch(() => undefined);
  const reply = await handleMcpRequest(message, deps.runFor(identity));
  if (!reply) {
    log({ event: 'mcp', tokenId, ...(tool ? { tool } : {}), status: 202 });
    return { status: 202, headers: { 'cache-control': 'no-store' }, body: '' };
  }
  log({ event: 'mcp', tokenId, ...(tool ? { tool } : {}), status: 200 });
  return { status: 200, headers: JSON_HEADERS, body: JSON.stringify(reply) };
}
