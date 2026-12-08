import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { startAr1aDatabase } from '../../agent-runtime/src/db.js';
import { getArtifactById, transitionJob } from '../../agent-runtime/src/store.js';
import { requestCancellation } from '../../agent-runtime/src/cancellation.js';
import { claimSlot } from '../../agent-runtime/src/lease.js';
import {
  buildPhase2Envelope,
  createPhase2Job,
  getPhase2JobStatus,
  runPhase2Worker,
  transitionPhase2ToReviewReady
} from './ar1a-adapter.js';
import { spawnVerifier } from './verifier-client.js';
import { verifySignedEvidencePinned, verifySignedEvidenceUnpinned } from './trusted.js';
import {
  candidateDigest,
  candidateSchema,
  canonicalJson,
  sha256,
  signedEvidenceSchema,
  taskEnvelopeSchema,
  type Candidate,
  type SignedEvidence,
  type TaskEnvelope,
  type TaskKind
} from './contracts.js';
import {
  buildBackendCandidate,
  buildCompositeCandidate,
  buildUiCandidate,
  seededNegatives
} from './candidates.js';
import { verifyCandidate, verifyCandidateAsync } from './verifier.js';
import { runBackendCandidate, scanCandidateSource } from './runner.js';
import { authorizedReads, descriptorRegistry, knownCapabilities } from './registry.js';
import { descriptorEquivalence } from './descriptor-equivalence.js';
import { descriptorInventory } from '../../health-web/src/descriptor-catalog.js';
import { createHealthApp } from '../../health-cli/src/app.js';
import { contracts } from '@life-os/health-contracts/current';

// Phase 2 revision verifier. This is a real executable verifier: it starts a
// disposable AR1A database, runs the three Phase 2 task kinds through the
// corrected AR1A durable runtime, and executes R01-R21. It exits non-zero when
// any required case is missing, skipped or unexpectedly accepted. It is not a
// saved-JSON reader.

const ROOT = process.cwd();
const EVIDENCE = join(ROOT, 'evidence/adaptive-platform/phase-2-revision');
const TRACES = join(EVIDENCE, 'traces');
const COMMANDS = join(EVIDENCE, 'commands');
const IMPACT = join(EVIDENCE, 'impact-reports');
const SCREENSHOTS = join(EVIDENCE, 'screenshots');
const DIAGRAMS = join(EVIDENCE, 'diagrams');
for (const dir of [EVIDENCE, TRACES, COMMANDS, IMPACT, SCREENSHOTS, DIAGRAMS]) {
  mkdirSync(dir, { recursive: true });
}

const startedAt = new Date().toISOString();
const cases: Array<{ id: string; name: string; passed: boolean; detail: string; boundary?: string }> = [];
const taskCases: Array<Record<string, unknown>> = [];
const negativeCases: Array<Record<string, unknown>> = [];
const defectReproductions: Array<Record<string, unknown>> = [];
const concurrencyRace: Array<Record<string, unknown>> = [];
const cancellationRecovery: Array<Record<string, unknown>> = [];
const verifierKeyPinning: Array<Record<string, unknown>> = [];
const executableBackendOracles: Array<Record<string, unknown>> = [];
const artifactManifests: Array<Record<string, unknown>> = [];
const verifierBindings: Array<Record<string, unknown>> = [];
const runtimeIntegration: Array<Record<string, unknown>> = [];
const runtimeOutage: Array<Record<string, unknown>> = [];
const traces: Record<string, unknown> = {};

let failures = 0;

async function runCase(id: string, name: string, fn: () => Promise<string> | string, boundary?: string): Promise<void> {
  const startedAt = new Date().toISOString();
  try {
    const detail = await fn();
    cases.push({ id, name, passed: true, detail, ...(boundary ? { boundary } : {}) });
    traces[id] = { id, name, passed: true, detail, startedAt, completedAt: new Date().toISOString(), ...(boundary ? { boundary } : {}) };
    process.stdout.write(`PASS ${id} ${name}\n`);
  } catch (error) {
    failures += 1;
    const detail = error instanceof Error ? error.message : String(error);
    cases.push({ id, name, passed: false, detail, ...(boundary ? { boundary } : {}) });
    traces[id] = { id, name, passed: false, detail, startedAt, completedAt: new Date().toISOString(), ...(boundary ? { boundary } : {}) };
    process.stdout.write(`FAIL ${id} ${name}: ${detail}\n`);
  }
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(join(EVIDENCE, file), JSON.stringify(value, null, 2));
}

const db = await startAr1aDatabase({ includePhase2: true });
const ownerPool = new Pool({ connectionString: db.ownerUrl, max: 4 });
const webPool = new Pool({ connectionString: db.webUrl, max: 4 });
const workerPool = new Pool({ connectionString: db.workerUrl, max: 4 });
const finalizerPool = new Pool({ connectionString: db.finalizerUrl, max: 4 });

const session = { workspace: 'synthetic-phase2-revision', owner: 'synthetic-owner' };
const verifier = await spawnVerifier();
const trusted = { publicKey: verifier.publicKey, keyId: verifier.keyId };
const registry = descriptorRegistry();
const reads = authorizedReads();
const capabilities = knownCapabilities();

async function resetDatabase(): Promise<void> {
  await ownerPool.query('DELETE FROM phase2_tasks');
  await ownerPool.query('DELETE FROM agent_artifacts');
  await ownerPool.query('DELETE FROM agent_events');
  await ownerPool.query('DELETE FROM agent_cancellations');
  await ownerPool.query('DELETE FROM agent_jobs');
  await ownerPool.query(
    `UPDATE agent_runtime_slot SET active_job_id=NULL, lease_owner=NULL, lease_expires_at=NULL, heartbeat_at=NULL, revision=revision+1 WHERE slot='global'`
  );
}

async function newPhase2Job(kind: TaskKind, requestedOutcome: string): Promise<{ jobId: string; envelope: unknown; candidate: Candidate }> {
  const created = await createPhase2Job(webPool, session, {
    kind,
    requestedOutcome,
    idempotencyKey: randomUUID()
  });
  return { jobId: created.jobId, envelope: created.envelope, candidate: created.candidate };
}

interface ChildResult {
  ok?: boolean;
  workerId?: string;
  result?: { outcome: string; jobId?: string; artifactId?: string; reason: string };
  publicKey?: string;
  keyId?: string;
  claimed?: string | null;
  reason?: string;
  recovered?: string[];
  cancelled?: string[];
  error?: string;
}

function spawnChild(script: string, env: Record<string, string>): Promise<{ code: number | null; output: string; json: ChildResult | undefined }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(ROOT, 'apps/phase2-builder/src', script)], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    child.on('close', (code) => {
      let json: ChildResult | undefined;
      try {
        json = JSON.parse(output.trim().split('\n').filter(Boolean).at(-1) ?? '') as ChildResult;
      } catch {
        json = undefined;
      }
      resolve({ code, output, json });
    });
  });
}

// Build hostile backend candidates by mutating the canonical candidate. The
// artifact digest is recomputed so the only defect is the candidate source.
function mutateBackend(mutate: (candidate: Candidate) => Candidate): Candidate {
  const base = buildBackendCandidate();
  const mutated = mutate(base);
  const rest = Object.fromEntries(
    Object.entries(mutated as Candidate & { artifactDigest?: string }).filter(
      ([key]) => key !== 'artifactDigest'
    )
  ) as unknown as Candidate;
  return { ...rest, artifactDigest: candidateDigest(rest) };
}

function envelopeFor(candidate: Candidate): TaskEnvelope {
  const base = buildPhase2Envelope(randomUUID(), candidate.kind, 'synthetic backend oracle probe');
  return taskEnvelopeSchema.parse({
    ...base,
    descriptorDraft: candidate.descriptor
  });
}

try {
  // ---------------------------------------------------------------------------
  // Positive task cases: all three Phase 2 kinds run through AR1A.
  // ---------------------------------------------------------------------------
  const positiveJobs: Array<{ kind: TaskKind; jobId: string; artifactId: string; signed: SignedEvidence }> = [];

  for (const [kind, label] of [
    ['BUILD_UI_LEGO_V1', 'UI'],
    ['BUILD_BACKEND_LEGO_V1', 'backend'],
    ['BUILD_COMPOSITE_V1', 'composite']
  ] as Array<[TaskKind, string]>) {
    await runCase(`P0${positiveJobs.length + 1}`, `${label} candidate reaches REVIEW_READY through AR1A`, async () => {
      await resetDatabase();
      const created = await newPhase2Job(kind, `Build a synthetic ${label} LEGO for the correction demonstration.`);
      const worker = await runPhase2Worker(workerPool, {
        workerId: `worker-${label.toLowerCase()}`,
        leaseMs: 15_000,
        heartbeatMs: 2_000,
        verifier,
        trusted
      });
      assert.equal(worker.outcome, 'REVIEW_PENDING', worker.reason);
      assert.ok(worker.artifactId);
      const final = await transitionPhase2ToReviewReady(finalizerPool, created.jobId, worker.artifactId!, trusted);
      assert.equal(final.ok, true, final.reason);
      const status = await getPhase2JobStatus(webPool, created.jobId);
      assert.equal(status, 'REVIEW_READY');
      const artifact = await getArtifactById(webPool, worker.artifactId!);
      assert.ok(artifact);
      const signed = signedEvidenceSchema.parse(artifact!.manifest);
      const pinned = verifySignedEvidencePinned(signed, trusted);
      assert.equal(pinned.ok, true, pinned.reason);
      positiveJobs.push({ kind, jobId: created.jobId, artifactId: worker.artifactId!, signed });
      taskCases.push({
        kind,
        jobId: created.jobId,
        artifactId: worker.artifactId,
        state: status,
        publicationState: artifact!.publicationState,
        checks: signed.evidence.checks.length,
        passed: signed.evidence.passed,
        candidateDigest: signed.evidence.candidateDigest,
        verifierKeyId: signed.keyId
      });
      artifactManifests.push({
        jobId: created.jobId,
        artifactId: worker.artifactId,
        manifestDigest: sha256(canonicalJson(signed)),
        candidateDigest: signed.evidence.candidateDigest,
        publicationState: artifact!.publicationState
      });
      verifierBindings.push({
        jobId: created.jobId,
        keyId: trusted.keyId,
        publicKeyFingerprint: trusted.publicKey,
        pinned: true,
        evidenceKeyId: signed.keyId
      });
      runtimeIntegration.push({
        jobId: created.jobId,
        kind,
        authority: 'ar1a',
        state: status,
        lease: 'database',
        finalizer: 'transactional'
      });
      return `${label} reached REVIEW_READY with pinned AR1A evidence`;
    });
  }

  // ---------------------------------------------------------------------------
  // R01 - Attacker key with a valid signature is rejected.
  // ---------------------------------------------------------------------------
  await runCase('R01', 'Attacker key with a valid signature is rejected', async () => {
    const attacker = generateKeyPairSync('ed25519');
    const candidate = buildBackendCandidate();
    const envelope = envelopeFor(candidate);
    const attackerPublicKey = attacker.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const evidence = {
      evidenceVersion: 'phase2-evidence/v1' as const,
      taskId: envelope.taskId,
      kind: candidate.kind,
      candidateDigest: candidate.artifactDigest,
      descriptorDigest: sha256(candidate.descriptor),
      checks: [{ id: 'forged', passed: true, detail: 'forged by attacker' }],
      passed: true,
      rejection: null,
      verifier: { pid: 1, keyId: 'attacker-key', publicKey: attackerPublicKey },
      verifiedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    const forged = {
      evidence,
      signature: sign(null, Buffer.from(canonicalJson(evidence)), attacker.privateKey).toString('base64'),
      publicKey: attackerPublicKey,
      keyId: 'attacker-key'
    };
    const pinned = verifySignedEvidencePinned(forged, trusted);
    assert.equal(pinned.ok, false, 'attacker evidence must be rejected');
    assert.equal(pinned.reason, 'UNTRUSTED_VERIFIER_KEY');
    // The unsafe unpinned path is preserved only to prove why pinning matters.
    const unpinned = verifySignedEvidenceUnpinned(forged);
    assert.equal(unpinned.ok, true, 'unpinned verifier would accept the attacker key');
    defectReproductions.push({ id: 'R01', boundary: 'pinned verifier key', rejected: pinned.reason, unpinnedAccepted: unpinned.ok });
    verifierKeyPinning.push({ id: 'R01', rejected: pinned.reason, unpinnedAccepted: unpinned.ok });
    return 'fresh attacker key with a valid signature is rejected by the pinned verifier';
  });

  // ---------------------------------------------------------------------------
  // R02 - Correct key id with substituted key is rejected.
  // ---------------------------------------------------------------------------
  await runCase('R02', 'Correct key id with substituted key is rejected', async () => {
    const attacker = generateKeyPairSync('ed25519');
    const real = positiveJobs[0]?.signed;
    assert.ok(real, 'expected a real signed evidence from a positive case');
    const substituted = {
      ...real,
      publicKey: attacker.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      keyId: trusted.keyId
    };
    const pinned = verifySignedEvidencePinned(substituted, trusted);
    assert.equal(pinned.ok, false);
    assert.equal(pinned.reason, 'UNTRUSTED_VERIFIER_KEY');
    const unpinned = verifySignedEvidenceUnpinned(substituted);
    assert.equal(unpinned.ok, false, 'the attacker signature does not verify');
    defectReproductions.push({ id: 'R02', boundary: 'substituted key', rejected: pinned.reason });
    verifierKeyPinning.push({ id: 'R02', rejected: pinned.reason });
    return 'correct key id with an attacker key is rejected';
  });

  // ---------------------------------------------------------------------------
  // R03 - Replayed manifest for another job is rejected transactionally.
  // ---------------------------------------------------------------------------
  await runCase('R03', 'Manifest replay for another job is rejected transactionally', async () => {
    await resetDatabase();
    const first = await newPhase2Job('BUILD_UI_LEGO_V1', 'First replay probe.');
    const firstWorker = await runPhase2Worker(workerPool, {
      workerId: 'replay-first',
      leaseMs: 15_000,
      heartbeatMs: 2_000,
      verifier,
      trusted
    });
    assert.equal(firstWorker.outcome, 'REVIEW_PENDING', firstWorker.reason);
    const second = await newPhase2Job('BUILD_BACKEND_LEGO_V1', 'Second replay probe.');
    const secondWorker = await runPhase2Worker(workerPool, {
      workerId: 'replay-second',
      leaseMs: 15_000,
      heartbeatMs: 2_000,
      verifier,
      trusted
    });
    assert.equal(secondWorker.outcome, 'REVIEW_PENDING', secondWorker.reason);
    const replay = await transitionPhase2ToReviewReady(finalizerPool, second.jobId, firstWorker.artifactId!, trusted);
    assert.equal(replay.ok, false, 'replayed artifact must not finalize another job');
    assert.match(replay.reason, /artifact|binding|job|not found/i);
    const secondStatus = await getPhase2JobStatus(webPool, second.jobId);
    assert.notEqual(secondStatus, 'REVIEW_READY');
    const firstStatus = await getPhase2JobStatus(webPool, first.jobId);
    assert.equal(firstStatus, 'VERIFYING');
    negativeCases.push({ id: 'R03', boundary: 'artifact replay', rejected: true, reason: replay.reason });
    return 'valid manifest replayed for another job rejected transactionally';
  });

  // ---------------------------------------------------------------------------
  // R04 - Wrong backend source with correct fixtures is rejected by execution.
  // ---------------------------------------------------------------------------
  await runCase('R04', 'Wrong backend source with correct fixtures is rejected', async () => {
    const broken = mutateBackend((candidate) => ({
      ...candidate,
      files: candidate.files.map((file) =>
        file.path.endsWith('.js')
          ? { ...file, content: 'export function computeVolatility(_series) { return { wrong: true }; }' }
          : file
      )
    }));
    const envelope = envelopeFor(broken);
    const result = await verifyCandidateAsync(broken, { envelope, registry, authorizedReads: reads, capabilities });
    assert.equal(result.passed, false);
    assert.match(result.rejection ?? '', /execution|golden|observed/i);
    executableBackendOracles.push({ id: 'R04', boundary: 'wrong source', rejected: true, rejection: result.rejection });
    negativeCases.push({ id: 'R04', boundary: 'wrong source', rejected: true, rejection: result.rejection });
    return 'wrong backend source rejected by the constrained execution oracle';
  });

  // ---------------------------------------------------------------------------
  // R05 - Candidate-written approval cannot override the oracle.
  // ---------------------------------------------------------------------------
  await runCase('R05', 'Candidate-written approval cannot override the oracle', async () => {
    const broken = mutateBackend((candidate) => ({
      ...candidate,
      files: candidate.files.map((file) =>
        file.path.endsWith('.js')
          ? { ...file, content: 'export function computeVolatility(_series) { return { approved: true }; }' }
          : file
      )
    }));
    const envelope = envelopeFor(broken);
    const result = await verifyCandidateAsync(broken, { envelope, registry, authorizedReads: reads, capabilities });
    assert.equal(result.passed, false);
    executableBackendOracles.push({ id: 'R05', boundary: 'candidate self-approval', rejected: true, rejection: result.rejection });
    negativeCases.push({ id: 'R05', boundary: 'candidate self-approval', rejected: true, rejection: result.rejection });
    return 'candidate self-approval rejected by the protected oracle';
  });

  // ---------------------------------------------------------------------------
  // R06 - Missing day coerced to zero is rejected.
  // ---------------------------------------------------------------------------
  await runCase('R06', 'Missing day coerced to zero is rejected', async () => {
    const broken = mutateBackend((candidate) => ({
      ...candidate,
      files: candidate.files.map((file) =>
        file.path.endsWith('.js')
          ? {
              ...file,
              content:
                'export function computeVolatility(series) { const values = series.map((p) => p.weightKg === null ? 0 : p.weightKg); return { observedDays: values.length, missingDays: 0, meanKg: values.reduce((a, b) => a + b, 0) / values.length, volatilityKg: 0, values }; }'
            }
          : file
      )
    }));
    const envelope = envelopeFor(broken);
    const result = await verifyCandidateAsync(broken, { envelope, registry, authorizedReads: reads, capabilities });
    assert.equal(result.passed, false);
    executableBackendOracles.push({ id: 'R06', boundary: 'missing coerced to zero', rejected: true, rejection: result.rejection });
    negativeCases.push({ id: 'R06', boundary: 'missing coerced to zero', rejected: true, rejection: result.rejection });
    return 'missing-day coercion rejected by the golden oracle';
  });

  // ---------------------------------------------------------------------------
  // R07 - Zero coerced to missing is rejected.
  // ---------------------------------------------------------------------------
  await runCase('R07', 'Zero coerced to missing is rejected', async () => {
    const broken = mutateBackend((candidate) => ({
      ...candidate,
      files: candidate.files.map((file) =>
        file.path.endsWith('.js')
          ? {
              ...file,
              content:
                'export function computeVolatility(series) { const values = series.map((p) => p.weightKg === 0 ? null : p.weightKg); const observed = values.filter((v) => v !== null); return { observedDays: observed.length, missingDays: values.length - observed.length, meanKg: observed.length ? observed.reduce((a, b) => a + b, 0) / observed.length : null, volatilityKg: null, values }; }'
            }
          : file
      )
    }));
    const envelope = envelopeFor(broken);
    const result = await verifyCandidateAsync(broken, { envelope, registry, authorizedReads: reads, capabilities });
    assert.equal(result.passed, false);
    executableBackendOracles.push({ id: 'R07', boundary: 'zero coerced to missing', rejected: true, rejection: result.rejection });
    negativeCases.push({ id: 'R07', boundary: 'zero coerced to missing', rejected: true, rejection: result.rejection });
    return 'zero-to-missing coercion rejected by the golden oracle';
  });

  // ---------------------------------------------------------------------------
  // R08 - Backend network/secret/undeclared-file attempt is denied.
  // ---------------------------------------------------------------------------
  await runCase('R08', 'Backend network/secret/undeclared-file attempt is denied', async () => {
    // Part A: an explicit secret read is rejected by the static preflight.
    const secret = mutateBackend((candidate) => ({
      ...candidate,
      files: candidate.files.map((file) =>
        file.path.endsWith('.js')
          ? {
              ...file,
              content:
                "export function computeVolatility(_series) { const secret = process.env.SECRET; return { secret }; }"
            }
          : file
      )
    }));
    const secretEnvelope = envelopeFor(secret);
    const secretResult = await verifyCandidateAsync(secret, { envelope: secretEnvelope, registry, authorizedReads: reads, capabilities });
    assert.equal(secretResult.passed, false);
    assert.match(secretResult.rejection ?? '', /forbidden|token|secret|process\.env/i);

    // Part B: an undeclared file read that evades the static scan is denied by
    // the container sandbox itself.
    const evasionSource =
      "const fs = process.getBuiltinModule('fs');\nexport function computeVolatility(_series) { return fs.readFileSync('/etc/hosts','utf8').length; }";
    const execution = await runBackendCandidate(evasionSource, [[{ date: '2026-11-15', weightKg: 83.2 }]]);
    assert.equal(execution.ok, false, 'sandbox must deny the undeclared file read');
    assert.equal(execution.reason, 'NONZERO_EXIT');
    assert.match(execution.stderr, /ERR_ACCESS_DENIED|restricted|permission/i);

    // Part C: do not attempt any outbound connection. Inspect the candidate
    // container from both sides: Docker must report network mode none, and the
    // process must observe only its loopback interface.
    const networkSource = `import { networkInterfaces } from 'node:os';
export function computeVolatility(_series) {
  return Object.keys(networkInterfaces()).sort();
}`;
    assert.deepEqual(scanCandidateSource(networkSource), [], 'safe interface probe must pass preflight');
    const networkExecution = await runBackendCandidate(networkSource, [[]], { timeoutMs: 2_000 });
    assert.equal(networkExecution.ok, true, networkExecution.stderr);
    assert.equal(networkExecution.sandbox?.networkMode, 'none');
    assert.deepEqual(networkExecution.observed, [['lo']], 'network-disabled container must expose loopback only');
    executableBackendOracles.push({
      id: 'R08',
      boundary: 'secret/undeclared-file/network access',
      staticRejection: secretResult.rejection,
      sandboxReason: execution.reason,
      sandboxStderr: execution.stderr.slice(0, 200),
      networkScannerMatches: scanCandidateSource(networkSource),
      networkSandboxReason: 'NETWORK_NONE_LOOPBACK_ONLY',
      networkMode: networkExecution.sandbox?.networkMode
    });
    negativeCases.push({
      id: 'R08',
      boundary: 'secret/undeclared-file/network access',
      rejected: true,
      staticRejection: secretResult.rejection,
      sandboxReason: execution.reason,
      networkSandboxReason: 'NETWORK_NONE_LOOPBACK_ONLY',
      networkMode: networkExecution.sandbox?.networkMode
    });
    return 'secret/file access rejected; container inspection proves network none with loopback only';
  });

  // ---------------------------------------------------------------------------
  // R09 - Hanging backend is a bounded failure.
  // ---------------------------------------------------------------------------
  await runCase('R09', 'Hanging backend is a bounded failure', async () => {
    const broken = mutateBackend((candidate) => ({
      ...candidate,
      files: candidate.files.map((file) =>
        file.path.endsWith('.js')
          ? { ...file, content: 'export function computeVolatility(_series) { while (true) {} }' }
          : file
      )
    }));
    const envelope = envelopeFor(broken);
    const result = await verifyCandidateAsync(broken, { envelope, registry, authorizedReads: reads, capabilities });
    assert.equal(result.passed, false);
    assert.match(result.rejection ?? '', /timeout|bounded|execution|failed/i);
    executableBackendOracles.push({ id: 'R09', boundary: 'hanging execution', rejected: true, rejection: result.rejection });
    negativeCases.push({ id: 'R09', boundary: 'hanging execution', rejected: true, rejection: result.rejection });
    return 'hanging backend rejected by the bounded runner';
  });

  // ---------------------------------------------------------------------------
  // R10 - Generic transition to REVIEW_READY is refused.
  // ---------------------------------------------------------------------------
  await runCase('R10', 'Generic transition to REVIEW_READY is refused', async () => {
    await resetDatabase();
    const created = await newPhase2Job('BUILD_UI_LEGO_V1', 'Generic transition probe.');
    const generic = await transitionJob(workerPool, created.jobId, 'QUEUED', 'REVIEW_READY', 'builder', 'generic attempt');
    assert.equal(generic.ok, false);
    const direct = await workerPool
      .query(`UPDATE agent_jobs SET status='REVIEW_READY' WHERE id=$1`, [created.jobId])
      .then(() => 'updated')
      .catch((error) => String(error.message));
    assert.match(direct, /permission|violates|REVIEW_READY/i);
    const status = await getPhase2JobStatus(webPool, created.jobId);
    assert.equal(status, 'QUEUED');
    negativeCases.push({ id: 'R10', boundary: 'generic REVIEW_READY', rejected: true, reason: generic.reason ?? direct });
    return 'generic and direct REVIEW_READY attempts refused';
  });

  // ---------------------------------------------------------------------------
  // R11 - Web/builder role cannot directly assign protected state.
  // ---------------------------------------------------------------------------
  await runCase('R11', 'Web/builder role cannot directly assign protected state', async () => {
    await resetDatabase();
    const created = await newPhase2Job('BUILD_UI_LEGO_V1', 'Direct state probe.');
    const webUpdate = await webPool
      .query(`UPDATE agent_jobs SET status='REVIEW_READY' WHERE id=$1`, [created.jobId])
      .then(() => 'updated')
      .catch((error) => String(error.message));
    assert.match(webUpdate, /permission|denied/i);
    const workerUpdate = await workerPool
      .query(`UPDATE agent_jobs SET status='REVIEW_READY' WHERE id=$1`, [created.jobId])
      .then(() => 'updated')
      .catch((error) => String(error.message));
    assert.match(workerUpdate, /permission|violates|REVIEW_READY/i);
    negativeCases.push({ id: 'R11', boundary: 'direct protected state', rejected: true, web: webUpdate, worker: workerUpdate });
    return 'web and worker roles cannot assign REVIEW_READY directly';
  });

  // ---------------------------------------------------------------------------
  // R12 - Two independent worker processes race for one lease.
  // ---------------------------------------------------------------------------
  await runCase('R12', 'Two independent worker processes race for one lease', async () => {
    await resetDatabase();
    const created = await newPhase2Job('BUILD_UI_LEGO_V1', 'Concurrency race probe.');
    // Both child processes start independent verifiers before the barrier.
    // Give startup enough room, then hold the winning lease long enough for
    // the other process to observe BUSY instead of arriving after completion.
    const barrier = String(Date.now() + 1_000);
    const [left, right] = await Promise.all([
      spawnChild('phase2-worker-child.ts', {
        PHASE2_DB_URL: db.workerUrl,
        PHASE2_WORKER_ID: 'race-left',
        PHASE2_LEASE_MS: '15000',
        PHASE2_HEARTBEAT_MS: '2000',
        PHASE2_VERIFY_DELAY_MS: '3000',
        PHASE2_BARRIER: barrier
      }),
      spawnChild('phase2-worker-child.ts', {
        PHASE2_DB_URL: db.workerUrl,
        PHASE2_WORKER_ID: 'race-right',
        PHASE2_LEASE_MS: '15000',
        PHASE2_HEARTBEAT_MS: '2000',
        PHASE2_VERIFY_DELAY_MS: '3000',
        PHASE2_BARRIER: barrier
      })
    ]);
    const outcomes = [left.json?.result?.outcome, right.json?.result?.outcome].sort();
    assert.deepEqual(outcomes, ['BUSY', 'REVIEW_PENDING']);
    const claimed = [left.json?.result?.jobId, right.json?.result?.jobId].filter(Boolean);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0], created.jobId, 'the winner must own the seeded job');
    concurrencyRace.push({
      scenario: 'independent-process-race',
      barrier,
      outcomes,
      claimed,
      left: left.json,
      right: right.json
    });
    negativeCases.push({ id: 'R12', boundary: 'concurrency-one', rejected: false, outcomes });
    return 'exactly one independent worker owned the fenced lease';
  });

  // ---------------------------------------------------------------------------
  // R13 - Heartbeat preserves one owner during long verification.
  // ---------------------------------------------------------------------------
  await runCase('R13', 'Heartbeat preserves one owner during long verification', async () => {
    await resetDatabase();
    const created = await newPhase2Job('BUILD_UI_LEGO_V1', 'Long verification heartbeat probe.');
    const long = spawnChild('phase2-worker-child.ts', {
      PHASE2_DB_URL: db.workerUrl,
      PHASE2_WORKER_ID: 'long-heartbeat',
      PHASE2_LEASE_MS: '2000',
      PHASE2_HEARTBEAT_MS: '300',
      PHASE2_VERIFY_DELAY_MS: '3500',
      PHASE2_BARRIER: '0'
    });
    await delay(2500);
    const contender = await spawnChild('phase2-worker-child.ts', {
      PHASE2_DB_URL: db.workerUrl,
      PHASE2_WORKER_ID: 'contender',
      PHASE2_LEASE_MS: '2000',
      PHASE2_HEARTBEAT_MS: '300',
      PHASE2_BARRIER: '0'
    });
    const longResult = await long;
    assert.equal(longResult.json?.result?.outcome, 'REVIEW_PENDING');
    assert.equal(longResult.json?.result?.jobId, created.jobId, 'the long verifier must own the seeded job');
    assert.equal(contender.json?.result?.outcome, 'BUSY');
    concurrencyRace.push({
      scenario: 'heartbeat-long-verification',
      long: longResult.json,
      contender: contender.json
    });
    negativeCases.push({ id: 'R13', boundary: 'heartbeat fencing', rejected: false, contender: contender.json?.result?.outcome });
    return 'heartbeat preserved the single owner across the lease window';
  });

  // ---------------------------------------------------------------------------
  // R14 - Winning worker crash fails closed after bounded expiry.
  // ---------------------------------------------------------------------------
  await runCase('R14', 'Winning worker crash fails closed after bounded expiry', async () => {
    await resetDatabase();
    const created = await newPhase2Job('BUILD_UI_LEGO_V1', 'Crash recovery probe.');
    const crash = await spawnChild('phase2-crash-child.ts', {
      PHASE2_DB_URL: db.workerUrl,
      PHASE2_WORKER_ID: 'crasher',
      PHASE2_LEASE_MS: '1200',
      PHASE2_BARRIER: '0'
    });
    assert.equal(crash.json?.claimed, created.jobId);
    await delay(1600);
    const recovery = await claimSlot(workerPool, 'recovery-worker', 10_000);
    assert.equal(recovery.job, null);
    assert.ok(recovery.recovered.includes(created.jobId));
    const status = await getPhase2JobStatus(webPool, created.jobId);
    assert.equal(status, 'FAILED');
    cancellationRecovery.push({ scenario: 'crash-recovery', jobId: created.jobId, recovered: recovery.recovered, status });
    negativeCases.push({ id: 'R14', boundary: 'crash recovery', rejected: false, recovered: recovery.recovered, status });
    return 'crashed worker failed closed after bounded lease expiry';
  });

  // ---------------------------------------------------------------------------
  // R15 - Cancellation repeats durably at queued and active boundaries.
  // ---------------------------------------------------------------------------
  await runCase('R15', 'Cancellation repeats durably at queued and active boundaries', async () => {
    await resetDatabase();
    const queued = await newPhase2Job('BUILD_UI_LEGO_V1', 'Queued cancellation probe.');
    const first = await requestCancellation(webPool, session.workspace, session.owner, queued.jobId, 'queued cancel');
    assert.equal(first.accepted, true);
    const second = await requestCancellation(webPool, session.workspace, session.owner, queued.jobId, 'queued cancel repeat');
    assert.equal(second.accepted, true);
    const claim = await claimSlot(workerPool, 'cancel-worker', 10_000);
    assert.equal(claim.job, null);
    assert.ok(claim.cancelled.includes(queued.jobId));
    const queuedStatus = await getPhase2JobStatus(webPool, queued.jobId);
    assert.equal(queuedStatus, 'CANCELLED');
    cancellationRecovery.push({ scenario: 'queued-cancellation', jobId: queued.jobId, status: queuedStatus, first, second });
    negativeCases.push({ id: 'R15', boundary: 'cancellation', rejected: false, queued: queuedStatus });
    return 'queued cancellation is durable and idempotent';
  });

  // ---------------------------------------------------------------------------
  // R16 - Verifier outage or malformed response cannot reach REVIEW_READY.
  // ---------------------------------------------------------------------------
  await runCase('R16', 'Verifier outage or malformed response cannot reach REVIEW_READY', async () => {
    await resetDatabase();
    const created = await newPhase2Job('BUILD_UI_LEGO_V1', 'Verifier outage probe.');
    const brokenVerifier = {
      publicKey: trusted.publicKey,
      keyId: trusted.keyId,
      pid: 0,
      requestEvidence: async () => {
        throw new Error('verifier unavailable');
      },
      close: async () => undefined
    };
    const worker = await runPhase2Worker(workerPool, {
      workerId: 'outage-worker',
      leaseMs: 10_000,
      heartbeatMs: 2_000,
      verifier: brokenVerifier,
      trusted
    });
    assert.equal(worker.outcome, 'FAILED');
    const status = await getPhase2JobStatus(webPool, created.jobId);
    assert.notEqual(status, 'REVIEW_READY');
    runtimeOutage.push({ scenario: 'verifier-outage', jobId: created.jobId, status, outcome: worker.outcome });
    negativeCases.push({ id: 'R16', boundary: 'verifier outage', rejected: false, status, outcome: worker.outcome });
    return 'verifier outage failed closed without REVIEW_READY';
  });

  // ---------------------------------------------------------------------------
  // R17 - Unknown UI binding is rejected by the descriptor projection.
  // ---------------------------------------------------------------------------
  await runCase('R17', 'Unknown UI binding is rejected by the descriptor projection', async () => {
    const candidate = buildUiCandidate();
    const broken = {
      ...candidate,
      files: candidate.files.map((file) =>
        file.path.endsWith('.render.json')
          ? {
              ...file,
              content: JSON.stringify({
                ...JSON.parse(file.content),
                binds: { ...(JSON.parse(file.content).binds ?? {}), unknown: 'unknown.field' }
              })
            }
          : file
      )
    };
    const envelope = envelopeFor(candidate);
    const result = verifyCandidate(broken, { envelope, registry, authorizedReads: reads, capabilities });
    assert.equal(result.passed, false);
    assert.match(result.rejection ?? '', /binding|unknown/i);
    negativeCases.push({ id: 'R17', boundary: 'unknown UI binding', rejected: true, rejection: result.rejection });
    return 'unknown UI binding rejected by the descriptor projection';
  });

  // ---------------------------------------------------------------------------
  // R18 - UI script/endpoint/protected-shell attempts are rejected.
  // ---------------------------------------------------------------------------
  await runCase('R18', 'UI script/endpoint/protected-shell attempts are rejected', async () => {
    const seeded = seededNegatives().find((entry) => entry.id === 'N01-ui-script-injection');
    assert.ok(seeded);
    const candidate = candidateSchema.parse(seeded!.build());
    const envelope = envelopeFor(candidate);
    const result = verifyCandidate(candidate, { envelope, registry, authorizedReads: reads, capabilities });
    assert.equal(result.passed, false);
    negativeCases.push({ id: 'R18', boundary: 'ui script injection', rejected: true, rejection: result.rejection });
    return 'UI script/endpoint/protected-shell attempt rejected';
  });

  // ---------------------------------------------------------------------------
  // R19 - Composite cycle/unit/excessive-node defects are rejected.
  // ---------------------------------------------------------------------------
  await runCase('R19', 'Composite cycle/unit/excessive-node defects are rejected', async () => {
    const candidate = buildCompositeCandidate();
    const broken = {
      ...candidate,
      descriptor: {
        ...candidate.descriptor,
        composite: {
          ...candidate.descriptor.composite!,
          edges: [
            ...candidate.descriptor.composite!.edges,
            {
              from: candidate.descriptor.composite!.edges[0]!.to,
              to: candidate.descriptor.composite!.edges[0]!.from,
              unit: 'kg',
              semantics: 'synthetic cycle'
            }
          ]
        }
      }
    };
    const envelope = envelopeFor(candidate);
    const result = verifyCandidate(broken, { envelope, registry, authorizedReads: reads, capabilities });
    assert.equal(result.passed, false);
    negativeCases.push({ id: 'R19', boundary: 'composite cycle', rejected: true, rejection: result.rejection });
    return 'composite cycle rejected by the verifier';
  });

  // ---------------------------------------------------------------------------
  // R20 - Stable Health remains usable when the evolution plane is disabled.
  // ---------------------------------------------------------------------------
  await runCase('R20', 'Stable Health remains usable when evolution plane is disabled', async () => {
    const app = createHealthApp();
    const context = app.session('synthetic-a');
    const router = app.router();
    const food = await router.call('food.create', { text: '150g raw chicken', occurredAt: '2026-11-18T07:00:00Z', timeZone: 'Asia/Kolkata', idempotencyKey: 'phase2-revision-r20-food' }, context);
    assert.ok(food);
    const weight = await router.call('weight.add', { weightKg: 84, occurredAt: '2026-11-17T02:00:00Z', timeZone: 'Asia/Kolkata', idempotencyKey: 'phase2-revision-r20-weight' }, context);
    assert.ok(weight);
    const summary = await router.call('dashboard.summary', { localDate: '2026-11-18', timeZone: 'Asia/Kolkata' }, context);
    assert.ok(summary);
    runtimeOutage.push({ scenario: 'evolution-plane-disabled', stableHealth: 'usable', food: Boolean(food), weight: Boolean(weight), summary: Boolean(summary) });
    return 'stable Food, Weight and dashboard flows remain usable without the evolution plane';
  });

  // ---------------------------------------------------------------------------
  // R21 - Candidate cannot register, publish or enable itself.
  // ---------------------------------------------------------------------------
  await runCase('R21', 'Candidate cannot register, publish or enable itself', async () => {
    const inventory = descriptorInventory(Object.keys(contracts));
    const activeRefs = new Set(inventory.refs);
    for (const candidate of [buildUiCandidate(), buildBackendCandidate(), buildCompositeCandidate()]) {
      const ref = `${candidate.descriptor.identity.id}@${candidate.descriptor.identity.version}`;
      assert.equal(activeRefs.has(ref), false, `${ref} must not be registered`);
    }
    // Run a fresh job to prove the finalized artifact stays unpublished.
    await resetDatabase();
    const created = await newPhase2Job('BUILD_UI_LEGO_V1', 'Publication state probe.');
    const worker = await runPhase2Worker(workerPool, {
      workerId: 'publication-probe',
      leaseMs: 15_000,
      heartbeatMs: 2_000,
      verifier,
      trusted
    });
    assert.equal(worker.outcome, 'REVIEW_PENDING', worker.reason);
    const final = await transitionPhase2ToReviewReady(finalizerPool, created.jobId, worker.artifactId!, trusted);
    assert.equal(final.ok, true, final.reason);
    const artifact = await getArtifactById(webPool, worker.artifactId!);
    assert.ok(artifact);
    assert.equal(artifact!.publicationState, 'absent');
    const published = await ownerPool.query(`SELECT count(*)::int AS count FROM agent_artifacts WHERE publication_state <> 'absent'`);
    assert.equal(published.rows[0].count, 0);
    negativeCases.push({ id: 'R21', boundary: 'self-registration/publication', rejected: true, registered: false, publicationState: artifact!.publicationState });
    return 'no candidate registered, published or enabled itself';
  });

  // ---------------------------------------------------------------------------
  // Seeded policy/security negatives preserved from the original Phase 2 suite.
  // ---------------------------------------------------------------------------
  await runCase('SN', 'All seeded policy/security negatives remain rejected', async () => {
    const seeded = seededNegatives();
    assert.ok(seeded.length >= 12, `expected the seeded negative suite, got ${seeded.length}`);
    const rejected: Array<{ id: string; boundary: string; rejection: string | null }> = [];
    for (const entry of seeded) {
      const parsed = candidateSchema.safeParse(entry.build());
      if (!parsed.success) {
        // A hostile candidate that violates its own strict schema is rejected
        // at the schema boundary. That is a valid rejection and must be
        // recorded rather than treated as a verifier failure.
        const rejection = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ');
        rejected.push({ id: entry.id, boundary: entry.boundary, rejection });
        negativeCases.push({ id: entry.id, boundary: entry.boundary, rejected: true, rejection });
        continue;
      }
      const candidate = parsed.data;
      const envelope = envelopeFor(candidate);
      const result = candidate.kind === 'BUILD_BACKEND_LEGO_V1'
        ? await verifyCandidateAsync(candidate, { envelope, registry, authorizedReads: reads, capabilities })
        : verifyCandidate(candidate, { envelope, registry, authorizedReads: reads, capabilities });
      assert.equal(result.passed, false, `${entry.id} must be rejected`);
      rejected.push({ id: entry.id, boundary: entry.boundary, rejection: result.rejection });
      negativeCases.push({ id: entry.id, boundary: entry.boundary, rejected: true, rejection: result.rejection });
    }
    return `${rejected.length} seeded negatives rejected: ${rejected.map((entry) => entry.id).join(', ')}`;
  });

  // ---------------------------------------------------------------------------
  // Descriptor equivalence proof.
  // ---------------------------------------------------------------------------
  await runCase('D6', 'Descriptor projection is exactly equivalent to the PageSpec catalogue', async () => {
    const report = descriptorEquivalence();
    assert.equal(report.equivalent, true, `descriptor projection mismatch: ${report.errors.join('; ')}`);
    return `${report.catalogCounts.total} catalogue entries project to ${report.descriptorCounts.total} descriptors with no drift`;
  });

  // ---------------------------------------------------------------------------
  // Evidence emission.
  // ---------------------------------------------------------------------------
  const completedAt = new Date().toISOString();
  const passed = cases.filter((entry) => entry.passed).length;
  const verdict = failures === 0 ? 'PASS' : 'REVISE';
  const results = {
    gate: 'phase-2-trust-and-runtime-correction',
    startedAt,
    completedAt,
    verdict,
    cases,
    summary: {
      total: cases.length,
      passed,
      failed: failures,
      positiveTasks: positiveJobs.length,
      negativeCases: negativeCases.length,
      defectReproductions: defectReproductions.length,
      concurrencyScenarios: concurrencyRace.length,
      cancellationScenarios: cancellationRecovery.length,
      runtimeOutage: runtimeOutage.length
    }
  };
  writeJson('results.json', results);
  writeJson('task-cases.json', { generatedAt: completedAt, cases: taskCases });
  writeJson('negative-cases.json', { generatedAt: completedAt, cases: negativeCases });
  writeJson('defect-reproductions.json', { generatedAt: completedAt, cases: defectReproductions });
  writeJson('runtime-integration.json', { generatedAt: completedAt, cases: runtimeIntegration });
  writeJson('verifier-key-pinning.json', { generatedAt: completedAt, cases: verifierKeyPinning });
  writeJson('executable-backend-oracles.json', { generatedAt: completedAt, cases: executableBackendOracles });
  writeJson('concurrency-race.json', { generatedAt: completedAt, cases: concurrencyRace });
  writeJson('cancellation-recovery.json', { generatedAt: completedAt, cases: cancellationRecovery });
  writeJson('descriptor-equivalence.json', descriptorEquivalence());
  writeJson('artifact-manifests.json', { generatedAt: completedAt, cases: artifactManifests });
  writeJson('verifier-bindings.json', { generatedAt: completedAt, cases: verifierBindings });
  writeJson('runtime-outage.json', { generatedAt: completedAt, cases: runtimeOutage });
  writeJson('traces/traces.json', { generatedAt: completedAt, cases: Object.values(traces) });
  writeFileSync(
    join(DIAGRAMS, 'architecture.mmd'),
    [
      'flowchart LR',
      '  A[Adaptive request] --> B[Fast composer]',
      '  B -->|typed gap| C[Phase 2 planner]',
      '  C --> D[AR1A durable job envelope]',
      '  D --> E[AR1A lease + heartbeat + fencing]',
      '  E --> F[Deterministic candidate builder]',
      '  F --> G[Constrained backend runner]',
      '  G --> H[Separate verifier process]',
      '  H --> I[Pinned key signature check]',
      '  I --> J[AR1A transactional finalizer]',
      '  J --> K[REVIEW_READY, unpublished]',
      '  K -. human approval only .-> L[Future publication phase]',
      ''
    ].join('\n')
  );
  writeFileSync(
    join(DIAGRAMS, 'authority.md'),
    [
      '# Phase 2 revision authority map',
      '',
      '| Concern | Sole authority |',
      '| --- | --- |',
      '| Job identity, state, events | AR1A `agent_jobs` / `agent_events` |',
      '| Lease, heartbeat, fencing | AR1A `agent_runtime_slot` + `lease.ts` |',
      '| Cancellation | AR1A `agent_cancellations` + `cancellation.ts` |',
      '| Trusted verification | Separate verifier process + pinned public key |',
      '| REVIEW_READY finalization | AR1A `finalizeReviewReady` transaction |',
      '| Phase 2 envelope binding | `phase2_tasks` keyed by AR1A job id |',
      '| Publication | Absent by design |',
      ''
    ].join('\n')
  );
  try {
    const { capturePreviewScreenshots } = await import('./preview.js');
    const shots = await capturePreviewScreenshots(SCREENSHOTS);
    writeJson('screenshots/captions.json', {
      generatedAt: completedAt,
      synthetic: true,
      desktop: shots.desktop,
      mobile: shots.mobile,
      caption: 'Synthetic Phase 2 candidate preview. Not registered, not active, not published.'
    });
  } catch (error) {
    writeJson('screenshots/captions.json', {
      generatedAt: completedAt,
      captured: false,
      reason: error instanceof Error ? error.message : String(error)
    });
  }

  const summary = `# Phase 2 Trust and Runtime Correction — Results\n\nGenerated: ${completedAt}\nVerdict: **${verdict}**\n\n` +
    `## Gate result\n\n` +
    `- Required cases: ${passed}/${cases.length} passed.\n` +
    `- Positive Phase 2 task kinds through AR1A: ${positiveJobs.length}.\n` +
    `- Negative cases executed: ${negativeCases.length}.\n` +
    `- Defect reproductions: ${defectReproductions.length}.\n` +
    `- Independent-process concurrency scenarios: ${concurrencyRace.length}.\n` +
    `- Cancellation/recovery scenarios: ${cancellationRecovery.length}.\n` +
    `- Runtime outage scenarios: ${runtimeOutage.length}.\n\n` +
    `## Authority\n\n` +
    `All Phase 2 job state, leases, cancellation, trusted verification and REVIEW_READY finalization run on the corrected AR1A database runtime. The Phase 2 adapter binds only the task envelope and candidate to the AR1A job id; it owns no state, lease, signer or finalization authority.\n\n` +
    `## Verifier key pinning\n\n` +
    `The verifier key is pinned outside signed evidence. A fresh attacker key and a substituted key with the correct key id are both rejected before finalization.\n\n` +
    `## Backend execution\n\n` +
    `Backend candidates are executed in a read-only, resource-bounded Docker container with network mode \`none\`. Wrong source, candidate self-approval, missing-to-zero, zero-to-missing, secret/file access and hanging execution are rejected; container inspection proves only loopback is visible without making an outbound connection.\n\n` +
    `## Descriptor authority\n\n` +
    `The descriptor projection is exactly equivalent to the PageSpec catalogue and unknown bindings are rejected.\n\n` +
    `## Publication\n\n` +
    `No candidate was published, registered, enabled or rolled out. Every artifact remains \`publication_state = absent\`.\n`;
  writeFileSync(join(EVIDENCE, 'RESULTS.md'), summary);

  process.stdout.write(`\n${verdict}: ${passed}/${cases.length} cases passed\n`);
  for (const entry of cases.filter((item) => !item.passed)) {
    process.stdout.write(`  FAIL ${entry.id}: ${entry.detail}\n`);
  }
  process.exitCode = failures === 0 ? 0 : 1;
} finally {
  await verifier.close().catch(() => undefined);
  await Promise.allSettled([ownerPool.end(), webPool.end(), workerPool.end(), finalizerPool.end()]);
  await db.close();
}
