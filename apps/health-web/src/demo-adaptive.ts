import { fixtureAccounts, fixtureUsers, startLocalDatabase } from './local-db.js';
process.env.LIFE_OS_ALLOW_DIRECT_PAGE_SAVE = '1';
import { startWeb } from './server.js';
import { CommandBuilder } from '../../builder/src/command-provider.js';
import { createComposerAgent, createConversationAgent } from './composer-agent.js';

const database = await startLocalDatabase();
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
try {
  const port = Number(process.env.LIFE_OS_ADAPTIVE_DEMO_PORT ?? 4179);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid adaptive demo port.');
  const model = CommandBuilder.fromEnvironment();
  web = await startWeb(database.url(), fixtureAccounts, port, undefined, undefined, 'demo', createComposerAgent(model), createConversationAgent(model));
  const url = web.url;
  const { username, password } = fixtureUsers[0]!;
  const headers = { origin: url, 'content-type': 'application/json' };
  const session = await fetch(url + '/api/login', { method: 'POST', headers, body: JSON.stringify({ username, password }) });
  const cookie = session.headers.get('set-cookie')?.split(';')[0];
  if (!session.ok || !cookie) throw new Error('Synthetic demo sign-in failed.');
  const post = async (path: string, body: unknown) => {
    const result = await fetch(url + path, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify(body) });
    if (!result.ok) throw new Error(`Synthetic setup failed at ${path} (${result.status})`);
    return result.json();
  };
  await post('/api/features', { id: 'trend-chart@1', enabled: true });
  const weightsKg = [84.1, 84.0, 83.8, 83.9, 83.6, 83.5, 83.3, 83.2, 83.1, 82.9];
  for (const [index, weightKg] of weightsKg.entries()) {
    const localDay = 12 + index;
    await post('/api/weight', { weightKg, occurredAt: `2026-11-${localDay}T12:00:00+05:30`, timeZone: 'Asia/Kolkata', idempotencyKey: 'adaptive-weight-' + index });
  }
  for (const [index, text] of ['500ml milk', '150g raw chicken', '250ml milk', '200g raw chicken', '350ml milk', '175g raw chicken', '300ml milk'].entries()) {
    await post('/api/food', { text, occurredAt: `2026-11-${15 + index}T13:00:00+05:30`, timeZone: 'Asia/Kolkata', idempotencyKey: 'adaptive-food-' + index });
  }
  const fixtureComposer = createComposerAgent(null);
  const initial = await fixtureComposer({ request: 'Show weight trend, spending, and a weight table with logging forms', current: null });
  const page = await fixtureComposer({ request: 'Add daily calories and protein to this dashboard', current: initial.pageSpec });
  await post('/api/adaptive/pages', { name: 'Adaptive review', pageSpec: page.pageSpec, expectedRevision: 0 });
  console.log(JSON.stringify({
    demoUrl: url + '/adaptive-studio', username, password,
    composer: model?.id ?? 'deterministic-fallback (configure a development model command)',
    tryThese: [
      'Show my weekly weight trend and last month’s spending by category',
      'Make the weight chart bigger and put spending below it',
      'Show my weekly weight trend and last month spending by category in a compact bar chart with recurring subscriptions'
    ],
    fixture: { date: '2026-11-21', timeZone: 'Asia/Kolkata', weightsKg, foodEntries: 7 }
  }, null, 2));
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, async () => { await web?.close(); await database.close(); });
} catch (error) {
  await web?.close();
  await database.close();
  throw error;
}
