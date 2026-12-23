import type { Pool } from 'pg';
import { clearPending, loadPendingRows, savePending, type Pending } from './conversation-pending.js';

/**
 * Which changes may wait together.
 *
 * Each table may have one batch of new rows waiting and one other change waiting.
 * New rows for the same table join the batch. A second other change of the same kind replaces the first.
 * A second other change of a different kind is refused with a plain message, and the first is kept.
 * A change that belongs to no table shares one place, as before.
 * One yes saves everything that is waiting.
 */

export type WaitingRow = { pending: Pending; tableKey: string; threadId?: string };

const rowKinds = new Set<Pending['kind']>(['tracker-batch', 'tracker-commit']);

/** The table a waiting change belongs to, in lower case. Undefined when it belongs to none. */
export function pendingTable(pending: Pending): string | undefined {
  const name = pending.kind === 'tracker-batch' || pending.kind === 'tracker-commit' || pending.kind === 'tracker-revise' || pending.kind === 'tracker-correct' || pending.kind === 'tracker-remove' ? pending.name
    : pending.kind === 'tracker-rename' ? pending.from
      : pending.kind === 'table-undo' ? pending.tableName
        : pending.kind === 'tracker-create' ? pending.contract.name
          : pending.kind === 'table-change' || pending.kind === 'table-field-change' || pending.kind === 'table-setup' ? pending.table
            : undefined;
  return name ? name.toLowerCase() : undefined;
}

export function isRowAdd(pending: Pending): boolean {
  return rowKinds.has(pending.kind);
}

/** Where a change waits. Rows keep the key they already had. */
export function pendingKey(pending: Pending): string {
  if (pending.kind === 'tracker-batch' || pending.kind === 'tracker-commit') return `rows:${pending.trackerId}`;
  const table = pendingTable(pending);
  return table ? `table:${table}` : 'workspace';
}

/** Decide whether `pending` may wait next to what is already waiting. Pure, so it can be tested without a database. */
export function stageDecision(waiting: readonly WaitingRow[], pending: Pending): { allowed: true; replaces: string[]; merged?: Pending } | { allowed: false; waiting: string } {
  const table = pendingTable(pending);
  if (!table) {
    const current = waiting.find(row => row.tableKey === 'workspace' && !pendingTable(row.pending));
    if (current && current.pending.kind !== pending.kind) {
      return { allowed: false, waiting: `Another change is already waiting (${current.pending.kind}). It was kept. Ask yes or no before proposing a different change.` };
    }
    if (current && current.pending.kind === 'reminder-change' && pending.kind === 'reminder-change') {
      const mergedPrefs =
        current.pending.preferencesPatch || pending.preferencesPatch
          ? { ...(current.pending.preferencesPatch ?? {}), ...(pending.preferencesPatch ?? {}) }
          : undefined;
      return {
        allowed: true,
        replaces: [],
        merged: {
          kind: 'reminder-change',
          ...(mergedPrefs ? { preferencesPatch: mergedPrefs } : {}),
          operations: [...current.pending.operations, ...pending.operations],
          summary: [current.pending.summary, pending.summary].filter(Boolean).join(' ')
        }
      };
    }
    return { allowed: true, replaces: [] };
  }
  const sameTable = waiting.filter(row => pendingTable(row.pending) === table);
  if (isRowAdd(pending)) {
    const existingRowBatch = sameTable.find(row => isRowAdd(row.pending));
    if (existingRowBatch) {
      const prevEntries =
        existingRowBatch.pending.kind === 'tracker-batch'
          ? existingRowBatch.pending.entries
          : existingRowBatch.pending.kind === 'tracker-commit'
            ? [{
                values: existingRowBatch.pending.values,
                occurredAt: existingRowBatch.pending.occurredAt,
                timeZone: existingRowBatch.pending.timeZone,
                idempotencyKey: existingRowBatch.pending.idempotencyKey
              }]
            : [];
      const nextEntries =
        pending.kind === 'tracker-batch'
          ? pending.entries
          : pending.kind === 'tracker-commit'
            ? [{
                values: pending.values,
                occurredAt: pending.occurredAt,
                timeZone: pending.timeZone,
                idempotencyKey: pending.idempotencyKey
              }]
            : [];
      const trackerId =
        pending.kind === 'tracker-batch' || pending.kind === 'tracker-commit' ? pending.trackerId : '';
      const name =
        pending.kind === 'tracker-batch' || pending.kind === 'tracker-commit' ? pending.name : table;
      return {
        allowed: true,
        replaces: [],
        merged: {
          kind: 'tracker-batch',
          trackerId,
          name,
          entries: [...prevEntries, ...nextEntries]
        }
      };
    }
    return { allowed: true, replaces: [] };
  }
  const others = sameTable.filter(row => !isRowAdd(row.pending));
  const different = others.find(row => row.pending.kind !== pending.kind);
  if (different) {
    return { allowed: false, waiting: `A different change to this table is already waiting (${different.pending.kind}). It was kept and nothing new was added yet. Reply yes or no on the waiting change first.` };
  }
  return { allowed: true, replaces: others.map(row => row.tableKey).filter(key => key !== pendingKey(pending)) };
}

export async function stageForTable(
  pool: Pool, workspace: string, owner: string, pending: Pending, threadId?: string
): Promise<{ staged: true } | { staged: false; waiting: string }> {
  const waiting = await loadPendingRows(pool, workspace);
  const decision = stageDecision(waiting, pending);
  if (!decision.allowed) return { staged: false, waiting: decision.waiting };
  for (const key of decision.replaces) await clearPending(pool, workspace, key);
  const toSave = 'merged' in decision && decision.merged ? decision.merged : pending;
  await savePending(pool, workspace, owner, toSave, pendingKey(toSave), threadId);
  return { staged: true };
}

/** A change that creates a table. It has to be saved before another change can store a calculation that reads it. */
function createsTable(pending: Pending): boolean {
  return (pending.kind === 'table-setup' && pending.contract !== undefined) || pending.kind === 'tracker-create';
}

/** The order one yes saves in: new tables first, then other changes, then new rows. Each group keeps its own order. */
export function saveOrder<T extends { pending: Pending }>(rows: readonly T[]): T[] {
  const changes = rows.filter(row => !isRowAdd(row.pending));
  return [...changes.filter(row => createsTable(row.pending)), ...changes.filter(row => !createsTable(row.pending)), ...rows.filter(row => isRowAdd(row.pending))];
}
