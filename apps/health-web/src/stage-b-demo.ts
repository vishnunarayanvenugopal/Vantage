/**
 * Stage B — governed availability for the synthetic raw-weight backend + UI LEGOs.
 *
 * This demo proves the boundary between a verified candidate (AR1A REVIEW_READY)
 * and a governed registry entry (AVAILABLE_DISABLED) plus a requester-only
 * PREVIEW_READY notification. It uses a disposable local database and synthetic
 * accounts. The reviewer decision is synthetic and clearly labelled; it is not a
 * real human approval.
 *
 * The web process never writes an approval decision. The registrar role writes
 * approval requests and registry rows. The approver role writes the contract and
 * the decision. The requester and peer are ordinary web sessions.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { chromium } from 'playwright';
import { startAr1aDatabase } from '../../agent-runtime/src/db.js';
import { registerLego } from '../../registry/src/index.js';
import { fixtureAccounts, fixtureUsers } from './local-db.js';
import { startWeb } from './server.js';
import { createComposerAgent } from './composer-agent.js';
import {
  createPreviewNotification,
  listNotifications,
  updateBuildStatus,
  updateReviewPacket
} from './adaptive-build.js';
import { defaultPageSpec, validatePageSpec } from './page-spec.js';
import { sha256 } from '../../phase2-builder/src/contracts.js';
process.env.LIFE_OS_ALLOW_DIRECT_PAGE_SAVE = '1';

const evidenceDir = 'evidence/adaptive-platform/stage-b-governed-availability';
mkdirSync(evidenceDir, { recursive: true });
const keyFile = '/tmp/life-os-stage-b-runner-key.json';
const urlFile = '/tmp/life-os-stage-b-url.txt';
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
const worker = new Pool({ connectionString: db.workerUrl });
const finalizer = new Pool({ connectionString: db.finalizerUrl });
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

type CandidatePacket = {
  role: string;
  jobId: string;
  kind: string;
  variant: string | null;
  status: string;
  artifactId: string | null;
  artifactDigest: string | null;
  manifestDigest: string | null;
  publicationState: string | null;
  descriptorDigest: string | null;
  descriptor: Record<string, unknown> | null;
  candidateDigest: string | null;
  sourceDigest: string | null;
  effects: Record<string, unknown> | null;
  dependencies: unknown;
  provides: string[] | null;
  requires: string[] | null;
  contractId: string | null;
  verifierKeyId: string | null;
  evidenceExpiresAt: string | null;
  signedEvidencePassed: boolean | null;
  eventTrace: unknown[];
};

type ReviewPacket = {
  generatedAt: string;
  mode: string;
  request: {
    id: string;
    workspace: string;
    owner: string;
    pageName: string;
    pageRevision: string;
    requestText: string;
    status: string;
    jobId: string | null;
    artifactId: string | null;
    registryId: string | null;
  } | null;
  candidates: CandidatePacket[];
  verifier: { keyId: string; publicKey: string } | null;
  approvalGate: {
    required: boolean;
    registrarRole: string;
    approverRole: string;
    reviewerId: string;
    synthetic: boolean;
    requesterCanDecide: boolean;
    webCanDecide: boolean;
    workerCanDecide: boolean;
  };
  negativeResults: Array<{ case: string; passed: boolean; detail: string }>;
  approval: {
    requestId: string;
    decisionId: string;
    reviewerId: string;
    decision: string;
    synthetic: boolean;
    decidedAt: string;
  } | null;
  registry: Array<{
    registryId: string;
    legoId: string;
    version: string;
    lifecycleState: string;
    jobId: string;
    artifactDigest: string;
    manifestDigest: string;
    approvalId: string;
  }>;
  notification: {
    id: string;
    owner: string;
    kind: string;
    oldPageRevision: string;
    newPageSpec: unknown;
    createdAt: string;
  } | null;
  rollbackTarget: {
    controlTable: string;
    currentState: string;
    rollbackState: string;
    registryIds: string[];
  };
};

async function readPacket(buildId: string, reviewerId: string): Promise<ReviewPacket> {
  const request = (await owner.query(
    `SELECT id, workspace, owner, page_name, page_revision, request_text, status, job_id, artifact_id, registry_id
       FROM adaptive_build_requests WHERE id=$1`,
    [buildId]
  )).rows[0];
  const links = (await owner.query(
    `SELECT build_request_id, job_id, role, kind, variant, status, artifact_id, registry_id
       FROM adaptive_build_jobs WHERE build_request_id=$1 ORDER BY role`,
    [buildId]
  )).rows;
  const candidates: CandidatePacket[] = [];
  for (const link of links) {
    const job = (await owner.query(
      `SELECT j.status, t.candidate, t.descriptor, t.envelope, a.id AS artifact_id, a.artifact_digest,
              a.manifest, a.manifest_digest, a.publication_state
         FROM agent_jobs j
         JOIN phase2_tasks t ON t.job_id=j.id
         LEFT JOIN agent_artifacts a ON a.job_id=j.id
        WHERE j.id=$1 ORDER BY a.created_at DESC LIMIT 1`,
      [link.job_id]
    )).rows[0];
    const events = (await owner.query(
      'SELECT revision, status, actor, message, created_at FROM agent_events WHERE job_id=$1 ORDER BY revision',
      [link.job_id]
    )).rows;
    const descriptor = job?.descriptor ?? null;
    const envelope = job?.envelope ?? null;
    const manifest = job?.manifest ?? null;
    const candidate = job?.candidate ?? null;
    const descriptorDigest = descriptor ? sha256(descriptor) : null;
    const contract = descriptorDigest && job?.artifact_digest
      ? (await owner.query(
          'SELECT id, provides, requires FROM lego_contracts WHERE descriptor_digest=$1 AND artifact_digest=$2',
          [descriptorDigest, job.artifact_digest]
        )).rows[0]
      : null;
    candidates.push({
      role: link.role,
      jobId: link.job_id,
      kind: link.kind,
      variant: link.variant,
      status: link.status,
      artifactId: link.artifact_id ?? job?.artifact_id ?? null,
      artifactDigest: job?.artifact_digest ?? null,
      manifestDigest: job?.manifest_digest ?? null,
      publicationState: job?.publication_state ?? null,
      descriptorDigest,
      descriptor,
      candidateDigest: candidate ? candidate.artifactDigest ?? null : null,
      sourceDigest: envelope?.digests?.source ?? null,
      effects: descriptor?.effects ?? null,
      dependencies: descriptor?.interfaces?.dependencies ?? null,
      provides: contract?.provides ?? null,
      requires: contract?.requires ?? null,
      contractId: contract?.id ?? null,
      verifierKeyId: manifest?.keyId ?? null,
      evidenceExpiresAt: manifest?.evidence?.expiresAt ?? null,
      signedEvidencePassed: manifest?.evidence?.passed ?? null,
      eventTrace: events
    });
  }
  const decision = (await owner.query(
    `SELECT d.id AS decision_id, q.id AS request_id, d.reviewer_id, d.decision, d.created_at
       FROM lego_registry_approval_decisions d
       JOIN lego_registry_approval_requests q ON q.id=d.request_id
      WHERE q.job_id = ANY($1::uuid[]) AND d.reviewer_id=$2
      ORDER BY d.created_at DESC LIMIT 1`,
    [links.map((link) => link.job_id), reviewerId]
  )).rows[0];
  const registry = (await owner.query(
    `SELECT id, lego_id, version, lifecycle_state, job_id, artifact_digest, manifest_digest, approval_id
       FROM lego_registry WHERE job_id = ANY($1::uuid[]) ORDER BY lego_id`,
    [links.map((link) => link.job_id)]
  )).rows;
  const notification = (await owner.query(
    `SELECT id, owner, kind, old_page_revision, new_page_spec, created_at
       FROM adaptive_notifications WHERE build_request_id=$1`,
    [buildId]
  )).rows[0];
  const control = (await owner.query('SELECT state FROM lego_registry_control WHERE singleton')).rows[0];
  return {
    generatedAt: new Date().toISOString(),
    mode: 'synthetic-disposable',
    request: request
      ? {
          id: request.id,
          workspace: request.workspace,
          owner: request.owner,
          pageName: request.page_name,
          pageRevision: String(request.page_revision),
          requestText: request.request_text,
          status: request.status,
          jobId: request.job_id,
          artifactId: request.artifact_id,
          registryId: request.registry_id
        }
      : null,
    candidates,
    verifier: null,
    approvalGate: {
      required: true,
      registrarRole: 'lego_registry_registrar',
      approverRole: 'lego_registry_approver',
      reviewerId,
      synthetic: true,
      requesterCanDecide: false,
      webCanDecide: false,
      workerCanDecide: false
    },
    negativeResults: [],
    approval: decision
      ? {
          requestId: decision.request_id,
          decisionId: decision.decision_id,
          reviewerId: decision.reviewer_id,
          decision: decision.decision,
          synthetic: true,
          decidedAt: decision.created_at
        }
      : null,
    registry: registry.map((row) => ({
      registryId: row.id,
      legoId: row.lego_id,
      version: row.version,
      lifecycleState: row.lifecycle_state,
      jobId: row.job_id,
      artifactDigest: row.artifact_digest,
      manifestDigest: row.manifest_digest,
      approvalId: row.approval_id
    })),
    notification: notification
      ? {
          id: notification.id,
          owner: notification.owner,
          kind: notification.kind,
          oldPageRevision: String(notification.old_page_revision),
          newPageSpec: notification.new_page_spec,
          createdAt: notification.created_at
        }
      : null,
    rollbackTarget: {
      controlTable: 'lego_registry_control',
      currentState: control?.state ?? 'UNKNOWN',
      rollbackState: 'ROLLED_BACK',
      registryIds: registry.map((row) => row.id)
    }
  };
}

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
validatePageSpec(previewSpec, { registered: true });

const reviewerId = 'synthetic-stage-b-reviewer';
const browser = await chromium.launch();

async function signInPage(username: string, password: string, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.goto(`${server!.url}/adaptive-studio`);
  await page.fill('#login-form input[name="username"]', username);
  await page.fill('#login-form input[name="password"]', password);
  await page.click('#login-form button');
  await page.waitForSelector('#studio:not([hidden])', { timeout: 30_000 });
  await page.waitForTimeout(1_500);
  return { context, page };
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
        idempotencyKey: `stage-b-weight-${index}`
      })
    });
    if (response.status !== 200) throw new Error(`weight seed failed: ${response.status}`);
  }
  for (const [index, value] of [91.2, 91.5, 91.1].entries()) {
    const response = await api(peerCookie, '/api/weight', {
      method: 'POST',
      body: JSON.stringify({
        weightKg: value,
        occurredAt: `2026-11-${String(15 + index).padStart(2, '0')}T08:00:00+05:30`,
        timeZone: 'Asia/Kolkata',
        idempotencyKey: `stage-b-peer-weight-${index}`
      })
    });
    if (response.status !== 200) throw new Error(`peer weight seed failed: ${response.status}`);
  }

  const healthyRunner = startRunner();
  const trusted = await waitForKey();
  record('separate build runner started', Boolean(healthyRunner.pid), `pid ${healthyRunner.pid}; verifier ${trusted.keyId}`);

  // 1. Submit a fresh raw-weight request through the real browser.
  const requesterSession = await signInPage(requester.username, requester.password);
  const requestText = 'Show my raw daily weigh-ins beside my seven-day weight average (Stage B review)';
  await requesterSession.page.fill('#build-request', requestText);
  await requesterSession.page.click('#build-form button[type="submit"]');
  await requesterSession.page.locator('#build-review:not([hidden])').waitFor({ state: 'visible' });
  await requesterSession.page.click('#confirm-build');
  await requesterSession.page.waitForTimeout(1_000);

  const builds = await api(requesterCookie, '/api/adaptive/builds');
  const submitted = (builds.body as { requests: Array<{ id: string; request_text: string; status: string; page_revision: string }> })
    .requests.find((item) => item.request_text === requestText);
  if (!submitted) throw new Error('browser request was not recorded');
  const buildId = submitted.id;
  record('browser created one owner-scoped request linked to the page revision',
    submitted.page_revision === String(baselineRevision) && !['CANCELLED', 'FAILED'].includes(submitted.status),
    `build ${buildId}, revision ${submitted.page_revision}, status ${submitted.status}`);

  // 2. Wait for the separate runner to take both candidates to REVIEW_READY.
  let status = 'REQUESTED';
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const current = await api(requesterCookie, `/api/adaptive/build?id=${buildId}`);
    status = (current.body as { status?: string }).status ?? 'UNKNOWN';
    if (['REVIEW_READY', 'FAILED', 'CANCELLED'].includes(status)) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  record('both candidates reached REVIEW_READY without script job control',
    status === 'REVIEW_READY',
    `request status ${status}`);

  const linked = (await owner.query(
    `SELECT job_id, role, kind, variant, status, artifact_id FROM adaptive_build_jobs WHERE build_request_id=$1 ORDER BY role`,
    [buildId]
  )).rows;
  record('one request is bound to backend and UI candidate jobs',
    linked.length === 2 && linked.every((row) => row.role === 'backend' || row.role === 'ui'),
    linked.map((row) => `${row.role}:${row.status}`).join(', '));

  const artifacts = (await owner.query(
    `SELECT job_id, artifact_digest, manifest_digest, manifest, publication_state
       FROM agent_artifacts WHERE job_id = ANY($1::uuid[])`,
    [linked.map((row) => row.job_id)]
  )).rows;
  record('both candidates retained signed, unexpired artifact bindings',
    artifacts.length === 2 && artifacts.every((row) => row.publication_state === 'absent' && row.manifest?.signature),
    `${artifacts.length} signed artifacts, publication absent`);

  // 3. Prepare the single review packet: reviewer-declared contracts and
  // approval requests, with no decisions yet.
  const approver = await owner.connect();
  const registrar = await owner.connect();
  const contracts: Array<{ role: string; contractId: string; requestId: string; jobId: string; descriptorDigest: string; artifactDigest: string; manifestDigest: string }> = [];
  try {
    for (const link of linked) {
      const row = (await owner.query(
        `SELECT t.descriptor, a.artifact_digest, a.manifest_digest
           FROM phase2_tasks t JOIN agent_artifacts a ON a.job_id=t.job_id
          WHERE t.job_id=$1 ORDER BY a.created_at DESC LIMIT 1`,
        [link.job_id]
      )).rows[0];
      if (!row) throw new Error(`missing artifact for ${link.role}`);
      const descriptor = row.descriptor as { identity: { id: string }; action?: { capability?: string }; interfaces: { dependencies: Array<{ id: string }> } };
      const provides = [descriptor.action?.capability ?? descriptor.identity.id];
      const requires = descriptor.interfaces.dependencies.map((item) => item.id);
      const descriptorDigest = sha256(descriptor);
      const contractId = randomUUID();
      await approver.query('BEGIN');
      try {
        await approver.query('SET LOCAL ROLE lego_registry_approver');
        await approver.query(
          'INSERT INTO lego_contracts (id, descriptor_digest, artifact_digest, provides, requires) VALUES ($1,$2,$3,$4,$5)',
          [contractId, descriptorDigest, row.artifact_digest, provides, requires]
        );
        await approver.query('COMMIT');
      } catch (error) {
        await approver.query('ROLLBACK');
        throw error;
      }
      const requestId = randomUUID();
      const nonce = randomUUID();
      await registrar.query('BEGIN');
      try {
        await registrar.query('SET LOCAL ROLE lego_registry_registrar');
        await registrar.query(
          `INSERT INTO lego_registry_approval_requests
             (id, job_id, descriptor_digest, artifact_digest, manifest_digest, contract_id, nonce, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,now() + interval '10 minutes')`,
          [requestId, link.job_id, descriptorDigest, row.artifact_digest, row.manifest_digest, contractId, nonce]
        );
        await registrar.query('COMMIT');
      } catch (error) {
        await registrar.query('ROLLBACK');
        throw error;
      }
      contracts.push({
        role: link.role,
        contractId,
        requestId,
        jobId: link.job_id,
        descriptorDigest,
        artifactDigest: row.artifact_digest,
        manifestDigest: row.manifest_digest
      });
    }
  } finally {
    approver.release();
    registrar.release();
  }
  record('one review packet prepared with contracts and pending approval requests',
    contracts.length === 2,
    contracts.map((item) => `${item.role}:${item.contractId.slice(0, 8)}`).join(', '));

  let packet = await readPacket(buildId, reviewerId);
  packet.verifier = trusted;
  await updateReviewPacket(owner, buildId, packet, previewSpec);
  const sealedReviewDigest = sha256(packet);
  writeFileSync(`${evidenceDir}/review-packet-sealed.json`, JSON.stringify(packet, null, 2));

  // 4. Show the review packet and the approval gate in the browser before the
  // synthetic decision. The decision is not created yet.
  await requesterSession.page.click('#refresh-builds');
  await requesterSession.page.waitForTimeout(800);
  const packetDetails = requesterSession.page.locator('details.review-packet').first();
  await packetDetails.waitFor({ state: 'visible', timeout: 8_000 });
  await packetDetails.locator('summary').click();
  await requesterSession.page.waitForTimeout(400);
  await requesterSession.page.screenshot({ path: `${evidenceDir}/approval-gate-desktop.png`, fullPage: true });
  await requesterSession.page.setViewportSize({ width: 375, height: 812 });
  await requesterSession.page.waitForTimeout(500);
  await requesterSession.page.screenshot({ path: `${evidenceDir}/approval-gate-375.png`, fullPage: true });
  await requesterSession.page.setViewportSize({ width: 1440, height: 900 });
  record('browser showed the single review packet before any decision',
    (await packetDetails.innerText()).includes('awaiting independent reviewer decision'),
    'approval gate visible; no decision row');

  // 5. Negative cases. Each must fail closed with no ready notification.
  const negativeResults: Array<{ case: string; passed: boolean; detail: string }> = [];
  const addNegative = (name: string, passed: boolean, detail: string) => {
    negativeResults.push({ case: name, passed, detail });
    record(`negative: ${name}`, passed, detail);
  };

  let changedPacketDenied = false;
  try { await updateReviewPacket(owner, buildId, { ...packet, mode: 'tampered' }, previewSpec); }
  catch { changedPacketDenied = true; }
  addNegative('sealed review packet cannot change after display', changedPacketDenied,
    changedPacketDenied ? 'immutable snapshot denied' : 'review packet changed');
  let changedSpecDenied = false;
  try { await owner.query('UPDATE adaptive_build_requests SET reviewed_page_spec=$2 WHERE id=$1',
    [buildId, JSON.stringify({ ...previewSpec, title: 'changed after review' })]); }
  catch { changedSpecDenied = true; }
  addNegative('reviewed PageSpec cannot change after display', changedSpecDenied,
    changedSpecDenied ? 'immutable PageSpec denied' : 'PageSpec changed');
  let wrongReviewDigestDenied = false;
  const approvalNonce = (await owner.query('SELECT nonce FROM lego_registry_approval_requests WHERE id=$1',
    [contracts[0]!.requestId])).rows[0]!.nonce;
  const wrongReviewClient = await owner.connect();
  try {
    await wrongReviewClient.query('BEGIN');
    await wrongReviewClient.query('SET LOCAL ROLE lego_registry_approver');
    await wrongReviewClient.query(`INSERT INTO lego_registry_approval_decisions
      (id,request_id,reviewer_id,decision,reason,nonce,descriptor_digest,artifact_digest,manifest_digest,review_digest)
      VALUES ($1,$2,'synthetic-wrong-review','APPROVED','wrong packet',$3,$4,$5,$6,$7)`,
      [randomUUID(), contracts[0]!.requestId, approvalNonce, contracts[0]!.descriptorDigest,
        contracts[0]!.artifactDigest, contracts[0]!.manifestDigest, sha256('changed packet')]);
    await wrongReviewClient.query('COMMIT');
  } catch { wrongReviewDigestDenied = true; await wrongReviewClient.query('ROLLBACK'); }
  finally { wrongReviewClient.release(); }
  addNegative('approval with wrong review packet digest rejected', wrongReviewDigestDenied,
    wrongReviewDigestDenied ? 'decision binding denied' : 'wrong review digest accepted');

  const backendContract = contracts.find((item) => item.role === 'backend')!;
  const uiContract = contracts.find((item) => item.role === 'ui')!;

  // 5a. Requester/web/worker/finalizer cannot create the decision.
  const decisionInsert = `INSERT INTO lego_registry_approval_decisions
    (id,request_id,reviewer_id,decision,reason,nonce,descriptor_digest,artifact_digest,manifest_digest)
    VALUES ($1,$2,$3,'APPROVED','forged',$4,$5,$6,$7)`;
  const decisionArgs = [randomUUID(), backendContract.requestId, 'forged', randomUUID(), backendContract.descriptorDigest, backendContract.artifactDigest, backendContract.manifestDigest];
  for (const [role, pool] of [['web', web], ['worker', worker], ['finalizer', finalizer]] as const) {
    let denied = false;
    try { await pool.query(decisionInsert, decisionArgs); } catch { denied = true; }
    addNegative(`${role} role cannot create a reviewer decision`, denied, denied ? 'permission denied' : 'decision unexpectedly accepted');
  }
  const forgedRoute = await api(requesterCookie, '/api/adaptive/approve', {
    method: 'POST',
    body: JSON.stringify({ buildId, decision: 'APPROVED' })
  });
  addNegative('requester HTTP surface has no approval route', forgedRoute.status === 404, `status ${forgedRoute.status}`);

  // 5b. Rejection, expiry, changed artifacts and forged keys cannot register.
  async function createDecisionFor(
    contract: typeof backendContract,
    options: { reviewer: string; decision: 'APPROVED' | 'REJECTED'; expiresAt: string; artifactDigest?: string; manifestDigest?: string }
  ) {
    const requestId = randomUUID();
    const nonce = randomUUID();
    const artifactDigest = options.artifactDigest ?? contract.artifactDigest;
    const manifestDigest = options.manifestDigest ?? contract.manifestDigest;
    const registrarClient = await owner.connect();
    try {
      await registrarClient.query('BEGIN');
      await registrarClient.query('SET LOCAL ROLE lego_registry_registrar');
      await registrarClient.query(
        `INSERT INTO lego_registry_approval_requests
           (id, job_id, descriptor_digest, artifact_digest, manifest_digest, contract_id, nonce, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [requestId, contract.jobId, contract.descriptorDigest, artifactDigest, manifestDigest, contract.contractId, nonce, options.expiresAt]
      );
      await registrarClient.query('COMMIT');
    } catch (error) {
      await registrarClient.query('ROLLBACK');
      throw error;
    } finally {
      registrarClient.release();
    }
    const approverClient = await owner.connect();
    try {
      await approverClient.query('BEGIN');
      await approverClient.query('SET LOCAL ROLE lego_registry_approver');
      await approverClient.query(
        `INSERT INTO lego_registry_approval_decisions
           (id,request_id,reviewer_id,decision,reason,nonce,descriptor_digest,artifact_digest,manifest_digest,review_digest)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [randomUUID(), requestId, options.reviewer, options.decision, 'synthetic negative case', nonce, contract.descriptorDigest, artifactDigest, manifestDigest, sealedReviewDigest]
      );
      await approverClient.query('COMMIT');
    } catch (error) {
      await approverClient.query('ROLLBACK');
      throw error;
    } finally {
      approverClient.release();
    }
  }

  await createDecisionFor(backendContract, { reviewer: 'synthetic-reject', decision: 'REJECTED', expiresAt: new Date(Date.now() + 600_000).toISOString() });
  let rejectedDenied = false;
  try {
    await registerLego(owner, { jobId: backendContract.jobId, contractId: backendContract.contractId, reviewerId: 'synthetic-reject', trustedVerifier: trusted });
  } catch { rejectedDenied = true; }
  addNegative('rejected decision cannot register', rejectedDenied, rejectedDenied ? 'registration rejected' : 'rejected decision was accepted');

  await createDecisionFor(backendContract, { reviewer: 'synthetic-expired', decision: 'APPROVED', expiresAt: new Date(Date.now() - 60_000).toISOString() });
  let expiredDenied = false;
  try {
    await registerLego(owner, { jobId: backendContract.jobId, contractId: backendContract.contractId, reviewerId: 'synthetic-expired', trustedVerifier: trusted });
  } catch { expiredDenied = true; }
  addNegative('expired approval cannot register', expiredDenied, expiredDenied ? 'registration rejected' : 'expired approval was accepted');

  await createDecisionFor(backendContract, {
    reviewer: 'synthetic-changed',
    decision: 'APPROVED',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    artifactDigest: sha256('changed-artifact')
  });
  let changedDenied = false;
  try {
    await registerLego(owner, { jobId: backendContract.jobId, contractId: backendContract.contractId, reviewerId: 'synthetic-changed', trustedVerifier: trusted });
  } catch { changedDenied = true; }
  addNegative('changed artifact digest cannot register', changedDenied, changedDenied ? 'registration rejected' : 'changed artifact was accepted');

  let forgedKeyDenied = false;
  try {
    await registerLego(owner, { jobId: backendContract.jobId, contractId: backendContract.contractId, reviewerId: reviewerId, trustedVerifier: { keyId: 'forged', publicKey: 'forged' } });
  } catch { forgedKeyDenied = true; }
  addNegative('forged verifier key cannot register', forgedKeyDenied, forgedKeyDenied ? 'registration rejected' : 'forged key was accepted');

  // 5c. Direct SQL status/notification forgery.
  const forgedBuild = await (await import('./adaptive-build.js')).createBuildRequest(owner, {
    workspace: 'synthetic-a', owner: requester.username, pageName: 'Adaptive review',
    pageRevision: baselineRevision, requestText: 'forged Stage B status probe'
  });
  let statusForgeryDenied = false;
  try {
    await web.query("UPDATE adaptive_build_requests SET status='REGISTERED', registry_id=$2 WHERE id=$1", [forgedBuild.id, backendContract.contractId]);
  } catch { statusForgeryDenied = true; }
  addNegative('direct SQL status jump rejected', statusForgeryDenied, statusForgeryDenied ? 'transition guard denied' : 'status forgery accepted');

  let notificationForgeryDenied = false;
  try {
    await createPreviewNotification(web, {
      workspace: 'synthetic-a', owner: requester.username, buildRequestId: forgedBuild.id,
      registryId: backendContract.contractId, uiRegistryId: uiContract.contractId,
      title: 'forged', body: 'forged', oldPageRevision: baselineRevision, newPageSpec: previewSpec
    });
  } catch { notificationForgeryDenied = true; }
  addNegative('direct SQL notification forgery rejected', notificationForgeryDenied, notificationForgeryDenied ? 'notification guard denied' : 'forged notification accepted');

  let registryMutationDenied = false;
  try { await web.query("UPDATE lego_registry SET lifecycle_state='REVOKED' WHERE lego_id='ui.raw-weight-line-chart'"); }
  catch { registryMutationDenied = true; }
  addNegative('web role cannot mutate the governed registry', registryMutationDenied, registryMutationDenied ? 'permission denied' : 'mutation unexpectedly allowed');

  try {
    await updateBuildStatus(owner, forgedBuild.id, 'CANCELLED', { failure_reason: 'negative probe complete' });
  } catch {
    // The separate runner may already have rejected this forged request and moved
    // it to FAILED; cleanup is best-effort and does not affect the probes above.
  }

  packet = await readPacket(buildId, reviewerId);
  packet.verifier = trusted;
  packet.negativeResults = negativeResults;

  // 6. Synthetic reviewer decision. Clearly labelled; the decision is written by
  // the approver role, not by the web process, requester or worker.
  const decisions: Array<{ role: string; approvalId: string }> = [];
  for (const contract of contracts) {
    const nonceRow = (await owner.query('SELECT nonce FROM lego_registry_approval_requests WHERE id=$1', [contract.requestId])).rows[0]!;
    const approvalId = randomUUID();
    const approverClient = await owner.connect();
    try {
      await approverClient.query('BEGIN');
      await approverClient.query('SET LOCAL ROLE lego_registry_approver');
      await approverClient.query(
        `INSERT INTO lego_registry_approval_decisions
           (id,request_id,reviewer_id,decision,reason,nonce,descriptor_digest,artifact_digest,manifest_digest,review_digest)
         VALUES ($1,$2,$3,'APPROVED','synthetic Stage B reviewer decision (not a real human approval)',$4,$5,$6,$7,$8)`,
        [approvalId, contract.requestId, reviewerId, nonceRow.nonce, contract.descriptorDigest,
          contract.artifactDigest, contract.manifestDigest, sealedReviewDigest]
      );
      await approverClient.query('COMMIT');
    } catch (error) {
      await approverClient.query('ROLLBACK');
      throw error;
    } finally {
      approverClient.release();
    }
    decisions.push({ role: contract.role, approvalId });
  }
  record('synthetic approver role wrote one-use decisions for both candidates',
    decisions.length === 2,
    decisions.map((item) => `${item.role}:${item.approvalId.slice(0, 8)}`).join(', '));

  // 7. Register both LEGOs as AVAILABLE_DISABLED. No auto-enable or publish.
  const registered: Array<{ role: string; registryId: string; state: string }> = [];
  for (const contract of contracts) {
    const registration = await registerLego(owner, {
      jobId: contract.jobId,
      contractId: contract.contractId,
      reviewerId,
      trustedVerifier: trusted
    });
    registered.push({ role: contract.role, registryId: registration.id, state: registration.state });
    await owner.query(
      `UPDATE adaptive_build_jobs SET status='REGISTERED', registry_id=$1, updated_at=now()
        WHERE build_request_id=$2 AND job_id=$3`,
      [registration.id, buildId, contract.jobId]
    );
  }
  record('both LEGOs registered AVAILABLE_DISABLED after approval',
    registered.length === 2 && registered.every((item) => item.state === 'AVAILABLE_DISABLED'),
    registered.map((item) => `${item.role}:${item.state}`).join(', '));

  const backendRegistration = registered.find((item) => item.role === 'backend')!;
  const uiRegistration = registered.find((item) => item.role === 'ui')!;

  // Partial registration must fail closed: temporarily clear the UI registry
  // link after setting the request REGISTERED, then attempt the notification.
  await updateBuildStatus(owner, buildId, 'REGISTERED', { registry_id: backendRegistration.registryId });
  await owner.query(
    `UPDATE adaptive_build_jobs SET status='REVIEW_READY', registry_id=NULL, updated_at=now()
      WHERE build_request_id=$1 AND job_id=$2`,
    [buildId, uiContract.jobId]
  );
  let partialDenied = false;
  try {
    await createPreviewNotification(owner, {
      workspace: 'synthetic-a', owner: requester.username, buildRequestId: buildId,
      registryId: backendRegistration.registryId, uiRegistryId: uiRegistration.registryId,
      title: 'partial', body: 'partial', oldPageRevision: baselineRevision, newPageSpec: previewSpec
    });
  } catch { partialDenied = true; }
  await owner.query(
    `UPDATE adaptive_build_jobs SET status='REGISTERED', registry_id=$1, updated_at=now()
      WHERE build_request_id=$2 AND job_id=$3`,
    [uiRegistration.registryId, buildId, uiContract.jobId]
  );
  addNegative('partial registration cannot notify', partialDenied, partialDenied ? 'notification guard denied' : 'partial notification accepted');

  let changedNotificationDenied = false;
  try {
    await createPreviewNotification(owner, {
      workspace: 'synthetic-a', owner: requester.username, buildRequestId: buildId,
      registryId: backendRegistration.registryId, uiRegistryId: uiRegistration.registryId,
      title: 'altered preview', body: 'altered', oldPageRevision: baselineRevision,
      newPageSpec: { ...previewSpec, title: 'Changed after approval' }
    });
  } catch { changedNotificationDenied = true; }
  addNegative('altered enhanced PageSpec cannot notify', changedNotificationDenied,
    changedNotificationDenied ? 'exact PageSpec binding denied' : 'altered preview accepted');

  // 8. Create the requester-only PREVIEW_READY notification bound to the exact
  // page revision and enhanced PageSpec.
  const notification = await createPreviewNotification(owner, {
    workspace: 'synthetic-a',
    owner: requester.username,
    buildRequestId: buildId,
    registryId: backendRegistration.registryId,
    uiRegistryId: uiRegistration.registryId,
    title: 'Raw weight preview is ready',
    body: 'Both verified raw-weight LEGOs are registered and disabled. Preview the enhanced page and opt in explicitly.',
    oldPageRevision: baselineRevision,
    newPageSpec: previewSpec
  });
  let notificationMutationDenied = false;
  try { await web.query('UPDATE adaptive_notifications SET new_page_spec=$2 WHERE id=$1',
    [notification.id, JSON.stringify({ ...previewSpec, title: 'Changed after notification' })]); }
  catch { notificationMutationDenied = true; }
  addNegative('delivered notification PageSpec is immutable', notificationMutationDenied,
    notificationMutationDenied ? 'notification mutation denied' : 'notification changed');
  const requesterNotifications = await listNotifications(owner, 'synthetic-a', requester.username);
  const peerNotifications = await listNotifications(owner, 'synthetic-a', peer.username);
  const peerHttpNotifications = await api(peerCookie, '/api/adaptive/notifications');
  record('one requester-only notification created; peer sees none',
    requesterNotifications.some((row) => row.id === notification.id) &&
      peerNotifications.length === 0 &&
      (peerHttpNotifications.body as { notifications: unknown[] }).notifications.length === 0,
    `requester ${requesterNotifications.length}, peer ${peerNotifications.length}`);

  // 9. Replay and altered approval must fail closed. Replaying the same
  // decision cannot create a second registry row or notification.
  let replayDenied = false;
  try {
    await registerLego(owner, {
      jobId: backendContract.jobId,
      contractId: backendContract.contractId,
      reviewerId,
      trustedVerifier: trusted
    });
  } catch { replayDenied = true; }
  addNegative('replayed approval cannot register twice', replayDenied, replayDenied ? 'registration rejected' : 'replay was accepted');
  let duplicateNotificationDenied = false;
  try {
    await createPreviewNotification(owner, {
      workspace: 'synthetic-a', owner: requester.username, buildRequestId: buildId,
      registryId: backendRegistration.registryId, uiRegistryId: uiRegistration.registryId,
      title: 'duplicate', body: 'duplicate', oldPageRevision: baselineRevision, newPageSpec: previewSpec
    });
  } catch { duplicateNotificationDenied = true; }
  addNegative('duplicate ready notification rejected', duplicateNotificationDenied, duplicateNotificationDenied ? 'unique build-notification index denied' : 'duplicate notification accepted');

  packet = await readPacket(buildId, reviewerId);
  packet.verifier = trusted;
  packet.negativeResults = negativeResults;
  writeFileSync(`${evidenceDir}/review-packet.json`, JSON.stringify(packet, null, 2));
  writeFileSync(`${evidenceDir}/review-packet.md`, reviewPacketMarkdown(packet));

  // 10. Browser evidence: final notification and peer isolation.
  await requesterSession.page.click('#refresh-builds');
  await requesterSession.page.waitForTimeout(1_000);
  await requesterSession.page.screenshot({ path: `${evidenceDir}/requester-desktop.png`, fullPage: true });
  await requesterSession.page.setViewportSize({ width: 375, height: 812 });
  await requesterSession.page.waitForTimeout(500);
  await requesterSession.page.screenshot({ path: `${evidenceDir}/requester-375.png`, fullPage: true });
  await requesterSession.context.close();

  const peerSession = await signInPage(peer.username, peer.password);
  await peerSession.page.screenshot({ path: `${evidenceDir}/peer-desktop.png`, fullPage: true });
  const peerBuildText = await peerSession.page.locator('#build-list').innerText();
  const peerNotificationText = await peerSession.page.locator('#notification-list').innerText();
  await peerSession.context.close();
  record('peer sees no build request, notification or page change',
    peerBuildText.includes('No build requests yet') && peerNotificationText.includes('No preview-ready notifications'),
    `peer builds: ${peerBuildText.trim()}, peer notifications: ${peerNotificationText.trim()}`);

  // 11. Cancellation and verifier outage still fail closed at the request level.
  const cancelledSubmit = await submitBuild(requesterCookie, {
    method: 'POST',
    body: JSON.stringify({ pageName: 'Adaptive review', pageRevision: baselineRevision, requestText: 'Show my raw daily weigh-ins (Stage B cancellation check)' })
  });
  const cancelledId = (cancelledSubmit.body as { id: string }).id;
  const cancel = await api(requesterCookie, '/api/adaptive/build/cancel', { method: 'POST', body: JSON.stringify({ id: cancelledId }) });
  const cancelledStatus = await api(requesterCookie, `/api/adaptive/build?id=${cancelledId}`);
  const cancelledNotifications = await owner.query('SELECT count(*)::int AS count FROM adaptive_notifications WHERE build_request_id=$1', [cancelledId]);
  record('cancelled request stays cancelled with no ready notification',
    cancel.status === 200 && (cancelledStatus.body as { status?: string }).status === 'CANCELLED' && cancelledNotifications.rows[0]?.count === 0,
    `cancel ${cancel.status}, status ${(cancelledStatus.body as { status?: string }).status}, notifications ${cancelledNotifications.rows[0]?.count}`);

  await stopRunner(healthyRunner);
  const outageRunner = startRunner(['--fail-verifier']);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const failedSubmit = await submitBuild(requesterCookie, {
    method: 'POST',
    body: JSON.stringify({ pageName: 'Adaptive review', pageRevision: baselineRevision, requestText: 'Show my raw daily weigh-ins (Stage B verifier outage check)' })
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
  record('verifier outage fails closed with no ready notification',
    failedStatus === 'FAILED' && failedNotifications.rows[0]?.count === 0,
    `status ${failedStatus}, notifications ${failedNotifications.rows[0]?.count}`);
  await stopRunner(outageRunner);

  // 12. Evidence file.
  const finalPacket = await readPacket(buildId, reviewerId);
  finalPacket.verifier = trusted;
  finalPacket.negativeResults = negativeResults;
  writeFileSync(`${evidenceDir}/review-packet.json`, JSON.stringify(finalPacket, null, 2));
  writeFileSync(`${evidenceDir}/review-packet.md`, reviewPacketMarkdown(finalPacket));
  const evidence = {
    generatedAt: new Date().toISOString(),
    mode: 'synthetic-disposable',
    requester: requester.username,
    peer: peer.username,
    build: {
      id: buildId,
      status: finalPacket.request?.status,
      pageRevision: finalPacket.request?.pageRevision,
      candidates: finalPacket.candidates.map((candidate) => ({
        role: candidate.role,
        jobId: candidate.jobId,
        status: candidate.status,
        artifactDigest: candidate.artifactDigest,
        manifestDigest: candidate.manifestDigest,
        contractId: candidate.contractId,
        eventTrace: candidate.eventTrace
      })),
      registered: finalPacket.registry,
      notification: finalPacket.notification
    },
    verifierBinding: trusted,
    negativeResults,
    cancelled: { id: cancelledId, status: 'CANCELLED', notifications: 0 },
    failed: { id: failedId, status: failedStatus, notifications: 0 },
    results
  };
  writeFileSync(`${evidenceDir}/results.json`, JSON.stringify(evidence, null, 2));
  const failed = results.filter((item) => !item.passed);
  console.log(`\n${failed.length === 0 ? 'PASS' : 'FAIL'} ${results.length - failed.length}/${results.length} Stage B cases`);
  if (failed.length) process.exitCode = 1;

  if (process.argv.includes('--stage-c')) {
    const stageCDir = 'evidence/adaptive-platform/stage-c-private-adoption';
    mkdirSync(stageCDir, { recursive: true });
    const stageC: Array<{ case: string; passed: boolean; detail: string }> = [];
    const check = (name: string, passed: boolean, detail: string) => {
      stageC.push({ case: name, passed, detail });
      console.log(`${passed ? 'PASS' : 'FAIL'} Stage C ${name} — ${detail}`);
    };
    const payload = { pageSpec: previewSpec, day: { localDate: '2026-11-21', timeZone: 'Asia/Kolkata' } };
    const previewBeforeOptIn = await api(requesterCookie, '/api/adaptive/data', { method: 'POST', body: JSON.stringify(payload) });
    const peerBeforeOptIn = await api(peerCookie, '/api/adaptive/data', { method: 'POST', body: JSON.stringify(payload) });
    check('requester-only preview gate', previewBeforeOptIn.status === 200 && peerBeforeOptIn.status === 403,
      `requester ${previewBeforeOptIn.status}, peer ${peerBeforeOptIn.status}`);
    const forgedSpec = { ...previewSpec, title: 'Unreviewed dashboard' };
    const forged = await api(requesterCookie, '/api/adaptive/data', { method: 'POST',
      body: JSON.stringify({ ...payload, pageSpec: forgedSpec }) });
    check('forged PageSpec denied before opt-in', forged.status === 403, `status ${forged.status}`);
    const prematureSave = await api(requesterCookie, '/api/adaptive/pages', { method: 'POST',
      body: JSON.stringify({ name: 'Adaptive review', pageSpec: previewSpec, expectedRevision: baselineRevision }) });
    check('preview cannot be saved before opt-in', prematureSave.status === 403, `status ${prematureSave.status}`);

    const comparisonSession = await signInPage(requester.username, requester.password);
    await comparisonSession.page.locator('#notification-list button', { hasText: 'Compare current and enhanced dashboards' }).first().click();
    await comparisonSession.page.locator('.comparison-pane').nth(1).locator('svg').first().waitFor({ state: 'visible' });
    const comparisonText = await comparisonSession.page.locator('.comparison').first().innerText();
    check('old and enhanced dashboard render together',
      comparisonText.includes('Current · revision') && comparisonText.includes('Enhanced preview') &&
      comparisonText.includes('Raw daily weigh-ins'), 'trusted data rendered in two comparison panes');
    await comparisonSession.page.screenshot({ path: `${stageCDir}/comparison-desktop.png`, fullPage: true });
    await comparisonSession.page.setViewportSize({ width: 375, height: 812 });
    await comparisonSession.page.screenshot({ path: `${stageCDir}/comparison-375.png`, fullPage: true });
    await comparisonSession.page.setViewportSize({ width: 1440, height: 900 });
    await comparisonSession.page.locator('#notification-list button', { hasText: 'Opt in to this registered LEGO' }).first().click();
    await comparisonSession.page.waitForTimeout(600);
    const requesterOptin = await api(requesterCookie, '/api/adaptive/registered');
    const requesterEnabled = (requesterOptin.body as { optins: Array<{ registry_id: string; enabled: boolean }> })
      .optins.some((item) => item.registry_id === backendRegistration.registryId && item.enabled);
    const peerOptinBefore = await api(peerCookie, '/api/adaptive/registered');
    check('requester opt-in leaves peer disabled', requesterEnabled &&
      !(peerOptinBefore.body as { optins: Array<{ enabled: boolean }> }).optins.some((item) => item.enabled),
      `requester enabled ${requesterEnabled}, peer enabled false`);

    const savedEnhanced = await api(requesterCookie, '/api/adaptive/pages', { method: 'POST',
      body: JSON.stringify({ name: 'Adaptive review', pageSpec: previewSpec, expectedRevision: baselineRevision }) });
    check('requester saves enhanced page after opt-in', savedEnhanced.status === 200,
      `status ${savedEnhanced.status}`);
    const historicalNotification = await api(requesterCookie, '/api/adaptive/notifications');
    const originalSpec = (historicalNotification.body as { notifications: Array<{ old_page_spec: { title?: string } | null }> })
      .notifications[0]?.old_page_spec;
    check('old comparison stays pinned after new page save', originalSpec?.title === defaultPageSpec().title,
      `old title ${originalSpec?.title ?? 'missing'}`);
    await comparisonSession.page.reload();
    await comparisonSession.page.locator('#dashboard').getByText('Raw daily weigh-ins').waitFor({ state: 'visible' });
    await comparisonSession.page.screenshot({ path: `${stageCDir}/adopted-desktop.png`, fullPage: true });
    await comparisonSession.context.close();

    const candidateCountBefore = await owner.query('SELECT count(*)::int AS n FROM adaptive_build_jobs');
    const peerSelect = await api(peerCookie, '/api/adaptive/registered/select', { method: 'POST',
      body: JSON.stringify({ registryId: backendRegistration.registryId }) });
    const peerStillOff = await api(peerCookie, '/api/adaptive/data', { method: 'POST', body: JSON.stringify(payload) });
    const peerEnable = await api(peerCookie, '/api/adaptive/optin', { method: 'POST',
      body: JSON.stringify({ registryId: backendRegistration.registryId, enabled: true }) });
    const peerAfterEnable = await api(peerCookie, '/api/adaptive/data', { method: 'POST', body: JSON.stringify(payload) });
    const ownerRaw = (previewBeforeOptIn.body as { queries: Array<{ id: string; rows: Array<{ weightKg: number | null }> }> }).queries
      .find((item) => item.id === 'raw-weight')?.rows.filter((item) => item.weightKg !== null) ?? [];
    const peerRaw = peerAfterEnable.status === 200
      ? ((peerAfterEnable.body as { queries: Array<{ id: string; rows: Array<{ weightKg: number | null }> }> }).queries
          .find((item) => item.id === 'raw-weight')?.rows.filter((item) => item.weightKg !== null) ?? []) : [];
    check('peer reuses same LEGO only after own opt-in',
      peerSelect.status === 200 && peerStillOff.status === 403 && peerEnable.status === 200 &&
      peerAfterEnable.status === 200 && ownerRaw.length === 7 && peerRaw.length === 3 &&
      peerRaw.every((item) => Number(item.weightKg) > 90),
      `off ${peerStillOff.status}, on ${peerAfterEnable.status}, owner ${ownerRaw.length}, peer ${peerRaw.length}`);
    const candidateCount = await owner.query('SELECT count(*)::int AS n FROM adaptive_build_jobs');
    check('peer reuse creates no candidate job', candidateCount.rows[0]?.n === candidateCountBefore.rows[0]?.n,
      `before ${candidateCountBefore.rows[0]?.n}, after ${candidateCount.rows[0]?.n}`);

    const registrar = await owner.connect();
    try {
      await registrar.query('BEGIN');
      await registrar.query('SET LOCAL ROLE lego_registry_registrar');
      await registrar.query("UPDATE lego_registry SET lifecycle_state='DEPRECATED', updated_at=now() WHERE id=$1",
        [backendRegistration.registryId]);
      await registrar.query('COMMIT');
    } catch (error) { await registrar.query('ROLLBACK'); throw error; }
    finally { registrar.release(); }
    const afterDeprecation = await api(requesterCookie, '/api/adaptive/data', { method: 'POST', body: JSON.stringify(payload) });
    const savedAfterDeprecation = await api(requesterCookie, '/api/adaptive/pages?name=Adaptive%20review');
    const recoveredPage = savedAfterDeprecation.body as Record<string, unknown>;
    check('deprecation disables enhanced preview and recovers prior saved page',
      afterDeprecation.status === 403 && savedAfterDeprecation.status === 200 &&
      typeof recoveredPage.recovery === 'string' &&
      Number(recoveredPage.displayedRevision) < Number(recoveredPage.revision),
      `preview ${afterDeprecation.status}, saved ${savedAfterDeprecation.status}, displayed ${recoveredPage.displayedRevision}`);
    const registrar2 = await owner.connect();
    try {
      await registrar2.query('BEGIN');
      await registrar2.query('SET LOCAL ROLE lego_registry_registrar');
      await registrar2.query("UPDATE lego_registry SET lifecycle_state='REVOKED', updated_at=now() WHERE id=$1",
        [backendRegistration.registryId]);
      await registrar2.query('COMMIT');
    } catch (error) { await registrar2.query('ROLLBACK'); throw error; }
    finally { registrar2.release(); }
    const afterRevocation = await api(peerCookie, '/api/adaptive/data', { method: 'POST', body: JSON.stringify(payload) });
    const audit = await owner.query('SELECT event FROM lego_registry_events WHERE registry_id=$1 ORDER BY created_at',
      [backendRegistration.registryId]);
    check('revocation stops peer access and retains audit trail',
      afterRevocation.status === 403 && audit.rows.some((row) => row.event === 'DEPRECATED') &&
      audit.rows.some((row) => row.event === 'REVOKED'),
      `peer ${afterRevocation.status}, events ${audit.rows.map((row) => row.event).join(',')}`);
    writeFileSync(`${stageCDir}/results.json`, JSON.stringify({
      mode: 'synthetic-disposable', generatedAt: new Date().toISOString(),
      stageBResult: { passed: results.filter((item) => item.passed).length, total: results.length },
      buildId, backendRegistryId: backendRegistration.registryId, uiRegistryId: uiRegistration.registryId,
      cases: stageC
    }, null, 2));
    const failedC = stageC.filter((item) => !item.passed);
    console.log(`\n${failedC.length === 0 ? 'PASS' : 'FAIL'} ${stageC.length - failedC.length}/${stageC.length} Stage C cases`);
    if (failedC.length) process.exitCode = 1;
  }
} finally {
  for (const runner of runners) await stopRunner(runner);
  await browser.close();
  await server?.close();
  await Promise.all([owner.end(), web.end(), worker.end(), finalizer.end()]);
  await db.close();
}

function reviewPacketMarkdown(packet: ReviewPacket): string {
  const lines: string[] = [
    '# Stage B review packet — synthetic raw-weight backend + UI',
    '',
    `Generated: ${packet.generatedAt}`,
    `Mode: ${packet.mode}`,
    '',
    '## Originating request',
    '',
    `- Request: ${packet.request?.id ?? 'missing'}`,
    `- Owner: ${packet.request?.owner ?? 'missing'} (workspace ${packet.request?.workspace ?? 'missing'})`,
    `- Page: ${packet.request?.pageName ?? 'missing'} revision ${packet.request?.pageRevision ?? 'missing'}`,
    `- Request text: ${packet.request?.requestText ?? 'missing'}`,
    `- Status: ${packet.request?.status ?? 'missing'}`,
    '',
    '## Candidates',
    ''
  ];
  for (const candidate of packet.candidates) {
    lines.push(`### ${candidate.role} — ${candidate.kind} ${candidate.variant ?? ''}`.trim());
    lines.push('');
    lines.push(`- Job: ${candidate.jobId}`);
    lines.push(`- Status: ${candidate.status}`);
    lines.push(`- Artifact: ${candidate.artifactId ?? 'missing'}`);
    lines.push(`- Artifact digest: ${candidate.artifactDigest ?? 'missing'}`);
    lines.push(`- Manifest digest: ${candidate.manifestDigest ?? 'missing'}`);
    lines.push(`- Descriptor digest: ${candidate.descriptorDigest ?? 'missing'}`);
    lines.push(`- Source digest: ${candidate.sourceDigest ?? 'missing'}`);
    lines.push(`- Contract: ${candidate.contractId ?? 'missing'}`);
    lines.push(`- Provides: ${(candidate.provides ?? []).join(', ') || 'none'}`);
    lines.push(`- Requires: ${(candidate.requires ?? []).join(', ') || 'none'}`);
    lines.push(`- Effects: ${JSON.stringify(candidate.effects ?? {})}`);
    lines.push(`- Dependencies: ${JSON.stringify(candidate.dependencies ?? [])}`);
    lines.push(`- Verifier key: ${candidate.verifierKeyId ?? 'missing'}`);
    lines.push(`- Evidence expires: ${candidate.evidenceExpiresAt ?? 'missing'}`);
    lines.push(`- Signed evidence passed: ${candidate.signedEvidencePassed ?? 'missing'}`);
    lines.push(`- Event trace: ${candidate.eventTrace.length} events`);
    lines.push('');
  }
  lines.push('## Approval gate', '');
  lines.push(`- Registrar role: ${packet.approvalGate.registrarRole}`);
  lines.push(`- Approver role: ${packet.approvalGate.approverRole}`);
  lines.push(`- Reviewer: ${packet.approvalGate.reviewerId} (synthetic: ${packet.approvalGate.synthetic})`);
  lines.push(`- Requester/web/worker can decide: ${packet.approvalGate.requesterCanDecide}/${packet.approvalGate.webCanDecide}/${packet.approvalGate.workerCanDecide}`);
  lines.push(`- Decision: ${packet.approval ? `${packet.approval.decision} by ${packet.approval.reviewerId} at ${packet.approval.decidedAt}` : 'awaiting independent reviewer decision'}`);
  lines.push('');
  lines.push('## Registry', '');
  if (!packet.registry.length) lines.push('- No registry rows yet (approval gate).');
  for (const row of packet.registry) lines.push(`- ${row.legoId} ${row.version}: ${row.lifecycleState} (registry ${row.registryId})`);
  lines.push('');
  lines.push('## Notification', '');
  lines.push(packet.notification ? `- ${packet.notification.id} for ${packet.notification.owner}, page revision ${packet.notification.oldPageRevision}` : '- No notification yet.');
  lines.push('');
  lines.push('## Negative results', '');
  if (!packet.negativeResults.length) lines.push('- Not run yet.');
  for (const item of packet.negativeResults) lines.push(`- ${item.passed ? 'PASS' : 'FAIL'} ${item.case} — ${item.detail}`);
  lines.push('');
  lines.push('## Rollback target', '');
  lines.push(`- ${packet.rollbackTarget.controlTable}: ${packet.rollbackTarget.currentState} → ${packet.rollbackTarget.rollbackState}`);
  lines.push(`- Registry rows: ${packet.rollbackTarget.registryIds.join(', ') || 'none'}`);
  lines.push('');
  lines.push('The reviewer decision is a synthetic test fixture, not a real human approval. No LEGO is enabled or published.');
  return lines.join('\n');
}
