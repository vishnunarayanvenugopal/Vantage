import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import {
  applyMemoryOps,
  forgetAll,
  learnEnabled,
  listMemory,
  markMemoryUsed,
  setLearnEnabled
} from '../../apps/health-web/src/user-memory.js';

const workspace = 'user-memory-tests';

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

function pool(): Pool {
  if (!owner) throw new Error('database did not start');
  return owner;
}

it('adds a row, strengthens a repeated body, weakens, and archives', async () => {
  const db = pool();
  const person = 'repeat';
  const added = await applyMemoryOps(db, workspace, person, [
    { op: 'add', kind: 'preference', body: 'Likes short answers', why: 'said directly' }
  ]);
  expect(added).toEqual({ added: 1, strengthened: 0, weakened: 0, archived: 0 });
  const again = await applyMemoryOps(db, workspace, person, [
    { op: 'add', kind: 'preference', body: 'likes   short answers' }
  ]);
  expect(again.added).toBe(0);
  expect(again.strengthened).toBe(1);
  const [row] = await listMemory(db, workspace, person);
  expect(row?.body).toBe('Likes short answers');
  expect(row?.strength).toBe(3);
  expect(row?.kind).toBe('preference');
  const otherKind = await applyMemoryOps(db, workspace, person, [
    { op: 'add', kind: 'fact', body: 'Likes short answers' }
  ]);
  expect(otherKind.added).toBe(1);

  const weakened = await applyMemoryOps(db, workspace, person, [{ op: 'weaken', id: row!.id }]);
  expect(weakened.weakened).toBe(1);
  expect((await listMemory(db, workspace, person)).find(item => item.id === row!.id)?.strength).toBe(2);
  const onceMore = await applyMemoryOps(db, workspace, person, [{ op: 'weaken', id: row!.id }]);
  expect(onceMore.weakened).toBe(1);
  expect((await listMemory(db, workspace, person)).find(item => item.id === row!.id)?.strength).toBe(1);
  const faded = await applyMemoryOps(db, workspace, person, [{ op: 'weaken', id: row!.id }]);
  expect(faded.archived).toBe(1);
  expect((await listMemory(db, workspace, person)).some(item => item.id === row!.id)).toBe(false);

  const fresh = await applyMemoryOps(db, workspace, person, [{ op: 'add', kind: 'routine', body: 'Weighs in on Monday' }]);
  expect(fresh.added).toBe(1);
  const routine = (await listMemory(db, workspace, person)).find(item => item.kind === 'routine');
  const archived = await applyMemoryOps(db, workspace, person, [{ op: 'archive', id: routine!.id }]);
  expect(archived.archived).toBe(1);
  expect((await listMemory(db, workspace, person)).some(item => item.id === routine!.id)).toBe(false);
  const kept = await listMemory(db, workspace, person, { includeArchived: true });
  expect(kept.some(item => item.id === routine!.id && item.archivedAt instanceof Date)).toBe(true);

  const used = await markMemoryUsed(db, workspace, person, kept.filter(item => item.archivedAt == null).map(item => item.id));
  expect(used).toBeGreaterThan(0);
  const seen = await listMemory(db, workspace, person);
  expect(seen.every(item => item.lastUsedAt instanceof Date)).toBe(true);
});

it('archives the extra fact once 151 are stored', async () => {
  const db = pool();
  const person = 'cap';
  const ops = Array.from({ length: 151 }, (_, index) => ({
    op: 'add' as const,
    kind: 'fact' as const,
    body: `Stable fact number ${index}`
  }));
  const result = await applyMemoryOps(db, workspace, person, ops);
  expect(result.added).toBe(151);
  expect(result.archived).toBe(1);
  const active = await listMemory(db, workspace, person);
  expect(active).toHaveLength(150);
  const archived = await listMemory(db, workspace, person, { includeArchived: true });
  expect(archived.filter(item => item.archivedAt != null)).toHaveLength(1);
});

it('keeps style and limit when facts are the ones over the cap', async () => {
  const db = pool();
  const person = 'protected';
  const facts = Array.from({ length: 150 }, (_, index) => ({
    op: 'add' as const,
    kind: 'fact' as const,
    body: `Extra fact ${index}`
  }));
  const result = await applyMemoryOps(db, workspace, person, [
    { op: 'add', kind: 'style', body: 'Short casual replies' },
    { op: 'add', kind: 'limit', body: 'No reminders after 9 pm' },
    ...facts
  ]);
  expect(result.added).toBe(152);
  expect(result.archived).toBe(2);
  const active = await listMemory(db, workspace, person);
  expect(active.some(item => item.kind === 'style')).toBe(true);
  expect(active.some(item => item.kind === 'limit')).toBe(true);
  const archived = (await listMemory(db, workspace, person, { includeArchived: true })).filter(item => item.archivedAt != null);
  expect(archived.every(item => item.kind === 'fact')).toBe(true);
});

it('redacts a card number inside a sentence and skips a body that is only a card', async () => {
  const db = pool();
  const person = 'card';
  const skipped = await applyMemoryOps(db, workspace, person, [
    { op: 'add', kind: 'fact', body: '4242424242424242' }
  ]);
  expect(skipped.added).toBe(0);
  const kept = await applyMemoryOps(db, workspace, person, [
    { op: 'add', kind: 'fact', body: 'The spare card 4242 4242 4242 4242 stays at home' }
  ]);
  expect(kept.added).toBe(1);
  const [row] = await listMemory(db, workspace, person);
  expect(row?.body).toContain('[removed]');
  expect(row?.body).not.toMatch(/\d(?:[ -]?\d){12,}/);
});

it('stores nothing new while learning is off', async () => {
  const db = pool();
  const person = 'learn';
  expect(await learnEnabled(db, workspace, person)).toBe(true);
  await setLearnEnabled(db, workspace, person, false);
  expect(await learnEnabled(db, workspace, person)).toBe(false);
  const blocked = await applyMemoryOps(db, workspace, person, [
    { op: 'add', kind: 'fact', body: 'Lives in Bengaluru' }
  ]);
  expect(blocked).toEqual({ added: 0, strengthened: 0, weakened: 0, archived: 0 });
  expect(await listMemory(db, workspace, person)).toEqual([]);
  await setLearnEnabled(db, workspace, person, true);
  await applyMemoryOps(db, workspace, person, [{ op: 'add', kind: 'fact', body: 'Lives in Bengaluru' }]);
  await setLearnEnabled(db, workspace, person, false);
  const repeat = await applyMemoryOps(db, workspace, person, [{ op: 'add', kind: 'fact', body: 'lives in bengaluru' }]);
  expect(repeat.added).toBe(0);
  expect(repeat.strengthened).toBe(0);
  expect((await listMemory(db, workspace, person))[0]?.strength).toBe(2);
});

it('archives every active row on forget all', async () => {
  const db = pool();
  const person = 'forget';
  await applyMemoryOps(db, workspace, person, [
    { op: 'add', kind: 'fact', body: 'One' },
    { op: 'add', kind: 'routine', body: 'Two' }
  ]);
  expect(await forgetAll(db, workspace, person)).toBe(2);
  expect(await listMemory(db, workspace, person)).toEqual([]);
  const archived = await listMemory(db, workspace, person, { includeArchived: true });
  expect(archived).toHaveLength(2);
  expect(archived.every(item => item.archivedAt instanceof Date)).toBe(true);
});
