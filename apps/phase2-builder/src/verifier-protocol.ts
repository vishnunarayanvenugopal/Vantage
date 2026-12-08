import { z } from 'zod';
import { taskEnvelopeSchema } from './contracts.js';

export const VERIFIER_PROTOCOL_VERSION = 1 as const;
export const VERIFIER_MAX_REQUEST_BYTES = 1_000_000;
export const MAX_EVIDENCE_LIFETIME_MS = 60 * 60 * 1000;

export const verifierRequestSchema = z.strictObject({
  protocolVersion: z.literal(VERIFIER_PROTOCOL_VERSION),
  requestId: z.string().min(1).max(120),
  requestedExpiry: z.number().int().positive(),
  envelope: taskEnvelopeSchema,
  candidate: z.unknown()
});

export type VerifierRequest = z.infer<typeof verifierRequestSchema>;

export const verifierReadySchema = z.strictObject({
  type: z.literal('ready'),
  protocolVersion: z.literal(VERIFIER_PROTOCOL_VERSION),
  publicKey: z.string().min(1),
  keyId: z.string().min(1),
  pid: z.number().int().positive()
});

export const verifierEvidenceResponseSchema = z.strictObject({
  type: z.literal('evidence'),
  protocolVersion: z.literal(VERIFIER_PROTOCOL_VERSION),
  requestId: z.string().min(1),
  signedEvidence: z.unknown(),
  publicKey: z.string().min(1),
  keyId: z.string().min(1),
  pid: z.number().int().positive()
});

export const verifierErrorResponseSchema = z.strictObject({
  type: z.literal('error'),
  protocolVersion: z.literal(VERIFIER_PROTOCOL_VERSION),
  requestId: z.string().nullable(),
  code: z.string().min(1),
  message: z.string().min(1)
});

export type VerifierReady = z.infer<typeof verifierReadySchema>;
export type VerifierEvidenceResponse = z.infer<typeof verifierEvidenceResponseSchema>;
export type VerifierErrorResponse = z.infer<typeof verifierErrorResponseSchema>;
export type VerifierResponse = VerifierReady | VerifierEvidenceResponse | VerifierErrorResponse;

export function parseVerifierRequest(value: unknown): VerifierRequest {
  return verifierRequestSchema.parse(value);
}

export function parseVerifierResponse(value: unknown): VerifierResponse {
  if (typeof value === 'object' && value !== null && 'type' in value) {
    const type = (value as { type?: unknown }).type;
    if (type === 'ready') return verifierReadySchema.parse(value);
    if (type === 'evidence') return verifierEvidenceResponseSchema.parse(value);
    if (type === 'error') return verifierErrorResponseSchema.parse(value);
  }
  throw new Error('unrecognised verifier response');
}
