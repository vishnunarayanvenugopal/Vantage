import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { createRolloutGateway, type Workspace } from './gateway.js';
import { postgresFood, type FoodVersion } from './food-storage.js';
import { preparePreview } from './ai-preview.js';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const aiMode = process.argv.includes('--operator-preview');
const destination = join(aiMode ? 'evidence/phase-0.6/runs' : 'evidence/phase-0.5', stamp);
mkdirSync(destination, { recursive: true });
const scratchBase = aiMode ? resolve('.phase-0.6-runs') : tmpdir();
mkdirSync(scratchBase, { recursive: true });
const scratch = mkdtempSync(join(scratchBase, 'life-os-rollout-'));
const faultFile = join(scratch, 'fault');
writeFileSync(faultFile, '');
const token = randomBytes(24).toString('hex'), password = randomBytes(24).toString('hex');
const runtimePassword = randomBytes(24).toString('hex');
const children: ChildProcess[] = [];
const dag = 'governance/phase-0.5';
const migrations: string[] = [];
const counts = { cycles: 0, food: 0, dashboard: 0, weight: 0, failed: 0 };
const loadFailures: string[] = [];
const runtimeIdentities: { pid: number; port: number; version: FoodVersion }[] = [];
const expectedKeys = new Map<string, Set<string>>([['synthetic-a', new Set()], ['synthetic-b', new Set()]]);
let dbContainer: string | undefined, pool: Pool | undefined, gateway: ReturnType<typeof createRolloutGateway> | undefined;
let loading = false, load: Promise<void> | undefined, connectionString = '';
let previewPool: Pool | undefined;
let gate = 'FAIL';
const startedAt = new Date().toISOString();
const day = { localDate: '2026-11-19', timeZone: 'Asia/Kolkata' };
const meal = (idempotencyKey: string, text = '150g raw chicken') => ({
  idempotencyKey, text, occurredAt: '2026-11-19T07:00:00Z', timeZone: day.timeZone
});
function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 20_000 }).trim();
}

async function startRuntime(version: FoodVersion) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/rollout/src/runtime.ts', version, faultFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, LIFE_OS_LAB_DATABASE: connectionString, LIFE_OS_LAB_TOKEN: token }
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume();
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 4_000);
  try {
    const [line] = await once(lines, 'line', { signal: stop.signal }) as [string];
    const identity = JSON.parse(line) as typeof runtimeIdentities[number];
    runtimeIdentities.push(identity);
    return identity.port;
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

async function migrate(file: string) {
  const client = await pool!.connect();
  try {
    await client.query("BEGIN; SET LOCAL lock_timeout = '500ms'; SET LOCAL statement_timeout = '2s'");
    await client.query(readFileSync(join(dag, file), 'utf8'));
    await client.query('COMMIT');
    migrations.push(file);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function waitUntil(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error('timed out waiting for proof condition');
}

async function create(workspace: Workspace, key: string, text?: string) {
  const entry = await gateway!.call(workspace, 'food.create', meal(key, text));
  expectedKeys.get(workspace)!.add(key);
  return entry;
}

try {
  // Use the locally cached image identity and publish only an ephemeral loopback port.
  const image = docker('image', 'inspect', 'postgres:16-alpine', '--format', '{{.Id}}');
  dbContainer = docker('run', '--rm', '--pull=never', '-d', '-p', '127.0.0.1::5432',
    '-e', `POSTGRES_PASSWORD=${password}`, image);
  const port = Number(docker('port', dbContainer, '5432/tcp').split(':').at(-1));
  assert(Number.isInteger(port) && port > 0);
  connectionString = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  pool = new Pool({ connectionString, connectionTimeoutMillis: 500 });
  connectionString = `postgres://food_runtime:${runtimePassword}@127.0.0.1:${port}/postgres`;
  await waitUntil(() => {
    try { return docker('exec', dbContainer!, 'pg_isready', '-h', '127.0.0.1').includes('accepting connections'); }
    catch { return false; }
  });
  await migrate('001-food.sql');
  // The value is generated above as hexadecimal. PostgreSQL role DDL takes a literal.
  await pool.query(`CREATE ROLE food_runtime LOGIN PASSWORD '${runtimePassword}'`);
  await pool.query('GRANT SELECT, INSERT ON food_entries TO food_runtime');
  const runtimeCheck = new Pool({ connectionString, connectionTimeoutMillis: 500 });
  try {
    await runtimeCheck.query('SELECT 1 FROM food_entries');
    await assert.rejects(runtimeCheck.query('TRUNCATE food_entries'), { code: '42501' });
    await assert.rejects(runtimeCheck.query('ALTER TABLE food_entries ADD COLUMN forbidden text'), { code: '42501' });
  } finally {
    await runtimeCheck.end();
  }
  migrations.push('runtime role cannot truncate or alter schema');
  const stable = await startRuntime('1.0.0'), candidate = await startRuntime('1.1.0');
  assert.notEqual(stable, candidate);
  assert.notEqual(runtimeIdentities[0]!.pid, runtimeIdentities[1]!.pid);
  let prepared: Awaited<ReturnType<typeof preparePreview>> | undefined;
  if (aiMode) {
    const root = join(scratch, 'preview');
    mkdirSync(root);
    prepared = await preparePreview(root, destination);
    previewPool = new Pool({ connectionString, connectionTimeoutMillis: 500, statement_timeout: 500 });
  }
  const liveGateway = createRolloutGateway({ '1.0.0': stable, '1.1.0': candidate }, token,
    prepared && { repository: postgresFood(previewPool!, '1.1.0'), calculate: prepared.calculate });
  gateway = liveGateway;
  const original = await create('synthetic-a', 'pre-expand');
  await create('synthetic-b', 'foreign-canary');

  loading = true;
  load = (async () => {
    while (loading) {
      const cycle = ++counts.cycles;
      await Promise.all((['synthetic-a', 'synthetic-b'] as const).map(async workspace => {
        try {
          await create(workspace, `load-${cycle}`);
          counts.food++;
          await gateway!.call(workspace, 'weight.add', { occurredAt: meal('unused').occurredAt, timeZone: day.timeZone, idempotencyKey: `weight-${cycle}`, weightKg: 83 });
          counts.weight++;
          const dashboard = await gateway!.call(workspace, 'dashboard.summary', day);
          assert(dashboard.nutrition.entryCount > 0);
          assert.equal(dashboard.weight7.averageKg, 83);
          counts.dashboard++;
        } catch (error) {
          counts.failed++;
          loadFailures.push(error instanceof Error ? error.message : 'unknown failure');
        }
      }));
      await delay(15);
    }
  })();
  await waitUntil(() => counts.cycles >= 3);

  const failed = await pool.connect();
  try {
    await failed.query('BEGIN');
    await failed.query('ALTER TABLE food_entries ADD COLUMN rehearsal_column text');
    await assert.rejects(failed.query('ALTER TABLE food_entries ADD COLUMN rehearsal_column text'));
    await failed.query('ROLLBACK');
    const { rowCount } = await failed.query("SELECT 1 FROM information_schema.columns WHERE table_name='food_entries' AND column_name='rehearsal_column'");
    assert.equal(rowCount, 0);
    migrations.push('failed migration rolled back before routing change');
  } finally {
    failed.release();
  }
  await migrate('002-expand.sql');
  await migrate('003-validate.sql');

  // Compatibility probe through each real runtime happens before promotions.
  async function direct(port: number, capability: string, input: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}/food`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ workspace: 'synthetic-a', capability, input }), signal: AbortSignal.timeout(1500)
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  const [oldResult, newResult] = await Promise.all([direct(stable, 'food.create', meal('race')), direct(candidate, 'food.create', meal('race'))]);
  assert.deepEqual(oldResult, newResult);
  expectedKeys.get('synthetic-a')!.add('race');
  for (const port of [stable, candidate]) {
    assert.deepEqual(await direct(port, 'food.create', meal('pre-expand')), original);
  }
  liveGateway.enableCanary('synthetic-a');
  const grammar = await create('synthetic-a', 'canary-grammar', '150 grams raw chicken');
  assert.equal(grammar.snapshot.nutrients.proteinG, 34.5);
  if (prepared) {
    // Keep this preview on a separate day so its Dashboard result can be asserted exactly.
    const command = { ...meal('ai-kg', '0.125 kg raw chicken'), occurredAt: '2026-11-20T07:00:00Z' };
    const previewDay = { ...day, localDate: '2026-11-20' };
    await assert.rejects(liveGateway.call('synthetic-b', 'food.create', command), /unsupported/);
    const entry = await liveGateway.call('synthetic-a', 'food.create', command);
    expectedKeys.get('synthetic-a')!.add(command.idempotencyKey);
    assert.equal(entry.snapshot.quantity.amount, 125);
    const dashboard = await liveGateway.call('synthetic-a', 'dashboard.summary', previewDay);
    assert.equal(dashboard.nutrition.entryCount, 1);
    assert.deepEqual(dashboard.nutrition.nutrients, { energyKcal: 150, proteinG: 28.75, fatG: 3.75, carbsG: 0 });
    prepared.replaceStagedBytesForTest();
    await assert.rejects(liveGateway.call('synthetic-a', 'food.create', { ...command, idempotencyKey: 'ai-tampered' }), /unsupported/);
    assert.equal(liveGateway.events.at(-1)?.reason, 'preview-evidence-or-runtime-failure');
    const retry = await liveGateway.call('synthetic-a', 'food.create', command);
    assert.deepEqual(retry, entry);
    await assert.rejects(liveGateway.call('synthetic-a', 'food.create', { ...command, text: '1 kg raw chicken' }), /idempotency conflict/);
    const rolledBack = await liveGateway.call('synthetic-a', 'dashboard.summary', previewDay);
    assert.deepEqual(rolledBack.nutrition, dashboard.nutrition);
    assert.equal(prepared.executions.length, 1);
    writeFileSync(join(destination, 'preview.json'), JSON.stringify({
      artifactDigest: prepared.artifactDigest, operatorAction: '--operator-preview', entry, dashboard, rolledBack,
      executions: prepared.executions, tamperRejected: true, forgedAndExpiredReceiptsRejected: true, unauthorizedWorkspaceDenied: true,
      sameEntryAfterRollback: true, conflictingRetryDenied: true
    }, null, 2));
    liveGateway.enableCanary('synthetic-a');
  }
  const beforeFaults = counts.cycles;
  await waitUntil(() => counts.cycles >= beforeFaults + 4);
  liveGateway.enableCanary('synthetic-b');
  const beforePromotion = counts.cycles;
  await waitUntil(() => counts.cycles >= beforePromotion + 4);

  for (const [fault, reason] of [
    ['throw', 'runtime-error'], ['slow', 'runtime-latency'], ['malformed', 'contract-violation'],
    ['db-timeout', 'database-timeout'], ['foreign', 'workspace-violation'], ['nutrition', 'nutrition-violation'],
    ['crash-after-commit', 'runtime-unreachable']
  ]) {
    const before = liveGateway.events.filter(e => e.action === 'automatic-rollback').length;
    writeFileSync(faultFile, fault!);
    liveGateway.enableCanary('synthetic-a');
    if (fault === 'crash-after-commit') {
      const saved = await create('synthetic-a', 'crash-retry');
      assert.deepEqual(await create('synthetic-a', 'crash-retry'), saved);
    } else {
      const dashboard = liveGateway.call('synthetic-a', 'dashboard.summary', day);
      const independentWeight = await liveGateway.call('synthetic-a', 'weight.trend', { ...day, windowDays: 7 });
      assert.equal(independentWeight.averageKg, 83);
      assert((await dashboard).nutrition.entryCount > 0);
    }
    const rollback = liveGateway.events.filter(e => e.action === 'automatic-rollback');
    assert.equal(rollback.length, before + 1, fault);
    assert.equal(rollback.at(-1)?.reason, reason);
    writeFileSync(faultFile, '');
    const previous = counts.cycles;
    await waitUntil(() => counts.cycles >= previous + 2);
  }

  assert.deepEqual(await create('synthetic-a', 'canary-grammar', '150 grams raw chicken'), grammar);
  await assert.rejects(create('synthetic-a', 'canary-grammar', '100g raw chicken'), /idempotency conflict/);
  loading = false;
  await load;
  assert.deepEqual(loadFailures, []);
  assert(counts.food >= 20 && counts.food === counts.dashboard && counts.food === counts.weight);
  const { rows } = await pool.query('SELECT workspace, retry_key, writer_version FROM food_entries ORDER BY workspace, retry_key');
  for (const [workspace, keys] of expectedKeys) {
    assert.deepEqual(rows.filter(row => row.workspace === workspace).map(row => row.retry_key), [...keys].sort());
  }
  assert.equal(rows.find(row => row.retry_key === 'pre-expand')?.writer_version, null);
  assert.equal(rows.find(row => row.retry_key === 'crash-retry')?.writer_version, '1.1.0');
  assert.equal(rows.find(row => row.retry_key === 'canary-grammar')?.writer_version, '1.1.0');
  assert.equal(rows.length, [...expectedKeys.values()].reduce((n, keys) => n + keys.size, 0));
  writeFileSync(join(destination, 'persistence.json'), JSON.stringify({
    image, totalRows: rows.length,
    byWriter: { legacy: rows.filter(r => r.writer_version === null).length, candidate: rows.filter(r => r.writer_version === '1.1.0').length },
    retryAfterCrash: true, crossVersionRace: true, persistedKeysMatch: true
  }, null, 2));
  gate = 'PASS';
} finally {
  loading = false;
  await load;
  for (const child of children) child.kill();
  await previewPool?.end();
  await pool?.end();
  if (dbContainer) {
    try { docker('rm', '-f', dbContainer); } catch { gate = 'FAIL'; }
  }
  function allowCleanup(path: string) {
    chmodSync(path, 0o700);
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (item.isDirectory()) allowCleanup(join(path, item.name));
    }
  }
  allowCleanup(scratch);
  rmSync(scratch, { recursive: true, force: true });
  const result = { gate, startedAt, completedAt: new Date().toISOString(), runtimes: runtimeIdentities, migrations, counts, loadFailures, events: gateway?.events ?? [] };
  writeFileSync(join(destination, 'summary.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(join(destination, 'metrics.json'), JSON.stringify(gateway?.metrics ?? [], null, 2) + '\n');
  console.log(JSON.stringify({ directory: destination, ...result }, null, 2));
}
if (gate !== 'PASS') process.exitCode = 1;
