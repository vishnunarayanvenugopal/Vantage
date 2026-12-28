import { pathToFileURL } from 'node:url';
import { z } from 'zod';

/**
 * Vantage MCP server: five generic verbs over the Core REST routes. Stdio JSON-RPC, one message per line.
 * Each verb is a call to /api/core/v1/*, made with a scoped device token (VANTAGE_DEVICE_TOKEN).
 * Core knows shapes only: a table name, rows, goals and routines are passed through as stored. No subject is named here.
 * handleMcpRequest is pure: it takes a callCore function, so tests run it without spawning a process.
 */

export type McpRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
export type McpReply = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } };
export type CoreCall = { method: 'GET' | 'POST'; path: string; body?: unknown };
export type CoreReply = { status: number; body: unknown };
export type McpDeps = { callCore: (call: CoreCall) => Promise<CoreReply> };

type JsonSchema = Record<string, unknown>;

export type VantageTool = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Checks the arguments and builds the Core call. Throws a ZodError when the arguments are wrong. */
  toCall: (args: Record<string, unknown>) => CoreCall;
};

function defineTool<T>(
  name: string,
  description: string,
  inputSchema: JsonSchema,
  schema: z.ZodType<T>,
  build: (args: T) => CoreCall
): VantageTool {
  return { name, description, inputSchema, toCall: args => build(schema.parse(args)) };
}

const tableName = { type: 'string', minLength: 1, maxLength: 80, description: 'The table name, as stored.' };
const dayText = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'A calendar date, YYYY-MM-DD, in the person\'s time zone.' };

const emptyInput: JsonSchema = { type: 'object', properties: {}, additionalProperties: false };

export const VANTAGE_MCP_TOOLS: readonly VantageTool[] = [
  defineTool(
    'tables.list',
    'List the tables the device may read: id, name, time field, version and fields.',
    emptyInput,
    z.strictObject({}),
    () => ({ method: 'GET', path: '/api/core/v1/tables' })
  ),
  defineTool(
    'entries.query',
    'Read the newest rows of one table, as stored. Returns id, values, occurredAt and timeZone for each row.',
    {
      type: 'object',
      properties: { tableName, limit: { type: 'integer', minimum: 1, maximum: 500, description: 'How many rows, newest first. Default 50.' } },
      required: ['tableName'],
      additionalProperties: false
    },
    z.strictObject({ tableName: z.string().trim().min(1).max(80), limit: z.number().int().min(1).max(500).optional() }),
    args => ({ method: 'POST', path: '/api/core/v1/entries/query', body: args })
  ),
  defineTool(
    'entries.ingest',
    'Write one row into a table the device may ingest into. Values are the stored field names and plain values.',
    {
      type: 'object',
      properties: {
        tableName,
        values: {
          type: 'object',
          description: 'Field name to value. Text, number, boolean or null.',
          additionalProperties: { type: ['string', 'number', 'boolean', 'null'] }
        },
        occurredAt: { type: 'string', description: 'When the row happened, as an ISO date and time. Default now.' },
        timeZone: { type: 'string', description: 'An IANA time zone name, such as Europe/London. Default UTC.' },
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 100, description: 'Repeat-safe key: the same key saves once.' }
      },
      required: ['tableName', 'values'],
      additionalProperties: false
    },
    z.strictObject({
      tableName: z.string().trim().min(1).max(80),
      values: z.record(z.string().trim().min(1).max(40), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])),
      occurredAt: z.string().trim().min(10).max(40).optional(),
      timeZone: z.string().trim().min(1).max(64).optional(),
      idempotencyKey: z.string().trim().min(8).max(100).optional()
    }),
    args => ({ method: 'POST', path: '/api/core/v1/ingest', body: args })
  ),
  defineTool(
    'goals.evaluate',
    'List the goals in force across the device\'s readable tables: stored goals and the limits set on fields. Each goal names its table.',
    emptyInput,
    z.strictObject({}),
    () => ({ method: 'GET', path: '/api/core/v1/goals' })
  ),
  defineTool(
    'routines.next',
    'Read the next slot of a stored rolling schedule. On the day of the newest rows it also gives today\'s slot, split into completed and remaining items.',
    {
      type: 'object',
      properties: {
        routineId: { type: 'string', description: 'The stored routine id. Optional when one routine is stored.' },
        routineName: { type: 'string', description: 'The stored routine name. Optional when one routine is stored.' },
        slot: { type: 'string', description: 'The slot title the person says they are on now.' },
        day: dayText,
        timeZone: { type: 'string', description: 'An IANA time zone name. Used for today when day is absent.' }
      },
      additionalProperties: false
    },
    z.strictObject({
      routineId: z.string().trim().min(1).max(80).optional(),
      routineName: z.string().trim().min(1).max(120).optional(),
      slot: z.string().trim().min(1).max(120).optional(),
      day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      timeZone: z.string().trim().min(1).max(64).optional()
    }),
    args => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) if (value !== undefined) query.set(key, value);
      const search = query.toString();
      return { method: 'GET', path: `/api/core/v1/routines/next${search ? `?${search}` : ''}` };
    }
  )
];

function ok(id: string | number | null, result: unknown): McpReply {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: string | number | null, code: number, message: string): McpReply {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolText(text: string, isError: boolean): unknown {
  return { content: [{ type: 'text', text }], isError };
}

function argumentProblem(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ');
  }
  return error instanceof Error ? error.message : 'arguments are not valid';
}

/**
 * Answers one JSON-RPC message. A message without an id is a notification and gets no reply (null).
 * Tool failures come back as a result with isError, so the model can read them. Protocol faults are JSON-RPC errors.
 */
export async function handleMcpRequest(req: McpRequest, deps: McpDeps): Promise<McpReply | null> {
  if (req.id === undefined) return null;
  const id = req.id;
  switch (req.method) {
    case 'initialize':
      return ok(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'vantage', version: '2' } });
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: VANTAGE_MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const name = typeof req.params?.name === 'string' ? req.params.name : '';
      const tool = VANTAGE_MCP_TOOLS.find(item => item.name === name);
      if (!tool) return fail(id, -32602, `Unknown tool: ${name || '(none)'}`);
      const rawArgs = req.params?.arguments ?? {};
      if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
        return ok(id, toolText(`Invalid arguments for ${name}: arguments must be an object.`, true));
      }
      let call: CoreCall;
      try {
        call = tool.toCall(rawArgs as Record<string, unknown>);
      } catch (error) {
        return ok(id, toolText(`Invalid arguments for ${name}: ${argumentProblem(error)}`, true));
      }
      try {
        const reply = await deps.callCore(call);
        const text = JSON.stringify(reply.body, null, 2);
        return ok(id, { content: [{ type: 'text', text }], isError: reply.status >= 400 });
      } catch (error) {
        return ok(id, toolText(`${name} could not reach Vantage: ${error instanceof Error ? error.message : 'unknown error'}`, true));
      }
    }
    default:
      return fail(id, -32601, 'Method not found');
  }
}

/** Calls the Core REST routes over HTTP with the device token. The base address comes from VANTAGE_CORE_URL. */
export function httpCoreCaller(baseUrl: string, token: string): McpDeps['callCore'] {
  return async call => {
    const response = await fetch(new URL(call.path, baseUrl), {
      method: call.method,
      headers: { authorization: `Bearer ${token}`, ...(call.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) })
    });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      // A non-JSON reply is passed on as text.
    }
    return { status: response.status, body };
  };
}

/** Serves stdio: one JSON-RPC message per line in, one reply per line out. Logs go to stderr only. */
export function serveStdio(env: NodeJS.ProcessEnv = process.env, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): void {
  const baseUrl = env.VANTAGE_CORE_URL ?? `http://127.0.0.1:${env.LIFE_OS_WEB_PORT ?? 4173}`;
  const token = env.VANTAGE_DEVICE_TOKEN ?? '';
  const deps: McpDeps = {
    callCore: token
      ? httpCoreCaller(baseUrl, token)
      : async () => ({ status: 401, body: { error: 'VANTAGE_DEVICE_TOKEN is not set. Create a device with tables:read scope in Vantage.' } })
  };
  const send = (message: unknown) => output.write(`${JSON.stringify(message)}\n`);
  let buffer = '';
  input.setEncoding?.('utf8');
  input.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      void (async () => {
        let request: McpRequest;
        try {
          request = JSON.parse(line) as McpRequest;
        } catch {
          send(fail(null, -32700, 'Parse error'));
          return;
        }
        const reply = await handleMcpRequest(request, deps);
        if (reply) send(reply);
      })();
    }
  });
}

const runAsScript = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runAsScript) serveStdio();
