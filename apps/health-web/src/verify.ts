import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { docker, fixtureAccounts, fixtureUsers, startLocalDatabase } from './local-db.js';
import { startWeb } from './server.js';

const db = await startLocalDatabase();
const checks: string[] = [];
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
const query = 'date=2026-11-19&zone=Asia%2FKolkata';
const account = (index: number) => {
  const { username, password } = fixtureUsers[index]!;
  return { username, password };
};
function api(path: string, cookie = '', data?: unknown, origin = web!.url) {
  return fetch(web!.url + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { cookie, origin, 'content-type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) })
  });
}
async function signIn(index: number) {
  const response = await api('/api/login', '', account(index));
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  return cookie.split(';')[0]!;
}
async function expectOk(path: string, cookie: string, data?: unknown) {
  const response = await api(path, cookie, data);
  if (!response.ok) throw new Error(`Expected success for ${path}; got ${response.status} ${await response.text()}`);
  return response.json();
}

try {
  web = await startWeb(db.url(), fixtureAccounts);
  assert.equal((await api('/api/day?' + query)).status, 401);
  assert.equal((await api('/api/login', '', { ...account(0), password: 'wrong' })).status, 401);
  assert.equal((await api('/api/login', '', account(0), 'http://wrong.invalid')).status, 403);
  const a = await signIn(0), b = await signIn(1), peer = await signIn(2);
  checks.push('auth required, bad password denied, cross-origin POST denied, cookie flags checked');
  const optionalView = {schemaVersion:2,widgets:[],nodes:[
    {id:'nRoot',parent:null,type:'section'},
    {id:'nNote',parent:'nRoot',type:'callout',text:'A private reminder'}
  ]};
  const choice = {id:'note-card@1',enabled:true};
  const off = {id:'note-card@1',enabled:false};
  for (const cookie of [a,b,peer]) {
    const result = await expectOk('/api/features',cookie);
    assert.equal(result.features[0].enabled,false);
    assert.equal(result.features[0].defaultEnabled,false);
  }
  assert.equal((await api('/api/features','',choice)).status,401);
  assert.equal((await api('/api/features',a,{...choice,username:'demo-two'})).status,400);
  assert.equal((await api('/api/features',a,{...choice,id:'unreleased@1'})).status,400);
  assert.equal((await api('/api/features',a,choice,'http://wrong.invalid')).status,403);
  assert.equal((await api('/api/layouts',a,{name:'My notes',view:optionalView,makeDefault:false})).status,403);
  await expectOk('/api/features',a,choice);
  await expectOk('/api/layouts',a,{name:'My notes',view:optionalView,makeDefault:false});
  await expectOk('/api/layouts',a,{name:'My notes',view:{...optionalView,nodes:optionalView.nodes.map(n=>n.type==='callout'?{...n,text:'My changed reminder'}:n)},makeDefault:false});
  for (const cookie of [b,peer]) {
    assert.equal((await expectOk('/api/features',cookie)).features[0].enabled,false);
    assert.equal((await expectOk('/api/layouts?name=My%20notes',cookie)).layouts.length,0);
    assert.equal((await api('/api/view',cookie,optionalView)).status,403);
  }
  // Another user can independently adopt the same released implementation.
  await expectOk('/api/features',b,choice);
  await expectOk('/api/layouts',b,{name:'My notes',view:optionalView,makeDefault:false});
  const aVersions = (await expectOk('/api/layouts?name=My%20notes',a)).layouts;
  await expectOk('/api/features',a,off);
  assert.deepEqual((await expectOk('/api/layouts?name=My%20notes',a)).layouts,aVersions);
  const disabled = await expectOk('/api/view/data',a,{view:optionalView,day:{localDate:'2026-11-19',timeZone:'UTC'}});
  assert.deepEqual(disabled.disabledFeatures,['note-card@1']);
  assert.deepEqual((await expectOk('/api/view/data',b,{view:optionalView,day:{localDate:'2026-11-19',timeZone:'UTC'}})).disabledFeatures,[]);
  assert.equal((await expectOk('/api/features',b)).features[0].enabled,true);
  checks.push('versioned optional component defaults off; isolated choices and layouts across users including shared workspace; adoption by second user; disable preserves revisions and blocks use; unknown IDs and forged identity denied');
  const common = { occurredAt: '2026-11-19T07:00:00Z', timeZone: 'Asia/Kolkata' };
  const milk = { ...common, text: '500ml milk', idempotencyKey: 'milk' };
  const [first, retry] = await Promise.all([expectOk('/api/food', a, milk), expectOk('/api/food', a, milk)]);
  assert.deepEqual(first, retry);
  assert.equal((await api('/api/food', a, { ...milk, text: '250ml milk' })).status, 409);
  assert.equal((await api('/api/food', a, { ...milk, workspace: 'synthetic-b' })).status, 400);
  assert.equal((await api('/api/food', a, { ...milk, idempotencyKey: 'bad', text: '0ml milk' })).status, 400);
  const latestWeight = { ...common, weightKg: 82, idempotencyKey: 'weight-19' };
  const weights = await Promise.all([expectOk('/api/weight', a, latestWeight), expectOk('/api/weight', a, latestWeight)]);
  assert.deepEqual(weights[0], weights[1]);
  assert.equal((await api('/api/weight', a, { ...latestWeight, weightKg: 80 })).status, 409);
  for (const date of [17, 18]) {
    const occurredAt = `2026-11-${date}T07:00:00Z`;
    await expectOk('/api/food', a, { ...common, occurredAt, text: '150g raw chicken', idempotencyKey: `chicken-${date}` });
    await expectOk('/api/weight', a, { ...common, occurredAt, weightKg: date === 17 ? 84 : 83, idempotencyKey: `weight-${date}` });
  }
  const parsed = await expectOk('/api/view/plan', a, { request: 'only protein', current: { schemaVersion: 1, widgets: [{ metric: 'protein', size: 'regular' }] } });
  const weeklyReview = { request: 'Show my weekly weight trend and last month spending by category', current: parsed.view };
  assert.equal((await api('/api/view/plan', a, weeklyReview)).status, 403);
  await expectOk('/api/features', a, { id: 'trend-chart@1', enabled: true });
  const review = await expectOk('/api/view/plan', a, weeklyReview);
  assert.equal(review.status, 'preview');
  const reviewData = { view: review.view, day: { localDate: '2026-11-19', timeZone: 'Asia/Kolkata' } };
  const composed = await expectOk('/api/view/data', a, reviewData);
  const weightCard = composed.widgets.find((widget: { metric: string }) => widget.metric === 'weight7');
  const spendCard = composed.widgets.find((widget: { metric: string }) => widget.metric === 'spend');
  assert.equal(weightCard.unit, 'kg');
  assert.equal(weightCard.series.length, 7);
  assert.equal(weightCard.series[6].localDate, '2026-11-19');
  assert.equal(spendCard.finance.window.month, '2026-11');
  const inr = spendCard.finance.categoriesByCurrency.find((group: { currency: string }) => group.currency === 'INR');
  assert.equal(inr.categories.reduce((sum: number, row: { minorUnits: number }) => sum + row.minorUnits, 0), inr.totalMinorUnits);
  assert.deepEqual((await expectOk('/api/view/data', b, reviewData)).disabledFeatures, ['trend-chart@1']);
  checks.push('adaptive weekly review: seven weight points and reconciled monthly INR categories; trend opt-in stays per user');
  assert.equal(parsed.planner, 'local-command-parser');
  assert.equal(parsed.view.widgets.length, 1);
  await expectOk('/api/view', a, parsed.view);
  assert.equal((await expectOk('/api/view', b)).view, null);
  for (const illegal of [
    { schemaVersion: 1, widgets: [{ metric: 'private', size: 'regular' }] },
    { ...parsed.view, workspace: 'synthetic-b' },
    { schemaVersion: 1, widgets: [{ metric: 'protein', size: 'regular', unit: 'kg' }] },
    { schemaVersion: 1, widgets: [...parsed.view.widgets, ...parsed.view.widgets] }
  ]) assert.equal((await api('/api/view', a, illegal)).status, 400);
  const preview = await expectOk('/api/view/data', a, { view: parsed.view, day: { localDate: '2026-11-19', timeZone: 'Asia/Kolkata' } });
  assert.equal(preview.widgets[0].value, 16);
  assert.equal(preview.widgets[0].unit, 'g');
  assert(!JSON.stringify(preview).includes('idempotencyKey'));
  const unknown = await expectOk('/api/view/plan', a, { request: 'upload records', current: parsed.view });
  assert.equal(unknown.status, 'clarify');
  checks.push('validated composition, minimum output fields, correct units, scoped persistence and denied unknown bindings');
  const morning = { schemaVersion: 1, widgets: [{ metric: 'foodLog', size: 'large' }, { metric: 'weight7', size: 'regular' }] };
  await expectOk('/api/layouts', a, { name: 'Morning', view: morning, makeDefault: true });
  assert.deepEqual((await expectOk('/api/view', a)).view, morning);
  assert.deepEqual((await expectOk('/api/layouts', b)).layouts.map((row: {name:string}) => row.name), ['My notes']);
  const morningV2 = { ...morning, widgets: [...morning.widgets].reverse() };
  await expectOk('/api/layouts', a, { name: 'Morning', view: morningV2, makeDefault: false });
  assert.deepEqual((await expectOk('/api/view', a)).view, morningV2);
  const versions = await expectOk('/api/layouts?name=Morning', a);
  assert.equal(versions.layouts.length, 2);
  assert.deepEqual(versions.layouts[1].view, morning);
  assert.equal((await expectOk('/api/layouts?name=Morning', b)).layouts.length, 0);
  assert.equal((await api('/api/layouts', a, { name: 'Bad', view: { schemaVersion: 1, widgets: [{metric:'login',size:'large'}] }, makeDefault: true })).status, 400);
  await expectOk('/api/layouts', a, { name: 'Morning', view: morning, makeDefault: true });
  // Restore the original assertion fixture as default while retaining the named layout history.
  await expectOk('/api/layouts', a, { name: 'Primary', view: parsed.view, makeDefault: true });
  checks.push('named layouts, default selection, revision history, form widgets and cross-user isolation');
  const weekly = { schemaVersion: 1, widgets: [
    { metric: 'weight7', size: 'regular', group: 'progress' },
    { metric: 'energy', size: 'regular', group: 'nutrition', periodDays: 7 },
    { metric: 'protein', size: 'regular', group: 'nutrition', periodDays: 7 },
    { metric: 'foodLog', size: 'large', group: 'journal', periodDays: 7 }
  ] };
  await expectOk('/api/food', a, { ...common, occurredAt: '2026-11-19T20:00:00Z', text: '100ml milk', idempotencyKey: 'after-midnight' });
  const weeklyData = await expectOk('/api/view/data', a, { view: weekly, day: { localDate: '2026-11-19', timeZone: 'Asia/Kolkata' } });
  assert.equal(weeklyData.widgets[1].value, 660);
  assert.equal(weeklyData.widgets[2].value, 85);
  assert.equal(weeklyData.widgets[3].entries.length, 3);
  assert.equal(weeklyData.widgets[2].coverage, '3 of 7 days with food records · logged total');
  assert.equal(weeklyData.widgets[1].period.startDate, '2026-11-13');
  assert.equal(weeklyData.widgets[0].value, 83);
  const utcData = await expectOk('/api/view/data', a, { view: parsed.view, day: { localDate: '2026-11-19', timeZone: 'UTC' } });
  assert.equal(utcData.widgets[0].value, 19.2);
  const missing = await expectOk('/api/view/data', a, { view: weekly, day: { localDate: '2026-12-01', timeZone: 'Asia/Kolkata' } });
  assert.equal(missing.widgets[1].value, null);
  const privateData = await expectOk('/api/view/data', b, { view: weekly, day: { localDate: '2026-11-19', timeZone: 'Asia/Kolkata' } });
  assert.equal(privateData.widgets[1].value, null);
  assert.equal(privateData.widgets[3].entries.length, 0);
  for (const bad of [
    { metric:'protein',size:'regular',periodDays:28 },
    { metric:'weight7',size:'regular',periodDays:7 },
    { metric:'energy',size:'regular',group:'secret' }
  ]) assert.equal((await api('/api/view/data', a, { view: {schemaVersion:1,widgets:[bad]}, day: {localDate:'2026-11-19',timeZone:'UTC'} })).status,400);
  await expectOk('/api/layouts', a, {name:'Weekly Review',view:weekly,makeDefault:false});
  assert.deepEqual((await expectOk('/api/layouts?name=Weekly%20Review',a)).layouts[0].view,weekly);
  checks.push('weekly logged totals, observed-day coverage, local-midnight boundaries, unsupported settings denial and missing data');
  const designed = {schemaVersion:2,widgets:[{metric:'protein',size:'regular'}],nodes:[
    {id:'nPage',parent:null,type:'section'}, {id:'nProtein',parent:'nPage',type:'display',binding:'protein'}
  ]};
  await expectOk('/api/layouts',a,{name:'Designed',view:designed,makeDefault:false});
  assert.deepEqual((await expectOk('/api/layouts?name=Designed',a)).layouts[0].view,designed);
  assert.equal((await expectOk('/api/layouts?name=Designed',b)).layouts.length,0);
  assert.equal((await api('/api/layouts',a,{name:'Designed',view:{...designed,nodes:[]},makeDefault:false})).status,400);
  assert.equal((await expectOk('/api/layouts?name=Designed',a)).layouts.length,1);
  checks.push('component layout persisted, cross-workspace layout hidden, invalid revision rejected');
  const reference = await expectOk('/api/day?' + query, a);
  assert.equal(reference.meals.length, 1);
  assert.equal(reference.summary.nutrition.nutrients.energyKcal, 300);
  assert.equal(reference.summary.nutrition.nutrients.proteinG, 16);
  assert.equal(reference.summary.weight7.averageKg, 83);
  assert.equal(reference.summary.weight28.observedDays, 3);
  const empty = await expectOk('/api/day?' + query + '&workspace=synthetic-a', b);
  assert.equal(empty.meals.length, 0);
  assert.equal(empty.summary.weight28.averageKg, null);
  const exportA = await expectOk('/api/export?' + query, a);
  const exportB = await expectOk('/api/export?' + query, b);
  assert.equal(exportA.days.filter((day: typeof reference) => day.meals.length > 0).length, 3);
  assert.equal(exportB.days.flatMap((day: typeof reference) => day.meals).length, 0);
  await expectOk('/api/logout', b, {});
  assert.equal((await api('/api/day?' + query, b)).status, 401);
  checks.push('three date logs, nutrition and trends, duplicate and conflicting writes, workspace isolation, export and logout');

  await web.close();
  web = undefined;
  web = await startWeb(db.url(), fixtureAccounts);
  assert.equal((await api('/api/day?' + query, a)).status, 401);
  assert.deepEqual(await expectOk('/api/day?' + query, await signIn(0)), reference);
  assert.deepEqual((await expectOk('/api/view', await signIn(0))).view, parsed.view);
  assert.equal((await expectOk('/api/features',await signIn(0))).features[0].enabled,false);
  assert.equal((await expectOk('/api/features',await signIn(1))).features[0].enabled,true);
  checks.push('persistent data and invalidated sessions after HTTP server restart');

  docker('exec', db.id, 'pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/health-verify.dump', 'postgres');
  docker('exec', db.id, 'createdb', '-U', 'postgres', 'restored');
  docker('exec', db.id, 'pg_restore', '-U', 'postgres', '-d', 'restored', '/tmp/health-verify.dump');
  await web.close();
  web = undefined;
  web = await startWeb(db.url('restored'), fixtureAccounts);
  assert.deepEqual(await expectOk('/api/day?' + query, await signIn(0)), reference);
  assert.deepEqual(await expectOk('/api/export?' + query, await signIn(0)), exportA);
  assert.equal((await expectOk('/api/day?' + query, await signIn(1))).meals.length, 0);
  assert.deepEqual((await expectOk('/api/view', await signIn(0))).view, parsed.view);
  assert.deepEqual((await expectOk('/api/layouts?name=Designed',await signIn(0))).layouts[0].view,designed);
  assert.equal((await expectOk('/api/features',await signIn(0))).features[0].enabled,false);
  assert.equal((await expectOk('/api/features',await signIn(1))).features[0].enabled,true);
  assert.equal((await expectOk('/api/features',await signIn(2))).features[0].enabled,false);
  const restricted = new Pool({ connectionString: db.url('restored') });
  try {
    await assert.rejects(restricted.query('TRUNCATE food_entries'), { code: '42501' });
    await assert.rejects(restricted.query('UPDATE weight_measurements SET workspace=\'foreign\''), { code: '42501' });
  } finally { await restricted.end(); }
  assert.deepEqual((await expectOk('/api/layouts?name=Weekly%20Review',await signIn(0))).layouts[0].view,weekly);
  checks.push('pg_dump/pg_restore into fresh database, exact totals and export, runtime role mutations denied');
  mkdirSync('evidence/phase-1', { recursive: true });
  const receipt = { status: 'PASS', postgresImage: db.image, checks, dashboard: reference.summary, syntheticDays: 3 };
  writeFileSync('evidence/phase-1/web-verification.json', JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt, null, 2));
} finally {
  await web?.close();
  await db.close();
}
