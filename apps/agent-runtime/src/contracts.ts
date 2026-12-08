import { z } from 'zod';

// AR1A internal contracts. These are internal schemas, not public kernel
// contracts. They do not add capabilities, permissions or routes.

export const JOB_STATES = [
  'RECEIVED',
  'QUEUED',
  'PLANNING',
  'BUILDING',
  'VERIFYING',
  'REVIEW_READY',
  'CLARIFY',
  'NEEDS_REVIEW',
  'FAILED',
  'CANCELLED'
] as const;

export const jobStatusSchema = z.enum(JOB_STATES);
export type JobStatus = (typeof JOB_STATES)[number];

export const ACTORS = [
  'request',
  'planner',
  'builder',
  'verifier',
  'finalizer',
  'owner',
  'recovery'
] as const;

export const actorSchema = z.enum(ACTORS);
export type Actor = (typeof ACTORS)[number];

export const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/, 'expected sha256 digest');

export const isoDateTimeSchema = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'expected ISO timestamp');

// The only fields a client may supply. Strict object rejects identity, status,
// actor, workspace, owner, allowedCapabilities, budget, approval and evidence.
export const clientRequestSchema = z.strictObject({
  request: z.string().trim().min(3).max(300),
  idempotencyKey: z.string().uuid()
});
export type ClientRequest = z.infer<typeof clientRequestSchema>;

// The server-derived envelope. The server fills every field except the request
// and idempotency key. The client never constructs this object directly.
export const envelopeSchema = z.strictObject({
  envelopeVersion: z.literal(1),
  jobId: z.string().uuid(),
  workspace: z.string().min(1).max(64),
  owner: z.string().min(1).max(64),
  request: z.string().min(3).max(300),
  idempotencyKey: z.string().uuid(),
  requestDigest: digestSchema,
  sourceDigest: digestSchema,
  createdAt: isoDateTimeSchema
});
export type Envelope = z.infer<typeof envelopeSchema>;

export const jobSchema = z.strictObject({
  id: z.string().uuid(),
  workspace: z.string().min(1),
  owner: z.string().min(1),
  idempotencyKey: z.string().uuid(),
  request: z.string().min(3),
  requestDigest: digestSchema,
  sourceDigest: digestSchema,
  envelope: envelopeSchema,
  kind: z.string().min(1),
  status: jobStatusSchema,
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema
});
export type Job = z.infer<typeof jobSchema>;

export const eventSchema = z.strictObject({
  revision: z.number().int().positive(),
  jobId: z.string().uuid(),
  status: jobStatusSchema,
  actor: actorSchema,
  message: z.string().min(1),
  detail: z.record(z.string(), z.unknown()).nullable(),
  createdAt: isoDateTimeSchema
});
export type JobEvent = z.infer<typeof eventSchema>;

export const stepSchema = z.strictObject({
  revision: z.number().int().positive(),
  jobId: z.string().uuid(),
  stage: z.enum(['PLANNING', 'BUILDING', 'VERIFYING']),
  status: z.enum(['STARTED', 'COMPLETED', 'FAILED']),
  detail: z.record(z.string(), z.unknown()).nullable(),
  createdAt: isoDateTimeSchema
});
export type JobStep = z.infer<typeof stepSchema>;

export const cancellationSchema = z.strictObject({
  jobId: z.string().uuid(),
  workspace: z.string().min(1),
  owner: z.string().min(1),
  reason: z.string().min(1).max(300),
  createdAt: isoDateTimeSchema
});
export type Cancellation = z.infer<typeof cancellationSchema>;

export const manifestPayloadSchema = z.strictObject({
  manifestVersion: z.literal(1),
  jobId: z.string().uuid(),
  envelopeDigest: digestSchema,
  sourceDigest: digestSchema,
  planDigest: digestSchema,
  artifactDigest: digestSchema,
  toolRegistrationDigest: digestSchema,
  policyDigest: digestSchema,
  verifierSuiteDigest: digestSchema,
  environmentDigest: digestSchema,
  observationDigest: digestSchema,
  result: z.literal('PASS'),
  synthetic: z.literal(true),
  scope: z.literal('local-synthetic'),
  publication: z.literal('absent'),
  createdAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  runnerId: z.string().min(1).max(128)
});
export type ManifestPayload = z.infer<typeof manifestPayloadSchema>;

export const manifestEnvelopeSchema = z.strictObject({
  payload: manifestPayloadSchema,
  signature: z.string().min(1)
});
export type ManifestEnvelope = z.infer<typeof manifestEnvelopeSchema>;

export const artifactSchema = z.strictObject({
  id: z.string().uuid(),
  jobId: z.string().uuid(),
  workspace: z.string().min(1),
  owner: z.string().min(1),
  artifactDigest: digestSchema,
  manifest: manifestEnvelopeSchema,
  manifestDigest: digestSchema,
  output: z.unknown(),
  observation: z.unknown(),
  publicationState: z.literal('absent'),
  createdAt: isoDateTimeSchema
});
export type Artifact = z.infer<typeof artifactSchema>;

export const slotSchema = z.strictObject({
  slot: z.literal('global'),
  activeJobId: z.string().uuid().nullable(),
  leaseOwner: z.string().min(1).nullable(),
  leaseExpiresAt: isoDateTimeSchema.nullable(),
  heartbeatAt: isoDateTimeSchema.nullable(),
  revision: z.number().int().nonnegative()
});
export type Slot = z.infer<typeof slotSchema>;

// Tool registration. The schemas are runtime Zod validators and are not part of
// the serializable metadata digest. The metadata digest binds the declarations.
export const toolMetadataSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9.-]*$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  owner: z.string().min(1),
  allowedCapabilities: z.array(z.string().min(1)),
  policyGrants: z.array(z.string().min(1)),
  networkEgress: z.array(z.string().min(1)),
  secrets: z.array(z.string().min(1)),
  subprocess: z.boolean(),
  maxExecutionMs: z.number().int().positive().max(60_000),
  idempotency: z.enum(['pure', 'idempotent', 'at-most-once']),
  budget: z.number().int().positive(),
  evidenceObligations: z.array(z.string().min(1))
});
export type ToolMetadata = z.infer<typeof toolMetadataSchema>;

export const TOOL_METADATA_VERSION = 1 as const;
