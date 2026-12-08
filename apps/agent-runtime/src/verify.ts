import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { startAr1aDatabase } from './db.js';
import {
  getArtifact,
  getArtifactById,
  getEvents,
  getJob,
  transitionJob,
  transitionToReviewReady
} from './store.js';
import { requestCancellation } from './cancellation.js';
import { runWorkerOnce } from './worker.js';
import { keyId, verifyManifest } from './manifest.js';
import { createVerifierKeypair, createVerifierSigner } from './signer.js';
import { spawnVerifier } from './verifier-client.js';
import { parseVerifierRequest } from './verifier-protocol.js';
import { submitRequest } from './request.js';
import { SYNTHETIC_REQUEST, syntheticToolRegistry } from './synthetic.js';
import type { VerifierClient } from './verifier-client.js';

const EVIDENCE = 'evidence/agent-runtime/ar1a-correction';
mkdirSync(`${EVIDENCE}/commands`, { recursive: true });
mkdirSync(`${EVIDENCE}/traces`, { recursive: true });

const db = await startAr1aDatabase();
const ownerPool = new Pool({ connectionString: db.ownerUrl, max: 2 });
const webPool = new Pool({ connectionString: db.webUrl, max: 2 });
const workerPool = new Pool({ connectionString: db.workerUrl, max: 2 });
const finalizerPool = new Pool({ connectionString: db.finalizerUrl, max: 2 });

const cases: Array<{ id: string; name: string; passed: boolean; detail: string }> = [];
const traces: Record<string, unknown> = {};

async function runCase(id: string, name: string, fn: () => Promise<string>): Promise<void> {
  try {
    const detail = await fn();
    cases.push({ id, name, passed: true, detail });
    console.log(`PASS ${id} ${name}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    cases.push({ id, name, passed: false, detail });
    console.log(`FAIL ${id} ${name}: ${detail}`);
  }
}

// Each case starts from a clean synthetic database so a queued job from an
// earlier case cannot be claimed by a later worker.
async function resetDatabase(): Promise<void> {
  await ownerPool.query('DELETE FROM agent_artifacts');
  await ownerPool.query('DELETE FROM agent_events');
  await ownerPool.query('DELETE FROM agent_cancellations');
  await ownerPool.query('DELETE FROM agent_steps');
  await ownerPool.query('DELETE FROM agent_jobs');
  await ownerPool.query(
    `UPDATE agent_runtime_slot SET active_job_id=NULL, lease_expires_at=NULL, lease_owner=NULL WHERE slot='global'`
  );
}

async function newJob(workspace: string, owner: string): Promise<string> {
  const result = await submitRequest(webPool, { workspace, owner }, {
    request: SYNTHETIC_REQUEST,
    idempotencyKey: randomUUID()
  });
  if (!result.ok || !result.job) throw new Error(result.reason ?? 'submit failed');
  return result.job.id;
}

interface ChildResult {
  workerId?: string;
  result?: { outcome: string; jobId?: string; message?: string };
  claimed?: string | null;
  reason?: string;
  error?: string;
}

function spawnChild(
  script: string,
  env: Record<string, string>
): Promise<{ code: number | null; output: string; json: ChildResult | undefined }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', `apps/agent-runtime/src/${script}`], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      const lines = output.trim().split('\n').filter(Boolean);
      let json: ChildResult | undefined;
      try {
        json = JSON.parse(lines[lines.length - 1] ?? '') as ChildResult;
      } catch {
        json = undefined;
      }
      resolve({ code, output, json });
    });
  });
}

const realVerifier: VerifierClient = await spawnVerifier();

try {
  await runCase('S01', 'happy path reaches REVIEW_READY only through the finalizer', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const result = await runWorkerOnce({
      pool: workerPool,
      workerId: 'worker-s01',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: realVerifier
    });
    assert.equal(result.outcome, 'REVIEW_PENDING', result.message);
    assert.ok(result.artifactId);
    const before = await getJob(webPool, 'synthetic-a', 'demo', job);
    assert.equal(before?.status, 'VERIFYING');
    const generic = await transitionJob(workerPool, job, 'VERIFYING', 'REVIEW_READY', 'verifier', 'generic');
    assert.equal(generic.ok, false);
    const final = await transitionToReviewReady(finalizerPool, job, result.artifactId!, realVerifier.publicKey);
    assert.equal(final.ok, true, final.reason);
    const after = await getJob(webPool, 'synthetic-a', 'demo', job);
    assert.equal(after?.status, 'REVIEW_READY');
    const events = await getEvents(webPool, job);
    assert.deepEqual(
      events.map((event) => event.status),
      ['RECEIVED', 'QUEUED', 'PLANNING', 'BUILDING', 'VERIFYING', 'REVIEW_READY']
    );
    const artifact = await getArtifactById(webPool, result.artifactId!);
    assert.equal(artifact?.publicationState, 'absent');
    assert.equal(artifact?.owner, 'demo');
    assert.equal(artifact?.workspace, 'synthetic-a');
    const verification = verifyManifest(
      artifact!.manifest,
      realVerifier.publicKey,
      {
        envelopeDigest: artifact!.manifest.payload.envelopeDigest,
        sourceDigest: artifact!.manifest.payload.sourceDigest,
        planDigest: artifact!.manifest.payload.planDigest,
        artifactDigest: artifact!.manifest.payload.artifactDigest,
        toolRegistrationDigest: artifact!.manifest.payload.toolRegistrationDigest,
        policyDigest: artifact!.manifest.payload.policyDigest,
        verifierSuiteDigest: artifact!.manifest.payload.verifierSuiteDigest,
        environmentDigest: artifact!.manifest.payload.environmentDigest,
        observationDigest: artifact!.manifest.payload.observationDigest
      },
      job,
      artifact!.manifest.payload.createdAt
    );
    assert.equal(verification.ok, true, verification.reason);
    traces['happy-path'] = {
      jobId: job,
      finalStatus: after?.status,
      events: events.map((event) => ({ status: event.status, message: event.message })),
      artifact: {
        id: artifact!.id,
        artifactDigest: artifact!.artifactDigest,
        manifestDigest: artifact!.manifestDigest,
        publicationState: artifact!.publicationState
      }
    };
    return 'finalizer produced REVIEW_READY with a stored, signed manifest and no publication';
  });

  await runCase('S02', 'identity, tenant isolation and database authority', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const crossTenant = await getJob(webPool, 'synthetic-b', 'demo-two', job);
    assert.equal(crossTenant, null);
    const crossCancel = await requestCancellation(webPool, 'synthetic-b', 'demo-two', job, 'cross-tenant attempt');
    assert.equal(crossCancel.accepted, false);
    const webUpdate = await webPool
      .query(`UPDATE agent_jobs SET status='REVIEW_READY' WHERE id=$1`, [job])
      .then(() => 'updated')
      .catch((error) => String(error.message));
    assert.match(webUpdate, /permission denied|violates/i);
    const workerUpdate = await workerPool
      .query(`UPDATE agent_jobs SET status='REVIEW_READY' WHERE id=$1`, [job])
      .then(() => 'updated')
      .catch((error) => String(error.message));
    assert.match(workerUpdate, /finalizer|REVIEW_READY/i);
    const healthRead = await workerPool
      .query(`SELECT count(*) FROM health_records`)
      .then(() => 'read')
      .catch((error) => String(error.message));
    assert.match(healthRead, /permission denied|does not exist/i);
    return 'cross-tenant reads and cancellation denied; web and worker roles cannot force REVIEW_READY';
  });

  await runCase('S03', 'state machine and generic transition negatives', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const generic = await transitionJob(workerPool, job, 'QUEUED', 'REVIEW_READY', 'verifier', 'generic');
    assert.equal(generic.ok, false);
    const skip = await transitionJob(workerPool, job, 'QUEUED', 'BUILDING', 'planner', 'skip');
    assert.equal(skip.ok, false);
    const stale = await transitionJob(workerPool, job, 'BUILDING', 'VERIFYING', 'builder', 'stale');
    assert.equal(stale.ok, false);
    return 'generic REVIEW_READY, skipped states and stale transitions are rejected';
  });

  await runCase('S04', 'real child-process concurrency race', async () => {
    const iterations: Array<Record<string, unknown>> = [];
    for (let iteration = 0; iteration < 3; iteration += 1) {
      await resetDatabase();
      const first = await newJob('synthetic-a', 'demo');
      const second = await newJob('synthetic-a', 'demo');
      const barrier = String(Date.now() + 250);
      const [left, right] = await Promise.all([
        spawnChild('worker-child.ts', {
          AR1A_DB_URL: db.workerUrl,
          AR1A_WORKER_ID: `race-left-${iteration}`,
          AR1A_LEASE_MS: '10000',
          AR1A_HOLD_AFTER_CLAIM_MS: '1000',
          AR1A_BARRIER_AT: barrier
        }),
        spawnChild('worker-child.ts', {
          AR1A_DB_URL: db.workerUrl,
          AR1A_WORKER_ID: `race-right-${iteration}`,
          AR1A_LEASE_MS: '10000',
          AR1A_HOLD_AFTER_CLAIM_MS: '1000',
          AR1A_BARRIER_AT: barrier
        })
      ]);
      const results = [left, right]
        .map((child) => child.json?.result)
        .filter((result): result is NonNullable<ChildResult['result']> => Boolean(result));
      const winners = results.filter((result) => result.outcome === 'REVIEW_PENDING');
      const losers = results.filter((result) => result.outcome === 'IDLE' || result.outcome === 'BUSY');
      assert.equal(winners.length, 1, `expected one winner, got ${winners.length}`);
      assert.equal(losers.length, 1, `expected one loser, got ${losers.length}`);
      const winner = winners[0];
      assert.ok(winner);
      assert.ok(winner.jobId);
      const winnerJobId = winner.jobId;
      const loserJob = winnerJobId === first ? second : first;
      const loser = await getJob(webPool, 'synthetic-a', 'demo', loserJob);
      assert.equal(loser?.status, 'QUEUED');
      const winnerJob = await getJob(webPool, 'synthetic-a', 'demo', winnerJobId);
      assert.equal(winnerJob?.status, 'VERIFYING');
      iterations.push({
        iteration,
        winner: winnerJobId,
        loser: loserJob,
        loserStatus: loser?.status,
        winnerStatus: winnerJob?.status
      });
    }
    traces['concurrency-race'] = iterations;
    return 'three repeated races each produced exactly one active job and one queued loser';
  });

  await runCase('S05', 'crash recovery and lease reuse', async () => {
    await resetDatabase();
    const crashed = await newJob('synthetic-a', 'demo');
    const next = await newJob('synthetic-a', 'demo');
    const crash = await spawnChild('worker-crash-child.ts', {
      AR1A_DB_URL: db.workerUrl,
      AR1A_WORKER_ID: 'crasher',
      AR1A_LEASE_MS: '900',
      AR1A_BARRIER_AT: String(Date.now())
    });
    assert.equal(crash.code, 9);
    assert.equal(crash.json?.claimed, crashed);
    await delay(1_400);
    const recovered = await runWorkerOnce({
      pool: workerPool,
      workerId: 'recovery-s05',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: realVerifier
    });
    assert.equal(recovered.outcome, 'REVIEW_PENDING', recovered.message);
    assert.equal(recovered.jobId, next);
    const crashedJob = await getJob(webPool, 'synthetic-a', 'demo', crashed);
    assert.equal(crashedJob?.status, 'FAILED');
    const nextJob = await getJob(webPool, 'synthetic-a', 'demo', next);
    assert.equal(nextJob?.status, 'VERIFYING');
    traces['crash-recovery'] = {
      crashed,
      crashedStatus: crashedJob?.status,
      recovered: next,
      recoveredStatus: nextJob?.status
    };
    return 'crashed lease was reaped, the crashed job failed closed, and the next job was processed';
  });

  await runCase('S06', 'queued and active cancellation', async () => {
    await resetDatabase();
    const queued = await newJob('synthetic-a', 'demo');
    const queuedCancel = await requestCancellation(webPool, 'synthetic-a', 'demo', queued, 'queued cancellation test');
    assert.equal(queuedCancel.accepted, true);
    const idle = await runWorkerOnce({
      pool: workerPool,
      workerId: 'cancel-s06',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: realVerifier
    });
    assert.equal(idle.outcome, 'IDLE');
    const queuedJob = await getJob(webPool, 'synthetic-a', 'demo', queued);
    assert.equal(queuedJob?.status, 'CANCELLED');

    await resetDatabase();
    const active = await newJob('synthetic-a', 'demo');
    const activeResult = await runWorkerOnce({
      pool: workerPool,
      workerId: 'cancel-active-s06',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: realVerifier,
      onStage: async (stage) => {
        if (stage === 'PLANNING') {
          await requestCancellation(webPool, 'synthetic-a', 'demo', active, 'active cancellation test');
        }
      }
    });
    assert.equal(activeResult.outcome, 'CANCELLED', activeResult.message);
    const activeJob = await getJob(webPool, 'synthetic-a', 'demo', active);
    assert.equal(activeJob?.status, 'CANCELLED');
    const artifact = await getArtifact(webPool, 'synthetic-a', 'demo', active);
    assert.equal(artifact, null);
    return 'queued cancellation prevented execution; active cancellation stopped at a safe boundary';
  });

  await runCase('S07', 'verifier unavailability and forged manifest fail closed', async () => {
    await resetDatabase();
    const unavailable = await newJob('synthetic-a', 'demo');
    const unavailableVerifier: VerifierClient = {
      publicKey: 'unavailable',
      keyId: 'unavailable',
      pid: 0,
      async requestSignedManifest() {
        throw new Error('verifier unavailable');
      },
      async close() {}
    };
    const unavailableResult = await runWorkerOnce({
      pool: workerPool,
      workerId: 'unavailable-s07',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: unavailableVerifier
    });
    assert.equal(unavailableResult.outcome, 'FAILED');
    const unavailableJob = await getJob(webPool, 'synthetic-a', 'demo', unavailable);
    assert.equal(unavailableJob?.status, 'FAILED');

    await resetDatabase();
    const forged = await newJob('synthetic-a', 'demo');
    const forgedKey = createVerifierKeypair();
    const forgedSigner = createVerifierSigner(forgedKey);
    const forgedVerifier: VerifierClient = {
      publicKey: forgedKey.publicKey,
      keyId: keyId(forgedKey.publicKey),
      pid: 0,
      async requestSignedManifest(request) {
        return {
          type: 'manifest',
          protocolVersion: 1,
          requestId: request.requestId,
          manifest: forgedSigner.sign({
            manifestVersion: 1,
            jobId: request.jobId,
            envelopeDigest: request.claimed.envelopeDigest,
            sourceDigest: request.claimed.sourceDigest,
            planDigest: request.claimed.planDigest,
            artifactDigest: request.claimed.artifactDigest,
            toolRegistrationDigest: request.claimed.toolRegistrationDigest,
            policyDigest: request.claimed.policyDigest,
            verifierSuiteDigest: request.claimed.verifierSuiteDigest,
            environmentDigest: request.claimed.environmentDigest,
            observationDigest: request.claimed.observationDigest,
            result: 'PASS',
            synthetic: true,
            scope: 'local-synthetic',
            publication: 'absent',
            createdAt: Date.now(),
            expiresAt: request.requestedExpiry,
            runnerId: request.environment.runnerId
          }),
          publicKey: forgedKey.publicKey,
          keyId: keyId(forgedKey.publicKey),
          pid: 0
        };
      },
      async close() {}
    };
    const forgedResult = await runWorkerOnce({
      pool: workerPool,
      workerId: 'forged-s07',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: forgedVerifier
    });
    assert.equal(forgedResult.outcome, 'REVIEW_PENDING');
    const forgedFinal = await transitionToReviewReady(
      finalizerPool,
      forged,
      forgedResult.artifactId!,
      realVerifier.publicKey
    );
    assert.equal(forgedFinal.ok, false);
    assert.match(forgedFinal.reason ?? '', /signature|binding/i);
    return 'unavailable verifier failed the job; a manifest signed by a worker-generated key was rejected';
  });

  await runCase('S08', 'finalizer rejects stale, foreign and tampered evidence', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const result = await runWorkerOnce({
      pool: workerPool,
      workerId: 'finalizer-s08',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: realVerifier
    });
    assert.equal(result.outcome, 'REVIEW_PENDING');

    const foreign = await transitionToReviewReady(finalizerPool, job, crypto.randomUUID(), realVerifier.publicKey);
    assert.equal(foreign.ok, false);

    const webUpdate = await webPool
      .query(`UPDATE agent_jobs SET status='REVIEW_READY' WHERE id=$1`, [job])
      .then(() => 'updated')
      .catch((error) => String(error.message));
    assert.match(webUpdate, /permission denied|violates/i);

    const workerUpdate = await workerPool
      .query(`UPDATE agent_jobs SET status='REVIEW_READY' WHERE id=$1`, [job])
      .then(() => 'updated')
      .catch((error) => String(error.message));
    assert.match(workerUpdate, /finalizer|REVIEW_READY/i);

    const tampered = await getArtifactById(webPool, result.artifactId!);
    assert.ok(tampered);
    const changed = { ...tampered!, output: { greeting: 'tampered' } };
    await ownerPool.query(`UPDATE agent_artifacts SET output=$1 WHERE id=$2`, [
      JSON.stringify(changed.output),
      tampered!.id
    ]);
    const tamperedFinal = await transitionToReviewReady(
      finalizerPool,
      job,
      result.artifactId!,
      realVerifier.publicKey
    );
    assert.equal(tamperedFinal.ok, false);
    assert.match(tamperedFinal.reason ?? '', /binding|digest|signature/i);
    return 'foreign artifact, direct web/worker REVIEW_READY updates and tampered output were rejected';
  });

  await runCase('S09', 'protocol and key-custody negatives', async () => {
    const oversized = 'x'.repeat(200_000);
    assert.throws(() => parseVerifierRequest({ request: oversized }), /too large|invalid|unrecognized/i);
    assert.throws(() => parseVerifierRequest({ unknownField: true }), /unrecognized|invalid/i);
    const child = await spawnChild('worker-child.ts', {
      AR1A_DB_URL: db.workerUrl,
      AR1A_WORKER_ID: 'custody-s09',
      AR1A_LEASE_MS: '10000',
      AR1A_BARRIER_AT: String(Date.now())
    });
    assert.equal(child.output.includes('PRIVATE KEY'), false);
    return 'oversized and malformed IPC rejected; worker output contains no private key';
  });

  await runCase('S10', 'finalizer event/status atomicity', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const client = await workerPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE agent_jobs SET status='BUILDING' WHERE id=$1`, [job]);
      await client.query('COMMIT');
      assert.fail('commit should have failed without a matching event');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      assert.match(String(error), /worker transition|matching event|no event/i);
    } finally {
      client.release();
    }
    const current = await getJob(webPool, 'synthetic-a', 'demo', job);
    assert.equal(current?.status, 'QUEUED');
    return 'status update without an event rolled back atomically';
  });

  await runCase('S11', 'expired manifest is rejected at finalization time', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const result = await runWorkerOnce({
      pool: workerPool,
      workerId: 'expiry-s11',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: realVerifier,
      evidenceLifetimeMs: 800
    });
    assert.equal(result.outcome, 'REVIEW_PENDING', result.message);
    const artifact = await getArtifactById(webPool, result.artifactId!);
    assert.ok(artifact);
    const expiresAt = artifact.manifest.payload.expiresAt;
    const wait = Math.max(0, expiresAt - Date.now()) + 250;
    await delay(wait);
    const expiredFinal = await transitionToReviewReady(
      finalizerPool,
      job,
      result.artifactId!,
      realVerifier.publicKey
    );
    assert.equal(expiredFinal.ok, false);
    assert.match(expiredFinal.reason ?? '', /expired/i);
    const after = await getJob(webPool, 'synthetic-a', 'demo', job);
    assert.equal(after?.status, 'VERIFYING');
    const events = await getEvents(webPool, job);
    assert.equal(events.some((event) => event.status === 'REVIEW_READY'), false);
    traces['expired-manifest'] = {
      jobId: job,
      expiresAt,
      reason: expiredFinal.reason ?? null,
      statusAfter: after?.status ?? null,
      reviewReadyEvents: events.filter((event) => event.status === 'REVIEW_READY').length
    };
    return 'expired manifest rejected at finalization; job stayed VERIFYING and no REVIEW_READY event was written';
  });

  await runCase('S12', 'event inserted then state update fails rolls back both', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const marker = `atomicity-${randomUUID()}`;
    const client = await workerPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO agent_events (job_id, status, actor, message) VALUES ($1, 'BUILDING', 'builder', $2)`,
        [job, marker]
      );
      await client.query(`UPDATE agent_jobs SET status='REVIEW_READY' WHERE id=$1`, [job]);
      await client.query('COMMIT');
      assert.fail('commit should have failed when the paired state update was rejected');
    } catch (error) {
      assert.match(String(error), /finalizer|REVIEW_READY|matching event/i);
      await client.query('ROLLBACK').catch(() => undefined);
    } finally {
      client.release();
    }
    const eventRows = await ownerPool.query(
      `SELECT count(*)::int AS count FROM agent_events WHERE message=$1`,
      [marker]
    );
    const eventsAfter = eventRows.rows[0].count as number;
    assert.equal(eventsAfter, 0);
    const current = await getJob(webPool, 'synthetic-a', 'demo', job);
    assert.equal(current?.status, 'QUEUED');
    traces['atomicity-reverse'] = {
      jobId: job,
      marker,
      eventsAfter,
      statusAfter: current?.status ?? null
    };
    return 'event insert rolled back when the paired state update was rejected';
  });

  await runCase('S13', 'historical event cannot authorize a later direct status update', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const planning = await transitionJob(workerPool, job, 'QUEUED', 'PLANNING', 'planner', 'normal planning');
    assert.equal(planning.ok, true);
    await workerPool.query(
      `INSERT INTO agent_events (job_id, status, actor, message) VALUES ($1, 'BUILDING', 'builder', $2)`,
      [job, 'historical BUILDING event used only for replay regression setup']
    );
    const before = await getEvents(webPool, job);
    const client = await workerPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE agent_jobs SET status='BUILDING' WHERE id=$1`, [job]);
      await client.query('COMMIT');
      assert.fail('historical BUILDING event must not authorize a later direct update');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      assert.match(String(error), /current transaction|matching event/i);
    } finally {
      client.release();
    }
    const current = await getJob(webPool, 'synthetic-a', 'demo', job);
    const after = await getEvents(webPool, job);
    assert.equal(current?.status, 'PLANNING');
    assert.equal(after.length, before.length);
    assert.equal(
      after.filter((event) => event.status === 'BUILDING').length,
      before.filter((event) => event.status === 'BUILDING').length
    );
    traces['stale-event-replay'] = {
      jobId: job,
      attemptedStatus: 'BUILDING',
      statusAfter: current?.status ?? null,
      eventsBefore: before.length,
      eventsAfter: after.length
    };
    return 'stale historical event rejected; status and event history remained unchanged';
  });

  await runCase('S14', 'forced stage stop fails the durable job closed', async () => {
    await resetDatabase();
    const job = await newJob('synthetic-a', 'demo');
    const result = await runWorkerOnce({
      pool: workerPool,
      workerId: 'stage-stop-s14',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      registry: syntheticToolRegistry(),
      verifier: realVerifier,
      stopAfterStage: 'BUILDING'
    });
    assert.equal(result.outcome, 'FAILED');
    const current = await getJob(webPool, 'synthetic-a', 'demo', job);
    const events = await getEvents(webPool, job);
    assert.equal(current?.status, 'FAILED');
    assert.equal(events.at(-1)?.status, 'FAILED');
    traces['stage-stop-fail-closed'] = {
      jobId: job,
      workerOutcome: result.outcome,
      statusAfter: current?.status ?? null,
      finalEvent: events.at(-1)?.status ?? null
    };
    return 'worker failure result and durable job state both ended FAILED';
  });
} finally {
  await realVerifier.close().catch(() => undefined);
  await Promise.allSettled([ownerPool.end(), webPool.end(), workerPool.end(), finalizerPool.end()]);
  await db.close().catch(() => undefined);
}

const summary = {
  generatedAt: new Date().toISOString(),
  passed: cases.filter((entry) => entry.passed).length,
  failed: cases.filter((entry) => !entry.passed).length,
  cases,
  traces
};
writeFileSync(`${EVIDENCE}/results.json`, `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
if (summary.failed > 0) process.exitCode = 1;
