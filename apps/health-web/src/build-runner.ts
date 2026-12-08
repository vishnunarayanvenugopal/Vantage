import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import {
  createPhase2Job,
  runPhase2Worker,
  transitionPhase2ToReviewReady,
  type Phase2WorkerResult
} from '../../phase2-builder/src/ar1a-adapter.js';
import { spawnVerifier, type VerifierClient } from '../../phase2-builder/src/verifier-client.js';
import type { TrustedVerifierKey } from '../../phase2-builder/src/trusted.js';
import { inferBuildPlan, validateBuildPlan, type BuildPlan } from './build-plan.js';

// Durable Stage A build runner. It owns no job-state authority: every candidate
// job lives in the existing AR1A agent_jobs table and every verification goes
// through the existing Phase 2 adapter. The runner only claims owner-scoped
// adaptive_build_requests rows and reconciles their linked AR1A jobs.

export interface BuildRunnerOptions {
  requestPool: Pool;
  workerPool: Pool;
  finalizerPool: Pool;
  verifier: VerifierClient;
  trusted: TrustedVerifierKey;
  workerId?: string;
  leaseMs?: number;
  heartbeatMs?: number;
  evidenceTtlMs?: number;
  pollMs?: number;
  logger?: (event: string, detail?: Record<string, unknown>) => void;
}

export interface BuildRunnerPassResult {
  claimed: string | null;
  createdJobs: number;
  reconciled: number;
  worker: Phase2WorkerResult | null;
}

export interface BuildRunnerHandle {
  stop: () => Promise<void>;
  done: Promise<void>;
}

interface BuildRequestRow {
  id: string;
  workspace: string;
  owner: string;
  request_text: string;
  status: string;
  job_id: string | null;
  plan: BuildPlan | Record<string, never>;
}

interface BuildJobRow {
  build_request_id: string;
  job_id: string;
  role: 'backend' | 'ui' | 'composite';
  kind: string;
  variant: string | null;
  status: string;
  artifact_id: string | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The AR1A envelope schema requires a UUID idempotency key. The build runner must
// still dedupe on retry, so derive a stable UUID from the request id and role
// instead of using a random one. The version/variant nibbles are set so the value
// satisfies z.string().uuid() and is stable across restarts.
function deterministicUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function log(options: BuildRunnerOptions, event: string, detail?: Record<string, unknown>) {
  options.logger?.(event, detail);
}

async function claimOne(options: BuildRunnerOptions): Promise<BuildRequestRow | null> {
  const client = await options.requestPool.connect();
  try {
    const candidate = await client.query<BuildRequestRow>(
      `SELECT id, workspace, owner, request_text, status, job_id, plan
         FROM adaptive_build_requests
        WHERE status = 'REQUESTED'
        ORDER BY created_at
        LIMIT 1`
    );
    if (!candidate.rowCount) return null;
    const request = candidate.rows[0]!;
    const lockKey = `adaptive-build:${request.id}`;
    const locked = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      [lockKey]
    );
    if (!locked.rows[0]?.locked) return null;
    try {
      const current = await client.query<BuildRequestRow>(
        `SELECT id, workspace, owner, request_text, status, job_id, plan
           FROM adaptive_build_requests WHERE id = $1`,
        [request.id]
      );
      if (current.rows[0]?.status !== 'REQUESTED') return null;
      let plan: BuildPlan;
      try {
        plan = Object.keys(request.plan ?? {}).length
          ? validateBuildPlan(request.plan)
          : inferBuildPlan(request.request_text);
      } catch (error) {
        await client.query("UPDATE adaptive_build_requests SET status='FAILED', failure_reason=$2 WHERE id=$1 AND status='REQUESTED'",
          [request.id, `unsupported or invalid build recipe: ${String(error)}`]);
        log(options, 'build.request-rejected', { buildRequestId: request.id, reason: 'unsupported-or-invalid-recipe' });
        return null;
      }
      const created: Array<{ role: BuildJobRow['role']; kind: string; variant: string | undefined; jobId: string }> = [];
      for (const job of plan.jobs) {
        const result = await createPhase2Job(
          options.requestPool,
          { workspace: request.workspace, owner: request.owner },
          {
            kind: job.kind,
            requestedOutcome: plan.summary,
            idempotencyKey: deterministicUuid(`${request.id}:${job.role}`),
            ...(job.variant ? { variant: job.variant } : {})
          }
        );
        created.push({ role: job.role, kind: job.kind, variant: job.variant, jobId: result.jobId });
      }
      for (const job of created) {
        await client.query(
          `INSERT INTO adaptive_build_jobs (build_request_id, job_id, role, kind, variant)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (build_request_id, job_id) DO NOTHING`,
          [request.id, job.jobId, job.role, job.kind, job.variant ?? null]
        );
      }
      const primary = created.find((job) => job.role === 'backend') ?? created[0]!;
      await client.query(
        `UPDATE adaptive_build_requests
            SET status = 'JOB_CREATED', job_id = $1, plan = $2
          WHERE id = $3 AND status = 'REQUESTED'`,
        [primary.jobId, JSON.stringify(plan), request.id]
      );
      log(options, 'build.claimed', {
        buildRequestId: request.id,
        owner: request.owner,
        workspace: request.workspace,
        jobs: created.map((job) => ({ role: job.role, jobId: job.jobId }))
      });
      return { ...request, status: 'JOB_CREATED', job_id: primary.jobId, plan };
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]);
    }
  } finally {
    client.release();
  }
}

async function latestArtifact(pool: Pool, jobId: string): Promise<{ id: string; digest: string } | null> {
  const result = await pool.query<{ id: string; artifact_digest: string }>(
    `SELECT id, artifact_digest FROM agent_artifacts WHERE job_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [jobId]
  );
  return result.rows[0] ? { id: result.rows[0].id, digest: result.rows[0].artifact_digest } : null;
}

async function reconcileJobs(options: BuildRunnerOptions): Promise<number> {
  const links = await options.requestPool.query<BuildJobRow>(
    `SELECT build_request_id, job_id, role, kind, variant, status, artifact_id
       FROM adaptive_build_jobs
      WHERE status IN ('CREATED','REVIEW_READY')`
  );
  let changed = 0;
  for (const link of links.rows) {
    if (link.status === 'REVIEW_READY') continue;
    const job = await options.requestPool.query<{ status: string }>(
      'SELECT status FROM agent_jobs WHERE id = $1',
      [link.job_id]
    );
    const status = job.rows[0]?.status;
    if (!status) continue;
    if (status === 'VERIFYING') {
      const artifact = await latestArtifact(options.requestPool, link.job_id);
      if (!artifact) continue;
      const finalised = await transitionPhase2ToReviewReady(
        options.finalizerPool,
        link.job_id,
        artifact.id,
        options.trusted
      );
      if (finalised.ok) {
        await options.requestPool.query(
          `UPDATE adaptive_build_jobs
              SET status = 'REVIEW_READY', artifact_id = $1, updated_at = now()
            WHERE build_request_id = $2 AND job_id = $3`,
          [artifact.id, link.build_request_id, link.job_id]
        );
        changed += 1;
        log(options, 'build.job-review-ready', { buildRequestId: link.build_request_id, jobId: link.job_id, artifactId: artifact.id });
      }
      continue;
    }
    if (status === 'REVIEW_READY') {
      const artifact = await latestArtifact(options.requestPool, link.job_id);
      if (!artifact) continue;
      await options.requestPool.query(
        `UPDATE adaptive_build_jobs
            SET status = 'REVIEW_READY', artifact_id = $1, updated_at = now()
          WHERE build_request_id = $2 AND job_id = $3`,
        [artifact.id, link.build_request_id, link.job_id]
      );
      changed += 1;
      continue;
    }
    if (status === 'FAILED' || status === 'CANCELLED') {
      await options.requestPool.query(
        `UPDATE adaptive_build_jobs
            SET status = $1, failure_reason = $2, updated_at = now()
          WHERE build_request_id = $3 AND job_id = $4`,
        [status, `AR1A job ${status.toLowerCase()}`, link.build_request_id, link.job_id]
      );
      changed += 1;
    }
  }
  return changed;
}

async function reconcileRequests(options: BuildRunnerOptions): Promise<number> {
  const requests = await options.requestPool.query<{
    id: string;
    workspace: string;
    owner: string;
    status: string;
    job_id: string | null;
  }>(
    `SELECT id, workspace, owner, status, job_id
       FROM adaptive_build_requests
      WHERE status IN ('JOB_CREATED','VERIFYING','REVIEW_READY','CANCELLED')`
  );
  let changed = 0;
  for (const request of requests.rows) {
    if (!request.job_id) continue;
    const links = await options.requestPool.query<BuildJobRow>(
      `SELECT build_request_id, job_id, role, kind, variant, status, artifact_id
         FROM adaptive_build_jobs WHERE build_request_id = $1`,
      [request.id]
    );
    if (!links.rowCount) {
      // No candidate links recorded yet. Fall back to the primary AR1A job so a
      // request cannot stall, but never mark it ready without an artifact.
      const job = await options.requestPool.query<{ status: string }>(
        'SELECT status FROM agent_jobs WHERE id = $1',
        [request.job_id]
      );
      const status = job.rows[0]?.status;
      if (status === 'REVIEW_READY' && request.status !== 'REVIEW_READY') {
        const artifact = await latestArtifact(options.requestPool, request.job_id);
        if (!artifact) continue;
        const updated = await options.requestPool.query(
          `UPDATE adaptive_build_requests SET status = 'REVIEW_READY', artifact_id = $1
           WHERE id = $2 AND status IN ('JOB_CREATED','VERIFYING')`,
          [artifact.id, request.id]
        );
        changed += updated.rowCount ?? 0;
        log(options, 'build.review-ready', { buildRequestId: request.id, artifactId: artifact.id });
      }
      continue;
    }
    const failed = links.rows.find((link) => link.status === 'FAILED' || link.status === 'CANCELLED');
    if (request.status === 'CANCELLED') {
      // A cancelled request must propagate cancellation intent to every linked
      // candidate job so a secondary worker cannot keep building for it.
      for (const link of links.rows) {
        if (['CANCELLED', 'FAILED', 'REVIEW_READY'].includes(link.status)) continue;
        await options.requestPool.query(
          `INSERT INTO agent_cancellations (job_id, workspace, owner, reason)
           VALUES ($1, $2, $3, 'build request cancelled by requester')
           ON CONFLICT (job_id) DO NOTHING`,
          [link.job_id, request.workspace, request.owner]
        );
      }
      continue;
    }
    if (failed) {
      const updated = await options.requestPool.query(
        `UPDATE adaptive_build_requests SET status = $1, failure_reason = $2
         WHERE id = $3 AND status IN ('JOB_CREATED','VERIFYING')`,
        [failed.status, `candidate job ${failed.status.toLowerCase()}`, request.id]
      );
      changed += updated.rowCount ?? 0;
      log(options, 'build.request-failed', { buildRequestId: request.id, reason: failed.status });
      continue;
    }
    // The request may only reach REVIEW_READY when every linked candidate job is
    // review-ready. A single ready primary job is not sufficient.
    if (!links.rows.every((link) => link.status === 'REVIEW_READY')) continue;
    if (request.status === 'REVIEW_READY') continue;
    const primary = links.rows.find((link) => link.job_id === request.job_id) ?? links.rows[0]!;
    const artifact = primary.artifact_id ?? (await latestArtifact(options.requestPool, primary.job_id))?.id;
    if (!artifact) continue;
    const updated = await options.requestPool.query(
      `UPDATE adaptive_build_requests SET status = 'REVIEW_READY', artifact_id = $1
       WHERE id = $2 AND status IN ('JOB_CREATED','VERIFYING')`,
      [artifact, request.id]
    );
    changed += updated.rowCount ?? 0;
    log(options, 'build.request-review-ready', { buildRequestId: request.id, artifactId: artifact });
  }
  return changed;
}

export async function runBuildRunnerPass(options: BuildRunnerOptions): Promise<BuildRunnerPassResult> {
  const reconciledJobs = await reconcileJobs(options);
  const claimed = await claimOne(options);
  const createdJobs = claimed ? 1 : 0;
  const worker = await runPhase2Worker(options.workerPool, {
    workerId: options.workerId ?? randomUUID(),
    leaseMs: options.leaseMs ?? 60_000,
    heartbeatMs: options.heartbeatMs ?? 2_000,
    verifier: options.verifier,
    trusted: options.trusted,
    evidenceTtlMs: options.evidenceTtlMs ?? 120_000
  });
  if (worker.outcome !== 'NO_WORK') {
    log(options, 'build.worker', { outcome: worker.outcome, reason: worker.reason, jobId: worker.jobId });
  }
  const reconciledRequests = await reconcileRequests(options);
  return {
    claimed: claimed?.id ?? null,
    createdJobs,
    reconciled: reconciledJobs + reconciledRequests,
    worker
  };
}

export async function startBuildRunner(options: BuildRunnerOptions): Promise<BuildRunnerHandle> {
  let running = true;
  const done = (async () => {
    while (running) {
      try {
        const result = await runBuildRunnerPass(options);
        if (result.claimed || result.reconciled || (result.worker && result.worker.outcome !== 'NO_WORK')) continue;
      } catch (error) {
        log(options, 'build.runner-error', { error: String(error) });
      }
      await sleep(options.pollMs ?? 1_000);
    }
  })();
  return {
    stop: async () => {
      running = false;
      await done;
    },
    done
  };
}

// Standalone CLI. It spawns its own pinned verifier and writes the public key to
// a file so the independent reviewer process can pin the same key without
// sharing a private key or a process.
async function main() {
  const args = new Map<string, string>();
  for (let index = 2; index < process.argv.length; index += 1) {
    const key = process.argv[index];
    if (key?.startsWith('--')) args.set(key.slice(2), process.argv[index + 1] ?? '');
  }
  const webUrl = args.get('web-db') ?? process.env.BUILD_RUNNER_WEB_DB;
  const workerUrl = args.get('worker-db') ?? process.env.BUILD_RUNNER_WORKER_DB;
  const finalizerUrl = args.get('finalizer-db') ?? process.env.BUILD_RUNNER_FINALIZER_DB;
  const keyFile = args.get('key-file') ?? process.env.BUILD_RUNNER_KEY_FILE;
  if (!webUrl || !workerUrl || !finalizerUrl || !keyFile) {
    throw new Error('build-runner requires --web-db, --worker-db, --finalizer-db and --key-file');
  }
  const requestPool = new Pool({ connectionString: webUrl, max: 4 });
  const workerPool = new Pool({ connectionString: workerUrl, max: 2 });
  const finalizerPool = new Pool({ connectionString: finalizerUrl, max: 2 });
  const failVerifier = process.argv.includes('--fail-verifier');
  const verifier: VerifierClient = failVerifier
    ? {
        publicKey: 'simulated-outage',
        keyId: 'simulated-outage',
        pid: process.pid,
        async requestEvidence() {
          throw new Error('simulated verifier outage');
        },
        async close() {
          return;
        }
      }
    : await spawnVerifier();
  const trusted = { keyId: verifier.keyId, publicKey: verifier.publicKey };
  writeFileSync(keyFile, JSON.stringify(trusted));
  const handle = await startBuildRunner({
    requestPool,
    workerPool,
    finalizerPool,
    verifier,
    trusted,
    workerId: `build-runner-${process.pid}`,
    leaseMs: Number(args.get('lease-ms') ?? 60_000),
    heartbeatMs: Number(args.get('heartbeat-ms') ?? 2_000),
    evidenceTtlMs: Number(args.get('evidence-ttl-ms') ?? 120_000),
    pollMs: Number(args.get('poll-ms') ?? 1_000),
    logger: (event, detail) => process.stdout.write(`${JSON.stringify({ event, at: new Date().toISOString(), ...detail })}\n`)
  });
  const shutdown = async () => {
    await handle.stop();
    await verifier.close();
    await Promise.all([requestPool.end(), workerPool.end(), finalizerPool.end()]);
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  await handle.done;
}

if (process.argv[1]?.endsWith('build-runner.ts') || process.argv[1]?.endsWith('build-runner.js')) {
  main().catch((error) => {
    process.stderr.write(`${String(error)}\n`);
    process.exit(1);
  });
}
