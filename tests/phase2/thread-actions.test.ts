import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { savePending } from '../../apps/health-web/src/conversation-pending.js';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import {
  createConversationThread,
  deleteConversationThread,
  insertConversationExchange,
  insertConversationTurn,
  listConversationThreads,
  noteConversationThread,
  patchConversationThread
} from '../../apps/health-web/src/store-adapter.js';

const workspace = 'thread-actions';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let owner: Pool | undefined;

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  owner = new Pool({ connectionString: database.ownerUrl });
}, 120_000);

afterAll(async () => {
  await owner?.end();
  await database?.close();
}, 60_000);

async function titleBy(id: string) {
  const { rows } = await owner!.query('SELECT title, title_by FROM conversation_threads WHERE id=$1', [id]);
  return rows[0] as { title: string; title_by: string };
}

async function ownedCount(table: string, threadId: string, who = 'ada') {
  const { rows } = await owner!.query(
    `SELECT count(*)::int AS count FROM ${table} WHERE workspace=$1 AND owner=$2 AND thread_id=$3`,
    [workspace, who, threadId]
  );
  return Number(rows[0]?.count ?? 0);
}

describe('chat thread actions', () => {
  it('renames, pins, archives, and deletes only the owning person\'s thread', async () => {
    const pool = owner!;
    const grants = await pool.query(
      `SELECT table_name, privilege_type
       FROM information_schema.role_table_grants
       WHERE grantee = 'health_personal_runtime'
         AND table_name IN ('conversation_threads', 'conversation_turns', 'conversation_exchanges')
         AND privilege_type IN ('UPDATE', 'DELETE')`
    );
    const granted = grants.rows.map(row => `${row.table_name}:${row.privilege_type}`);
    expect(granted).toEqual(expect.arrayContaining([
      'conversation_exchanges:DELETE',
      'conversation_threads:DELETE',
      'conversation_threads:UPDATE',
      'conversation_turns:DELETE'
    ]));
    const index = await pool.query(`SELECT 1 FROM pg_indexes WHERE indexname = 'conversation_exchanges_thread'`);
    expect(index.rowCount).toBe(1);
    await expect(pool.query(
      `INSERT INTO conversation_threads(id, workspace, owner, title, title_by)
       VALUES ('00000000-0000-4000-8000-000000000099', $1, 'ada', 'Bad', 'other')`,
      [workspace]
    )).rejects.toThrow(/title_by/);

    const older = await createConversationThread(pool, workspace, 'ada');
    expect(older).toMatchObject({ title: 'New chat', summary: '', pinned: false, archivedAt: null });
    expect(older.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(await titleBy(older.id)).toEqual({ title: 'New chat', title_by: 'first-message' });

    const newer = await createConversationThread(pool, workspace, 'ada');
    await noteConversationThread(pool, workspace, 'ada', newer.id, '  Grocery   list  ');
    expect(await titleBy(newer.id)).toEqual({ title: 'Grocery list', title_by: 'first-message' });

    const renamed = await patchConversationThread(pool, workspace, 'ada', older.id, { title: '  Morning notes  ' });
    expect(renamed).toMatchObject({ id: older.id, title: 'Morning notes', summary: '', pinned: false, archivedAt: null });
    expect(await titleBy(older.id)).toEqual({ title: 'Morning notes', title_by: 'person' });
    await noteConversationThread(pool, workspace, 'ada', older.id, 'A later message');
    expect(await titleBy(older.id)).toEqual({ title: 'Morning notes', title_by: 'person' });

    const namedByPerson = await createConversationThread(pool, workspace, 'ada');
    await patchConversationThread(pool, workspace, 'ada', namedByPerson.id, { title: 'New chat' });
    await noteConversationThread(pool, workspace, 'ada', namedByPerson.id, 'Should not replace a person title');
    expect(await titleBy(namedByPerson.id)).toEqual({ title: 'New chat', title_by: 'person' });

    const namedByModel = await createConversationThread(pool, workspace, 'ada');
    await pool.query(`UPDATE conversation_threads SET title = 'New chat', title_by = 'model' WHERE id = $1`, [namedByModel.id]);
    await noteConversationThread(pool, workspace, 'ada', namedByModel.id, 'Should not replace a model title');
    expect(await titleBy(namedByModel.id)).toEqual({ title: 'New chat', title_by: 'model' });

    const pinned = await patchConversationThread(pool, workspace, 'ada', older.id, { pinned: true });
    expect(pinned?.pinned).toBe(true);
    const open = await listConversationThreads(pool, workspace, 'ada', false);
    expect(open[0]).toMatchObject({ id: older.id, pinned: true, title: 'Morning notes' });
    const rest = open.slice(1);
    expect(rest.every(thread => thread.pinned === false)).toBe(true);
    expect(rest.map(thread => thread.updatedAt)).toEqual([...rest.map(thread => thread.updatedAt)].sort((left, right) => right.localeCompare(left)));
    expect(open.find(thread => thread.id === newer.id)?.title).toBe('Grocery list');

    const archived = await patchConversationThread(pool, workspace, 'ada', older.id, { archived: true });
    expect(typeof archived?.archivedAt).toBe('string');
    expect((await listConversationThreads(pool, workspace, 'ada', false)).some(thread => thread.id === older.id)).toBe(false);
    expect((await listConversationThreads(pool, workspace, 'ada', true)).find(thread => thread.id === older.id)?.archivedAt).toBe(archived?.archivedAt);

    await pool.query(`UPDATE conversation_threads SET archived_at = '2020-01-01T00:00:00.000Z' WHERE id = $1`, [older.id]);
    const kept = await patchConversationThread(pool, workspace, 'ada', older.id, { archived: true });
    expect(kept?.archivedAt).toBe('2020-01-01T00:00:00.000Z');

    const restored = await patchConversationThread(pool, workspace, 'ada', older.id, { archived: false });
    expect(restored).toMatchObject({ id: older.id, archivedAt: null, pinned: true, title: 'Morning notes' });
    expect((await listConversationThreads(pool, workspace, 'ada', false)).some(thread => thread.id === older.id)).toBe(true);
    expect((await listConversationThreads(pool, workspace, 'ada', true)).some(thread => thread.id === older.id)).toBe(false);

    expect(await patchConversationThread(pool, workspace, 'bea', older.id, { title: 'Stolen', pinned: false, archived: true })).toBeUndefined();
    expect(await deleteConversationThread(pool, workspace, 'bea', older.id)).toBe(false);
    expect(await titleBy(older.id)).toEqual({ title: 'Morning notes', title_by: 'person' });
    const untouched = await pool.query('SELECT pinned, archived_at FROM conversation_threads WHERE id=$1', [older.id]);
    expect(untouched.rows[0]).toMatchObject({ pinned: true, archived_at: null });

    await insertConversationTurn(pool, workspace, 'ada', 'user', 'hello from morning', undefined, older.id);
    await insertConversationTurn(pool, workspace, 'ada', 'user', 'hello from grocery', undefined, newer.id);
    await savePending(pool, workspace, 'ada', { kind: 'food-draft', text: 'eggs' }, 'morning-food', older.id);
    await savePending(pool, workspace, 'ada', { kind: 'food-draft', text: 'milk' }, 'grocery-food', newer.id);
    const exchangeId = await insertConversationExchange(pool, workspace, 'ada', {
      startedAt: new Date('2026-11-26T12:00:00.000Z'),
      localDate: '2026-11-26',
      timeZone: 'UTC',
      channel: 'typed',
      interrupted: false,
      question: 'hello',
      reply: 'hi',
      outcome: 'answered',
      model: null,
      elapsedMs: 10,
      modelCalls: 1,
      tools: [],
      legos: [],
      sources: [],
      error: null,
      threadId: older.id
    });
    const storedExchange = await pool.query('SELECT thread_id FROM conversation_exchanges WHERE id=$1', [exchangeId]);
    expect(String(storedExchange.rows[0]?.thread_id)).toBe(older.id);
    expect(await ownedCount('conversation_turns', older.id)).toBe(1);
    expect(await ownedCount('conversation_pending', older.id)).toBe(1);
    expect(await ownedCount('conversation_exchanges', older.id)).toBe(1);

    expect(await deleteConversationThread(pool, workspace, 'ada', older.id)).toBe(true);
    expect(await ownedCount('conversation_turns', older.id)).toBe(0);
    expect(await ownedCount('conversation_pending', older.id)).toBe(0);
    expect(await ownedCount('conversation_exchanges', older.id)).toBe(0);
    expect(await pool.query('SELECT 1 FROM conversation_threads WHERE id=$1', [older.id])).toMatchObject({ rowCount: 0 });
    expect(await ownedCount('conversation_turns', newer.id)).toBe(1);
    expect(await ownedCount('conversation_pending', newer.id)).toBe(1);
    const remaining = await listConversationThreads(pool, workspace, 'ada', false);
    expect(remaining.some(thread => thread.id === older.id)).toBe(false);
    expect(remaining.some(thread => thread.id === newer.id && thread.title === 'Grocery list')).toBe(true);
    expect(await deleteConversationThread(pool, workspace, 'ada', older.id)).toBe(false);
  });

  it('folds turns that have no thread into Earlier', async () => {
    const pool = owner!;
    const earlierWorkspace = 'thread-actions-earlier';
    await insertConversationTurn(pool, earlierWorkspace, 'ada', 'user', 'old line');
    const first = await listConversationThreads(pool, earlierWorkspace, 'ada', false);
    const earlier = first.find(thread => thread.title === 'Earlier');
    expect(earlier).toMatchObject({ summary: '', pinned: false, archivedAt: null });
    expect(earlier?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const { rows } = await pool.query(
      'SELECT thread_id FROM conversation_turns WHERE workspace=$1 AND owner=$2',
      [earlierWorkspace, 'ada']
    );
    expect(rows.map(row => String(row.thread_id))).toEqual([earlier?.id]);
    const second = await listConversationThreads(pool, earlierWorkspace, 'ada', false);
    expect(second.filter(thread => thread.title === 'Earlier')).toHaveLength(1);
    expect((await listConversationThreads(pool, earlierWorkspace, 'ada', true))).toEqual([]);
  });
});
