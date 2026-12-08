import { generateKeyPairSync, sign } from 'node:crypto';
import {
  manifestEnvelopeSchema,
  manifestPayloadSchema,
  type ManifestEnvelope,
  type ManifestPayload
} from './contracts.js';
import { canonicalJson } from './envelope.js';

// Private signing material. Only the separate verifier process imports this
// module. The worker, planner, builder and request boundary must not import it.
// The keypair is generated in memory for the verifier process and is never
// written to disk or logged.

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

export interface VerifierSigner {
  sign(payload: ManifestPayload): ManifestEnvelope;
}

export function createVerifierSigner(keypair: VerifierKeypair): VerifierSigner {
  return {
    sign(payload: ManifestPayload): ManifestEnvelope {
      const parsed = manifestPayloadSchema.parse(payload);
      const signature = sign(null, Buffer.from(canonicalJson(parsed)), keypair.privateKey).toString(
        'base64'
      );
      return manifestEnvelopeSchema.parse({ payload: parsed, signature });
    }
  };
}
