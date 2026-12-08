import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { listWeightWindow } from '../../apps/health-web/src/storage.js';
import { decideReleaseHealth } from '../../tooling/release-health.js';

const candidateId = 'candidate-release';
const previousReleaseId = 'previous-release';

describe('release health decision', () => {
  it('keeps the candidate when every HTTP check returns 200', () => {
    const decision = decideReleaseHealth({
      candidateId,
      previousReleaseId,
      checks: [
        { name: 'files', status: 200 },
        { name: 'weight', status: 200 },
        { name: 'model', status: 200 }
      ]
    });
    expect(decision).toEqual({ healthy: true, releaseId: candidateId, failed: [] });
  });

  it('returns the previous release id when a check fails', () => {
    const decision = decideReleaseHealth({
      candidateId,
      previousReleaseId,
      checks: [
        { name: 'files', status: 200 },
        { name: 'weight', status: 500 },
        { name: 'model', status: 200 }
      ]
    });
    expect(decision).toEqual({
      healthy: false,
      releaseId: previousReleaseId,
      failed: ['weight']
    });
  });

  it('returns the previous release id when no check ran', () => {
    const decision = decideReleaseHealth({ candidateId, previousReleaseId, checks: [] });
    expect(decision).toEqual({ healthy: false, releaseId: previousReleaseId, failed: [] });
  });
});

function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

describe('personal weight table shape', () => {
  const password = randomBytes(24).toString('hex');
  let container = '';
  let pool: Pool | undefined;

  beforeAll(async () => {
    const image = docker('image', 'inspect', 'postgres:16-alpine', '--format', '{{.Id}}');
    container = docker('run', '--rm', '--pull=never', '-d', '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, image);
    const port = Number(docker('port', container, '5432/tcp').split(':').at(-1));
    pool = new Pool({
      connectionString: `postgres://postgres:${password}@127.0.0.1:${port}/postgres`,
      connectionTimeoutMillis: 1_000
    });
    let ready = false;
    for (let attempt = 0; attempt < 50 && !ready; attempt += 1) {
      try {
        await pool.query('SELECT 1');
        ready = true;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
    if (!ready) throw new Error('Throwaway Postgres did not become ready');
    await pool.query(`
      CREATE TABLE weight_measurements (
        workspace text NOT NULL,
        retry_key text NOT NULL,
        fingerprint text NOT NULL,
        entry jsonb NOT NULL,
        PRIMARY KEY (workspace, retry_key)
      )
    `);
  }, 90_000);

  afterAll(async () => {
    await pool?.end();
    if (container) docker('stop', container);
  });

  it('reads a weigh-in for a non-null owner when the table has no owner column', async () => {
    if (!pool) throw new Error('Throwaway Postgres is not open');
    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'weight_measurements'
       ORDER BY column_name`
    );
    expect(columns.rows.map(row => row.column_name)).toEqual(['entry', 'fingerprint', 'retry_key', 'workspace']);

    const entry = {
      id: 'weigh-in-1',
      occurredAt: '2026-11-25T04:00:00.000Z',
      timeZone: 'Asia/Kolkata',
      localDate: '2026-11-25',
      weightKg: 82.4,
      idempotencyKey: 'weigh-in-1',
      source: 'synthetic-manual'
    };
    await pool.query(
      `INSERT INTO weight_measurements (workspace, retry_key, fingerprint, entry)
       VALUES ($1, $2, $3, $4::jsonb)`,
      ['home', entry.idempotencyKey, 'fingerprint-1', JSON.stringify(entry)]
    );

    const rows = await listWeightWindow(pool, 'home', 'owner-a', '2026-11-01', '2026-11-26', 'Asia/Kolkata');
    expect(rows).toEqual([{
      localDate: '2026-11-25',
      occurredAt: '2026-11-25T04:00:00.000Z',
      weightKg: 82.4
    }]);
  }, 30_000);
});
