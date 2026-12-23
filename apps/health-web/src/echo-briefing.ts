import type { Pool } from 'pg';
import { z } from 'zod';
import { dateInZone } from '@life-os/health-contracts';
import { cleanSpeechText, sendAlexaOutboundSpeech, spokenAccountLabel } from './alexa-bridge.js';
import { buildFocusStrip } from './focus-strip.js';
import { dispatchNotificationToChannels, readNotificationPreferences, type NotificationChannel } from './reminder-notifications.js';

/**
 * Proactive Morning (8 AM) & Evening (9 PM) Echo Briefings.
 * 100% deterministic over stored tables & goals (zero LLM tokens, zero subject words).
 */

export const echoBriefingPatchSchema = z.strictObject({
  enabled: z.boolean(),
  morningHour: z.number().int().min(5).max(12).optional(),
  eveningHour: z.number().int().min(17).max(23).optional(),
  timeZone: z.string().trim().min(1).max(64).optional()
});
export type EchoBriefingPatch = z.infer<typeof echoBriefingPatchSchema>;

export type EchoBriefingStored = {
  enabled: boolean;
  morningHour: number;
  eveningHour: number;
  timeZone: string;
  lastMorningDate?: string | undefined;
  lastEveningDate?: string | undefined;
  updatedAt: string;
};

export type EchoBriefingPublicStatus = {
  enabled: boolean;
  morningHour: number;
  eveningHour: number;
  timeZone: string;
};

function parseStoredBriefing(raw: unknown): EchoBriefingStored {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const morningHour =
    typeof rec.morningHour === 'number' && Number.isInteger(rec.morningHour) && rec.morningHour >= 5 && rec.morningHour <= 12
      ? rec.morningHour
      : 8;
  const eveningHour =
    typeof rec.eveningHour === 'number' && Number.isInteger(rec.eveningHour) && rec.eveningHour >= 17 && rec.eveningHour <= 23
      ? rec.eveningHour
      : 21;
  const timeZone = typeof rec.timeZone === 'string' && rec.timeZone.trim() ? rec.timeZone.trim() : 'Asia/Kolkata';
  return {
    enabled: Boolean(rec.enabled),
    morningHour,
    eveningHour,
    timeZone,
    lastMorningDate: typeof rec.lastMorningDate === 'string' ? rec.lastMorningDate : undefined,
    lastEveningDate: typeof rec.lastEveningDate === 'string' ? rec.lastEveningDate : undefined,
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date(0).toISOString()
  };
}

export async function readEchoBriefingStatus(
  pool: Pool,
  workspace: string,
  username: string
): Promise<EchoBriefingPublicStatus> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  const root = rows[0]?.value && typeof rows[0].value === 'object' ? (rows[0].value as Record<string, unknown>) : {};
  const alexa = root.alexa && typeof root.alexa === 'object' ? (root.alexa as Record<string, unknown>) : {};
  const byUser = alexa.briefingsByUser && typeof alexa.briefingsByUser === 'object'
    ? (alexa.briefingsByUser as Record<string, unknown>)
    : {};
  const parsed = parseStoredBriefing(byUser[username]);
  return {
    enabled: parsed.enabled,
    morningHour: parsed.morningHour,
    eveningHour: parsed.eveningHour,
    timeZone: parsed.timeZone
  };
}

export async function saveEchoBriefingSettings(
  pool: Pool,
  workspace: string,
  username: string,
  patch: EchoBriefingPatch
): Promise<EchoBriefingPublicStatus> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  const existing = rows[0]?.value && typeof rows[0].value === 'object' && !Array.isArray(rows[0].value)
    ? { ...(rows[0].value as Record<string, unknown>) }
    : {};
  const alexaObj = existing.alexa && typeof existing.alexa === 'object' && !Array.isArray(existing.alexa)
    ? { ...(existing.alexa as Record<string, unknown>) }
    : {};
  const prevByUser = alexaObj.briefingsByUser && typeof alexaObj.briefingsByUser === 'object' && !Array.isArray(alexaObj.briefingsByUser)
    ? { ...(alexaObj.briefingsByUser as Record<string, unknown>) }
    : {};
  const prev = parseStoredBriefing(prevByUser[username]);

  const next: EchoBriefingStored = {
    enabled: patch.enabled,
    morningHour: patch.morningHour ?? prev.morningHour,
    eveningHour: patch.eveningHour ?? prev.eveningHour,
    timeZone: patch.timeZone ?? prev.timeZone,
    ...(prev.lastMorningDate ? { lastMorningDate: prev.lastMorningDate } : {}),
    ...(prev.lastEveningDate ? { lastEveningDate: prev.lastEveningDate } : {}),
    updatedAt: new Date().toISOString()
  };

  const nextValue = {
    ...existing,
    alexa: {
      ...alexaObj,
      briefingsByUser: {
        ...prevByUser,
        [username]: next
      }
    }
  };

  await pool.query(
    `INSERT INTO personal_profile (workspace, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (workspace)
     DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [workspace, JSON.stringify(nextValue)]
  );

  return {
    enabled: next.enabled,
    morningHour: next.morningHour,
    eveningHour: next.eveningHour,
    timeZone: next.timeZone
  };
}

function formatNum(val: number, unit: string): string {
  const str = Number.isInteger(val) ? String(val) : String(Number(val.toFixed(1)));
  return unit ? `${str} ${unit}` : str;
}

export async function buildDeterministicEchoBriefing(
  pool: Pool,
  workspace: string,
  username: string,
  kind: 'morning' | 'evening',
  timeZone = 'Asia/Kolkata',
  now = new Date()
): Promise<string> {
  let today: string;
  try {
    today = dateInZone(now.toISOString(), timeZone);
  } catch {
    today = dateInZone(now.toISOString(), 'UTC');
  }

  const name = spokenAccountLabel(username);
  const focus = await buildFocusStrip(pool, workspace, username, today, 4);

  if (kind === 'morning') {
    if (!focus.items.length) {
      return cleanSpeechText(
        `Good morning ${name}. Vantage is ready for your day. Say Alexa, open my vantage anytime to record entries or check progress.`
      );
    }
    const parts = focus.items.slice(0, 3).map(item => {
      const targetPhrase =
        item.comparator === 'between'
          ? `between ${formatNum(item.target, '')} and ${formatNum(item.upperTarget ?? item.target, item.unit)}`
          : `${item.comparator === 'at-most' ? 'up to' : 'at least'} ${formatNum(item.target, item.unit)}`;
      return `${item.label} in ${item.table} (${targetPhrase})`;
    });
    return cleanSpeechText(
      `Good morning ${name}. Today's Vantage focus: ${parts.join('; ')}. Have a great day!`
    );
  }

  // Evening check-in
  if (!focus.items.length) {
    return cleanSpeechText(
      `Good evening ${name}. Say Alexa, open my vantage if you have any entries left to record for today.`
    );
  }
  const openActionable = focus.items.filter(
    item => !item.satisfied && (item.comparator === 'at-least' || (item.comparator === 'between' && item.remaining > 0))
  );
  const metCount = focus.items.filter(item => item.satisfied).length;

  if (!openActionable.length) {
    const first = focus.items[0]!;
    const progressDetail =
      first.comparator === 'between'
        ? `at ${formatNum(first.actual, first.unit)} (target between ${formatNum(first.target, '')} and ${formatNum(first.upperTarget ?? first.target, first.unit)})`
        : `at ${formatNum(first.actual, first.unit)} of ${formatNum(first.target, first.unit)}`;
    return cleanSpeechText(
      `Good evening ${name}. Nice work today — ${first.label} in ${first.table} is ${progressDetail}. Say Alexa, open my vantage to log anything final.`
    );
  }

  const gaps = openActionable.slice(0, 2).map(
    item => `${formatNum(item.remaining, item.unit)} left on ${item.label} in ${item.table}`
  );
  const metPrefix = metCount > 0 ? `${metCount} ${metCount === 1 ? 'goal' : 'goals'} met so far. ` : '';
  return cleanSpeechText(
    `Good evening ${name}. ${metPrefix}Still open tonight: ${gaps.join(', and ')}. Say Alexa, open my vantage to log before bed.`
  );
}

function currentHourInZone(now: Date, timeZone: string): number {
  try {
    const formatted = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hour12: false
    }).format(now);
    const hr = Number.parseInt(formatted, 10);
    return Number.isFinite(hr) ? hr % 24 : now.getUTCHours();
  } catch {
    return now.getUTCHours();
  }
}

async function markBriefingDelivered(
  pool: Pool,
  workspace: string,
  username: string,
  kind: 'morning' | 'evening',
  localDate: string
): Promise<void> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  const existing = rows[0]?.value && typeof rows[0].value === 'object' && !Array.isArray(rows[0].value)
    ? { ...(rows[0].value as Record<string, unknown>) }
    : null;
  if (!existing) return;
  const alexaObj = existing.alexa && typeof existing.alexa === 'object' && !Array.isArray(existing.alexa)
    ? { ...(existing.alexa as Record<string, unknown>) }
    : null;
  if (!alexaObj) return;
  const prevByUser = alexaObj.briefingsByUser && typeof alexaObj.briefingsByUser === 'object' && !Array.isArray(alexaObj.briefingsByUser)
    ? { ...(alexaObj.briefingsByUser as Record<string, unknown>) }
    : {};
  const prev = parseStoredBriefing(prevByUser[username]);
  const updated: EchoBriefingStored = {
    ...prev,
    ...(kind === 'morning' ? { lastMorningDate: localDate } : { lastEveningDate: localDate }),
    updatedAt: new Date().toISOString()
  };
  await pool.query(
    'UPDATE personal_profile SET value = $2::jsonb, updated_at = now() WHERE workspace = $1',
    [
      workspace,
      JSON.stringify({
        ...existing,
        alexa: { ...alexaObj, briefingsByUser: { ...prevByUser, [username]: updated } }
      })
    ]
  );
}

export async function runScheduledEchoBriefings(
  pool: Pool,
  now = new Date(),
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  const { rows } = await pool.query<{ workspace: string; value: unknown }>(
    `SELECT workspace, value
       FROM personal_profile
      WHERE value->'alexa' ? 'briefingsByUser'
      LIMIT 100`
  );
  let sentCount = 0;
  for (const row of rows) {
    const root = row.value && typeof row.value === 'object' ? (row.value as Record<string, unknown>) : {};
    const alexa = root.alexa && typeof root.alexa === 'object' ? (root.alexa as Record<string, unknown>) : {};
    const byUser = alexa.briefingsByUser && typeof alexa.briefingsByUser === 'object'
      ? (alexa.briefingsByUser as Record<string, unknown>)
      : {};

    for (const [username, rawCfg] of Object.entries(byUser)) {
      const cfg = parseStoredBriefing(rawCfg);
      if (!cfg.enabled) continue;
      let localDate: string;
      try {
        localDate = dateInZone(now.toISOString(), cfg.timeZone);
      } catch {
        localDate = dateInZone(now.toISOString(), 'UTC');
      }
      const hour = currentHourInZone(now, cfg.timeZone);
      let kind: 'morning' | 'evening' | null = null;
      if (hour === cfg.morningHour && cfg.lastMorningDate !== localDate) {
        kind = 'morning';
      } else if (hour === cfg.eveningHour && cfg.lastEveningDate !== localDate) {
        kind = 'evening';
      }
      if (!kind) continue;

      try {
        const text = await buildDeterministicEchoBriefing(pool, row.workspace, username, kind, cfg.timeZone, now);
        const prefs = await readNotificationPreferences(pool, row.workspace, username).catch(() => null);
        const channels: NotificationChannel[] =
          prefs && prefs.updatedAt !== new Date(0).toISOString() && prefs.preferredChannels.length
            ? prefs.preferredChannels
            : ['voice'];
        await dispatchNotificationToChannels(
          pool,
          row.workspace,
          username,
          {
            kind: 'checkin',
            title: kind === 'morning' ? 'Morning Focus Check-in' : 'Evening Progress Check-in',
            body: text,
            scheduledFor: `${String(hour).padStart(2, '0')}:00`
          },
          channels,
          fetchImpl
        );
        await markBriefingDelivered(pool, row.workspace, username, kind, localDate);
        sentCount += 1;
      } catch {
        // Non-fatal if channel is temporarily offline.
      }
    }
  }
  return sentCount;
}

const BRIEFING_CHECK_INTERVAL_MS = 15 * 60 * 1000;
let briefingTimer: ReturnType<typeof setInterval> | undefined;

export function startEchoBriefings(pool: Pool): void {
  if (briefingTimer) return;
  briefingTimer = setInterval(() => {
    void runScheduledEchoBriefings(pool).catch(() => {
      // Non-fatal background check
    });
  }, BRIEFING_CHECK_INTERVAL_MS);
  briefingTimer.unref();
}

export function stopEchoBriefings(): void {
  if (briefingTimer) clearInterval(briefingTimer);
  briefingTimer = undefined;
}
