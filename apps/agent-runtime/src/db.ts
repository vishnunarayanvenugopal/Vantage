import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';

export function docker(...args: string[]): string {
  return execFileSync('docker', args, { timeout: 30_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export interface Ar1aDatabase {
  id: string;
  image: string;
  port: number;
  ownerUrl: string;
  webUrl: string;
  workerUrl: string;
  finalizerUrl: string;
  close(): Promise<void>;
}

// Disposable database for AR1A verification. The schema is applied only to this
// throwaway container. It is never a working or production database.
export interface Ar1aDatabaseOptions {
  includePhase2?: boolean;
}

export async function startAr1aDatabase(options: Ar1aDatabaseOptions = {}): Promise<Ar1aDatabase> {
  const password = randomBytes(18).toString('hex');
  const webPassword = randomBytes(18).toString('hex');
  const workerPassword = randomBytes(18).toString('hex');
  const finalizerPassword = randomBytes(18).toString('hex');
  const image = 'postgres:16-alpine';
  const id = docker(
    'run',
    '--rm',
    '-d',
    '-e',
    `POSTGRES_PASSWORD=${password}`,
    '-p',
    '127.0.0.1::5432',
    image
  );
  const port = Number(docker('port', id, '5432/tcp').split(':').pop());
  const ownerUrl = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  const webUrl = `postgres://agent_runtime_web:${webPassword}@127.0.0.1:${port}/postgres`;
  const workerUrl = `postgres://agent_runtime_worker:${workerPassword}@127.0.0.1:${port}/postgres`;
  const finalizerUrl = `postgres://agent_runtime_finalizer:${finalizerPassword}@127.0.0.1:${port}/postgres`;
  const owner = new Pool({ connectionString: ownerUrl, max: 1 });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 40 && !ready; attempt += 1) {
      try {
        await owner.query('SELECT 1');
        ready = true;
      } catch {
        await delay(250);
      }
    }
    if (!ready) throw new Error('disposable postgres did not become ready');
    await owner.query(`CREATE ROLE agent_runtime_web LOGIN PASSWORD '${webPassword}'`);
    await owner.query(`CREATE ROLE agent_runtime_worker LOGIN PASSWORD '${workerPassword}'`);
    await owner.query(`CREATE ROLE agent_runtime_finalizer LOGIN PASSWORD '${finalizerPassword}'`);
    const schema = readFileSync('governance/phase-ar1a/agent-runtime.sql', 'utf8');
    await owner.query(schema);

    // Web/request authority: create jobs and cancellation intents. It has no
    // generic status-update authority on agent_jobs. The RECEIVED -> QUEUED
    // acceptance is the narrow SECURITY DEFINER function ar1a_accept_request().
    await owner.query('GRANT SELECT, INSERT ON agent_jobs TO agent_runtime_web');
    await owner.query('GRANT SELECT, INSERT ON agent_events TO agent_runtime_web');
    await owner.query('GRANT SELECT, INSERT ON agent_cancellations TO agent_runtime_web');
    await owner.query('GRANT SELECT ON agent_artifacts TO agent_runtime_web');
    await owner.query('GRANT SELECT ON agent_steps TO agent_runtime_web');
    await owner.query('GRANT SELECT ON agent_runtime_slot TO agent_runtime_web');
    await owner.query('GRANT USAGE ON SEQUENCE agent_events_revision_seq TO agent_runtime_web');
    await owner.query('GRANT EXECUTE ON FUNCTION ar1a_accept_request(uuid) TO agent_runtime_web');
    await owner.query('GRANT EXECUTE ON FUNCTION ar1a_classify_request(uuid, text, text) TO agent_runtime_web');

    // Worker authority: intermediate transitions and artifact persistence. The
    // REVIEW_READY trigger still rejects any attempt to reach REVIEW_READY.
    await owner.query('GRANT SELECT, UPDATE ON agent_jobs TO agent_runtime_worker');
    await owner.query('GRANT SELECT, INSERT ON agent_events TO agent_runtime_worker');
    await owner.query('GRANT SELECT, INSERT ON agent_steps TO agent_runtime_worker');
    await owner.query('GRANT SELECT ON agent_cancellations TO agent_runtime_worker');
    await owner.query('GRANT SELECT, INSERT ON agent_artifacts TO agent_runtime_worker');
    await owner.query('GRANT SELECT, UPDATE ON agent_runtime_slot TO agent_runtime_worker');
    await owner.query('GRANT USAGE ON SEQUENCE agent_events_revision_seq TO agent_runtime_worker');
    await owner.query('GRANT USAGE ON SEQUENCE agent_steps_revision_seq TO agent_runtime_worker');

    // Finalizer authority: the dedicated REVIEW_READY transition only. The
    // finalizer guard trigger rejects any other state change.
    await owner.query('GRANT SELECT, UPDATE ON agent_jobs TO agent_runtime_finalizer');
    await owner.query('GRANT SELECT, INSERT ON agent_events TO agent_runtime_finalizer');
    await owner.query('GRANT SELECT ON agent_artifacts TO agent_runtime_finalizer');
    await owner.query('GRANT SELECT ON agent_steps TO agent_runtime_finalizer');
    await owner.query('GRANT USAGE ON SEQUENCE agent_events_revision_seq TO agent_runtime_finalizer');

    if (options.includePhase2) {
      const phase2 = readFileSync('governance/phase-2/phase2.sql', 'utf8');
      await owner.query(phase2);
      // The web role creates the Phase 2 task binding. The worker reads it to
      // produce the candidate. The finalizer reads it to verify the binding.
      await owner.query('GRANT SELECT, INSERT ON phase2_tasks TO agent_runtime_web');
      await owner.query('GRANT SELECT ON phase2_tasks TO agent_runtime_worker');
      await owner.query('GRANT SELECT ON phase2_tasks TO agent_runtime_finalizer');
    }

    return {
      id,
      image,
      port,
      ownerUrl,
      webUrl,
      workerUrl,
      finalizerUrl,
      async close() {
        await owner.end().catch(() => undefined);
        docker('rm', '-f', id);
      }
    };
  } catch (error) {
    await owner.end().catch(() => undefined);
    docker('rm', '-f', id);
    throw error;
  }
}
