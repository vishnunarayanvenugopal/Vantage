import type { Pool } from 'pg';
import type { Message } from '../../builder/src/contracts.js';
import { setThreadHeading } from './store-adapter.js';

export type ThreadHeadingGenerate = (
  messages: readonly Message[],
  seed: number
) => Promise<{ text: string; model: string }>;

const HEADING_MS = 8_000;

const headingPrompt = [
  'Reply with JSON only {"heading":"","summary":""}.',
  'Heading: a stable name for the whole thread, at most 6 words and 60 characters. Keep the existing title when it still fits. Do not use the latest question as the name. Do not mention one row, one item, or an amount.',
  'Summary: at most 80 characters. Name the tables or subjects in the thread. Do not retell the last message. Do not say the person added, asked, logged, or viewed.',
  'Do not invent numbers.'
].join(' ');

function boundOwner(workspace: string, owner: string) {
  if (workspace.length === 0 || owner.length === 0) {
    throw new Error('This read needs the caller owner and workspace');
  }
  return { workspace, owner };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => reject(new Error(`${label} deadline exceeded`)), ms);
    promise.then(
      value => { globalThis.clearTimeout(timer); resolve(value); },
      error => { globalThis.clearTimeout(timer); reject(error); }
    );
  });
}

function clip(value: string, max: number) {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : flat.slice(0, max);
}

function limitHeading(value: string) {
  const words = value.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 10);
  return words.join(' ').slice(0, 60).trim();
}

function limitSummary(value: string) {
  return value.replace(/\s+/g, ' ').trim().slice(0, 140).trim();
}

export function parseThreadHeading(text: string): { heading: string; summary: string } | undefined {
  const raw = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as { heading?: unknown; summary?: unknown };
  if (typeof record.heading !== 'string' || typeof record.summary !== 'string') return undefined;
  return { heading: limitHeading(record.heading), summary: limitSummary(record.summary) };
}

export async function writeThreadHeading(input: {
  pool: Pool;
  workspace: string;
  owner: string;
  threadId: string;
  generate: ThreadHeadingGenerate;
}): Promise<{ id: string; title: string; summary: string } | undefined> {
  const scope = boundOwner(input.workspace, input.owner);
  const { rows } = await input.pool.query<{ title: string; title_by: string; summary: string | null; turns: number }>(
    `SELECT title, title_by, summary,
            (SELECT count(*)::int FROM conversation_turns
              WHERE workspace=$2 AND owner=$3 AND thread_id=$1) AS turns
     FROM conversation_threads
     WHERE id=$1 AND workspace=$2 AND owner=$3`,
    [input.threadId, scope.workspace, scope.owner]
  );
  const row = rows[0];
  if (!row) return undefined;
  const turns = Number(row.turns);
  const boundary = turns > 0 && turns % 12 === 0;
  const summary = row.summary == null ? '' : String(row.summary);
  if (turns < 2) return undefined;
  if (turns !== 2 && !boundary && row.title_by === 'model' && summary.trim() !== '') return undefined;
  const titleLocked = row.title_by === 'person';
  if (titleLocked && summary.trim() !== '' && !boundary) return undefined;

  const recent = await input.pool.query<{ role: string; body: string }>(
    `SELECT role, body FROM conversation_turns
     WHERE workspace=$1 AND owner=$2 AND thread_id=$3
     ORDER BY id DESC
     LIMIT 6`,
    [scope.workspace, scope.owner, input.threadId]
  );
  const lines = recent.rows.slice().reverse().map(turn => `${turn.role}: ${clip(String(turn.body), 200)}`);
  let generation: { text: string };
  try {
    generation = await withTimeout(input.generate([
      { role: 'system', content: headingPrompt },
      {
        role: 'user',
        content: [
          `title: ${row.title}`,
          `title_by: ${row.title_by}`,
          `summary: ${summary}`,
          ...lines
        ].join('\n')
      }
    ], 61), HEADING_MS, 'thread heading');
  } catch {
    return undefined;
  }
  const parsed = parseThreadHeading(generation.text);
  if (!parsed) return undefined;
  return setThreadHeading(
    input.pool,
    scope.workspace,
    scope.owner,
    input.threadId,
    parsed.heading,
    parsed.summary,
    titleLocked
  );
}
