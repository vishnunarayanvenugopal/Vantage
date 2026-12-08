import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryLines, shouldProposeMemory } from '../../apps/health-web/src/memory-context.js';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import { archiveMemoryByBody, listMemory, rememberItem, setLearnEnabled } from '../../apps/health-web/src/user-memory.js';

const workspace = 'memory-prompt-tests';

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

describe('memory in the prompt', () => {
  it('includes the style line and stamps last use', async () => {
    const db = pool();
    const person = 'select';
    await rememberItem(db, workspace, person, { kind: 'style', body: 'Short casual replies', why: 'tone' });
    await rememberItem(db, workspace, person, { kind: 'fact', body: 'Lives near the station', why: 'home' });
    const before = await listMemory(db, workspace, person);
    expect(before.find(item => item.kind === 'style')?.lastUsedAt).toBeNull();
    const text = await memoryLines(db, workspace, person, 'How should you answer?');
    expect(text).toContain('About this person:');
    expect(text).toContain('style: Short casual replies');
    const style = before.find(item => item.kind === 'style');
    expect(style).toBeTruthy();
    expect(text).not.toContain(style!.id);
    const after = await listMemory(db, workspace, person);
    expect(after.find(item => item.kind === 'style')?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('leaves the prompt empty and last use unset when learning is off', async () => {
    const db = pool();
    const person = 'quiet';
    await rememberItem(db, workspace, person, { kind: 'style', body: 'Plain words only', why: 'tone' });
    await rememberItem(db, workspace, person, { kind: 'fact', body: 'Works nights', why: 'schedule' });
    await setLearnEnabled(db, workspace, person, false);
    const text = await memoryLines(db, workspace, person, 'Plain words');
    expect(text).toBe('');
    const rows = await listMemory(db, workspace, person);
    expect(rows).toHaveLength(2);
    expect(rows.every(item => item.lastUsedAt == null)).toBe(true);
  });

  it('stores an explicit fact while learning is off', async () => {
    const db = pool();
    const person = 'explicit';
    await setLearnEnabled(db, workspace, person, false);
    const blocked = await rememberItem(db, workspace, person, {
      kind: 'fact',
      body: 'Do not learn this',
      why: 'Asked to remember'
    });
    expect(blocked.added).toBe(0);
    const kept = await rememberItem(db, workspace, person, {
      kind: 'fact',
      body: 'Keep this anyway',
      why: 'Asked to remember'
    }, { force: true });
    expect(kept.added).toBe(1);
    const rows = await listMemory(db, workspace, person);
    expect(rows.map(item => item.body)).toEqual(['Keep this anyway']);
    const archived = await archiveMemoryByBody(db, workspace, person, 'keep this anyway');
    expect(archived).toBe(1);
    expect(await listMemory(db, workspace, person)).toEqual([]);
  });

  it('does not propose memory when learning is off', () => {
    let called = false;
    const generate = async () => {
      called = true;
      return { text: '{"ops":[]}' };
    };
    expect(shouldProposeMemory(generate, false)).toBe(false);
    expect(shouldProposeMemory(undefined, true)).toBe(false);
    expect(shouldProposeMemory(generate, true)).toBe(true);
    expect(called).toBe(false);
  });
});
