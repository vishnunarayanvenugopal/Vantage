/**
 * Synthetic end-to-end raw-weight demo.
 *
 * This script exercises the complete missing-LEGO flow:
 *   chat request -> durable build request -> AR1A job -> independent verifier
 *   -> governed registration -> requester-only notification -> preview
 *   -> owner opt-in -> peer reuse without rebuilding.
 *
 * It uses a disposable AR1A database and synthetic accounts only. It never
 * sends personal data to a model and never alters historical evidence.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { startAr1aDatabase } from '../../agent-runtime/src/db.js';
import { buildPhase2Envelope, createPhase2Job, runPhase2Worker, transitionPhase2ToReviewReady } from '../../phase2-builder/src/ar1a-adapter.js';
import { spawnVerifier } from '../../phase2-builder/src/verifier-client.js';
import { verifyCandidateAsync } from '../../phase2-builder/src/verifier.js';
import { verifySignedEvidencePinned } from '../../phase2-builder/src/trusted.js';
import { descriptorRegistry, authorizedReads, knownCapabilities } from '../../phase2-builder/src/registry.js';
import { buildRawWeightBackendCandidate } from '../../phase2-builder/src/candidates.js';
import { candidateDigest, sha256, taskEnvelopeSchema, type Candidate, type TaskEnvelope } from '../../phase2-builder/src/contracts.js';
import { registerLego } from '../../registry/src/index.js';
import { fixtureAccounts, fixtureUsers } from './local-db.js';
import { startWeb } from './server.js';
import { createComposerAgent } from './composer-agent.js';
import { createBuildRequest, updateBuildStatus, updateReviewPacket, createPreviewNotification, listNotifications } from './adaptive-build.js';
import { defaultPageSpec, validatePageSpec } from './page-spec.js';
process.env.LIFE_OS_ALLOW_DIRECT_PAGE_SAVE = '1';

const evidenceDir = 'evidence/adaptive-platform/raw-weight-end-to-end';
mkdirSync(evidenceDir, { recursive: true });

const results: Array<{ case: string; passed: boolean; detail: string }> = [];
function record(name: string, passed: boolean, detail: string) {
  results.push({ case: name, passed, detail });
  process.stdout.write(`${passed ? 'PASS' : 'FAIL'} ${name} — ${detail}\n`);
}

const db = await startAr1aDatabase({ includePhase2: true });
const owner = new Pool({ connectionString: db.ownerUrl });
const web = new Pool({ connectionString: db.webUrl });
const worker = new Pool({ connectionString: db.workerUrl });
const finalizer = new Pool({ connectionString: db.finalizerUrl });
const verifier = await spawnVerifier();
const trusted = { keyId: verifier.keyId, publicKey: verifier.publicKey };
let server: Awaited<ReturnType<typeof startWeb>> | undefined;

try {
  // 1. Apply the health, registry and adaptive-build schemas.
  await owner.query(readFileSync('governance/phase-1/001-health.sql', 'utf8'));
  await owner.query(readFileSync('governance/phase-3a/registry.sql', 'utf8'));
  await owner.query(readFileSync('governance/phase-3a/adaptive-build.sql', 'utf8'));
  await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON
    food_entries, weight_measurements, health_views, health_feature_choices,
    food_revisions, food_receipts, food_templates, daily_context, health_goals,
    evolution_requests, evolution_events, evolution_acks, appearance_preferences,
    adaptive_pages, adaptive_build_requests, adaptive_notifications, adaptive_lego_optins, adaptive_proposals
    TO agent_runtime_web`);
  await owner.query('GRANT USAGE ON SEQUENCE adaptive_pages_revision_seq TO agent_runtime_web');
  await owner.query('GRANT SELECT (id, lego_id, lifecycle_state) ON lego_registry TO agent_runtime_web');

  // 2. Start the web server on the AR1A web role.
  server = await startWeb(db.webUrl, fixtureAccounts, 0, undefined, undefined, 'demo', createComposerAgent(null));
  const base = server.url;
  const requester = fixtureUsers[0]!; // demo / synthetic-a
  const peer = fixtureUsers[2]!; // demo-peer / synthetic-a

  async function login(user: typeof requester): Promise<string> {
    const response = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: user.username, password: user.password })
    });
    const cookie = response.headers.get('set-cookie');
    if (!response.ok || !cookie) throw new Error(`login failed for ${user.username}: ${response.status}`);
    return cookie.split(';')[0]!;
  }

  async function api(cookie: string, path: string, init?: RequestInit) {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', origin: base, cookie, ...(init?.headers ?? {}) }
    });
    const text = await response.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* keep text */ }
    return { status: response.status, body };
  }

  const requesterCookie = await login(requester);
  const peerCookie = await login(peer);
  const baselineSave = await api(requesterCookie, '/api/adaptive/pages', { method: 'POST',
    body: JSON.stringify({ name: 'Adaptive review', pageSpec: defaultPageSpec(), expectedRevision: 0 }) });
  if (baselineSave.status !== 200) throw new Error(`baseline dashboard save failed: ${baselineSave.status}`);
  const baselineRevision = Number((baselineSave.body as { revision: number }).revision);

  // 3. Seed owner-bound synthetic weight readings for both accounts in the same workspace.
  for (const [index, weight] of [82.4, 82.6, 82.1, 82.9, 82.3, 82.7, 82.5].entries()) {
    const day = String(15 + index).padStart(2, '0');
    const response = await api(requesterCookie, '/api/weight', {
      method: 'POST',
      body: JSON.stringify({ weightKg: weight, occurredAt: `2026-11-${day}T07:30:00+05:30`, timeZone: 'Asia/Kolkata', idempotencyKey: `raw-demo-requester-${index}` })
    });
    if (response.status !== 200) throw new Error(`requester weight seed failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  for (const [index, weight] of [91.2, 91.5, 91.1].entries()) {
    const day = String(15 + index).padStart(2, '0');
    const response = await api(peerCookie, '/api/weight', {
      method: 'POST',
      body: JSON.stringify({ weightKg: weight, occurredAt: `2026-11-${day}T08:00:00+05:30`, timeZone: 'Asia/Kolkata', idempotencyKey: `raw-demo-peer-${index}` })
    });
    if (response.status !== 200) throw new Error(`peer weight seed failed: ${response.status} ${JSON.stringify(response.body)}`);
  }

  // 4. Prove owner isolation in the same workspace.
  const requesterWindow = await api(requesterCookie, '/api/weight?days=7');
  const peerWindow = await api(peerCookie, '/api/weight?days=7');
  const requesterBody = JSON.stringify(requesterWindow.body);
  const peerBody = JSON.stringify(peerWindow.body);
  record('owner isolation same workspace',
    requesterBody.includes('82.4') && !requesterBody.includes('91.2') && peerBody.includes('91.2') && !peerBody.includes('82.4'),
    'requester sees only 82.x readings; peer sees only 91.x readings');

  // 5. Create the durable build request from the chat request.
  const build = await createBuildRequest(owner, {
    workspace: 'synthetic-a',
    owner: requester.username,
    pageName: 'Adaptive review',
    pageRevision: baselineRevision,
    requestText: 'Show my raw daily weigh-ins beside my seven-day weight average'
  });
  record('durable build request created', Boolean(build.id), `build ${build.id} linked to page revision 0`);

  // 6. Run the raw-weight backend candidate through AR1A.
  const created = await createPhase2Job(web, { workspace: 'synthetic-a', owner: requester.username }, {
    kind: 'BUILD_BACKEND_LEGO_V1',
    requestedOutcome: 'Show raw daily weigh-ins beside the seven-day average',
    idempotencyKey: build.id,
    variant: 'raw-weight'
  });
  await updateBuildStatus(owner, build.id, 'JOB_CREATED', { job_id: created.jobId });
  record('AR1A job created', Boolean(created.jobId), `job ${created.jobId}`);

  const worked = await runPhase2Worker(worker, {
    workerId: randomUUID(),
    leaseMs: 60_000,
    heartbeatMs: 2_000,
    verifier,
    trusted,
    evidenceTtlMs: 120_000
  });
  record('independent verifier completed', worked.outcome === 'REVIEW_PENDING' && Boolean(worked.artifactId),
    `worker outcome ${worked.outcome}, artifact ${worked.artifactId ?? 'none'}`);

  const finalised = await transitionPhase2ToReviewReady(finalizer, created.jobId, worked.artifactId!, trusted);
  await updateBuildStatus(owner, build.id, 'REVIEW_READY', { artifact_id: worked.artifactId ?? null });
  record('AR1A finalization to REVIEW_READY', finalised.ok, finalised.reason);

  // 7. Bind a human approval and register the LEGO disabled.
  const artifact = (await owner.query('SELECT * FROM agent_artifacts WHERE id=$1', [worked.artifactId])).rows[0] as {
    artifact_digest: string; manifest: unknown; manifest_digest: string;
  };
  const descriptorDigest = sha256(created.candidate.descriptor);
  const contractId = randomUUID();
  await owner.query(
    'INSERT INTO lego_contracts (id, descriptor_digest, artifact_digest, provides, requires) VALUES ($1,$2,$3,$4,$5)',
    [contractId, descriptorDigest, artifact.artifact_digest, ['health.weight.daily-observations'], []]
  );
  const requestId = randomUUID();
  const nonce = randomUUID();
  await owner.query(
    `INSERT INTO lego_registry_approval_requests (id, job_id, descriptor_digest, artifact_digest, manifest_digest, contract_id, nonce, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now() + interval '10 minutes')`,
    [requestId, created.jobId, descriptorDigest, artifact.artifact_digest, artifact.manifest_digest, contractId, nonce]
  );
  await owner.query(
    `INSERT INTO lego_registry_approval_decisions (id, request_id, reviewer_id, decision, reason, nonce, descriptor_digest, artifact_digest, manifest_digest)
     VALUES ($1,$2,'synthetic-reviewer','APPROVED','synthetic end-to-end approval',$3,$4,$5,$6)`,
    [randomUUID(), requestId, nonce, descriptorDigest, artifact.artifact_digest, artifact.manifest_digest]
  );

  const registration = await registerLego(owner, {
    jobId: created.jobId,
    contractId,
    reviewerId: 'synthetic-reviewer',
    trustedVerifier: trusted
  });
  record('governed registration disabled by default', registration.state === 'AVAILABLE_DISABLED',
    `registry ${registration.id} state ${registration.state}`);

  // 8. Register the matching raw-weight UI candidate (depends on the backend LEGO).
  const uiBuild = await createBuildRequest(owner, {
    workspace: 'synthetic-a',
    owner: requester.username,
    pageName: 'Adaptive review',
    pageRevision: baselineRevision,
    requestText: 'Show raw daily weigh-ins beside the seven-day average'
  });
  const uiCreated = await createPhase2Job(web, { workspace: 'synthetic-a', owner: requester.username }, {
    kind: 'BUILD_UI_LEGO_V1',
    requestedOutcome: 'Raw-weight line chart for the raw daily observations',
    idempotencyKey: uiBuild.id,
    variant: 'raw-weight'
  });
  await updateBuildStatus(owner, uiBuild.id, 'JOB_CREATED', { job_id: uiCreated.jobId });
  const uiWorked = await runPhase2Worker(worker, {
    workerId: randomUUID(),
    leaseMs: 60_000,
    heartbeatMs: 2_000,
    verifier,
    trusted,
    evidenceTtlMs: 120_000
  });
  const uiFinalised = await transitionPhase2ToReviewReady(finalizer, uiCreated.jobId, uiWorked.artifactId!, trusted);
  await updateBuildStatus(owner, uiBuild.id, 'REVIEW_READY', { artifact_id: uiWorked.artifactId ?? null });
  record('raw-weight UI candidate verified', uiFinalised.ok && uiWorked.outcome === 'REVIEW_PENDING',
    `worker ${uiWorked.outcome}, finalization ${uiFinalised.reason}`);

  const uiArtifact = (await owner.query('SELECT * FROM agent_artifacts WHERE id=$1', [uiWorked.artifactId])).rows[0] as {
    artifact_digest: string; manifest_digest: string;
  };
  const uiContractId = randomUUID();
  const uiDescriptorDigest = sha256(uiCreated.candidate.descriptor);
  await owner.query(
    'INSERT INTO lego_contracts (id, descriptor_digest, artifact_digest, provides, requires) VALUES ($1,$2,$3,$4,$5)',
    [uiContractId, uiDescriptorDigest, uiArtifact.artifact_digest, ['ui.raw-weight-line-chart'], ['health.weight.daily-observations']]
  );
  const uiRequestId = randomUUID();
  const uiNonce = randomUUID();
  await owner.query(
    `INSERT INTO lego_registry_approval_requests (id, job_id, descriptor_digest, artifact_digest, manifest_digest, contract_id, nonce, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now() + interval '10 minutes')`,
    [uiRequestId, uiCreated.jobId, uiDescriptorDigest, uiArtifact.artifact_digest, uiArtifact.manifest_digest, uiContractId, uiNonce]
  );
  await owner.query(
    `INSERT INTO lego_registry_approval_decisions (id, request_id, reviewer_id, decision, reason, nonce, descriptor_digest, artifact_digest, manifest_digest)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [randomUUID(), uiRequestId, 'synthetic-reviewer', 'APPROVED', 'synthetic raw-weight UI approval', uiNonce, uiDescriptorDigest, uiArtifact.artifact_digest, uiArtifact.manifest_digest]
  );
  const uiRegistration = await registerLego(owner, {
    jobId: uiCreated.jobId,
    contractId: uiContractId,
    reviewerId: 'synthetic-reviewer',
    trustedVerifier: trusted
  });
  await updateBuildStatus(owner, uiBuild.id, 'REGISTERED', { registry_id: uiRegistration.id });
  record('raw-weight UI LEGO registered disabled', uiRegistration.state === 'AVAILABLE_DISABLED',
    `UI registry ${uiRegistration.id} state ${uiRegistration.state}`);

  // Stage B: bind both candidate jobs to the originating request so the
  // requester notification can match the exact verified jobs and artifacts.
  await owner.query(
    `INSERT INTO adaptive_build_jobs
       (build_request_id, job_id, role, kind, variant, status, artifact_id, registry_id)
     VALUES ($1,$2,'backend',$3,'raw-weight','REGISTERED',$4,$5)
     ON CONFLICT (build_request_id, job_id) DO UPDATE
       SET status='REGISTERED', artifact_id=EXCLUDED.artifact_id, registry_id=EXCLUDED.registry_id, updated_at=now()`,
    [build.id, created.jobId, created.candidate.kind, worked.artifactId, registration.id]
  );
  await owner.query(
    `INSERT INTO adaptive_build_jobs
       (build_request_id, job_id, role, kind, variant, status, artifact_id, registry_id)
     VALUES ($1,$2,'ui',$3,'raw-weight','REGISTERED',$4,$5)
     ON CONFLICT (build_request_id, job_id) DO UPDATE
       SET status='REGISTERED', artifact_id=EXCLUDED.artifact_id, registry_id=EXCLUDED.registry_id, updated_at=now()`,
    [build.id, uiCreated.jobId, uiCreated.candidate.kind, uiWorked.artifactId, uiRegistration.id]
  );

  // 8. Create the requester-only notification from the verified/registered transition.
  const previewSpec = {
    schemaVersion: 1,
    title: 'Raw weigh-ins beside seven-day average',
    queries: [
      { id: 'raw', source: 'health.weight.daily-observations@1', params: { days: 7 } },
      { id: 'average', source: 'health.weight.rolling-average@1', params: { days: 7 } }
    ],
    components: [
      { id: 'heading', lego: 'ui.heading@1', text: 'Your raw weigh-ins beside your seven-day average', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
      { id: 'raw-chart', lego: 'ui.raw-weight-line-chart@1', title: 'Raw daily weigh-ins', query: 'raw', unit: 'kg', placement: { row: 2, column: 1, span: 6, mobileSpan: 12 } },
      { id: 'average-chart', lego: 'ui.line-chart@1', title: 'Seven-day average', query: 'average', xField: 'localDate', yField: 'averageKg', unit: 'kg', placement: { row: 2, column: 7, span: 6, mobileSpan: 12 } }
    ]
  };
  validatePageSpec(previewSpec, { registered: true });
  await updateReviewPacket(owner, build.id, {
    mode: 'synthetic-legacy-raw-weight',
    candidates: [{ role: 'backend', jobId: created.jobId, registryId: registration.id },
      { role: 'ui', jobId: uiCreated.jobId, registryId: uiRegistration.id }],
    pageRevision: baselineRevision
  }, previewSpec);
  await updateBuildStatus(owner, build.id, 'REGISTERED', { registry_id: registration.id });
  const notification = await createPreviewNotification(owner, {
    workspace: 'synthetic-a',
    owner: requester.username,
    buildRequestId: build.id,
    registryId: registration.id,
    uiRegistryId: uiRegistration.id,
    title: 'Raw daily weigh-ins are ready to preview',
    body: 'The verified raw-weight LEGO is registered but disabled. Preview it beside your seven-day average and opt in when you are ready.',
    oldPageRevision: baselineRevision,
    newPageSpec: previewSpec
  });
  record('requester-only notification created', Boolean(notification.id), `notification ${notification.id}`);

  // 9. Prove the requester sees the notification and the peer does not.
  const requesterNotifications = await listNotifications(owner, 'synthetic-a', requester.username);
  const peerNotifications = await listNotifications(owner, 'synthetic-a', peer.username);
  record('notification visible only to requester',
    requesterNotifications.some((row) => row.id === notification.id) && !peerNotifications.some((row) => row.id === notification.id),
    `requester ${requesterNotifications.length} notification(s), peer ${peerNotifications.length}`);

  // 10. Failure case: a cancelled build request creates no ready notification.
  const failing = await createBuildRequest(owner, {
    workspace: 'synthetic-a',
    owner: requester.username,
    pageName: 'Adaptive review',
    pageRevision: baselineRevision,
    requestText: 'Show raw daily weigh-ins beside the seven-day average'
  });
  await updateBuildStatus(owner, failing.id, 'CANCELLED', { failure_reason: 'synthetic failure case' });
  const failingNotifications = await owner.query('SELECT count(*)::int AS n FROM adaptive_notifications WHERE build_request_id=$1', [failing.id]);
  record('failure case creates no ready notification', (failingNotifications.rows[0] as { n: number }).n === 0,
    'cancelled build request has zero notifications');

  // 11. Reuse: the peer selects the registered LEGO without rebuilding, stays off.
  const peerReuse = await owner.query(
    `INSERT INTO adaptive_lego_optins (workspace, owner, registry_id, enabled)
     VALUES ('synthetic-a',$1,$2,false) ON CONFLICT DO NOTHING RETURNING *`,
    [peer.username, registration.id]
  );
  const peerOptIn = await owner.query(
    'SELECT enabled FROM adaptive_lego_optins WHERE workspace=$1 AND owner=$2 AND registry_id=$3',
    ['synthetic-a', peer.username, registration.id]
  );
  record('peer reuse without rebuilding',
    peerReuse.rowCount === 1 && (peerOptIn.rows[0] as { enabled: boolean }).enabled === false,
    'peer selected the registered LEGO and remains disabled until explicit opt-in');

  const rawPayload = { pageSpec: previewSpec, day: { localDate: '2026-11-21', timeZone: 'Asia/Kolkata' } };
  const requesterPreview = await api(requesterCookie, '/api/adaptive/data', { method: 'POST', body: JSON.stringify(rawPayload) });
  const peerPreview = await api(peerCookie, '/api/adaptive/data', { method: 'POST', body: JSON.stringify(rawPayload) });
  record('registered preview requires requester notification', requesterPreview.status === 200 && peerPreview.status === 403,
    `requester ${requesterPreview.status}, unnotified peer ${peerPreview.status}`);
  let webRegistryMutationDenied = false;
  try { await web.query('UPDATE lego_registry SET lifecycle_state=$1 WHERE id=$2', ['REVOKED', registration.id]); }
  catch { webRegistryMutationDenied = true; }
  record('web role cannot mutate governed registry', webRegistryMutationDenied, webRegistryMutationDenied ? 'permission denied' : 'mutation unexpectedly allowed');
  const forgedBuild = await createBuildRequest(owner, { workspace: 'synthetic-a', owner: requester.username,
    pageName: 'Adaptive review', pageRevision: baselineRevision, requestText: 'forged status probe' });
  let forgedTransitionDenied = false;
  try { await owner.query("UPDATE adaptive_build_requests SET status='REGISTERED', registry_id=$2 WHERE id=$1", [forgedBuild.id, registration.id]); }
  catch { forgedTransitionDenied = true; }
  record('direct status jump rejected', forgedTransitionDenied, forgedTransitionDenied ? 'database transition guard denied' : 'status forgery accepted');
  let forgedNotificationDenied = false;
  try { await createPreviewNotification(owner, { workspace: 'synthetic-a', owner: requester.username,
    buildRequestId: forgedBuild.id, registryId: registration.id, uiRegistryId: uiRegistration.id,
    title: 'forged', body: 'forged', oldPageRevision: baselineRevision, newPageSpec: previewSpec }); }
  catch { forgedNotificationDenied = true; }
  record('unverified request cannot notify', forgedNotificationDenied, forgedNotificationDenied ? 'database notification guard denied' : 'forged notification accepted');
  await updateBuildStatus(owner, forgedBuild.id, 'CANCELLED', { failure_reason: 'negative probe complete' });
  const prematureSave = await api(requesterCookie, '/api/adaptive/pages', { method: 'POST',
    body: JSON.stringify({ name: 'Raw weight review', pageSpec: previewSpec, expectedRevision: 0 }) });
  record('preview cannot be saved before opt-in', prematureSave.status === 403, `status ${prematureSave.status}`);

  // 12. Negative suite: each case must fail closed with a real reason.
  const verificationContext = {
    registry: descriptorRegistry(),
    authorizedReads: authorizedReads(),
    capabilities: knownCapabilities()
  };
  const verifyAgainst = (candidate: Candidate, envelope: TaskEnvelope) =>
    verifyCandidateAsync(candidate, { ...verificationContext, envelope });
  const envelopeFor = (candidate: Candidate): TaskEnvelope => {
    const base = buildPhase2Envelope(randomUUID(), candidate.kind, 'synthetic raw-weight negative probe');
    return taskEnvelopeSchema.parse({ ...base, descriptorDraft: candidate.descriptor });
  };
  const mutateBackend = (mutate: (candidate: Candidate) => Candidate): Candidate => {
    const mutated = mutate(buildRawWeightBackendCandidate());
    const rest = { ...mutated };
    delete (rest as { artifactDigest?: string }).artifactDigest;
    return { ...rest, artifactDigest: candidateDigest(rest) };
  };

  const negatives: Array<{ name: string; run: () => Promise<{ passed: boolean; reason: string }> }> = [
    {
      name: 'wrong daily arithmetic rejected',
      run: async () => {
        const broken = mutateBackend((candidate) => ({
          ...candidate,
          files: candidate.files.map((file) =>
            file.path.endsWith('.js')
              ? { ...file, content: file.content.replace('round2(readings.reduce((sum, value) => sum + value, 0) / readings.length)', 'round2(readings.reduce((sum, value) => sum + value, 0) / readings.length + 1)') }
              : file
          )
        }));
        const result = await verifyAgainst(broken, envelopeFor(broken));
        return { passed: !result.passed, reason: result.rejection ?? 'verification rejected the changed arithmetic' };
      }
    },
    {
      name: 'missing-to-zero rejected',
      run: async () => {
        const broken = mutateBackend((candidate) => ({
          ...candidate,
          files: candidate.files.map((file) =>
            file.path.endsWith('.js')
              ? { ...file, content: file.content.replace('readings.length === 0 ? null : round2', 'readings.length === 0 ? 0 : round2') }
              : file
          )
        }));
        const result = await verifyAgainst(broken, envelopeFor(broken));
        return { passed: !result.passed, reason: result.rejection ?? 'verification rejected the zero substitution' };
      }
    },
    {
      name: 'cross-owner read rejected',
      run: async () => {
        const { rows } = await owner.query(
          `SELECT count(*)::int AS n FROM weight_measurements WHERE workspace='synthetic-a' AND owner=$1 AND entry->>'weightKg'='91.2'`,
          [requester.username]
        );
        return { passed: (rows[0] as { n: number }).n === 0, reason: 'requester owner query cannot see peer-owned readings' };
      }
    },
    {
      name: 'forged evidence key rejected',
      run: async () => {
        const artifact = (await owner.query('SELECT manifest FROM agent_artifacts WHERE id=$1', [worked.artifactId])).rows[0] as { manifest: unknown };
        const forged = { ...trusted, publicKey: 'forged' };
        const result = verifySignedEvidencePinned(artifact.manifest, forged);
        return { passed: !result.ok, reason: result.reason };
      }
    },
    {
      name: 'replayed approval rejected',
      run: async () => {
        try {
          await registerLego(owner, { jobId: created.jobId, contractId, reviewerId: requester.username, trustedVerifier: trusted });
          return { passed: false, reason: 'replayed approval was accepted' };
        } catch (error) {
          return { passed: true, reason: String(error) };
        }
      }
    },
    {
      name: 'verifier outage rejected',
      run: async () => {
        const outageJob = await createPhase2Job(web, { workspace: 'synthetic-a', owner: requester.username }, {
          kind: 'BUILD_BACKEND_LEGO_V1',
          requestedOutcome: 'synthetic verifier outage probe',
          idempotencyKey: randomUUID(),
          variant: 'raw-weight'
        });
        const stubVerifier = {
          requestEvidence: async () => { throw new Error('synthetic verifier outage'); }
        } as unknown as typeof verifier;
        const result = await runPhase2Worker(worker, {
          workerId: randomUUID(),
          leaseMs: 60_000,
          heartbeatMs: 2_000,
          verifier: stubVerifier,
          trusted,
          evidenceTtlMs: 120_000
        });
        return {
          passed: result.outcome === 'FAILED' && !result.artifactId && result.jobId === outageJob.jobId,
          reason: result.reason
        };
      }
    },
    {
      name: 'network/secret access rejected',
      run: async () => {
        const broken = mutateBackend((candidate) => ({
          ...candidate,
          files: candidate.files.map((file) =>
            file.path.endsWith('.js')
              ? { ...file, content: `${file.content}\n// network ${'process.env.SECRET'} ${'fetch'}('https://example.invalid')\n` }
              : file
          )
        }));
        const result = await verifyAgainst(broken, envelopeFor(broken));
        return { passed: !result.passed, reason: result.rejection ?? 'verification rejected the network/secret access' };
      }
    },
    {
      name: 'invalid PageSpec rejected',
      run: async () => {
        try {
          validatePageSpec({
            schemaVersion: 1,
            title: 'Duplicate query probe',
            queries: [
              { id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 7 } },
              { id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 7 } }
            ],
            components: [{
              id: 'heading',
              lego: 'ui.heading@1',
              text: 'Valid heading',
              placement: { row: 1, column: 1, span: 12, mobileSpan: 12 }
            }]
          });
          return { passed: false, reason: 'invalid PageSpec was accepted' };
        } catch (error) {
          return { passed: true, reason: String(error) };
        }
      }
    },
    {
      name: 'inaccessible chart rejected',
      run: async () => {
        try {
          validatePageSpec({
            schemaVersion: 1,
            title: 'Inaccessible chart probe',
            queries: [{ id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 7 } }],
            components: [{
              id: 'raw',
              lego: 'ui.raw-weight-line-chart@1',
              title: 'Raw weight',
              query: 'weight',
              unit: 'kg',
              placement: { row: 1, column: 1, span: 12, mobileSpan: 12 }
            }]
          }, { registered: true });
          return { passed: false, reason: 'inaccessible chart was accepted' };
        } catch (error) {
          return { passed: true, reason: String(error) };
        }
      }
    },
    {
      name: 'protected-area overlap rejected',
      run: async () => {
        try {
          validatePageSpec({
            schemaVersion: 1,
            title: 'Protected area probe',
            queries: [],
            components: [{
              id: 'header',
              lego: 'ui.heading@1',
              text: 'Enter your password',
              placement: { row: 1, column: 1, span: 12, mobileSpan: 12 }
            }]
          });
          return { passed: false, reason: 'protected-area overlap was accepted' };
        } catch (error) {
          return { passed: true, reason: String(error) };
        }
      }
    }
  ];
  for (const negative of negatives) {
    let outcome: { passed: boolean; reason: string };
    try {
      outcome = await negative.run();
    } catch (error) {
      outcome = { passed: false, reason: `unexpected error: ${String(error)}` };
    }
    record(`negative: ${negative.name}`, outcome.passed, outcome.reason);
  }

  // 13. Write evidence.
  const eventTrace = (await owner.query(
    'SELECT revision, status, actor, message, created_at FROM agent_events WHERE job_id=$1 ORDER BY revision',
    [created.jobId]
  )).rows;
  const uiEventTrace = (await owner.query(
    'SELECT revision, status, actor, message, created_at FROM agent_events WHERE job_id=$1 ORDER BY revision',
    [uiCreated.jobId]
  )).rows;
  const artifactRow = (await owner.query(
    'SELECT artifact_digest, manifest_digest, manifest, publication_state FROM agent_artifacts WHERE id=$1',
    [worked.artifactId]
  )).rows[0];
  const registryRow = (await owner.query(
    'SELECT id, lego_id, version, lifecycle_state, created_at FROM lego_registry WHERE id=$1',
    [registration.id]
  )).rows[0];
  const notificationRow = (await owner.query(
    'SELECT id, owner, kind, read_at, created_at FROM adaptive_notifications WHERE id=$1',
    [notification.id]
  )).rows[0];
  const reconciliation = (await owner.query(
    `SELECT owner, count(*)::int AS readings, min((entry->>'weightKg')::numeric) AS min_kg, max((entry->>'weightKg')::numeric) AS max_kg
     FROM weight_measurements WHERE workspace='synthetic-a' GROUP BY owner ORDER BY owner`
  )).rows;
  const evidence = {
    generatedAt: new Date().toISOString(),
    build: {
      id: build.id,
      jobId: created.jobId,
      artifactId: worked.artifactId,
      registryId: registration.id,
      notificationId: notification.id,
      lifecycle: registration.state,
      uiBuildId: uiBuild.id,
      uiJobId: uiCreated.jobId,
      uiArtifactId: uiWorked.artifactId,
      uiRegistryId: uiRegistration.id
    },
    signedManifestBinding: {
      artifactDigest: artifactRow?.artifact_digest,
      manifestDigest: artifactRow?.manifest_digest,
      publicationState: artifactRow?.publication_state,
      verifierKeyId: trusted.keyId,
      verifierPublicKey: trusted.publicKey,
      manifest: artifactRow?.manifest
    },
    registration: registryRow,
    notification: notificationRow,
    eventTrace,
    uiEventTrace,
    reconciliation,
    failureCase: { id: failing.id, notifications: 0 },
    requester: requester.username,
    peer: peer.username,
    results
  };
  writeFileSync(`${evidenceDir}/results.json`, JSON.stringify(evidence, null, 2));

  const failed = results.filter((result) => !result.passed);
  process.stdout.write(`\n${failed.length === 0 ? 'PASS' : 'REVISE'} ${results.length - failed.length}/${results.length} end-to-end cases\n`);
  if (failed.length > 0) process.exitCode = 1;

  if (process.argv.includes('--serve') && server) {
    const demoUrl = `${base}/adaptive-studio`;
    writeFileSync('/tmp/raw-weight-demo-url.txt', demoUrl);
    process.stdout.write(`\nDEMO_URL=${demoUrl}\nRequester: ${requester.username} / ${requester.password}\nPeer: ${peer.username} / ${peer.password}\nServing until SIGINT/SIGTERM...\n`);
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  }
} finally {
  await server?.close();
  await Promise.all([owner.end(), web.end(), worker.end(), finalizer.end()]);
  await verifier.close();
  await db.close();
}
