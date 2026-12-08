import { z } from 'zod';
import type { Message } from '../../builder/src/contracts.js';
import { memoryKinds, type MemoryOp } from './user-memory.js';

const addOp = z.object({
  op: z.literal('add'),
  kind: z.enum(memoryKinds),
  body: z.string(),
  why: z.string().optional().default('')
});
const strengthenOp = z.object({ op: z.literal('strengthen'), id: z.string().uuid() });
const weakenOp = z.object({ op: z.literal('weaken'), id: z.string().uuid() });
const archiveOp = z.object({ op: z.literal('archive'), id: z.string().uuid() });

export const memoryOpSchema = z.union([addOp, strengthenOp, weakenOp, archiveOp]);

const replySchema = z.object({
  ops: z.array(memoryOpSchema).max(3)
});

export type MemoryPromptRow = { id: string; kind: string; body: string; strength: number };

type Generate = (messages: readonly Message[], seed: number) => Promise<{ text: string }>;

export function memoryWritePrompt(recentTurnsText: string, currentItems: MemoryPromptRow[]): string {
  const lines = currentItems.length
    ? currentItems.map(item => `- ${item.id} [${item.kind}] (strength ${item.strength}) ${item.body}`).join('\n')
    : '(none)';
  return [
    'Reply with JSON only: {"ops":[...]}.',
    'Only lasting things about the person: how they like replies, what they are trying to do, routines, limits, stable facts.',
    'Never journal numbers, one-off requests, card numbers, passwords, or diagnoses.',
    'Return {"ops":[]} when unsure.',
    'Use strengthen, weaken, or archive with an existing id when the new text repeats or contradicts an item.',
    'At most 3 ops.',
    'Each op is one of:',
    '{"op":"add","kind":"preference"|"intent"|"routine"|"limit"|"fact"|"style","body":"...","why":"..."}',
    '{"op":"strengthen","id":"<uuid>"}',
    '{"op":"weaken","id":"<uuid>"}',
    '{"op":"archive","id":"<uuid>"}',
    '',
    'Current memory:',
    lines,
    '',
    'Recent chat:',
    recentTurnsText
  ].join('\n');
}

function stripFence(text: string): string {
  return text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
}

export async function proposeMemoryOps(
  generate: Generate,
  recentText: string,
  items: readonly MemoryPromptRow[]
): Promise<MemoryOp[]> {
  try {
    const generation = await generate([
      { role: 'system', content: 'You update lasting memory about one person. Reply with JSON only.' },
      { role: 'user', content: memoryWritePrompt(recentText, [...items]) }
    ], 67);
    const parsed = replySchema.parse(JSON.parse(stripFence(generation.text)));
    return parsed.ops.map(op => {
      if (op.op !== 'add') return { op: op.op, id: op.id };
      if (op.why) return { op: 'add', kind: op.kind, body: op.body, why: op.why };
      return { op: 'add', kind: op.kind, body: op.body };
    });
  } catch {
    return [];
  }
}
