import type { Pool } from 'pg';
import { selectMemoryForPrompt } from './memory-select.js';
import { learnEnabled, listMemory, markMemoryUsed } from './user-memory.js';

/** True only when a model is available and the learn switch is on. Background writes use this before proposeMemoryOps. */
export function shouldProposeMemory(generate: unknown, learn: boolean): boolean {
  return typeof generate === 'function' && learn;
}

/** Lines for the system prompt, or an empty string when learning is off or nothing was selected. */
export async function memoryLines(pool: Pool, workspace: string, owner: string, message: string): Promise<string> {
  if (!(await learnEnabled(pool, workspace, owner))) return '';
  const items = await listMemory(pool, workspace, owner);
  const selected = selectMemoryForPrompt(items, message, 12);
  if (!selected.length) return '';
  try {
    await markMemoryUsed(pool, workspace, owner, selected.map(item => item.id));
  } catch { /* stamping last use must not fail the turn */ }
  const lines = selected.map(item => `${item.kind}: ${item.body}`);
  return `About this person:\n${lines.join('\n')}`;
}
