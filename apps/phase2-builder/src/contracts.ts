import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  descriptorSchema,
  descriptorRef,
  validateDescriptorSet,
  type LegoDescriptor
} from '../../../packages/lego-descriptors/src/index.js';

// Phase 2B/2C/2D internal contracts.
//
// These are bounded, application-internal task envelopes and evidence shapes.
// They do not add a kernel capability, permission or public route. The task
// kinds are separate strict schemas; the Food-only builder patch schema is not
// widened.

export const taskKinds = ['BUILD_UI_LEGO_V1', 'BUILD_BACKEND_LEGO_V1', 'BUILD_COMPOSITE_V1'] as const;
export type TaskKind = (typeof taskKinds)[number];

export const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/, 'expected sha256 digest');

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sort(value));
}

function sort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sort);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, sort(item)])
    );
  }
  return value;
}

export function sha256(value: unknown): string {
  return `sha256:${createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex')}`;
}

export const taskEnvelopeSchema = z
  .strictObject({
    envelopeVersion: z.literal(1),
    taskId: z.string().uuid(),
    kind: z.enum(taskKinds),
    requestedOutcome: z.string().min(3).max(300),
    acceptanceCriteria: z.array(z.string().min(3).max(200)).min(1).max(12),
    descriptorDraft: descriptorSchema,
    allowedPaths: z.array(z.string().min(1).max(200)).min(1).max(16),
    writableCandidatePaths: z.array(z.string().min(1).max(200)).min(1).max(16),
    readableContracts: z.array(z.string().min(1).max(120)).min(1).max(32),
    forbiddenPaths: z.array(z.string().min(1).max(200)).min(1).max(32),
    allowedTools: z.array(z.string().min(1).max(64)).max(16),
    commandBudget: z.number().int().positive().max(16),
    network: z.literal('denied'),
    secrets: z.literal('denied'),
    subprocesses: z.literal('denied'),
    digests: z.strictObject({
      artifact: digestSchema,
      source: digestSchema,
      plan: digestSchema,
      environment: digestSchema
    }),
    createdAt: z.string().datetime()
  })
  .superRefine((envelope, ctx) => {
    if (envelope.descriptorDraft.identity.kind !== kindToDescriptorKind(envelope.kind)) {
      ctx.addIssue({
        code: 'custom',
        path: ['descriptorDraft', 'identity', 'kind'],
        message: `descriptor kind must match task kind ${envelope.kind}`
      });
    }
    for (const path of envelope.writableCandidatePaths) {
      if (envelope.forbiddenPaths.some((forbidden) => path === forbidden || path.startsWith(`${forbidden}/`))) {
        ctx.addIssue({ code: 'custom', path: ['writableCandidatePaths'], message: `writable path ${path} is forbidden` });
      }
      if (!envelope.allowedPaths.some((allowed) => path === allowed || path.startsWith(`${allowed}/`))) {
        ctx.addIssue({ code: 'custom', path: ['writableCandidatePaths'], message: `writable path ${path} is outside allowedPaths` });
      }
    }
  });

export type TaskEnvelope = z.infer<typeof taskEnvelopeSchema>;

export function kindToDescriptorKind(kind: TaskKind): LegoDescriptor['identity']['kind'] {
  if (kind === 'BUILD_UI_LEGO_V1') return 'ui';
  if (kind === 'BUILD_BACKEND_LEGO_V1') return 'backend';
  return 'composite';
}

export const candidateFileSchema = z.strictObject({
  path: z.string().min(1).max(200),
  digest: digestSchema,
  content: z.string().max(200_000)
});

export const candidateFixtureSchema = z.strictObject({
  name: z.string().min(1).max(80),
  input: z.unknown(),
  expected: z.unknown()
});

export const candidateSchema = z.strictObject({
  candidateVersion: z.literal(1),
  kind: z.enum(taskKinds),
  descriptor: descriptorSchema,
  files: z.array(candidateFileSchema).min(1).max(16),
  fixtures: z.array(candidateFixtureSchema).max(16),
  artifactDigest: digestSchema
});

export type Candidate = z.infer<typeof candidateSchema>;
export type CandidateFile = z.infer<typeof candidateFileSchema>;

export function candidateDigest(candidate: Omit<Candidate, 'artifactDigest'>): string {
  return sha256({
    candidateVersion: candidate.candidateVersion,
    kind: candidate.kind,
    descriptor: candidate.descriptor,
    files: candidate.files.map((file) => ({ path: file.path, digest: file.digest })),
    fixtures: candidate.fixtures
  });
}

export function makeCandidateFile(path: string, content: string): CandidateFile {
  return { path, digest: sha256(content), content };
}

export const verificationCheckSchema = z.strictObject({
  id: z.string().min(1).max(80),
  passed: z.boolean(),
  detail: z.string().min(1).max(400)
});

export const verificationEvidenceSchema = z.strictObject({
  evidenceVersion: z.literal('phase2-evidence/v1'),
  taskId: z.string().uuid(),
  kind: z.enum(taskKinds),
  candidateDigest: digestSchema,
  descriptorDigest: digestSchema,
  checks: z.array(verificationCheckSchema).min(1).max(80),
  passed: z.boolean(),
  rejection: z.string().max(2000).nullable(),
  verifier: z.strictObject({
    pid: z.number().int().positive(),
    keyId: z.string().min(1),
    publicKey: z.string().min(1)
  }),
  verifiedAt: z.string().datetime(),
  expiresAt: z.string().datetime()
});

export type VerificationEvidence = z.infer<typeof verificationEvidenceSchema>;

export const signedEvidenceSchema = z.strictObject({
  evidence: verificationEvidenceSchema,
  signature: z.string().min(1),
  publicKey: z.string().min(1),
  keyId: z.string().min(1)
});

export type SignedEvidence = z.infer<typeof signedEvidenceSchema>;

export const verificationCheckSchemaExport = verificationCheckSchema;

export function evidenceDigest(evidence: VerificationEvidence): string {
  return sha256(evidence);
}

export const jobStates = ['QUEUED', 'BUILDING', 'VERIFYING', 'REVIEW_READY', 'REJECTED', 'CANCELLED', 'FAILED'] as const;
export type JobState = (typeof jobStates)[number];

export const buildJobSchema = z.strictObject({
  jobId: z.string().uuid(),
  workspace: z.string().min(1).max(80),
  owner: z.string().min(1).max(80),
  kind: z.enum(taskKinds),
  requestedOutcome: z.string().min(3).max(300),
  state: z.enum(jobStates),
  candidate: candidateSchema.nullable(),
  envelope: taskEnvelopeSchema.nullable(),
  evidence: signedEvidenceSchema.nullable(),
  failure: z.string().max(400).nullable(),
  workerId: z.string().min(1).max(80).nullable(),
  cancelRequested: z.boolean(),
  cancelReason: z.string().max(300).nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

export type BuildJob = z.infer<typeof buildJobSchema>;

export const trustedSessionSchema = z.strictObject({
  workspace: z.string().min(1).max(80),
  owner: z.string().min(1).max(80)
});
export type TrustedSession = z.infer<typeof trustedSessionSchema>;

export const descriptorRegistrySchema = z.array(descriptorSchema);
export type DescriptorRegistry = z.infer<typeof descriptorRegistrySchema>;

export function registryRefs(registry: readonly LegoDescriptor[]): string[] {
  return registry.map((descriptor) => descriptorRef(descriptor));
}

export function validateCandidateSet(candidate: Candidate, registry: readonly LegoDescriptor[], capabilities: readonly string[]): string[] {
  const errors: string[] = [];
  const descriptors = [...registry, candidate.descriptor];
  errors.push(...validateDescriptorSet(descriptors, capabilities));
  for (const file of candidate.files) {
    if (file.digest !== sha256(file.content)) errors.push(`file digest mismatch: ${file.path}`);
  }
  if (candidate.artifactDigest !== candidateDigest(candidate)) errors.push('candidate artifact digest mismatch');
  return errors;
}
