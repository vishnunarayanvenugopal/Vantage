import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditChain } from '../apps/voyage/src/audit-chain.js';
import { invokeCapability } from '../apps/voyage/src/capability-client.js';
import { ChannelQueue } from '../apps/voyage/src/channel-queue.js';
import { PendingStore, handleVoyageChat } from '../apps/voyage/src/chat-gateway.js';
import { createVoyageServer } from '../apps/voyage/src/server.js';
import { openVoyageStore, type VoyageStore } from '../apps/voyage/src/voyage-store.js';

const root = join(import.meta.dirname, '..');
const voyage = join(root, 'apps', 'voyage');
const seedPath = join(voyage, 'data', 'voyage-seed.json');
const publicDir = join(voyage, 'public');
const START = '2026-12-28T10:00:00.000Z';
const CORE = 'cap-core-platform';
const DEVICE_TOKEN = 'device-token-test-4417';
const CORE_ENDPOINT = 'http://127.0.0.1:4180/api/core/v1';

const seed = JSON.parse(readFileSync(seedPath, 'utf8')) as {
  capabilities: Array<{ id: string; endpoint?: string; secretKeys: string[]; config: Record<string, string> }>;
  agents: Array<{ id: string; sandboxMode: string; capabilityIds: string[] }>;
  pools: Array<{ scope: string; entries: Array<{ capabilityId: string }> }>;
};

let dir: string;
let nowMs: number;
let store: VoyageStore;
let channels: ChannelQueue;
let server: Server;
let base: string;

const now = () => new Date(nowMs);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'voyage-bridge-test-'));
  nowMs = Date.parse(START);
  store = openVoyageStore({ filePath: join(dir, 'store.json'), seedPath, now });
  channels = new ChannelQueue();
  server = createVoyageServer({ store, publicDir, channels });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

async function api(method: 'GET' | 'POST', path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {})
  });
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

/** A stored agent that holds the core capability, with the sandbox mode asked for. Its name is never written here. */
function coreAgent(sandboxMode: 'read_only' | 'read_write') {
  const agent = store.snapshot().agents.find(item => item.sandboxMode === sandboxMode && item.capabilityIds.includes(CORE));
  if (!agent) throw new Error(`no ${sandboxMode} agent holds the core capability`);
  return agent;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function fakeFetch(body: unknown = [{ name: 'shelf' }], status = 200) {
  return vi.fn<typeof fetch>(async () => jsonResponse(body, status));
}

describe('seed registers the core platform capability', () => {
  it('stores the capability with the endpoint, read risk and a secret device token', () => {
    const cap = seed.capabilities.find(item => item.id === CORE);
    expect(cap).toMatchObject({ endpoint: CORE_ENDPOINT, secretKeys: ['deviceToken'], config: { deviceToken: '' } });
    expect(store.snapshot().capabilities.find(item => item.id === CORE)).toMatchObject({ kind: 'mcp_server', risk: 'read', enabled: true, status: 'online' });
  });

  it('lets every seed agent hold it, and both pools carry it so a read can be granted', () => {
    for (const agent of seed.agents) expect(agent.capabilityIds).toContain(CORE);
    for (const pool of seed.pools) expect(pool.entries.map(entry => entry.capabilityId)).toContain(CORE);
  });
});

describe('invokeCapability: policy first, then the HTTP call', () => {
  it('refuses an ingest from a read-only agent, makes no HTTP call, and audits the refusal', async () => {
    const fetchImpl = fakeFetch();
    const agent = coreAgent('read_only');
    const result = await invokeCapability(store, { agentId: agent.id, capabilityId: CORE, verb: 'entries.ingest', args: { tableName: 'shelf' }, fetchImpl });
    expect(result).toMatchObject({ ok: false, allowed: false });
    expect(result).toHaveProperty('reason');
    expect(fetchImpl).not.toHaveBeenCalled();
    const refused = store.snapshot().audit.filter(entry => entry.action === 'access.refused');
    expect(refused.at(-1)).toMatchObject({ payload: { agentId: agent.id, capabilityId: CORE, access: 'write', table: 'shelf' } });
    expect(verifyAuditChain(store.snapshot().audit).ok).toBe(true);
  });

  it('refuses an ingest from a read-write agent without a grant, with no HTTP call', async () => {
    const fetchImpl = fakeFetch();
    const agent = coreAgent('read_write');
    const result = await invokeCapability(store, { agentId: agent.id, capabilityId: CORE, verb: 'entries.ingest', fetchImpl });
    expect(result).toMatchObject({ ok: false, allowed: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a read by an agent that does not hold the capability, with no HTTP call', async () => {
    const fetchImpl = fakeFetch();
    const project = store.snapshot().projects[0]!;
    const outsider = store.upsertAgent({ projectId: project.id, name: 'Plain probe', actor: 'runner', capabilityIds: ['cap-read-files'], sandboxMode: 'read_only' });
    const result = await invokeCapability(store, { agentId: outsider.id, capabilityId: CORE, verb: 'tables.list', fetchImpl });
    expect(result).toMatchObject({ ok: false, allowed: false, reason: 'agent does not hold this capability' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('lets an allowed agent list tables: GET /tables with the bearer token, and returns the data', async () => {
    store.updateCapabilityConfig(CORE, { deviceToken: DEVICE_TOKEN });
    const fetchImpl = fakeFetch([{ name: 'shelf' }]);
    const agent = coreAgent('read_only');
    const result = await invokeCapability(store, { agentId: agent.id, capabilityId: CORE, verb: 'tables.list', fetchImpl });

    expect(result).toEqual({ ok: true, allowed: true, status: 200, data: [{ name: 'shelf' }] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${CORE_ENDPOINT}/tables`);
    expect(init?.method).toBe('GET');
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${DEVICE_TOKEN}` });
    expect(init?.body).toBeUndefined();
    expect(store.snapshot().audit.some(entry => entry.action === 'access.allowed' && entry.payload.capabilityId === CORE)).toBe(true);
  });

  it('sends no Authorization header when no device token is stored', async () => {
    const fetchImpl = fakeFetch({ ok: true });
    const agent = coreAgent('read_only');
    await invokeCapability(store, { agentId: agent.id, capabilityId: CORE, verb: 'routines.next', fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${CORE_ENDPOINT}/routines/next`);
    expect(init?.headers).not.toHaveProperty('authorization');
  });

  it('posts the query arguments as JSON for entries.query', async () => {
    store.updateCapabilityConfig(CORE, { deviceToken: DEVICE_TOKEN });
    const fetchImpl = fakeFetch({ rows: [] });
    const agent = coreAgent('read_only');
    const args = { tableName: 'shelf', limit: 5 };
    const result = await invokeCapability(store, { agentId: agent.id, capabilityId: CORE, verb: 'entries.query', args, fetchImpl });
    expect(result).toMatchObject({ ok: true, allowed: true, status: 200, data: { rows: [] } });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${CORE_ENDPOINT}/entries/query`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(args);
  });

  it('reports an upstream error status without throwing, and an unreachable endpoint as not ok', async () => {
    const agent = coreAgent('read_only');
    const upstream = await invokeCapability(store, { agentId: agent.id, capabilityId: CORE, verb: 'goals.evaluate', fetchImpl: fakeFetch({ error: 'nope' }, 503) });
    expect(upstream).toMatchObject({ ok: false, allowed: true, status: 503, data: { error: 'nope' } });

    const unreachable = await invokeCapability(store, {
      agentId: agent.id,
      capabilityId: CORE,
      verb: 'goals.evaluate',
      fetchImpl: vi.fn(async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch
    });
    expect(unreachable).toMatchObject({ ok: false, allowed: true, status: 0, data: null, error: 'capability could not be reached' });
  });

  it('refuses a tool the capability does not declare as unknown_tool, before any check or call', async () => {
    const fetchImpl = fakeFetch();
    const agent = coreAgent('read_only');
    const result = await invokeCapability(store, { agentId: agent.id, capabilityId: CORE, verb: 'tables.drop', fetchImpl });
    expect(result).toEqual({ ok: false, allowed: false, reason: 'unknown_tool' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(store.snapshot().audit.some(entry => entry.action.startsWith('access.') && entry.payload.capabilityId === CORE)).toBe(false);
  });

  it('takes the tool, method, route, access and scope from the stored declaration', async () => {
    store.updateCapabilityConfig(CORE, { deviceToken: DEVICE_TOKEN });
    const fetchImpl = fakeFetch({ rows: [] });
    const agent = coreAgent('read_only');
    // goals.evaluate is declared as a GET with the table as its scope: no body, and the table is checked against the grant.
    await invokeCapability(store, { agentId: agent.id, capabilityId: CORE, tool: 'goals.evaluate', args: { tableName: 'shelf' }, fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${CORE_ENDPOINT}/goals`);
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(store.snapshot().audit.filter(entry => entry.action === 'access.allowed').at(-1)).toMatchObject({ payload: { capabilityId: CORE, access: 'read', table: 'shelf' } });
  });
});

describe('POST /api/voyage/capabilities/invoke', () => {
  it('returns the refusal for an ingest from a read-only agent, and never reaches the network', async () => {
    const agent = coreAgent('read_only');
    const res = await api('POST', '/api/voyage/capabilities/invoke', { agentId: agent.id, capabilityId: CORE, verb: 'entries.ingest' });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ ok: false, allowed: false });
  });

  it('answers an undeclared tool with unknown_tool and makes no call', async () => {
    const agent = coreAgent('read_only');
    const res = await api('POST', '/api/voyage/capabilities/invoke', { agentId: agent.id, capabilityId: CORE, tool: 'tables.drop' });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: false, allowed: false, reason: 'unknown_tool' });
  });

  it('rejects a request that names no tool with 400', async () => {
    const agent = coreAgent('read_only');
    const res = await api('POST', '/api/voyage/capabilities/invoke', { agentId: agent.id, capabilityId: CORE });
    expect(res.status).toBe(400);
  });
});

describe('channel adapter seam: inbound and outbound', () => {
  it('POST /inbound stores the message, audits it without its text, and returns the harness reply', async () => {
    const secretText = 'a private line of text 8842';
    const res = await api('POST', '/api/voyage/v1/channels/telegram/inbound', {
      userId: 'user-123',
      text: secretText,
      attachments: [{ name: 'note.txt', type: 'text/plain', size: 12 }]
    });

    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true, messageId: expect.stringMatching(/^msg-/), channelId: 'telegram', reply: 'Received by harness' });
    expect(channels.inboundCount('telegram')).toBe(1);

    const audit = store.snapshot().audit;
    const entry = audit.find(item => item.action === 'channel.inbound');
    expect(entry).toMatchObject({ actor: 'human', payload: { channelId: 'telegram', messageId: res.data.messageId, userId: 'user-123', chars: secretText.length, attachments: 1 } });
    expect(JSON.stringify(audit)).not.toContain(secretText);
    expect(verifyAuditChain(audit).ok).toBe(true);
  });

  it('refuses an inbound message with no text, and an invalid channel id', async () => {
    const empty = await api('POST', '/api/voyage/v1/channels/telegram/inbound', { userId: 'user-123', text: '' });
    expect(empty.status).toBe(400);
    const badId = await api('POST', '/api/voyage/v1/channels/Not_Valid/inbound', { userId: 'user-123', text: 'hi' });
    expect(badId.status).toBe(400);
    expect(channels.inboundCount('telegram')).toBe(0);
    expect(store.snapshot().audit.some(item => item.action === 'channel.inbound')).toBe(false);
  });

  it('GET /outbound returns the queued outbound messages for that channel, once', async () => {
    channels.enqueueOutbound('telegram', { id: 'out-1', text: 'hello back', at: START });
    channels.enqueueOutbound('telegram', { id: 'out-2', text: 'second', at: START });
    channels.enqueueOutbound('other', { id: 'out-3', text: 'elsewhere', at: START });

    const first = await api('GET', '/api/voyage/v1/channels/telegram/outbound');
    expect(first.status).toBe(200);
    expect(first.data.channelId).toBe('telegram');
    expect(first.data.messages.map((item: { id: string }) => item.id)).toEqual(['out-1', 'out-2']);
    expect(first.data.messages[0]).toMatchObject({ channelId: 'telegram', text: 'hello back', attachments: [] });

    const second = await api('GET', '/api/voyage/v1/channels/telegram/outbound');
    expect(second.data.messages).toEqual([]);
    const other = await api('GET', '/api/voyage/v1/channels/other/outbound');
    expect(other.data.messages.map((item: { id: string }) => item.id)).toEqual(['out-3']);
  });

  it('an empty outbound queue returns an empty list, not an error', async () => {
    const res = await api('GET', '/api/voyage/v1/channels/telegram/outbound');
    expect(res.status).toBe(200);
    expect(res.data.messages).toEqual([]);
  });

  it('a full inbound queue refuses with 503 and records nothing', async () => {
    for (let index = 0; index < 200; index += 1) {
      const ok = await api('POST', '/api/voyage/v1/channels/telegram/inbound', { userId: 'user-1', text: `m${index}` });
      expect(ok.status).toBe(200);
    }
    const auditBefore = store.snapshot().audit.length;
    const full = await api('POST', '/api/voyage/v1/channels/telegram/inbound', { userId: 'user-1', text: 'one too many' });
    expect(full.status).toBe(503);
    expect(store.snapshot().audit.length).toBe(auditBefore);
  });
});

/**
 * A capability that is not about tables at all. It is added to a copy of the seed as data only: no code in the
 * client, the gateway or the server names it. Its tools are read and called through the same path as the core.
 */
describe('a non-Vantage capability works with zero code changes', () => {
  const GIT = 'cap-git';
  const GIT_ENDPOINT = 'http://127.0.0.1:4190/git';

  function seedWithGit(): string {
    const withGit = structuredClone(seed) as unknown as Record<string, any>;
    const git = {
      id: GIT,
      version: '1.0.0',
      name: 'Git repository',
      kind: 'mcp_server',
      risk: 'read',
      description: 'Reads the status of a repository. Reads only.',
      enabled: true,
      status: 'online',
      endpoint: GIT_ENDPOINT,
      secretKeys: [],
      config: {},
      tools: [
        { name: 'repo.status', method: 'GET', route: '/status', access: 'read' },
        { name: 'repo.commit', method: 'POST', route: '/commit', access: 'write', scopeArg: 'branch' }
      ]
    };
    withGit.capabilities.push(git);
    for (const pool of withGit.pools) pool.entries.push({ capabilityId: GIT, ceiling: {} });
    for (const agent of withGit.agents) if (agent.id === 'agent-atom') agent.capabilityIds.push(GIT);
    const path = join(dir, 'seed-with-git.json');
    writeFileSync(path, JSON.stringify(withGit, null, 2));
    return path;
  }

  it('reads a declared tool through invokeCapability, with the route and method from the record', async () => {
    const gitStore = openVoyageStore({ filePath: join(dir, 'git-store.json'), seedPath: seedWithGit(), now });
    const atom = gitStore.snapshot().agents.find(agent => agent.id === 'agent-atom')!;
    const fetchImpl = fakeFetch({ branch: 'main', clean: true });
    const result = await invokeCapability(gitStore, { agentId: atom.id, capabilityId: GIT, tool: 'repo.status', fetchImpl });
    expect(result).toEqual({ ok: true, allowed: true, status: 200, data: { branch: 'main', clean: true } });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${GIT_ENDPOINT}/status`);
    expect(init?.method).toBe('GET');
  });

  it('refuses a tool the capability does not declare, with no call', async () => {
    const gitStore = openVoyageStore({ filePath: join(dir, 'git-store-2.json'), seedPath: seedWithGit(), now });
    const atom = gitStore.snapshot().agents.find(agent => agent.id === 'agent-atom')!;
    const fetchImpl = fakeFetch();
    const result = await invokeCapability(gitStore, { agentId: atom.id, capabilityId: GIT, tool: 'repo.push', fetchImpl });
    expect(result).toEqual({ ok: false, allowed: false, reason: 'unknown_tool' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stages a declared write for a yes, and a read-only agent is refused before any call', async () => {
    const gitStore = openVoyageStore({ filePath: join(dir, 'git-store-3.json'), seedPath: seedWithGit(), now });
    const atom = gitStore.snapshot().agents.find(agent => agent.id === 'agent-atom')!;
    const fetchImpl = fakeFetch();
    const result = await invokeCapability(gitStore, { agentId: atom.id, capabilityId: GIT, tool: 'repo.commit', args: { branch: 'main' }, fetchImpl });
    expect(result).toMatchObject({ ok: false, allowed: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('answers a chat message that names the tool, with no parser plugged in', async () => {
    const gitStore = openVoyageStore({ filePath: join(dir, 'git-store-4.json'), seedPath: seedWithGit(), now });
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ branch: 'main' }));
    const reply = await handleVoyageChat(
      gitStore,
      { teamId: 'team-starter', projectId: 'project-starter', channelId: 'web-chat', userId: 'user-1', text: 'repo.status', agentId: 'agent-atom' },
      { pending: new PendingStore(), fetchImpl }
    );
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ kind: 'read', tool: 'repo.status', status: 200, data: { branch: 'main' } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe(`${GIT_ENDPOINT}/status`);
  });
});
