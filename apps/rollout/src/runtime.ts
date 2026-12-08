import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { contracts } from '@life-os/health-contracts';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import { foodModule } from '@life-os/lego-food';
import { nutritionModule } from '@life-os/lego-nutrition';
import { policy } from '../../health-cli/src/app.js';
import { postgresFood } from './food-storage.js';

const version = process.argv[2];
if (version !== '1.0.0' && version !== '1.1.0') throw new Error('unknown Food runtime');
const faultFile = process.argv[3]!;
const pool = new Pool({ connectionString: process.env.LIFE_OS_LAB_DATABASE, connectionTimeoutMillis: 500, statement_timeout: 500 });
pool.on('error', () => { /* Individual requests report availability to the gateway. */ });
const registry = new Registry(contracts, policy);
registry.register(foodModule(version, postgresFood(pool, version)));
registry.register(nutritionModule());
const sessions = localSessions(['synthetic-a', 'synthetic-b']);
const router = createRouter(contracts, registry, { 'health.food': version, 'health.nutrition': '1.0.0' }, sessions.validate);

const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/food' || req.headers.authorization !== `Bearer ${process.env.LIFE_OS_LAB_TOKEN}`) {
    res.writeHead(403).end();
    return;
  }
  function reply(status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }
  try {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4096) { reply(413, {}); return; }
    }
    const { workspace, capability, input } = JSON.parse(body);
    const session = sessions.issue(workspace);
    const fault = version === '1.1.0' ? readFileSync(faultFile, 'utf8').trim() : '';
    if (fault === 'throw') throw new Error('injected runtime failure');
    if (fault === 'slow') {
      await new Promise(resolve => setTimeout(resolve, 750));
      reply(503, { reason: 'injected-delay' });
      return;
    }
    if (fault === 'db-timeout') await pool.query('SELECT pg_sleep(1)');
    if (fault === 'malformed') { reply(200, { result: { invalid: true } }); return; }

    if (capability === 'food.create') {
      const entry = await router.call('food.create', input, session);
      if (fault === 'crash-after-commit' && entry.idempotencyKey === 'crash-retry') process.exit(71);
      reply(200, { result: entry });
    } else if (capability === 'food.list') {
      const selected = fault === 'foreign' ? sessions.issue(workspace === 'synthetic-a' ? 'synthetic-b' : 'synthetic-a') : session;
      const entries = await router.call('food.list', input, selected);
      if (fault === 'nutrition' && entries[0]) entries[0].snapshot.nutrients.proteinG += 1;
      reply(200, { result: entries });
    } else {
      reply(400, {});
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/^(idempotency conflict|unsupported food quantity\/unit\/state|unit\/preparation mismatch or missing state)/.test(message)) {
      reply(422, { error: message });
    } else {
      reply(503, { reason: /statement timeout/.test(message) ? 'database-timeout' : 'runtime-error' });
    }
  }
});
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log(JSON.stringify({ port: address.port, version, pid: process.pid }));
});
