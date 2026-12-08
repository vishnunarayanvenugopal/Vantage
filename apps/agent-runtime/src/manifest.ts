import { verify } from 'node:crypto';
import { canonicalJson, sha256 } from './envelope.js';
import {
  manifestEnvelopeSchema,
  type ManifestEnvelope,
  type ManifestPayload
} from './contracts.js';

// Manifest verification only. The worker imports this module to verify signed
// evidence. Private-key creation and signing live in signer.ts and are imported
// only by the separate verifier process. A manifest binds the job, envelope,
// source, plan, artifact, tool registration, policy, verifier suite, environment
// and observation. Any field change fails verification.

export interface ManifestBindings {
  envelopeDigest: string;
  sourceDigest: string;
  planDigest: string;
  artifactDigest: string;
  toolRegistrationDigest: string;
  policyDigest: string;
  verifierSuiteDigest: string;
  environmentDigest: string;
  observationDigest: string;
}

export interface ManifestVerification {
  ok: boolean;
  reason?: string;
  payload?: ManifestPayload;
}

export function keyId(publicKey: string): string {
  return sha256(publicKey);
}

export function verifyManifest(
  envelope: ManifestEnvelope,
  publicKey: string,
  expected: ManifestBindings,
  jobId: string,
  now = Date.now()
): ManifestVerification {
  const parsed = manifestEnvelopeSchema.parse(envelope);
  const signatureValid = verify(
    null,
    Buffer.from(canonicalJson(parsed.payload)),
    publicKey,
    Buffer.from(parsed.signature, 'base64')
  );
  if (!signatureValid) return { ok: false, reason: 'signature verification failed' };
  if (parsed.payload.jobId !== jobId) return { ok: false, reason: 'binding mismatch: jobId' };
  const bindings: Array<[keyof ManifestBindings, string]> = [
    ['envelopeDigest', expected.envelopeDigest],
    ['sourceDigest', expected.sourceDigest],
    ['planDigest', expected.planDigest],
    ['artifactDigest', expected.artifactDigest],
    ['toolRegistrationDigest', expected.toolRegistrationDigest],
    ['policyDigest', expected.policyDigest],
    ['verifierSuiteDigest', expected.verifierSuiteDigest],
    ['environmentDigest', expected.environmentDigest],
    ['observationDigest', expected.observationDigest]
  ];
  for (const [field, value] of bindings) {
    if (parsed.payload[field] !== value) return { ok: false, reason: `binding mismatch: ${field}` };
  }
  if (parsed.payload.result !== 'PASS') return { ok: false, reason: 'manifest result is not PASS' };
  if (parsed.payload.synthetic !== true) return { ok: false, reason: 'manifest is not synthetic' };
  if (parsed.payload.scope !== 'local-synthetic') {
    return { ok: false, reason: 'manifest scope is not local-synthetic' };
  }
  if (parsed.payload.publication !== 'absent') {
    return { ok: false, reason: 'manifest publication is not absent' };
  }
  if (parsed.payload.createdAt > now) return { ok: false, reason: 'manifest creation is in the future' };
  if (parsed.payload.expiresAt <= now) return { ok: false, reason: 'manifest expired' };
  if (parsed.payload.expiresAt - parsed.payload.createdAt > 300_000) {
    return { ok: false, reason: 'manifest lifetime exceeds the bounded limit' };
  }
  return { ok: true, payload: parsed.payload };
}

export function manifestDigest(envelope: ManifestEnvelope): string {
  return sha256(canonicalJson(manifestEnvelopeSchema.parse(envelope)));
}
