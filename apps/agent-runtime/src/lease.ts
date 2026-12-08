import type { Pool } from 'pg';
import type { Job, JobStatus } from './contracts.js';
import { rowToJob, type JobRow } from './store.js';

// Database-backed global concurrency-one slot. The slot row is the single
// authority. Claiming the slot and claiming a queued job happen in one
// transaction. A crashed worker's lease expires and is reclaimed under an
// explicit recovery policy.

export interface ClaimResult {
  job: Job | null;
  recovered: string[];
  cancelled: string[];
  reason: string;
}

export async function claimSlot(pool: Pool, workerId: string, leaseMs: number): Promise<ClaimResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const slotResult = await client.query(
      `SELECT * FROM agent_runtime_slot WHERE slot='global' FOR UPDATE`
    );
    const slot = slotResult.rows[0] as {
      active_job_id: string | null;
      lease_expires_at: Date | null;
    };
    const now = new Date();
    const recovered: string[] = [];

    // Reap queued cancellations before claiming. A queued cancellation prevents
    // execution and becomes CANCELLED without ever being claimed.
    const cancelledResult = await client.query(
      `UPDATE agent_jobs j SET status='CANCELLED', updated_at=now()
       FROM agent_cancellations c
       WHERE c.job_id=j.id AND j.status='QUEUED'
       RETURNING j.id`
    );
    const cancelled = cancelledResult.rows.map((row) => row.id as string);
    for (const id of cancelled) {
      await client.query(
        `INSERT INTO agent_events (job_id, status, actor, message)
         VALUES ($1,'CANCELLED','planner','queued cancellation observed before execution')`,
        [id]
      );
    }

    if (slot.active_job_id && slot.lease_expires_at && new Date(slot.lease_expires_at) > now) {
      await client.query('COMMIT');
      return { job: null, recovered, cancelled, reason: 'slot busy' };
    }

    if (slot.active_job_id && slot.lease_expires_at && new Date(slot.lease_expires_at) <= now) {
      const active = await client.query(`SELECT id, status FROM agent_jobs WHERE id=$1`, [
        slot.active_job_id
      ]);
      const activeRow = active.rows[0] as { id: string; status: JobStatus } | undefined;
      if (activeRow) {
        if (['PLANNING', 'BUILDING', 'VERIFYING'].includes(activeRow.status)) {
          await client.query(
            `UPDATE agent_jobs SET status='FAILED', updated_at=now() WHERE id=$1 AND status=$2`,
            [activeRow.id, activeRow.status]
          );
          await client.query(
            `INSERT INTO agent_events (job_id, status, actor, message, detail)
             VALUES ($1,'FAILED','recovery',$2,$3)`,
            [
              activeRow.id,
              'lease expired; half-finished job failed closed',
              JSON.stringify({ previousStatus: activeRow.status })
            ]
          );
          recovered.push(activeRow.id);
        } else if (activeRow.status === 'QUEUED') {
          // The worker claimed the job but did not leave QUEUED. Requeue it
          // without failing it; no untrusted work was started.
          recovered.push(activeRow.id);
        }
      }
      await client.query(
        `UPDATE agent_runtime_slot
         SET active_job_id=NULL, lease_owner=NULL, lease_expires_at=NULL, heartbeat_at=NULL, revision=revision+1
         WHERE slot='global'`
      );
    }

    const claimed = await client.query(
      `SELECT j.* FROM agent_jobs j
       WHERE j.status='QUEUED'
         AND NOT EXISTS (SELECT 1 FROM agent_cancellations c WHERE c.job_id=j.id)
       ORDER BY j.created_at ASC, j.id ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`
    );
    if (claimed.rowCount === 0) {
      await client.query('COMMIT');
      return { job: null, recovered, cancelled, reason: 'no queued job' };
    }
    const job = rowToJob(claimed.rows[0] as JobRow);
    const expires = new Date(now.getTime() + leaseMs);
    await client.query(
      `UPDATE agent_runtime_slot
       SET active_job_id=$1, lease_owner=$2, lease_expires_at=$3, heartbeat_at=$4, revision=revision+1
       WHERE slot='global'`,
      [job.id, workerId, expires, now]
    );
    await client.query('COMMIT');
    return { job, recovered, cancelled, reason: 'claimed' };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function heartbeat(
  pool: Pool,
  workerId: string,
  jobId: string,
  leaseMs: number
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE agent_runtime_slot
     SET heartbeat_at=now(), lease_expires_at=$1, revision=revision+1
     WHERE slot='global' AND lease_owner=$2 AND active_job_id=$3
     RETURNING revision`,
    [new Date(Date.now() + leaseMs), workerId, jobId]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function releaseSlot(pool: Pool, workerId: string, jobId: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE agent_runtime_slot
     SET active_job_id=NULL, lease_owner=NULL, lease_expires_at=NULL, heartbeat_at=NULL, revision=revision+1
     WHERE slot='global' AND lease_owner=$1 AND active_job_id=$2
     RETURNING revision`,
    [workerId, jobId]
  );
  return (result.rowCount ?? 0) > 0;
}
