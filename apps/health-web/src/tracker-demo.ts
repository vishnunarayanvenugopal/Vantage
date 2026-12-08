import { fixtureAccounts, startLocalDatabase } from './local-db.js';
import { startWeb } from './server.js';

// Synthetic preview only. Does not accept a personal connection string or role.
if (Object.keys(process.env).some(key => key.startsWith('LIFE_OS_PERSONAL_'))) throw new Error('Unset personal environment variables before starting the synthetic preview');
const db = await startLocalDatabase();
try {
  const web = await startWeb(db.url(), fixtureAccounts, Number(process.env.LIFE_OS_TRACKER_DEMO_PORT ?? 4176));
  console.log(`Synthetic Health journal: ${web.url}/tracker-demo`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
    await web.close();
    await db.close();
    process.exit();
  });
} catch (error) {
  await db.close();
  throw error;
}
