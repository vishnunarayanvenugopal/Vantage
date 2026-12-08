import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { startAr1aDatabase } from './db.js';
import { envelopeDigest } from './envelope.js';
import { submitRequest } from './request.js';
import { runWorkerOnce } from './worker.js';
import { getArtifact, getEvents, getJob, getSlot } from './store.js';
import { claimSlot, releaseSlot } from './lease.js';
import { verifyManifest } from './manifest.js';
import { spawnVerifier } from './verifier-client.js';
import { transitionToReviewReady } from './store.js';
import { SYNTHETIC_REQUEST, syntheticToolRegistry } from './synthetic.js';

// Reproducible AR1A demonstration. The worker has no signing key: signing occurs
// in a separate verifier child process. REVIEW_READY is reached only through the
// dedicated finalizer transaction, which loads and verifies the stored manifest.

const db = await startAr1aDatabase();
const ownerPool = new Pool({ connectionString: db.ownerUrl, connectionTimeoutMillis: 2000 });
const webPool = new Pool({ connectionString: db.webUrl, connectionTimeoutMillis: 2000 });
const workerPool = new Pool({ connectionString: db.workerUrl, connectionTimeoutMillis: 2000 });
const finalizerPool = new Pool({ connectionString: db.finalizerUrl, connectionTimeoutMillis: 2000 });

const session = { workspace: 'synthetic-a', owner: 'demo' };
const verifier = await spawnVerifier();

async function clearSlot(): Promise<void> {
  await ownerPool.query(
    "UPDATE agent_runtime_slot SET active_job_id=NULL, lease_expires_at=NULL, heartbeat_at=NULL WHERE slot='global'"
  );
}

try {
  await clearSlot();

  const submitted = await submitRequest(webPool, session, {
    request: SYNTHETIC_REQUEST,
    idempotencyKey: randomUUID()
  });
  if (!submitted.ok || !submitted.job) throw new Error(submitted.reason ?? 'submit failed');
  const jobId = submitted.job.id;

  const worker = await runWorkerOnce({
    pool: workerPool,
    workerId: 'demo-worker',
    leaseMs: 10_000,
    heartbeatMs: 2_000,
    registry: syntheticToolRegistry(),
    verifier
  });
  if (worker.outcome !== 'REVIEW_PENDING' || !worker.artifactId) {
    throw new Error(`worker outcome ${worker.outcome}`);
  }

  const finalization = await transitionToReviewReady(
    finalizerPool,
    jobId,
    worker.artifactId,
    verifier.publicKey
  );
  if (!finalization.ok) throw new Error(finalization.reason ?? 'finalization failed');

  const final = await getJob(webPool, session.workspace, session.owner, jobId);
  const events = await getEvents(webPool, jobId);
  const artifact = await getArtifact(webPool, session.workspace, session.owner, jobId);
  if (!final || !artifact) throw new Error('final job or artifact missing');

  const payload = artifact.manifest.payload;
  const bindings = {
    envelopeDigest: envelopeDigest(final.envelope),
    sourceDigest: payload.sourceDigest,
    planDigest: payload.planDigest,
    artifactDigest: payload.artifactDigest,
    toolRegistrationDigest: payload.toolRegistrationDigest,
    policyDigest: payload.policyDigest,
    verifierSuiteDigest: payload.verifierSuiteDigest,
    environmentDigest: payload.environmentDigest,
    observationDigest: payload.observationDigest
  };
  const manifestVerification = verifyManifest(
    artifact.manifest,
    verifier.publicKey,
    bindings,
    jobId,
    payload.createdAt
  );

  // Negative 1: identity/status spoof rejected.
  let spoof: { rejected: boolean; reason: string };
  try {
    await submitRequest(webPool, session, {
      request: SYNTHETIC_REQUEST,
      idempotencyKey: randomUUID(),
      status: 'REVIEW_READY'
    });
    spoof = { rejected: false, reason: 'spoof was accepted' };
  } catch (error) {
    spoof = { rejected: true, reason: error instanceof Error ? error.message : String(error) };
  }

  // Negative 2: a second job remains queued while the global slot is held.
  await clearSlot();
  const first = await submitRequest(webPool, session, {
    request: SYNTHETIC_REQUEST,
    idempotencyKey: randomUUID()
  });
  if (!first.ok || !first.job) throw new Error(first.reason ?? 'first submit failed');
  const holder = await claimSlot(workerPool, 'demo-holder', 60_000);
  if (!holder.job) throw new Error(`holder could not claim: ${holder.reason}`);
  const second = await submitRequest(webPool, session, {
    request: SYNTHETIC_REQUEST,
    idempotencyKey: randomUUID()
  });
  if (!second.ok || !second.job) throw new Error(second.reason ?? 'second submit failed');
  const blocked = await claimSlot(workerPool, 'demo-worker-2', 60_000);
  const held = await getSlot(ownerPool);
  const secondState = await getJob(webPool, session.workspace, session.owner, second.job.id);
  await releaseSlot(workerPool, 'demo-holder', holder.job.id).catch(() => undefined);
  await clearSlot();

  // Negative 3: tampered manifest rejected.
  const tampered = {
    ...artifact.manifest,
    payload: { ...artifact.manifest.payload, artifactDigest: 'sha256:' + '0'.repeat(64) }
  };
  const tamperedVerification = verifyManifest(tampered, verifier.publicKey, bindings, jobId, payload.createdAt);

  const output = {
    demo: 'agent-runtime-ar1a',
    generatedAt: new Date().toISOString(),
    verifier: {
      separateProcess: true,
      pid: verifier.pid,
      keyId: verifier.keyId,
      workerHoldsSigningKey: false
    },
    happyPath: {
      jobId,
      orderedEvents: events.map((event) => ({
        status: event.status,
        actor: event.actor,
        message: event.message
      })),
      finalState: final.status,
      artifactId: artifact.id,
      manifestDigest: artifact.manifestDigest,
      manifestVerification: {
        ok: manifestVerification.ok,
        reason: manifestVerification.reason ?? null
      },
      publication: artifact.publicationState
    },
    negatives: {
      identitySpoof: spoof,
      secondConcurrentJob: {
        jobId: second.job.id,
        state: secondState?.status ?? null,
        slotHeldBy: held.activeJobId ?? null,
        slotWasBusy: blocked.reason === 'slot busy'
      },
      tamperedManifest: {
        rejected: !tamperedVerification.ok,
        reason: tamperedVerification.reason ?? null
      }
    }
  };
  console.log(JSON.stringify(output, null, 2));
} finally {
  await verifier.close().catch(() => undefined);
  await Promise.allSettled([
    ownerPool.end(),
    webPool.end(),
    workerPool.end(),
    finalizerPool.end()
  ]);
  await db.close();
}
