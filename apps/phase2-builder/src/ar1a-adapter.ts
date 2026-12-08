import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { buildEnvelope } from '../../agent-runtime/src/envelope.js';
import { ar1aSourceDigest } from '../../agent-runtime/src/synthetic.js';
import { createJob, finalizeReviewReady, transitionJob } from '../../agent-runtime/src/store.js';
import { claimSlot, heartbeat, releaseSlot } from '../../agent-runtime/src/lease.js';
import { observeCancellation } from '../../agent-runtime/src/cancellation.js';
import { canonicalJson, sha256 } from '../../agent-runtime/src/envelope.js';
import { verifySignedEvidencePinned, type TrustedVerifierKey } from './trusted.js';
import {
  candidateDigest,
  signedEvidenceSchema,
  taskEnvelopeSchema,
  type Candidate,
  type SignedEvidence,
  type TaskEnvelope,
  type TaskKind
} from './contracts.js';
import { buildCandidate, descriptorDraft, type CandidateVariant } from './candidates.js';
import type { VerifierClient } from './verifier-client.js';

// Phase 2 correction. The corrected Phase 2 adapter never owns job state,
// leases, cancellation or REVIEW_READY finalization. Those authorities remain
// exclusively in the corrected AR1A runtime:
//
//   * agent_jobs / agent_events / agent_artifacts / agent_runtime_slot
//   * claimSlot / heartbeat / releaseSlot
//   * observeCancellation
//   * the finalizer-only VERIFYING -> REVIEW_READY transaction
//
// The only Phase 2 addition is the `phase2_tasks` row that binds the task
// envelope and candidate to the AR1A job id. That row is evidence binding, not
// a second authority.

export interface Phase2Session {
  workspace: string;
  owner: string;
}

export interface Phase2JobInput {
  kind: TaskKind;
  requestedOutcome: string;
  idempotencyKey: string;
  variant?: CandidateVariant;
}

export interface Phase2TaskRow {
  jobId: string;
  kind: TaskKind;
  envelope: TaskEnvelope;
  candidate: Candidate;
}

export interface CreatePhase2JobResult {
  jobId: string;
  envelope: TaskEnvelope;
  candidate: Candidate;
  duplicate: boolean;
}

export interface Phase2WorkerResult {
  outcome: 'REVIEW_PENDING' | 'BUSY' | 'NO_WORK' | 'CANCELLED' | 'FAILED';
  jobId?: string;
  artifactId?: string;
  reason: string;
}

export interface Phase2FinalizeResult {
  ok: boolean;
  reason: string;
}

const prefixFor = (kind: TaskKind): string =>
  kind === 'BUILD_UI_LEGO_V1'
    ? 'candidate/ui'
    : kind === 'BUILD_BACKEND_LEGO_V1'
      ? 'candidate/backend'
      : 'candidate/composite';

const forbiddenPaths = [
  'packages/kernel-contracts',
  'packages/kernel-registry',
  'packages/kernel-policy',
  'apps/agent-runtime/src',
  'apps/phase2-builder/src/signer.ts',
  'apps/phase2-builder/src/verifier.ts',
  'apps/phase2-builder/src/verifier-process.ts',
  'governance',
  'evidence'
];

function defaultCriteria(kind: TaskKind): string[] {
  if (kind === 'BUILD_UI_LEGO_V1') {
    return [
      'candidate renders only synthetic weight data',
      'protected shell and protected areas remain untouched',
      'render contract binds only declared fields'
    ];
  }
  if (kind === 'BUILD_BACKEND_LEGO_V1') {
    return [
      'candidate executes in the constrained synthetic runner',
      'golden oracle rejects wrong source even with correct fixtures',
      'network, secrets, subprocess and undeclared reads are denied'
    ];
  }
  return [
    'composite DAG is acyclic',
    'every edge binds a registered port',
    'units and semantics are preserved'
  ];
}

function criteriaFor(kind: TaskKind, variant?: CandidateVariant): string[] {
  if (variant !== 'finance-concentration') return defaultCriteria(kind);
  if (kind === 'BUILD_UI_LEGO_V1') return [
    'per-currency category bars use only declared summary fields',
    'accessible table equivalent and 375 px layout are declared',
    'protected shell and network endpoints remain outside candidate authority'
  ];
  if (kind === 'BUILD_BACKEND_LEGO_V1') return [
    'per-currency totals reconcile with the owner-scoped monthly summary',
    'candidate source runs in the constrained container and matches the independent golden',
    'cross-currency mixing, network, secrets and subprocesses are denied'
  ];
  return ['composition is acyclic', 'backend output and UI input units match', 'snapshot and rollback metadata are present'];
}

export function buildPhase2Envelope(
  taskId: string,
  kind: TaskKind,
  requestedOutcome: string,
  acceptanceCriteria?: string[],
  createdAt: string = new Date().toISOString(),
  variant?: CandidateVariant
): TaskEnvelope {
  const prefix = prefixFor(kind);
  return taskEnvelopeSchema.parse({
    envelopeVersion: 1,
    taskId,
    kind,
    requestedOutcome,
    acceptanceCriteria: acceptanceCriteria ?? criteriaFor(kind, variant),
    descriptorDraft: descriptorDraft(kind, variant),
    allowedPaths: [prefix],
    writableCandidatePaths: [prefix],
    readableContracts: variant === 'finance-concentration' ? ['finance.spend.monthly-summary@1.0.0'] : ['health.weight.series@1.0.0'],
    forbiddenPaths,
    allowedTools: [],
    commandBudget: 4,
    network: 'denied',
    secrets: 'denied',
    subprocesses: 'denied',
    digests: {
      artifact: sha256(`artifact:${taskId}`),
      source: sha256(`source:${taskId}`),
      plan: sha256(`plan:${taskId}`),
      environment: sha256(`environment:${taskId}`)
    },
    createdAt
  });
}

// Creates the AR1A job and its Phase 2 binding. The AR1A job remains the single
// identity/status authority. The Phase 2 row only stores the task envelope and
// candidate. A duplicate idempotency key returns the existing AR1A job without
// creating a second authority.
export async function createPhase2Job(
  pool: Pool,
  session: Phase2Session,
  input: Phase2JobInput
): Promise<CreatePhase2JobResult> {
  const taskId = randomUUID();
  const envelope = buildPhase2Envelope(taskId, input.kind, input.requestedOutcome, undefined, undefined, input.variant);
  const candidate = buildCandidate(input.kind, input.variant);
  const ar1aEnvelope = buildEnvelope({
    workspace: session.workspace,
    owner: session.owner,
    request: input.requestedOutcome,
    idempotencyKey: input.idempotencyKey,
    sourceDigest: ar1aSourceDigest(),
    jobId: taskId
  });
  const created = await createJob(pool, ar1aEnvelope, input.kind);

  if (created.conflict) {
    const existingEnvelope = buildPhase2Envelope(
      created.job.id,
      input.kind,
      input.requestedOutcome,
      undefined,
      undefined,
      input.variant
    );
    await pool.query(
      `INSERT INTO phase2_tasks (job_id, kind, envelope, candidate, descriptor)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (job_id) DO NOTHING`,
      [
        created.job.id,
        input.kind,
        JSON.stringify(existingEnvelope),
        JSON.stringify(candidate),
        JSON.stringify(candidate.descriptor)
      ]
    );
    return {
      jobId: created.job.id,
      envelope: existingEnvelope,
      candidate,
      duplicate: true
    };
  }

  const insert = await pool.query(
    `INSERT INTO phase2_tasks (job_id, kind, envelope, candidate, descriptor)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (job_id) DO NOTHING
     RETURNING job_id`,
    [taskId, input.kind, JSON.stringify(envelope), JSON.stringify(candidate), JSON.stringify(candidate.descriptor)]
  );

  if (created.created) {
    // The web role has no generic status-update authority. The narrow
    // SECURITY DEFINER acceptance function performs RECEIVED -> QUEUED.
    await pool.query(`SELECT ar1a_accept_request($1)`, [taskId]);
  }

  return {
    jobId: taskId,
    envelope,
    candidate,
    duplicate: insert.rowCount === 0
  };
}

export async function getPhase2Task(pool: Pool, jobId: string): Promise<Phase2TaskRow | null> {
  const result = await pool.query(
    `SELECT job_id, kind, envelope, candidate FROM phase2_tasks WHERE job_id=$1`,
    [jobId]
  );
  if (result.rowCount === 0) return null;
  const row = result.rows[0] as {
    job_id: string;
    kind: string;
    envelope: unknown;
    candidate: unknown;
  };
  return {
    jobId: row.job_id,
    kind: row.kind as TaskKind,
    envelope: taskEnvelopeSchema.parse(row.envelope),
    candidate: row.candidate as Candidate
  };
}

// Fail a claimed job closed using only valid application actors. QUEUED has no
// direct FAILED transition in the application state machine, so it first moves
// to PLANNING and then fails. The database worker guard also permits this path.
async function failJob(pool: Pool, jobId: string, message: string): Promise<void> {
  const detail = message.slice(0, 300);
  const current = await pool.query(`SELECT status FROM agent_jobs WHERE id=$1`, [jobId]);
  const status = current.rowCount ? (current.rows[0] as { status: string }).status : null;
  if (status === 'QUEUED') {
    const planned = await transitionJob(pool, jobId, 'QUEUED', 'PLANNING', 'planner', 'failure recovery');
    if (planned.ok) {
      await transitionJob(pool, jobId, 'PLANNING', 'FAILED', 'planner', detail).catch(() => undefined);
    }
  } else if (status === 'PLANNING') {
    await transitionJob(pool, jobId, 'PLANNING', 'FAILED', 'planner', detail).catch(() => undefined);
  } else if (status === 'BUILDING') {
    // The database worker guard permits BUILDING -> VERIFYING -> FAILED but not
    // BUILDING -> FAILED directly, so close the claimed job through VERIFYING.
    const verifying = await transitionJob(pool, jobId, 'BUILDING', 'VERIFYING', 'builder', 'failure recovery');
    if (verifying.ok) {
      await transitionJob(pool, jobId, 'VERIFYING', 'FAILED', 'verifier', detail).catch(() => undefined);
    }
  } else if (status === 'VERIFYING') {
    await transitionJob(pool, jobId, 'VERIFYING', 'FAILED', 'verifier', detail).catch(() => undefined);
  }
}

// The worker is planner/builder only. It never holds a signing key. It claims
// the AR1A database lease, sends a bounded candidate request to the separate
// verifier process, stores the returned signed evidence and leaves the job in
// VERIFYING. It cannot reach REVIEW_READY.
export async function runPhase2Worker(
  pool: Pool,
  options: {
    workerId: string;
    leaseMs: number;
    heartbeatMs: number;
    verifier: VerifierClient;
    trusted: TrustedVerifierKey;
    evidenceTtlMs?: number;
    verifyDelayMs?: number;
  }
): Promise<Phase2WorkerResult> {
  const claim = await claimSlot(pool, options.workerId, options.leaseMs);
  if (!claim.job) {
    return {
      outcome: claim.reason === 'slot busy' ? 'BUSY' : 'NO_WORK',
      reason: claim.reason
    };
  }

  const jobId = claim.job.id;
  const workspace = claim.job.workspace;
  const owner = claim.job.owner;
  const timer = setInterval(() => {
    void heartbeat(pool, options.workerId, jobId, options.leaseMs).catch(() => undefined);
  }, options.heartbeatMs);
  timer.unref();

  try {
    const cancel = await observeCancellation(pool, jobId, 'planner');
    if (cancel.cancelled) {
      return { outcome: 'CANCELLED', jobId, reason: cancel.reason };
    }

    const task = await getPhase2Task(pool, jobId);
    if (!task) {
      await failJob(pool, jobId, 'phase2 task binding missing');
      return { outcome: 'FAILED', jobId, reason: 'phase2 task binding missing' };
    }

    const planning = await transitionJob(pool, jobId, 'QUEUED', 'PLANNING', 'planner', 'phase2 candidate planned');
    if (!planning.ok) {
      return { outcome: 'FAILED', jobId, reason: planning.reason ?? 'QUEUED -> PLANNING refused' };
    }

    const building = await transitionJob(pool, jobId, 'PLANNING', 'BUILDING', 'planner', 'phase2 candidate materialised');
    if (!building.ok) {
      return { outcome: 'FAILED', jobId, reason: building.reason ?? 'PLANNING -> BUILDING refused' };
    }

    if (options.verifyDelayMs && options.verifyDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.verifyDelayMs));
    }

    const requestedExpiry = Date.now() + (options.evidenceTtlMs ?? 60_000);
    const signed = await options.verifier.requestEvidence(task.envelope, task.candidate, requestedExpiry);
    const pinned = verifySignedEvidencePinned(signed, options.trusted);
    if (!pinned.ok) {
      await failJob(pool, jobId, `pinned verifier rejected evidence: ${pinned.reason}`);
      return { outcome: 'FAILED', jobId, reason: `pinned verifier rejected evidence: ${pinned.reason}` };
    }

    const evidence: SignedEvidence = signedEvidenceSchema.parse(signed);

    const verifying = await transitionJob(pool, jobId, 'BUILDING', 'VERIFYING', 'builder', 'signed evidence stored');
    if (!verifying.ok) {
      return { outcome: 'FAILED', jobId, reason: verifying.reason ?? 'BUILDING -> VERIFYING refused' };
    }

    const artifactId = randomUUID();
    const digest = candidateDigest(task.candidate);
    await pool.query(
      `INSERT INTO agent_artifacts
         (id, job_id, workspace, owner, artifact_digest, manifest, manifest_digest, output, observation, publication_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'absent')`,
      [
        artifactId,
        jobId,
        workspace,
        owner,
        digest,
        JSON.stringify(signed),
        sha256(canonicalJson(signed)),
        JSON.stringify(task.candidate),
        JSON.stringify({ kind: task.kind, candidateDigest: digest, passed: evidence.evidence.passed })
      ]
    );

    return {
      outcome: 'REVIEW_PENDING',
      jobId,
      artifactId,
      reason: evidence.evidence.passed
        ? 'signed evidence stored; awaiting finalizer'
        : 'signed rejection evidence stored; finalizer will refuse REVIEW_READY'
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await failJob(pool, jobId, message).catch(() => undefined);
    return { outcome: 'FAILED', jobId, reason: message };
  } finally {
    clearInterval(timer);
    await releaseSlot(pool, options.workerId, jobId).catch(() => undefined);
  }
}

// Phase 2 supplies only its evidence verifier. The AR1A finalizer owns the
// transaction, row locks, REVIEW_READY state update and matching event.
export async function transitionPhase2ToReviewReady(
  pool: Pool,
  jobId: string,
  artifactId: string,
  trusted: TrustedVerifierKey
): Promise<Phase2FinalizeResult> {
  const result = await finalizeReviewReady(pool, jobId, artifactId, async ({ client, artifact }) => {
    const taskResult = await client.query(
      `SELECT envelope, candidate FROM phase2_tasks WHERE job_id=$1`,
      [jobId]
    );
    if (taskResult.rowCount === 0) {
      return { ok: false, reason: 'phase2 task binding missing' };
    }
    const task = taskResult.rows[0] as { envelope: unknown; candidate: Candidate };
    const envelope = taskEnvelopeSchema.parse(task.envelope);
    if (envelope.taskId !== jobId) {
      return { ok: false, reason: 'envelope task binding does not match job' };
    }

    const pinned = verifySignedEvidencePinned(artifact.manifest as unknown, trusted);
    if (!pinned.ok) {
      return { ok: false, reason: `pinned verifier rejected evidence: ${pinned.reason}` };
    }

    const signed = artifact.manifest as unknown as {
      evidence: {
        candidateDigest: string;
        passed: boolean;
        kind: string;
        taskId: string;
        expiresAt: string;
      };
    };
    const evidence = signed.evidence;
    if (evidence.taskId !== jobId) {
      return { ok: false, reason: 'evidence task binding does not match job' };
    }
    if (evidence.kind !== envelope.kind) {
      return { ok: false, reason: 'evidence kind does not match task kind' };
    }
    if (evidence.candidateDigest !== candidateDigest(task.candidate)) {
      return { ok: false, reason: 'evidence candidate digest does not match candidate' };
    }
    if (!evidence.passed) {
      return { ok: false, reason: 'evidence reports a failed verification' };
    }
    if (Date.parse(evidence.expiresAt) <= Date.now()) {
      return { ok: false, reason: 'evidence has expired' };
    }
    return {
      ok: true,
      message: 'pinned Phase 2 evidence verified; awaiting human review',
      detail: { manifestDigest: sha256(canonicalJson(artifact.manifest)) }
    };
  });
  return { ok: result.ok, reason: result.ok ? 'REVIEW_READY' : (result.reason ?? 'finalization failed') };
}

export async function getPhase2JobStatus(pool: Pool, jobId: string): Promise<string | null> {
  const result = await pool.query(`SELECT status FROM agent_jobs WHERE id=$1`, [jobId]);
  if (result.rowCount === 0) return null;
  return (result.rows[0] as { status: string }).status;
}
