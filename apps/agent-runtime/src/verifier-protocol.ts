import { z } from 'zod';
import {
  digestSchema,
  envelopeSchema,
  manifestEnvelopeSchema
} from './contracts.js';
import { syntheticObservationSchema, syntheticPlanSchema } from './synthetic.js';

// Narrow, versioned IPC between the planner/builder worker and the separate
// verifier process. The worker may send evidence and claimed digests. It may not
// send a PASS result, a signature, a private key or a pre-authorized manifest.

export const VERIFIER_PROTOCOL_VERSION = 1;
export const VERIFIER_MAX_REQUEST_BYTES = 512 * 1024;

export const verifierRequestSchema = z.strictObject({
  protocolVersion: z.literal(VERIFIER_PROTOCOL_VERSION),
  requestId: z.string().uuid(),
  jobId: z.string().uuid(),
  envelope: envelopeSchema,
  plan: syntheticPlanSchema,
  artifact: z.unknown(),
  claimed: z.strictObject({
    envelopeDigest: digestSchema,
    sourceDigest: digestSchema,
    planDigest: digestSchema,
    artifactDigest: digestSchema,
    toolRegistrationDigest: digestSchema,
    policyDigest: digestSchema,
    verifierSuiteDigest: digestSchema,
    environmentDigest: digestSchema,
    observationDigest: digestSchema
  }),
  toolRegistration: z.strictObject({
    id: z.string().min(1),
    version: z.string().min(1),
    owner: z.string().min(1),
    digest: digestSchema
  }),
  policy: z.strictObject({
    version: z.string().min(1),
    digest: digestSchema
  }),
  verifierSuite: z.strictObject({
    version: z.string().min(1),
    digest: digestSchema
  }),
  environment: z.strictObject({
    runnerId: z.string().min(1).max(128),
    digest: digestSchema
  }),
  observation: syntheticObservationSchema,
  requestedExpiry: z.number().int().positive()
});

export type VerifierRequest = z.infer<typeof verifierRequestSchema>;

export const verifierReadySchema = z.strictObject({
  type: z.literal('ready'),
  protocolVersion: z.literal(VERIFIER_PROTOCOL_VERSION),
  publicKey: z.string().min(1),
  keyId: digestSchema,
  pid: z.number().int().positive()
});

export const verifierManifestResponseSchema = z.strictObject({
  type: z.literal('manifest'),
  protocolVersion: z.literal(VERIFIER_PROTOCOL_VERSION),
  requestId: z.string().uuid(),
  manifest: manifestEnvelopeSchema,
  publicKey: z.string().min(1),
  keyId: digestSchema,
  pid: z.number().int().positive()
});

export const verifierErrorResponseSchema = z.strictObject({
  type: z.literal('error'),
  protocolVersion: z.literal(VERIFIER_PROTOCOL_VERSION),
  requestId: z.string().uuid().nullable(),
  code: z.string().min(1),
  message: z.string().min(1)
});

export const verifierResponseSchema = z.discriminatedUnion('type', [
  verifierReadySchema,
  verifierManifestResponseSchema,
  verifierErrorResponseSchema
]);

export type VerifierResponse = z.infer<typeof verifierResponseSchema>;
export type VerifierReady = z.infer<typeof verifierReadySchema>;
export type VerifierManifestResponse = z.infer<typeof verifierManifestResponseSchema>;
export type VerifierErrorResponse = z.infer<typeof verifierErrorResponseSchema>;

export function parseVerifierRequest(value: unknown): VerifierRequest {
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > VERIFIER_MAX_REQUEST_BYTES) {
    throw new Error(`verifier request exceeds ${VERIFIER_MAX_REQUEST_BYTES} bytes`);
  }
  return verifierRequestSchema.parse(value);
}
