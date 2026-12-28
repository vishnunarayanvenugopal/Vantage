import { z } from 'zod';

/**
 * Voyage contracts: pure shapes only. No product words, no subject words, no behaviour.
 * Code knows shapes. Data knows subjects: a capability's name, a path, a table name and a
 * criterion's values are stored data that a person approved, never constants in this file.
 */

const NonEmpty = z.string().min(1);
const Timestamp = z.iso.datetime();
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const CapabilityKind = z.enum(['builtin_tool', 'mcp_server', 'mcp_tool', 'command', 'local_daemon']);
export type CapabilityKind = z.infer<typeof CapabilityKind>;

export const CapabilityRisk = z.enum(['read', 'write', 'external', 'destructive']);
export type CapabilityRisk = z.infer<typeof CapabilityRisk>;

export const CapabilityStatus = z.enum(['online', 'offline', 'degraded']);
export type CapabilityStatus = z.infer<typeof CapabilityStatus>;

export const SandboxMode = z.enum(['read_only', 'read_write']);
export type SandboxMode = z.infer<typeof SandboxMode>;

/** Who acts on a Work. Used by the state machine, the agent profile and the audit log. */
export const ActorKind = z.enum(['orchestrator', 'runner', 'verifier', 'reviewer', 'human', 'finalizer']);
export type ActorKind = z.infer<typeof ActorKind>;

/**
 * One tool a capability declares: a name, an HTTP method, a route under the capability's endpoint, and whether it
 * reads or writes. `scopeArg` names the argument whose value the policy checks against a grant's table allow list.
 * The names, routes and scopes are stored data. The gateway and the client read them and know none of them.
 */
export const CapabilityToolSchema = z.strictObject({
  name: z.string().min(1).max(120),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  route: z.string().min(1).max(200),
  access: z.enum(['read', 'write']),
  scopeArg: z.string().min(1).max(80).optional()
});
export type CapabilityTool = z.infer<typeof CapabilityToolSchema>;

export const Capability = z.strictObject({
  id: NonEmpty,
  version: NonEmpty,
  name: NonEmpty,
  kind: CapabilityKind,
  risk: CapabilityRisk,
  description: z.string(),
  enabled: z.boolean(),
  status: CapabilityStatus,
  endpoint: z.string().optional(),
  lastHeartbeatAt: Timestamp.optional(),
  heartbeatTtlSec: z.int().min(0).optional(),
  /** Names of secrets this capability needs. Values are never stored here. */
  secretKeys: z.array(NonEmpty),
  config: z.record(z.string(), z.string()),
  /** The tools this capability offers, declared as data. A tool not listed here cannot be invoked. */
  tools: z.array(CapabilityToolSchema).optional()
});
export type Capability = z.infer<typeof Capability>;

export const Constraint = z.strictObject({
  allowPaths: z.array(NonEmpty).optional(),
  denyPaths: z.array(NonEmpty).optional(),
  allowTables: z.array(NonEmpty).optional(),
  maxUses: z.int().min(0).optional(),
  ttlSec: z.int().min(0).optional()
});
export type Constraint = z.infer<typeof Constraint>;

export const CapabilityPool = z.strictObject({
  id: NonEmpty,
  scope: z.enum(['team', 'project']),
  entries: z.array(z.strictObject({
    capabilityId: NonEmpty,
    ceiling: Constraint
  }))
});
export type CapabilityPool = z.infer<typeof CapabilityPool>;

export const Team = z.strictObject({
  id: NonEmpty,
  name: NonEmpty,
  createdAt: Timestamp
});
export type Team = z.infer<typeof Team>;

export const Project = z.strictObject({
  id: NonEmpty,
  teamId: NonEmpty,
  name: NonEmpty,
  createdAt: Timestamp
});
export type Project = z.infer<typeof Project>;

/** A check that decides whether a Work is done. Each kind is a shape; the values are stored per Work. */
export const DoneCriterion = z.discriminatedUnion('kind', [
  z.strictObject({
    id: NonEmpty,
    kind: z.literal('command_exit'),
    command: NonEmpty,
    expectExit: z.int()
  }),
  z.strictObject({
    id: NonEmpty,
    kind: z.literal('structured_verdict'),
    verdictKey: NonEmpty,
    expected: NonEmpty
  }),
  z.strictObject({
    id: NonEmpty,
    kind: z.literal('metric_threshold'),
    metric: NonEmpty,
    comparator: z.enum(['>=', '<=', '==']),
    target: z.number()
  }),
  z.strictObject({
    id: NonEmpty,
    kind: z.literal('diff_scope'),
    allowPaths: z.array(NonEmpty).min(1),
    denyPaths: z.array(NonEmpty).optional()
  }),
  z.strictObject({
    id: NonEmpty,
    kind: z.literal('artifact_exists'),
    path: NonEmpty
  })
]);
export type DoneCriterion = z.infer<typeof DoneCriterion>;

export const LoopPolicy = z.strictObject({
  maxLoops: z.int().min(0),
  kickOnFailure: z.boolean(),
  requireReviewerApproval: z.boolean()
});
export type LoopPolicy = z.infer<typeof LoopPolicy>;

export const LoopState = z.enum([
  'QUEUED',
  'RUNNING',
  'VERIFYING',
  'REVIEWING',
  'NEEDS_ESCALATION',
  'KICKED_BACK',
  'ACHIEVED',
  'HALTED'
]);
export type LoopState = z.infer<typeof LoopState>;

export const WorkStep = z.strictObject({
  id: NonEmpty,
  order: z.int().min(0),
  title: NonEmpty,
  capabilityIds: z.array(NonEmpty)
});
export type WorkStep = z.infer<typeof WorkStep>;

export const Work = z.strictObject({
  id: NonEmpty,
  projectId: NonEmpty,
  title: NonEmpty,
  state: LoopState,
  loopPolicy: LoopPolicy,
  /** Number of kick-backs that have been re-run so far. */
  loopCount: z.int().min(0),
  criteria: z.array(DoneCriterion),
  steps: z.array(WorkStep),
  createdAt: Timestamp
});
export type Work = z.infer<typeof Work>;

export const AgentProfile = z.strictObject({
  id: NonEmpty,
  projectId: NonEmpty,
  name: NonEmpty,
  actor: ActorKind,
  capabilityIds: z.array(NonEmpty)
});
export type AgentProfile = z.infer<typeof AgentProfile>;

/** One capability inside a compiled grant. `risk` is copied from the capability record at issue time. */
export const SandboxGrantEntry = z.strictObject({
  capabilityId: NonEmpty,
  risk: CapabilityRisk,
  constraint: Constraint,
  uses: z.int().min(0)
});
export type SandboxGrantEntry = z.infer<typeof SandboxGrantEntry>;

export const SandboxGrant = z.strictObject({
  id: NonEmpty,
  workId: NonEmpty,
  sandboxMode: SandboxMode,
  issuedAt: Timestamp,
  entries: z.array(SandboxGrantEntry)
});
export type SandboxGrant = z.infer<typeof SandboxGrant>;

export const EscalationRequest = z.strictObject({
  id: NonEmpty,
  workId: NonEmpty,
  raisedBy: ActorKind,
  reason: NonEmpty,
  status: z.enum(['open', 'approved', 'denied']),
  raisedAt: Timestamp,
  decidedBy: ActorKind.optional(),
  decidedAt: Timestamp.optional()
});
export type EscalationRequest = z.infer<typeof EscalationRequest>;

/**
 * One link in the hash chain. `hash` is sha256 of the canonical JSON of every other field,
 * and `prevHash` is the hash of the entry before it (64 zeros for the first entry).
 */
export const AuditEvent = z.strictObject({
  index: z.int().min(0),
  at: Timestamp,
  actor: ActorKind,
  action: NonEmpty,
  workId: NonEmpty.optional(),
  payload: z.record(z.string(), z.unknown()),
  prevHash: Sha256Hex,
  hash: Sha256Hex
});
export type AuditEvent = z.infer<typeof AuditEvent>;
