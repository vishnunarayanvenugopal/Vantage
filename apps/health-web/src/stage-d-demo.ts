/** Bounded missing-LEGO recipe demo: four candidate families through AR1A/Phase 2. */
process.env.LIFE_OS_ALLOW_DIRECT_PAGE_SAVE = '1';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { startAr1aDatabase } from '../../agent-runtime/src/db.js';
import { fixtureAccounts, fixtureUsers } from './local-db.js';
import { startWeb } from './server.js';
import { createComposerAgent } from './composer-agent.js';
import { createConversationAgent } from './composer-agent.js';
import { defaultPageSpec } from './page-spec.js';
import type { BuilderAdapter } from '../../builder/src/contracts.js';

const stageE = process.argv.includes('--stage-e');
const phase6 = process.argv.includes('--phase6');
const serve = process.argv.includes('--serve');
const scriptedModel: BuilderAdapter = {
  id: 'scripted-synthetic-model',
  async generate(messages) {
    const conversation = messages[0]?.content.includes('Reply as JSON only');
    return { text: conversation
      ? JSON.stringify({ reply: 'Hello! Tell me what dashboard you want to build or improve.' })
      : JSON.stringify({ action: 'final', pageSpec: defaultPageSpec(), gaps: [] }),
      model: 'scripted-synthetic-model', usage: null, finishReason: 'stop', wallMs: 1 };
  }
};

const evidenceDir = phase6 ? 'evidence/adaptive-platform/phase-6-builder-breadth' : 'evidence/adaptive-platform/stage-d-bounded-builder';
mkdirSync(evidenceDir, { recursive: true });
const keyFile = '/tmp/life-os-stage-d-runner-key.json';
rmSync(keyFile, { force: true });
const cases: Array<{ name: string; passed: boolean; detail: string }> = [];
function check(name: string, passed: boolean, detail: string) {
  cases.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
}

const db = await startAr1aDatabase({ includePhase2: true });
const owner = new Pool({ connectionString: db.ownerUrl });
let server: Awaited<ReturnType<typeof startWeb>> | undefined;
let runner: ChildProcess | undefined;
const runnerLog: string[] = [];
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
  server = await startWeb(db.webUrl, fixtureAccounts, 0, undefined, undefined, 'demo',
    createComposerAgent(stageE ? scriptedModel : null), stageE ? createConversationAgent(scriptedModel) : undefined);
  const base = server.url;
  async function login(user: typeof fixtureUsers[number]) {
    const response = await fetch(`${base}/api/login`, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ username: user.username, password: user.password }) });
    if (!response.ok) throw new Error(`login failed ${response.status}`);
    return response.headers.get('set-cookie')!.split(';')[0]!;
  }
  async function api(cookie: string, path: string, init: RequestInit = {}) {
    const response = await fetch(`${base}${path}`, {
      ...init, headers: { cookie, origin: base, 'content-type': 'application/json', ...(init.headers ?? {}) }
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  async function submitBuild(cookie: string, init: RequestInit) {
    const command = JSON.parse(String(init.body)) as Record<string, unknown>;
    const planned = await api(cookie, '/api/adaptive/build/plan', { method: 'POST', body: JSON.stringify(command) });
    if (planned.status !== 200) return planned;
    return api(cookie, '/api/adaptive/build', { method: 'POST',
      body: JSON.stringify({ ...command, challenge: planned.body.challenge }) });
  }
  const requester = fixtureUsers[0]!;
  const peer = fixtureUsers[2]!;
  const requesterCookie = await login(requester);
  const peerCookie = await login(peer);
  if (stageE) {
    for (const [index, weightKg] of [83.8, 83.6, 83.5, 83.4, 83.3, 83.1, 82.9].entries()) {
      const logged = await api(requesterCookie, '/api/weight', { method: 'POST', body: JSON.stringify({
        weightKg, occurredAt: `2026-11-${15 + index}T12:00:00+05:30`, timeZone: 'Asia/Kolkata',
        idempotencyKey: `stage-e-synthetic-weight-${index}`
      }) });
      if (logged.status !== 200) throw new Error(`synthetic weight setup failed ${logged.status}`);
    }
  }
  const save = await api(requesterCookie, '/api/adaptive/pages', { method: 'POST', body: JSON.stringify({
    name: 'Adaptive review', pageSpec: { schemaVersion: 1, title: 'Weight workspace', queries: [],
      components: [{ id: 'heading', lego: 'ui.heading@1', text: 'Weight workspace',
        placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } }] }, expectedRevision: 0
  }) });
  if (save.status !== 200) throw new Error(`baseline page failed ${save.status}`);
  const revision = Number(save.body.revision);
  const unsupported = await submitBuild(requesterCookie, { method: 'POST', body: JSON.stringify({
    pageName: 'Adaptive review', pageRevision: revision, requestText: 'Add dark mode to my entire application'
  }) });
  const countAfterUnsupported = await owner.query('SELECT count(*)::int AS n FROM adaptive_build_requests');
  check('unsupported feature creates no build job', unsupported.status === 422 && countAfterUnsupported.rows[0]?.n === 0,
    `HTTP ${unsupported.status}, requests ${countAfterUnsupported.rows[0]?.n}`);
  const stale = await submitBuild(requesterCookie, { method: 'POST', body: JSON.stringify({
    pageName: 'Adaptive review', pageRevision: 0, requestText: 'Show weight volatility'
  }) });
  check('stale page revision cannot build', stale.status === 409, `HTTP ${stale.status}`);
  const recipes = [
    { id: 'raw-weight', text: 'Show my raw daily weigh-ins beside the average', roles: 'backend,ui' },
    { id: 'weight-volatility', text: 'Show weight volatility', roles: 'backend' },
    { id: 'weight-heatmap', text: 'Build a weight calendar heatmap', roles: 'ui' },
    { id: 'weight-consistency', text: 'Build a combined weight heatmap and volatility view', roles: 'composite' },
    ...(phase6 ? [{ id: 'finance-concentration', text: 'Show spending concentration and top category share', roles: 'backend,composite,ui' }] : [])
  ];
  const requests: Array<{ id: string; recipe: string; roles: string }> = [];
  for (const recipe of recipes) {
    const response = await submitBuild(requesterCookie, { method: 'POST', body: JSON.stringify({
      pageName: 'Adaptive review', pageRevision: revision, requestText: recipe.text
    }) });
    if (response.status !== 200) throw new Error(`${recipe.id} rejected ${response.status}: ${JSON.stringify(response.body)}`);
    requests.push({ id: String(response.body.id), recipe: recipe.id, roles: recipe.roles });
  }
  const retry = await submitBuild(requesterCookie, { method: 'POST', body: JSON.stringify({
    pageName: 'Adaptive review', pageRevision: revision, requestText: recipes[2]!.text
  }) });
  check('same active recipe is idempotent', retry.status === 200 && retry.body.id === requests[2]!.id,
    `original ${requests[2]!.id}, retry ${retry.body.id}`);
  const peerBuilds = await api(peerCookie, '/api/adaptive/builds');
  check('peer sees no requester builds', peerBuilds.status === 200 &&
    (peerBuilds.body.requests as unknown[]).length === 0, `peer requests ${(peerBuilds.body.requests as unknown[]).length}`);

  const invalidId = randomUUID();
  await owner.query(`INSERT INTO adaptive_build_requests
    (id,workspace,owner,page_name,page_revision,request_text,status,plan)
    VALUES ($1,'synthetic-a',$2,'Invalid build',0,'Show weight volatility','REQUESTED',$3)`,
  [invalidId, requester.username, JSON.stringify({ recipeId: 'weight-volatility', requestedCapability: 'kernel.admin',
    summary: 'tampered', jobs: [{ role: 'ui', kind: 'BUILD_UI_LEGO_V1' }] })]);

  runner = spawn(process.execPath, ['--import', 'tsx', 'apps/health-web/src/build-runner.ts',
    '--web-db', db.webUrl, '--worker-db', db.workerUrl, '--finalizer-db', db.finalizerUrl,
    '--key-file', keyFile, '--poll-ms', '200'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  runner.stdout?.on('data', chunk => runnerLog.push(String(chunk)));
  runner.stderr?.on('data', chunk => runnerLog.push(`ERROR ${String(chunk)}`));
  let trusted: { keyId: string; publicKey: string } | null = null;
  const keyDeadline = Date.now() + 30_000;
  while (Date.now() < keyDeadline && !trusted) {
    try { trusted = JSON.parse(readFileSync(keyFile, 'utf8')) as { keyId: string; publicKey: string }; }
    catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  if (!trusted) throw new Error('runner key not ready');
  const deadline = Date.now() + 120_000;
  let statuses: string[] = [];
  while (Date.now() < deadline) {
    const result = await owner.query('SELECT id,status FROM adaptive_build_requests');
    statuses = result.rows.map(row => `${row.id}:${row.status}`);
    if (requests.every(item => result.rows.some(row => row.id === item.id && ['REVIEW_READY', 'FAILED'].includes(row.status))) &&
        result.rows.some(row => row.id === invalidId && row.status === 'FAILED')) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  for (const request of requests) {
    const row = (await owner.query('SELECT status,plan FROM adaptive_build_requests WHERE id=$1', [request.id])).rows[0]!;
    const links = (await owner.query(`SELECT j.role,j.status,t.descriptor,a.manifest,a.publication_state
      FROM adaptive_build_jobs j JOIN phase2_tasks t ON t.job_id=j.job_id
      LEFT JOIN agent_artifacts a ON a.id=j.artifact_id WHERE j.build_request_id=$1 ORDER BY j.role`, [request.id])).rows;
    check(`${request.recipe} candidates verified`, row.status === 'REVIEW_READY' &&
      row.plan.recipeId === request.recipe && links.map(item => item.role).join(',') === request.roles &&
      links.every(item => item.status === 'REVIEW_READY' && item.manifest?.signature && item.publication_state === 'absent'),
      `status ${row.status}, roles ${links.map(item => `${item.role}:${item.status}`).join(',')}`);
  }
  const invalid = await owner.query('SELECT status,failure_reason FROM adaptive_build_requests WHERE id=$1', [invalidId]);
  const invalidJobs = await owner.query('SELECT count(*)::int AS n FROM adaptive_build_jobs WHERE build_request_id=$1', [invalidId]);
  check('tampered stored recipe fails before candidate creation', invalid.rows[0]?.status === 'FAILED' && invalidJobs.rows[0]?.n === 0,
    `status ${invalid.rows[0]?.status}, jobs ${invalidJobs.rows[0]?.n}`);
  const registry = await owner.query('SELECT count(*)::int AS n FROM lego_registry');
  check('verified candidates remain unregistered and disabled', registry.rows[0]?.n === 0,
    `registry rows ${registry.rows[0]?.n}`);
  if (stageE) {
    const hello = await api(requesterCookie, '/api/adaptive/chat', { method: 'POST', body: JSON.stringify({ request: 'Hi' }) });
    check('chat uses model adapter', hello.status === 200 && hello.body.model === scriptedModel.id &&
      String(hello.body.reply).startsWith('Hello!'), `HTTP ${hello.status}, model ${hello.body.model}`);
    const proposed = await api(requesterCookie, '/api/adaptive/plan', { method: 'POST', body: JSON.stringify({
      request: 'Show my weight heatmap', current: null
    }) });
    check('model page plan carries bounded missing LEGO gap', proposed.status === 200 && proposed.body.fallback === false &&
      (proposed.body.gaps as Array<{ buildRecipeId?: string }>).some(gap => gap.buildRecipeId === 'weight-heatmap'),
      `HTTP ${proposed.status}, fallback ${proposed.body.fallback}`);
    const challenge = String(proposed.body.challenge);
    const peerConfirm = await api(peerCookie, '/api/adaptive/confirm', { method: 'POST', body: JSON.stringify({ challenge }) });
    const confirmed = await api(requesterCookie, '/api/adaptive/confirm', { method: 'POST', body: JSON.stringify({ challenge }) });
    const replay = await api(requesterCookie, '/api/adaptive/confirm', { method: 'POST', body: JSON.stringify({ challenge }) });
    check('page plan confirmation is owner-session bound and one use', peerConfirm.status === 409 &&
      confirmed.status === 200 && replay.status === 409,
      `peer ${peerConfirm.status}, owner ${confirmed.status}, replay ${replay.status}`);
    const command = { pageName: 'Adaptive review', pageRevision: revision, requestText: 'Show weight volatility' };
    const planned = await api(requesterCookie, '/api/adaptive/build/plan', { method: 'POST', body: JSON.stringify(command) });
    const buildChallenge = String(planned.body.challenge);
    const forged = await api(requesterCookie, '/api/adaptive/build', { method: 'POST', body: JSON.stringify({
      ...command, requestText: 'Build a weight calendar heatmap', challenge: buildChallenge
    }) });
    const otherSession = await api(peerCookie, '/api/adaptive/build', { method: 'POST', body: JSON.stringify({ ...command, challenge: buildChallenge }) });
    const accepted = await api(requesterCookie, '/api/adaptive/build', { method: 'POST', body: JSON.stringify({ ...command, challenge: buildChallenge }) });
    const buildReplay = await api(requesterCookie, '/api/adaptive/build', { method: 'POST', body: JSON.stringify({ ...command, challenge: buildChallenge }) });
    check('build confirmation rejects altered, peer and replayed challenge', planned.status === 200 && forged.status === 409 &&
      otherSession.status === 409 && accepted.status === 200 && buildReplay.status === 409,
      `plan ${planned.status}, altered ${forged.status}, peer ${otherSession.status}, owner ${accepted.status}, replay ${buildReplay.status}`);
    const peerAfter = await api(peerCookie, '/api/adaptive/builds');
    check('chat-origin build remains requester private', peerAfter.status === 200 &&
      (peerAfter.body.requests as unknown[]).length === 0, `peer requests ${(peerAfter.body.requests as unknown[]).length}`);
  }
  const result = { mode: 'synthetic-disposable', generatedAt: new Date().toISOString(),
    verifierKeyId: trusted.keyId, cases, requests, statuses, runnerLog: `${evidenceDir}/runner.log` };
  const outputDir = stageE ? 'evidence/adaptive-platform/stage-e-unified-chat' : evidenceDir;
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(`${outputDir}/results.json`, JSON.stringify({ ...result, runnerLog: `${outputDir}/runner.log`, demoUrl: server.url + '/adaptive-studio',
    model: stageE ? 'scripted-synthetic-model' : null }, null, 2));
  writeFileSync(`${outputDir}/runner.log`, runnerLog.join(''));
  writeFileSync(`${evidenceDir}/runner.log`, runnerLog.join(''));
  const failed = cases.filter(item => !item.passed);
  console.log(`${failed.length ? 'FAIL' : 'PASS'} ${cases.length - failed.length}/${cases.length} ${phase6 ? 'Phase 6' : stageE ? 'Stage D + E' : 'Stage D'} cases`);
  if (failed.length) process.exitCode = 1;
  if (serve) {
    console.log(JSON.stringify({ demoUrl: server.url + '/adaptive-studio', username: requester.username,
      password: requester.password, model: stageE ? scriptedModel.id : 'none' }));
    await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  }
} finally {
  if (runner && runner.exitCode === null) {
    runner.kill('SIGTERM');
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { runner?.kill('SIGKILL'); resolve(); }, 5_000);
      runner!.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  await server?.close();
  await owner.end();
  await db.close();
}
