import { Pool } from 'pg';
import { webHealthApp } from '../../health-web/src/health-app.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { startLocalDatabase, fixtureAccounts, fixtureUsers, docker } from '../../health-web/src/local-db.js';
import { startWeb } from '../../health-web/src/server.js';
import { transform } from 'esbuild';
const db = await startLocalDatabase();
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
const checks: string[] = [];
async function api(path: string, cookie = '', body?: unknown) {
    return fetch(web!.url + path, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, origin: web!.url, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function ok(path: string, cookie: string, body?: unknown) {
    const response = await api(path, cookie, body);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
}
async function login(i: number) {
    const user = fixtureUsers[i]!, response = await api('/api/login', '', { username: user.username, password: user.password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0]!;
}
try {
    web = await startWeb(db.url(), fixtureAccounts);
    let a = await login(0), b = await login(1), peer = await login(2);
    assert.equal((await api('/api/appearance')).status, 401);
    const initial = await ok('/api/appearance', a);
    assert.deepEqual(initial, { mode: 'light', enabled: false, effectiveMode: 'light' });
    assert.equal((await api('/api/appearance', a, { mode: 'dark' })).status, 403);
    const pool = new Pool({ connectionString: db.url() });
    try {
        const app = webHealthApp(pool, ['synthetic-a']);
        await assert.rejects(app.router.call('appearance.set', { mode: 'dark' }, app.issued.issue('synthetic-a', 'demo')), /feature disabled/);
    }
    finally {
        await pool.end();
    }
    await ok('/api/features', a, { id: 'dark-mode@1', enabled: true });
    const before = await ok('/api/export?date=2026-11-19&zone=UTC', a);
    await ok('/api/appearance', a, { mode: 'dark' });
    assert.equal((await ok('/api/appearance', a)).effectiveMode, 'dark');
    for (const cookie of [b, peer])
        assert.deepEqual(await ok('/api/appearance', cookie), initial);
    assert.equal((await api('/api/appearance', a, { mode: 'dark', username: 'demo-two' })).status, 400);
    assert.equal((await api('/api/appearance', a, { mode: 'url(evil)' })).status, 400);
    const csrf = await fetch(web.url + '/api/appearance', { method: 'POST', headers: { cookie: a, origin: 'http://wrong.invalid', 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'light' }) });
    assert.equal(csrf.status, 403);
    assert.deepEqual(await ok('/api/export?date=2026-11-19&zone=UTC', a), before);
    checks.push('default off, authenticated opt-in, personal choice isolation across and within workspace, strict values/identity, origin protection and unchanged Health records');
    await ok('/api/features', a, { id: 'dark-mode@1', enabled: false });
    assert.deepEqual(await ok('/api/appearance', a), { mode: 'dark', enabled: false, effectiveMode: 'light' });
    await ok('/api/features', a, { id: 'dark-mode@1', enabled: true });
    assert.equal((await ok('/api/appearance', a)).effectiveMode, 'dark');
    await ok('/api/appearance', a, { mode: 'system' });
    assert.equal((await ok('/api/appearance', a)).mode, 'system');
    const bundle=await (await api('/appearance-bundle.json')).json();
    assert.equal(bundle.featureId,'dark-mode@1');
    assert.deepEqual(bundle.nodes.map((node:{id:string})=>node.id),['read','resolve','apply']);
    const styles = await api('/theme-tokens.css');
    assert.equal(styles.status, 200);
    assert.match(styles.headers.get('content-type')!, /text\/css/);
    const css = await styles.text();
    assert.equal((await transform(css, { loader: 'css', logLevel: 'silent' })).warnings.length, 0);
    assert(css.includes('html[data-theme="dark"]'));
    checks.push('disable restores effective light while preserving preference, re-enable restores choice, system mode and valid constrained theme stylesheet');
    await ok('/api/features', a, { id: 'feature-lab@1', enabled: true });
    const dark = await ok('/api/evolution/plan', a, { request: 'Add dark mode' });
    assert.equal(dark.source, 'catalog-template');
    assert.equal(dark.feature.readiness, 'REGISTERED_PIECES');
    const chat = await ok('/api/evolution/plan', a, { request: 'Add a web chatbot' });
    assert.equal(chat.feature.readiness, 'BUILD_REQUIRED');
    assert.equal(chat.feature.gaps.length, 4);
    assert.equal((await api('/api/evolution/plan', a, { request: 'Add dark mode', grants: ['*'] })).status, 400);
    checks.push('feature plans resolve registered appearance pieces and explicit chatbot gaps without granting caller authority');
    await web.close();
    web = await startWeb(db.url(), fixtureAccounts);
    assert.equal((await api('/api/appearance', a)).status, 401);
    a = await login(0);
    assert.equal((await ok('/api/appearance', a)).mode, 'system');
    docker('exec', db.id, 'pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/appearance.dump', 'postgres');
    docker('exec', db.id, 'createdb', '-U', 'postgres', 'restored');
    docker('exec', db.id, 'pg_restore', '-U', 'postgres', '-d', 'restored', '/tmp/appearance.dump');
    await web.close();
    web = await startWeb(db.url('restored'), fixtureAccounts);
    a = await login(0);
    b = await login(1);
    peer = await login(2);
    assert.equal((await ok('/api/appearance', a)).mode, 'system');
    for (const cookie of [b, peer])
        assert.deepEqual(await ok('/api/appearance', cookie), initial);
    checks.push('restart and pg_dump/restore preserve independent feature flags and personal preferences');
    mkdirSync('evidence/phase-3-4', { recursive: true });
    const result = { status: 'PASS', checks };
    writeFileSync('evidence/phase-3-4/appearance-verification.json', JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result, null, 2));
}
finally {
    await web?.close();
    await db.close();
}
