import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { claimSlot } from '../../agent-runtime/src/lease.js';
import { transitionJob } from '../../agent-runtime/src/store.js';

// Crash test child. It claims the global AR1A slot, moves the job to PLANNING so
// it represents real half-finished work, then exits without releasing the lease.
// The parent waits for the bounded lease to expire and starts a fresh recovery
// worker. The recovery path must fail the half-finished job closed and make the
// slot reclaimable.

const url = process.env.PHASE2_DB_URL;
const workerId = process.env.PHASE2_WORKER_ID ?? 'phase2-crash';
const leaseMs = Number(process.env.PHASE2_LEASE_MS ?? '1200');
const barrier = Number(process.env.PHASE2_BARRIER ?? '0');

if (!url) {
  process.stdout.write(JSON.stringify({ ok: false, error: 'PHASE2_DB_URL is required' }));
  process.exit(1);
}

const pool = new Pool({ connectionString: url, max: 2 });
try {
  if (barrier > 0) {
    const wait = barrier - Date.now();
    if (wait > 0) await delay(wait);
  }
  const claim = await claimSlot(pool, workerId, leaseMs);
  let transition: string = 'not-claimed';
  if (claim.job) {
    const moved = await transitionJob(pool, claim.job.id, 'QUEUED', 'PLANNING', 'planner', 'crash probe claimed the job');
    transition = moved.ok ? 'PLANNING' : moved.reason ?? 'transition-failed';
  }
  process.stdout.write(
    JSON.stringify({
      ok: true,
      workerId,
      claimed: claim.job?.id ?? null,
      reason: claim.reason,
      transition,
      recovered: claim.recovered,
      cancelled: claim.cancelled
    })
  );
  // Deliberately do not release the slot. The process exits with the lease held.
  process.exit(0);
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, workerId, error: String(error) }));
  process.exit(1);
} finally {
  await pool.end().catch(() => undefined);
}
