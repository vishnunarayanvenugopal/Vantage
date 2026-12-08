import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Artifact, Job } from './contracts.js';
import { canonicalJson, envelopeDigest, sha256 } from './envelope.js';
import { getJobById, recordArtifact, recordStep, transitionJob } from './store.js';
import { claimSlot, heartbeat, releaseSlot } from './lease.js';
import { observeCancellation } from './cancellation.js';
import type { ToolRegistry } from './tools.js';
import { toolRegistrationDigest } from './tools.js';
import {
  AR1A_POLICY,
  AR1A_VERIFIER_SUITE,
  ar1aEnvironmentDigest,
  ar1aPolicyDigest,
  ar1aVerifierSuiteDigest,
  buildSyntheticArtifact,
  planSyntheticJob
} from './synthetic.js';
import type { VerifierClient } from './verifier-client.js';
import type { VerifierRequest } from './verifier-protocol.js';
import { isTerminal } from './state-machine.js';

// The worker never holds a signing key. It plans and builds, sends a bounded
// candidate request to the separate verifier process, stores the returned
// signed manifest and leaves the job in VERIFYING. The dedicated finalizer
// transaction is the only authority that can move the job to REVIEW_READY.

export interface WorkerOptions {
  pool: Pool;
  workerId: string;
  leaseMs: number;
  heartbeatMs: number;
  registry: ToolRegistry;
  verifier: VerifierClient;
  evidenceLifetimeMs?: number;
  stopAfterStage?: 'PLANNING' | 'BUILDING' | 'VERIFYING';
  onStage?: (stage: 'PLANNING' | 'BUILDING' | 'VERIFYING') => Promise<void> | void;
}

export type WorkerOutcome = 'REVIEW_PENDING' | 'FAILED' | 'CANCELLED' | 'IDLE' | 'BUSY';

export interface WorkerResult {
  jobId: string | null;
  outcome: WorkerOutcome;
  message: string;
  artifactId?: string;
  manifestDigest?: string;
  verifierPublicKey?: string;
  verifierKeyId?: string;
  recovered?: string[];
  cancelled?: string[];
}

async function failJob(pool: Pool, jobId: string, reason: string): Promise<void> {
  const job = await getJobById(pool, jobId);
  if (!job || isTerminal(job.status)) return;
  const actor = job.status === 'PLANNING' ? 'planner' : job.status === 'BUILDING' ? 'builder' : 'verifier';
  await transitionJob(pool, jobId, job.status, 'FAILED', actor, reason).catch(() => undefined);
  await recordStep(
    pool,
    jobId,
    job.status === 'PLANNING' ? 'PLANNING' : job.status === 'BUILDING' ? 'BUILDING' : 'VERIFYING',
    'FAILED',
    { reason }
  ).catch(() => undefined);
}

async function processJob(options: WorkerOptions, job: Job): Promise<WorkerResult> {
  const { pool, registry, workerId, verifier } = options;
  const evidenceLifetimeMs = options.evidenceLifetimeMs ?? 60_000;

  const cancelQueued = await observeCancellation(pool, job.id, 'planner');
  if (cancelQueued.cancelled) {
    return { jobId: job.id, outcome: 'CANCELLED', message: cancelQueued.reason };
  }
  const planning = await transitionJob(pool, job.id, 'QUEUED', 'PLANNING', 'planner', 'worker claimed queued job');
  if (!planning.ok) {
    return { jobId: job.id, outcome: 'FAILED', message: planning.reason ?? 'QUEUED -> PLANNING failed' };
  }
  if (!planning.job) {
    return { jobId: job.id, outcome: 'FAILED', message: 'QUEUED -> PLANNING returned no job' };
  }
  await recordStep(pool, job.id, 'PLANNING', 'STARTED', { workerId });
  await options.onStage?.('PLANNING');
  const plan = planSyntheticJob(planning.job.envelope);
  await recordStep(pool, job.id, 'PLANNING', 'COMPLETED', { workerId });
  if (options.stopAfterStage === 'PLANNING') {
    throw new Error('stopped after PLANNING');
  }

  const cancelPlanning = await observeCancellation(pool, job.id, 'planner');
  if (cancelPlanning.cancelled) {
    return { jobId: job.id, outcome: 'CANCELLED', message: cancelPlanning.reason };
  }
  const building = await transitionJob(pool, job.id, 'PLANNING', 'BUILDING', 'planner', 'plan accepted');
  if (!building.ok) {
    return { jobId: job.id, outcome: 'FAILED', message: building.reason ?? 'PLANNING -> BUILDING failed' };
  }
  await recordStep(pool, job.id, 'BUILDING', 'STARTED', { workerId });
  await options.onStage?.('BUILDING');
  const cancelBuilding = await observeCancellation(pool, job.id, 'builder');
  if (cancelBuilding.cancelled) {
    return { jobId: job.id, outcome: 'CANCELLED', message: cancelBuilding.reason };
  }
  const build = await buildSyntheticArtifact(plan, registry);
  await recordStep(pool, job.id, 'BUILDING', 'COMPLETED', {
    workerId,
    outputDigest: build.run.outputDigest
  });
  if (options.stopAfterStage === 'BUILDING') {
    throw new Error('stopped after BUILDING');
  }

  const verifying = await transitionJob(pool, job.id, 'BUILDING', 'VERIFYING', 'builder', 'candidate built');
  if (!verifying.ok) {
    return { jobId: job.id, outcome: 'FAILED', message: verifying.reason ?? 'BUILDING -> VERIFYING failed' };
  }
  if (!verifying.job) {
    return { jobId: job.id, outcome: 'FAILED', message: 'BUILDING -> VERIFYING returned no job' };
  }
  await recordStep(pool, job.id, 'VERIFYING', 'STARTED', { workerId });
  await options.onStage?.('VERIFYING');
  const cancelVerifying = await observeCancellation(pool, job.id, 'verifier');
  if (cancelVerifying.cancelled) {
    return { jobId: job.id, outcome: 'CANCELLED', message: cancelVerifying.reason };
  }
  if (options.stopAfterStage === 'VERIFYING') {
    throw new Error('stopped after VERIFYING');
  }

  const observation = {
    plan,
    run: {
      inputDigest: build.run.inputDigest,
      outputDigest: build.run.outputDigest,
      registrationDigest: build.run.registrationDigest,
      durationMs: build.run.durationMs
    }
  };
  const tool = registry.get(plan.toolId, plan.toolVersion);
  if (!tool) throw new Error(`tool not registered: ${plan.toolId}@${plan.toolVersion}`);
  const toolRegistration = {
    id: tool.metadata.id,
    version: tool.metadata.version,
    owner: tool.metadata.owner,
    digest: toolRegistrationDigest(tool)
  };
  const request: VerifierRequest = {
    protocolVersion: 1,
    requestId: randomUUID(),
    jobId: job.id,
    envelope: verifying.job.envelope,
    plan,
    artifact: build.output,
    observation,
    claimed: {
      envelopeDigest: envelopeDigest(verifying.job.envelope),
      sourceDigest: verifying.job.envelope.sourceDigest,
      planDigest: sha256(canonicalJson(plan)),
      artifactDigest: build.run.outputDigest,
      toolRegistrationDigest: toolRegistration.digest,
      policyDigest: ar1aPolicyDigest(),
      verifierSuiteDigest: ar1aVerifierSuiteDigest(),
      environmentDigest: ar1aEnvironmentDigest(workerId),
      observationDigest: sha256(canonicalJson(observation))
    },
    toolRegistration,
    policy: { version: AR1A_POLICY.version, digest: ar1aPolicyDigest() },
    verifierSuite: { version: AR1A_VERIFIER_SUITE.version, digest: ar1aVerifierSuiteDigest() },
    environment: { runnerId: workerId, digest: ar1aEnvironmentDigest(workerId) },
    requestedExpiry: Date.now() + evidenceLifetimeMs
  };
  const signed = await verifier.requestSignedManifest(request);
  const manifest = signed.manifest;
  const manifestDigest = sha256(canonicalJson(manifest));
  const artifact: Artifact = {
    id: randomUUID(),
    jobId: job.id,
    workspace: job.workspace,
    owner: job.owner,
    artifactDigest: build.run.outputDigest,
    manifest,
    manifestDigest,
    output: build.output,
    observation,
    publicationState: 'absent',
    createdAt: new Date().toISOString()
  };
  await recordArtifact(pool, artifact);
  await recordStep(pool, job.id, 'VERIFYING', 'COMPLETED', {
    workerId,
    manifestDigest,
    artifactId: artifact.id,
    verifierKeyId: signed.keyId
  });
  return {
    jobId: job.id,
    outcome: 'REVIEW_PENDING',
    message: 'signed manifest stored; awaiting dedicated finalization',
    artifactId: artifact.id,
    manifestDigest,
    verifierPublicKey: signed.publicKey,
    verifierKeyId: signed.keyId
  };
}

export async function runWorkerOnce(options: WorkerOptions): Promise<WorkerResult> {
  const claim = await claimSlot(options.pool, options.workerId, options.leaseMs);
  if (!claim.job) {
    return {
      jobId: null,
      outcome: claim.reason === 'slot busy' ? 'BUSY' : 'IDLE',
      message: claim.reason,
      recovered: claim.recovered,
      cancelled: claim.cancelled
    };
  }
  const heartbeatTimer = setInterval(() => {
    void heartbeat(options.pool, options.workerId, claim.job!.id, options.leaseMs);
  }, options.heartbeatMs);
  heartbeatTimer.unref?.();
  try {
    const result = await processJob(options, claim.job);
    return { ...result, recovered: claim.recovered, cancelled: claim.cancelled };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await failJob(options.pool, claim.job.id, reason);
    return {
      jobId: claim.job.id,
      outcome: 'FAILED',
      message: reason,
      recovered: claim.recovered,
      cancelled: claim.cancelled
    };
  } finally {
    clearInterval(heartbeatTimer);
    await releaseSlot(options.pool, options.workerId, claim.job.id).catch(() => undefined);
  }
}
