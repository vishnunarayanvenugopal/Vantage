import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { loadPendingRows } from './conversation-pending.js';
import { dispatchNotificationToChannels, readNotificationPreferences } from './reminder-notifications.js';

/**
 * Generic Unresolved Turn & Clarifying-Question Follow-Up Watchdog.
 * Ensures that whenever Vantage asks a clarifying question on an unsaved log
 * OR stages a pending confirmation awaiting user acknowledgment, it is NEVER silently lost:
 * - Tracks awaiting_ack turns per user
 * - Automatically marks them resolved as soon as the user replies or confirms
 * - Sends one gentle proactive follow-up nudge after ~18 minutes if still unacknowledged.
 * Code knows shapes; data knows subjects.
 */

export type UnresolvedTurnFollowup = {
  id: string;
  workspace: string;
  owner: string;
  threadId: string | null;
  kind: 'pending_confirm' | 'clarifying_question';
  userMessage: string;
  assistantPrompt: string;
  status: 'awaiting_ack' | 'followed_up' | 'resolved' | 'dismissed';
  followupSentAt: string | null;
  createdAt: string;
};

const checkedPools = new WeakSet<Pool>();

export async function ensureUnresolvedFollowupTable(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM unresolved_turn_followups LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Fallback for unmigrated local test pools
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS unresolved_turn_followups (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        thread_id text,
        kind text NOT NULL CHECK (kind IN ('pending_confirm', 'clarifying_question')),
        user_message text NOT NULL,
        assistant_prompt text NOT NULL,
        status text NOT NULL DEFAULT 'awaiting_ack' CHECK (status IN ('awaiting_ack', 'followed_up', 'resolved', 'dismissed')),
        followup_sent_at timestamptz,
        resolved_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    checkedPools.add(pool);
  } catch {
    // Relies on 044 migration
  }
}

function mapFollowupRow(row: Record<string, unknown>): UnresolvedTurnFollowup {
  const kind = row.kind === 'pending_confirm' ? 'pending_confirm' : 'clarifying_question';
  const st =
    row.status === 'followed_up' || row.status === 'resolved' || row.status === 'dismissed'
      ? row.status
      : 'awaiting_ack';
  return {
    id: String(row.id),
    workspace: String(row.workspace ?? ''),
    owner: String(row.owner ?? ''),
    threadId: typeof row.thread_id === 'string' && row.thread_id ? row.thread_id : null,
    kind,
    userMessage: String(row.user_message ?? ''),
    assistantPrompt: String(row.assistant_prompt ?? ''),
    status: st,
    followupSentAt:
      row.followup_sent_at instanceof Date
        ? row.followup_sent_at.toISOString()
        : typeof row.followup_sent_at === 'string'
          ? row.followup_sent_at
          : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? '')
  };
}

/** Detect if an assistant reply ended by asking the user a clarifying question about an unsaved or incomplete input. */
export function looksLikeClarifyingQuestion(userMessage: string, assistantReply: string, hadSavedRows: boolean): boolean {
  const u = userMessage.trim();
  const a = assistantReply.trim();
  if (!u || !a || u.length < 2) return false;
  // Pure greetings or general informational questions from the user are not unlogged entries
  if (/^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|undo)\b/i.test(u) && u.length < 20) return false;
  if (/\?$/.test(u) && hadSavedRows === false && !/\b(add|log|record|remind|save|update|remove|delete)\b/i.test(u)) {
    return false;
  }
  const firstParagraph = (a.split('\n')[0] ?? a).trim();
  if (!/\?/.test(firstParagraph)) return false;
  // If nothing was saved, OR if partial batch saved while explicitly asking "which ... / how much ... / could you tell me ..."
  if (!hadSavedRows) return true;
  return /\b(which|how much|how many|what time|could you|please say|shall i|tell me)\b/i.test(firstParagraph);
}

/**
 * Called at the completion of every user chat turn:
 * 1. Resolves any prior open follow-ups for this user (since they just engaged in chat).
 * 2. If THIS turn left a staged pending confirmation OR an unanswered clarifying question, records a fresh awaiting_ack item.
 */
export async function syncTurnFollowupAfterChat(
  pool: Pool,
  input: {
    workspace: string;
    owner: string;
    threadId?: string | null | undefined;
    userMessage: string;
    assistantReply: string;
    hasPending: boolean;
    pendingSummary?: string | null | undefined;
    hadSavedRows: boolean;
  }
): Promise<UnresolvedTurnFollowup | null> {
  await ensureUnresolvedFollowupTable(pool);

  // Resolve prior open follow-ups because the user just interacted
  await pool
    .query(
      `UPDATE unresolved_turn_followups
          SET status = 'resolved', resolved_at = now(), updated_at = now()
        WHERE workspace = $1
          AND lower(owner) = lower($2)
          AND status IN ('awaiting_ack', 'followed_up')`,
      [input.workspace, input.owner]
    )
    .catch(() => null);

  let kind: 'pending_confirm' | 'clarifying_question' | null = null;
  let promptText = '';

  if (input.hasPending) {
    kind = 'pending_confirm';
    promptText =
      (input.pendingSummary && input.pendingSummary.trim()) ||
      (input.assistantReply.split('\n')[0] ?? input.assistantReply).trim();
  } else if (looksLikeClarifyingQuestion(input.userMessage, input.assistantReply, input.hadSavedRows)) {
    kind = 'clarifying_question';
    promptText = (input.assistantReply.split('\n')[0] ?? input.assistantReply).trim();
  }

  if (!kind || !promptText) return null;

  const id = randomUUID();
  const { rows } = await pool
    .query<Record<string, unknown>>(
      `INSERT INTO unresolved_turn_followups
         (id, workspace, owner, thread_id, kind, user_message, assistant_prompt, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'awaiting_ack')
       RETURNING *`,
      [
        id,
        input.workspace,
        input.owner,
        input.threadId ?? null,
        kind,
        input.userMessage.trim().slice(0, 600),
        promptText.slice(0, 600)
      ]
    )
    .catch(() => ({ rows: [] as Record<string, unknown>[] }));

  return rows[0] ? mapFollowupRow(rows[0]) : null;
}

export async function listOpenTurnFollowups(
  pool: Pool,
  workspace: string,
  owner: string
): Promise<UnresolvedTurnFollowup[]> {
  await ensureUnresolvedFollowupTable(pool);
  const { rows } = await pool
    .query<Record<string, unknown>>(
      `SELECT * FROM unresolved_turn_followups
        WHERE workspace = $1
          AND lower(owner) = lower($2)
          AND status IN ('awaiting_ack', 'followed_up')
          AND created_at > now() - interval '24 hours'
        ORDER BY created_at DESC
        LIMIT 10`,
      [workspace, owner]
    )
    .catch(() => ({ rows: [] as Record<string, unknown>[] }));
  return rows.map(mapFollowupRow);
}

export async function resolveTurnFollowupById(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string,
  action: 'resolved' | 'dismissed' = 'resolved'
): Promise<UnresolvedTurnFollowup | null> {
  await ensureUnresolvedFollowupTable(pool);
  const { rows } = await pool
    .query<Record<string, unknown>>(
      `UPDATE unresolved_turn_followups
          SET status = $4, resolved_at = now(), updated_at = now()
        WHERE id = $1 AND workspace = $2 AND lower(owner) = lower($3)
        RETURNING *`,
      [id, workspace, owner, action]
    )
    .catch(() => ({ rows: [] as Record<string, unknown>[] }));
  return rows[0] ? mapFollowupRow(rows[0]) : null;
}

/**
 * Periodic background check (runs every 60s):
 * Finds awaiting_ack items sitting unanswered for >= 18 minutes (and < 10 hours)
 * and sends ONE gentle follow-up nudge with 1-tap resolution buttons so entries are never lost.
 */
export async function runUnresolvedFollowupWatchdog(
  pool: Pool,
  followUpDelayMinutes = 18,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  await ensureUnresolvedFollowupTable(pool);
  const mins = Math.max(2, Math.min(180, Math.round(followUpDelayMinutes)));
  const { rows } = await pool
    .query<Record<string, unknown>>(
      `SELECT * FROM unresolved_turn_followups
        WHERE status = 'awaiting_ack'
          AND followup_sent_at IS NULL
          AND created_at <= now() - ($1::text || ' minutes')::interval
          AND created_at >= now() - interval '10 hours'
        ORDER BY created_at ASC
        LIMIT 25`,
      [String(mins)]
    )
    .catch(() => ({ rows: [] as Record<string, unknown>[] }));

  let nudged = 0;
  for (const raw of rows) {
    const item = mapFollowupRow(raw);
    if (!item.workspace || !item.owner) continue;

    // If pending_confirm, verify there is still an active pending item for this workspace
    if (item.kind === 'pending_confirm') {
      const stillPending = await loadPendingRows(pool, item.workspace).catch(() => []);
      if (!stillPending.length) {
        await resolveTurnFollowupById(pool, item.workspace, item.owner, item.id, 'resolved');
        continue;
      }
    }

    const claimed = await pool
      .query(
        `UPDATE unresolved_turn_followups
            SET status = 'followed_up', followup_sent_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'awaiting_ack'
          RETURNING id`,
        [item.id]
      )
      .catch(() => ({ rowCount: 0 }));
    if ((claimed.rowCount ?? 0) === 0) continue;

    const prefs = await readNotificationPreferences(pool, item.workspace, item.owner).catch(() => null);
    const channels = prefs?.preferredChannels?.filter(c => c !== 'voice') ?? ['messaging'];
    const targetChannels = channels.length ? channels : (['messaging'] as const);

    const shortUser = item.userMessage.replace(/\s+/g, ' ').slice(0, 140);
    const title =
      item.kind === 'pending_confirm'
        ? 'Waiting for your confirmation to save'
        : 'Quick follow-up so your entry is not missed';
    const body =
      item.kind === 'pending_confirm'
        ? `You sent: “${shortUser}”\n${item.assistantPrompt}`
        : `Earlier you sent: “${shortUser}”\nVantage asked: ${item.assistantPrompt}`;

    await dispatchNotificationToChannels(
      pool,
      item.workspace,
      item.owner,
      {
        kind: 'unresolved_followup',
        title,
        body,
        visualPayload: {
          followupId: item.id,
          followupKind: item.kind,
          userMessage: item.userMessage,
          assistantPrompt: item.assistantPrompt
        }
      },
      [...targetChannels],
      fetchImpl
    ).catch(() => null);

    nudged += 1;
  }

  return nudged;
}
