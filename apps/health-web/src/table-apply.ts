import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { TableRow } from './table-query.js';

export type RowChangeCounts = { id: string; deleted: number; updated: number; inserted: number };

type StoredRow = {
  id: string;
  workspace: string;
  owner: string;
  writer: string;
  tracker_id: string;
  contract_version: number;
  occurred_at: string;
  time_zone: string;
  values: Record<string, unknown>;
  retry_key: string;
  created_at: string;
};

type UndoBefore = {
  deleted: StoredRow[];
  updated: Array<{ id: string; values: Record<string, unknown> }>;
  inserted: string[];
};

const keepUndo = 20;

function sameValues(left: Record<string, unknown>, right: Record<string, unknown>) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function asIso(value: unknown) {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function storedRow(row: Record<string, unknown>): StoredRow {
  return {
    id: String(row.id),
    workspace: String(row.workspace),
    owner: String(row.owner),
    writer: String(row.writer),
    tracker_id: String(row.tracker_id),
    contract_version: Number(row.contract_version),
    occurred_at: asIso(row.occurred_at),
    time_zone: String(row.time_zone),
    values: asRecord(row.values),
    retry_key: String(row.retry_key),
    created_at: asIso(row.created_at)
  };
}

async function withTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* keep the original error */ }
    throw error;
  } finally {
    client.release();
  }
}

async function trimUndo(client: PoolClient, workspace: string, owner: string, trackerId: string) {
  await client.query(
    `DELETE FROM table_undo WHERE id IN (
       SELECT id FROM table_undo
       WHERE workspace=$1 AND owner=$2 AND tracker_id=$3
       ORDER BY created_at DESC, id DESC
       OFFSET $4
     )`,
    [workspace, owner, trackerId, keepUndo]
  );
}

/** Apply a full-row diff and keep one undo snapshot. */
export async function applyRowChange(
  pool: Pool,
  workspace: string,
  owner: string,
  trackerId: string,
  before: TableRow[],
  after: TableRow[],
  kind: string
): Promise<RowChangeCounts> {
  const beforeById = new Map(before.map(row => [row.id, row]));
  const afterById = new Map(after.map(row => [row.id, row]));
  const deletedIds = [...beforeById.keys()].filter(id => !afterById.has(id));
  const inserted = [...afterById.values()].filter(row => !beforeById.has(row.id));
  const updated = [...afterById.values()].filter(row => {
    const prior = beforeById.get(row.id);
    return prior !== undefined && !sameValues(prior.values, row.values);
  });

  return withTransaction(pool, async client => {
    const prior = await client.query(
      `SELECT id, workspace, owner, writer, tracker_id, contract_version, occurred_at, time_zone, values, retry_key, created_at
       FROM tracker_entries
       WHERE workspace=$1 AND owner=$2 AND id = ANY($3::uuid[])`,
      [workspace, owner, [...deletedIds, ...updated.map(row => row.id)]]
    );
    const stored = new Map(prior.rows.map(row => [String(row.id), storedRow(row)]));
    const deleted = deletedIds.map(id => {
      const row = stored.get(id);
      if (!row) throw new Error('row to delete is missing');
      return row;
    });
    const previous = updated.map(row => {
      const current = stored.get(row.id);
      if (!current) throw new Error('row to update is missing');
      return { id: row.id, values: current.values };
    });

    if (deletedIds.length) {
      await client.query(
        `DELETE FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND id = ANY($3::uuid[])`,
        [workspace, owner, deletedIds]
      );
    }
    for (const row of updated) {
      await client.query(
        `UPDATE tracker_entries SET values=$4::jsonb WHERE id=$1 AND workspace=$2 AND owner=$3`,
        [row.id, workspace, owner, JSON.stringify(row.values)]
      );
    }
    if (inserted.length) {
      const sample = await client.query(
        `SELECT contract_version, time_zone FROM tracker_entries
         WHERE workspace=$1 AND owner=$2 AND (
           tracker_id=$3 OR tracker_id IN (
             SELECT c2.id FROM tracker_contracts c1
             JOIN tracker_contracts c2
               ON c2.workspace = c1.workspace AND c2.owner = c1.owner AND lower(c2.name) = lower(c1.name)
             WHERE c1.id = $3 AND c1.workspace = $1 AND c1.owner = $2
           )
         )
         ORDER BY occurred_at DESC
         LIMIT 1`,
        [workspace, owner, trackerId]
      );
      const template = sample.rows[0] as { contract_version: number; time_zone: string } | undefined;
      const fallback = deleted[0];
      let contractVersion = template?.contract_version ?? fallback?.contract_version;
      let timeZone = template?.time_zone ?? fallback?.time_zone;
      if (contractVersion === undefined || timeZone === undefined) {
        const contractRow = await client.query(
          `SELECT version FROM tracker_contracts WHERE id=$1 AND workspace=$2 AND owner=$3`,
          [trackerId, workspace, owner]
        );
        if (contractRow.rows[0]?.version !== undefined) {
          contractVersion = contractVersion ?? Number(contractRow.rows[0].version);
          timeZone = timeZone ?? 'UTC';
        }
      }
      if (contractVersion === undefined || timeZone === undefined) throw new Error('no existing row to copy');
      for (const row of inserted) {
        await client.query(
          `INSERT INTO tracker_entries(id, workspace, owner, writer, tracker_id, contract_version, occurred_at, time_zone, values, retry_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
          [row.id, workspace, owner, owner, trackerId, contractVersion, row.at, timeZone, JSON.stringify(row.values), randomUUID()]
        );
      }
    }

    const undoId = randomUUID();
    const snapshot: UndoBefore = {
      deleted,
      updated: previous,
      inserted: inserted.map(row => row.id)
    };
    await client.query(
      `INSERT INTO table_undo(id, workspace, owner, tracker_id, kind, before)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [undoId, workspace, owner, trackerId, kind, JSON.stringify(snapshot)]
    );
    await trimUndo(client, workspace, owner, trackerId);
    return { id: undoId, deleted: deleted.length, updated: updated.length, inserted: inserted.length };
  });
}

/** Remember rows just saved so one undo removes that batch. A second save in the same moment joins the same batch. */
export async function rememberInserted(pool: Pool, workspace: string, owner: string, trackerId: string, entryId: string): Promise<{ id: string }> {
  return withTransaction(pool, async client => {
    const found = await client.query(
      `SELECT id, before, created_at FROM table_undo
       WHERE workspace=$1 AND owner=$2 AND tracker_id=$3 AND kind='rows'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [workspace, owner, trackerId]
    );
    const row = found.rows[0] as { id: string; before: UndoBefore; created_at: Date | string } | undefined;
    const age = row ? Date.now() - new Date(row.created_at).getTime() : Number.POSITIVE_INFINITY;
    const inserted = row && Array.isArray(row.before?.inserted) && !row.before.deleted?.length && !row.before.updated?.length
      ? row.before.inserted
      : undefined;
    if (row && inserted && age >= 0 && age < 15_000) {
      await client.query(
        `UPDATE table_undo SET before=$2::jsonb WHERE id=$1 AND workspace=$3 AND owner=$4`,
        [row.id, JSON.stringify({ deleted: [], updated: [], inserted: [...inserted, entryId] }), workspace, owner]
      );
      return { id: row.id };
    }
    const id = randomUUID();
    await client.query(
      `INSERT INTO table_undo(id, workspace, owner, tracker_id, kind, before)
       VALUES ($1,$2,$3,$4,'rows',$5::jsonb)`,
      [id, workspace, owner, trackerId, JSON.stringify({ deleted: [], updated: [], inserted: [entryId] })]
    );
    await trimUndo(client, workspace, owner, trackerId);
    return { id };
  });
}

/** Reverse the newest undo snapshot for one tracker. */
export async function undoLastChange(
  pool: Pool,
  workspace: string,
  owner: string,
  trackerId: string
): Promise<RowChangeCounts> {
  return withTransaction(pool, async client => {
    const found = await client.query(
      `SELECT id, before FROM table_undo
       WHERE workspace=$1 AND owner=$2 AND (
         tracker_id=$3 OR tracker_id IN (
           SELECT c2.id FROM tracker_contracts c1
           JOIN tracker_contracts c2
             ON c2.workspace = c1.workspace AND c2.owner = c1.owner AND lower(c2.name) = lower(c1.name)
           WHERE c1.id = $3 AND c1.workspace = $1 AND c1.owner = $2
         )
       )
       ORDER BY created_at DESC, id DESC
       LIMIT 1
       FOR UPDATE`,
      [workspace, owner, trackerId]
    );
    const row = found.rows[0] as { id: string; before: UndoBefore } | undefined;
    if (!row) throw new Error('nothing to undo');
    const snapshot = row.before;
    for (const deleted of snapshot.deleted) {
      await client.query(
        `INSERT INTO tracker_entries(id, workspace, owner, writer, tracker_id, contract_version, occurred_at, time_zone, values, retry_key, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)`,
        [
          deleted.id, deleted.workspace, deleted.owner, deleted.writer, deleted.tracker_id,
          deleted.contract_version, deleted.occurred_at, deleted.time_zone,
          JSON.stringify(deleted.values), deleted.retry_key, deleted.created_at
        ]
      );
    }
    for (const updated of snapshot.updated) {
      await client.query(
        `UPDATE tracker_entries SET values=$4::jsonb WHERE id=$1 AND workspace=$2 AND owner=$3`,
        [updated.id, workspace, owner, JSON.stringify(updated.values)]
      );
    }
    if (snapshot.inserted.length) {
      await client.query(
        `DELETE FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND id = ANY($3::uuid[])`,
        [workspace, owner, snapshot.inserted]
      );
    }
    await client.query(
      `DELETE FROM table_undo WHERE id=$1 AND workspace=$2 AND owner=$3`,
      [row.id, workspace, owner]
    );
    return {
      id: String(row.id),
      deleted: snapshot.deleted.length,
      updated: snapshot.updated.length,
      inserted: snapshot.inserted.length
    };
  });
}
