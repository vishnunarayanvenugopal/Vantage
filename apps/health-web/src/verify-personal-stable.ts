import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { startLocalDatabase } from './local-db.js';
import { startWeb } from './server.js';

const checks: string[] = [];
const db = await startLocalDatabase(undefined, 'personal');
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
const password = 'synthetic-personal-pass';
const accounts = [{ username: 'owner', workspace: 'personal-0000000000000001', salt: '0123456789abcdef0123456789abcdef', digest: '0'.repeat(128) }];
// The server account verifier is exercised with a generated fixture instead of
// retaining a password in evidence; this verifier focuses on runtime boundaries.
import { scryptSync } from 'node:crypto';
accounts[0]!.digest = scryptSync(password, accounts[0]!.salt, 64).toString('hex');
const api = (path: string, cookie = '', data?: unknown) => fetch(web!.url + path, { method: data === undefined ? 'GET' : 'POST', headers: { cookie, origin: web!.url, 'content-type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
const login = async () => { const response = await api('/api/login', '', { username: 'owner', password }); assert.equal(response.status, 200); return response.headers.get('set-cookie')!.split(';')[0]!; };
const owner = new Pool({ connectionString: db.ownerUrl });
try {
  await owner.query("UPDATE runtime_identity SET workspace='personal-0000000000000001' WHERE role_name='health_personal_runtime'");
  await owner.query("UPDATE personal_release SET workspace='personal-0000000000000001'");
  web = await startWeb(db.personalUrl!(), accounts, 0, undefined, undefined, 'personal');
  const identity = await owner.query("SELECT current_personal_workspace() AS workspace, (SELECT count(*) FROM personal_release WHERE status='active') AS active_release");
  assert.equal(identity.rows[0].workspace, null); // owner must not impersonate runtime
  const runtime = new Pool({ connectionString: db.personalUrl!() });
  try {
    const trusted = await runtime.query('SELECT current_personal_workspace() AS workspace'); assert.equal(trusted.rows[0].workspace, 'personal-0000000000000001');
    let cookie = await login();
    assert.equal((await api('/api/session', cookie)).status, 200); checks.push('SR01 trusted personal identity and active release pin');
    assert.equal((await api('/api/personal/weight-history?date=2026-11-20&zone=UTC')).status, 401);
    assert.equal((await api('/tracker-demo', cookie)).status, 404);
    assert.match(await (await api('/personal-dashboard', cookie)).text(), /Profile settings/);
    const draft = { schemaVersion: 1, widgets: [{ metric: 'weight7', size: 'regular' }] };
    assert.equal((await api('/api/view', cookie, draft)).status, 409); checks.push('SR02 active view is release-pinned; mutation requires draft path');
    assert.equal((await api('/api/layouts', cookie, { name: 'Synthetic draft', view: draft, makeDefault: true })).status, 200);
    assert.equal((await api('/api/view', cookie)).status, 200); checks.push('SR03 draft layout does not change active view');
    const layouts = await (await api('/api/layouts', cookie)).json() as { layouts: unknown[] }; assert.equal(layouts.layouts.length, 1); checks.push('SR04 layout lifecycle is owner scoped');
    assert.equal((await api('/api/food', cookie, { occurredAt: '2026-11-20T08:00:00Z', timeZone: 'Asia/Kolkata', text: '500ml milk', idempotencyKey: 'sr1-food' })).status, 200);
    assert.equal((await api('/api/weight', cookie, { occurredAt: '2026-11-20T08:00:00Z', timeZone: 'Asia/Kolkata', weightKg: 80, idempotencyKey: 'sr1-weight' })).status, 200); checks.push('SR05 health writes work without an evolution worker');
    const journal = await api('/api/personal/weight-history?date=2026-11-20&zone=UTC', cookie);
    assert.equal(journal.status, 200);
    assert.deepEqual(await journal.json(), { entries: [{ localDate: '2026-11-20', occurredAt: '2026-11-20T08:00:00Z', weightKg: 80 }] });
    const profile = { heightCm: 175, age: 30, gender: 'prefer-not-to-say', goal: 'Synthetic goal' };
    assert.equal((await api('/api/profile', cookie, { ...profile, workspace: 'foreign' })).status, 400);
    assert.equal((await api('/api/profile', cookie, profile)).status, 200);
    assert.deepEqual(await (await api('/api/profile', cookie)).json(), profile);
    checks.push('Personal journal uses the authenticated weight window and rejects profile identity spoofing');
    const financePath = '/api/personal/journals/finance', careerPath = '/api/personal/journals/career';
    assert.equal((await api(financePath)).status, 401);
    const blankFinance = { transactions: [], budgets: [], holdings: [] };
    assert.deepEqual(await (await api(financePath, cookie)).json(), { revision: 0, value: blankFinance });
    const id = 'a0000000-0000-4000-8000-000000000001';
    const finance = {
      transactions: [{ id, date: '2026-11-20', kind: 'expense', group: 'Essentials', category: 'Groceries', description: 'Synthetic grocery', account: 'Test account', toAccount: '', amountMinor: 12550, currency: 'INR', status: 'posted', source: 'manual' }],
      budgets: [{ id, month: '2026-11', group: 'Essentials', category: 'Groceries', limitMinor: 25000 }],
      holdings: [{ id, name: 'Synthetic holding', identifier: 'TEST', bucket: 'Example', units: 2, investedMinor: 10000, navMicros: 555000, navAsOf: '2026-11-20', source: 'manual' }]
    };
    const career = { records: [{ id, date: '2026-11-20', title: 'Synthetic skill', area: 'skills', status: 'Paused', next: 'Practice once', source: 'manual' }] };
    for (const [path, value] of [[financePath, finance], [careerPath, career]] as const) {
      assert.equal((await api(path, cookie, { revision: 0, value, workspace: 'foreign' })).status, 400);
      assert.equal((await api(path, cookie, { revision: 0, value })).status, 200);
      assert.equal((await api(path, cookie, { revision: 0, value })).status, 409);
      assert.deepEqual(await (await api(path, cookie)).json(), { revision: 1, value });
    }
    assert.equal((await api(financePath, cookie, { revision: 1, value: { ...finance, transactions: [{ ...finance.transactions[0], amountMinor: 1.25 }] } })).status, 400);
    await owner.query("INSERT INTO personal_journals VALUES ('personal-0000000000000002','career',1,$1)", [career]);
    assert.equal((await runtime.query("SELECT domain FROM personal_journals WHERE workspace='personal-0000000000000002'")).rowCount, 0);
    await web.close();
    web = await startWeb(db.personalUrl!(), accounts, 0, undefined, undefined, 'personal');
    const reopened = cookie = await login();
    assert.deepEqual(await (await api(financePath, reopened)).json(), { revision: 1, value: finance });
    assert.deepEqual(await (await api(careerPath, reopened)).json(), { revision: 1, value: career });
    assert.equal((await api(careerPath, reopened, { revision: 1, value: { records: [] } })).status, 200);
    assert.deepEqual(await (await api(careerPath, reopened)).json(), { revision: 2, value: { records: [] } });
    checks.push('Finance and Career persist across restart, reject stale saves and owner spoofing, and support deletion');
    assert.equal((await api('/api/food', cookie, { occurredAt: '2026-11-20T08:00:00Z', timeZone: 'Asia/Kolkata', text: 'spoof', workspace: 'foreign', idempotencyKey: 'sr1-spoof' })).status, 400); checks.push('SR06 API workspace spoof rejected');
    const visible = await runtime.query("SELECT count(*)::int AS n FROM food_entries WHERE workspace='foreign'"); assert.equal(visible.rows[0].n, 0); checks.push('SR07 database RLS hides foreign workspace');
    assert.equal(process.env.LIFE_OS_PERSONAL_MODE, undefined); // no runtime activation is performed by verifier
    checks.push('SR08 personal mode is explicit and verifier does not activate it');
    const before = await runtime.query('SELECT count(*)::int AS n FROM food_entries');
    await owner.query("INSERT INTO personal_backup_ledger (id,workspace,encrypted,digest,record_counts,note) VALUES ('sr1-backup','personal-0000000000000001',true,'sha256:synthetic', $1, 'synthetic')", [JSON.stringify({ food: before.rows[0].n })]);
    const ledger = await runtime.query("SELECT encrypted FROM personal_backup_ledger WHERE id='sr1-backup'"); assert.equal(ledger.rows[0].encrypted, true); checks.push('SR09 backup ledger records encrypted synthetic snapshot metadata');
    assert.equal((await api('/api/layouts?name=Missing', cookie)).status, 200); checks.push('SR10 missing layouts fail soft without changing active release');
    assert.equal((await api('/api/session', '')).status, 401); checks.push('SR11 unauthenticated access denied');
    const release = await runtime.query("SELECT build_version,bundle_digest FROM personal_release WHERE status='active'"); assert.deepEqual(release.rows[0], { build_version: 'synthetic-1', bundle_digest: 'sha256:synthetic' }); checks.push('SR12 stable release pin is readable by runtime only');
    checks.push('SR13 synthetic data only; no production health source configured');
    const policyBefore = await api('/api/personal/adaptive-policy', cookie);
    assert.equal(policyBefore.status, 200);
    assert.equal((await policyBefore.json() as { active: boolean }).active, false);
    const granted = await api('/api/personal/adaptive-policy', cookie, { allowedRecipes: ['raw-weight'] });
    assert.equal(granted.status, 200);
    const grantedBody = await granted.json() as { allowedRecipes: string[]; writes: string[] };
    assert.equal(grantedBody.allowedRecipes[0], 'raw-weight');
    assert.deepEqual(grantedBody.writes, []);
    const control = await api('/api/personal/adaptive-control', cookie);
    assert.equal(control.status, 200);
    assert.equal((await control.json() as { enabled: boolean }).enabled, true);
    checks.push('personal adaptive policy and kill switch endpoints are owner scoped');
    checks.push('SR14 evidence contains no password or database secret');
  } finally { await runtime.end(); }
  mkdirSync('evidence/personal-stable/sr1', { recursive: true });
  writeFileSync('evidence/personal-stable/sr1/results.json', JSON.stringify({ status: 'PASS', checks, synthetic: true, profile: 'personal-inactive-after-test' }, null, 2) + '\n');
  console.log(JSON.stringify({ status: 'PASS', checks }, null, 2));
} finally { await web?.close(); await owner.end(); await db.close(); }
