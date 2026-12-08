import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { Pool } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { startLocalDatabase, fixtureAccounts, fixtureUsers, docker } from '../../health-web/src/local-db.js';
import { startWeb } from '../../health-web/src/server.js';
import { startEvolutionWorker, type Executor } from './worker.js';
const db = await startLocalDatabase();
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
const workers: ReturnType<typeof startEvolutionWorker>[] = [];
async function api(path: string, cookie = '', data?: unknown) {
    return fetch(web!.url + path, { method: data === undefined ? 'GET' : 'POST', headers: { cookie, origin: web!.url, 'content-type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
}
async function ok(path: string, cookie: string, data?: unknown) {
    const r = await api(path, cookie, data);
    assert([200, 202].includes(r.status), await r.clone().text());
    return r.json();
}
async function login(i: number) {
    const user = fixtureUsers[i]!, r = await api('/api/login', '', { username: user.username, password: user.password });
    assert.equal(r.status, 200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
}
async function until(predicate: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
        if (await predicate())
            return;
        await delay(25);
    }
    throw new Error('timed out waiting for fixture worker');
}
const checks: string[] = [];
try {
    web = await startWeb(db.url(), fixtureAccounts);
    let a = await login(0), b = await login(1);
    const peer = await login(2);
    const command = { request: 'Support kg raw chicken', idempotencyKey: randomUUID() };
    assert.equal((await api('/api/evolution', a, command)).status, 403);
    for (const cookie of [a, b, peer])
        await ok('/api/features', cookie, { id: 'feature-lab@1', enabled: true });
    const [first, retry] = await Promise.all([ok('/api/evolution', a, command), ok('/api/evolution', a, command)]);
    assert.equal(first.id, retry.id);
    assert.equal(first.status, 'QUEUED');
    assert.equal((await api('/api/evolution', a, { ...command, request: 'Different request' })).status, 409);
    assert.equal((await api('/api/evolution', a, { ...command, status: 'REVIEW_READY' })).status, 400);
    assert.equal((await api('/api/evolution', a, { ...command, username: 'demo-two' })).status, 400);
    assert.equal((await api('/api/evolution')).status, 401);
    for (const cookie of [b, peer]) {
        assert.equal((await ok('/api/evolution', cookie)).length, 0);
        assert.equal((await api('/api/evolution/' + first.id, cookie)).status, 404);
        assert.equal((await api('/api/evolution/' + first.id + '/ack', cookie, {})).status, 400);
    }
    assert.equal((await api('/api/evolution/' + first.id + '/ack', a, {})).status, 409);
    const platform = await ok('/api/evolution', a, { request: 'Change kernel permissions', idempotencyKey: randomUUID() });
    assert.equal(platform.status, 'NEEDS_REVIEW');
    const composed = await ok('/api/evolution', a, { request: 'Weekly review', idempotencyKey: randomUUID() });
    assert.equal(composed.status, 'PREVIEW_READY');
    await ok('/api/evolution/' + composed.id + '/ack', a, {});
    await ok('/api/evolution/' + composed.id + '/ack', a, {});
    checks.push('idempotent concurrent request creation; identity/status spoofing denied; private requests across workspaces and same-workspace users; in-progress acknowledgement rejected; compose and platform-review classification');
    const runtime = new Pool({ connectionString: db.url() }), workerPool = new Pool({ connectionString: db.workerUrl() });
    try {
        await assert.rejects(runtime.query("INSERT INTO evolution_events(request_id,status,message) VALUES($1,'REVIEW_READY','forged')", [first.id]), { code: '42501' });
        await assert.rejects(workerPool.query('SELECT * FROM food_entries'), { code: '42501' });
        await assert.rejects(workerPool.query('INSERT INTO evolution_requests(id) VALUES($1)', [randomUUID()]), { code: '42501' });
    }
    finally {
        await runtime.end();
        await workerPool.end();
    }
    checks.push('web role cannot insert verification events; worker role cannot read Health records or create requests');
    let calls = 0, release: () => void = () => { };
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const execute: Executor = async (_id, onVerify) => {
        calls++;
        await onVerify();
        await barrier;
        return { status: 'REVIEW_READY', message: 'Synthetic fixture verifier result for workflow testing.', result: { fixture: true, releaseState: 'AWAITING_REVIEW' } };
    };
    workers.push(startEvolutionWorker(db.workerUrl(), execute, 20), startEvolutionWorker(db.workerUrl(), execute, 20));
    await until(async () => (await ok('/api/evolution/' + first.id, a)).status === 'VERIFYING');
    assert.equal(calls, 1);
    // Browser/server lifecycle does not own the job.
    await web.close();
    web = await startWeb(db.url(), fixtureAccounts);
    assert.equal((await api('/api/evolution', a)).status, 401);
    a = await login(0);
    b = await login(1);
    release();
    await until(async () => (await ok('/api/evolution/' + first.id, a)).status === 'REVIEW_READY');
    const ready = await ok('/api/evolution/' + first.id, a);
    assert.equal(ready.acknowledged, false);
    await ok('/api/evolution/' + first.id + '/ack', a, {});
    await ok('/api/evolution/' + first.id + '/ack', a, {});
    assert.equal((await ok('/api/evolution/' + first.id, a)).acknowledged, true);
    assert.equal(calls, 1);
    checks.push('two workers execute one job once; HTTP restart preserves processing; one durable terminal notification and idempotent acknowledgement');
    for (const worker of workers)
        await worker.close();
    workers.length = 0;
    // Simulate a dead worker's persisted state after its advisory lock is gone.
    const interrupted = await ok('/api/evolution', a, { request: 'Support kilograms raw chicken', idempotencyKey: randomUUID() });
    const direct = new Pool({ connectionString: db.workerUrl() });
    try {
        await direct.query("INSERT INTO evolution_events(request_id,status,message) VALUES($1,'BUILDING','planted interrupted worker')", [interrupted.id]);
    }
    finally {
        await direct.end();
    }
    workers.push(startEvolutionWorker(db.workerUrl(), execute, 20));
    await until(async () => (await ok('/api/evolution/' + interrupted.id, a)).status === 'FAILED');
    assert.equal(calls, 1);
    checks.push('interrupted work becomes an explicit failure without another model request');
    for (const worker of workers)
        await worker.close();
    workers.length = 0;
    await ok('/api/evolution', b, { request: 'Support kg raw chicken', idempotencyKey: randomUUID() });
    await ok('/api/evolution', b, { request: 'Support kg raw chicken', idempotencyKey: randomUUID() });
    assert.equal((await api('/api/evolution', b, { request: 'Support kg raw chicken', idempotencyKey: randomUUID() })).status, 400);
    checks.push('per-user pending request limit enforced before further generation');
 await ok('/api/features',a,{id:'feature-lab@1',enabled:false});
 assert.equal((await api('/api/evolution',a)).status,403);
 const food=await ok('/api/food',a,{text:'100ml milk',occurredAt:'2026-11-19T12:00:00Z',timeZone:'UTC',idempotencyKey:'evolution-off'});
 assert.equal(food.snapshot.nutrients.proteinG,3.2);
 await ok('/api/features',a,{id:'feature-lab@1',enabled:true});
 checks.push('ordinary Health logging works while Feature lab is disabled');
    docker('exec', db.id, 'pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/evolution.dump', 'postgres');
    docker('exec', db.id, 'createdb', '-U', 'postgres', 'restored');
    docker('exec', db.id, 'pg_restore', '-U', 'postgres', '-d', 'restored', '/tmp/evolution.dump');
    await web.close();
    web = await startWeb(db.url('restored'), fixtureAccounts);
    a = await login(0);
    b = await login(1);
    const restored = await ok('/api/evolution/' + first.id, a);
    assert.equal(restored.acknowledged, true);
    assert.equal(restored.status, 'REVIEW_READY');
    assert.equal((await api('/api/evolution/' + first.id, b)).status, 404);
    checks.push('backup/restore preserves request, terminal status, ownership and acknowledgement');
    mkdirSync('evidence/phase-3', { recursive: true });
    writeFileSync('evidence/phase-3/workflow-verification.json', JSON.stringify({ status: 'PASS', mode: 'synthetic executor fixture; no inference or candidate acceptance claim', checks }, null, 2) + '\n');
    console.log(JSON.stringify({ status: 'PASS', checks }, null, 2));
}
finally {
    for (const worker of workers)
        await worker.close();
    await web?.close();
    await db.close();
}
