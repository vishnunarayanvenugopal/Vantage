import type { Pool } from 'pg';
import type { JobStatus } from './contracts.js';
import { TERMINAL_STATES } from './state-machine.js';

// Cancellation is an intent record. The owner writes the intent; the worker
// observes it at a safe boundary. A terminal job keeps its terminal state and
// its evidence. Repeating a cancellation is idempotent.

export interface CancellationResult {
  accepted: boolean;
  reason: string;
  jobStatus: JobStatus | null;
}

export async function requestCancellation(
  pool: Pool,
  workspace: string,
  owner: string,
  jobId: string,
  reason: string
): Promise<CancellationResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const job = await client.query(
      `SELECT id, status FROM agent_jobs WHERE id=$1 AND workspace=$2 AND owner=$3`,
      [jobId, workspace, owner]
    );
    if (job.rowCount === 0) {
      await client.query('ROLLBACK');
      return { accepted: false, reason: 'job not found for owner', jobStatus: null };
    }
    const status = job.rows[0].status as JobStatus;
    await client.query(
      `INSERT INTO agent_cancellations (job_id, workspace, owner, reason)
       VALUES ($1,$2,$3,$4) ON CONFLICT (job_id) DO NOTHING`,
      [jobId, workspace, owner, reason]
    );
    await client.query('COMMIT');
    if (TERMINAL_STATES.includes(status)) {
      return {
        accepted: true,
        reason: `job is already terminal (${status}); cancellation intent recorded without changing state`,
        jobStatus: status
      };
    }
    return { accepted: true, reason: 'cancellation intent recorded', jobStatus: status };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function isCancellationRequested(pool: Pool, jobId: string): Promise<boolean> {
  const result = await pool.query(`SELECT 1 FROM agent_cancellations WHERE job_id=$1`, [jobId]);
  return (result.rowCount ?? 0) > 0;
}

export interface ObserveCancellationResult {
  cancelled: boolean;
  reason: string;
  jobStatus: JobStatus | null;
}

export async function observeCancellation(
  pool: Pool,
  jobId: string,
  actor: string
): Promise<ObserveCancellationResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const job = await client.query(`SELECT status FROM agent_jobs WHERE id=$1 FOR UPDATE`, [jobId]);
    if (job.rowCount === 0) {
      await client.query('ROLLBACK');
      return { cancelled: false, reason: 'job not found', jobStatus: null };
    }
    const status = job.rows[0].status as JobStatus;
    if (TERMINAL_STATES.includes(status)) {
      await client.query('COMMIT');
      return { cancelled: false, reason: `terminal ${status}`, jobStatus: status };
    }
    const intent = await client.query(`SELECT 1 FROM agent_cancellations WHERE job_id=$1`, [jobId]);
    if ((intent.rowCount ?? 0) === 0) {
      await client.query('COMMIT');
      return { cancelled: false, reason: 'no cancellation intent', jobStatus: status };
    }
    const updated = await client.query(
      `UPDATE agent_jobs SET status='CANCELLED', updated_at=now() WHERE id=$1 AND status=$2 RETURNING *`,
      [jobId, status]
    );
    if (updated.rowCount === 0) {
      await client.query('ROLLBACK');
      return { cancelled: false, reason: 'stale cancellation', jobStatus: status };
    }
    await client.query(
      `INSERT INTO agent_events (job_id, status, actor, message)
       VALUES ($1,'CANCELLED',$2,'cancellation observed at safe boundary')`,
      [jobId, actor]
    );
    await client.query('COMMIT');
    return { cancelled: true, reason: 'cancelled at safe boundary', jobStatus: 'CANCELLED' };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
