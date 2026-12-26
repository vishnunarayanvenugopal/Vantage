import type { Pool } from 'pg';
import { dayWindow, listUpcomingCalendarEventsForUser, localDayOf, listCalendarSources } from './calendar-sync.js';
import { runExpiryWatchdogForUser, type WatchItem } from './expiry-watchdog.js';
import { generateEmailDigestForUser, readEmailSync } from './gmail-sync.js';
import { listTrackers } from './trackers.js';
import { selectTrackerEntriesBetween } from './store-adapter.js';

/**
 * A proactive morning and evening message per person. Code knows a day, a time window, an event, an item that is due
 * and a count of rows. It knows no subject: every name shown is stored data the person typed.
 * Nothing here calls a model. Every number comes from stored rows or a connected source.
 */

export type DailyRhythmConfig = {
  enabled: boolean;
  morningTime: string;
  eveningTime: string;
  timeZone: string;
  lastMorningDate?: string;
  lastEveningDate?: string;
};

export type BriefKind = 'morning' | 'evening';
export type Brief = { kind: BriefKind; date: string; text: string; archivableMessageIds?: string[] };

export const DEFAULT_DAILY_RHYTHM: DailyRhythmConfig = { enabled: true, morningTime: '07:30', eveningTime: '21:30', timeZone: 'Asia/Kolkata' };

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const BRIEF_WINDOW_MINUTES = 59;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone.trim()) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

export function normalizeDailyRhythm(raw: unknown): DailyRhythmConfig {
  const r = isRecord(raw) ? raw : {};
  const config: DailyRhythmConfig = {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_DAILY_RHYTHM.enabled,
    morningTime: typeof r.morningTime === 'string' && TIME.test(r.morningTime) ? r.morningTime : DEFAULT_DAILY_RHYTHM.morningTime,
    eveningTime: typeof r.eveningTime === 'string' && TIME.test(r.eveningTime) ? r.eveningTime : DEFAULT_DAILY_RHYTHM.eveningTime,
    timeZone: isValidTimeZone(r.timeZone) ? r.timeZone : DEFAULT_DAILY_RHYTHM.timeZone
  };
  if (typeof r.lastMorningDate === 'string' && DAY.test(r.lastMorningDate)) config.lastMorningDate = r.lastMorningDate;
  if (typeof r.lastEveningDate === 'string' && DAY.test(r.lastEveningDate)) config.lastEveningDate = r.lastEveningDate;
  return config;
}

export function readDailyRhythmFrom(value: unknown, owner: string): DailyRhythmConfig {
  const byUser = isRecord(value) && isRecord(value.dailyRhythmByUser) ? value.dailyRhythmByUser : {};
  return normalizeDailyRhythm(byUser[owner]);
}

function localMinutes(now: Date, timeZone: string): { day: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0');
  return { day: localDayOf(now.getTime(), timeZone), minutes: (get('hour') % 24) * 60 + get('minute') };
}

/** Pure. True when the brief is on, the local clock is inside [scheduled, scheduled + 59m], and it was not sent today. */
export function shouldTriggerBrief(config: DailyRhythmConfig, now: Date, kind: BriefKind): boolean {
  if (!config.enabled) return false;
  const scheduled = kind === 'morning' ? config.morningTime : config.eveningTime;
  const match = TIME.exec(scheduled);
  if (!match || !isValidTimeZone(config.timeZone)) return false;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const local = localMinutes(now, config.timeZone);
  if (local.minutes < start || local.minutes > start + BRIEF_WINDOW_MINUTES) return false;
  const last = kind === 'morning' ? config.lastMorningDate : config.lastEveningDate;
  return last !== local.day;
}

/** The brief that is due now, if any. Morning wins when both windows overlap. */
export function dueBriefKind(config: DailyRhythmConfig, now: Date): BriefKind | null {
  if (shouldTriggerBrief(config, now, 'morning')) return 'morning';
  if (shouldTriggerBrief(config, now, 'evening')) return 'evening';
  return null;
}

async function readProfile(pool: Pool, workspace: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  return isRecord(rows[0]?.value) ? { ...rows[0].value } : {};
}

export async function readDailyRhythm(pool: Pool, workspace: string, owner: string): Promise<DailyRhythmConfig> {
  return readDailyRhythmFrom(await readProfile(pool, workspace), owner);
}

export type DailyRhythmChange = { enabled?: boolean | undefined; morningTime?: string | undefined; eveningTime?: string | undefined; timeZone?: string | undefined; markSentKind?: BriefKind | undefined; markSentDate?: string | undefined };

export async function updateDailyRhythm(pool: Pool, workspace: string, owner: string, change: DailyRhythmChange): Promise<DailyRhythmConfig> {
  if (change.morningTime !== undefined && !TIME.test(change.morningTime)) throw new Error('Morning time must be HH:MM.');
  if (change.eveningTime !== undefined && !TIME.test(change.eveningTime)) throw new Error('Evening time must be HH:MM.');
  if (change.timeZone !== undefined && !isValidTimeZone(change.timeZone)) throw new Error('Unknown time zone.');
  if (change.markSentDate !== undefined && !DAY.test(change.markSentDate)) throw new Error('Sent date must be YYYY-MM-DD.');
  const profile = await readProfile(pool, workspace);
  const next = readDailyRhythmFrom(profile, owner);
  if (change.enabled !== undefined) next.enabled = change.enabled;
  if (change.morningTime !== undefined) next.morningTime = change.morningTime;
  if (change.eveningTime !== undefined) next.eveningTime = change.eveningTime;
  if (change.timeZone !== undefined) next.timeZone = change.timeZone;
  if (change.markSentKind) {
    const date = change.markSentDate ?? localDayOf(Date.now(), next.timeZone);
    if (change.markSentKind === 'morning') next.lastMorningDate = date; else next.lastEveningDate = date;
  }
  const byUser = isRecord(profile.dailyRhythmByUser) ? { ...profile.dailyRhythmByUser } : {};
  byUser[owner] = next;
  profile.dailyRhythmByUser = byUser;
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(profile)]
  );
  return next;
}

/* ---------- Text ---------- */

function clock(iso: string, timeZone: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
}

function dueLine(item: WatchItem): string {
  const when = item.daysAway < 0 ? `${-item.daysAway}d overdue` : item.daysAway === 0 ? 'today' : item.daysAway === 1 ? 'tomorrow' : `in ${item.daysAway}d`;
  return `• ${item.title} (${item.date}, ${when})`;
}

async function watchItems(pool: Pool, workspace: string, owner: string, today: string, urgencies: ReadonlyArray<WatchItem['urgency']>): Promise<WatchItem[]> {
  const scan = await runExpiryWatchdogForUser(pool, workspace, owner, today);
  return scan.items.filter(i => urgencies.includes(i.urgency));
}

export type BriefDeps = { pool: Pool; workspace: string; owner: string; now?: Date };

export async function buildMorningBriefForUser(deps: BriefDeps): Promise<Brief> {
  const { pool, workspace, owner } = deps;
  const config = await readDailyRhythm(pool, workspace, owner).catch(() => DEFAULT_DAILY_RHYTHM);
  const timeZone = config.timeZone;
  const date = localDayOf((deps.now ?? new Date()).getTime(), timeZone);
  const sections: string[] = [`☀️ Good morning · ${date}`];
  let archivableMessageIds: string[] = [];

  try {
    const sources = await listCalendarSources(pool, workspace, owner);
    if (sources.some(s => s.enabled)) {
      const day = await listUpcomingCalendarEventsForUser(pool, workspace, owner, { day: date, timeZone, now: (deps.now ?? new Date()).getTime() });
      const lines = day.events.length
        ? day.events.map(e => `• ${e.allDay ? 'All day' : `${clock(e.start, timeZone)}–${clock(e.end, timeZone)}`} ${e.title}`)
        : ['• Nothing scheduled'];
      const free = day.freeSlots.slice(0, 3).map(s => `${clock(s.start, timeZone)}–${clock(s.end, timeZone)} (${s.minutes}m)`);
      sections.push(['📅 Today', ...lines, ...(free.length ? [`Free: ${free.join(', ')}`] : [])].join('\n'));
    }
  } catch { /* Calendar is optional. */ }

  try {
    const items = await watchItems(pool, workspace, owner, date, ['overdue', 'due_1d', 'due_7d']);
    if (items.length) sections.push(['⏳ Coming up', ...items.slice(0, 8).map(dueLine)].join('\n'));
  } catch { /* Watchdog is optional. */ }

  try {
    const sync = await readEmailSync(pool, workspace, owner);
    if (sync.enabled) {
      const digest = await generateEmailDigestForUser({ pool, workspace, owner });
      archivableMessageIds = digest.archivableMessageIds;
      sections.push(`📬 Inbox: ${digest.directItems.length} direct, ${digest.bulkItems.length} bulk${archivableMessageIds.length ? ` (${archivableMessageIds.length} can be archived)` : ''}`);
    }
  } catch { /* Gmail is optional. */ }

  if (sections.length === 1) sections.push('Nothing connected or due yet. Connect a calendar or inbox, or add a date to a table.');
  return { kind: 'morning', date, text: sections.join('\n\n'), archivableMessageIds };
}

export async function buildEveningBriefForUser(deps: BriefDeps): Promise<Brief> {
  const { pool, workspace, owner } = deps;
  const now = deps.now ?? new Date();
  const config = await readDailyRhythm(pool, workspace, owner).catch(() => DEFAULT_DAILY_RHYTHM);
  const timeZone = config.timeZone;
  const date = localDayOf(now.getTime(), timeZone);
  const sections: string[] = [`🌙 Evening check-in · ${date}`];

  try {
    const { startMs, endMs } = dayWindow(date, timeZone);
    const trackers = await listTrackers(pool, workspace, owner);
    const lines: string[] = [];
    for (const tr of trackers) {
      const rows = await selectTrackerEntriesBetween(pool, workspace, owner, tr.name, new Date(startMs).toISOString(), new Date(endMs).toISOString()).catch(() => []);
      lines.push(`• ${tr.name}: ${rows.length} ${rows.length === 1 ? 'entry' : 'entries'} today`);
    }
    if (lines.length) sections.push(['📝 Logged today', ...lines].join('\n'));
  } catch { /* Tables are optional. */ }

  try {
    const items = (await watchItems(pool, workspace, owner, date, ['overdue', 'due_1d'])).filter(i => i.daysAway <= 1);
    if (items.length) sections.push(['⏳ Due by tomorrow', ...items.slice(0, 8).map(dueLine)].join('\n'));
  } catch { /* Watchdog is optional. */ }

  if (sections.length === 1) sections.push('All quiet. Nothing logged and nothing due.');
  return { kind: 'evening', date, text: sections.join('\n\n') };
}
