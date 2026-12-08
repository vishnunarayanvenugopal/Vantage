import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Context, ModuleDefinition } from '@life-os/kernel-contracts';
import { moduleManifest } from '@life-os/health-contracts';
import { classify, evolutionContracts, jobSchema, type Job } from './contracts.js';
export function evolutionModule(pool: Pool, owner: (context: Context) => string): ModuleDefinition {
    async function list(workspace: string, username: string, id?: string): Promise<Job[]> {
        const result = await pool.query(`SELECT j.id,j.request,j.kind,COALESCE(e.status,j.initial_status) AS status,COALESCE(e.message,j.initial_message) AS message,e.result,
      EXISTS(SELECT 1 FROM evolution_acks a WHERE a.request_id=j.id AND a.workspace=j.workspace AND a.username=j.username) AS acknowledged
      FROM evolution_requests j
      LEFT JOIN LATERAL (SELECT status,message,result FROM evolution_events WHERE request_id=j.id ORDER BY revision DESC LIMIT 1) e ON true
      WHERE j.workspace=$1 AND j.username=$2 AND ($3::uuid IS NULL OR j.id=$3)
      ORDER BY j.created_at DESC,j.id LIMIT 50`, [workspace, username, id ?? null]);
        return result.rows.map(row => jobSchema.parse({ ...row, status: row.status ?? 'QUEUED', message: row.message ?? 'Queued for trusted processing.', result: row.result ?? null }));
    }
    return {
        manifest: moduleManifest('platform.evolution', Object.keys(evolutionContracts), [], [], ['evolution.requests.own'], ['evolution.requests.own']),
        handlers: {
            async 'evolution.list'(input, context) {
                evolutionContracts['evolution.list'].input.parse(input);
                return list(context.workspaceId, owner(context));
            },
            async 'evolution.get'(input, context) {
                const { id } = evolutionContracts['evolution.get'].input.parse(input);
                return (await list(context.workspaceId, owner(context), id))[0] ?? null;
            },
            async 'evolution.ack'(input, context) {
                const { id } = evolutionContracts['evolution.ack'].input.parse(input);
                const job = (await list(context.workspaceId, owner(context), id))[0];
                if (!job)
                    throw new Error('entry unavailable');
                if (['QUEUED', 'BUILDING', 'VERIFYING'].includes(job.status))
                    throw new Error('revision conflict');
                await pool.query('INSERT INTO evolution_acks(request_id,workspace,username) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [id, context.workspaceId, owner(context)]);
                return { acknowledged: true };
            },
            async 'evolution.request'(input, context) {
                const command = evolutionContracts['evolution.request'].input.parse(input);
                const username = owner(context), workspace = context.workspaceId, classification = classify(command.request);
                const db = await pool.connect();
                let id: string;
                try {
                    await db.query('BEGIN');
                    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['evolution-submit:' + workspace + ':' + username]);
                    const prior = await db.query('SELECT id,request FROM evolution_requests WHERE workspace=$1 AND username=$2 AND retry_key=$3', [workspace, username, command.idempotencyKey]);
                    if (prior.rows[0]) {
                        if (prior.rows[0].request !== command.request)
                            throw new Error('idempotency conflict');
                        id = prior.rows[0].id;
                    }
                    else {
                        const queued = await db.query(`SELECT COUNT(*) AS count FROM evolution_requests j WHERE workspace=$1 AND username=$2
              AND COALESCE((SELECT status FROM evolution_events WHERE request_id=j.id ORDER BY revision DESC LIMIT 1),j.initial_status) IN ('QUEUED','BUILDING','VERIFYING')`, [workspace, username]);
                        if (Number(queued.rows[0].count) >= 2)
                            throw new Error('feature queue full');
                        id = randomUUID();
                        await db.query('INSERT INTO evolution_requests(id,workspace,username,retry_key,request,kind,initial_status,initial_message) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [id, workspace, username, command.idempotencyKey, command.request, classification.kind, classification.status, classification.message]);
                    }
                    await db.query('COMMIT');
                }
                catch (error) {
                    await db.query('ROLLBACK');
                    throw error;
                }
                finally {
                    db.release();
                }
                return (await list(workspace, username, id))[0]!;
            }
        }
    };
}
