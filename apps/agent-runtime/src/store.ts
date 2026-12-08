import type { Pool, PoolClient } from 'pg';
import {
  envelopeSchema,
  type Artifact,
  type Envelope,
  type Job,
  type JobEvent,
  type JobStatus,
  type JobStep,
  type Slot
} from './contracts.js';
import { canonicalJson, sha256 } from './envelope.js';
import { manifestDigest, verifyManifest } from './manifest.js';
import {
  ar1aEnvironmentDigest,
  ar1aPolicyDigest,
  ar1aSourceDigest,
  ar1aVerifierSuiteDigest,
  planSyntheticJob,
  syntheticToolRegistry
} from './synthetic.js';
import { toolRegistrationDigest } from './tools.js';
import { authorizeTransition } from './state-machine.js';

export interface JobRow {
  id: string;
  workspace: string;
  owner: string;
  idempotency_key: string;
  request: string;
  request_digest: string;
  source_digest: string;
  envelope: Envelope | string;
  kind: string;
  status: JobStatus;
  created_at: Date;
  updated_at: Date;
}

function parseEnvelopeColumn(value: Envelope | string): Envelope {
  return envelopeSchema.parse(typeof value === 'string' ? JSON.parse(value) : value);
}

export function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    workspace: row.workspace,
    owner: row.owner,
    idempotencyKey: row.idempotency_key,
    request: row.request,
    requestDigest: row.request_digest,
    sourceDigest: row.source_digest,
    envelope: parseEnvelopeColumn(row.envelope),
    kind: row.kind,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

export interface CreateJobResult {
  job: Job;
  created: boolean;
  conflict: boolean;
  reason?: string;
}

// Atomic idempotent create. The unique constraint is (workspace, owner,
// idempotency_key). A matching request digest returns the existing job. A
// changed request digest returns a conflict without changing the stored job.
export async function createJob(pool: Pool, envelope: Envelope, kind: string): Promise<CreateJobResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO agent_jobs
         (id, workspace, owner, idempotency_key, request, request_digest, source_digest, envelope, kind, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'RECEIVED')
       ON CONFLICT (workspace, owner, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        envelope.jobId,
        envelope.workspace,
        envelope.owner,
        envelope.idempotencyKey,
        envelope.request,
        envelope.requestDigest,
        envelope.sourceDigest,
        JSON.stringify(envelope),
        kind
      ]
    );
    if (inserted.rowCount !== null && inserted.rowCount > 0) {
      const job = rowToJob(inserted.rows[0] as JobRow);
      await appendEvent(client, job.id, 'RECEIVED', 'request', 'job received');
      await client.query('COMMIT');
      return { job, created: true, conflict: false };
    }
    const existing = await client.query(
      `SELECT * FROM agent_jobs WHERE workspace=$1 AND owner=$2 AND idempotency_key=$3 FOR UPDATE`,
      [envelope.workspace, envelope.owner, envelope.idempotencyKey]
    );
    if (existing.rowCount === 0) {
      await client.query('ROLLBACK');
      throw new Error('idempotency row disappeared');
    }
    const row = existing.rows[0] as JobRow;
    await client.query('COMMIT');
    if (row.request_digest !== envelope.requestDigest) {
      return {
        job: rowToJob(row),
        created: false,
        conflict: true,
        reason: 'idempotency key reused with a changed request'
      };
    }
    return { job: rowToJob(row), created: false, conflict: false };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getJob(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string
): Promise<Job | null> {
  const result = await pool.query(
    `SELECT * FROM agent_jobs WHERE workspace=$1 AND owner=$2 AND id=$3`,
    [workspace, owner, id]
  );
  if (result.rowCount === 0) return null;
  return rowToJob(result.rows[0] as JobRow);
}

// Internal worker lookup. It is not owner-scoped because the worker is trusted
// and needs to recover a job by id. Owner-facing reads use getJob.
export async function getJobById(pool: Pool, id: string): Promise<Job | null> {
  const result = await pool.query(`SELECT * FROM agent_jobs WHERE id=$1`, [id]);
  if (result.rowCount === 0) return null;
  return rowToJob(result.rows[0] as JobRow);
}

export async function listJobs(pool: Pool, workspace: string, owner: string): Promise<Job[]> {
  const result = await pool.query(
    `SELECT * FROM agent_jobs WHERE workspace=$1 AND owner=$2 ORDER BY created_at DESC, id LIMIT 50`,
    [workspace, owner]
  );
  return result.rows.map((row) => rowToJob(row as JobRow));
}

export async function appendEvent(
  client: Pool | PoolClient,
  jobId: string,
  status: JobStatus,
  actor: string,
  message: string,
  detail?: Record<string, unknown> | null
): Promise<number> {
  const result = await client.query(
    `INSERT INTO agent_events (job_id, status, actor, message, detail)
     VALUES ($1,$2,$3,$4,$5) RETURNING revision`,
    [jobId, status, actor, message, detail === undefined || detail === null ? null : JSON.stringify(detail)]
  );
  return Number(result.rows[0].revision);
}

export interface TransitionJobResult {
  ok: boolean;
  job?: Job;
  reason?: string;
}

// Atomic expected-current-state transition. The authority check runs first, then
// the row update is guarded by the expected status. A stale or repeated
// transition updates nothing and appends nothing.
export async function transitionJob(
  pool: Pool,
  jobId: string,
  from: JobStatus,
  to: JobStatus,
  actor: string,
  message: string,
  detail?: Record<string, unknown> | null
): Promise<TransitionJobResult> {
  const authority = authorizeTransition(from, to, actor);
  if (!authority.ok) return { ok: false, reason: authority.reason ?? 'unauthorized transition' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE agent_jobs SET status=$1, updated_at=now() WHERE id=$2 AND status=$3 RETURNING *`,
      [to, jobId, from]
    );
    if (updated.rowCount === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: `stale transition: expected ${from}` };
    }
    await appendEvent(client, jobId, to, actor, message, detail);
    await client.query('COMMIT');
    return { ok: true, job: rowToJob(updated.rows[0] as JobRow) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function recordStep(
  client: Pool | PoolClient,
  jobId: string,
  stage: 'PLANNING' | 'BUILDING' | 'VERIFYING',
  status: 'STARTED' | 'COMPLETED' | 'FAILED',
  detail?: Record<string, unknown> | null
): Promise<number> {
  const result = await client.query(
    `INSERT INTO agent_steps (job_id, stage, status, detail)
     VALUES ($1,$2,$3,$4) RETURNING revision`,
    [jobId, stage, status, detail === undefined || detail === null ? null : JSON.stringify(detail)]
  );
  return Number(result.rows[0].revision);
}

export async function getEvents(pool: Pool, jobId: string): Promise<JobEvent[]> {
  const result = await pool.query(
    `SELECT * FROM agent_events WHERE job_id=$1 ORDER BY revision ASC`,
    [jobId]
  );
  return result.rows.map((row) => ({
    revision: Number(row.revision),
    jobId: row.job_id as string,
    status: row.status as JobStatus,
    actor: row.actor as JobEvent['actor'],
    message: row.message as string,
    detail: (row.detail as Record<string, unknown> | null) ?? null,
    createdAt: (row.created_at as Date).toISOString()
  }));
}

export async function getSteps(pool: Pool, jobId: string): Promise<JobStep[]> {
  const result = await pool.query(
    `SELECT * FROM agent_steps WHERE job_id=$1 ORDER BY revision ASC`,
    [jobId]
  );
  return result.rows.map((row) => ({
    revision: Number(row.revision),
    jobId: row.job_id as string,
    stage: row.stage as JobStep['stage'],
    status: row.status as JobStep['status'],
    detail: (row.detail as Record<string, unknown> | null) ?? null,
    createdAt: (row.created_at as Date).toISOString()
  }));
}

function rowToArtifact(row: Record<string, unknown>): Artifact {
  return {
    id: row.id as string,
    jobId: row.job_id as string,
    workspace: row.workspace as string,
    owner: row.owner as string,
    artifactDigest: row.artifact_digest as string,
    manifest: row.manifest as Artifact['manifest'],
    manifestDigest: row.manifest_digest as string,
    output: row.output,
    observation: row.observation,
    publicationState: row.publication_state as 'absent',
    createdAt: (row.created_at as Date).toISOString()
  };
}

export async function recordArtifact(pool: Pool, artifact: Artifact): Promise<Artifact> {
  const result = await pool.query(
    `INSERT INTO agent_artifacts
       (id, job_id, workspace, owner, artifact_digest, manifest, manifest_digest, output, observation, publication_state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING *`,
    [
      artifact.id,
      artifact.jobId,
      artifact.workspace,
      artifact.owner,
      artifact.artifactDigest,
      JSON.stringify(artifact.manifest),
      artifact.manifestDigest,
      JSON.stringify(artifact.output),
      JSON.stringify(artifact.observation),
      artifact.publicationState
    ]
  );
  return rowToArtifact(result.rows[0] as Record<string, unknown>);
}

export async function getArtifact(
  pool: Pool,
  workspace: string,
  owner: string,
  jobId: string
): Promise<Artifact | null> {
  const result = await pool.query(
    `SELECT * FROM agent_artifacts WHERE workspace=$1 AND owner=$2 AND job_id=$3 ORDER BY created_at DESC LIMIT 1`,
    [workspace, owner, jobId]
  );
  if (result.rowCount === 0) return null;
  return rowToArtifact(result.rows[0] as Record<string, unknown>);
}

export async function getArtifactById(pool: Pool, artifactId: string): Promise<Artifact | null> {
  const result = await pool.query(`SELECT * FROM agent_artifacts WHERE id=$1`, [artifactId]);
  if (result.rowCount === 0) return null;
  return rowToArtifact(result.rows[0] as Record<string, unknown>);
}

export interface ReviewReadyResult {
  ok: boolean;
  reason?: string;
}

export interface ReviewReadyContext {
  client: PoolClient;
  job: Job;
  artifact: Artifact;
}

export interface ReviewReadyVerification {
  ok: boolean;
  reason?: string;
  message?: string;
  detail?: Record<string, unknown>;
}

export type ReviewReadyVerifier = (
  context: ReviewReadyContext
) => Promise<ReviewReadyVerification> | ReviewReadyVerification;

// The one durable VERIFYING -> REVIEW_READY authority. Domain-specific
// verifiers may inspect their persisted bindings inside this transaction, but
// only this function owns the state update and matching event insertion.
export async function finalizeReviewReady(
  pool: Pool,
  jobId: string,
  artifactId: string,
  verifier: ReviewReadyVerifier
): Promise<ReviewReadyResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ar1a.finalization_job_id = '${jobId.replace(/'/g, "''")}'`);
    const jobResult = await client.query(`SELECT * FROM agent_jobs WHERE id=$1 FOR UPDATE`, [jobId]);
    if (jobResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'job not found' };
    }
    const job = rowToJob(jobResult.rows[0] as JobRow);
    if (job.status !== 'VERIFYING') {
      await client.query('ROLLBACK');
      return { ok: false, reason: `job is ${job.status}, not VERIFYING` };
    }
    const artifactResult = await client.query(
      `SELECT * FROM agent_artifacts WHERE id=$1 AND job_id=$2`,
      [artifactId, jobId]
    );
    if (artifactResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'artifact not found for job' };
    }
    const artifact = rowToArtifact(artifactResult.rows[0] as Record<string, unknown>);
    if (artifact.jobId !== job.id) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'artifact job binding mismatch' };
    }
    if (artifact.workspace !== job.workspace || artifact.owner !== job.owner) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'artifact owner/workspace mismatch' };
    }

    const verification = await verifier({ client, job, artifact });
    if (!verification.ok) {
      await client.query('ROLLBACK');
      return { ok: false, reason: verification.reason ?? 'evidence verification failed' };
    }

    const updated = await client.query(
      `UPDATE agent_jobs SET status='REVIEW_READY', updated_at=now() WHERE id=$1 AND status='VERIFYING' RETURNING id`,
      [jobId]
    );
    if (updated.rowCount !== 1) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'stale REVIEW_READY transition' };
    }
    await appendEvent(
      client,
      jobId,
      'REVIEW_READY',
      'finalizer',
      verification.message ?? 'signed evidence verified; awaiting human review',
      { artifactId, ...(verification.detail ?? {}) }
    );
    await client.query('COMMIT');
    return { ok: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    client.release();
  }
}

// Dedicated VERIFYING -> REVIEW_READY finalization. The caller must connect with
// the finalizer role. This transaction locks the job and artifact, derives the
// expected bindings from persisted trusted records and the deterministic
// synthetic scenario, verifies the stored manifest signature and bindings,
// checks expiry and owner/workspace/job identity, then appends the event and
// updates the job atomically. Any failure rolls back both.
export async function transitionToReviewReady(
  pool: Pool,
  jobId: string,
  artifactId: string,
  verifierPublicKey: string
): Promise<ReviewReadyResult> {
  return finalizeReviewReady(pool, jobId, artifactId, ({ job, artifact }) => {
    const tool = syntheticToolRegistry().get('synthetic.greeting', '1.0.0');
    if (!tool) {
      return { ok: false, reason: 'synthetic tool not registered' };
    }
    const plan = planSyntheticJob(job.envelope);
    const expected = {
      envelopeDigest: sha256(canonicalJson(job.envelope)),
      sourceDigest: job.envelope.sourceDigest,
      planDigest: sha256(canonicalJson(plan)),
      artifactDigest: sha256(canonicalJson(artifact.output)),
      toolRegistrationDigest: toolRegistrationDigest(tool),
      policyDigest: ar1aPolicyDigest(),
      verifierSuiteDigest: ar1aVerifierSuiteDigest(),
      environmentDigest: ar1aEnvironmentDigest(artifact.manifest.payload.runnerId),
      observationDigest: sha256(canonicalJson(artifact.observation))
    };
    if (job.envelope.sourceDigest !== ar1aSourceDigest()) {
      return { ok: false, reason: 'stored source digest does not match the synthetic source' };
    }
    const verification = verifyManifest(
      artifact.manifest,
      verifierPublicKey,
      expected,
      job.id,
      Date.now()
    );
    if (!verification.ok) {
      return { ok: false, reason: verification.reason ?? 'manifest verification failed' };
    }
    if (artifact.artifactDigest !== expected.artifactDigest) {
      return { ok: false, reason: 'stored artifact digest mismatch' };
    }
    if (artifact.manifestDigest !== manifestDigest(artifact.manifest)) {
      return { ok: false, reason: 'stored manifest digest mismatch' };
    }
    return {
      ok: true,
      detail: { manifestDigest: artifact.manifestDigest }
    };
  });
}

export async function getSlot(pool: Pool): Promise<Slot> {
  const result = await pool.query(`SELECT * FROM agent_runtime_slot WHERE slot='global'`);
  const row = result.rows[0] as Record<string, unknown>;
  return {
    slot: row.slot as 'global',
    activeJobId: (row.active_job_id as string | null) ?? null,
    leaseOwner: (row.lease_owner as string | null) ?? null,
    leaseExpiresAt: row.lease_expires_at ? (row.lease_expires_at as Date).toISOString() : null,
    heartbeatAt: row.heartbeat_at ? (row.heartbeat_at as Date).toISOString() : null,
    revision: Number(row.revision)
  };
}
