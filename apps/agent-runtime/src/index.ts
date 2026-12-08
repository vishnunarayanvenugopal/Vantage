// AR1A internal library surface. These exports are internal to the repository
// and do not add public kernel contracts or permissions.

export {
  JOB_STATES,
  ACTORS,
  clientRequestSchema,
  envelopeSchema,
  manifestPayloadSchema,
  manifestEnvelopeSchema,
  artifactSchema,
  type ClientRequest,
  type Envelope,
  type ManifestPayload,
  type ManifestEnvelope,
  type Artifact
} from './contracts.js';

export { canonicalJson, envelopeDigest, sha256 } from './envelope.js';

export {
  TRANSITIONS,
  TERMINAL_STATES,
  authorizeTransition,
  assertTransition,
  type Transition,
  type TransitionResult
} from './state-machine.js';

export {
  createJob,
  getJob,
  getJobById,
  getArtifact,
  getArtifactById,
  getEvents,
  getSlot,
  transitionJob,
  transitionToReviewReady,
  type TransitionJobResult,
  type ReviewReadyResult
} from './store.js';

export { claimSlot, heartbeat, releaseSlot, type ClaimResult } from './lease.js';

export { requestCancellation, observeCancellation, type CancellationResult } from './cancellation.js';

export { ToolRegistry, runTool, toolRegistrationDigest, type ToolRegistration } from './tools.js';

export { verifyManifest, keyId, manifestDigest, type ManifestBindings } from './manifest.js';

// Signer/key custody is intentionally not re-exported from the library barrel.
// Only the separate verifier process imports signer.ts directly.

export {
  SYNTHETIC_REQUEST,
  AR1A_POLICY,
  AR1A_VERIFIER_SUITE,
  MAX_EVIDENCE_LIFETIME_MS,
  syntheticToolRegistry,
  ar1aSourceDigest,
  ar1aPolicyDigest,
  ar1aVerifierSuiteDigest,
  ar1aEnvironmentDigest,
  planSyntheticJob,
  buildSyntheticArtifact,
  type SyntheticPlan,
  type SyntheticBuild
} from './synthetic.js';

export {
  VERIFIER_PROTOCOL_VERSION,
  VERIFIER_MAX_REQUEST_BYTES,
  verifierRequestSchema,
  verifierResponseSchema,
  parseVerifierRequest,
  type VerifierRequest,
  type VerifierResponse
} from './verifier-protocol.js';

export { spawnVerifier, VerifierError, type VerifierClient } from './verifier-client.js';

export { runWorkerOnce, type WorkerOptions, type WorkerResult, type WorkerOutcome } from './worker.js';

export { submitRequest, type SubmitResult } from './request.js';
