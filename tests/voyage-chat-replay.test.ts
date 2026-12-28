import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditChain } from '../apps/voyage/src/audit-chain.js';
import { PENDING_TTL_MS, PendingStore, parseIntent } from '../apps/voyage/src/chat-gateway.js';
import { parsePersonalAssistantIntent } from '../apps/personal-assistant/src/intent-parser.js';
import { createVoyageServer } from '../apps/voyage/src/server.js';
import { openVoyageStore, type VoyageStore } from '../apps/voyage/src/voyage-store.js';

/**
 * Replay of the chat gateway over HTTP, in ten groups. Each group is a short conversation with a fake device API.
 * Every group ends by checking that the audit chain still verifies. The fixture is a copy of the seed with a
 * second team, a write-capable device capability and one grant, so every path can be reached without a person.
 */

const root = join(import.meta.dirname, '..');
const voyage = join(root, 'apps', 'voyage');
const seedPath = join(voyage, 'data', 'voyage-seed.json');
const publicDir = join(voyage, 'public');
const START = '2026-12-28T10:00:00.000Z';
const CORE_ENDPOINT = 'http://127.0.0.1:4180/api/core/v1';
const DEVICE_TOKEN = 'device-token-replay-7312';
const SENTINEL = 'SENTINEL-raw-text-9931';

let dir: string;
let nowMs: number;
let store: VoyageStore;
let server: Server;
let base: string;
let fetchMock: ReturnType<typeof vi.fn>;
let routineCalls: number;
let atom: { id: string };

const now = () => new Date(nowMs);

/** A seed copy with two teams, one write-capable capability, a second project agent and one grant for the worker. */
function fixtureData(): Record<string, any> {
  const data = JSON.parse(readFileSync(seedPath, 'utf8')) as Record<string, any>;
  const teamPool = structuredClone(data.pools.find((pool: any) => pool.scope === 'team'));
  const projectPool = structuredClone(data.pools.find((pool: any) => pool.scope === 'project'));
  const writeEntry = { capabilityId: 'cap-core-writes', ceiling: {} };
  const ingestTool = { name: 'entries.ingest', method: 'POST', route: '/ingest', access: 'write', scopeArg: 'tableName' };

  data.teams = [
    { id: 'team-a', name: 'Team A', createdAt: START },
    { id: 'team-b', name: 'Team B', createdAt: START }
  ];
  data.projects = [
    { id: 'project-a', teamId: 'team-a', name: 'Catalog', createdAt: START },
    { id: 'project-b', teamId: 'team-b', name: 'Catalog B', createdAt: START }
  ];
  data.pools = [
    { ...structuredClone(teamPool), id: 'team-a', entries: [...teamPool.entries, writeEntry] },
    { ...structuredClone(projectPool), id: 'project-a', entries: [...projectPool.entries, writeEntry] },
    { ...structuredClone(teamPool), id: 'team-b', entries: [...teamPool.entries, writeEntry] },
    { ...structuredClone(projectPool), id: 'project-b', entries: [...projectPool.entries, writeEntry] }
  ];
  for (const agent of data.agents) agent.projectId = 'project-a';
  for (const agent of data.agents) {
    if (agent.id === 'agent-worker' || agent.id === 'agent-atom') agent.capabilityIds.push('cap-core-writes');
  }
  data.agents.push({
    id: 'agent-b-runner',
    projectId: 'project-b',
    name: 'Team B runner',
    actor: 'runner',
    capabilityIds: ['cap-core-platform'],
    enabled: true,
    sandboxMode: 'read_write'
  });
  const core = data.capabilities.find((cap: any) => cap.id === 'cap-core-platform');
  core.config.deviceToken = DEVICE_TOKEN;
  data.capabilities.push({
    id: 'cap-core-writes',
    version: '1.0.0',
    name: 'Core writes',
    kind: 'mcp_server',
    risk: 'write',
    description: 'Writes rows through the device API.',
    enabled: true,
    status: 'online',
    endpoint: CORE_ENDPOINT,
    secretKeys: ['deviceToken'],
    config: { deviceToken: DEVICE_TOKEN },
    tools: [ingestTool]
  });
  data.grants = [
    {
      agentId: 'agent-worker',
      grant: {
        id: 'grant-chat-write',
        workId: 'work-chat-write',
        sandboxMode: 'read_write',
        issuedAt: START,
        entries: [{ capabilityId: 'cap-core-writes', risk: 'write', constraint: { maxUses: 1, ttlSec: 3600 }, uses: 0 }]
      }
    }
  ];
  data.audit = [];
  return data;
}

/** Answers like the device API: a fresh routine each call, rows and tables as fixed shapes, writes accepted. */
function deviceAnswer(url: string): Response {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url === `${CORE_ENDPOINT}/tables`) return json({ tables: [{ name: 'Reading' }] });
  if (url === `${CORE_ENDPOINT}/entries/query`) return json({ rows: [] });
  if (url === `${CORE_ENDPOINT}/goals`) return json({ goals: [] });
  if (url === `${CORE_ENDPOINT}/routines/next`) {
    routineCalls += 1;
    return json({ next: `routine-${routineCalls}` });
  }
  if (url === `${CORE_ENDPOINT}/ingest`) return json({ saved: true });
  return new Response('not found', { status: 404 });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'voyage-replay-'));
  nowMs = Date.parse(START);
  routineCalls = 0;
  const filePath = join(dir, 'store.json');
  writeFileSync(filePath, `${JSON.stringify(fixtureData(), null, 2)}\n`);
  store = openVoyageStore({ filePath, seedPath, now });
  atom = store.snapshot().agents.find(agent => agent.id === 'agent-atom')!;
  fetchMock = vi.fn(async (url: string, _init?: RequestInit) => deviceAnswer(url));
  server = createVoyageServer({ store, publicDir, chat: { fetchImpl: fetchMock as unknown as typeof fetch, parse: parsePersonalAssistantIntent } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

async function chat(body: Record<string, unknown>) {
  const response = await fetch(`${base}/api/voyage/v1/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  return { status: response.status, text, data: (text ? JSON.parse(text) : {}) as Record<string, any> };
}

/** A chat message from the first team's first project, by the first user, in the web channel. */
const msg = (text: string, over: Record<string, unknown> = {}) => ({
  teamId: 'team-a',
  projectId: 'project-a',
  channelId: 'web-chat',
  userId: 'user-1',
  text,
  ...over
});

const audit = () => store.snapshot().audit;
const actions = (name: string) => audit().filter(entry => entry.action === name);
const accessAllowed = () => actions('access.allowed');
const tableOf = (entry: { payload: Record<string, unknown> }) => entry.payload.table as string | undefined;

const scenarios = [
  {
    title: '01 bare acknowledgements are acks with no capability call',
    run: async () => {
      for (const text of ['done', 'ok', '👍']) {
        const reply = await chat(msg(text));
        expect(reply.status).toBe(200);
        expect(reply.data.kind).toBe('ack');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    }
  },
  {
    title: '02 a yes with nothing pending is a noop and writes nothing',
    run: async () => {
      const before = audit().length;
      const reply = await chat(msg('yes'));
      expect(reply.data.kind).toBe('noop');
      expect(fetchMock).not.toHaveBeenCalled();
      // Only the inbound record is added. No access or work entry follows a stray yes.
      expect(audit().slice(before).map(entry => entry.action)).toEqual(['channel.inbound']);
    }
  },
  {
    title: '03 a read of the table list is one allowed access',
    run: async () => {
      const before = accessAllowed().length;
      const reply = await chat(msg('list my tables'));
      expect(reply.data.kind).toBe('read');
      expect(reply.data.tool).toBe('tables.list');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(accessAllowed().length - before).toBe(1);
    }
  },
  {
    title: '04 entry and goal reads name the table in the audit and never the text',
    run: async () => {
      const entries = await chat(msg(`show entries in table "Reading" ${SENTINEL}`));
      const goals = await chat(msg(`goals in table "Catalog" ${SENTINEL}`));
      expect(entries.data.kind).toBe('read');
      expect(entries.data.tool).toBe('entries.query');
      expect(goals.data.kind).toBe('read');
      expect(goals.data.tool).toBe('goals.evaluate');
      expect(accessAllowed().map(tableOf)).toEqual(['Reading', 'Catalog']);
      expect(JSON.stringify(audit())).not.toContain(SENTINEL);
    }
  },
  {
    title: '05 the next routine is fresh on each mid-session call',
    run: async () => {
      const before = audit().length;
      const accessBefore = accessAllowed().length;
      const first = await chat(msg('what is the next routine?'));
      const second = await chat(msg('what is the next routine?'));
      expect(first.data.kind).toBe('read');
      expect(second.data.kind).toBe('read');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(second.data.data).not.toEqual(first.data.data);
      // Two accesses, and two inbound records alongside them.
      expect(accessAllowed().length - accessBefore).toBe(2);
      expect(audit().length - before).toBe(4);
    }
  },
  {
    title: '06 a staged write waits for a yes, then makes one ingest call',
    run: async () => {
      const proposal = await chat(msg(`add an entry to table "Reading" ${SENTINEL}`));
      expect(proposal.data.kind).toBe('proposal');
      expect(proposal.data.pendingId).toEqual(expect.any(String));
      expect(fetchMock).not.toHaveBeenCalled();

      const yes = await chat(msg('yes'));
      expect(yes.data.kind).toBe('executed');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${CORE_ENDPOINT}/ingest`);
      expect(init.method).toBe('POST');
      // The staged text travels to the device only. It is not in the audit, and the proposal is spent.
      expect(JSON.stringify(audit())).not.toContain(SENTINEL);
      const again = await chat(msg('yes'));
      expect(again.data.kind).toBe('noop');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  },
  {
    title: '07 a write by a read-only agent opens an escalation and makes no call',
    run: async () => {
      const reply = await chat(msg(`add an entry to table "Reading" ${SENTINEL}`, { agentId: atom.id }));
      expect(reply.data.kind).toBe('escalated');
      expect(reply.data.escalationId).toEqual(expect.any(String));
      expect(fetchMock).not.toHaveBeenCalled();
      const snapshot = store.snapshot();
      expect(snapshot.escalations.map(item => item.id)).toContain(reply.data.escalationId);
      expect(snapshot.works.find(item => item.id === reply.data.workId)?.state).toBe('NEEDS_ESCALATION');
      expect(JSON.stringify(audit())).not.toContain(SENTINEL);
    }
  },
  {
    title: '08 a pending write belongs to one person in one project and channel',
    run: async () => {
      const staged = await chat(msg(`add an entry to table "Reading" ${SENTINEL}`));
      expect(staged.data.kind).toBe('proposal');

      // A second person's yes cannot run the first person's proposal.
      const other = await chat(msg('yes', { userId: 'user-2' }));
      expect(other.data.kind).toBe('noop');
      // A yes in another team's project finds nothing either.
      const elsewhere = await chat(msg('yes', { teamId: 'team-b', projectId: 'project-b' }));
      expect(elsewhere.data.kind).toBe('noop');
      expect(fetchMock).not.toHaveBeenCalled();

      // A team that does not own the project is a 400. An unknown project is a 404.
      expect((await chat(msg('list my tables', { teamId: 'team-b' }))).status).toBe(400);
      expect((await chat(msg('list my tables', { projectId: 'project-missing' }))).status).toBe(404);
      expect((await chat(msg('list my tables', { teamId: 'team-missing' }))).status).toBe(404);

      // The first person's yes still saves it.
      const yes = await chat(msg('yes'));
      expect(yes.data.kind).toBe('executed');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  },
  {
    title: '09 the message text and the device token stay out of the audit and the replies',
    run: async () => {
      const read = await chat(msg(`show entries in table "Reading" ${SENTINEL}`));
      const listed = await chat(msg('list my tables'));
      const staged = await chat(msg(`add an entry to table "Reading" ${SENTINEL}`));
      const state = await fetch(`${base}/api/voyage/state`).then(response => response.text());

      // The token is sent to the device, which proves the call is real. It never appears anywhere the person can read.
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${DEVICE_TOKEN}`);
      for (const text of [read.text, listed.text, staged.text, state, JSON.stringify(audit())]) {
        expect(text).not.toContain(DEVICE_TOKEN);
      }
      for (const text of [read.text, listed.text, staged.text, JSON.stringify(audit())]) {
        expect(text).not.toContain(SENTINEL);
      }
    }
  },
  {
    title: '10 malformed input is a 400 by path, and a device that is down is an error reply',
    run: async () => {
      const extra = await chat({ ...msg('list my tables'), unexpected: true });
      expect(extra.status).toBe(400);
      const empty = await chat(msg('   '));
      expect(empty.status).toBe(400);
      const oversize = await chat(msg(`${'x'.repeat(4001)}`));
      expect(oversize.status).toBe(400);
      expect(oversize.text).not.toContain('xxxxxxxxxx');
      const { userId: _userId, ...withoutUser } = msg('list my tables');
      const missing = await chat(withoutUser);
      expect(missing.status).toBe(400);
      expect(missing.data.issues.map((issue: { path: string }) => issue.path)).toContain('userId');
      expect(fetchMock).not.toHaveBeenCalled();

      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      const down = await chat(msg('list my tables'));
      expect(down.status).toBe(200);
      expect(down.data.kind).toBe('error');
    }
  }
];

describe.each(scenarios)('chat replay: $title', ({ run }) => {
  it('passes its checks and leaves the audit chain valid', async () => {
    await run();
    expect(verifyAuditChain(store.snapshot().audit).ok).toBe(true);
  });
});

describe('pending slot and intent reading', () => {
  it('keeps one slot per key, replaces it on a new proposal, and expires it after the time to live', () => {
    let clock = 0;
    const pending = new PendingStore(() => clock);
    const key = PendingStore.keyOf('project-a', 'web-chat', 'user-1');
    const proposal = (pendingId: string) => ({ pendingId, agentId: 'agent-worker', capabilityId: 'cap-core-writes', tool: 'entries.ingest', args: {} });
    pending.stage(key, proposal('first'));
    pending.stage(key, proposal('second'));
    expect(pending.take(key)?.pendingId).toBe('second');
    expect(pending.take(key)).toBeUndefined();
    pending.stage(key, proposal('late'));
    clock += PENDING_TTL_MS;
    expect(pending.take(key)).toBeUndefined();
  });

  it('never lets a separator inside an id make two people share a key', () => {
    expect(PendingStore.keyOf('a|b', 'c', 'd')).not.toBe(PendingStore.keyOf('a', 'b|c', 'd'));
  });

  it('reads acknowledgements and confirmations in the gateway, and tool calls through the plugged-in parser', () => {
    const parse = { toolNames: new Set(['tables.list', 'entries.query']), parse: parsePersonalAssistantIntent };
    expect(parseIntent('Done.', parse)).toEqual({ kind: 'ack' });
    expect(parseIntent('Yes!', parse)).toEqual({ kind: 'confirm' });
    expect(parseIntent('list my tables', parse)).toEqual({ kind: 'call', tool: 'tables.list', args: {} });
    expect(parseIntent('show entries in table Reading', parse)).toEqual({ kind: 'call', tool: 'entries.query', args: { tableName: 'Reading' } });
    expect(parseIntent('show entries', parse)).toMatchObject({ kind: 'noop' });
    expect(parseIntent('what is the weather', parse)).toMatchObject({ kind: 'noop' });
  });

  it('takes an explicit tool call only for a tool the agent declares, with a JSON object of arguments', () => {
    const context = { toolNames: new Set(['repo.status', 'entries.query']) };
    expect(parseIntent('repo.status', context)).toEqual({ kind: 'call', tool: 'repo.status', args: {} });
    expect(parseIntent('entries.query {"tableName":"Reading","limit":5}', context)).toEqual({
      kind: 'call',
      tool: 'entries.query',
      args: { tableName: 'Reading', limit: 5 }
    });
    expect(parseIntent('repo.status {bad json', context)).toMatchObject({ kind: 'noop' });
    expect(parseIntent('repo.status ["not","an","object"]', context)).toMatchObject({ kind: 'noop' });
    // A name no agent declares is not a tool. Without a parser it gets a clarifying reply, never a call.
    expect(parseIntent('tables.drop', context)).toMatchObject({ kind: 'noop' });
  });
});
