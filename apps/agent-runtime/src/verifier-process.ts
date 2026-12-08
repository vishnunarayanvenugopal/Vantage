import { createInterface } from 'node:readline';
import { createVerifierKeypair, createVerifierSigner } from './signer.js';
import { keyId, type ManifestBindings } from './manifest.js';
import { canonicalJson, sha256 } from './envelope.js';
import {
  MAX_EVIDENCE_LIFETIME_MS,
  SYNTHETIC_REQUEST,
  AR1A_POLICY,
  AR1A_VERIFIER_SUITE,
  ar1aEnvironmentDigest,
  ar1aPolicyDigest,
  ar1aVerifierSuiteDigest,
  planSyntheticJob,
  syntheticToolRegistry
} from './synthetic.js';
import { toolRegistrationDigest } from './tools.js';
import {
  VERIFIER_MAX_REQUEST_BYTES,
  VERIFIER_PROTOCOL_VERSION,
  parseVerifierRequest,
  type VerifierErrorResponse,
  type VerifierManifestResponse,
  type VerifierReady,
  type VerifierRequest,
  type VerifierResponse
} from './verifier-protocol.js';

// Separate local verifier process. It owns the ed25519 private key. The worker
// receives only its public key and signed manifests. The verifier recomputes
// every digest and validates the artifact before it signs. It never accepts a
// pre-authorized PASS result from the worker.

const keypair = createVerifierKeypair();
const signer = createVerifierSigner(keypair);
const publicKey = keypair.publicKey;
const id = keyId(publicKey);

function send(response: VerifierResponse): void {
  process.stdout.write(JSON.stringify(response) + '\n');
}

function error(requestId: string | null, code: string, message: string): VerifierErrorResponse {
  return {
    type: 'error',
    protocolVersion: VERIFIER_PROTOCOL_VERSION,
    requestId,
    code,
    message
  };
}

function verify(request: VerifierRequest): VerifierManifestResponse {
  const now = Date.now();
  if (request.requestedExpiry <= now) {
    throw new Error('requested expiry is not in the future');
  }
  if (request.requestedExpiry - now > MAX_EVIDENCE_LIFETIME_MS) {
    throw new Error('requested expiry exceeds the bounded evidence lifetime');
  }
  if (request.envelope.jobId !== request.jobId) {
    throw new Error('envelope jobId does not match request jobId');
  }
  if (request.envelope.request.trim() !== SYNTHETIC_REQUEST) {
    throw new Error('envelope request is not the bounded synthetic AR1A request');
  }
  const derivedPlan = planSyntheticJob(request.envelope);
  if (canonicalJson(derivedPlan) !== canonicalJson(request.plan)) {
    throw new Error('plan does not match the envelope-derived plan');
  }

  const registry = syntheticToolRegistry();
  const tool = registry.get(request.toolRegistration.id, request.toolRegistration.version);
  if (!tool) throw new Error('tool registration is not registered');
  if (tool.metadata.owner !== request.toolRegistration.owner) {
    throw new Error('tool registration owner mismatch');
  }
  if (tool.metadata.version !== request.toolRegistration.version) {
    throw new Error('tool registration version mismatch');
  }
  if (request.policy.version !== AR1A_POLICY.version) throw new Error('policy version mismatch');
  if (request.verifierSuite.version !== AR1A_VERIFIER_SUITE.version) {
    throw new Error('verifier suite version mismatch');
  }
  if (!tool.outputSchema.safeParse(request.artifact).success) {
    throw new Error('artifact does not match the registered output schema');
  }

  const envelopeDigestValue = sha256(canonicalJson(request.envelope));
  const sourceDigestValue = request.envelope.sourceDigest;
  const planDigestValue = sha256(canonicalJson(request.plan));
  const artifactDigestValue = sha256(canonicalJson(request.artifact));
  const toolDigestValue = toolRegistrationDigest(tool);
  const policyDigestValue = ar1aPolicyDigest();
  const suiteDigestValue = ar1aVerifierSuiteDigest();
  const environmentDigestValue = ar1aEnvironmentDigest(request.environment.runnerId);
  const observationDigestValue = sha256(canonicalJson(request.observation));
  const inputDigestValue = sha256(canonicalJson(request.plan.input));

  const checks: Array<[string, boolean]> = [
    ['claimed envelope digest', request.claimed.envelopeDigest === envelopeDigestValue],
    ['claimed source digest', request.claimed.sourceDigest === sourceDigestValue],
    ['claimed plan digest', request.claimed.planDigest === planDigestValue],
    ['claimed artifact digest', request.claimed.artifactDigest === artifactDigestValue],
    ['claimed tool registration digest', request.claimed.toolRegistrationDigest === toolDigestValue],
    ['claimed policy digest', request.claimed.policyDigest === policyDigestValue],
    ['claimed verifier suite digest', request.claimed.verifierSuiteDigest === suiteDigestValue],
    ['claimed environment digest', request.claimed.environmentDigest === environmentDigestValue],
    ['claimed observation digest', request.claimed.observationDigest === observationDigestValue],
    ['tool registration digest', request.toolRegistration.digest === toolDigestValue],
    ['policy digest', request.policy.digest === policyDigestValue],
    ['verifier suite digest', request.verifierSuite.digest === suiteDigestValue],
    ['environment digest', request.environment.digest === environmentDigestValue],
    ['observation plan', canonicalJson(request.observation.plan) === canonicalJson(request.plan)],
    ['observation input digest', request.observation.run.inputDigest === inputDigestValue],
    ['observation output digest', request.observation.run.outputDigest === artifactDigestValue],
    ['observation registration digest', request.observation.run.registrationDigest === toolDigestValue],
    ['artifact output schema', tool.outputSchema.safeParse(request.artifact).success]
  ];
  for (const [name, ok] of checks) {
    if (!ok) throw new Error(`verifier check failed: ${name}`);
  }

  const bindings: ManifestBindings = {
    envelopeDigest: envelopeDigestValue,
    sourceDigest: sourceDigestValue,
    planDigest: planDigestValue,
    artifactDigest: artifactDigestValue,
    toolRegistrationDigest: toolDigestValue,
    policyDigest: policyDigestValue,
    verifierSuiteDigest: suiteDigestValue,
    environmentDigest: environmentDigestValue,
    observationDigest: observationDigestValue
  };
  const manifest = signer.sign({
    manifestVersion: 1,
    jobId: request.jobId,
    ...bindings,
    result: 'PASS',
    synthetic: true,
    scope: 'local-synthetic',
    publication: 'absent',
    createdAt: now,
    expiresAt: request.requestedExpiry,
    runnerId: request.environment.runnerId
  });

  return {
    type: 'manifest',
    protocolVersion: VERIFIER_PROTOCOL_VERSION,
    requestId: request.requestId,
    manifest,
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
  try {
    const value = JSON.parse(line) as unknown;
    if (value && typeof value === 'object' && 'requestId' in value && typeof value.requestId === 'string') {
      requestId = value.requestId;
    }
    const request = parseVerifierRequest(value);
    send(verify(request));
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : 'verifier failure';
    send(error(requestId, 'verification-failed', message));
  }
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
