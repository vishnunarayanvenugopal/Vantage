import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  AgentProfile,
  AuditEvent,
  Capability,
  CapabilityPool,
  CapabilityStatus,
  EscalationRequest,
  Project,
  SandboxGrant,
  SandboxMode,
  Team,
  Work,
  type ActorKind,
  type CapabilityPool as CapabilityPoolT,
  type Capability as CapabilityT,
  type LoopState,
  type Work as WorkT
} from '@life-os/voyage-contracts';
import { appendAudit, verifyAuditChain } from './audit-chain.js';
import { authorize, compileGrant } from './policy-compiler.js';
import { finalizeAchieved, transitionWork, type CriterionResult } from './state-machine.js';

/**
 * Voyage store: one JSON file, written atomically (temp file, fsync, rename). Every change is made on a copy
 * and only replaces the stored data after the write succeeds, so a refused change leaves no trace.
 *
 * The store knows shapes only. Team, project, agent, capability and work names are stored data.
 */

/** The value a secret shows as. Saving this exact value back keeps the stored secret. */
export const SECRET_MASK = '••••';

/** Actors that may be created through the sandbox-agent form. Human and orchestrator roles are seeded, not created. */
export const SANDBOX_ACTORS = ['runner', 'verifier', 'reviewer'] as const satisfies readonly ActorKind[];
export type SandboxActor = (typeof SANDBOX_ACTORS)[number];

export const EscalationDecision = z.enum(['approve_once', 'spawn_specialist', 'deny']);
export type EscalationDecision = z.infer<typeof EscalationDecision>;

/** An agent as stored: the contract profile plus whether it is switched on and its sandbox mode. */
export const AgentRecord = AgentProfile.extend({
  enabled: z.boolean(),
  sandboxMode: SandboxMode
});
export type AgentRecord = z.infer<typeof AgentRecord>;

/** An escalation as stored: the contract request plus the agent and capability it is about. */
export const EscalationRecord = EscalationRequest.extend({
  agentId: z.string().min(1),
  capabilityId: z.string().min(1)
});
export type EscalationRecord = z.infer<typeof EscalationRecord>;

export const StoredGrant = z.strictObject({
  agentId: z.string().min(1),
  grant: SandboxGrant
});
export type StoredGrant = z.infer<typeof StoredGrant>;

export const VoyageData = z.strictObject({
  teams: z.array(Team),
  projects: z.array(Project),
  pools: z.array(CapabilityPool),
  capabilities: z.array(Capability),
  agents: z.array(AgentRecord),
  works: z.array(Work),
  escalations: z.array(EscalationRecord),
  grants: z.array(StoredGrant),
  audit: z.array(AuditEvent)
});
export type VoyageData = z.infer<typeof VoyageData>;

/** A capability as shown to a person: secrets are masked, and `secretsSet` says whether each one holds a value. */
export type RedactedCapability = CapabilityT & { secretsSet: Record<string, boolean> };

export interface AccessRequest {
  agentId: string;
  capabilityId: string;
  access?: 'read' | 'write' | undefined;
  path?: string | undefined;
  table?: string | undefined;
}

export interface AccessResult {
  allowed: boolean;
  reason: string;
  /** True when the refusal is because a write needs a one-time grant. The caller may raise an escalation. */
  needsGrant: boolean;
}

/** A client error that the server reports with `status`. */
export class VoyageError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'VoyageError';
  }
}

export interface VoyageStoreOptions {
  filePath: string;
  seedPath: string;
  now?: () => Date;
}

/**
 * Whether a capability is reachable right now. A local daemon is online only while its last heartbeat is no
 * older than its heartbeat time-to-live. A daemon with no heartbeat, or no time-to-live, is offline.
 */
export function effectiveStatus(cap: CapabilityT, now: Date): CapabilityStatus {
  if (cap.kind !== 'local_daemon') return cap.status;
  if (cap.lastHeartbeatAt === undefined || cap.heartbeatTtlSec === undefined) return 'offline';
  const last = Date.parse(cap.lastHeartbeatAt);
  if (Number.isNaN(last)) return 'offline';
  const ageMs = now.getTime() - last;
  return ageMs > cap.heartbeatTtlSec * 1000 ? 'offline' : 'online';
}

/** Masks every secret key as SECRET_MASK and reports which secrets hold a value. Nothing else is changed. */
export function redactCapability(cap: CapabilityT): RedactedCapability {
  const config: Record<string, string> = { ...cap.config };
  const secretsSet: Record<string, boolean> = {};
  for (const key of cap.secretKeys) {
    secretsSet[key] = (cap.config[key] ?? '').length > 0;
    config[key] = SECRET_MASK;
  }
  return { ...cap, config, secretsSet };
}

/**
 * Applies an incoming config update. A secret key that comes back as SECRET_MASK keeps its stored value.
 * Any other value replaces the stored one. Keys not sent are left as they were.
 */
export function mergeCapabilityConfig(cap: CapabilityT, incoming: Record<string, string>): Record<string, string> {
  const next = { ...cap.config };
  for (const [key, value] of Object.entries(incoming)) {
    const isSecret = cap.secretKeys.includes(key);
    if (value === SECRET_MASK) {
      if (!isSecret) throw new VoyageError(400, `${key} is not a secret, so it cannot take the mask value`);
      continue;
    }
    next[key] = value;
  }
  return next;
}

export class VoyageStore {
  private data: VoyageData;
  private readonly filePath: string;
  private readonly clock: () => Date;

  constructor(options: VoyageStoreOptions) {
    this.filePath = options.filePath;
    this.clock = options.now ?? (() => new Date());
    this.data = openData(options.filePath, options.seedPath, this.clock);
  }

  now(): Date {
    return this.clock();
  }

  /** A deep copy of everything stored. Changing it changes nothing. */
  snapshot(): VoyageData {
    return structuredClone(this.data);
  }

  getWork(workId: string): WorkT {
    const work = this.data.works.find(item => item.id === workId);
    if (!work) throw new VoyageError(404, 'work not found');
    return structuredClone(work);
  }

  /** The view the screen draws. Secrets are masked and each daemon's effective status is included. */
  viewState(auditLimit = 50): Record<string, unknown> {
    const now = this.now();
    return {
      serverTime: now.toISOString(),
      teams: this.data.teams,
      projects: this.data.projects,
      capabilities: this.data.capabilities.map(cap => ({ ...redactCapability(cap), effectiveStatus: effectiveStatus(cap, now) })),
      agents: this.data.agents,
      works: this.data.works,
      escalations: this.data.escalations,
      audit: this.data.audit.slice(-auditLimit),
      auditValid: verifyAuditChain(this.data.audit).ok
    };
  }

  toggleCapability(capabilityId: string): RedactedCapability {
    return this.mutate((draft, now) => {
      const cap = findOrThrow(draft.capabilities, capabilityId, 'capability not found');
      cap.enabled = !cap.enabled;
      audit(draft, now, { actor: 'human', action: 'capability.toggled', payload: { capabilityId, enabled: cap.enabled } });
      return redactCapability(cap);
    });
  }

  updateCapabilityConfig(capabilityId: string, incoming: Record<string, string>): RedactedCapability {
    return this.mutate((draft, now) => {
      const cap = findOrThrow(draft.capabilities, capabilityId, 'capability not found');
      cap.config = mergeCapabilityConfig(cap, incoming);
      audit(draft, now, {
        actor: 'human',
        action: 'capability.configured',
        payload: { capabilityId, keys: Object.keys(incoming).sort() }
      });
      return redactCapability(cap);
    });
  }

  /** Records a daemon heartbeat. Heartbeats are frequent, so they are not written to the audit log. */
  recordHeartbeat(capabilityId: string): RedactedCapability {
    return this.mutate((draft, now) => {
      const cap = draft.capabilities.find(item => item.id === capabilityId);
      if (!cap || cap.kind !== 'local_daemon') throw new VoyageError(404, 'no daemon with that id');
      cap.lastHeartbeatAt = now.toISOString();
      cap.status = 'online';
      return redactCapability(cap);
    });
  }

  /**
   * Audits one inbound channel message. The audit keeps the message id and sizes, never the text, so the log
   * does not become a copy of what people send.
   */
  recordChannelInbound(input: { channelId: string; messageId: string; userId: string; chars: number; attachments: number }): void {
    this.mutate((draft, now) => {
      audit(draft, now, { actor: 'human', action: 'channel.inbound', payload: { ...input } });
    });
  }

  upsertAgent(input: {
    id?: string | undefined;
    projectId: string;
    name: string;
    actor: SandboxActor;
    capabilityIds: string[];
    sandboxMode: SandboxMode;
    enabled?: boolean | undefined;
  }): AgentRecord {
    return this.mutate((draft, now) => {
      if (!draft.projects.some(project => project.id === input.projectId)) throw new VoyageError(404, 'project not found');
      for (const capabilityId of input.capabilityIds) {
        if (!draft.capabilities.some(cap => cap.id === capabilityId)) throw new VoyageError(404, `capability ${capabilityId} not found`);
      }
      const id = input.id ?? `agent-${randomUUID().slice(0, 8)}`;
      const existing = draft.agents.find(agent => agent.id === id);
      if (input.id !== undefined && !existing) throw new VoyageError(404, 'agent not found');
      const record: AgentRecord = {
        id,
        projectId: input.projectId,
        name: input.name,
        actor: input.actor,
        capabilityIds: [...new Set(input.capabilityIds)],
        enabled: input.enabled ?? existing?.enabled ?? true,
        sandboxMode: input.sandboxMode
      };
      if (existing) Object.assign(existing, record);
      else draft.agents.push(record);
      audit(draft, now, {
        actor: 'human',
        action: existing ? 'agent.updated' : 'agent.created',
        payload: { agentId: id, actor: record.actor, sandboxMode: record.sandboxMode, capabilityIds: record.capabilityIds }
      });
      return structuredClone(record);
    });
  }

  toggleAgent(agentId: string): AgentRecord {
    return this.mutate((draft, now) => {
      const agent = findOrThrow(draft.agents, agentId, 'agent not found');
      agent.enabled = !agent.enabled;
      audit(draft, now, { actor: 'human', action: 'agent.toggled', payload: { agentId, enabled: agent.enabled } });
      return structuredClone(agent);
    });
  }

  /**
   * Decides one use of a capability by an agent. A read of a read-risk capability is allowed under the project
   * and team ceilings with no grant. Anything else needs a stored grant. With `simulate`, nothing is recorded:
   * no audit entry, no use counted.
   */
  checkAccess(request: AccessRequest, options: { simulate?: boolean } = {}): AccessResult {
    const now = this.now();
    if (options.simulate) return evaluateAccess(structuredClone(this.data), request, now).result;
    return this.mutate((draft, clock) => {
      const { result, consume } = evaluateAccess(draft, request, clock);
      if (consume) {
        const stored = draft.grants[consume.grantIndex]!;
        const entry = stored.grant.entries.find(item => item.capabilityId === request.capabilityId);
        if (entry) entry.uses += 1;
      }
      const agent = draft.agents.find(item => item.id === request.agentId);
      audit(draft, clock, {
        actor: agent?.actor ?? 'orchestrator',
        action: result.allowed ? 'access.allowed' : 'access.refused',
        payload: {
          agentId: request.agentId,
          capabilityId: request.capabilityId,
          access: request.access ?? 'read',
          reason: result.reason,
          ...(request.path !== undefined ? { path: request.path } : {}),
          ...(request.table !== undefined ? { table: request.table } : {})
        }
      });
      return result;
    });
  }

  insertWork(work: WorkT): WorkT {
    return this.mutate((draft, now) => {
      const parsed = Work.parse(work);
      if (parsed.state !== 'QUEUED') throw new VoyageError(409, 'a new work starts QUEUED');
      if (draft.works.some(item => item.id === parsed.id)) throw new VoyageError(409, 'work id already exists');
      if (!draft.projects.some(project => project.id === parsed.projectId)) throw new VoyageError(404, 'project not found');
      draft.works.push(parsed);
      audit(draft, now, { actor: 'human', action: 'work.created', workId: parsed.id, payload: { title: parsed.title } });
      return structuredClone(parsed);
    });
  }

  transitionWork(workId: string, to: LoopState, actor: ActorKind, reason: string): WorkT {
    return this.mutate((draft, now) => applyTransition(draft, workId, to, actor, reason, now));
  }

  /** Stops a running work and opens an escalation for a person to decide. One change: the work moves and the request is stored. */
  openEscalation(input: { workId: string; agentId: string; capabilityId: string; reason: string; raisedBy: ActorKind }): EscalationRecord {
    return this.mutate((draft, now) => {
      const work = findOrThrow(draft.works, input.workId, 'work not found');
      if (!draft.agents.some(agent => agent.id === input.agentId)) throw new VoyageError(404, 'agent not found');
      if (!draft.capabilities.some(cap => cap.id === input.capabilityId)) throw new VoyageError(404, 'capability not found');
      applyTransition(draft, work.id, 'NEEDS_ESCALATION', input.raisedBy, input.reason, now);
      const record: EscalationRecord = {
        id: `esc-${randomUUID().slice(0, 8)}`,
        workId: work.id,
        raisedBy: input.raisedBy,
        reason: input.reason,
        status: 'open',
        raisedAt: now.toISOString(),
        agentId: input.agentId,
        capabilityId: input.capabilityId
      };
      draft.escalations.push(record);
      audit(draft, now, {
        actor: input.raisedBy,
        action: 'escalation.raised',
        workId: work.id,
        payload: { escalationId: record.id, agentId: input.agentId, capabilityId: input.capabilityId }
      });
      return structuredClone(record);
    });
  }

  /**
   * A person's decision on an open escalation.
   *  - approve_once: a one-use grant for the agent and capability, and the work goes back to RUNNING.
   *  - spawn_specialist: a new sandbox agent with only that capability gets the one-use grant. The work goes back to RUNNING.
   *  - deny: the work is HALTED.
   */
  resolveEscalation(escalationId: string, decision: EscalationDecision): { escalation: EscalationRecord; work: WorkT; specialistId?: string } {
    return this.mutate((draft, now) => {
      const escalation = findOrThrow(draft.escalations, escalationId, 'escalation not found');
      if (escalation.status !== 'open') throw new VoyageError(409, `escalation is already ${escalation.status}`);
      const work = draft.works.find(item => item.id === escalation.workId);
      if (!work) throw new VoyageError(404, 'work not found');
      if (work.state !== 'NEEDS_ESCALATION') throw new VoyageError(409, `work is ${work.state}, not waiting for a decision`);

      let grantAgentId = escalation.agentId;
      let specialistId: string | undefined;
      let resolvedWork: Work = work;

      if (decision === 'deny') {
        resolvedWork = applyTransition(draft, work.id, 'HALTED', 'human', 'a person denied the escalation', now);
        escalation.status = 'denied';
      } else {
        if (decision === 'spawn_specialist') {
          const parent = findOrThrow(draft.agents, escalation.agentId, 'agent not found');
          specialistId = `agent-${randomUUID().slice(0, 8)}`;
          draft.agents.push({
            id: specialistId,
            projectId: parent.projectId,
            name: `${parent.name} specialist`,
            actor: parent.actor,
            capabilityIds: [escalation.capabilityId],
            enabled: true,
            sandboxMode: parent.sandboxMode
          });
          grantAgentId = specialistId;
        }
        issueOneUseGrant(draft, { agentId: grantAgentId, capabilityId: escalation.capabilityId, workId: work.id, now });
        resolvedWork = applyTransition(draft, work.id, 'RUNNING', 'human', `a person approved one use for ${decision === 'spawn_specialist' ? 'a specialist' : 'the agent'}`, now);
        escalation.status = 'approved';
      }
      escalation.decidedBy = 'human';
      escalation.decidedAt = now.toISOString();
      audit(draft, now, {
        actor: 'human',
        action: 'escalation.resolved',
        workId: work.id,
        payload: { escalationId, decision, ...(specialistId ? { specialistId } : {}) }
      });
      return {
        escalation: structuredClone(escalation),
        work: structuredClone(resolvedWork),
        ...(specialistId ? { specialistId } : {})
      };
    });
  }

  /** Marks a verified work as achieved. Refused unless every done criterion has a passing result. */
  finalizeWork(workId: string, results: CriterionResult[]): WorkT {
    return this.mutate((draft, now) => {
      const index = draft.works.findIndex(item => item.id === workId);
      if (index < 0) throw new VoyageError(404, 'work not found');
      const outcome = finalizeAchieved(draft.works[index]!, results);
      if (!outcome.ok) throw new VoyageError(409, outcome.reason);
      draft.works[index] = outcome.work;
      audit(draft, now, { actor: 'finalizer', action: 'work.achieved', workId, payload: { criteria: results.length } });
      return structuredClone(outcome.work);
    });
  }

  /**
   * Runs `change` on a copy of the data. Only a copy that was written to disk replaces the stored data, so a
   * throw leaves the file and the in-memory data as they were.
   */
  private mutate<T>(change: (draft: VoyageData, now: Date) => T): T {
    const now = this.now();
    const draft = structuredClone(this.data);
    const result = change(draft, now);
    writeAtomic(this.filePath, `${JSON.stringify(draft, null, 2)}\n`);
    this.data = draft;
    return result;
  }
}

export function openVoyageStore(options: VoyageStoreOptions): VoyageStore {
  return new VoyageStore(options);
}

function openData(filePath: string, seedPath: string, clock: () => Date): VoyageData {
  if (existsSync(filePath)) return VoyageData.parse(JSON.parse(readFileSync(filePath, 'utf8')));
  const seed = VoyageData.parse(JSON.parse(readFileSync(seedPath, 'utf8')));
  const now = clock();
  seed.audit = appendAudit([], {
    at: now.toISOString(),
    actor: 'orchestrator',
    action: 'store.seeded',
    payload: { source: 'voyage-seed.json' }
  });
  writeAtomic(filePath, `${JSON.stringify(seed, null, 2)}\n`);
  return seed;
}

/** Writes to a temp file in the same folder, flushes it to disk, then renames it over the target. */
function writeAtomic(filePath: string, text: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, 'w', 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, filePath);
  } catch (error) {
    if (existsSync(temp)) unlinkSync(temp);
    throw error;
  }
}

function audit(draft: VoyageData, now: Date, input: { actor: ActorKind; action: string; workId?: string; payload: Record<string, unknown> }): void {
  draft.audit = appendAudit(draft.audit, { at: now.toISOString(), ...input });
}

function findOrThrow<T extends { id: string }>(items: T[], id: string, message: string): T {
  const found = items.find(item => item.id === id);
  if (!found) throw new VoyageError(404, message);
  return found;
}

function applyTransition(draft: VoyageData, workId: string, to: LoopState, actor: ActorKind, reason: string, now: Date): WorkT {
  const index = draft.works.findIndex(item => item.id === workId);
  if (index < 0) throw new VoyageError(404, 'work not found');
  const work = draft.works[index]!;
  const outcome = transitionWork(work, to, actor, reason);
  if (!outcome.ok) throw new VoyageError(409, outcome.reason);
  draft.works[index] = outcome.work;
  audit(draft, now, {
    actor,
    action: 'work.transitioned',
    workId,
    payload: { from: outcome.transition.from, to: outcome.transition.to, reason }
  });
  return outcome.work;
}

/** Compiles a grant under the team and project ceilings, allowing one use and one hour. Refused when the pools do not allow it. */
function issueOneUseGrant(draft: VoyageData, input: { agentId: string; capabilityId: string; workId: string; now: Date }): void {
  const agent = findOrThrow(draft.agents, input.agentId, 'agent not found');
  const project = findOrThrow(draft.projects, agent.projectId, 'project not found');
  const { teamPool, projectPool } = poolsFor(draft, project);
  const cap = findOrThrow(draft.capabilities, input.capabilityId, 'capability not found');
  const compiled = compileGrant({
    grantId: `grant-${randomUUID().slice(0, 8)}`,
    workId: input.workId,
    teamPool,
    projectPool,
    requestedEntries: [{ capability: cap, constraint: { maxUses: 1, ttlSec: 3600 } }],
    sandboxMode: agent.sandboxMode,
    issuedAt: input.now.toISOString()
  });
  if (!compiled.ok) throw new VoyageError(409, compiled.reason);
  draft.grants.push({ agentId: agent.id, grant: compiled.grant });
}

function poolsFor(draft: VoyageData, project: { id: string; teamId: string }): { teamPool: CapabilityPoolT; projectPool: CapabilityPoolT } {
  const teamPool = draft.pools.find(pool => pool.scope === 'team' && pool.id === project.teamId);
  const projectPool = draft.pools.find(pool => pool.scope === 'project' && pool.id === project.id);
  if (!teamPool || !projectPool) throw new VoyageError(409, 'this project has no capability pool');
  return { teamPool, projectPool };
}

interface AccessEvaluation {
  result: AccessResult;
  consume?: { grantIndex: number };
}

/** The access rule, with no side effects. The caller decides whether to count a use and write the audit entry. */
function evaluateAccess(draft: VoyageData, request: AccessRequest, now: Date): AccessEvaluation {
  const access = request.access ?? 'read';
  const agent = findOrThrow(draft.agents, request.agentId, 'agent not found');
  const cap = findOrThrow(draft.capabilities, request.capabilityId, 'capability not found');
  const refuse = (reason: string, needsGrant = false): AccessEvaluation => ({ result: { allowed: false, reason, needsGrant } });

  if (!agent.enabled) return refuse('agent is switched off');
  if (!agent.capabilityIds.includes(cap.id)) return refuse('agent does not hold this capability');
  if (!cap.enabled) return refuse('capability is switched off');
  if (effectiveStatus(cap, now) === 'offline') return refuse('capability is offline');

  const project = findOrThrow(draft.projects, agent.projectId, 'project not found');
  const { teamPool, projectPool } = poolsFor(draft, project);
  const probe = { capabilityId: cap.id, access, ...(request.path !== undefined ? { path: request.path } : {}), ...(request.table !== undefined ? { table: request.table } : {}) };

  const matches: Array<{ grantIndex: number; grant: SandboxGrant }> = [];
  draft.grants.forEach((stored, grantIndex) => {
    if (stored.agentId === agent.id && stored.grant.entries.some(entry => entry.capabilityId === cap.id)) {
      matches.push({ grantIndex, grant: stored.grant });
    }
  });

  if (matches.length === 0) {
    if (access === 'write' || cap.risk !== 'read') return refuse('this needs a one-time grant; raise an escalation', true);
    const implicit = compileGrant({
      grantId: 'implicit-read',
      workId: 'no-work',
      teamPool,
      projectPool,
      requestedEntries: [{ capability: cap }],
      sandboxMode: agent.sandboxMode,
      issuedAt: now.toISOString()
    });
    if (!implicit.ok) return refuse(implicit.reason);
    const decision = authorize(implicit.grant, probe, now);
    const reason = decision.allowed ? 'a read needs no grant inside the team and project limits' : decision.reason;
    return { result: { allowed: decision.allowed, reason, needsGrant: false } };
  }

  // The newest grant that allows the use wins. When none does, the newest grant's reason is reported.
  // A risky use with every grant spent still needs a new one, so the caller may raise an escalation.
  let newestReason = '';
  for (const match of [...matches].reverse()) {
    const decision = authorize(match.grant, probe, now);
    if (decision.allowed) return { result: { allowed: true, reason: decision.reason, needsGrant: false }, consume: { grantIndex: match.grantIndex } };
    if (newestReason === '') newestReason = decision.reason;
  }
  const risky = access === 'write' || cap.risk !== 'read';
  const everySpent = matches.every(match => isSpent(match.grant, cap.id, now));
  return { result: { allowed: false, reason: newestReason, needsGrant: risky && everySpent } };
}

/** A grant is spent when its use limit is reached for this capability, or its time has run out. */
function isSpent(grant: SandboxGrant, capabilityId: string, now: Date): boolean {
  const entry = grant.entries.find(item => item.capabilityId === capabilityId);
  if (!entry) return true;
  const { maxUses, ttlSec } = entry.constraint;
  if (maxUses !== undefined && entry.uses >= maxUses) return true;
  const issued = Date.parse(grant.issuedAt);
  return ttlSec !== undefined && (Number.isNaN(issued) || now.getTime() >= issued + ttlSec * 1000);
}
