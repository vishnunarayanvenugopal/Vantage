import { verify } from 'node:crypto';
import { canonicalJson, signedEvidenceSchema, type SignedEvidence } from './contracts.js';

// Trusted verifier identity. The trusted key is configured by the runtime and
// finalizer, never read from the signed object. The signed object may carry its
// own key for transport/debugging, but trust is decided by comparison with the
// pinned identity first.

export interface TrustedVerifierKey {
  keyId: string;
  publicKey: string;
}

export type VerificationReason =
  | 'OK'
  | 'MALFORMED_EVIDENCE'
  | 'UNTRUSTED_VERIFIER_KEY'
  | 'INVALID_SIGNATURE';

export interface VerificationOutcome {
  ok: boolean;
  reason: VerificationReason;
}

// Deliberately unsafe verification used only to reproduce defect D1. It trusts
// whatever key is embedded in the signed object. It must never be used by the
// corrected runtime or finalizer.
export function verifySignedEvidenceUnpinned(signed: unknown): VerificationOutcome {
  const parsed = signedEvidenceSchema.safeParse(signed);
  if (!parsed.success) return { ok: false, reason: 'MALFORMED_EVIDENCE' };
  const valid = verify(
    null,
    Buffer.from(canonicalJson(parsed.data.evidence)),
    parsed.data.publicKey,
    Buffer.from(parsed.data.signature, 'base64')
  );
  return valid ? { ok: true, reason: 'OK' } : { ok: false, reason: 'INVALID_SIGNATURE' };
}

// Corrected verification. The key ID and public key must match the pinned
// trusted identity before the signature is even checked. A valid signature from
// a substituted attacker key is rejected as UNTRUSTED_VERIFIER_KEY.
export function verifySignedEvidencePinned(signed: unknown, trusted: TrustedVerifierKey): VerificationOutcome {
  const parsed = signedEvidenceSchema.safeParse(signed);
  if (!parsed.success) return { ok: false, reason: 'MALFORMED_EVIDENCE' };
  const data: SignedEvidence = parsed.data;
  if (data.keyId !== trusted.keyId) return { ok: false, reason: 'UNTRUSTED_VERIFIER_KEY' };
  if (data.publicKey !== trusted.publicKey) return { ok: false, reason: 'UNTRUSTED_VERIFIER_KEY' };
  const valid = verify(
    null,
    Buffer.from(canonicalJson(data.evidence)),
    data.publicKey,
    Buffer.from(data.signature, 'base64')
  );
  return valid ? { ok: true, reason: 'OK' } : { ok: false, reason: 'INVALID_SIGNATURE' };
}
