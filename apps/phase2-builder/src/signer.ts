import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { canonicalJson } from './contracts.js';
import {
  signedEvidenceSchema,
  verificationEvidenceSchema,
  type SignedEvidence,
  type VerificationEvidence
} from './contracts.js';

// Private signing material for the Phase 2 verifier. Only verifier-process.ts
// imports this module. The builder, planner and runtime must never import it.
// The keypair is generated in memory inside the verifier process and is never
// written to disk, logged or included in evidence.

export interface VerifierKeypair {
  publicKey: string;
  privateKey: string;
}

export function createVerifierKeypair(): VerifierKeypair {
  const key = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { format: 'pem', type: 'spki' },
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' }
  });
  return { publicKey: key.publicKey, privateKey: key.privateKey };
}

export function keyId(publicKey: string): string {
  let hash = 0;
  for (const character of publicKey) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) | 0;
  return `phase2-verifier-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function signEvidence(keypair: VerifierKeypair, evidence: VerificationEvidence): SignedEvidence {
  const parsed = verificationEvidenceSchema.parse(evidence);
  const signature = sign(null, Buffer.from(canonicalJson(parsed)), keypair.privateKey).toString('base64');
  return signedEvidenceSchema.parse({
    evidence: parsed,
    signature,
    publicKey: keypair.publicKey,
    keyId: keyId(keypair.publicKey)
  });
}

export function verifySignedEvidence(signed: SignedEvidence): { ok: boolean; reason: string } {
  const parsed = signedEvidenceSchema.safeParse(signed);
  if (!parsed.success) return { ok: false, reason: parsed.error.issues.map((issue) => issue.message).join('; ') };
  if (parsed.data.keyId !== keyId(parsed.data.publicKey)) return { ok: false, reason: 'key id does not match public key' };
  const valid = verify(
    null,
    Buffer.from(canonicalJson(parsed.data.evidence)),
    parsed.data.publicKey,
    Buffer.from(parsed.data.signature, 'base64')
  );
  return valid ? { ok: true, reason: 'signature valid' } : { ok: false, reason: 'signature invalid' };
}
