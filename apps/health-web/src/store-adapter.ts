import { randomUUID } from 'node:crypto';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import type { Context } from '@life-os/kernel-contracts';
import type { createRouter } from '@life-os/kernel-router';
import { contracts } from '@life-os/health-contracts/current';
import { financeContracts } from '../../finance/src/contracts.js';
import type { Pool } from 'pg';
import type { PageSpec } from './page-spec.js';
import { datasetConfigs, datasetFields, poolStore, readFlat } from './datasets.js';
import { readFileRecords } from './file-store.js';

type AdaptiveContracts = typeof contracts & typeof financeContracts;
type Router = ReturnType<typeof createRouter<AdaptiveContracts>>;
type Day = { localDate: string; timeZone: string };
type ReaderOptions = { registered?: boolean; pool?: Pool; workspace?: string; owner?: string };

export type PageReader = {
  router: Router;
  pool?: Pool;
  day: Day;
  options?: ReaderOptions;
  query: PageSpec['queries'][number];
  context: Context;
};

export async function listDatasets(): Promise<string[]> {
  return datasetConfigs
    .map(config => config.id)
    .filter(id => {
      const fields = datasetFields(id);
      return fields != null && typeof fields === 'object';
    });
}

function assertBoundOwner(workspace: unknown, owner: unknown): { workspace: string; owner: string } {
  if (typeof workspace !== 'string' || workspace.length === 0 || typeof owner !== 'string' || owner.length === 0) {
    throw new Error('This read needs the caller owner and workspace');
  }
  return { workspace, owner };
}

/** Workspace is required. A missing owner is left unbound; null or blank is refused before any query. */
function assertCaller(workspace: unknown, owner: unknown): { workspace: string; owner: string | undefined } {
  if (owner === undefined) {
    if (typeof workspace !== 'string' || workspace.length === 0) {
      throw new Error('This read needs the caller owner and workspace');
    }
    return { workspace, owner: undefined };
  }
  return assertBoundOwner(workspace, owner);
}

function callerScope(options: ReaderOptions | undefined): { workspace: string; owner: string } {
  return assertBoundOwner(options?.workspace, options?.owner);
}

export async function readDaily({ router, day, query, context }: PageReader) {
  const days = query.params.days ?? 7;
  const rows = await Promise.all(Array.from({ length: days }, async (_, index) => {
    const localDate = shiftDate(day.localDate, index - days + 1);
    const summary = await router.call('dashboard.current-summary', { ...day, localDate }, context);
    return { localDate, energyKcal: summary.nutrition.nutrients?.energyKcal ?? null,
      proteinG: summary.nutrition.nutrients?.proteinG ?? null,
      fatG: summary.nutrition.nutrients?.fatG ?? null, carbsG: summary.nutrition.nutrients?.carbsG ?? null,
      meals: summary.nutrition.entryCount,
      weight7Kg: summary.weight7.averageKg, weight28Kg: summary.weight28.averageKg };
  }));
  return { id: query.id, source: query.source, rows, meta: { days, timeZone: day.timeZone, ownerScoped: true } };
}

async function trackerRows(options: ReaderOptions | undefined, name: string, since: string) {
  if (!options?.pool || !options.workspace || !options.owner) return undefined;
  const trackers = await selectTrackers(options.pool, options.workspace, options.owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === name.toLowerCase());
  if (!tracker) return undefined;
  const entries = await selectTrackerEntries(options.pool, options.workspace, options.owner, tracker.name, since, 2000);
  return entries.map(entry => ({
    localDate: dateInZone(new Date(entry.occurredAt).toISOString(), entry.timeZone),
    ...(entry.values as Record<string, unknown>)
  })) as Array<Record<string, unknown>>;
}

export async function readWeightAverage({ router, day, query, context, options }: PageReader) {
  const days = query.params.days ?? 7;
  const start = shiftDate(day.localDate, 1 - days);
  const saved = await trackerRows(options, 'Weight', `${shiftDate(start, -6)}T00:00:00.000Z`);
  if (saved) {
    const weights = saved.flatMap(row => typeof row.weight === 'number' ? [{ day: String(row.on_date ?? row.localDate), weight: row.weight }] : []);
    const rows = Array.from({ length: days }, (_, index) => {
      const localDate = shiftDate(day.localDate, index - days + 1);
      const windowStart = shiftDate(localDate, -6);
      const seen = weights.filter(item => item.day >= windowStart && item.day <= localDate);
      if (!seen.length) return undefined;
      const averageKg = seen.reduce((sum, item) => sum + item.weight, 0) / seen.length;
      return { localDate, averageKg, observedDays: seen.length };
    }).filter(row => row !== undefined);
    return { id: query.id, source: query.source, rows, meta: { days, timeZone: day.timeZone, ownerScoped: true } };
  }
  const rows = await Promise.all(Array.from({ length: days }, async (_, index) => {
    const localDate = shiftDate(day.localDate, index - days + 1);
    const summary = await router.call('dashboard.current-summary', { ...day, localDate }, context);
    return { localDate, averageKg: summary.weight7.averageKg, observedDays: summary.weight7.observedDays };
  }));
  return { id: query.id, source: query.source, rows, meta: { days, timeZone: day.timeZone, ownerScoped: true } };
}

export async function readFoodItems({ router, day, query, context, options }: PageReader) {
  const days = query.params.days ?? 1;
  const start = shiftDate(day.localDate, 1 - days);
  const saved = await trackerRows(options, 'Meals', `${start}T00:00:00.000Z`);
  if (saved) {
    const rows = saved
      .filter(row => String(row.localDate) >= start && String(row.localDate) <= day.localDate)
      .map(row => {
        const item: Record<string, unknown> = { localDate: row.localDate, name: row.name, amount: row.amount };
        if (typeof row.energy_kcal === 'number') item.energyKcal = row.energy_kcal;
        return item;
      });
    return { id: query.id, source: query.source, rows, meta: { days, timeZone: day.timeZone, ownerScoped: true } };
  }
  const rows = [];
  for (let index = 0; index < days; index += 1) {
    const localDate = shiftDate(day.localDate, index - days + 1);
    const entries = await router.call('food.list', { localDate, timeZone: day.timeZone }, context);
    for (const entry of entries) {
      const nutrients = entry.snapshot.nutrients;
      rows.push({
        id: entry.id, localDate, name: entry.snapshot.reference.name, amount: entry.snapshot.quantity.amount,
        energyKcal: nutrients.energyKcal, proteinG: nutrients.proteinG, fatG: nutrients.fatG, carbsG: nutrients.carbsG
      });
    }
  }
  return { id: query.id, source: query.source, rows, meta: { days, timeZone: day.timeZone, ownerScoped: true } };
}

export async function readTableQuery({ day, options, query }: PageReader) {
  const { workspace, owner } = callerScope(options);
  if (!options?.pool || !query.params.name || !query.params.request) throw new Error('A table chart needs the table and the read');
  const trackers = await selectTrackers(options.pool, workspace, owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === query.params.name!.toLowerCase());
  if (!tracker) return { id: query.id, source: query.source, rows: [] as Array<Record<string, unknown>>, meta: { ownerScoped: true } };
  const { trackerContract } = await import('./trackers.js');
  const { runTableQuery, tableQueryRequest } = await import('./table-query.js');
  const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
  const asked = JSON.parse(query.params.request) as Record<string, unknown>;
  const days = query.params.days;
  const windowed = asked.from == null && asked.to == null && typeof days === 'number'
    ? { ...asked, from: shiftDate(day.localDate, 1 - days), to: day.localDate }
    : asked;
  const request = tableQueryRequest.parse({ ...windowed, table: tracker.name });
  const stored = await selectTrackerEntries(options.pool, workspace, owner, tracker.name, '1970-01-01T00:00:00.000Z', 500);
  const rows = stored.map(entry => ({
    id: entry.id,
    at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
    timeZone: entry.timeZone,
    values: entry.values
  }));
  const result = runTableQuery(contract, rows, request);
  const { flattenRows } = await import('./chart-window.js');
  const detail = flattenRows(rows, contract.fields, contract.timeField, row => {
    const raw = row.values?.[contract.timeField];
    return typeof raw === 'string' ? raw.slice(0, 10) : '';
  }, { from: request.from, to: request.to });
  return {
    id: query.id, source: query.source, rows: result.rows,
    meta: {
      ownerScoped: true, total: result.total, entries: detail.entries, labels: detail.labels,
      ...(request.from ? { from: request.from } : {}),
      ...(request.to ? { to: request.to } : {})
    }
  };
}

export async function readTracker({ day, options, query }: PageReader) {
  const { workspace, owner } = callerScope(options);
  if (!options?.pool || !query.params.name) throw new Error('A tracker chart needs the tracker name');
  const days = query.params.days ?? 28;
  const trackers = await selectTrackers(options.pool, workspace, owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === query.params.name!.toLowerCase());
  const since = `${shiftDate(day.localDate, 1 - days)}T00:00:00.000Z`;
  const entries = tracker ? await selectTrackerEntries(options.pool, workspace, owner, tracker.name, since, 200) : [];
  // The caller names the number field. It is returned under its own name and as `value`.
  const named = query.params.field;
  const rows = entries.map(entry => {
    const row: Record<string, unknown> = {
      localDate: dateInZone(new Date(entry.occurredAt).toISOString(), entry.timeZone),
      ...entry.values
    };
    const number = named ? entry.values[named] : undefined;
    if (typeof number === 'number' && Number.isFinite(number)) row.value = number;
    return row;
  });
  return { id: query.id, source: query.source, rows, meta: { days, tracker: query.params.name, ownerScoped: true } };
}

export async function readGoals({ router, query, context }: PageReader) {
  const goals = await router.call('goals.get', {}, context);
  const rows = goals ? [goals] : [];
  return { id: query.id, source: query.source, rows, meta: { ownerScoped: true } };
}

export async function readOwnerFoods({ options, query }: PageReader) {
  const { workspace } = callerScope(options);
  if (!options?.pool) throw new Error('Stored foods need the owner database');
  const { rows: stored } = await options.pool.query(
    `SELECT name, unit, basis_amount, energy_kcal, protein_g, fat_g, carbs_g FROM owner_foods WHERE workspace=$1 ORDER BY name LIMIT 100`,
    [workspace]
  );
  const rows = stored.map(row => ({
    name: row.name, unit: row.unit, basisAmount: Number(row.basis_amount),
    energyKcal: Number(row.energy_kcal), proteinG: Number(row.protein_g), fatG: Number(row.fat_g), carbsG: Number(row.carbs_g)
  }));
  return { id: query.id, source: query.source, rows, meta: { ownerScoped: true } };
}

export async function readWeightReadings({ day, options, query }: PageReader) {
  const { workspace, owner } = callerScope(options);
  const days = query.params.days ?? 28;
  const start = shiftDate(day.localDate, 1 - days);
  const saved = await trackerRows(options, 'Weight', `${start}T00:00:00.000Z`);
  if (saved) {
    const rows = saved
      .filter(row => typeof row.weight === 'number' && String(row.localDate) >= start && String(row.localDate) <= day.localDate)
      .map(row => ({ localDate: String(row.localDate), weightKg: row.weight as number }))
      .sort((left, right) => left.localDate.localeCompare(right.localDate));
    return { id: query.id, source: query.source, rows, meta: { days, timeZone: day.timeZone, ownerScoped: true } };
  }
  const { listWeightWindow } = await import('./storage.js');
  if (!options?.pool) throw new Error('Weight readings need the owner database');
  const rows = (await listWeightWindow(options.pool, workspace, owner, start, day.localDate, day.timeZone))
    .map(row => ({ localDate: row.localDate, weightKg: row.weightKg }))
    .sort((left, right) => left.localDate.localeCompare(right.localDate));
  return { id: query.id, source: query.source, rows, meta: { days, timeZone: day.timeZone, ownerScoped: true } };
}

export async function readRawWeight({ router, day, query, context, options }: PageReader) {
  const days = query.params.days ?? 7;
  const start = shiftDate(day.localDate, 1 - days);
  const saved = await trackerRows(options, 'Weight', `${start}T00:00:00.000Z`);
  if (saved) {
    const rows = saved
      .filter(row => typeof row.weight === 'number' && String(row.localDate) >= start && String(row.localDate) <= day.localDate)
      .map(row => ({ localDate: String(row.localDate), weightKg: row.weight as number, observed: true }));
    return { id: query.id, source: query.source, rows, meta: { unit: 'kg', timeZone: day.timeZone, ownerScoped: true } };
  }
  const rows = await router.call('weight.daily-observations', { localDate: day.localDate, timeZone: day.timeZone, days }, context);
  return { id: query.id, source: query.source, rows, meta: { unit: 'kg', timeZone: day.timeZone, ownerScoped: true } };
}

export function readFileRecordsSource({ options, query }: PageReader) {
  const { workspace } = callerScope(options);
  const rows = readFileRecords(workspace);
  return { id: query.id, source: query.source, rows, meta: { ownerScoped: true, store: 'file' } };
}

export async function readMeasures({ options, query }: PageReader) {
  const { workspace } = callerScope(options);
  if (!options?.pool) throw new Error('This dataset needs the owner database');
  const rows = await readFlat(poolStore(options.pool), workspace, query.source) ?? [];
  return { id: query.id, source: query.source, rows, meta: { ownerScoped: true } };
}

export async function readSpend({ router, day, query, context }: PageReader) {
  const month = query.params.month ?? day.localDate.slice(0, 7);
  const summary = await router.call('finance.spend.summary', { month, timeZone: day.timeZone }, context);
  const rows = summary.categoriesByCurrency.flatMap(group => group.categories.map(category => ({
    month, category: category.category, currency: group.currency, minorUnits: category.minorUnits, share: category.share
  })));
  return { id: query.id, source: query.source, rows, meta: { month, timeZone: day.timeZone, ownerScoped: true,
    sourceRevision: summary.sourceRevision, trace: summary.trace } };
}

export async function listConversationNotes(pool: Pool, workspace: string, owner: string) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    'SELECT id, body FROM conversation_notes WHERE workspace=$1 AND owner=$2 ORDER BY created_at DESC LIMIT 30',
    [scope.workspace, scope.owner]
  );
  return rows as Array<{ id: string; body: string }>;
}

export async function insertConversationNote(pool: Pool, workspace: string, owner: string, body: string) {
  const scope = assertBoundOwner(workspace, owner);
  const same = await pool.query(
    'SELECT id FROM conversation_notes WHERE workspace=$1 AND owner=$2 AND lower(body)=lower($3) LIMIT 1',
    [scope.workspace, scope.owner, body]
  );
  if (same.rows[0]) return String(same.rows[0].id);
  const id = randomUUID();
  await pool.query(
    'INSERT INTO conversation_notes(id, workspace, owner, body) VALUES ($1,$2,$3,$4)',
    [id, scope.workspace, scope.owner, body]
  );
  return id;
}

export async function listConversationTurns(pool: Pool, workspace: string, owner: string, limit: number, threadId?: string) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT role, body, created_at FROM conversation_turns
     WHERE workspace=$1 AND owner=$2 AND ($4::uuid IS NULL OR thread_id=$4::uuid)
     ORDER BY id DESC LIMIT $3`,
    [scope.workspace, scope.owner, limit, threadId ?? null]
  );
  return rows as Array<{ role: 'user' | 'assistant'; body: string; created_at: Date }>;
}

export async function listConversationTurnPage(pool: Pool, workspace: string, owner: string, limit: number, before: number | null, threadId?: string) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT id, role, body, created_at, detail
     FROM conversation_turns
     WHERE workspace=$1 AND owner=$2 AND ($3::bigint IS NULL OR id < $3::bigint)
       AND ($5::uuid IS NULL OR thread_id=$5::uuid)
     ORDER BY id DESC
     LIMIT $4`,
    [scope.workspace, scope.owner, before, limit, threadId ?? null]
  );
  return rows.reverse().map(row => ({
    id: Number(row.id),
    role: row.role as 'user' | 'assistant',
    body: String(row.body),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(String(row.created_at)).toISOString(),
    detail: row.detail ?? null
  }));
}

export async function insertConversationTurn(
  pool: Pool, workspace: string, owner: string, role: 'user' | 'assistant', body: string, detail?: object, threadId?: string
) {
  const scope = assertBoundOwner(workspace, owner);
  await pool.query(
    'INSERT INTO conversation_turns(workspace, owner, role, body, detail, thread_id) VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
    [scope.workspace, scope.owner, role, body, detail === undefined ? null : JSON.stringify(detail), threadId ?? null]
  );
}

function conversationThreadView(row: {
  id: unknown;
  title: unknown;
  summary: unknown;
  pinned: unknown;
  archived_at: unknown;
  updated_at: unknown;
}) {
  const archived = row.archived_at;
  const updated = row.updated_at;
  return {
    id: String(row.id),
    title: String(row.title),
    summary: row.summary == null ? '' : String(row.summary),
    pinned: row.pinned === true,
    archivedAt: archived == null ? null : archived instanceof Date ? archived.toISOString() : new Date(String(archived)).toISOString(),
    updatedAt: updated instanceof Date ? updated.toISOString() : new Date(String(updated)).toISOString()
  };
}

function headingFromMessage(message: string) {
  const words = message.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 10);
  return words.join(' ').slice(0, 60).trim();
}

export async function createConversationThread(pool: Pool, workspace: string, owner: string) {
  const scope = assertBoundOwner(workspace, owner);
  const id = randomUUID();
  const { rows } = await pool.query(
    `INSERT INTO conversation_threads(id, workspace, owner, title)
     VALUES ($1,$2,$3,$4)
     RETURNING id, title, summary, pinned, archived_at, updated_at`,
    [id, scope.workspace, scope.owner, 'New chat']
  );
  const row = rows[0];
  if (!row) throw new Error('chat thread was not created');
  return conversationThreadView(row);
}

export async function listConversationThreads(pool: Pool, workspace: string, owner: string, archived: boolean) {
  const scope = assertBoundOwner(workspace, owner);
  const loose = await pool.query(
    'SELECT 1 FROM conversation_turns WHERE workspace=$1 AND owner=$2 AND thread_id IS NULL LIMIT 1',
    [scope.workspace, scope.owner]
  );
  if ((loose.rowCount ?? 0) > 0) {
    const id = randomUUID();
    await pool.query(
      'INSERT INTO conversation_threads(id, workspace, owner, title, updated_at) VALUES ($1,$2,$3,$4, now() - interval \'1 second\')',
      [id, scope.workspace, scope.owner, 'Earlier']
    );
    await pool.query(
      'UPDATE conversation_turns SET thread_id=$3 WHERE workspace=$1 AND owner=$2 AND thread_id IS NULL',
      [scope.workspace, scope.owner, id]
    );
  }
  if (!archived) {
    const empty = await pool.query(
      `SELECT t.id, t.updated_at FROM conversation_threads t
       WHERE t.workspace=$1 AND t.owner=$2 AND t.archived_at IS NULL AND t.pinned = false
         AND t.title = 'New chat' AND t.title_by = 'first-message'
         AND NOT EXISTS (SELECT 1 FROM conversation_turns e WHERE e.thread_id = t.id)
       ORDER BY t.updated_at DESC`,
      [scope.workspace, scope.owner]
    );
    const extra = empty.rows.slice(1).map(row => String(row.id));
    if (extra.length) {
      await pool.query(
        'DELETE FROM conversation_pending WHERE workspace=$1 AND owner=$2 AND thread_id = ANY($3::uuid[])',
        [scope.workspace, scope.owner, extra]
      );
      await pool.query(
        'DELETE FROM conversation_threads WHERE workspace=$1 AND owner=$2 AND id = ANY($3::uuid[])',
        [scope.workspace, scope.owner, extra]
      );
    }
  }
  const { rows } = await pool.query(
    `SELECT id, title, summary, pinned, archived_at, updated_at
     FROM conversation_threads
     WHERE workspace=$1 AND owner=$2
       AND (($3::boolean AND archived_at IS NOT NULL) OR (NOT $3::boolean AND archived_at IS NULL))
     ORDER BY pinned DESC, updated_at DESC
     LIMIT 40`,
    [scope.workspace, scope.owner, archived]
  );
  return rows.map(row => conversationThreadView(row));
}

export async function conversationThreadOwned(pool: Pool, workspace: string, owner: string, threadId: string) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    'SELECT 1 FROM conversation_threads WHERE id=$1 AND workspace=$2 AND owner=$3',
    [threadId, scope.workspace, scope.owner]
  );
  return (rows.length ?? 0) > 0;
}

export async function setThreadHeading(
  pool: Pool,
  workspace: string,
  owner: string,
  threadId: string,
  heading: string,
  summary: string,
  titleLocked: boolean
) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `UPDATE conversation_threads
     SET updated_at=now(),
         summary=left(btrim($5), 140),
         title=CASE
           WHEN $6::boolean OR btrim($4) = '' THEN title
           ELSE left(btrim($4), 60)
         END,
         title_by=CASE
           WHEN $6::boolean OR btrim($4) = '' THEN title_by
           ELSE 'model'
         END
     WHERE id=$3 AND workspace=$1 AND owner=$2
       AND (title_by <> 'person' OR $6::boolean)
     RETURNING id, title, summary`,
    [scope.workspace, scope.owner, threadId, heading, summary, titleLocked]
  );
  const row = rows[0];
  if (!row) return undefined;
  return {
    id: String(row.id),
    title: String(row.title),
    summary: row.summary == null ? '' : String(row.summary)
  };
}

export async function noteConversationThread(pool: Pool, workspace: string, owner: string, threadId: string, message: string) {
  const scope = assertBoundOwner(workspace, owner);
  const title = headingFromMessage(message);
  await pool.query(
    `UPDATE conversation_threads
     SET updated_at=now(),
         title=CASE
           WHEN title_by NOT IN ('person', 'model') AND title='New chat' AND $4 <> '' THEN $4
           ELSE title
         END,
         title_by=CASE
           WHEN title_by NOT IN ('person', 'model') AND title='New chat' AND $4 <> '' THEN 'first-message'
           ELSE title_by
         END
     WHERE id=$3 AND workspace=$1 AND owner=$2`,
    [scope.workspace, scope.owner, threadId, title]
  );
}

export async function patchConversationThread(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string,
  patch: { title?: string; pinned?: boolean; archived?: boolean }
) {
  const scope = assertBoundOwner(workspace, owner);
  const sets = ['updated_at=now()'];
  const params: unknown[] = [scope.workspace, scope.owner, id];
  let touched = false;
  if (patch.title !== undefined) {
    const title = patch.title.trim();
    if (title.length < 1 || title.length > 60) throw new Error('invalid thread title');
    params.push(title);
    sets.push(`title=$${params.length}`, `title_by='person'`);
    touched = true;
  }
  if (patch.pinned !== undefined) {
    params.push(patch.pinned);
    sets.push(`pinned=$${params.length}`);
    touched = true;
  }
  if (patch.archived === true) {
    sets.push('archived_at=COALESCE(archived_at, now())');
    touched = true;
  } else if (patch.archived === false) {
    sets.push('archived_at=NULL');
    touched = true;
  }
  const returning = 'RETURNING id, title, summary, pinned, archived_at, updated_at';
  const { rows } = touched
    ? await pool.query(
      `UPDATE conversation_threads SET ${sets.join(', ')} WHERE id=$3 AND workspace=$1 AND owner=$2 ${returning}`,
      params
    )
    : await pool.query(
      `SELECT id, title, summary, pinned, archived_at, updated_at FROM conversation_threads WHERE id=$3 AND workspace=$1 AND owner=$2`,
      params
    );
  const row = rows[0];
  return row ? conversationThreadView(row) : undefined;
}

export async function deleteConversationThread(pool: Pool, workspace: string, owner: string, id: string) {
  const scope = assertBoundOwner(workspace, owner);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const owned = await client.query(
      'SELECT 1 FROM conversation_threads WHERE id=$1 AND workspace=$2 AND owner=$3',
      [id, scope.workspace, scope.owner]
    );
    if ((owned.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      'DELETE FROM conversation_pending WHERE workspace=$1 AND owner=$2 AND thread_id=$3',
      [scope.workspace, scope.owner, id]
    );
    await client.query(
      'DELETE FROM conversation_turns WHERE workspace=$1 AND owner=$2 AND thread_id=$3',
      [scope.workspace, scope.owner, id]
    );
    await client.query(
      'DELETE FROM conversation_exchanges WHERE workspace=$1 AND owner=$2 AND thread_id=$3',
      [scope.workspace, scope.owner, id]
    );
    const removed = await client.query(
      'DELETE FROM conversation_threads WHERE id=$1 AND workspace=$2 AND owner=$3',
      [id, scope.workspace, scope.owner]
    );
    await client.query('COMMIT');
    return (removed.rowCount ?? 0) > 0;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export const conversationSignalKinds = ['thumb-up', 'thumb-down', 'retry', 'copy', 'saved', 'cancelled', 'chart-opened', 'stopped'] as const;
export type ConversationSignalKind = (typeof conversationSignalKinds)[number];
export type ConversationExchangeOutcome = 'answered' | 'asked-back' | 'proposed-change' | 'fallback' | 'error' | 'stopped';

export type ConversationExchangeInsert = {
  startedAt: Date;
  localDate: string;
  timeZone: string;
  channel: 'typed' | 'voice';
  interrupted: boolean;
  question: string;
  reply: string;
  outcome: ConversationExchangeOutcome;
  model: string | null;
  elapsedMs: number;
  modelCalls: number;
  tools: unknown;
  legos: string[];
  sources: string[];
  error: string | null;
  threadId?: string;
};

export type ConversationExchangeRecord = {
  id: string;
  startedAt: string;
  localDate: string;
  timeZone: string;
  channel: 'typed' | 'voice';
  interrupted: boolean;
  question: string;
  reply: string;
  outcome: ConversationExchangeOutcome;
  model: string | null;
  elapsedMs: number | null;
  modelCalls: number | null;
  tools: Array<{ name?: string; ms?: number; ok?: boolean; input?: string; summary?: string }>;
  legos: string[];
  sources: string[];
  error: string | null;
};

export async function insertConversationExchange(
  pool: Pool, workspace: string, owner: string, exchange: ConversationExchangeInsert
): Promise<string> {
  const scope = assertBoundOwner(workspace, owner);
  const id = randomUUID();
  const { rows } = await pool.query(
    `INSERT INTO conversation_exchanges(
       id, workspace, owner, started_at, local_date, time_zone, channel, interrupted,
       question, reply, outcome, model, elapsed_ms, model_calls, tools, legos, sources, error, thread_id
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19
     ) RETURNING id`,
    [
      id, scope.workspace, scope.owner, exchange.startedAt, exchange.localDate, exchange.timeZone,
      exchange.channel, exchange.interrupted, exchange.question, exchange.reply, exchange.outcome,
      exchange.model, exchange.elapsedMs, exchange.modelCalls, JSON.stringify(exchange.tools ?? []),
      exchange.legos, exchange.sources, exchange.error, exchange.threadId ?? null
    ]
  );
  return String(rows[0]?.id ?? id);
}

export async function insertConversationSignal(
  pool: Pool, workspace: string, owner: string, exchangeId: string, kind: ConversationSignalKind, note?: string
): Promise<boolean> {
  const scope = assertBoundOwner(workspace, owner);
  const result = await pool.query(
    `INSERT INTO conversation_signals(workspace, owner, exchange_id, kind, note)
     SELECT $1, $2, $3, $4, $5
     WHERE EXISTS (
       SELECT 1 FROM conversation_exchanges
       WHERE id = $3 AND workspace = $1 AND owner = $2
     )`,
    [scope.workspace, scope.owner, exchangeId, kind, note ?? null]
  );
  return (result.rowCount ?? 0) > 0;
}

function exchangeText(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value == null ? '' : String(value);
}

function exchangeTools(value: unknown): ConversationExchangeRecord['tools'] {
  const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is ConversationExchangeRecord['tools'][number] => !!item && typeof item === 'object');
}

export async function listConversationExchanges(
  pool: Pool, workspace: string, owner: string, limit: number
): Promise<ConversationExchangeRecord[]> {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT id, started_at, local_date, time_zone, channel, interrupted, question, reply, outcome,
            model, elapsed_ms, model_calls, tools, legos, sources, error
     FROM conversation_exchanges
     WHERE workspace = $1 AND owner = $2
     ORDER BY started_at DESC, id DESC
     LIMIT $3`,
    [scope.workspace, scope.owner, limit]
  );
  return rows.map(row => ({
    id: String(row.id),
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at),
    localDate: exchangeText(row.local_date),
    timeZone: String(row.time_zone),
    channel: row.channel === 'voice' ? 'voice' : 'typed',
    interrupted: row.interrupted === true,
    question: String(row.question),
    reply: String(row.reply),
    outcome: row.outcome as ConversationExchangeOutcome,
    model: row.model == null ? null : String(row.model),
    elapsedMs: row.elapsed_ms == null ? null : Number(row.elapsed_ms),
    modelCalls: row.model_calls == null ? null : Number(row.model_calls),
    tools: exchangeTools(row.tools),
    legos: Array.isArray(row.legos) ? row.legos.map(String) : [],
    sources: Array.isArray(row.sources) ? row.sources.map(String) : [],
    error: row.error == null ? null : String(row.error)
  }));
}

export async function deleteConversationNotes(pool: Pool, workspace: string, owner: string, body: string) {
  const scope = assertBoundOwner(workspace, owner);
  const { rowCount } = await pool.query(
    'DELETE FROM conversation_notes WHERE workspace=$1 AND owner=$2 AND body ILIKE $3',
    [scope.workspace, scope.owner, `%${body.slice(0, 80)}%`]
  );
  return rowCount ?? 0;
}

export async function listItemMeasureLinks(pool: Pool, workspace: string, owner: string | null | undefined, item: string) {
  const scope = assertCaller(workspace, owner);
  const { rows } = await pool.query(
    'SELECT measure, to_amount, to_measure FROM item_measures WHERE workspace=$1 AND lower(item)=lower($2)',
    [scope.workspace, item]
  );
  return rows.map(row => ({ measure: String(row.measure), toAmount: Number(row.to_amount), toMeasure: String(row.to_measure) }));
}

export async function saveItemMeasureLink(
  pool: Pool, workspace: string, owner: string | null | undefined,
  link: { id: string; item: string; measure: string; toAmount: number; toMeasure: string }
) {
  const scope = assertCaller(workspace, owner);
  await pool.query(
    `INSERT INTO item_measures(id, workspace, item, measure, to_amount, to_measure)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (workspace, item, measure) DO UPDATE SET to_amount=EXCLUDED.to_amount, to_measure=EXCLUDED.to_measure`,
    [link.id, scope.workspace, link.item, link.measure, link.toAmount, link.toMeasure]
  );
}

export type StoredTracker = { id: string; name: string; version: number; timeField: string; fields: unknown };

export async function selectTrackers(pool: Pool, workspace: string, owner: string): Promise<StoredTracker[]> {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (name) id, name, version, time_field AS "timeField", fields
     FROM tracker_contracts WHERE workspace=$1 AND owner=$2 ORDER BY name, version DESC`,
    [scope.workspace, scope.owner]
  );
  return rows as StoredTracker[];
}

export async function insertTrackerContract(
  pool: Pool, workspace: string, owner: string,
  contract: { id: string; name: string; timeField: string; fields: unknown; version: number }
) {
  const scope = assertBoundOwner(workspace, owner);
  await pool.query(
    `INSERT INTO tracker_contracts(id, workspace, owner, name, version, time_field, fields)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [contract.id, scope.workspace, scope.owner, contract.name, contract.version, contract.timeField, JSON.stringify(contract.fields)]
  );
}

export async function selectTrackerContract(pool: Pool, workspace: string, owner: string, trackerId: string) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT id, version, fields, time_field AS "timeField", name FROM tracker_contracts
     WHERE id=$1 AND workspace=$2 AND owner=$3`,
    [trackerId, scope.workspace, scope.owner]
  );
  return rows[0] as StoredTracker | undefined;
}

export async function selectTrackerRetry(pool: Pool, workspace: string, owner: string, retryKey: string) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    'SELECT id, values FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND retry_key=$3',
    [scope.workspace, scope.owner, retryKey]
  );
  return rows[0] as { id: string; values: unknown } | undefined;
}

export async function insertTrackerEntry(
  pool: Pool, workspace: string, owner: string,
  entry: { id: string; writer: string; trackerId: string; version: number; occurredAt: string; timeZone: string; values: unknown; retryKey: string; batchId?: string | null }
) {
  const scope = assertBoundOwner(workspace, owner);
  await pool.query(
    `INSERT INTO tracker_entries(id, workspace, owner, writer, tracker_id, contract_version, occurred_at, time_zone, values, retry_key, batch_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::uuid)`,
    [entry.id, scope.workspace, scope.owner, entry.writer, entry.trackerId, entry.version, entry.occurredAt, entry.timeZone, JSON.stringify(entry.values), entry.retryKey, entry.batchId ?? null]
  );
}

/**
 * Takes back the rows one write added. Only rows with this writer tag and this batch id are removed, so a token
 * can undo only its own batch. Returns how many rows were removed.
 */
export async function deleteTrackerBatch(pool: Pool, workspace: string, owner: string, writer: string, batchId: string): Promise<number> {
  const scope = assertBoundOwner(workspace, owner);
  const result = await pool.query(
    'DELETE FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND writer=$3 AND batch_id=$4::uuid',
    [scope.workspace, scope.owner, writer, batchId]
  );
  return result.rowCount ?? 0;
}

export type StoredTrackerEntry = { id: string; values: Record<string, unknown>; occurredAt: Date; timeZone: string };

export async function selectTrackerEntries(pool: Pool, workspace: string, owner: string, name: string, since: string, limit: number) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT e.id, e.values, e.occurred_at AS "occurredAt", e.time_zone AS "timeZone"
     FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE e.workspace=$1 AND e.owner=$2 AND lower(c.name)=lower($3) AND e.occurred_at >= $4::timestamptz
     ORDER BY e.occurred_at DESC LIMIT $5`,
    [scope.workspace, scope.owner, name, since, limit]
  );
  return rows as StoredTrackerEntry[];
}

/** Latest values for each distinct text in one field. The field name is a stored column key, not free text. */
export async function selectLatestValuesByKey(pool: Pool, workspace: string, owner: string, name: string, keyField: string) {
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(keyField)) return [];
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (lower(e.values->>$4)) e.values
     FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE e.workspace=$1 AND e.owner=$2 AND lower(c.name)=lower($3)
       AND coalesce(e.values->>$4, '') <> ''
     ORDER BY lower(e.values->>$4), e.occurred_at DESC
     LIMIT 400`,
    [scope.workspace, scope.owner, name, keyField]
  );
  return rows.map(row => (row.values && typeof row.values === 'object' ? row.values : {})) as Record<string, unknown>[];
}

export type StoredTrackerCount = { name: string; rows: number; first: Date; last: Date };

export async function selectTrackerCounts(pool: Pool, workspace: string, owner: string): Promise<StoredTrackerCount[]> {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT min(c.name) AS name, count(*)::int AS rows, min(e.occurred_at) AS first, max(e.occurred_at) AS last
     FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE e.workspace=$1 AND e.owner=$2
     GROUP BY lower(c.name)`,
    [scope.workspace, scope.owner]
  );
  return rows as StoredTrackerCount[];
}

export async function selectTrackerEntriesBetween(
  pool: Pool, workspace: string, owner: string, name: string, from: string, to: string
) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT e.id, e.values, e.occurred_at AS "occurredAt", e.time_zone AS "timeZone"
     FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE e.workspace=$1 AND e.owner=$2 AND lower(c.name)=lower($3)
       AND e.occurred_at >= $4::timestamptz AND e.occurred_at < $5::timestamptz
     ORDER BY e.occurred_at ASC LIMIT 1000`,
    [scope.workspace, scope.owner, name, from, to]
  );
  return rows as StoredTrackerEntry[];
}

export async function selectTrackerEntry(pool: Pool, workspace: string, owner: string, entryId: string) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT id, tracker_id AS "trackerId", values, occurred_at AS "occurredAt", time_zone AS "timeZone"
     FROM tracker_entries WHERE id=$1 AND workspace=$2 AND owner=$3`,
    [entryId, scope.workspace, scope.owner]
  );
  return rows[0] as { id: string; trackerId: string; values: Record<string, unknown>; occurredAt: Date; timeZone: string } | undefined;
}

export async function updateTrackerEntry(pool: Pool, workspace: string, owner: string, entryId: string, values: unknown) {
  const scope = assertBoundOwner(workspace, owner);
  const result = await pool.query(
    `UPDATE tracker_entries SET values=$4::jsonb WHERE id=$1 AND workspace=$2 AND owner=$3`,
    [entryId, scope.workspace, scope.owner, JSON.stringify(values)]
  );
  return (result.rowCount ?? 0) === 1;
}

export async function copyTrackerEntryField(
  pool: Pool, workspace: string, owner: string,
  name: string, from: string, to: string, version: number
) {
  const scope = assertBoundOwner(workspace, owner);
  const { rows } = await pool.query(
    `SELECT e.id, e.values
     FROM tracker_entries e
     JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE e.workspace=$1 AND e.owner=$2 AND c.workspace=$1 AND c.owner=$2
       AND lower(c.name)=lower($3) AND e.contract_version < $4`,
    [scope.workspace, scope.owner, name, version]
  );
  for (const row of rows as Array<{ id: string; values: unknown }>) {
    if (!row.values || typeof row.values !== 'object' || Array.isArray(row.values)) continue;
    const values = row.values as Record<string, unknown>;
    if (!Object.hasOwn(values, from)) continue;
    const source = values[from];
    if (source === undefined || source === null) continue;
    if (Object.hasOwn(values, to) && values[to] !== undefined && values[to] !== null) continue;
    await updateTrackerEntry(pool, workspace, owner, row.id, { ...values, [to]: source });
  }
}

export async function deleteTrackerEntry(pool: Pool, workspace: string, owner: string, entryId: string) {
  const scope = assertBoundOwner(workspace, owner);
  const result = await pool.query(
    `DELETE FROM tracker_entries WHERE id=$1 AND workspace=$2 AND owner=$3`,
    [entryId, scope.workspace, scope.owner]
  );
  return (result.rowCount ?? 0) === 1;
}

export async function readPersonalJournalRow(pool: Pool, workspace: string, owner: string | null | undefined, domain: string) {
  const scope = assertCaller(workspace, owner);
  const { rows } = await pool.query(
    'SELECT revision, value FROM personal_journals WHERE workspace=$1 AND domain=$2',
    [scope.workspace, domain]
  );
  return rows[0] as { revision: number; value: unknown } | undefined;
}

export async function writePersonalJournalRow(
  pool: Pool, workspace: string, owner: string | null | undefined,
  domain: string, revision: number, value: unknown
) {
  const scope = assertCaller(workspace, owner);
  const result = revision === 0
    ? await pool.query(
      'INSERT INTO personal_journals (workspace, domain, revision, value) VALUES ($1,$2,1,$3) ON CONFLICT DO NOTHING',
      [scope.workspace, domain, value]
    )
    : await pool.query(
      'UPDATE personal_journals SET value=$3, revision=revision+1 WHERE workspace=$1 AND domain=$2 AND revision=$4',
      [scope.workspace, domain, value, revision]
    );
  return result.rowCount;
}

const personalExportSql = {
  food: 'SELECT workspace, entry->>\'localDate\' AS date, entry#>>\'{snapshot,reference,name}\' AS item, entry#>>\'{quantity,amount}\' AS quantity, entry#>>\'{nutrients,energyKcal}\' AS calories, entry#>>\'{nutrients,proteinG}\' AS protein, entry#>>\'{nutrients,fatG}\' AS fat, entry#>>\'{nutrients,carbsG}\' AS carbs FROM food_entries ORDER BY date',
  weight: 'SELECT workspace, entry->>\'localDate\' AS date, entry->>\'weightKg\' AS weight_kg FROM weight_measurements ORDER BY date',
  'daily-context': 'SELECT workspace, local_date AS date, value FROM daily_context ORDER BY local_date'
} as const;

export async function queryPersonalExport(pool: Pool, workspace: string, owner: string, name: keyof typeof personalExportSql) {
  assertBoundOwner(workspace, owner);
  return pool.query(personalExportSql[name]);
}

export async function readDailyContextValue(pool: Pool, workspace: string, owner: string | null | undefined, localDate: string) {
  const scope = assertCaller(workspace, owner);
  const { rows } = await pool.query(
    'SELECT value FROM daily_context WHERE workspace=$1 AND local_date=$2 ORDER BY revision DESC LIMIT 1',
    [scope.workspace, localDate]
  );
  return rows[0]?.value ?? null;
}

export async function insertDailyContext(pool: Pool, workspace: string, owner: string | null | undefined, localDate: string, value: string) {
  const scope = assertCaller(workspace, owner);
  await pool.query(
    'INSERT INTO daily_context(workspace,local_date,value) VALUES($1,$2,$3)',
    [scope.workspace, localDate, value]
  );
}

export async function readHealthGoalsValue(pool: Pool, workspace: string, owner: string | null | undefined) {
  const scope = assertCaller(workspace, owner);
  const { rows } = await pool.query(
    'SELECT value FROM health_goals WHERE workspace=$1 ORDER BY revision DESC LIMIT 1',
    [scope.workspace]
  );
  return rows[0]?.value ?? null;
}

export async function insertHealthGoals(pool: Pool, workspace: string, owner: string | null | undefined, value: string) {
  const scope = assertCaller(workspace, owner);
  await pool.query('INSERT INTO health_goals(workspace,value) VALUES($1,$2)', [scope.workspace, value]);
}
