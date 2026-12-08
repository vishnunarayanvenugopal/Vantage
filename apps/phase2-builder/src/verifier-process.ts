import { createInterface } from 'node:readline';
import { candidateSchema } from './contracts.js';
import { createVerifierKeypair, keyId, signEvidence } from './signer.js';
import { evidenceFor, verifyCandidateAsync } from './verifier.js';
import { authorizedReads, descriptorRegistry, knownCapabilities } from './registry.js';
import {
  MAX_EVIDENCE_LIFETIME_MS,
  VERIFIER_MAX_REQUEST_BYTES,
  VERIFIER_PROTOCOL_VERSION,
  parseVerifierRequest,
  type VerifierErrorResponse,
  type VerifierEvidenceResponse,
  type VerifierReady,
  type VerifierRequest,
  type VerifierResponse
} from './verifier-protocol.js';

// Separate local verifier process. It owns the ed25519 private key. The builder
// receives only signed evidence and the public key. The verifier recomputes
// candidate digests, runs the independent golden checks and signs the result. It
// never accepts a builder-supplied PASS verdict.

const keypair = createVerifierKeypair();
const publicKey = keypair.publicKey;
const id = keyId(publicKey);
const registry = descriptorRegistry();
const reads = authorizedReads();
const capabilities = knownCapabilities();

function send(response: VerifierResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function error(requestId: string | null, code: string, message: string): VerifierErrorResponse {
  return { type: 'error', protocolVersion: VERIFIER_PROTOCOL_VERSION, requestId, code, message };
}

async function verify(request: VerifierRequest): Promise<VerifierEvidenceResponse> {
  const now = Date.now();
  if (request.requestedExpiry <= now) throw new Error('requested expiry is not in the future');
  if (request.requestedExpiry - now > MAX_EVIDENCE_LIFETIME_MS) {
    throw new Error('requested expiry exceeds the bounded evidence lifetime');
  }
  const result = await verifyCandidateAsync(request.candidate, {
    envelope: request.envelope,
    registry,
    authorizedReads: reads,
    capabilities
  });
  const candidate = candidateSchema.parse(request.candidate);
  const evidence = evidenceFor(request.envelope, candidate, result, {
    pid: process.pid,
    keyId: id,
    publicKey
  });
  const signedEvidence = signEvidence(keypair, evidence);
  return {
    type: 'evidence',
    protocolVersion: VERIFIER_PROTOCOL_VERSION,
    requestId: request.requestId,
    signedEvidence,
    publicKey,
    keyId: id,
    pid: process.pid
  };
}

const ready: VerifierReady = {
  type: 'ready',
  protocolVersion: VERIFIER_PROTOCOL_VERSION,
  publicKey,
  keyId: id,
  pid: process.pid
};
send(ready);

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.length > VERIFIER_MAX_REQUEST_BYTES) {
    send(error(null, 'request-too-large', `request exceeds ${VERIFIER_MAX_REQUEST_BYTES} bytes`));
    return;
  }
  let requestId: string | null = null;
  void (async () => {
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === 'object' && value !== null && 'requestId' in value && typeof value.requestId === 'string') {
        requestId = value.requestId;
      }
      const request = parseVerifierRequest(value);
      send(await verify(request));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'verifier failure';
      send(error(requestId, 'verification-failed', message));
    }
  })();
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
