import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { spawnVerifier } from './verifier-client.js';
import { runPhase2Worker } from './ar1a-adapter.js';

// Independent Phase 2 worker process used by the concurrency-one race. It holds
// no signing key; the trusted verifier is spawned as a separate process. The
// worker reports its bounded outcome and the verifier identity it used so the
// parent can prove that exactly one worker owned the fenced lease.

const url = process.env.PHASE2_DB_URL;
const workerId = process.env.PHASE2_WORKER_ID ?? 'phase2-worker';
const leaseMs = Number(process.env.PHASE2_LEASE_MS ?? '10000');
const heartbeatMs = Number(process.env.PHASE2_HEARTBEAT_MS ?? '2000');
const verifyDelayMs = Number(process.env.PHASE2_VERIFY_DELAY_MS ?? '0');
const barrier = Number(process.env.PHASE2_BARRIER ?? '0');

if (!url) {
  process.stdout.write(JSON.stringify({ ok: false, error: 'PHASE2_DB_URL is required' }));
  process.exit(1);
}

const pool = new Pool({ connectionString: url, max: 2 });
const verifier = await spawnVerifier();
const trusted = { publicKey: verifier.publicKey, keyId: verifier.keyId };

try {
  if (barrier > 0) {
    const wait = barrier - Date.now();
    if (wait > 0) await delay(wait);
  }
  const result = await runPhase2Worker(pool, {
    workerId,
    leaseMs,
    heartbeatMs,
    verifier,
    trusted,
    verifyDelayMs
  });
  process.stdout.write(
    JSON.stringify({
      ok: true,
      workerId,
      result,
      publicKey: verifier.publicKey,
      keyId: verifier.keyId
    })
  );
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, workerId, error: String(error) }));
} finally {
  await verifier.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}
