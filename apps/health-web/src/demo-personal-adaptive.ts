import { scryptSync } from 'node:crypto';
import { Pool } from 'pg';
import { startLocalDatabase } from './local-db.js';
import { startWeb } from './server.js';
import { CommandBuilder } from '../../builder/src/command-provider.js';
import { createComposerAgent, createConversationAgent } from './composer-agent.js';
import { runPrivateBuildOnce } from './personal-private-legos.js';

/**
 * Disposable personal adaptive demo.
 *
 * Starts a throwaway Postgres container, a personal-mode web server, and seeds
 * synthetic food, weight and finance records so the signed-in personal
 * dashboard can be exercised end to end. Nothing here touches the active
 * personal instance, writes to a real workspace, or calls an external service.
 *
 * Run: pnpm demo:personal-adaptive
 * Then open the printed URL and sign in with the printed credentials.
 */

const password = process.env.LIFE_OS_PERSONAL_DEMO_PASSWORD ?? 'personal-demo-pass';
const workspace = 'personal-0000000000000001';
const username = 'owner';
const salt = '0123456789abcdef0123456789abcdef';
const digest = scryptSync(password, salt, 64).toString('hex');
const port = Number(process.env.LIFE_OS_PERSONAL_DEMO_PORT ?? 0);
const zone = process.env.LIFE_OS_PERSONAL_DEMO_ZONE ?? 'Asia/Kolkata';
const buildInterval = Number(process.env.LIFE_OS_PRIVATE_BUILD_INTERVAL_MS ?? 1000);

const db = await startLocalDatabase(undefined, 'personal');
const owner = new Pool({ connectionString: db.ownerUrl });
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
let closing = false;
let buildBusy = false;
let buildTimer: ReturnType<typeof setInterval> | undefined;

const seed = async (url: string, cookie: string) => {
  const headers = { origin: url, cookie, 'content-type': 'application/json' };
  const post = async (path: string, data: unknown) => {
    const response = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify(data) });
    if (!response.ok) throw new Error(`${path} failed: ${response.status} ${await response.text()}`);
    return response.json();
  };
  const today = new Date();
  const localDate = (offset: number) => {
    const date = new Date(today);
    date.setDate(date.getDate() - offset);
    return date.toISOString().slice(0, 10);
  };
  const previousMonthDate = (day: number) => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, day)).toISOString().slice(0, 10);
  };
  await post('/api/profile', { heightCm: 178, age: 36, gender: 'male', goal: 'Stay consistent and keep the weekly review honest.' });
  const weights = [81.8, 82.1, 81.9, 82.4, 82.0, 81.6, 81.7];
  const foods = ['500ml milk', '150g raw chicken', '250ml milk', '200g raw chicken', '350ml milk', '175g raw chicken', '300ml milk'];
  for (let index = 0; index < weights.length; index++) {
    const date = localDate(index);
    await post('/api/weight', {
      occurredAt: `${date}T08:15:00+05:30`, timeZone: zone, weightKg: weights[index], idempotencyKey: `demo-weight-${index}`
    });
    await post('/api/food', {
      occurredAt: `${date}T13:00:00+05:30`, timeZone: zone,
      text: foods[index], idempotencyKey: `demo-food-${index}`
    });
  }
  const transactions = [
    { id: '00000000-0000-4000-8000-000000000001', date: previousMonthDate(7), kind: 'expense', group: 'Essentials', category: 'Groceries', description: 'Weekly groceries', account: 'Bank', toAccount: '', amountMinor: 245000, currency: 'INR', status: 'posted', source: 'manual' },
    { id: '00000000-0000-4000-8000-000000000002', date: previousMonthDate(12), kind: 'expense', group: 'Lifestyle', category: 'Dining', description: 'Dinner with friends', account: 'Card', toAccount: '', amountMinor: 130000, currency: 'INR', status: 'posted', source: 'manual' },
    { id: '00000000-0000-4000-8000-000000000003', date: previousMonthDate(17), kind: 'expense', group: 'Essentials', category: 'Transport', description: 'Metro and cab', account: 'Card', toAccount: '', amountMinor: 55000, currency: 'INR', status: 'posted', source: 'manual' }
  ];
  const finance = {
    transactions,
    budgets: [{ id: '00000000-0000-4000-8000-000000000010', month: localDate(0).slice(0, 7), group: 'Essentials', category: 'Groceries', limitMinor: 300000 }],
    holdings: []
  };
  await post('/api/personal/journals/finance', { revision: 0, value: finance });
};

try {
  await owner.query("UPDATE runtime_identity SET workspace=$1 WHERE role_name='health_personal_runtime'", [workspace]);
  await owner.query("UPDATE personal_release SET workspace=$1", [workspace]);
  await owner.query('UPDATE personal_runtime_owner SET workspace=$1 WHERE owner=$2', [workspace, username]);
  const model = CommandBuilder.fromEnvironment();
  web = await startWeb(db.personalUrl!(), [{ username, workspace, salt, digest }], port, undefined, undefined, 'personal', createComposerAgent(model), createConversationAgent(model));
  const login = await fetch(web.url + '/api/login', {
    method: 'POST',
    headers: { origin: web.url, 'content-type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  if (!login.ok) throw new Error(`Login failed: ${login.status}`);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('Login did not return a session cookie');
  await seed(web.url, cookie);
  if (buildInterval > 0) buildTimer = setInterval(() => {
    if (buildBusy) return;
    buildBusy = true;
    void runPrivateBuildOnce(owner).catch(error => console.error('Synthetic private build:', error)).finally(() => { buildBusy = false; });
  }, buildInterval);
  const close = async () => {
    if (closing) return;
    closing = true;
    if (buildTimer) clearInterval(buildTimer);
    while (buildBusy) await new Promise(resolve => setTimeout(resolve, 100));
    await web?.close().catch(() => {});
    await owner.end().catch(() => {});
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  console.log('');
  console.log('Personal adaptive demo is running.');
  console.log(`  URL:      ${web.url}/personal-dashboard`);
  console.log(`  Username: ${username}`);
  console.log(`  Password: ${password}`);
  console.log(`  Composer: ${model ? 'configured model transport' : 'deterministic local composer (no model configured)'}`);
  console.log('  Open the dashboard, then use the Compose tab to try adaptive scenarios.');
  console.log('  Press Ctrl+C to stop the demo and delete its container.');
  console.log('');
} catch (error) {
  await web?.close().catch(() => {});
  await owner.end().catch(() => {});
  await db.close().catch(() => {});
  throw error;
}
