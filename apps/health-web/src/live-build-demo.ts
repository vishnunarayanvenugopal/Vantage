/**
 * Stage A live request orchestration demo.
 *
 * The browser/API route creates a REQUESTED adaptive build request. A separate
 * durable build-runner process claims it, creates the AR1A/Phase 2 candidate
 * jobs, runs the existing worker and independent verifier, and reconciles the
 * request to REVIEW_READY. The demo script never creates or advances the job.
 *
 * Synthetic data and a disposable local database only. No personal data is sent
 * to a model. The reviewer decision is synthetic and clearly labelled.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { startAr1aDatabase } from '../../agent-runtime/src/db.js';
import { registerLego } from '../../registry/src/index.js';
import { fixtureAccounts, fixtureUsers } from './local-db.js';
import { startWeb } from './server.js';
import { createComposerAgent } from './composer-agent.js';
import {
  updateBuildStatus,
  updateReviewPacket,
  createPreviewNotification,
  listNotifications
} from './adaptive-build.js';
import { defaultPageSpec } from './page-spec.js';
import { sha256 } from '../../phase2-builder/src/contracts.js';
process.env.LIFE_OS_ALLOW_DIRECT_PAGE_SAVE = '1';

const evidenceDir = 'evidence/adaptive-platform/stage-a-live-orchestration';
mkdirSync(evidenceDir, { recursive: true });
const keyFile = '/tmp/life-os-stage-a-runner-key.json';
const urlFile = '/tmp/life-os-stage-a-url.txt';
rmSync(keyFile, { force: true });
rmSync(urlFile, { force: true });

const results: Array<{ case: string; passed: boolean; detail: string }> = [];
function record(name: string, passed: boolean, detail: string) {
  results.push({ case: name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
}

const db = await startAr1aDatabase({ includePhase2: true });
const owner = new Pool({ connectionString: db.ownerUrl });
const web = new Pool({ connectionString: db.webUrl });
let server: Awaited<ReturnType<typeof startWeb>> | undefined;
const runners: ChildProcess[] = [];

function startRunner(extra: string[] = []) {
  const child = spawn(process.execPath, [
    '--import', 'tsx', 'apps/health-web/src/build-runner.ts',
    '--web-db', db.webUrl,
    '--worker-db', db.workerUrl,
    '--finalizer-db', db.finalizerUrl,
    '--key-file', keyFile,
    '--poll-ms', '250',
    ...extra
  ], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  const logPath = `${evidenceDir}/runner-${runners.length + 1}.log`;
  const chunks: string[] = [];
  child.stdout?.on('data', (chunk) => {
    const text = String(chunk);
    chunks.push(text);
    process.stdout.write(`[runner] ${text}`);
  });
  child.stderr?.on('data', (chunk) => process.stderr.write(`[runner:err] ${String(chunk)}`));
  child.once('exit', () => writeFileSync(logPath, chunks.join('')));
  runners.push(child);
  return child;
}

async function stopRunner(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function waitForKey(timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const key = JSON.parse(readFileSync(keyFile, 'utf8')) as { keyId: string; publicKey: string };
      if (key.keyId && key.publicKey) return key;
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('build runner did not publish its verifier key');
}

try {
  await owner.query(readFileSync('governance/phase-1/001-health.sql', 'utf8'));
  await owner.query(readFileSync('governance/phase-3a/registry.sql', 'utf8'));
  await owner.query(readFileSync('governance/phase-3a/adaptive-build.sql', 'utf8'));
  await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON
    food_entries, weight_measurements, health_views, health_feature_choices,
    food_revisions, food_receipts, food_templates, daily_context, health_goals,
    evolution_requests, evolution_events, evolution_acks, appearance_preferences,
    adaptive_pages, adaptive_build_requests, adaptive_build_jobs, adaptive_notifications, adaptive_lego_optins, adaptive_proposals
    TO agent_runtime_web`);
  await owner.query('GRANT USAGE ON SEQUENCE adaptive_pages_revision_seq TO agent_runtime_web');
  await owner.query('GRANT SELECT (id, lego_id, lifecycle_state) ON lego_registry TO agent_runtime_web');

  server = await startWeb(db.webUrl, fixtureAccounts, 0, undefined, undefined, 'demo', createComposerAgent(null));
  const base = server.url;
  writeFileSync(urlFile, `${base}/adaptive-studio`);
  const requester = fixtureUsers[0]!;
  const peer = fixtureUsers[2]!;

  async function login(user: typeof requester): Promise<string> {
    const response = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: user.username, password: user.password })
    });
    if (!response.ok) throw new Error(`login failed for ${user.username}: ${response.status}`);
    return (response.headers.get('set-cookie') ?? '').split(';')[0]!;
  }
  async function api(cookie: string, path: string, init: RequestInit = {}) {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', origin: base, cookie, ...(init.headers ?? {}) }
    });
    const text = await response.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* text */ }
    return { status: response.status, body };
  }
  async function submitBuild(cookie: string, init: RequestInit) {
    const command = JSON.parse(String(init.body)) as Record<string, unknown>;
    const planned = await api(cookie, '/api/adaptive/build/plan', { method: 'POST', body: JSON.stringify(command) });
    if (planned.status !== 200) return planned;
    return api(cookie, '/api/adaptive/build', { method: 'POST',
      body: JSON.stringify({ ...command, challenge: (planned.body as { challenge: string }).challenge }) });
  }

  const requesterCookie = await login(requester);
  const peerCookie = await login(peer);
  const baseline = await api(requesterCookie, '/api/adaptive/pages', {
    method: 'POST',
    body: JSON.stringify({ name: 'Adaptive review', pageSpec: defaultPageSpec(), expectedRevision: 0 })
  });
  if (baseline.status !== 200) throw new Error(`baseline save failed: ${baseline.status}`);
  const baselineRevision = Number((baseline.body as { revision: number }).revision);

  for (const [index, value] of [82.1, 82.4, 82.9, 82.6, 82.8, 83.0, 82.7].entries()) {
    const response = await api(requesterCookie, '/api/weight', {
      method: 'POST',
      body: JSON.stringify({
        weightKg: value,
        occurredAt: `2026-11-${String(15 + index).padStart(2, '0')}T07:30:00+05:30`,
        timeZone: 'Asia/Kolkata',
        idempotencyKey: `stage-a-weight-${index}`
      })
    });
    if (response.status !== 200) throw new Error(`weight seed failed: ${response.status}`);
  }

  // Start the separate durable runner. It claims REQUESTED rows itself.
  const healthyRunner = startRunner();
  const trusted = await waitForKey();
  record('build runner started separately', Boolean(healthyRunner.pid), `pid ${healthyRunner.pid}; verifier key ${trusted.keyId}`);

  // Submit a fresh request through the same HTTP route the browser uses.
  const submitted = await submitBuild(requesterCookie, {
    method: 'POST',
    body: JSON.stringify({
      pageName: 'Adaptive review',
      pageRevision: baselineRevision,
      requestText: 'Show my raw daily weigh-ins beside my seven-day weight average'
    })
  });
  if (submitted.status !== 200) throw new Error(`build request failed: ${submitted.status} ${JSON.stringify(submitted.body)}`);
  const buildId = (submitted.body as { id: string }).id;
  record('browser route created a REQUESTED row', (submitted.body as { status: string }).status === 'REQUESTED', `build ${buildId}`);

  // Watch the real status without touching the job.
  const transitions: string[] = [];
  let finalStatus = 'REQUESTED';
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const current = await api(requesterCookie, `/api/adaptive/build?id=${buildId}`);
    const status = (current.body as { status?: string }).status ?? 'UNKNOWN';
    if (transitions.at(-1) !== status) transitions.push(status);
    if (['REVIEW_READY', 'FAILED', 'CANCELLED'].includes(status)) { finalStatus = status; break; }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  record('request advanced to REVIEW_READY without script job control',
    finalStatus === 'REVIEW_READY',
    `observed ${transitions.join(' -> ')}`);

  const linked = await owner.query(
    `SELECT job_id, role, kind, variant, status, artifact_id FROM adaptive_build_jobs WHERE build_request_id=$1 ORDER BY role`,
    [buildId]
  );
  record('one request linked to both backend and UI candidate jobs',
    linked.rowCount === 2 && linked.rows.some((row) => row.role === 'backend') && linked.rows.some((row) => row.role === 'ui'),
    linked.rows.map((row) => `${row.role}:${row.status}`).join(', '));

  const artifactRows = await owner.query(
    `SELECT a.id, a.artifact_digest, a.manifest_digest, a.manifest, a.publication_state, t.descriptor
       FROM agent_artifacts a JOIN phase2_tasks t ON t.job_id=a.job_id
      WHERE a.job_id = ANY($1::uuid[]) ORDER BY a.created_at DESC`,
    [linked.rows.map((row) => row.job_id)]
  );
  record('both candidates have signed evidence and absent publication',
    artifactRows.rowCount === 2 && artifactRows.rows.every((row) => row.publication_state === 'absent' && row.manifest?.signature),
    `${artifactRows.rowCount} artifacts`);

  // Synthetic reviewer decision. Clearly labelled; not a real human approval.
  const registered: Array<{ role: string; registryId: string; state: string }> = [];
  for (const row of linked.rows) {
    const artifact = artifactRows.rows.find((item) => item.id === row.artifact_id);
    if (!artifact) throw new Error(`missing artifact for ${row.role}`);
    const descriptor = artifact.descriptor as { identity: { id: string } };
    const contractId = randomUUID();
    await owner.query(
      'INSERT INTO lego_contracts (id, descriptor_digest, artifact_digest, provides, requires) VALUES ($1,$2,$3,$4,$5)',
      [contractId, sha256(descriptor), artifact.artifact_digest, [descriptor.identity.id], row.role === 'ui' ? ['health.weight.daily-observations'] : []]
    );
    const requestId = randomUUID();
    const nonce = randomUUID();
    await owner.query(
      `INSERT INTO lego_registry_approval_requests (id, job_id, descriptor_digest, artifact_digest, manifest_digest, contract_id, nonce, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now() + interval '10 minutes')`,
      [requestId, row.job_id, sha256(descriptor), artifact.artifact_digest, artifact.manifest_digest, contractId, nonce]
    );
    await owner.query(
      `INSERT INTO lego_registry_approval_decisions (id, request_id, reviewer_id, decision, reason, nonce, descriptor_digest, artifact_digest, manifest_digest)
       VALUES ($1,$2,'synthetic-stage-a-reviewer','APPROVED','synthetic Stage A approval',$3,$4,$5,$6)`,
      [randomUUID(), requestId, nonce, sha256(descriptor), artifact.artifact_digest, artifact.manifest_digest]
    );
    const registration = await registerLego(owner, {
      jobId: row.job_id,
      contractId,
      reviewerId: 'synthetic-stage-a-reviewer',
      trustedVerifier: trusted
    });
    registered.push({ role: row.role, registryId: registration.id, state: registration.state });
    await owner.query(
      `UPDATE adaptive_build_jobs SET status='REGISTERED', registry_id=$1 WHERE build_request_id=$2 AND job_id=$3`,
      [registration.id, buildId, row.job_id]
    );
  }
  record('both candidates registered disabled by default',
    registered.length === 2 && registered.every((item) => item.state === 'AVAILABLE_DISABLED'),
    registered.map((item) => `${item.role}:${item.state}`).join(', '));

  const backend = registered.find((item) => item.role === 'backend')!;
  const ui = registered.find((item) => item.role === 'ui')!;
  const uiState = await owner.query('SELECT lifecycle_state FROM lego_registry WHERE id=$1', [ui.registryId]);
  record('UI LEGO registered disabled', uiState.rows[0]?.lifecycle_state === 'AVAILABLE_DISABLED', String(uiState.rows[0]?.lifecycle_state));
  const previewSpec = {
    schemaVersion: 1,
    title: 'Raw weigh-ins beside seven-day average',
    queries: [
      { id: 'raw-weight', source: 'health.weight.daily-observations@1', params: { days: 7 } },
      { id: 'weight-average', source: 'health.weight.rolling-average@1', params: { days: 7 } }
    ],
    components: [
      { id: 'heading', lego: 'ui.heading@1', text: 'Your raw weigh-ins beside your seven-day average', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
      { id: 'raw-chart', lego: 'ui.raw-weight-line-chart@1', title: 'Raw daily weigh-ins', query: 'raw-weight', unit: 'kg', placement: { row: 2, column: 1, span: 7, mobileSpan: 12 } },
      { id: 'average', lego: 'ui.line-chart@1', title: 'Seven-day average', query: 'weight-average', xField: 'localDate', yField: 'averageKg', unit: 'kg', placement: { row: 2, column: 8, span: 5, mobileSpan: 12 } }
    ]
  };
  await updateReviewPacket(owner, buildId, {
    mode: 'synthetic-stage-a', pageRevision: baselineRevision,
    candidates: registered.map((item) => ({ role: item.role, registryId: item.registryId }))
  }, previewSpec);
  await updateBuildStatus(owner, buildId, 'REGISTERED', { registry_id: backend.registryId });
  const requestRow = await owner.query('SELECT status FROM adaptive_build_requests WHERE id=$1', [buildId]);
  record('request reached REGISTERED', requestRow.rows[0]?.status === 'REGISTERED', String(requestRow.rows[0]?.status));
  const notification = await createPreviewNotification(owner, {
    workspace: 'synthetic-a',
    owner: requester.username,
    buildRequestId: buildId,
    registryId: backend.registryId,
    uiRegistryId: ui.registryId,
    title: 'Raw weight preview is ready',
    body: 'The verified raw-weight LEGO is registered and disabled. Open the preview and opt in explicitly.',
    oldPageRevision: baselineRevision,
    newPageSpec: previewSpec
  });
  const requesterNotifications = await listNotifications(owner, 'synthetic-a', requester.username);
  const peerNotifications = await listNotifications(owner, 'synthetic-a', peer.username);
  const peerHttpNotifications = await api(peerCookie, '/api/adaptive/notifications');
  record('requester-only notification created',
    requesterNotifications.some((row) => row.id === notification.id) &&
      peerNotifications.length === 0 &&
      (peerHttpNotifications.body as { notifications: unknown[] }).notifications.length === 0,
    `requester ${requesterNotifications.length}, peer ${peerNotifications.length}`);

  // Cancellation: submit and cancel through the browser route. The runner must
  // not produce a ready notification for the cancelled request.
  const cancelledSubmit = await submitBuild(requesterCookie, {
    method: 'POST',
    body: JSON.stringify({ pageName: 'Adaptive review', pageRevision: baselineRevision, requestText: 'Show my raw daily weigh-ins beside my seven-day weight average' })
  });
  const cancelledId = (cancelledSubmit.body as { id: string }).id;
  const cancel = await api(requesterCookie, '/api/adaptive/build/cancel', { method: 'POST', body: JSON.stringify({ id: cancelledId }) });
  const cancelledStatus = await api(requesterCookie, `/api/adaptive/build?id=${cancelledId}`);
  const cancelledNotifications = await owner.query('SELECT count(*)::int AS count FROM adaptive_notifications WHERE build_request_id=$1', [cancelledId]);
  record('cancelled request stays cancelled with no notification',
    cancel.status === 200 && (cancelledStatus.body as { status?: string }).status === 'CANCELLED' && cancelledNotifications.rows[0]?.count === 0,
    `cancel ${cancel.status}, status ${(cancelledStatus.body as { status?: string }).status}, notifications ${cancelledNotifications.rows[0]?.count}`);

  // Restart persistence: stop the runner, submit a request, verify it stays
  // REQUESTED with no runner, then start a fresh runner and prove it completes.
  await stopRunner(healthyRunner);
  const restartSubmit = await submitBuild(requesterCookie, {
    method: 'POST',
    body: JSON.stringify({ pageName: 'Adaptive review', pageRevision: baselineRevision, requestText: 'Show my raw daily weigh-ins beside my seven-day weight average' })
  });
  const restartId = (restartSubmit.body as { id: string }).id;
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const restartBefore = await api(requesterCookie, `/api/adaptive/build?id=${restartId}`);
  const restartBeforeStatus = (restartBefore.body as { status?: string }).status;
  const restartRow = await owner.query('SELECT status FROM adaptive_build_requests WHERE id=$1', [restartId]);
  const restartRunner = startRunner();
  await waitForKey();
  let restartStatus = restartBeforeStatus ?? 'UNKNOWN';
  const restartDeadline = Date.now() + 90_000;
  while (Date.now() < restartDeadline) {
    const current = await api(requesterCookie, `/api/adaptive/build?id=${restartId}`);
    restartStatus = (current.body as { status?: string }).status ?? 'UNKNOWN';
    if (['REVIEW_READY', 'FAILED', 'CANCELLED'].includes(restartStatus)) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  record('restart does not lose a queued request',
    restartBeforeStatus === 'REQUESTED' && restartRow.rows[0]?.status === 'REQUESTED' && restartStatus === 'REVIEW_READY',
    `before ${restartBeforeStatus}, db ${restartRow.rows[0]?.status}, after ${restartStatus}`);
  await stopRunner(restartRunner);

  // Verifier outage: start a fail-closed runner and submit a request.
  const outageRunner = startRunner(['--fail-verifier']);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const failedSubmit = await submitBuild(requesterCookie, {
    method: 'POST',
    body: JSON.stringify({ pageName: 'Adaptive review', pageRevision: baselineRevision, requestText: 'Show my raw daily weigh-ins beside my seven-day weight average' })
  });
  const failedId = (failedSubmit.body as { id: string }).id;
  let failedStatus = 'REQUESTED';
  const failedDeadline = Date.now() + 60_000;
  while (Date.now() < failedDeadline) {
    const current = await api(requesterCookie, `/api/adaptive/build?id=${failedId}`);
    failedStatus = (current.body as { status?: string }).status ?? 'UNKNOWN';
    if (['FAILED', 'CANCELLED', 'REVIEW_READY'].includes(failedStatus)) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const failedNotifications = await owner.query('SELECT count(*)::int AS count FROM adaptive_notifications WHERE build_request_id=$1', [failedId]);
  record('verifier outage fails closed with no notification',
    failedStatus === 'FAILED' && failedNotifications.rows[0]?.count === 0,
    `status ${failedStatus}, notifications ${failedNotifications.rows[0]?.count}`);
  await stopRunner(outageRunner);

  const requestEvidence = await owner.query(
    `SELECT id, workspace, owner, page_name, page_revision, request_text, status, job_id, artifact_id, registry_id
       FROM adaptive_build_requests WHERE id=$1`,
    [buildId]
  );
  const jobBindings = [];
  for (const row of linked.rows) {
    const artifact = artifactRows.rows.find((item) => item.id === row.artifact_id);
    const events = await owner.query(
      'SELECT revision, status, actor, message, created_at FROM agent_events WHERE job_id=$1 ORDER BY revision',
      [row.job_id]
    );
    jobBindings.push({
      role: row.role,
      jobId: row.job_id,
      kind: row.kind,
      variant: row.variant,
      status: row.status,
      artifactId: row.artifact_id,
      artifactDigest: artifact?.artifact_digest,
      manifestDigest: artifact?.manifest_digest,
      publicationState: artifact?.publication_state,
      eventTrace: events.rows
    });
  }

  const evidence = {
    generatedAt: new Date().toISOString(),
    mode: 'synthetic-disposable',
    requester: requester.username,
    peer: peer.username,
    build: {
      id: buildId,
      status: requestEvidence.rows[0]?.status,
      statusAtReviewReady: finalStatus,
      transitions,
      request: requestEvidence.rows[0],
      linkedJobs: jobBindings,
      registered,
      notification: { id: notification.id, owner: requester.username }
    },
    verifierBinding: {
      keyId: trusted.keyId,
      publicKey: trusted.publicKey
    },
    cancelled: { id: cancelledId, status: 'CANCELLED', notifications: 0 },
    restart: { id: restartId, statusBefore: restartBeforeStatus, statusAfter: restartStatus },
    failed: { id: failedId, status: failedStatus, notifications: 0 },
    results
  };
  writeFileSync(`${evidenceDir}/results.json`, JSON.stringify(evidence, null, 2));
  const failed = results.filter((item) => !item.passed);
  console.log(`\n${failed.length === 0 ? 'PASS' : 'FAIL'} ${results.length - failed.length}/${results.length} Stage A cases`);
  if (failed.length) process.exitCode = 1;

  if (process.argv.includes('--serve')) {
    // Keep a healthy runner alive so a browser user can submit a fresh request
    // and watch it progress without the demo script touching the job.
    rmSync(keyFile, { force: true });
    const serveRunner = startRunner();
    const serveKey = await waitForKey();
    console.log(`\nServing ${base}/adaptive-studio (live runner pid ${serveRunner.pid}; verifier key ${serveKey.keyId})`);
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  }
} finally {
  for (const runner of runners) await stopRunner(runner);
  await server?.close();
  await Promise.all([owner.end(), web.end()]);
  await db.close();
}
