import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CapabilityVerb, invokeCapability, verbAccess, type FetchLike, type InvokeCapabilityResult } from './capability-client.js';
import { VoyageStore, type AgentRecord, type VoyageData } from './voyage-store.js';
import type { Capability } from '@life-os/voyage-contracts';

/**
 * One chat message in, one reply out. The gateway knows shapes only: a verb is a kind of call, and the
 * capability, endpoint and token come from the stored agent and capability records.
 *
 * Writes never reach a capability in the message that asks for them. A write is staged, shown back, and runs
 * only on the next yes from the same person in the same project and channel. A write that needs a grant
 * opens an escalation for a person to decide. Message text is never written to the audit log or to the store.
 */

export const ChatRequest = z.strictObject({
  teamId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(4000),
  agentId: z.string().optional()
});
export type ChatRequest = z.infer<typeof ChatRequest>;

export const PENDING_TTL_MS = 10 * 60 * 1000;

export interface PendingProposal {
  pendingId: string;
  agentId: string;
  capabilityId: string;
  verb: CapabilityVerb;
  args: Record<string, unknown>;
}

interface StagedProposal extends PendingProposal {
  expiresAt: number;
}

/**
 * Proposals waiting for a yes. One slot per key: a new proposal replaces the old one. A slot expires after
 * PENDING_TTL_MS, and taking a slot always empties it.
 */
export class PendingStore {
  private readonly slots = new Map<string, StagedProposal>();

  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  /** Each part is encoded, so a separator inside an id can never make two people share a key. */
  static keyOf(projectId: string, channelId: string, userId: string): string {
    return [projectId, channelId, userId].map(part => encodeURIComponent(part)).join('|');
  }

  stage(key: string, proposal: PendingProposal): void {
    this.slots.set(key, { ...proposal, expiresAt: this.nowMs() + PENDING_TTL_MS });
  }

  take(key: string): PendingProposal | undefined {
    const found = this.slots.get(key);
    this.slots.delete(key);
    if (!found || found.expiresAt <= this.nowMs()) return undefined;
    return { pendingId: found.pendingId, agentId: found.agentId, capabilityId: found.capabilityId, verb: found.verb, args: found.args };
  }
}

export type Intent =
  | { kind: 'ack' }
  | { kind: 'confirm' }
  | { kind: 'call'; verb: CapabilityVerb; args: Record<string, unknown> }
  | { kind: 'noop'; message: string };

const ACK = /^(done|ok|okay|thanks|👍)[.!]*$/i;
const CONFIRM = /^(yes|y|confirm)[.!]*$/i;
const WRITE_START = /^(add|log|record|save)\b/i;
const ROUTINE = /\broutines?\b|\bwhat'?s next\b/i;
const GOAL = /\bgoals?\b/i;
const TABLES = /\btables\b/i;
const ENTRIES = /\b(entries|entry|rows?)\b/i;

const NAME_A_TABLE = 'Name the table in quotes, for example: show entries in table "Reading".';
const CLARIFY = `I can list tables, show entries or goals for a table, show the next routine, or add an entry to a table. ${NAME_A_TABLE}`;

/**
 * Reads a message as a verb. Pure: it looks at the shape of the words only. A table is named in quotes, or as the
 * single word after "table". Anything the words do not settle is a clarifying reply, never a guess.
 */
export function parseIntent(text: string): Intent {
  const clean = text.trim();
  if (ACK.test(clean)) return { kind: 'ack' };
  if (CONFIRM.test(clean)) return { kind: 'confirm' };
  const tableName = tableNameOf(clean);
  if (WRITE_START.test(clean)) {
    return tableName ? { kind: 'call', verb: 'entries.ingest', args: { tableName, text: clean } } : { kind: 'noop', message: NAME_A_TABLE };
  }
  if (ROUTINE.test(clean)) return { kind: 'call', verb: 'routines.next', args: {} };
  if (GOAL.test(clean)) {
    return tableName ? { kind: 'call', verb: 'goals.evaluate', args: { tableName } } : { kind: 'noop', message: NAME_A_TABLE };
  }
  if (TABLES.test(clean)) return { kind: 'call', verb: 'tables.list', args: {} };
  if (ENTRIES.test(clean)) {
    return tableName ? { kind: 'call', verb: 'entries.query', args: { tableName } } : { kind: 'noop', message: NAME_A_TABLE };
  }
  return { kind: 'noop', message: CLARIFY };
}

function tableNameOf(text: string): string | undefined {
  const quoted = /"([^"\n]{1,120})"/.exec(text);
  if (quoted) return quoted[1]!.trim() || undefined;
  return /\btable\s+([A-Za-z0-9][\w-]{0,119})/i.exec(text)?.[1];
}

export interface VoyageChatDeps {
  pending: PendingStore;
  fetchImpl?: FetchLike | undefined;
}

export type ChatReply =
  | { kind: 'ack'; reply: string }
  | { kind: 'noop'; reply: string }
  | { kind: 'read'; reply: string; verb: CapabilityVerb; status: number; data: unknown }
  | { kind: 'proposal'; reply: string; pendingId: string }
  | { kind: 'executed'; reply: string; status: number; data: unknown }
  | { kind: 'escalated'; reply: string; escalationId: string; workId: string }
  | { kind: 'refused'; reply: string }
  | { kind: 'error'; reply: string; status: number };

export interface VoyageChatResult {
  status: number;
  body: unknown;
}

const ACK_REPLY = 'Noted.';
const CONFIRM_NOTHING_REPLY = 'Nothing is waiting for a yes.';
const PROPOSAL_REPLY = 'Ready to save this entry. Reply yes to save it.';
const ESCALATED_REPLY = 'This needs a person to decide. A request is open for them.';
const NO_CAPABILITY_REPLY = 'No connected capability can take this request for this agent.';
const READ_REPLY = 'Here is what the connected capability returned.';
const UNREACHABLE_REPLY = 'The connected capability could not answer.';

/**
 * Handles one chat message. Every reply is a plain object. The caller sends it as JSON, so no store
 * object, capability config or device token ever reaches the reply.
 */
export async function handleVoyageChat(store: VoyageStore, input: unknown, deps: VoyageChatDeps): Promise<VoyageChatResult> {
  const parsed = ChatRequest.safeParse(input);
  if (!parsed.success) {
    return { status: 400, body: { error: 'invalid request', issues: parsed.error.issues.map(issuePath) } };
  }
  const req = parsed.data;

  const snapshot = store.snapshot();
  const team = snapshot.teams.find(item => item.id === req.teamId);
  if (!team) return notFound('team not found');
  const project = snapshot.projects.find(item => item.id === req.projectId);
  if (!project) return notFound('project not found');
  if (project.teamId !== team.id) return { status: 400, body: { error: 'project does not belong to this team' } };

  store.recordChannelInbound({
    channelId: req.channelId,
    messageId: randomUUID(),
    userId: req.userId,
    chars: req.text.length,
    attachments: 0
  });

  const agent = pickAgent(snapshot, req);
  if (!agent) return notFound('no enabled agent in this project');

  const key = PendingStore.keyOf(req.projectId, req.channelId, req.userId);
  const intent = parseIntent(req.text);
  switch (intent.kind) {
    case 'ack':
      return ok({ kind: 'ack', reply: ACK_REPLY });
    case 'noop':
      return ok({ kind: 'noop', reply: intent.message });
    case 'confirm':
      return confirmStaged(store, deps, key);
    case 'call':
      return callVerb(store, deps, { agent, key, projectId: req.projectId, verb: intent.verb, args: intent.args, snapshot });
  }
}

async function confirmStaged(store: VoyageStore, deps: VoyageChatDeps, key: string): Promise<VoyageChatResult> {
  const staged = deps.pending.take(key);
  if (!staged) return ok({ kind: 'noop', reply: CONFIRM_NOTHING_REPLY });
  const result = await invokeCapability(store, {
    agentId: staged.agentId,
    capabilityId: staged.capabilityId,
    verb: staged.verb,
    args: staged.args,
    fetchImpl: deps.fetchImpl
  });
  return ok(outcomeReply(result));
}

async function callVerb(
  store: VoyageStore,
  deps: VoyageChatDeps,
  input: { agent: AgentRecord; key: string; projectId: string; verb: CapabilityVerb; args: Record<string, unknown>; snapshot: VoyageData }
): Promise<VoyageChatResult> {
  const { agent, verb, args } = input;
  const access = verbAccess(verb);
  const capability = pickCapability(input.snapshot, agent, access);
  if (!capability) return ok({ kind: 'refused', reply: NO_CAPABILITY_REPLY });

  if (access === 'read') {
    const result = await invokeCapability(store, { agentId: agent.id, capabilityId: capability.id, verb, args, fetchImpl: deps.fetchImpl });
    if (!result.allowed) return ok({ kind: 'refused', reply: result.reason });
    if (!result.ok) return ok({ kind: 'error', reply: UNREACHABLE_REPLY, status: result.status });
    return ok({ kind: 'read', reply: READ_REPLY, verb, status: result.status, data: result.data });
  }

  const tableName = typeof args.tableName === 'string' ? args.tableName : undefined;
  const decision = store.checkAccess(
    { agentId: agent.id, capabilityId: capability.id, access: 'write', table: tableName },
    { simulate: true }
  );
  if (decision.allowed) {
    const pendingId = randomUUID();
    deps.pending.stage(input.key, { pendingId, agentId: agent.id, capabilityId: capability.id, verb, args });
    return ok({ kind: 'proposal', reply: PROPOSAL_REPLY, pendingId });
  }
  if (decision.needsGrant) {
    const work = store.insertWork({
      id: `work-${randomUUID().slice(0, 8)}`,
      projectId: input.projectId,
      title: 'Chat write waiting for a decision',
      state: 'QUEUED',
      loopPolicy: { maxLoops: 0, kickOnFailure: false, requireReviewerApproval: false },
      loopCount: 0,
      criteria: [],
      steps: [],
      createdAt: store.now().toISOString()
    });
    // A work must be RUNNING before it can escalate. The gateway starts it, as the orchestrator, for this one write.
    store.transitionWork(work.id, 'RUNNING', 'orchestrator', 'chat write waits for a grant');
    const escalation = store.openEscalation({
      workId: work.id,
      agentId: agent.id,
      capabilityId: capability.id,
      reason: 'chat write needs a one-time grant',
      raisedBy: agent.actor
    });
    return ok({ kind: 'escalated', reply: ESCALATED_REPLY, escalationId: escalation.id, workId: work.id });
  }
  return ok({ kind: 'refused', reply: decision.reason });
}

function pickAgent(snapshot: VoyageData, req: ChatRequest): AgentRecord | undefined {
  if (req.agentId !== undefined) {
    return snapshot.agents.find(item => item.id === req.agentId && item.projectId === req.projectId && item.enabled);
  }
  return snapshot.agents.find(item => item.projectId === req.projectId && item.enabled && item.actor === 'runner');
}

/** The first enabled capability the agent holds that is reached over HTTP. A write needs one that is not read-risk. */
function pickCapability(snapshot: VoyageData, agent: AgentRecord, access: 'read' | 'write'): Capability | undefined {
  const reachable = agent.capabilityIds
    .map(id => snapshot.capabilities.find(item => item.id === id))
    .filter((item): item is Capability => item !== undefined && item.enabled && /^https?:\/\//.test(item.endpoint ?? ''));
  return access === 'write' ? reachable.find(item => item.risk !== 'read') : reachable[0];
}

function outcomeReply(result: InvokeCapabilityResult): ChatReply {
  if (!result.allowed) return { kind: 'refused', reply: result.reason };
  if (!result.ok) return { kind: 'error', reply: UNREACHABLE_REPLY, status: result.status };
  return { kind: 'executed', reply: 'Saved.', status: result.status, data: result.data };
}

function notFound(message: string): VoyageChatResult {
  return { status: 404, body: { error: message } };
}

function ok(reply: ChatReply): VoyageChatResult {
  return { status: 200, body: reply };
}

/** The path of each problem, never the value that caused it. An unknown key has no path, so it is named by its rule. */
function issuePath(issue: z.core.$ZodIssue): { path: string; code: string } {
  const path = issue.path.join('.');
  return { path: path === '' ? '(request)' : path, code: issue.code };
}
