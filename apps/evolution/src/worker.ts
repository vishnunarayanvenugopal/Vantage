import { Pool, type PoolClient } from 'pg';
import type { Job } from './contracts.js';
export type ExecutionResult = {
    status: 'REVIEW_READY' | 'FAILED';
    message: string;
    result: Record<string, unknown> | null;
};
export type Executor = (id: string, onVerify: () => Promise<void>) => Promise<ExecutionResult>;
export function startEvolutionWorker(connectionString: string, execute: Executor, intervalMs = 1000) {
    const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 1000, statement_timeout: 3000 });
    pool.on('error', () => console.error('Evolution database connection unavailable'));
    let stopping = false;
    async function event(db: PoolClient, id: string, status: Job['status'], message: string, result: Record<string, unknown> | null = null) {
        await db.query('INSERT INTO evolution_events(request_id,status,message,result) VALUES($1,$2,$3,$4)', [id, status, message, result === null ? null : JSON.stringify(result)]);
    }
    async function tick() {
        const db = await pool.connect();
        try {
            const jobs = await db.query(`SELECT j.id,COALESCE(e.status,j.initial_status) AS status FROM evolution_requests j
        LEFT JOIN LATERAL (SELECT status FROM evolution_events WHERE request_id=j.id ORDER BY revision DESC LIMIT 1) e ON true
        WHERE COALESCE(e.status,j.initial_status) IN ('QUEUED','BUILDING','VERIFYING') ORDER BY j.created_at LIMIT 50`);
            for (const job of jobs.rows) {
                if (stopping)
                    break;
                const lock = await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', ['evolution-job:' + job.id]);
                if (!lock.rows[0].acquired)
                    continue;
                try {
                    // Re-read after lock acquisition. Another worker may have completed since the scan.
                    const latest = await db.query('SELECT status FROM evolution_events WHERE request_id=$1 ORDER BY revision DESC LIMIT 1', [job.id]);
                    const status = latest.rows[0]?.status ?? 'QUEUED';
                    if (!['QUEUED', 'BUILDING', 'VERIFYING'].includes(status))
                        continue;
                    if (status !== 'QUEUED') {
                        await event(db, job.id, 'FAILED', 'The previous worker stopped during processing. Evidence needs review before any retry.');
                        continue;
                    }
                    await event(db, job.id, 'BUILDING', 'AI is preparing a bounded Food candidate.');
                    try {
                        const outcome = await execute(job.id, () => event(db, job.id, 'VERIFYING', 'Running protected container and downstream composition checks.'));
                        await event(db, job.id, outcome.status, outcome.message, outcome.result);
                    }
                    catch {
                        await event(db, job.id, 'FAILED', 'Build or verification was unavailable. Your active Health app remains available.');
                    }
                }
                finally {
                    await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', ['evolution-job:' + job.id]);
                }
            }
        }
        finally {
            db.release();
        }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    const finished = (async () => {
        while (!stopping) {
            try {
                await tick();
            }
            catch {
                console.error('Evolution worker could not process its queue');
            }
            if (!stopping)
                await new Promise<void>(resolve => { wake = resolve; timer = setTimeout(resolve, intervalMs); });
        }
    })();
    return { async close() { stopping = true; clearTimeout(timer); wake?.(); await finished; await pool.end(); } };
}
