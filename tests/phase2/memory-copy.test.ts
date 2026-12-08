import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import { copyNotesOnce, learnEnabled, listMemory, setLearnEnabled } from '../../apps/health-web/src/user-memory.js';
import { addNote } from '../../apps/health-web/src/user-notes.js';

const workspace = 'memory-copy';
const person = 'owner';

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

it('copies two notes once and leaves the old notes in place', async () => {
  if (!owner) throw new Error('database did not start');
  await setLearnEnabled(owner, workspace, person, false);
  expect(await learnEnabled(owner, workspace, person)).toBe(false);
  await addNote(owner, workspace, person, 'Lives in Bengaluru');
  await addNote(owner, workspace, person, 'Likes short answers');
  const first = await copyNotesOnce(owner, workspace, person);
  expect(first.copied).toBe(2);
  const second = await copyNotesOnce(owner, workspace, person);
  expect(second.copied).toBe(0);
  const notes = await owner.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM conversation_notes WHERE workspace=$1 AND owner=$2',
    [workspace, person]
  );
  expect(notes.rows[0]?.count).toBe('2');
  const memory = await listMemory(owner, workspace, person);
  expect(memory).toHaveLength(2);
  expect(memory.every(row => row.kind === 'fact' && row.strength === 2 && row.why === 'Copied from an older note')).toBe(true);
  expect(memory.map(row => row.body).sort()).toEqual(['Likes short answers', 'Lives in Bengaluru']);
});
