import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseThreadHeading, writeThreadHeading } from '../../apps/health-web/src/chat-heading.js';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import {
  createConversationThread,
  insertConversationTurn,
  noteConversationThread,
  patchConversationThread,
  setThreadHeading
} from '../../apps/health-web/src/store-adapter.js';

const workspace = 'thread-heading';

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

async function headingOf(id: string) {
  const { rows } = await owner!.query('SELECT title, title_by, summary FROM conversation_threads WHERE id=$1', [id]);
  return rows[0] as { title: string; title_by: string; summary: string };
}

const reply = (heading: string, summary: string) => async () => ({
  text: JSON.stringify({ heading, summary }),
  model: 'test'
});

describe('thread headings', () => {
  it('parses a heading JSON object and drops anything else', () => {
    expect(parseThreadHeading('{"heading":"Grocery plan","summary":"Planning groceries."}')).toEqual({
      heading: 'Grocery plan',
      summary: 'Planning groceries.'
    });
    expect(parseThreadHeading('```json\n{"heading":"Desk","summary":"Clearing the desk."}\n```')).toEqual({
      heading: 'Desk',
      summary: 'Clearing the desk.'
    });
    const limited = parseThreadHeading(JSON.stringify({
      heading: 'one two three four five six seven eight nine',
      summary: 's'.repeat(180)
    }));
    expect(limited?.heading).toBe('one two three four five six seven eight nine');
    expect(limited?.summary).toHaveLength(140);
    const wide = parseThreadHeading(JSON.stringify({
      heading: 'abcdefghij '.repeat(8),
      summary: 'ok'
    }));
    expect(wide?.heading.length).toBeLessThanOrEqual(60);
    expect(wide?.heading.split(' ').length).toBeLessThanOrEqual(10);
    expect(parseThreadHeading('not json')).toBeUndefined();
    expect(parseThreadHeading('{"heading":1,"summary":"x"}')).toBeUndefined();
  });

  it('writes a model heading after the first exchange', async () => {
    const pool = owner!;
    const thread = await createConversationThread(pool, workspace, 'ada');
    let calls = 0;
    expect(await writeThreadHeading({
      pool, workspace, owner: 'ada', threadId: thread.id,
      generate: async () => { calls += 1; return { text: '{"heading":"Early","summary":"Too soon."}', model: 'test' }; }
    })).toBeUndefined();
    expect(calls).toBe(0);

    const long = 'x'.repeat(250);
    await insertConversationTurn(pool, workspace, 'ada', 'user', 'Need a grocery list', undefined, thread.id);
    await insertConversationTurn(pool, workspace, 'ada', 'assistant', long, undefined, thread.id);
    let prompt = '';
    const written = await writeThreadHeading({
      pool, workspace, owner: 'ada', threadId: thread.id,
      generate: async (messages) => {
        prompt = messages.map(message => message.content).join('\n');
        return { text: JSON.stringify({ heading: 'Grocery plan', summary: 'Planning groceries for the week.' }), model: 'test' };
      }
    });
    expect(written).toEqual({ id: thread.id, title: 'Grocery plan', summary: 'Planning groceries for the week.' });
    expect(await headingOf(thread.id)).toEqual({
      title: 'Grocery plan',
      title_by: 'model',
      summary: 'Planning groceries for the week.'
    });
    expect(prompt).toContain('{"heading":"","summary":""}');
    expect(prompt).toContain('title: New chat');
    expect(prompt).toContain('title_by: first-message');
    expect(prompt).toContain('Need a grocery list');
    expect(prompt).toContain('x'.repeat(200));
    expect(prompt.includes('x'.repeat(201))).toBe(false);

    const blank = await createConversationThread(pool, workspace, 'ada');
    await insertConversationTurn(pool, workspace, 'ada', 'user', 'Still here', undefined, blank.id);
    await insertConversationTurn(pool, workspace, 'ada', 'assistant', 'Okay', undefined, blank.id);
    const kept = await writeThreadHeading({
      pool, workspace, owner: 'ada', threadId: blank.id,
      generate: reply('', 'Still planning groceries.')
    });
    expect(kept).toEqual({ id: blank.id, title: 'New chat', summary: 'Still planning groceries.' });
    expect(await headingOf(blank.id)).toEqual({
      title: 'New chat',
      title_by: 'first-message',
      summary: 'Still planning groceries.'
    });
  });

  it('keeps a person title and can replace the summary', async () => {
    const pool = owner!;
    const named = await createConversationThread(pool, workspace, 'ada');
    await patchConversationThread(pool, workspace, 'ada', named.id, { title: 'Kitchen notes' });
    await insertConversationTurn(pool, workspace, 'ada', 'user', 'Add rice', undefined, named.id);
    await insertConversationTurn(pool, workspace, 'ada', 'assistant', 'Added to the list', undefined, named.id);
    const written = await writeThreadHeading({
      pool, workspace, owner: 'ada', threadId: named.id,
      generate: reply('Stolen heading', 'Rice is on the list.')
    });
    expect(written).toEqual({ id: named.id, title: 'Kitchen notes', summary: 'Rice is on the list.' });
    expect(await headingOf(named.id)).toEqual({
      title: 'Kitchen notes',
      title_by: 'person',
      summary: 'Rice is on the list.'
    });
    expect(await setThreadHeading(pool, workspace, 'ada', named.id, 'Stolen title', 'Stolen summary', false)).toBeUndefined();
    expect(await headingOf(named.id)).toEqual({
      title: 'Kitchen notes',
      title_by: 'person',
      summary: 'Rice is on the list.'
    });

    const filled = await createConversationThread(pool, workspace, 'ada');
    await patchConversationThread(pool, workspace, 'ada', filled.id, { title: 'Kitchen notes' });
    await setThreadHeading(pool, workspace, 'ada', filled.id, 'Other', 'Already noted.', true);
    await insertConversationTurn(pool, workspace, 'ada', 'user', 'Add beans', undefined, filled.id);
    await insertConversationTurn(pool, workspace, 'ada', 'assistant', 'Noted', undefined, filled.id);
    let skipped = 0;
    expect(await writeThreadHeading({
      pool, workspace, owner: 'ada', threadId: filled.id,
      generate: async () => { skipped += 1; return { text: '{"heading":"Nope","summary":"Changed."}', model: 'test' }; }
    })).toBeUndefined();
    expect(skipped).toBe(0);
    expect(await headingOf(filled.id)).toEqual({
      title: 'Kitchen notes',
      title_by: 'person',
      summary: 'Already noted.'
    });

    const later = await createConversationThread(pool, workspace, 'ada');
    await patchConversationThread(pool, workspace, 'ada', later.id, { title: 'Kitchen notes' });
    await setThreadHeading(pool, workspace, 'ada', later.id, 'Other', 'Old summary line.', true);
    for (let index = 1; index <= 12; index += 1) {
      await insertConversationTurn(
        pool, workspace, 'ada', index % 2 === 1 ? 'user' : 'assistant', `mark-${String(index).padStart(2, '0')}`, undefined, later.id
      );
    }
    let seen = '';
    const refreshed = await writeThreadHeading({
      pool, workspace, owner: 'ada', threadId: later.id,
      generate: async (messages) => {
        seen = messages.map(message => message.content).join('\n');
        return { text: JSON.stringify({ heading: 'New heading', summary: 'Updated summary line.' }), model: 'test' };
      }
    });
    expect(refreshed).toEqual({ id: later.id, title: 'Kitchen notes', summary: 'Updated summary line.' });
    expect(await headingOf(later.id)).toEqual({
      title: 'Kitchen notes',
      title_by: 'person',
      summary: 'Updated summary line.'
    });
    expect(seen).toContain('mark-07');
    expect(seen).toContain('mark-12');
    expect(seen.includes('mark-01')).toBe(false);
    expect(seen.split('\n').filter(line => line.startsWith('user:') || line.startsWith('assistant:'))).toHaveLength(6);
  });

  it('leaves the title when the model throws or returns non-JSON', async () => {
    const pool = owner!;
    const thrown = await createConversationThread(pool, workspace, 'ada');
    await noteConversationThread(pool, workspace, 'ada', thrown.id, 'Plan the grocery list');
    await insertConversationTurn(pool, workspace, 'ada', 'user', 'Plan the grocery list', undefined, thrown.id);
    await insertConversationTurn(pool, workspace, 'ada', 'assistant', 'Sure', undefined, thrown.id);
    expect(await writeThreadHeading({
      pool, workspace, owner: 'ada', threadId: thrown.id,
      generate: async () => { throw new Error('model down'); }
    })).toBeUndefined();
    expect(await headingOf(thrown.id)).toEqual({
      title: 'Plan the grocery list',
      title_by: 'first-message',
      summary: ''
    });

    const messy = await createConversationThread(pool, workspace, 'ada');
    await noteConversationThread(pool, workspace, 'ada', messy.id, 'Plan the grocery list');
    await insertConversationTurn(pool, workspace, 'ada', 'user', 'Plan the grocery list', undefined, messy.id);
    await insertConversationTurn(pool, workspace, 'ada', 'assistant', 'Sure', undefined, messy.id);
    expect(await writeThreadHeading({
      pool, workspace, owner: 'ada', threadId: messy.id,
      generate: async () => ({ text: 'not json', model: 'test' })
    })).toBeUndefined();
    expect(await headingOf(messy.id)).toEqual({
      title: 'Plan the grocery list',
      title_by: 'first-message',
      summary: ''
    });
  });
});
