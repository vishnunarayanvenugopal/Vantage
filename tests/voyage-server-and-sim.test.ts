import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyAuditChain } from '../apps/voyage/src/audit-chain.js';
import { createVoyageServer } from '../apps/voyage/src/server.js';
import { runSimulatedWorkScenario } from '../apps/voyage/src/sim-runner.js';
import {
  SECRET_MASK,
  VoyageError,
  effectiveStatus,
  mergeCapabilityConfig,
  openVoyageStore,
  redactCapability,
  type VoyageStore
} from '../apps/voyage/src/voyage-store.js';

const root = join(import.meta.dirname, '..');
const voyage = join(root, 'apps', 'voyage');
const seedPath = join(voyage, 'data', 'voyage-seed.json');
const publicDir = join(voyage, 'public');
const DAEMON_TOKEN = 'test-daemon-token-0001';
const SECRET = 'sk-test-VALUE-7731';
const START = '2026-12-28T10:00:00.000Z';

/** Agent names live only in the seed file. The guard below reads them from there, so this test names none. */
const seedNames = (JSON.parse(readFileSync(seedPath, 'utf8')) as { agents: Array<{ name: string }> }).agents.map(agent => agent.name);

let dir: string;
let nowMs: number;
let store: VoyageStore;
let server: Server;
let base: string;

const now = () => new Date(nowMs);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'voyage-test-'));
  nowMs = Date.parse(START);
  store = openVoyageStore({ filePath: join(dir, 'store.json'), seedPath, now });
  server = createVoyageServer({ store, publicDir, daemonToken: DAEMON_TOKEN });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

async function api(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}) {
  const requestHeaders: Record<string, string> = method === 'POST' ? { 'content-type': 'application/json', ...headers } : { ...headers };
  const response = await fetch(`${base}${path}`, {
    method,
    headers: requestHeaders,
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {})
  });
  const text = await response.text();
  return { status: response.status, text, data: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

const state = async () => (await api('GET', '/api/voyage/state')).data;

/** Finds the first stored agent with the given actor kind and sandbox mode. Its name is never written here. */
function agentWith(actor: string, sandboxMode: string) {
  const agent = store.snapshot().agents.find(item => item.actor === actor && item.sandboxMode === sandboxMode);
  if (!agent) throw new Error(`no ${actor} agent with ${sandboxMode}`);
  return agent;
}

function capabilityOf(kind: string, risk?: string) {
  const cap = store.snapshot().capabilities.find(item => item.kind === kind && (risk === undefined || item.risk === risk));
  if (!cap) throw new Error(`no ${kind} capability`);
  return cap;
}

describe('seed data', () => {
  it('starts with one team, one project, five agents, eight capabilities across every kind, one work and one open escalation', () => {
    const data = store.snapshot();
    expect(data.teams).toHaveLength(1);
    expect(data.projects).toHaveLength(1);
    expect(data.agents).toHaveLength(5);
    expect(data.capabilities).toHaveLength(8);
    expect(new Set(data.capabilities.map(cap => cap.kind))).toEqual(new Set(['builtin_tool', 'mcp_server', 'command', 'local_daemon']));
    expect(data.capabilities.some(cap => cap.risk === 'write')).toBe(true);
    expect(data.capabilities.some(cap => cap.kind === 'local_daemon' && cap.heartbeatTtlSec === 60)).toBe(true);
    expect(data.capabilities.some(cap => cap.secretKeys.length > 0)).toBe(true);
    expect(data.works).toHaveLength(1);
    expect(data.escalations.map(item => item.status)).toEqual(['open']);
    expect(seedNames).toHaveLength(5);
  });

  it('writes a seed audit entry on first open, and that chain verifies', () => {
    const audit = store.snapshot().audit;
    expect(audit.map(entry => entry.action)).toEqual(['store.seeded']);
    expect(verifyAuditChain(audit).ok).toBe(true);
  });
});

describe('redaction and secret-preserving config', () => {
  it('masks every secret key, reports which hold a value, and does not change the input', () => {
    const cap = { ...capabilityOf('mcp_server'), config: { api_key: SECRET, index: 'docs' } };
    const before = structuredClone(cap);
    const redacted = redactCapability(cap);
    expect(redacted.config.api_key).toBe(SECRET_MASK);
    expect(redacted.config.index).toBe('docs');
    expect(redacted.secretsSet).toEqual({ api_key: true });
    expect(JSON.stringify(redacted)).not.toContain(SECRET);
    expect(cap).toEqual(before);
  });

  it('keeps the stored secret when the mask comes back, and replaces it when a real value comes', () => {
    const cap = { ...capabilityOf('mcp_server'), config: { api_key: SECRET, index: 'docs' } };
    expect(mergeCapabilityConfig(cap, { api_key: SECRET_MASK, index: 'more' })).toEqual({ api_key: SECRET, index: 'more' });
    expect(mergeCapabilityConfig(cap, { api_key: 'sk-new' })).toEqual({ api_key: 'sk-new', index: 'docs' });
  });

  it('refuses the mask on a key that is not a secret', () => {
    const cap = { ...capabilityOf('command'), config: { command: 'x' } };
    expect(() => mergeCapabilityConfig(cap, { command: SECRET_MASK })).toThrow(VoyageError);
  });

  it('save through the store keeps a secret when the mask is saved back', () => {
    const id = capabilityOf('mcp_server').id;
    store.updateCapabilityConfig(id, { api_key: SECRET, index: 'docs' });
    store.updateCapabilityConfig(id, { api_key: SECRET_MASK, index: 'more' });
    const stored = store.snapshot().capabilities.find(cap => cap.id === id)!;
    expect(stored.config).toEqual({ api_key: SECRET, index: 'more' });
  });

  it('GET /api/voyage/state never leaks a raw secret, even after one was saved over HTTP', async () => {
    const id = capabilityOf('mcp_server').id;
    const saved = await api('POST', `/api/voyage/capabilities/${id}/config`, { config: { api_key: SECRET } });
    expect(saved.status).toBe(200);
    expect(saved.text).not.toContain(SECRET);

    const response = await api('GET', '/api/voyage/state');
    expect(response.text).not.toContain(SECRET);
    const cap = response.data.capabilities.find((item: { id: string }) => item.id === id);
    expect(cap.config.api_key).toBe(SECRET_MASK);
    expect(cap.secretsSet.api_key).toBe(true);
  });

  it('saving the mask over HTTP leaves the stored secret in place', async () => {
    const id = capabilityOf('mcp_server').id;
    await api('POST', `/api/voyage/capabilities/${id}/config`, { config: { api_key: SECRET } });
    const response = await api('POST', `/api/voyage/capabilities/${id}/config`, { config: { api_key: SECRET_MASK, index: 'changed' } });
    expect(response.status).toBe(200);
    const stored = store.snapshot().capabilities.find(cap => cap.id === id)!;
    expect(stored.config.api_key).toBe(SECRET);
    expect(stored.config.index).toBe('changed');
  });

  it('rejects a config body with a mask on a non-secret key, and an unknown field', async () => {
    const id = capabilityOf('command').id;
    const masked = await api('POST', `/api/voyage/capabilities/${id}/config`, { config: { command: SECRET_MASK } });
    expect(masked.status).toBe(400);
    const extra = await api('POST', `/api/voyage/capabilities/${id}/config`, { config: {}, enabled: true });
    expect(extra.status).toBe(400);
  });
});

describe('capability toggle', () => {
  it('flips enabled on each call and writes one audit entry per change', async () => {
    const id = capabilityOf('mcp_server', 'external').id;
    const before = store.snapshot().audit.length;
    const first = await api('POST', `/api/voyage/capabilities/${id}/toggle`);
    expect(first.status).toBe(200);
    expect(first.data.capability.enabled).toBe(true);
    const second = await api('POST', `/api/voyage/capabilities/${id}/toggle`);
    expect(second.data.capability.enabled).toBe(false);
    const actions = store.snapshot().audit.slice(before).map(entry => entry.action);
    expect(actions).toEqual(['capability.toggled', 'capability.toggled']);
  });

  it('returns 404 for an unknown capability', async () => {
    expect((await api('POST', '/api/voyage/capabilities/no-such-thing/toggle')).status).toBe(404);
  });
});

describe('daemon heartbeat', () => {
  const daemon = () => capabilityOf('local_daemon', 'write').id;

  it('refuses a missing token and a wrong token with 401', async () => {
    const body = { capabilityId: daemon() };
    expect((await api('POST', '/api/voyage/daemons/heartbeat', body)).status).toBe(401);
    expect((await api('POST', '/api/voyage/daemons/heartbeat', body, { 'x-voyage-token': 'wrong-token-value' })).status).toBe(401);
  });

  it('refuses every heartbeat when the server has no daemon token', async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    server = createVoyageServer({ store, publicDir });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await api('POST', '/api/voyage/daemons/heartbeat', { capabilityId: daemon() }, { 'x-voyage-token': '' });
    expect(response.status).toBe(401);
  });

  it('returns 404 when the id is not a daemon, even with the right token', async () => {
    const response = await api('POST', '/api/voyage/daemons/heartbeat', { capabilityId: capabilityOf('builtin_tool', 'read').id }, { 'x-voyage-token': DAEMON_TOKEN });
    expect(response.status).toBe(404);
  });

  it('returns 200 with the right token, and the daemon shows online until its time-to-live passes', async () => {
    const id = daemon();
    const ok = await api('POST', '/api/voyage/daemons/heartbeat', { capabilityId: id }, { 'x-voyage-token': DAEMON_TOKEN });
    expect(ok.status).toBe(200);
    expect(ok.data.capability.lastHeartbeatAt).toBe(START);

    const fresh = (await state()).capabilities.find((cap: { id: string }) => cap.id === id);
    expect(fresh.effectiveStatus).toBe('online');

    nowMs += 61_000;
    const stale = (await state()).capabilities.find((cap: { id: string }) => cap.id === id);
    expect(stale.effectiveStatus).toBe('offline');
  });

  it('rejects a body with no capability id, after the token is accepted', async () => {
    const response = await api('POST', '/api/voyage/daemons/heartbeat', {}, { 'x-voyage-token': DAEMON_TOKEN });
    expect(response.status).toBe(400);
  });

  it('effectiveStatus is offline with no heartbeat, online inside the time-to-live, offline after it', () => {
    const cap = capabilityOf('local_daemon', 'write');
    expect(effectiveStatus(cap, now())).toBe('offline');
    const seen = { ...cap, lastHeartbeatAt: START };
    expect(effectiveStatus(seen, new Date(Date.parse(START) + 60_000))).toBe('online');
    expect(effectiveStatus(seen, new Date(Date.parse(START) + 60_001))).toBe('offline');
    expect(effectiveStatus(capabilityOf('builtin_tool'), now())).toBe(capabilityOf('builtin_tool').status);
  });
});

describe('agents', () => {
  it('creates a sandbox agent over HTTP and refuses a capability that does not exist', async () => {
    const projectId = store.snapshot().projects[0]!.id;
    const created = await api('POST', '/api/voyage/agents', {
      projectId,
      name: 'Scratch agent',
      actor: 'runner',
      capabilityIds: [capabilityOf('builtin_tool', 'read').id],
      sandboxMode: 'read_only'
    });
    expect(created.status).toBe(200);
    expect(created.data.agent.enabled).toBe(true);
    const missing = await api('POST', '/api/voyage/agents', {
      projectId,
      name: 'Bad agent',
      actor: 'runner',
      capabilityIds: ['no-such-capability'],
      sandboxMode: 'read_only'
    });
    expect(missing.status).toBe(404);
  });

  it('refuses a sandbox agent with the orchestrator role', async () => {
    const response = await api('POST', '/api/voyage/agents', {
      projectId: store.snapshot().projects[0]!.id,
      name: 'Not allowed',
      actor: 'orchestrator',
      capabilityIds: [capabilityOf('builtin_tool', 'read').id],
      sandboxMode: 'read_only'
    });
    expect(response.status).toBe(400);
  });

  it('switches an agent off and on', async () => {
    const agent = agentWith('runner', 'read_write');
    const off = await api('POST', `/api/voyage/agents/${agent.id}/toggle`);
    expect(off.data.agent.enabled).toBe(!agent.enabled);
    const on = await api('POST', `/api/voyage/agents/${agent.id}/toggle`);
    expect(on.data.agent.enabled).toBe(agent.enabled);
  });
});

describe('access check', () => {
  it('refuses an ungranted write and says a grant is needed, and records the refusal', async () => {
    const agent = agentWith('runner', 'read_write');
    const write = capabilityOf('builtin_tool', 'write');
    const before = store.snapshot().audit.length;
    const response = await api('POST', '/api/voyage/access/check', { agentId: agent.id, capabilityId: write.id, access: 'write', path: 'sandbox/draft.md' });
    expect(response.data).toMatchObject({ allowed: false, needsGrant: true, simulated: false });
    const added = store.snapshot().audit.slice(before);
    expect(added.map(entry => entry.action)).toEqual(['access.refused']);
  });

  it('a simulated check records nothing, and gives the same answer as a real one', async () => {
    const agent = agentWith('runner', 'read_write');
    const write = capabilityOf('builtin_tool', 'write');
    const before = store.snapshot().audit.length;
    const simulated = await api('POST', '/api/voyage/access/check', { agentId: agent.id, capabilityId: write.id, access: 'write', path: 'sandbox/x.md', simulate: true });
    expect(simulated.data).toMatchObject({ allowed: false, needsGrant: true, simulated: true });
    expect(store.snapshot().audit.length).toBe(before);
  });

  it('allows a read of a read-risk capability with no grant, inside the pool limits', async () => {
    const agent = agentWith('runner', 'read_write');
    const read = capabilityOf('builtin_tool', 'read');
    const response = await api('POST', '/api/voyage/access/check', { agentId: agent.id, capabilityId: read.id, access: 'read', path: 'sandbox/x.md', simulate: true });
    expect(response.data.allowed).toBe(true);
  });

  it('refuses a capability the agent does not hold', async () => {
    const agent = agentWith('runner', 'read_write');
    const notHeld = store.snapshot().capabilities.find(cap => !agent.capabilityIds.includes(cap.id))!;
    const response = await api('POST', '/api/voyage/access/check', { agentId: agent.id, capabilityId: notHeld.id, simulate: true });
    expect(response.data).toMatchObject({ allowed: false, reason: 'agent does not hold this capability' });
  });

  it('refuses an offline daemon until a heartbeat arrives', async () => {
    const projectId = store.snapshot().projects[0]!.id;
    const daemon = capabilityOf('local_daemon', 'read');
    const agent = store.upsertAgent({ projectId, name: 'Daemon reader', actor: 'runner', capabilityIds: [daemon.id], sandboxMode: 'read_only' });
    const offline = await api('POST', '/api/voyage/access/check', { agentId: agent.id, capabilityId: daemon.id, simulate: true });
    expect(offline.data).toMatchObject({ allowed: false, reason: 'capability is offline' });
    await api('POST', '/api/voyage/daemons/heartbeat', { capabilityId: daemon.id }, { 'x-voyage-token': DAEMON_TOKEN });
    const online = await api('POST', '/api/voyage/access/check', { agentId: agent.id, capabilityId: daemon.id, simulate: true });
    expect(online.data.allowed).toBe(true);
  });

  it('a one-use grant allows one real write, and then refuses the next one', async () => {
    const worker = agentWith('runner', 'read_write');
    const write = capabilityOf('builtin_tool', 'write');
    const escalation = store.snapshot().escalations[0]!;
    await api('POST', `/api/voyage/escalations/${escalation.id}/resolve`, { decision: 'approve_once' });

    const simulated = await api('POST', '/api/voyage/access/check', { agentId: worker.id, capabilityId: write.id, access: 'write', path: 'sandbox/a.md', simulate: true });
    expect(simulated.data.allowed).toBe(true);

    const first = await api('POST', '/api/voyage/access/check', { agentId: worker.id, capabilityId: write.id, access: 'write', path: 'sandbox/a.md' });
    expect(first.data.allowed).toBe(true);
    const second = await api('POST', '/api/voyage/access/check', { agentId: worker.id, capabilityId: write.id, access: 'write', path: 'sandbox/a.md' });
    expect(second.data).toMatchObject({ allowed: false, reason: 'use limit for this grant is reached' });
  });

  it('a write outside the project folder is refused even with a grant', async () => {
    const worker = agentWith('runner', 'read_write');
    const write = capabilityOf('builtin_tool', 'write');
    await api('POST', `/api/voyage/escalations/${store.snapshot().escalations[0]!.id}/resolve`, { decision: 'approve_once' });
    const outside = await api('POST', '/api/voyage/access/check', { agentId: worker.id, capabilityId: write.id, access: 'write', path: 'private/notes.md', simulate: true });
    expect(outside.data).toMatchObject({ allowed: false, reason: 'path is not on the allow list' });
  });

  it('rejects a path with a .. segment', async () => {
    const worker = agentWith('runner', 'read_write');
    await api('POST', `/api/voyage/escalations/${store.snapshot().escalations[0]!.id}/resolve`, { decision: 'approve_once' });
    const response = await api('POST', '/api/voyage/access/check', { agentId: worker.id, capabilityId: capabilityOf('builtin_tool', 'write').id, access: 'write', path: 'sandbox/../secret.md', simulate: true });
    expect(response.data).toMatchObject({ allowed: false, reason: 'path traversal (..) is refused' });
  });
});

describe('escalation resolution', () => {
  it('approve_once moves the waiting work to RUNNING, and a second decision is refused with 409', async () => {
    const escalation = store.snapshot().escalations[0]!;
    const approved = await api('POST', `/api/voyage/escalations/${escalation.id}/resolve`, { decision: 'approve_once' });
    expect(approved.status).toBe(200);
    expect(approved.data.work.state).toBe('RUNNING');
    expect(approved.data.escalation.status).toBe('approved');
    const again = await api('POST', `/api/voyage/escalations/${escalation.id}/resolve`, { decision: 'approve_once' });
    expect(again.status).toBe(409);
  });

  it('deny halts the work', async () => {
    const escalation = store.snapshot().escalations[0]!;
    const denied = await api('POST', `/api/voyage/escalations/${escalation.id}/resolve`, { decision: 'deny' });
    expect(denied.data.work.state).toBe('HALTED');
    expect(denied.data.escalation.status).toBe('denied');
  });

  it('spawn_specialist gives a new agent the one-use grant, and leaves the original agent without one', async () => {
    const escalation = store.snapshot().escalations[0]!;
    const original = agentWith('runner', 'read_write');
    const write = capabilityOf('builtin_tool', 'write');
    const spawned = await api('POST', `/api/voyage/escalations/${escalation.id}/resolve`, { decision: 'spawn_specialist' });
    expect(spawned.status).toBe(200);
    const specialistId = spawned.data.specialistId as string;
    expect(specialistId).toBeTruthy();
    expect(spawned.data.work.state).toBe('RUNNING');

    const specialistCheck = await api('POST', '/api/voyage/access/check', { agentId: specialistId, capabilityId: write.id, access: 'write', path: 'sandbox/a.md', simulate: true });
    expect(specialistCheck.data.allowed).toBe(true);
    const originalCheck = await api('POST', '/api/voyage/access/check', { agentId: original.id, capabilityId: write.id, access: 'write', path: 'sandbox/a.md', simulate: true });
    expect(originalCheck.data.allowed).toBe(false);
  });

  it('returns 404 for an unknown escalation and 400 for an unknown decision', async () => {
    expect((await api('POST', '/api/voyage/escalations/nope/resolve', { decision: 'deny' })).status).toBe(404);
    expect((await api('POST', `/api/voyage/escalations/${store.snapshot().escalations[0]!.id}/resolve`, { decision: 'maybe' })).status).toBe(400);
  });
});

describe('simulated run', () => {
  it('runs the scenario end to end: the work is ACHIEVED and the audit chain verifies', () => {
    const run = runSimulatedWorkScenario(store);
    expect(run.finalState).toBe('ACHIEVED');
    expect(run.auditValid).toBe(true);
    expect(verifyAuditChain(store.snapshot().audit).ok).toBe(true);
    expect(store.getWork(run.workId).state).toBe('ACHIEVED');

    const states = run.trace.map(step => step.state);
    expect(states).toContain('NEEDS_ESCALATION');
    expect(states).toContain('KICKED_BACK');
    const actions = run.trace.map(step => step.action);
    expect(actions.indexOf('write refused')).toBeLessThan(actions.indexOf('approved one use'));
    expect(actions.indexOf('moved to KICKED_BACK')).toBeLessThan(actions.indexOf('achieved'));
    expect(run.trace.at(-1)).toMatchObject({ state: 'ACHIEVED', action: 'achieved' });
  });

  it('leaves the starter work and its open escalation as seeded, so the screen still has something to decide', () => {
    runSimulatedWorkScenario(store);
    expect(store.snapshot().works.find(work => work.id === 'work-starter')!.state).toBe('NEEDS_ESCALATION');
    expect(store.snapshot().escalations.some(item => item.status === 'open')).toBe(true);
  });

  it('can run more than once, each run on its own work', () => {
    const first = runSimulatedWorkScenario(store);
    const second = runSimulatedWorkScenario(store);
    expect(second.workId).not.toBe(first.workId);
    expect(second.finalState).toBe('ACHIEVED');
    expect(verifyAuditChain(store.snapshot().audit).ok).toBe(true);
  });

  it('is available over HTTP, returning the trace and auditValid', async () => {
    const response = await api('POST', '/api/voyage/sim/run', {});
    expect(response.status).toBe(200);
    expect(response.data).toMatchObject({ finalState: 'ACHIEVED', auditValid: true });
    expect(Array.isArray(response.data.trace)).toBe(true);
    expect(response.data.trace.length).toBeGreaterThan(5);
  });
});

describe('audit chain and atomic store', () => {
  it('reports auditValid false when an entry on disk is edited', () => {
    const file = join(dir, 'store.json');
    const reopened = openVoyageStore({ filePath: file, seedPath, now });
    reopened.toggleCapability(capabilityOf('builtin_tool').id);
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { audit: Array<{ payload: Record<string, unknown> }> };
    onDisk.audit[1]!.payload.enabled = 'tampered';
    writeFileSync(file, JSON.stringify(onDisk));
    const tampered = openVoyageStore({ filePath: file, seedPath, now });
    expect(tampered.viewState().auditValid).toBe(false);
  });

  it('a refused change leaves the stored file exactly as it was, and no temp file is left behind', () => {
    const file = join(dir, 'store.json');
    const before = readFileSync(file, 'utf8');
    expect(() => store.toggleAgent('no-such-agent')).toThrow(VoyageError);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('request safety', () => {
  it('refuses a POST that is not JSON, which a cross-site form cannot make without a preflight', async () => {
    const response = await fetch(`${base}/api/voyage/capabilities/${capabilityOf('builtin_tool').id}/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'x=1'
    });
    expect(response.status).toBe(415);
  });

  it('refuses a Host header that is not loopback', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: '/api/voyage/state', headers: { host: 'evil.example' } }, res => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('refuses an Origin that is not loopback', async () => {
    const response = await api('GET', '/api/voyage/state', undefined, { origin: 'https://evil.example' });
    expect(response.status).toBe(403);
  });

  it('never serves a file outside the screen folder', async () => {
    const response = await fetch(`${base}/..%2F..%2Fpackage.json`);
    expect(response.status).toBe(404);
  });

  it('answers a malformed percent-encoded id with 400, not 500', async () => {
    expect((await api('POST', '/api/voyage/capabilities/%E0%A4%A/toggle')).status).toBe(400);
  });

  it('answers unknown API paths with 404 and wrong methods with 405', async () => {
    expect((await api('POST', '/api/voyage/nothing-here', {})).status).toBe(404);
    expect((await fetch(`${base}/api/voyage/state`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(405);
  });
});

describe('the screen', () => {
  it('serves the markup with both views and the named controls', async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    const html = await response.text();
    for (const text of ['Tools, MCP', 'Teams &amp; agents', 'Run Simulated Loop', 'New Sandbox Agent', 'Test Access', 'Orchestrator Approval Queue', 'Audit Chain']) {
      expect(html).toContain(text);
    }
  });

  it('the script has the required actions and never writes HTML from data', () => {
    const script = readFileSync(join(publicDir, 'app.js'), 'utf8');
    for (const text of ['Approve 1-Use', 'Spawn Specialist', 'Deny', 'Configure', '✓ Chain Verified']) {
      expect(script).toContain(text);
    }
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it('the script passes node --check', () => {
    expect(() => execFileSync(process.execPath, ['--check', join(publicDir, 'app.js')])).not.toThrow();
  });
});

/** Subject words, as in tests/voyage-boundary.test.ts. Applied to every screen and server file. */
const subjectWords = ['kcal', 'protein', 'nutrient', 'meal', 'food', 'weight', 'spend', 'budget', 'calorie', 'Meals', 'Weight', 'Spending', 'Budgets', 'Investments', 'Career'];
const subjectPatterns = subjectWords.map(word => new RegExp(`(?<![a-zA-Z])${word}s?(?![a-zA-Z])`, 'i'));
const agentPatterns = seedNames.map(name => new RegExp(`(?<![a-zA-Z])${name}(?![a-z])`));

function screenAndServerFiles(): string[] {
  // Scope follows the rule's file types: screen markup and script, and the server code.
  const names = ['index.html', 'app.js'];
  const serverFiles = ['server.ts', 'serve.ts', 'voyage-store.ts', 'sim-runner.ts'].map(name => join(voyage, 'src', name));
  return [...names.map(name => join(publicDir, name)), ...serverFiles];
}

describe('no subject word and no agent name in code or screen', () => {
  for (const file of screenAndServerFiles()) {
    it(`${relative(root, file)} carries neither`, () => {
      const offending = readFileSync(file, 'utf8').split('\n').flatMap((line, index) => {
        const hit = [...subjectPatterns, ...agentPatterns].some(pattern => pattern.test(line));
        return hit ? [`${index + 1}: ${line.trim().slice(0, 100)}`] : [];
      });
      expect(offending).toEqual([]);
    });
  }
});
