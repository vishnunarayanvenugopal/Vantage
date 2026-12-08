import {liveFeaturePlanner} from '../../feature-composition/src/planner.js';
import {startEvolutionWorker} from '../../evolution/src/worker.js';
import {liveEvolutionExecutor} from '../../evolution/src/execute.js';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { startLocalDatabase, fixtureAccounts } from './local-db.js';
import { liveAiPlanner } from './ai-views.js';
import { startWeb } from './server.js';

mkdirSync('.phase-1-local', { recursive: true, mode: 0o700 });
const path = '.phase-1-local/database.json';
try {
  writeFileSync(path, JSON.stringify({ owner: randomBytes(24).toString('hex'), runtime: randomBytes(24).toString('hex') }), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
}
const db = await startLocalDatabase(JSON.parse(readFileSync(path, 'utf8')));
let worker:ReturnType<typeof startEvolutionWorker>|undefined;
try {
  const web = await startWeb(db.url(), fixtureAccounts, 4173, liveAiPlanner(),liveFeaturePlanner());
  worker=startEvolutionWorker(db.workerUrl(),liveEvolutionExecutor());
  console.log(`Life OS Health is listening at ${web.url}`);
  console.log('Synthetic demo sign-in is documented in docs/PHASE_1.md.');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
    await web.close();
    await worker?.close();
    await db.close();
    process.exit();
  });
} catch (error) {
  await worker?.close();
  await db.close();
  throw error;
}
