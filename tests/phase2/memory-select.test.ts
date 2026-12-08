import { expect, it } from 'vitest';
import { selectMemoryForPrompt, type PromptMemory } from '../../apps/health-web/src/memory-select.js';
import { memoryWritePrompt, proposeMemoryOps } from '../../apps/health-web/src/memory-writer.js';

const memoryId = '11111111-1111-4111-8111-111111111111';

it('parses memory ops and returns none when the reply is not JSON', async () => {
  const prompt = memoryWritePrompt('Person: short answers please', [
    { id: memoryId, kind: 'style', body: 'Writes long replies', strength: 2 }
  ]);
  expect(prompt).toContain('{"ops":[]}');
  expect(prompt).toContain(memoryId);
  expect(prompt).toContain('card numbers');
  const parsed = await proposeMemoryOps(async () => ({
    text: '```json\n{"ops":[{"op":"add","kind":"style","body":"Short replies","why":"said directly"}]}\n```'
  }), 'short answers please', []);
  expect(parsed).toEqual([{ op: 'add', kind: 'style', body: 'Short replies', why: 'said directly' }]);
  const strengthen = await proposeMemoryOps(async () => ({
    text: `{"ops":[{"op":"strengthen","id":"${memoryId}"}]}`
  }), 'again', [{ id: memoryId, kind: 'style', body: 'Short replies', strength: 2 }]);
  expect(strengthen).toEqual([{ op: 'strengthen', id: memoryId }]);
  expect(await proposeMemoryOps(async () => ({ text: 'not json' }), 'hello', [])).toEqual([]);
  expect(await proposeMemoryOps(async () => {
    throw new Error('down');
  }, 'hello', [])).toEqual([]);
  const four = JSON.stringify({
    ops: [
      { op: 'add', kind: 'fact', body: 'One' },
      { op: 'add', kind: 'fact', body: 'Two' },
      { op: 'add', kind: 'fact', body: 'Three' },
      { op: 'add', kind: 'fact', body: 'Four' }
    ]
  });
  expect(await proposeMemoryOps(async () => ({ text: four }), 'hello', [])).toEqual([]);
});

const day = 24 * 60 * 60 * 1000;
const now = Date.now();
const recent = new Date(now - day);
const old = new Date(now - 30 * day);

function item(id: string, kind: string, body: string, strength: number, lastSeenAt: Date, lastUsedAt: Date | null = null): PromptMemory {
  return { id, kind, body, strength, lastSeenAt, lastUsedAt };
}

it('keeps style and limit inside the 12 even when other items overlap the message', () => {
  const message = 'running schedule morning routine park loops';
  const items: PromptMemory[] = [
    item('style-1', 'style', 'Quiet replies', 1, old),
    item('limit-1', 'limit', 'No late pings', 1, old),
    ...Array.from({ length: 18 }, (_, index) => item(
      `fact-${index}`,
      'fact',
      `running schedule morning routine park loops item ${index}`,
      5,
      recent,
      recent
    ))
  ];
  expect(items).toHaveLength(20);
  const picked = selectMemoryForPrompt(items, message);
  const again = selectMemoryForPrompt(items, message, 12);
  expect(picked.map(row => row.id)).toEqual(again.map(row => row.id));
  expect(picked).toHaveLength(12);
  expect(picked[0]?.id).toBe('style-1');
  expect(picked[1]?.id).toBe('limit-1');
  expect(picked.filter(row => row.kind === 'fact')).toHaveLength(10);
});

it('drops the weakest style when style and limit themselves pass the limit', () => {
  const styles = Array.from({ length: 13 }, (_, index) => item(`style-${index + 1}`, 'style', 'tone', index + 1, old));
  const facts = Array.from({ length: 5 }, (_, index) => item(
    `fact-${index}`,
    'fact',
    'running schedule morning routine',
    5,
    recent,
    recent
  ));
  const picked = selectMemoryForPrompt([...styles, ...facts], 'running schedule morning routine', 12);
  expect(picked).toHaveLength(12);
  expect(picked.every(row => row.kind === 'style')).toBe(true);
  expect(picked.some(row => row.id === 'style-1')).toBe(false);
  expect(picked[0]?.strength).toBe(13);
});

it('ranks the rest by strength, recent use, and shared words', () => {
  const items: PromptMemory[] = [
    item('style-1', 'style', 'Quiet replies', 1, old),
    item('plain', 'fact', 'Keeps a paper journal', 2, old),
    item('city', 'fact', 'Lives in Bengaluru', 2, old),
    item('used', 'fact', 'Reads at night', 2, old, recent)
  ];
  const picked = selectMemoryForPrompt(items, 'bengaluru weather today');
  expect(picked.map(row => row.id)).toEqual(['style-1', 'used', 'city', 'plain']);
  const shortWords = selectMemoryForPrompt([
    item('ignored', 'fact', 'Go to the shop', 2, old),
    item('gym', 'fact', 'Gym pass', 2, old)
  ], 'a to go gym');
  expect(shortWords.map(row => row.id)).toEqual(['gym', 'ignored']);
});
