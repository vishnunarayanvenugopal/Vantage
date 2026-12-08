import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import {
  forgetAll,
  forgetItem,
  learnEnabled,
  listMemory,
  rememberItem,
  setLearnEnabled,
  updateItem
} from '../../apps/health-web/src/user-memory.js';

const workspace = 'memory-settings-tests';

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

it('turns learning off, edits one body, forgets one row, then forgets the rest', async () => {
  const db = pool();
  const person = 'screen';
  await rememberItem(db, workspace, person, { kind: 'preference', body: 'Short answers', why: 'asked for it' });
  await rememberItem(db, workspace, person, { kind: 'routine', body: 'Monday weigh-in' });
  const before = await listMemory(db, workspace, person);
  const preference = before.find(item => item.kind === 'preference');
  const routine = before.find(item => item.kind === 'routine');
  expect(preference?.body).toBe('Short answers');
  expect(routine?.body).toBe('Monday weigh-in');

  await setLearnEnabled(db, workspace, person, false);
  expect(await learnEnabled(db, workspace, person)).toBe(false);

  expect(await updateItem(db, workspace, person, preference!.id, 'Very short answers')).toBe(true);
  const edited = await listMemory(db, workspace, person);
  expect(edited.find(item => item.id === preference!.id)?.body).toBe('Very short answers');
  expect(edited.find(item => item.id === routine!.id)?.body).toBe('Monday weigh-in');

  const forgotten = await forgetItem(db, workspace, person, preference!.id);
  expect(forgotten.archived).toBe(1);
  const remaining = await listMemory(db, workspace, person);
  expect(remaining.map(item => item.id)).toEqual([routine!.id]);

  await forgetAll(db, workspace, person);
  expect(await listMemory(db, workspace, person)).toEqual([]);
  expect(await learnEnabled(db, workspace, person)).toBe(false);
});
