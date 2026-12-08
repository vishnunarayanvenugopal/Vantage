import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { fixtureAccounts, fixtureUsers, startLocalDatabase, docker } from './local-db.js';
import { startWeb } from './server.js';
import { webHealthApp } from './health-app.js';
const db = await startLocalDatabase();
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
const checks: string[] = [];
async function request(path: string, cookie: string, data?: unknown) {
    return fetch(web!.url + path, { method: data === undefined ? 'GET' : 'POST', headers: { cookie, origin: web!.url, 'content-type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
}
async function ok(path: string, cookie: string, data?: unknown) {
    const response = await request(path, cookie, data);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
}
async function login(index: number) {
    const user = fixtureUsers[index]!;
    const response = await request('/api/login', '', { username: user.username, password: user.password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0]!;
}
const day = { localDate: '2026-11-19', timeZone: 'UTC' };
const query = '/api/day?date=' + day.localDate + '&zone=UTC';
const original = { text: '500ml milk', occurredAt: '2026-11-19T12:00:00Z', timeZone: 'UTC', idempotencyKey: 'milk' };
try {
    web = await startWeb(db.url(), fixtureAccounts);
    let a = await login(0), b = await login(1), peer = await login(2);
    assert.equal((await request('/api/goals', a, { value: { energyKcal: 2000, proteinG: 100 } })).status, 403);
    for (const cookie of [a, b, peer])
        await ok('/api/features', cookie, { id: 'health-journal@1', enabled: true });
    const library=await ok('/api/food/catalog',a);
    assert.equal(library.length,4);
    assert(library.every((food:{provenance:string})=>food.provenance==='illustrative-synthetic-fixture'));
    const entry = await ok('/api/food', a, original);
    const correction = { entryId: entry.id, expectedRevision: 1, action: 'replace', text: '250ml milk', idempotencyKey: 'correct' };
    const corrected = await ok('/api/food/revise', a, correction);
    assert.equal(corrected.revision, 2);
    assert.equal(corrected.snapshot.nutrients.energyKcal, 150);
    assert.equal(corrected.snapshot.nutrients.proteinG, 8);
    assert.deepEqual(await ok('/api/food/revise', a, correction), corrected);
    assert.equal((await request('/api/food/revise', a, { ...correction, text: '200ml milk' })).status, 409);
    assert.equal((await request('/api/food/revise', a, { ...correction, idempotencyKey: 'stale' })).status, 409);
    assert.equal((await request('/api/food/revise', b, { ...correction, idempotencyKey: 'foreign' })).status, 400);
    assert.equal((await request('/api/food/revise', a, { ...correction, workspace: 'synthetic-b' })).status, 400);
    const current = await ok(query, a);
    assert.equal(current.meals.length, 1);
    assert.equal(current.summary.nutrition.nutrients.energyKcal, 150);
    assert.equal((await ok('/api/food/history', a, { entryId: entry.id })).length, 2);
    const pool = new Pool({ connectionString: db.url() });
    try {
        const legacy = webHealthApp(pool, ['synthetic-a']);
        const context = legacy.issued.issue('synthetic-a', 'demo');
        assert.equal((await legacy.router.call('dashboard.summary', day, context)).nutrition.nutrients!.energyKcal, 300);
        const race = await Promise.all(['200ml milk', '100ml milk'].map((text, i) => request('/api/food/revise', a, { ...correction, expectedRevision: 2, text, idempotencyKey: 'race-' + i })));
        assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
        const third = (await ok('/api/food/history', a, { entryId: entry.id })).at(-1);
        const deletion = { entryId: entry.id, expectedRevision: 3, action: 'delete', idempotencyKey: 'delete' };
        assert.equal(third.revision, 3);
        const tombstone = await ok('/api/food/revise', a, deletion);
        assert.equal(tombstone.deleted, true);
        assert.deepEqual(await ok('/api/food/revise', a, deletion), tombstone);
        assert.equal((await ok(query, a)).meals.length, 0);
        assert.equal((await ok(query, a)).summary.nutrition.nutrients, null);
        assert.equal((await ok('/api/food/history', a, { entryId: entry.id })).length, 4);
        assert.equal((await ok('/api/food/history', a, day)).filter((e: {
            deleted: boolean;
        }) => e.deleted).length, 1);
        assert.equal((await ok('/api/food/history', b, day)).length, 0);
        assert.equal((await request('/api/food/revise', a, { ...correction, expectedRevision: 4, idempotencyKey: 'resurrect' })).status, 409);
        checks.push('correction 300 to 150 kcal and 16 to 8g; original bundle unchanged; exact retries; stale/conflicting/foreign updates denied; one concurrent winner; tombstone history with missing totals');
        const template = { name: 'Breakfast', items: ['500ml milk', '2 eggs'], idempotencyKey: 'save-meal' };
        assert.equal((await request('/api/templates/save',a,{...template,items:['0ml milk'],idempotencyKey:'invalid-template'})).status,400);
    const saved = await ok('/api/templates/save', a, template);
        assert.equal(saved.version, 1);
        assert.deepEqual(await ok('/api/templates/save', a, template), saved);
        assert.equal((await ok('/api/templates', b)).length, 0);
        assert.equal((await ok('/api/templates', peer)).length, 0);
        const log = { name: 'Breakfast', version: 1, occurredAt: '2026-11-20T00:30:00Z', timeZone: 'Asia/Kolkata', idempotencyKey: 'usual' };
        assert.equal((await request('/api/templates/log', peer, log)).status, 400);
        const logged = await ok('/api/templates/log', a, log);
        assert.equal(logged.length, 2);
        assert.deepEqual(await ok('/api/templates/log', a, log), logged);
        const nextDay = await ok('/api/day?date=2026-11-20&zone=Asia%2FKolkata', a);
        assert.equal(nextDay.meals.length, 2);
        assert.equal(nextDay.summary.nutrition.nutrients.energyKcal, 440);
        await pool.query('INSERT INTO food_templates(workspace,username,name,version,template) VALUES($1,$2,$3,$4,$5)', ['synthetic-a', 'demo', 'Bad fixture', 1, JSON.stringify({ name: 'Bad fixture', version: 1, items: ['2 eggs', 'unsupported food'] })]);
        const before = (await pool.query('SELECT COUNT(*) FROM food_entries')).rows[0].count;
        assert.equal((await request('/api/templates/log', a, { ...log, name: 'Bad fixture', idempotencyKey: 'bad-usual' })).status, 400);
        assert.equal((await pool.query('SELECT COUNT(*) FROM food_entries')).rows[0].count, before);
        checks.push('private usual-meal versions, atomic multi-entry write, receipt retries, foreign/same-workspace template denial, local day and nutrition totals, rollback after planted second-item failure');
    }
    finally {
        await pool.end();
    }
    const context = { ...day, value: { mode: 'recovery', completeness: 'confirmed-zero', note: 'Synthetic quiet day' } };
    await ok('/api/context', a, context);
    await ok('/api/goals', a, { value: { energyKcal: 2000, proteinG: 100 } });
    assert.equal((await ok(query, a)).summary.context.completeness, 'confirmed-zero');
    assert.equal((await ok(query, a)).summary.nutrition.nutrients.energyKcal, 0);
    assert.equal((await ok(query, b)).summary.context, null);
    assert.equal((await ok(query, b)).summary.goals, null);
    assert.equal((await request('/api/goals', a, { value: { energyKcal: -1, proteinG: 0 } })).status, 400);
    await ok('/api/food', a, { ...original, idempotencyKey: 'later-food' });
    assert.equal((await request('/api/context', a, context)).status, 409);
    assert.equal((await ok(query, a)).summary.contextConflict, true);
    checks.push('explicit context and targets, conflict with later food stays visible, invalid targets denied and other workspace empty');
    await ok('/api/features',a,{id:'trend-chart@1',enabled:true});
    for(const [date,weightKg] of [['2026-11-17',84],['2026-11-18',83],['2026-11-19',82]] as const) {
      await ok('/api/weight',a,{weightKg,occurredAt:date+'T12:00:00Z',timeZone:'UTC',idempotencyKey:date});
    }
    const trendView={schemaVersion:2,widgets:[{metric:'weight7',size:'regular'}],nodes:[
      {id:'nPage',parent:null,type:'section'},{id:'nTrend',parent:'nPage',type:'trend',binding:'weight7'}
    ]};
    const chart=await ok('/api/view/data',a,{view:trendView,day});
    assert.equal(chart.widgets[0].series.length,7);
    assert.equal(chart.widgets[0].series[0].value,null);
    assert.equal(chart.widgets[0].series[4].value,84);
    assert.equal(chart.widgets[0].series[6].value,83);
    const disabledChart=await ok('/api/view/data',b,{view:trendView,day});
    assert.deepEqual(disabledChart.disabledFeatures,['trend-chart@1']);
    assert.equal(disabledChart.widgets[0].series,undefined);
    checks.push('rolling trend points use observed-day means, missing points remain null, disabled feature suppresses series');
    const reference = await ok('/api/export?date=2026-11-20&zone=UTC', a);
    await web.close();
    web = await startWeb(db.url(), fixtureAccounts);
    assert.equal((await request(query, a)).status, 401);
    a = await login(0);
    assert.deepEqual(await ok('/api/export?date=2026-11-20&zone=UTC', a), reference);
    docker('exec', db.id, 'pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/completion.dump', 'postgres');
    docker('exec', db.id, 'createdb', '-U', 'postgres', 'restored');
    docker('exec', db.id, 'pg_restore', '-U', 'postgres', '-d', 'restored', '/tmp/completion.dump');
    await web.close();
    web = await startWeb(db.url('restored'), fixtureAccounts);
    a = await login(0);
    b = await login(1);
    peer = await login(2);
    assert.deepEqual(await ok('/api/export?date=2026-11-20&zone=UTC', a), reference);
    assert.equal((await ok('/api/food/history', a, { entryId: entry.id })).length, 4);
    assert.equal((await ok('/api/templates', peer)).length, 0);
    assert.deepEqual(await ok('/api/food/revise', a, correction), corrected);
    assert.equal((await ok(query, b)).meals.length, 0);
    checks.push('exact export/context/targets/current revisions after restart and pg_dump/restore, historical receipt remains replayable, templates remain personal');
    const result = { status: 'PASS', checks };
    writeFileSync('evidence/phase-1/completion/health-verification.json', JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result, null, 2));
}
finally {
    await web?.close();
    await db.close();
}
