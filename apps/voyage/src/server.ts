import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { z } from 'zod';
import { invokeCapability, type FetchLike } from './capability-client.js';
import { ChannelQueue } from './channel-queue.js';
import { PendingStore, handleVoyageChat, type IntentParser } from './chat-gateway.js';
import { runSimulatedWorkScenario } from './sim-runner.js';
import { EscalationDecision, SANDBOX_ACTORS, VoyageError, type VoyageStore } from './voyage-store.js';

/**
 * HTTP surface for the Voyage screen. Plain node:http, no framework. The server binds loopback only and
 * refuses requests whose Host or Origin is not loopback. Every POST must be JSON, which a cross-site form
 * cannot send without a preflight this server never answers.
 */

export interface VoyageServerOptions {
  store: VoyageStore;
  /** Folder served as the screen. Files outside it are never served. */
  publicDir: string;
  /** Shared secret for daemon heartbeats. When missing or empty, every heartbeat is refused. */
  daemonToken?: string;
  /** Channel message queues. A new empty queue is made when none is given. */
  channels?: ChannelQueue;
  /** Chat gateway dependencies. Tests pass a stubbed fetch; the pending store defaults to one keyed on the store's clock. */
  chat?: { fetchImpl?: FetchLike | undefined; pending?: PendingStore | undefined; parse?: IntentParser | undefined };
}

type ResolvedOptions = VoyageServerOptions & { channels: ChannelQueue; chat: { fetchImpl?: FetchLike | undefined; pending: PendingStore; parse?: IntentParser | undefined } };

const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};
const SCREEN_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ');

const ConfigBody = z.strictObject({ config: z.record(z.string().min(1).max(120), z.string().max(2000)) });
const HeartbeatBody = z.strictObject({ capabilityId: z.string().min(1) });
const AgentBody = z.strictObject({
  id: z.string().min(1).max(80).optional(),
  projectId: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  actor: z.enum(SANDBOX_ACTORS),
  capabilityIds: z.array(z.string().min(1)).min(1),
  sandboxMode: z.enum(['read_only', 'read_write']),
  enabled: z.boolean().optional()
});
const AccessBody = z.strictObject({
  agentId: z.string().min(1),
  capabilityId: z.string().min(1),
  access: z.enum(['read', 'write']).optional(),
  path: z.string().max(500).optional(),
  table: z.string().max(120).optional(),
  simulate: z.boolean().optional()
});
const ResolveBody = z.strictObject({ decision: EscalationDecision });
const InvokeBody = z
  .strictObject({
    agentId: z.string().min(1),
    capabilityId: z.string().min(1),
    /** The tool's name as the capability declares it. `tool` is the same thing. */
    verb: z.string().min(1).max(120).optional(),
    tool: z.string().min(1).max(120).optional(),
    args: z.record(z.string().min(1).max(120), z.unknown()).optional()
  })
  .refine(body => body.verb !== undefined || body.tool !== undefined, 'a tool name is required');
const ChannelId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'channel id is lower-case letters, digits and hyphens');
const ChannelInboundBody = z.strictObject({
  userId: z.string().min(1).max(120),
  text: z.string().min(1).max(4000),
  attachments: z
    .array(z.strictObject({ name: z.string().min(1).max(200), type: z.string().min(1).max(120), size: z.number().int().min(0).optional() }))
    .max(10)
    .optional()
});

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface Reply {
  status: number;
  body: unknown;
}

interface Context {
  req: IncomingMessage;
  store: VoyageStore;
  channels: ChannelQueue;
  chat: { fetchImpl?: FetchLike | undefined; pending: PendingStore; parse?: IntentParser | undefined };
  daemonToken?: string;
  params: string[];
}

interface Route {
  method: 'GET' | 'POST';
  pattern: RegExp;
  run: (context: Context) => Promise<Reply> | Reply;
}

const ROUTES: Route[] = [
  {
    method: 'GET',
    pattern: /^\/api\/voyage\/state$/,
    run: ({ store }) => ({ status: 200, body: store.viewState() })
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/capabilities\/([^/]+)\/toggle$/,
    run: ({ store, params }) => ({ status: 200, body: { capability: store.toggleCapability(params[0]!) } })
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/capabilities\/([^/]+)\/config$/,
    run: async ({ req, store, params }) => {
      const body = ConfigBody.parse(await readJson(req));
      return { status: 200, body: { capability: store.updateCapabilityConfig(params[0]!, body.config) } };
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/daemons\/heartbeat$/,
    run: async ({ req, store, daemonToken }) => {
      if (!tokenMatches(req.headers['x-voyage-token'], daemonToken)) {
        return { status: 401, body: { error: 'daemon token is missing or wrong' } };
      }
      const body = HeartbeatBody.parse(await readJson(req));
      return { status: 200, body: { capability: store.recordHeartbeat(body.capabilityId) } };
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/agents$/,
    run: async ({ req, store }) => {
      const body = AgentBody.parse(await readJson(req));
      return { status: 200, body: { agent: store.upsertAgent(body) } };
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/agents\/([^/]+)\/toggle$/,
    run: ({ store, params }) => ({ status: 200, body: { agent: store.toggleAgent(params[0]!) } })
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/access\/check$/,
    run: async ({ req, store }) => {
      const { simulate = false, ...request } = AccessBody.parse(await readJson(req));
      const result = store.checkAccess(request, { simulate });
      return { status: 200, body: { ...result, simulated: simulate } };
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/escalations\/([^/]+)\/resolve$/,
    run: async ({ req, store, params }) => {
      const body = ResolveBody.parse(await readJson(req));
      return { status: 200, body: store.resolveEscalation(params[0]!, body.decision) };
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/sim\/run$/,
    run: ({ store }) => ({ status: 200, body: runSimulatedWorkScenario(store) })
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/capabilities\/invoke$/,
    run: async ({ req, store }) => {
      const body = InvokeBody.parse(await readJson(req));
      return { status: 200, body: await invokeCapability(store, body) };
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/v1\/channels\/([^/]+)\/inbound$/,
    run: async ({ req, store, channels, params }) => {
      const channelId = ChannelId.parse(params[0]!);
      const body = ChannelInboundBody.parse(await readJson(req));
      channels.assertRoom('inbound', channelId);
      const messageId = `msg-${randomUUID().slice(0, 12)}`;
      store.recordChannelInbound({
        channelId,
        messageId,
        userId: body.userId,
        chars: body.text.length,
        attachments: body.attachments?.length ?? 0
      });
      channels.pushInbound({
        id: messageId,
        channelId,
        userId: body.userId,
        text: body.text,
        attachments: body.attachments ?? [],
        at: store.now().toISOString()
      });
      return { status: 200, body: { ok: true, messageId, channelId, reply: 'Received by harness' } };
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/voyage\/v1\/chat$/,
    run: async ({ req, store, chat }) => {
      const result = await handleVoyageChat(store, await readJson(req), chat);
      return { status: result.status, body: result.body };
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/voyage\/v1\/channels\/([^/]+)\/outbound$/,
    run: ({ channels, params }) => {
      const channelId = ChannelId.parse(params[0]!);
      return { status: 200, body: { ok: true, channelId, messages: channels.drainOutbound(channelId) } };
    }
  }
];

export function createVoyageServer(options: VoyageServerOptions): Server {
  const publicDir = resolve(options.publicDir);
  const pending = options.chat?.pending ?? new PendingStore(() => options.store.now().getTime());
  const resolved: ResolvedOptions = {
    ...options,
    channels: options.channels ?? new ChannelQueue(),
    chat: { fetchImpl: options.chat?.fetchImpl, pending, parse: options.chat?.parse }
  };
  return createServer((req, res) => {
    void handle(req, res, resolved, publicDir).catch(error => {
      if (!res.headersSent) sendError(res, error);
      else res.end();
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, options: ResolvedOptions, publicDir: string): Promise<void> {
  if (!isLoopbackHost(req.headers.host) || !isLoopbackOrigin(req.headers.origin)) {
    return sendJson(res, 403, { error: 'only the local screen may use this server' });
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';

  if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname, publicDir);
  return serveApi(req, res, url.pathname, method, options);
}

async function serveApi(req: IncomingMessage, res: ServerResponse, pathname: string, method: string, options: ResolvedOptions): Promise<void> {
  if (method === 'POST' && !isJsonRequest(req)) {
    return sendJson(res, 415, { error: 'send JSON with content-type application/json' });
  }
  let pathMatched = false;
  for (const route of ROUTES) {
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    const params = match.slice(1).map(decodePathPart);
    const reply = await route.run({
      req,
      store: options.store,
      channels: options.channels,
      chat: options.chat,
      ...(options.daemonToken !== undefined ? { daemonToken: options.daemonToken } : {}),
      params
    });
    return sendJson(res, reply.status, reply.body);
  }
  if (pathMatched) return sendJson(res, 405, { error: 'method not allowed' });
  return sendJson(res, 404, { error: 'not found' });
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, publicDir: string): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
  let relative: string;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  } catch {
    return sendJson(res, 400, { error: 'bad path' });
  }
  const full = resolve(publicDir, relative);
  const type = CONTENT_TYPES[extname(full)];
  if (!full.startsWith(`${publicDir}${sep}`) || type === undefined) return sendJson(res, 404, { error: 'not found' });
  let body: Buffer;
  try {
    body = await readFile(full);
  } catch {
    return sendJson(res, 404, { error: 'not found' });
  }
  res.writeHead(200, {
    'content-type': type,
    'content-length': body.length,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'content-security-policy': SCREEN_POLICY
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, 'request body is not valid JSON');
  }
}

function decodePathPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new HttpError(400, 'path contains a bad percent-encoding');
  }
}

function isJsonRequest(req: IncomingMessage): boolean {
  return (req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json');
}

function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return false;
  return LOOPBACK_HOSTS.has(host.replace(/:\d+$/, ''));
}

function isLoopbackOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/** Constant-time comparison. A missing or empty expected token never matches. */
function tokenMatches(header: string | string[] | undefined, expected: string | undefined): boolean {
  if (!expected || typeof header !== 'string') return false;
  const given = Buffer.from(header);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
  if (error instanceof VoyageError) return sendJson(res, error.status, { error: error.message });
  if (error instanceof z.ZodError) {
    return sendJson(res, 400, { error: 'invalid request', issues: error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) });
  }
  console.error('voyage: unexpected error', error);
  return sendJson(res, 500, { error: 'internal error' });
}
