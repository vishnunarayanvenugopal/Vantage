/**
 * Reads a chat message for the personal assistant as a tool call. This is where the words of this product live:
 * tables, entries, goals and routines. The Voyage gateway takes this function as a plug-in (`deps.parse`) and knows
 * none of these words. Acknowledgements, confirmations and explicit tool calls are the gateway's job and are read
 * before this runs.
 *
 * Pure: it looks at the shape of the words only. A table is named in quotes, or as the single word after "table".
 * Anything the words do not settle is a clarifying reply, never a guess.
 */

export type AssistantIntent =
  | { kind: 'call'; tool: string; args: Record<string, unknown> }
  | { kind: 'noop'; message: string };

const WRITE_START = /^(add|log|record|save)\b/i;
const ROUTINE = /\broutines?\b|\bwhat'?s next\b/i;
const GOAL = /\bgoals?\b/i;
const TABLES = /\btables\b/i;
const ENTRIES = /\b(entries|entry|rows?)\b/i;

const NAME_A_TABLE = 'Name the table in quotes, for example: show entries in table "Reading".';
const CLARIFY = `I can list tables, show entries or goals for a table, show the next routine, or add an entry to a table. ${NAME_A_TABLE}`;

export function parsePersonalAssistantIntent(text: string): AssistantIntent {
  const clean = text.trim();
  const tableName = tableNameOf(clean);
  if (WRITE_START.test(clean)) {
    return tableName ? { kind: 'call', tool: 'entries.ingest', args: { tableName, text: clean } } : { kind: 'noop', message: NAME_A_TABLE };
  }
  if (ROUTINE.test(clean)) return { kind: 'call', tool: 'routines.next', args: {} };
  if (GOAL.test(clean)) {
    return tableName ? { kind: 'call', tool: 'goals.evaluate', args: { tableName } } : { kind: 'noop', message: NAME_A_TABLE };
  }
  if (TABLES.test(clean)) return { kind: 'call', tool: 'tables.list', args: {} };
  if (ENTRIES.test(clean)) {
    return tableName ? { kind: 'call', tool: 'entries.query', args: { tableName } } : { kind: 'noop', message: NAME_A_TABLE };
  }
  return { kind: 'noop', message: CLARIFY };
}

function tableNameOf(text: string): string | undefined {
  const quoted = /"([^"\n]{1,120})"/.exec(text);
  if (quoted) return quoted[1]!.trim() || undefined;
  return /\btable\s+([A-Za-z0-9][\w-]{0,119})/i.exec(text)?.[1];
}
