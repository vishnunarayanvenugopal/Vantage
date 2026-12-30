import type { Pool } from 'pg';
import { dayWindow, listUpcomingCalendarEventsForUser, localDayOf, listCalendarSources } from './calendar-sync.js';
import { runExpiryWatchdogForUser, type WatchItem } from './expiry-watchdog.js';
import { generateEmailDigestForUser, readEmailSync, type EmailDigest } from './gmail-sync.js';
import { listRoutines, routineNext } from './routines.js';
import { listTrackers } from './trackers.js';
import { selectTrackerEntriesBetween } from './store-adapter.js';
import { readActiveGoals, readStaleTrackers } from './daily-signals.js';

/**
 * A proactive morning and evening message per person. Code knows a day, a time window, an event, an item that is due
 * and a count of rows. It knows no subject: every name shown is stored data the person typed.
 * Nothing here calls a model. Every number comes from stored rows or a connected source.
 */

/** The sections of the morning brief a person can mute. Each one is its own read; a muted one is never read. */
export const DAILY_SECTIONS = ['calendar', 'watchdog', 'inbox', 'routines', 'goals', 'stale'] as const;
export type DailySection = (typeof DAILY_SECTIONS)[number];

export type DailyRhythmConfig = {
  enabled: boolean;
  morningTime: string;
  eveningTime: string;
  timeZone: string;
  lastMorningDate?: string;
  lastEveningDate?: string;
  /** Sections of the morning brief the person has muted. Only names in DAILY_SECTIONS are kept. */
  mutedSections?: string[];
  /** A local day (YYYY-MM-DD) on which no brief is sent. */
  skipDate?: string;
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
  if (Array.isArray(r.mutedSections)) config.mutedSections = mutedList(r.mutedSections);
  if (typeof r.skipDate === 'string' && DAY.test(r.skipDate)) config.skipDate = r.skipDate;
  return config;
}

/** Keeps only known section names, once each, in the order they are listed in DAILY_SECTIONS. */
function mutedList(raw: unknown[]): string[] {
  return DAILY_SECTIONS.filter(section => raw.includes(section));
}

function isMuted(config: DailyRhythmConfig, section: DailySection): boolean {
  return (config.mutedSections ?? []).includes(section);
}

export function readDailyRhythmFrom(value: unknown, owner: string): DailyRhythmConfig {
  const byUser = isRecord(value) && isRecord(value.dailyRhythmByUser) ? value.dailyRhythmByUser : {};
  return normalizeDailyRhythm(byUser[owner]);
}

/** The record as it is stored for one owner, before defaults are applied. Undefined when nothing is stored. */
function storedOwnerRecord(value: unknown, owner: string): Record<string, unknown> | undefined {
  const byUser = isRecord(value) && isRecord(value.dailyRhythmByUser) ? value.dailyRhythmByUser : {};
  const mine = byUser[owner];
  return isRecord(mine) ? mine : undefined;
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
  if (config.skipDate === local.day) return false;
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

export type DailyRhythmChange = {
  enabled?: boolean | undefined;
  morningTime?: string | undefined;
  eveningTime?: string | undefined;
  timeZone?: string | undefined;
  markSentKind?: BriefKind | undefined;
  markSentDate?: string | undefined;
  /** Replaces the muted list. Unknown names are dropped. */
  mutedSections?: string[] | undefined;
  /** A local day with no brief. null clears it. */
  skipDate?: string | null | undefined;
};

export async function updateDailyRhythm(pool: Pool, workspace: string, owner: string, change: DailyRhythmChange): Promise<DailyRhythmConfig> {
  if (change.morningTime !== undefined && !TIME.test(change.morningTime)) throw new Error('Morning time must be HH:MM.');
  if (change.eveningTime !== undefined && !TIME.test(change.eveningTime)) throw new Error('Evening time must be HH:MM.');
  if (change.timeZone !== undefined && !isValidTimeZone(change.timeZone)) throw new Error('Unknown time zone.');
  if (change.markSentDate !== undefined && !DAY.test(change.markSentDate)) throw new Error('Sent date must be YYYY-MM-DD.');
  if (typeof change.skipDate === 'string' && !DAY.test(change.skipDate)) throw new Error('Skip date must be YYYY-MM-DD.');
  const profile = await readProfile(pool, workspace);
  const stored = storedOwnerRecord(profile, owner);
  const next = readDailyRhythmFrom(profile, owner);
  if (change.enabled !== undefined) next.enabled = change.enabled;
  if (change.morningTime !== undefined) next.morningTime = change.morningTime;
  if (change.eveningTime !== undefined) next.eveningTime = change.eveningTime;
  if (change.timeZone !== undefined) next.timeZone = change.timeZone;
  if (change.mutedSections !== undefined) next.mutedSections = mutedList(change.mutedSections);
  if (change.skipDate === null) delete next.skipDate;
  else if (change.skipDate !== undefined) next.skipDate = change.skipDate;
  if (change.markSentKind) {
    const date = change.markSentDate ?? localDayOf(Date.now(), next.timeZone);
    if (change.markSentKind === 'morning') next.lastMorningDate = date; else next.lastEveningDate = date;
  }
  // A time zone the person never chose is not written back: the default is applied on read, so a later
  // zone from the device or the person still takes effect.
  const toStore: Partial<DailyRhythmConfig> = { ...next };
  if (change.timeZone === undefined && !isValidTimeZone(stored?.timeZone)) delete toStore.timeZone;
  const byUser = isRecord(profile.dailyRhythmByUser) ? { ...profile.dailyRhythmByUser } : {};
  byUser[owner] = toStore;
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

export type BriefDeps = {
  pool: Pool;
  workspace: string;
  owner: string;
  now?: Date;
  /** The zone the person is in now, when the caller knows it. Used for this brief only; the stored zone is not changed. */
  timeZone?: string;
};

export const CALENDAR_CONNECT_LINE = '📅 Calendar: Not connected yet — send /cal connect to include today\'s events & free slots.';
export const INBOX_HIGHLIGHT_LIMIT = 5;

/**
 * Up to five lines, one per mail that needs a reply, then one compact count of bulk mail ready to archive.
 * Markers: ↩️ needs a reply, 📎 has a file, ⭐ starred. Only the sender and subject are shown.
 */
export function inboxHighlightLines(digest: Pick<EmailDigest, 'needsReplyItems' | 'bulkItems'>): string[] {
  const picks = digest.needsReplyItems.slice(0, INBOX_HIGHLIGHT_LIMIT);
  const lines = picks.length
    ? picks.map(item => {
        const marks = ['↩️', item.hasAttachment ? '📎' : '', item.isStarred ? '⭐' : ''].filter(Boolean).join(' ');
        return `• ${marks} ${item.sender || 'Unknown sender'} — ${item.subject || '(no subject)'}`;
      })
    : ['• Nothing needs a reply today.'];
  if (digest.bulkItems.length) lines.push(`+ ${digest.bulkItems.length} bulk/updates ready to archive`);
  return lines;
}

export async function buildMorningBriefForUser(deps: BriefDeps): Promise<Brief> {
  const { pool, workspace, owner } = deps;
  const now = deps.now ?? new Date();
  const config = await readDailyRhythm(pool, workspace, owner).catch(() => DEFAULT_DAILY_RHYTHM);
  const timeZone = isValidTimeZone(deps.timeZone) ? deps.timeZone : config.timeZone;
  const date = localDayOf(now.getTime(), timeZone);
  const sections: string[] = [`☀️ Good morning · ${date}`];
  let archivableMessageIds: string[] = [];

  if (!isMuted(config, 'calendar')) {
    try {
      const sources = await listCalendarSources(pool, workspace, owner);
      if (sources.length === 0) {
        sections.push(CALENDAR_CONNECT_LINE);
      } else if (sources.some(s => s.enabled)) {
        const day = await listUpcomingCalendarEventsForUser(pool, workspace, owner, { day: date, timeZone, now: now.getTime() });
        const lines = day.events.length
          ? day.events.map(e => `• ${e.allDay ? 'All day' : `${clock(e.start, timeZone)}–${clock(e.end, timeZone)}`} ${e.title}`)
          : ['• Nothing scheduled'];
        const free = day.freeSlots.slice(0, 3).map(s => `${clock(s.start, timeZone)}–${clock(s.end, timeZone)} (${s.minutes}m)`);
        sections.push(['📅 Today', ...lines, ...(free.length ? [`Free: ${free.join(', ')}`] : [])].join('\n'));
      }
    } catch { /* Calendar is optional. */ }
  }

  if (!isMuted(config, 'routines')) {
    try {
      const routines = await listRoutines(pool, workspace, owner);
      const lines: string[] = [];
      for (const routine of routines) {
        const result = await routineNext({ pool, workspace, owner, routineId: routine.id }).catch(() => null);
        if (!result?.found) continue;
        if ('needsAnswer' in result.position) lines.push(`• ${routine.name}: which slot are you on?`);
        else lines.push(`• ${routine.name}: next ${result.position.next.title}${result.position.next.isBlank ? ' (blank)' : ` · ${result.items.length} ${result.items.length === 1 ? 'item' : 'items'}`}`);
      }
      if (lines.length) sections.push(['🔁 Next in routine', ...lines].join('\n'));
    } catch { /* Routines are optional. */ }
  }

  if (!isMuted(config, 'watchdog')) {
    try {
      const items = await watchItems(pool, workspace, owner, date, ['overdue', 'due_1d', 'due_7d']);
      if (items.length) sections.push(['⏳ Coming up', ...items.slice(0, 8).map(dueLine)].join('\n'));
    } catch { /* Watchdog is optional. */ }
  }

  if (!isMuted(config, 'goals')) {
    try {
      const goals = await readActiveGoals(pool, workspace, owner, date);
      if (goals.length) {
        const lines = goals.slice(0, 8).map(g => `• ${g.tableName} · ${g.label}: ${g.target}${g.actual === null ? '' : ` (now ${g.actual}${g.unit ? ` ${g.unit}` : ''})`}`);
        sections.push(['🎯 Active goals', ...lines].join('\n'));
      }
    } catch { /* Goals are optional. */ }
  }

  if (!isMuted(config, 'stale')) {
    try {
      const stale = await readStaleTrackers(pool, workspace, owner, date, timeZone, 3);
      if (stale.length) {
        const lines = stale.slice(0, 8).map(t => `• ${t.trackerName}: last entry ${t.lastDay} (${t.daysAgo} days ago)`);
        sections.push(['🕳️ Not logged recently', ...lines].join('\n'));
      }
    } catch { /* Stale check is optional. */ }
  }

  if (!isMuted(config, 'inbox')) {
    try {
      const sync = await readEmailSync(pool, workspace, owner);
      if (sync.enabled) {
        const digest = await generateEmailDigestForUser({ pool, workspace, owner, ownEmail: sync.googleEmail ?? null });
        archivableMessageIds = digest.archivableMessageIds;
        const body = digest.totalCount === 0 ? ['• Nothing new in the last day.'] : inboxHighlightLines(digest);
        sections.push(['📬 Inbox', ...body].join('\n'));
      }
    } catch { /* Gmail is optional. */ }
  }

  if (sections.length === 1) sections.push('Nothing connected or due yet. Connect a calendar or inbox, or add a date to a table.');
  return { kind: 'morning', date, text: sections.join('\n\n'), archivableMessageIds };
}

export async function buildEveningBriefForUser(deps: BriefDeps): Promise<Brief> {
  const { pool, workspace, owner } = deps;
  const now = deps.now ?? new Date();
  const config = await readDailyRhythm(pool, workspace, owner).catch(() => DEFAULT_DAILY_RHYTHM);
  const timeZone = isValidTimeZone(deps.timeZone) ? deps.timeZone : config.timeZone;
  const date = localDayOf(now.getTime(), timeZone);
  const sections: string[] = [`🌙 Evening check-in · ${date}`];

  try {
    const { startMs, endMs } = dayWindow(date, timeZone);
    const trackers = await listTrackers(pool, workspace, owner);
    const lines: string[] = [];
    for (const tr of trackers) {
      const rows = await selectTrackerEntriesBetween(pool, workspace, owner, tr.name, new Date(startMs).toISOString(), new Date(endMs).toISOString()).catch(() => []);
      // A table with no entry today is left out: the brief lists only what was logged.
      if (rows.length >= 1) lines.push(`• ${tr.name}: ${rows.length} ${rows.length === 1 ? 'entry' : 'entries'} today`);
    }
    sections.push(lines.length ? ['📝 Logged today', ...lines].join('\n') : 'No entries logged yet today.');
  } catch { /* Tables are optional. */ }

  try {
    const items = (await watchItems(pool, workspace, owner, date, ['overdue', 'due_1d'])).filter(i => i.daysAway <= 1);
    if (items.length) sections.push(['⏳ Due by tomorrow', ...items.slice(0, 8).map(dueLine)].join('\n'));
  } catch { /* Watchdog is optional. */ }

  if (sections.length === 1) sections.push('All quiet. Nothing logged and nothing due.');
  return { kind: 'evening', date, text: sections.join('\n\n') };
}
