import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export const memoryKinds = ['preference', 'intent', 'routine', 'limit', 'fact', 'style'] as const;
export type MemoryKind = (typeof memoryKinds)[number];

export type MemoryOp =
  | { op: 'add'; kind: MemoryKind; body: string; why?: string }
  | { op: 'strengthen'; id: string }
  | { op: 'weaken'; id: string }
  | { op: 'archive'; id: string };

export type MemoryItem = {
  id: string;
  kind: MemoryKind;
  body: string;
  why: string;
  strength: number;
  sourceThread: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  lastUsedAt: Date | null;
  archivedAt: Date | null;
};

export type MemoryCounts = { added: number; strengthened: number; weakened: number; archived: number };

type Db = Pool | PoolClient;
type MemoryRow = {
  id: string;
  kind: string;
  body: string;
  why: string;
  strength: number;
  source_thread: string | null;
  created_at: Date | string;
  last_seen_at: Date | string;
  last_used_at: Date | string | null;
  archived_at: Date | string | null;
};

const ACTIVE_CAP = 150;
const LIST_CAP = 200;
const TEXT_CAP = 200;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertBoundOwner(workspace: string, owner: string): { workspace: string; owner: string } {
  if (workspace.length === 0 || owner.length === 0) throw new Error('This read needs the caller owner and workspace');
  return { workspace, owner };
}

function redactCardNumbers(text: string): string {
  return text.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?![ -]?\d)/g, '[removed]');
}

function normalizeBody(body: string): string {
  return body.trim().replace(/\s+/g, ' ').toLowerCase();
}

function isKind(value: string): value is MemoryKind {
  return (memoryKinds as readonly string[]).includes(value);
}

function asUuid(value: string | undefined): string | null {
  if (!value || !uuidPattern.test(value)) return null;
  return value;
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function asDateOrNull(value: Date | string | null): Date | null {
  if (value == null) return null;
  return asDate(value);
}

/** A body that is only a redacted card number is not worth storing. */
function prepareBody(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const redacted = redactCardNumbers(trimmed).trim().slice(0, TEXT_CAP);
  if (!redacted || redacted.replace(/\[removed\]/g, '').trim().length === 0) return null;
  return redacted;
}

function prepareWhy(value: string | undefined): string {
  if (!value) return '';
  return value.trim().slice(0, TEXT_CAP);
}

function mapRow(row: MemoryRow): MemoryItem {
  const kind = isKind(row.kind) ? row.kind : 'fact';
  return {
    id: String(row.id),
    kind,
    body: row.body,
    why: row.why,
    strength: Number(row.strength),
    sourceThread: row.source_thread == null ? null : String(row.source_thread),
    createdAt: asDate(row.created_at),
    lastSeenAt: asDate(row.last_seen_at),
    lastUsedAt: asDateOrNull(row.last_used_at),
    archivedAt: asDateOrNull(row.archived_at)
  };
}

async function readLearn(db: Db, workspace: string, owner: string): Promise<boolean> {
  const { rows } = await db.query<{ learn: boolean }>(
    'SELECT learn FROM user_memory_settings WHERE workspace=$1 AND owner=$2',
    [workspace, owner]
  );
  return rows[0]?.learn ?? true;
}

async function strengthenRow(db: Db, workspace: string, owner: string, id: string): Promise<boolean> {
  const result = await db.query(
    `UPDATE user_memory
     SET strength = LEAST(5, strength + 1), last_seen_at = now()
     WHERE id=$1 AND workspace=$2 AND owner=$3 AND archived_at IS NULL`,
    [id, workspace, owner]
  );
  return (result.rowCount ?? 0) > 0;
}

async function weakenRow(db: Db, workspace: string, owner: string, id: string): Promise<'weakened' | 'archived' | 'miss'> {
  const { rows } = await db.query<{ strength: number }>(
    'SELECT strength FROM user_memory WHERE id=$1 AND workspace=$2 AND owner=$3 AND archived_at IS NULL',
    [id, workspace, owner]
  );
  const row = rows[0];
  if (!row) return 'miss';
  if (Number(row.strength) <= 1) {
    const archived = await db.query(
      'UPDATE user_memory SET archived_at=now() WHERE id=$1 AND workspace=$2 AND owner=$3 AND archived_at IS NULL',
      [id, workspace, owner]
    );
    return (archived.rowCount ?? 0) > 0 ? 'archived' : 'miss';
  }
  const weakened = await db.query(
    'UPDATE user_memory SET strength=strength-1 WHERE id=$1 AND workspace=$2 AND owner=$3 AND archived_at IS NULL',
    [id, workspace, owner]
  );
  return (weakened.rowCount ?? 0) > 0 ? 'weakened' : 'miss';
}

async function archiveRow(db: Db, workspace: string, owner: string, id: string): Promise<boolean> {
  const result = await db.query(
    'UPDATE user_memory SET archived_at=now() WHERE id=$1 AND workspace=$2 AND owner=$3 AND archived_at IS NULL',
    [id, workspace, owner]
  );
  return (result.rowCount ?? 0) > 0;
}

/** Drop the weakest, oldest active rows past the cap. Style and limit stay until nothing else is left. */
async function archiveOverflow(db: Db, workspace: string, owner: string): Promise<number> {
  const result = await db.query(
    `WITH ranked AS (
       SELECT id
       FROM (
         SELECT id,
                row_number() OVER (
                  ORDER BY CASE WHEN kind IN ('style', 'limit') THEN 1 ELSE 0 END,
                           strength,
                           last_seen_at,
                           id
                ) AS pos,
                count(*) OVER () AS total
         FROM user_memory
         WHERE workspace=$1 AND owner=$2 AND archived_at IS NULL
       ) AS ordered
       WHERE total > $3 AND pos <= total - $3
     )
     UPDATE user_memory
     SET archived_at=now()
     WHERE id IN (SELECT id FROM ranked)`,
    [workspace, owner, ACTIVE_CAP]
  );
  return result.rowCount ?? 0;
}

export async function listMemory(
  pool: Pool,
  workspace: string,
  owner: string,
  opts?: { includeArchived?: boolean }
): Promise<MemoryItem[]> {
  const scope = assertBoundOwner(workspace, owner);
  const includeArchived = opts?.includeArchived === true;
  const { rows } = await pool.query<MemoryRow>(
    `SELECT id, kind, body, why, strength, source_thread, created_at, last_seen_at, last_used_at, archived_at
     FROM user_memory
     WHERE workspace=$1 AND owner=$2 AND ($3::boolean OR archived_at IS NULL)
     ORDER BY kind, strength DESC, last_seen_at DESC
     LIMIT $4`,
    [scope.workspace, scope.owner, includeArchived, LIST_CAP]
  );
  return rows.map(mapRow);
}

export async function learnEnabled(pool: Pool, workspace: string, owner: string): Promise<boolean> {
  const scope = assertBoundOwner(workspace, owner);
  return readLearn(pool, scope.workspace, scope.owner);
}

export async function setLearnEnabled(pool: Pool, workspace: string, owner: string, learn: boolean): Promise<void> {
  const scope = assertBoundOwner(workspace, owner);
  await pool.query(
    `INSERT INTO user_memory_settings (workspace, owner, learn)
     VALUES ($1, $2, $3)
     ON CONFLICT (workspace, owner) DO UPDATE SET learn=EXCLUDED.learn`,
    [scope.workspace, scope.owner, learn]
  );
}

export async function applyMemoryOps(
  pool: Pool,
  workspace: string,
  owner: string,
  ops: readonly MemoryOp[],
  sourceThread?: string,
  opts?: { forceAdd?: boolean }
): Promise<MemoryCounts> {
  const scope = assertBoundOwner(workspace, owner);
  const counts: MemoryCounts = { added: 0, strengthened: 0, weakened: 0, archived: 0 };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const learn = await readLearn(client, scope.workspace, scope.owner);
    const allowAdd = learn || opts?.forceAdd === true;
    const thread = asUuid(sourceThread);
    for (const op of ops) {
      if (op.op === 'add') {
        if (!allowAdd || !isKind(op.kind)) continue;
        const body = prepareBody(op.body);
        if (!body) continue;
        const why = prepareWhy(op.why);
        const duplicate = await client.query<{ id: string }>(
          `SELECT id FROM user_memory
           WHERE workspace=$1 AND owner=$2 AND kind=$3 AND archived_at IS NULL
             AND lower(regexp_replace(btrim(body), '[[:space:]]+', ' ', 'g')) = $4
           LIMIT 1`,
          [scope.workspace, scope.owner, op.kind, normalizeBody(body)]
        );
        const existing = duplicate.rows[0];
        if (existing) {
          if (await strengthenRow(client, scope.workspace, scope.owner, existing.id)) counts.strengthened += 1;
          continue;
        }
        await client.query(
          `INSERT INTO user_memory (id, workspace, owner, kind, body, why, strength, source_thread)
           VALUES ($1,$2,$3,$4,$5,$6,2,$7)`,
          [randomUUID(), scope.workspace, scope.owner, op.kind, body, why, thread]
        );
        counts.added += 1;
        continue;
      }
      if (!uuidPattern.test(op.id)) continue;
      if (op.op === 'strengthen') {
        if (await strengthenRow(client, scope.workspace, scope.owner, op.id)) counts.strengthened += 1;
        continue;
      }
      if (op.op === 'weaken') {
        const outcome = await weakenRow(client, scope.workspace, scope.owner, op.id);
        if (outcome === 'weakened') counts.weakened += 1;
        if (outcome === 'archived') counts.archived += 1;
        continue;
      }
      if (await archiveRow(client, scope.workspace, scope.owner, op.id)) counts.archived += 1;
    }
    if (counts.added > 0) counts.archived += await archiveOverflow(client, scope.workspace, scope.owner);
    await client.query('COMMIT');
    return counts;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function rememberItem(
  pool: Pool,
  workspace: string,
  owner: string,
  item: { kind: MemoryKind; body: string; why?: string },
  opts?: { force?: boolean }
): Promise<MemoryCounts> {
  const op: MemoryOp = item.why === undefined
    ? { op: 'add', kind: item.kind, body: item.body }
    : { op: 'add', kind: item.kind, body: item.body, why: item.why };
  if (opts?.force) return applyMemoryOps(pool, workspace, owner, [op], undefined, { forceAdd: true });
  return applyMemoryOps(pool, workspace, owner, [op]);
}

/** Archive active rows whose body matches, ignoring case. Works when the learn switch is off. */
export async function archiveMemoryByBody(pool: Pool, workspace: string, owner: string, body: string): Promise<number> {
  const scope = assertBoundOwner(workspace, owner);
  const prepared = prepareBody(body);
  if (!prepared) return 0;
  const result = await pool.query(
    `UPDATE user_memory
     SET archived_at=now()
     WHERE workspace=$1 AND owner=$2 AND archived_at IS NULL
       AND lower(regexp_replace(btrim(body), '[[:space:]]+', ' ', 'g')) = $3`,
    [scope.workspace, scope.owner, normalizeBody(prepared)]
  );
  return result.rowCount ?? 0;
}

export async function forgetItem(pool: Pool, workspace: string, owner: string, id: string): Promise<MemoryCounts> {
  return applyMemoryOps(pool, workspace, owner, [{ op: 'archive', id }]);
}

export async function forgetAll(pool: Pool, workspace: string, owner: string): Promise<number> {
  const scope = assertBoundOwner(workspace, owner);
  const result = await pool.query(
    'UPDATE user_memory SET archived_at=now() WHERE workspace=$1 AND owner=$2 AND archived_at IS NULL',
    [scope.workspace, scope.owner]
  );
  return result.rowCount ?? 0;
}

export async function updateItem(pool: Pool, workspace: string, owner: string, id: string, body: string): Promise<boolean> {
  const scope = assertBoundOwner(workspace, owner);
  const next = prepareBody(body);
  if (!next || !uuidPattern.test(id)) return false;
  const result = await pool.query(
    `UPDATE user_memory SET body=$4, last_seen_at=now()
     WHERE id=$1 AND workspace=$2 AND owner=$3 AND archived_at IS NULL`,
    [id, scope.workspace, scope.owner, next]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function markMemoryUsed(pool: Pool, workspace: string, owner: string, ids: readonly string[]): Promise<number> {
  const scope = assertBoundOwner(workspace, owner);
  const valid = ids.filter(id => uuidPattern.test(id));
  if (!valid.length) return 0;
  const result = await pool.query(
    `UPDATE user_memory SET last_used_at=now()
     WHERE workspace=$1 AND owner=$2 AND id = ANY($3::uuid[])`,
    [scope.workspace, scope.owner, valid]
  );
  return result.rowCount ?? 0;
}

/** Copy older free-text notes into facts once. Does not delete conversation_notes. Runs even when learning is off. */
export async function copyNotesOnce(pool: Pool, workspace: string, owner: string): Promise<{ copied: number }> {
  const scope = assertBoundOwner(workspace, owner);
  const notes = await pool.query<{ body: string }>(
    'SELECT body FROM conversation_notes WHERE workspace=$1 AND owner=$2 ORDER BY created_at',
    [scope.workspace, scope.owner]
  );
  let copied = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const note of notes.rows) {
      const body = prepareBody(note.body);
      if (!body) continue;
      const existing = await client.query(
        `SELECT 1 FROM user_memory
         WHERE workspace=$1 AND owner=$2 AND kind='fact' AND archived_at IS NULL
           AND lower(regexp_replace(btrim(body), '[[:space:]]+', ' ', 'g')) = $3
         LIMIT 1`,
        [scope.workspace, scope.owner, normalizeBody(body)]
      );
      if (existing.rows[0]) continue;
      await client.query(
        `INSERT INTO user_memory (id, workspace, owner, kind, body, why, strength)
         VALUES ($1,$2,$3,'fact',$4,'Copied from an older note',2)`,
        [randomUUID(), scope.workspace, scope.owner, body]
      );
      copied += 1;
    }
    if (copied > 0) await archiveOverflow(client, scope.workspace, scope.owner);
    await client.query('COMMIT');
    return { copied };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
