import type { Pool } from 'pg';
import {
  deleteConversationNotes,
  insertConversationExchange,
  insertConversationNote,
  insertConversationTurn,
  listConversationNotes,
  listConversationTurns,
  type ConversationExchangeInsert
} from './store-adapter.js';

export async function listNotes(pool: Pool, workspace: string, owner: string) {
  return listConversationNotes(pool, workspace, owner);
}

export async function addNote(pool: Pool, workspace: string, owner: string, body: string) {
  return insertConversationNote(pool, workspace, owner, body.slice(0, 300));
}

export async function recentTurns(pool: Pool, workspace: string, owner: string, limit: number, threadId?: string) {
  const rows = await listConversationTurns(pool, workspace, owner, limit, threadId);
  return rows.reverse();
}

export async function storeExchange(
  pool: Pool, workspace: string, owner: string, exchange: ConversationExchangeInsert
) {
  return insertConversationExchange(pool, workspace, owner, exchange);
}

export async function storeTurn(
  pool: Pool,
  workspace: string,
  owner: string,
  role: 'user' | 'assistant',
  body: string,
  detail?: { spoken?: string; steps?: Array<{ label: string; ms?: number }>; ui?: unknown; clarify?: unknown },
  threadId?: string
) {
  await insertConversationTurn(pool, workspace, owner, role, body.slice(0, 2000), role === 'assistant' ? detail : undefined, threadId);
}

export async function deleteNote(pool: Pool, workspace: string, owner: string, body: string) {
  return deleteConversationNotes(pool, workspace, owner, body);
}
