import type { Pool } from 'pg';
import { foodEntry } from '@life-os/health-contracts';
import type { FoodRepository } from '@life-os/lego-food';

export type FoodVersion = '1.0.0' | '1.1.0';

export function postgresFood(pool: Pool, version: FoodVersion): FoodRepository {
  const findRetry: FoodRepository['findRetry'] = async (workspace, key) => {
    const { rows } = await pool.query('SELECT fingerprint, entry FROM food_entries WHERE workspace=$1 AND retry_key=$2', [workspace, key]);
    const row = rows[0];
    return row && { fingerprint: String(row.fingerprint), entry: foodEntry.parse(row.entry) };
  };

  return {
    findRetry,
    async save(workspace, key, fingerprint, entry) {
      const sql = version === '1.0.0'
        ? 'INSERT INTO food_entries (workspace,retry_key,fingerprint,entry) VALUES ($1,$2,$3,$4)'
        : 'INSERT INTO food_entries (workspace,retry_key,fingerprint,entry,writer_version) VALUES ($1,$2,$3,$4,$5)';
      const values = [workspace, key, fingerprint, JSON.stringify(entry)];
      if (version === '1.1.0') values.push(version);
      const { rowCount } = await pool.query(sql + ' ON CONFLICT (workspace,retry_key) DO NOTHING', values);
      if (rowCount === 1) return entry;
      const existing = await findRetry(workspace, key);
      if (existing?.fingerprint !== fingerprint) throw new Error('idempotency conflict');
      return existing.entry;
    },
    async list(workspace) {
      const { rows } = await pool.query('SELECT entry FROM food_entries WHERE workspace=$1 ORDER BY retry_key', [workspace]);
      return rows.map(row => foodEntry.parse(row.entry));
    }
  };
}
