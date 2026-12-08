import type { Pool } from 'pg';
import type { WeightRepository } from '@life-os/lego-weight';
import { dateInZone, weightMeasurement } from '@life-os/health-contracts';

type Sql = { text: string; values: unknown[] };

/** Personal databases built before the owner column still answer a weight read. */
function missingOwnerColumn(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const row = error as { code?: unknown; message?: unknown };
  return row.code === '42703' && String(row.message ?? '').includes('owner');
}

async function queryWeight(pool: Pool, owner: string | null, scoped: Sql, open: Sql) {
  if (owner === null) return pool.query(open.text, open.values);
  try {
    return await pool.query(scoped.text, scoped.values);
  } catch (error) {
    if (!missingOwnerColumn(error)) throw error;
    return pool.query(open.text, open.values);
  }
}

export async function listWeightWindow(pool: Pool, workspace: string, owner: string | null, start: string, end: string, timeZone: string) {
  const result = await queryWeight(
    pool,
    owner,
    {
      text: `SELECT entry FROM weight_measurements
       WHERE workspace=$1 AND owner=$2
         AND ((entry->>'occurredAt')::timestamptz AT TIME ZONE $3)::date BETWEEN $4::date AND $5::date
       ORDER BY (entry->>'occurredAt')::timestamptz DESC, retry_key`,
      values: [workspace, owner, timeZone, start, end]
    },
    {
      text: `SELECT entry FROM weight_measurements
       WHERE workspace=$1
         AND ((entry->>'occurredAt')::timestamptz AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date
       ORDER BY (entry->>'occurredAt')::timestamptz DESC, retry_key`,
      values: [workspace, timeZone, start, end]
    }
  );
  return result.rows.map(row => {
    const measurement = weightMeasurement.parse(row.entry);
    return { localDate: dateInZone(measurement.occurredAt, timeZone), occurredAt: measurement.occurredAt, weightKg: measurement.weightKg };
  });
}

export function postgresWeight(pool: Pool): WeightRepository {
  const findRetry: WeightRepository['findRetry'] = async (workspace, owner, key) => {
    const result = await queryWeight(
      pool,
      owner,
      {
        text: 'SELECT fingerprint, entry FROM weight_measurements WHERE workspace=$1 AND owner=$2 AND retry_key=$3',
        values: [workspace, owner, key]
      },
      {
        text: 'SELECT fingerprint, entry FROM weight_measurements WHERE workspace=$1 AND retry_key=$2',
        values: [workspace, key]
      }
    );
    const row = result.rows[0];
    return row && { fingerprint: String(row.fingerprint), entry: weightMeasurement.parse(row.entry) };
  };
  return {
    findRetry,
    async save(workspace, owner, key, fingerprint, entry) {
      const result = owner === null
        ? await pool.query(
          'INSERT INTO weight_measurements (workspace,retry_key,fingerprint,entry) VALUES ($1,$2,$3,$4) ON CONFLICT (workspace,retry_key) DO NOTHING',
          [workspace, key, fingerprint, JSON.stringify(entry)]
        )
        : await pool.query(
          'INSERT INTO weight_measurements (workspace,owner,retry_key,fingerprint,entry) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (workspace,retry_key) DO NOTHING',
          [workspace, owner, key, fingerprint, JSON.stringify(entry)]
        );
      if (result.rowCount === 1) return entry;
      const stored = await findRetry(workspace, owner, key);
      if (stored?.fingerprint !== fingerprint) throw new Error('idempotency conflict');
      return stored.entry;
    },
    async list(workspace, owner) {
      const result = await queryWeight(
        pool,
        owner,
        {
          text: 'SELECT entry FROM weight_measurements WHERE workspace=$1 AND owner=$2 ORDER BY retry_key',
          values: [workspace, owner]
        },
        {
          text: 'SELECT entry FROM weight_measurements WHERE workspace=$1 ORDER BY retry_key',
          values: [workspace]
        }
      );
      return result.rows.map(row => weightMeasurement.parse(row.entry));
    }
  };
}
