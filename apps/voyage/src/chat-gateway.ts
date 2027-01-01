import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Capability, CapabilityTool } from '@life-os/voyage-contracts';
import { findTool, invokeCapability, scopeOf, type FetchLike, type InvokeCapabilityResult } from './capability-client.js';
import { VoyageStore, type AgentRecord, type VoyageData } from './voyage-store.js';

/**
 * One chat message in, one reply out. The gateway knows mechanics only: an acknowledgement, a confirmation, a call
 * to a tool the agent declares, and a plug-in parser for everything else. It knows no tool name, route or product
 * word. A tool is a name the capability declares as data, and its method, route, access and scope come from there.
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
  tool: string;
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
    return { pendingId: found.pendingId, agentId: found.agentId, capabilityId: found.capabilityId, tool: found.tool, args: found.args };
  }
}

export type Intent =
  | { kind: 'ack' }
  | { kind: 'confirm' }
  | { kind: 'call'; tool: string; args: Record<string, unknown> }
  | { kind: 'noop'; message: string };

/** A domain or an assistant plugs in its own reading of the words. It returns a call or a clarifying reply, never a guess. */
export type SyncIntentParser = (text: string) => Intent;

/**
 * The same, but it may be async and it is told the tool names the agent declares. It may throw an error named
 * `LlmUnavailableError`; the gateway then answers 503 so the caller can fall back to its own handling.
 */
export type IntentParser = (text: string, context?: { toolNames: ReadonlySet<string> }) => Intent | Promise<Intent>;

const ACK = /^(done|ok|okay|thanks|👍)[.!]*$/i;
const CONFIRM = /^(yes|y|confirm)[.!]*$/i;
/** `<toolName> <jsonArgs?>`: a name made of word characters, dots and dashes, then an optional JSON object. */
const EXPLICIT_CALL = /^([A-Za-z][\w.-]{0,119})(?:\s+(\{[\s\S]*\}))?$/;

const ARGS_NOT_JSON = 'The arguments after the tool name must be one JSON object, for example {"key":"value"}.';

/**
 * Reads a message. Acknowledgements and confirmations come first. Then a message that names a tool this agent
 * declares is a call, with its JSON object as the arguments. Anything else goes to the plug-in parser, or to a
 * clarifying reply when no parser is plugged in. The gateway never guesses a tool.
 */
export function parseIntent(text: string, context: { toolNames: ReadonlySet<string>; parse?: SyncIntentParser | undefined }): Intent {
  const clean = text.trim();
  const fixed = parseFixedIntent(clean, context.toolNames);
  if (fixed) return fixed;
  if (context.parse) return context.parse(clean);
  return { kind: 'noop', message: noParserReply([...context.toolNames]) };
}

/** The part of reading that needs no parser: acknowledgements, confirmations and an explicit tool call. */
function parseFixedIntent(clean: string, toolNames: ReadonlySet<string>): Intent | undefined {
  if (ACK.test(clean)) return { kind: 'ack' };
  if (CONFIRM.test(clean)) return { kind: 'confirm' };
  const explicit = EXPLICIT_CALL.exec(clean);
  if (explicit && toolNames.has(explicit[1]!)) return explicitCall(explicit[1]!, explicit[2]);
  return undefined;
}

/** As parseIntent, but the plug-in parser may be async. */
async function readIntent(text: string, context: { toolNames: ReadonlySet<string>; parse?: IntentParser | undefined }): Promise<Intent> {
  const clean = text.trim();
  const fixed = parseFixedIntent(clean, context.toolNames);
  if (fixed) return fixed;
  if (context.parse) return context.parse(clean, { toolNames: context.toolNames });
  return { kind: 'noop', message: noParserReply([...context.toolNames]) };
}

function explicitCall(tool: string, json: string | undefined): Intent {
  if (json === undefined) return { kind: 'call', tool, args: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { kind: 'noop', message: ARGS_NOT_JSON };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'noop', message: ARGS_NOT_JSON };
  return { kind: 'call', tool, args: parsed as Record<string, unknown> };
}

function noParserReply(toolNames: string[]): string {
  if (toolNames.length === 0) return 'This agent has no connected tools yet.';
  return `Name one of this agent's tools, then a JSON object of arguments if it takes any. Tools: ${toolNames.join(', ')}.`;
}

export interface VoyageChatDeps {
  pending: PendingStore;
  fetchImpl?: FetchLike | undefined;
  /** Reads the words of a message the gateway does not recognise. Not plugged in, such a message gets a clarifying reply. */
  parse?: IntentParser | undefined;
}

export type ChatReply =
  | { kind: 'ack'; reply: string }
  | { kind: 'noop'; reply: string }
  | { kind: 'read'; reply: string; tool: string; status: number; data: unknown }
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
const PROPOSAL_REPLY = 'Ready to run this change. Reply yes to run it.';
const ESCALATED_REPLY = 'This needs a person to decide. A request is open for them.';
const NO_CAPABILITY_REPLY = 'No connected capability can take this request for this agent.';
const READ_REPLY = 'Here is what the connected capability returned.';
const UNREACHABLE_REPLY = 'The connected capability could not answer.';
const DONE_REPLY = 'Done.';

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
  let intent: Intent;
  try {
    intent = await readIntent(req.text, { toolNames: toolNamesOf(snapshot, agent), parse: deps.parse });
  } catch (error) {
    if (error instanceof Error && error.name === 'LlmUnavailableError') return { status: 503, body: { error: 'the reader is unavailable' } };
    throw error;
  }
  switch (intent.kind) {
    case 'ack':
      return ok({ kind: 'ack', reply: ACK_REPLY });
    case 'noop':
      return ok({ kind: 'noop', reply: intent.message });
    case 'confirm':
      return confirmStaged(store, deps, key);
    case 'call':
      return callTool(store, deps, { agent, key, projectId: req.projectId, tool: intent.tool, args: intent.args, snapshot });
  }
}

async function confirmStaged(store: VoyageStore, deps: VoyageChatDeps, key: string): Promise<VoyageChatResult> {
  const staged = deps.pending.take(key);
  if (!staged) return ok({ kind: 'noop', reply: CONFIRM_NOTHING_REPLY });
  const result = await invokeCapability(store, {
    agentId: staged.agentId,
    capabilityId: staged.capabilityId,
    tool: staged.tool,
    args: staged.args,
    fetchImpl: deps.fetchImpl
  });
  return ok(outcomeReply(result));
}

async function callTool(
  store: VoyageStore,
  deps: VoyageChatDeps,
  input: { agent: AgentRecord; key: string; projectId: string; tool: string; args: Record<string, unknown>; snapshot: VoyageData }
): Promise<VoyageChatResult> {
  const { agent, args } = input;
  const found = pickTool(input.snapshot, agent, input.tool);
  if (!found) return ok({ kind: 'refused', reply: NO_CAPABILITY_REPLY });
  const { capability, tool } = found;

  if (tool.access === 'read') {
    const result = await invokeCapability(store, { agentId: agent.id, capabilityId: capability.id, tool: tool.name, args, fetchImpl: deps.fetchImpl });
    if (!result.allowed) return ok({ kind: 'refused', reply: result.reason });
    if (!result.ok) return ok({ kind: 'error', reply: UNREACHABLE_REPLY, status: result.status });
    return ok({ kind: 'read', reply: READ_REPLY, tool: tool.name, status: result.status, data: result.data });
  }

  const decision = store.checkAccess(
    { agentId: agent.id, capabilityId: capability.id, access: 'write', table: scopeOf(tool, args) },
    { simulate: true }
  );
  if (decision.allowed) {
    const pendingId = randomUUID();
    deps.pending.stage(input.key, { pendingId, agentId: agent.id, capabilityId: capability.id, tool: tool.name, args });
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

/** The enabled capabilities the agent holds that are reached over HTTP, in the order the agent lists them. */
function reachableCapabilities(snapshot: VoyageData, agent: AgentRecord): Capability[] {
  return agent.capabilityIds
    .map(id => snapshot.capabilities.find(item => item.id === id))
    .filter((item): item is Capability => item !== undefined && item.enabled && /^https?:\/\//.test(item.endpoint ?? ''));
}

function toolNamesOf(snapshot: VoyageData, agent: AgentRecord): ReadonlySet<string> {
  return new Set(reachableCapabilities(snapshot, agent).flatMap(cap => (cap.tools ?? []).map(tool => tool.name)));
}

/**
 * The first reachable capability that declares the tool. A write needs one that is not read-risk, so a read-risk
 * capability that declares a write tool is never used for one.
 */
function pickTool(snapshot: VoyageData, agent: AgentRecord, name: string): { capability: Capability; tool: CapabilityTool } | undefined {
  const holders = reachableCapabilities(snapshot, agent).flatMap(capability => {
    const tool = findTool(capability, name);
    return tool ? [{ capability, tool }] : [];
  });
  return holders.find(holder => holder.tool.access === 'read' || holder.capability.risk !== 'read');
}

function outcomeReply(result: InvokeCapabilityResult): ChatReply {
  if (!result.allowed) return { kind: 'refused', reply: result.reason };
  if (!result.ok) return { kind: 'error', reply: UNREACHABLE_REPLY, status: result.status };
  return { kind: 'executed', reply: DONE_REPLY, status: result.status, data: result.data };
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
