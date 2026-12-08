import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { spawnVerifier } from './verifier-client.js';
import { runWorkerOnce } from './worker.js';
import { syntheticToolRegistry } from './synthetic.js';

// Real child-process worker used by the concurrency race. It is deliberately
// small: wait for the barrier, claim the global slot, process one job, print a
// JSON result and exit. It holds no signing key; the verifier is a separate
// child process.

const connectionString = process.env.AR1A_DB_URL;
const workerId = process.env.AR1A_WORKER_ID ?? 'worker-child';
const leaseMs = Number(process.env.AR1A_LEASE_MS ?? '10000');
const barrierAt = Number(process.env.AR1A_BARRIER_AT ?? '0');
const holdAfterClaimMs = Number(process.env.AR1A_HOLD_AFTER_CLAIM_MS ?? '0');

if (!connectionString) {
  console.error('AR1A_DB_URL is required');
  process.exit(2);
}

const pool = new Pool({ connectionString, max: 2 });
const verifier = await spawnVerifier();

try {
  const wait = barrierAt - Date.now();
  if (wait > 0) await delay(wait);
  let held = false;
  const result = await runWorkerOnce({
    pool,
    workerId,
    leaseMs,
    heartbeatMs: Math.max(100, Math.floor(leaseMs / 3)),
    registry: syntheticToolRegistry(),
    verifier,
    onStage: async () => {
      if (!held && holdAfterClaimMs > 0) {
        held = true;
        await delay(holdAfterClaimMs);
      }
    }
  });
  process.stdout.write(JSON.stringify({ workerId, result }) + '\n');
} catch (error) {
  process.stdout.write(
    JSON.stringify({ workerId, error: error instanceof Error ? error.message : String(error) }) + '\n'
  );
  process.exitCode = 1;
} finally {
  await verifier.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}
