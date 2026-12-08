import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { Pool } from 'pg';
import { chromium } from 'playwright';
import { startAr1aDatabase } from '../../agent-runtime/src/db.js';
import { fixtureAccounts, fixtureUsers } from './local-db.js';
import { startWeb } from './server.js';
import { createComposerAgent } from './composer-agent.js';

/**
 * Synthetic chat journey: ask, clarify, preview, approve, save as an
 * owner-scoped named view, reload, reopen. Missing capabilities become separate
 * optional build requests. Disposable local infrastructure and synthetic users
 * only. No publication, enablement or production claim.
 */

const evidenceDir = 'evidence/adaptive-platform/chat-approved-views';
mkdirSync(`${evidenceDir}/screenshots`, { recursive: true });
const results: Array<{ name: string; passed: boolean; detail: string }> = [];
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function check(name: string, passed: boolean, detail: string) {
  results.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
}

const keyFile = '/tmp/life-os-chat-views-runner-key.json';
const runnerLog: string[] = [];
const db = await startAr1aDatabase({ includePhase2: true });
const owner = new Pool({ connectionString: db.ownerUrl });
let server: Awaited<ReturnType<typeof startWeb>> | undefined;
let runner: ChildProcess | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

const requester = fixtureUsers[0]!;
const peer = fixtureUsers[2]!;

try {
  await owner.query(readFileSync('governance/phase-1/001-health.sql', 'utf8'));
  await owner.query(readFileSync('governance/phase-3a/registry.sql', 'utf8'));
  await owner.query(readFileSync('governance/phase-3a/adaptive-build.sql', 'utf8'));
  await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON
    food_entries, weight_measurements, health_views, health_feature_choices,
    food_revisions, food_receipts, food_templates, daily_context, health_goals,
    evolution_requests, evolution_acks, appearance_preferences,
    adaptive_pages, adaptive_build_requests, adaptive_build_jobs, adaptive_notifications,
    adaptive_lego_optins, adaptive_proposals TO agent_runtime_web`);
  await owner.query('GRANT USAGE ON SEQUENCE adaptive_pages_revision_seq TO agent_runtime_web');
  await owner.query('GRANT SELECT (id, lego_id, lifecycle_state) ON lego_registry TO agent_runtime_web');

  server = await startWeb(db.webUrl, fixtureAccounts, 0, undefined, undefined, 'demo', createComposerAgent(null));
  const base = server.url;
  const demoUrl = `${base}/adaptive-studio`;

  async function login(user: typeof requester): Promise<string> {
    const response = await fetch(`${base}/api/login`, {
      method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ username: user.username, password: user.password })
    });
    if (!response.ok) throw new Error(`login failed ${response.status}`);
    return response.headers.get('set-cookie')!.split(';')[0]!;
  }
  async function api(cookie: string, path: string, init: RequestInit = {}) {
    const response = await fetch(`${base}${path}`, {
      ...init, headers: { cookie, origin: base, 'content-type': 'application/json', ...(init.headers ?? {}) }
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
  }

  const requesterCookie = await login(requester);
  const peerCookie = await login(peer);

  // Seven synthetic weigh-ins with two missing days so "missing" is not "zero".
  const weighIns = [
    { day: '2026-11-15', kg: 83.4 }, { day: '2026-11-16', kg: 83.1 },
    { day: '2026-11-18', kg: 82.9 }, { day: '2026-11-20', kg: 82.6 },
    { day: '2026-11-21', kg: 82.4 }
  ];
  for (const [index, item] of weighIns.entries()) {
    const response = await api(requesterCookie, '/api/weight', {
      method: 'POST', body: JSON.stringify({
        weightKg: item.kg, occurredAt: `${item.day}T07:30:00.000Z`, timeZone: 'Asia/Kolkata',
        idempotencyKey: `synthetic-chat-weight-${index}`
      })
    });
    if (response.status !== 200 && response.status !== 201) throw new Error(`weight seed failed ${response.status}`);
  }

  async function planAndConfirm(cookie: string, request: string, name: string, current: unknown) {
    const plan = await api(cookie, '/api/adaptive/plan', { method: 'POST', body: JSON.stringify({ request, current }) });
    if (plan.status !== 200) throw new Error(`plan failed ${plan.status}: ${JSON.stringify(plan.body)}`);
    const confirmed = await api(cookie, '/api/adaptive/confirm', {
      method: 'POST', body: JSON.stringify({ challenge: plan.body.challenge, name, request })
    });
    return { plan, confirmed };
  }

  // 1. Ask for seven days of weight.
  const first = await planAndConfirm(requesterCookie, 'Show my seven days of weight', 'Weekly weight', null);
  const firstSpec = first.confirmed.body.pageSpec as { queries: Array<{ source: string; params: { days?: number } }>; components: unknown[] };
  check('confirm creates an owner-scoped proposal', first.confirmed.status === 200 && typeof first.confirmed.body.proposalId === 'string',
    `HTTP ${first.confirmed.status}, proposal ${String(first.confirmed.body.proposalId).slice(0, 8)}…`);
  check('weight-only request omits spending', firstSpec.queries.every(query => !query.source.includes('finance')),
    `sources: ${firstSpec.queries.map(query => query.source).join(', ')}`);
  check('seven-day coverage is explicit', firstSpec.queries.some(query => query.params.days === 7),
    `days: ${firstSpec.queries.map(query => query.params.days ?? '-').join(', ')}`);

  // 2. Preview returns seven dated observations and distinguishes missing days.
  const preview = await api(requesterCookie, '/api/adaptive/data', {
    method: 'POST', body: JSON.stringify({ pageSpec: firstSpec, day: { localDate: '2026-11-21', timeZone: 'Asia/Kolkata' } })
  });
  const weightRows = ((preview.body.queries as Array<{ id: string; rows: Array<Record<string, unknown>> }> | undefined) ?? [])
    .find(query => query.rows.some(row => 'observedDays' in row))?.rows ?? [];
  const partial = weightRows.filter(row => Number(row.observedDays) < 7);
  check('preview shows seven dated rows with explicit observed-day coverage', preview.status === 200 && weightRows.length === 7 &&
    weightRows.every(row => typeof row.localDate === 'string' && 'observedDays' in row),
    `rows ${weightRows.length}, partial-coverage rows ${partial.length}`);
  check('missing days are reported as coverage, not as zero weight', partial.length > 0 &&
    partial.every(row => Number(row.observedDays) < 7 && row.averageKg !== 0),
    `coverage ${partial.map(row => String(row.observedDays)).join(', ') || 'none'}`);

  // 3. Clarify to thirty days; the older proposal is invalidated.
  const second = await planAndConfirm(requesterCookie, 'Actually, use thirty days', 'Weekly weight', firstSpec);
  const secondSpec = second.confirmed.body.pageSpec as { queries: Array<{ source: string; params: { days?: number } }> };
  check('clarification produces a new thirty-day proposal', second.confirmed.status === 200 &&
    secondSpec.queries.some(query => query.params.days === 30),
    `days: ${secondSpec.queries.map(query => query.params.days ?? '-').join(', ')}`);
  const prior = await owner.query('SELECT status FROM adaptive_proposals WHERE id=$1', [first.confirmed.body.proposalId]);
  check('the older approval challenge is invalidated', prior.rows[0]?.status === 'SUPERSEDED', `status ${prior.rows[0]?.status}`);
  const priorSave = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: first.confirmed.body.proposalId, name: 'Weekly weight', expectedRevision: 0 })
  });
  check('superseded proposal cannot be saved', priorSave.status === 409, `HTTP ${priorSave.status}`);

  // 4. Save the approved proposal as an owner-scoped named view.
  const saved = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: second.confirmed.body.proposalId, name: 'Weekly weight', expectedRevision: 0 })
  });
  check('approved proposal saves as revision 1', saved.status === 200 && Number(saved.body.revision) === 1,
    `HTTP ${saved.status}, revision ${saved.body.revision}`);
  const savedSpec = saved.body.pageSpec as Record<string, unknown>;
  const stored = await owner.query(
    'SELECT page_spec, revision FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3 ORDER BY revision DESC LIMIT 1',
    [requester.workspace, requester.username, 'Weekly weight']
  );
  check('saved view matches the approved proposal', canonical(stored.rows[0]?.page_spec) === canonical(savedSpec),
    `stored revision ${stored.rows[0]?.revision}`);

  // 5. My views lists it; reload and reopen return the exact approved PageSpec.
  const views = await api(requesterCookie, '/api/adaptive/views');
  check('My views lists the saved view', views.status === 200 &&
    ((views.body.views as Array<{ name: string }>) ?? []).some(view => view.name === 'Weekly weight'),
    `views ${((views.body.views as Array<{ name: string }>) ?? []).map(view => view.name).join(', ')}`);
  const reopened = await api(requesterCookie, '/api/adaptive/pages?name=Weekly%20weight');
  check('reopening renders the exact approved PageSpec', reopened.status === 200 &&
    canonical(reopened.body.pageSpec) === canonical(savedSpec),
    `HTTP ${reopened.status}, revision ${reopened.body.revision}`);

  // 6. Repeated save returns the same revision.
  const repeated = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: second.confirmed.body.proposalId, name: 'Weekly weight', expectedRevision: 0 })
  });
  check('repeated save returns the same revision', repeated.status === 200 && Number(repeated.body.revision) === 1 &&
    repeated.body.repeated === true, `HTTP ${repeated.status}, revision ${repeated.body.revision}, repeated ${repeated.body.repeated}`);

  // 7. Peer isolation.
  const peerProposal = await api(peerCookie, `/api/adaptive/proposals/${second.confirmed.body.proposalId}`);
  const peerViews = await api(peerCookie, '/api/adaptive/views');
  const peerBuilds = await api(peerCookie, '/api/adaptive/builds');
  check('peer cannot read the proposal, views or builds', peerProposal.status === 404 &&
    ((peerViews.body.views as unknown[]) ?? []).length === 0 &&
    ((peerBuilds.body.requests as unknown[]) ?? []).length === 0,
    `proposal ${peerProposal.status}, views ${(peerViews.body.views as unknown[]).length}, builds ${(peerBuilds.body.requests as unknown[]).length}`);

  // 8. Forged, cross-owner, changed-name, expired and altered saves fail closed.
  const forged = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: '00000000-0000-4000-8000-000000000000', name: 'Weekly weight', expectedRevision: 1 })
  });
  check('forged proposal id is rejected', forged.status === 409, `HTTP ${forged.status}`);

  const third = await planAndConfirm(requesterCookie, 'Show my seven days of weight', 'Peer attempt', savedSpec);
  const crossOwner = await api(peerCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: third.confirmed.body.proposalId, name: 'Peer attempt', expectedRevision: 0 })
  });
  check('cross-owner save is rejected', crossOwner.status === 409, `HTTP ${crossOwner.status}`);

  const renamed = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: third.confirmed.body.proposalId, name: 'Different name', expectedRevision: 0 })
  });
  check('changed named view after approval is rejected', renamed.status === 409, `HTTP ${renamed.status}`);

  const altered = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({
      proposalId: third.confirmed.body.proposalId, name: 'Peer attempt', expectedRevision: 0,
      pageSpec: { ...savedSpec, title: 'Changed after approval' }
    })
  });
  check('altered PageSpec in the save request is rejected', altered.status === 400, `HTTP ${altered.status}`);

  // The proposal row is immutable, so expiry is simulated by recording the
  // expiry decision the server makes when the clock passes expires_at.
  await owner.query(`UPDATE adaptive_proposals SET status='EXPIRED', decided_at=now() WHERE id=$1`, [third.confirmed.body.proposalId]);
  const expired = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: third.confirmed.body.proposalId, name: 'Peer attempt', expectedRevision: 0 })
  });
  check('expired proposal is rejected', expired.status === 409, `HTTP ${expired.status}`);

  const rowsBefore = await owner.query('SELECT count(*)::int AS n FROM weight_measurements');
  await api(requesterCookie, '/api/adaptive/data', {
    method: 'POST', body: JSON.stringify({ pageSpec: savedSpec, day: { localDate: '2026-11-21', timeZone: 'Asia/Kolkata' } })
  });
  const rowsAfter = await owner.query('SELECT count(*)::int AS n FROM weight_measurements');
  check('preview reads create zero domain rows', rowsBefore.rows[0]?.n === rowsAfter.rows[0]?.n,
    `${rowsBefore.rows[0]?.n} -> ${rowsAfter.rows[0]?.n}`);

  // 9. Two tabs on the same base revision: one saves, the other gets a conflict.
  const tabA = await planAndConfirm(requesterCookie, 'Show my seven days of weight', 'Weekly weight', savedSpec);
  const tabB = await planAndConfirm(requesterCookie, 'Show my seven days of weight', 'Weekly weight', savedSpec);
  const saveA = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: tabA.confirmed.body.proposalId, name: 'Weekly weight', expectedRevision: 1 })
  });
  const saveB = await api(requesterCookie, '/api/adaptive/views/save', {
    method: 'POST', body: JSON.stringify({ proposalId: tabB.confirmed.body.proposalId, name: 'Weekly weight', expectedRevision: 1 })
  });
  check('same base revision: one save wins and the other conflicts', saveA.status === 200 && saveB.status === 409 &&
    Number(saveB.body.currentRevision) === 2, `A ${saveA.status}, B ${saveB.status}, current ${saveB.body.currentRevision}`);

  // 10. A missing capability becomes a separate optional build request.
  const gapPlan = await api(requesterCookie, '/api/adaptive/plan', {
    method: 'POST', body: JSON.stringify({ request: 'Show my weight heatmap', current: savedSpec })
  });
  const gaps = (gapPlan.body.gaps as Array<{ buildRecipeId?: string }> | undefined) ?? [];
  check('missing capability is reported as a typed gap', gapPlan.status === 200 &&
    gaps.some(gap => gap.buildRecipeId === 'weight-heatmap'), `gaps ${gaps.map(gap => gap.buildRecipeId ?? 'none').join(', ')}`);

  const buildCommand = { pageName: 'Weekly weight', pageRevision: 2, requestText: 'Show my weight heatmap' };
  const buildPlan = await api(requesterCookie, '/api/adaptive/build/plan', { method: 'POST', body: JSON.stringify(buildCommand) });
  const build = await api(requesterCookie, '/api/adaptive/build', {
    method: 'POST', body: JSON.stringify({ ...buildCommand, challenge: buildPlan.body.challenge })
  });
  check('separate build request is created without publishing', build.status === 200 && build.body.status === 'REQUESTED',
    `HTTP ${build.status}, status ${build.body.status}`);

  runner = spawn(process.execPath, ['--import', 'tsx', 'apps/health-web/src/build-runner.ts',
    '--web-db', db.webUrl, '--worker-db', db.workerUrl, '--finalizer-db', db.finalizerUrl,
    '--key-file', keyFile, '--poll-ms', '200'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  runner.stdout?.on('data', chunk => runnerLog.push(String(chunk)));
  runner.stderr?.on('data', chunk => runnerLog.push(`ERROR ${String(chunk)}`));

  const deadline = Date.now() + 120_000;
  let buildStatus = '';
  while (Date.now() < deadline) {
    const row = await owner.query('SELECT status FROM adaptive_build_requests WHERE id=$1', [build.body.id]);
    buildStatus = String(row.rows[0]?.status ?? '');
    if (['REVIEW_READY', 'FAILED', 'CANCELLED'].includes(buildStatus)) break;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  const registryRows = await owner.query(`SELECT count(*)::int AS n FROM lego_registry WHERE lego_id LIKE 'ui-%'`);
  const optins = await owner.query('SELECT count(*)::int AS n FROM adaptive_lego_optins');
  check('build reaches review status with no publication or enablement', buildStatus === 'REVIEW_READY' &&
    registryRows.rows[0]?.n === 0 && optins.rows[0]?.n === 0,
    `status ${buildStatus}, registry ${registryRows.rows[0]?.n}, opt-ins ${optins.rows[0]?.n}`);

  // 11. An unsupported build request is rejected with a typed status and the saved view is intact.
  const beforeUnsupported = await api(requesterCookie, '/api/adaptive/pages?name=Weekly%20weight');
  const unsupported = await api(requesterCookie, '/api/adaptive/build/plan', {
    method: 'POST', body: JSON.stringify({ pageName: 'Weekly weight', pageRevision: 2, requestText: 'Redesign the whole app with a dark theme' })
  });
  const stillSaved = await api(requesterCookie, '/api/adaptive/pages?name=Weekly%20weight');
  check('unsupported build is rejected and the saved view is preserved', unsupported.status === 422 &&
    stillSaved.status === 200 && Number(stillSaved.body.revision) === Number(beforeUnsupported.body.revision) &&
    canonical(stillSaved.body.pageSpec) === canonical(beforeUnsupported.body.pageSpec),
    `HTTP ${unsupported.status}, saved revision ${stillSaved.body.revision}`);

  // 12. Browser evidence: proposed view, saved view and cross-owner denial.
  browser = await chromium.launch();
  const requesterSession = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const requesterPage = await requesterSession.newPage();
  await requesterPage.goto(`${base}/adaptive-studio`);
  await requesterPage.fill('#login-form input[name="username"]', requester.username);
  await requesterPage.fill('#login-form input[name="password"]', requester.password);
  await requesterPage.click('#login-form button');
  await requesterPage.waitForSelector('#studio:not([hidden])', { timeout: 30_000 });
  await requesterPage.waitForTimeout(2_000);
  await requesterPage.screenshot({ path: `${evidenceDir}/screenshots/proposed-view-desktop.png`, fullPage: true });
  let browserJourney = false;
  let previewFormsReadOnly = false;
  let browserJourneyError = '';
  try {
    await requesterPage.fill('#request', 'Show my seven days of weight');
    await requesterPage.locator('#request-form').evaluate(form => (form as HTMLFormElement).requestSubmit());
    await requesterPage.waitForSelector('#plan-review:not([hidden])', { timeout: 30_000 });
    await requesterPage.click('#confirm-plan');
    await requesterPage.waitForSelector('#dashboard article.lego', { timeout: 30_000 });
    const previewForms = requesterPage.locator('#dashboard .lego-form');
    previewFormsReadOnly = await previewForms.count() > 0 &&
      await previewForms.locator('input:enabled, button:enabled').count() === 0;
    await requesterPage.waitForFunction(() => !(document.getElementById('save') as HTMLButtonElement).disabled, null, { timeout: 30_000 });
    await requesterPage.click('#save');
    await requesterPage.waitForFunction(() => document.querySelectorAll('#view-list button').length > 0, null, { timeout: 30_000 });
    browserJourney = true;
  } catch (error) {
    browserJourney = false;
    const uiError = await requesterPage.locator('#global-error').textContent().catch(() => '');
    const uiStatus = await requesterPage.locator('#status').textContent().catch(() => '');
    browserJourneyError = `${String(error).split('\n')[0] ?? 'unknown'} | error=${uiError ?? ''} | status=${uiStatus ?? ''}`;
  }
  check('browser journey saves a named view from the approved preview', browserJourney,
    browserJourney ? 'chat -> preview -> save -> My views' : `browser journey failed: ${browserJourneyError}`);
  check('browser preview forms cannot write before save', previewFormsReadOnly,
    previewFormsReadOnly ? 'all preview form controls disabled' : 'preview form controls were absent or enabled');
  const weeklyButton = requesterPage.locator('#view-list button', { hasText: 'Weekly weight' }).first();
  if (await weeklyButton.count()) {
    await weeklyButton.click();
    await requesterPage.waitForTimeout(1_500);
    await requesterPage.screenshot({ path: `${evidenceDir}/screenshots/saved-view-desktop.png`, fullPage: true });
  }

  const mobileSession = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const mobilePage = await mobileSession.newPage();
  await mobilePage.goto(`${base}/adaptive-studio`);
  await mobilePage.fill('#login-form input[name="username"]', requester.username);
  await mobilePage.fill('#login-form input[name="password"]', requester.password);
  await mobilePage.click('#login-form button');
  await mobilePage.waitForSelector('#studio:not([hidden])', { timeout: 30_000 });
  await mobilePage.waitForTimeout(2_000);
  await mobilePage.screenshot({ path: `${evidenceDir}/screenshots/requester-375.png`, fullPage: true });

  const peerSession = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const peerPage = await peerSession.newPage();
  await peerPage.goto(`${base}/adaptive-studio`);
  await peerPage.fill('#login-form input[name="username"]', peer.username);
  await peerPage.fill('#login-form input[name="password"]', peer.password);
  await peerPage.click('#login-form button');
  await peerPage.waitForSelector('#studio:not([hidden])', { timeout: 30_000 });
  await peerPage.waitForTimeout(2_000);
  const peerViewCount = await peerPage.locator('#view-list button').count();
  const peerHasWeekly = await peerPage.getByText('Weekly weight').count();
  check('peer browser shows no requester views', peerViewCount === 0 && peerHasWeekly === 0,
    `view buttons ${peerViewCount}, matching text ${peerHasWeekly}`);
  await peerPage.screenshot({ path: `${evidenceDir}/screenshots/peer-denied.png`, fullPage: true });

  await requesterSession.close();
  await mobileSession.close();
  await peerSession.close();

  const failed = results.filter(result => !result.passed);
  writeFileSync(`${evidenceDir}/results.json`, JSON.stringify({
    generatedAt: new Date().toISOString(),
    verdict: failed.length ? 'FAIL' : 'PASS',
    cases: results,
    caseCount: results.length,
    failed: failed.length,
    demoUrl,
    synthetic: true,
    productionClaim: false,
    model: 'deterministic composer (no live model)',
    knownMismatch: 'pnpm evidence historical fingerprint mismatch preserved; not run in this session'
  }, null, 2));
  writeFileSync(`${evidenceDir}/runner.log`, runnerLog.join(''));
  console.log(`\n${failed.length ? 'FAIL' : 'PASS'} ${results.length - failed.length}/${results.length} chat-approved-views cases`);
  console.log(`Demo URL: ${demoUrl}`);
  if (failed.length) process.exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
  runner?.kill();
  await server?.close().catch(() => undefined);
  await owner.end().catch(() => undefined);
  await db.close().catch(() => undefined);
}
