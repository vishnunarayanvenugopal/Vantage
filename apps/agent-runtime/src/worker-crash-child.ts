import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { claimSlot } from './lease.js';
import { transitionJob } from './store.js';

// Crash test child. It claims the global slot, moves the job to PLANNING and
// exits without releasing the lease. The parent waits for the bounded lease to
// expire and then starts a fresh recovery worker. The recovery path must mark
// the half-finished job FAILED and make the slot reclaimable.

const connectionString = process.env.AR1A_DB_URL;
const workerId = process.env.AR1A_WORKER_ID ?? 'worker-crash';
const leaseMs = Number(process.env.AR1A_LEASE_MS ?? '1200');
const barrierAt = Number(process.env.AR1A_BARRIER_AT ?? '0');

if (!connectionString) {
  console.error('AR1A_DB_URL is required');
  process.exit(2);
}

const pool = new Pool({ connectionString, max: 2 });
try {
  const wait = barrierAt - Date.now();
  if (wait > 0) await delay(wait);
  const claim = await claimSlot(pool, workerId, leaseMs);
  if (!claim.job) {
    process.stdout.write(JSON.stringify({ workerId, claimed: null, reason: claim.reason }) + '\n');
    process.exit(0);
  }
  await transitionJob(pool, claim.job.id, 'QUEUED', 'PLANNING', 'planner', 'crash child claimed job');
  process.stdout.write(
    JSON.stringify({ workerId, claimed: claim.job.id, leaseMs, crashed: true }) + '\n'
  );
  // Exit without releaseSlot. The database lease is the only cleanup path.
  process.exit(9);
} catch (error) {
  process.stdout.write(
    JSON.stringify({ workerId, error: error instanceof Error ? error.message : String(error) }) + '\n'
  );
  process.exit(1);
}
