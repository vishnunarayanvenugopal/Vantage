import type { Pool } from 'pg';
import { shiftDate } from '@life-os/health-contracts';
import { dayWindow, listCalendarSources, listUpcomingCalendarEventsForUser, localDayOf } from './calendar-sync.js';
import { runExpiryWatchdogForUser, type WatchItem } from './expiry-watchdog.js';
import { countInbox, readEmailSync, type EmailDigest } from './gmail-sync.js';
import { computeWorkspaceGoalForecasts } from './goal-forecast.js';
import { listOpenRemindersForDay, type OpenReminderToday } from './reminder-notifications.js';
import { listRoutines, routineNext } from './routines.js';
import { listTrackers } from './trackers.js';
import { selectTrackerEntriesBetween } from './store-adapter.js';
import { readStaleTrackers } from './daily-signals.js';

/**
 * A proactive morning and evening message per person. Code knows a day, a time window, an event, an item that is due,
 * a goal with its comparator, and a count of mail. It knows no subject: every name shown is stored data the person typed.
 * Nothing here calls a model. Every number comes from stored rows or a connected source.
 */

/** The sections a person can mute. Each one is its own read; a muted one is never read. */
export const DAILY_SECTIONS = ['calendar', 'watchdog', 'inbox', 'routines', 'goals', 'stale', 'reminders', 'tomorrow'] as const;
export type DailySection = (typeof DAILY_SECTIONS)[number];

export type DailyRhythmConfig = {
  enabled: boolean;
  morningTime: string;
  eveningTime: string;
  timeZone: string;
  lastMorningDate?: string;
  lastEveningDate?: string;
  /** Sections of the briefs the person has muted. Only names in DAILY_SECTIONS are kept. */
  mutedSections?: string[];
  /** A local day (YYYY-MM-DD) on which no brief is sent. */
  skipDate?: string;
};

export type BriefKind = 'morning' | 'evening';

/** A button the messaging adapter may show under a brief. The adapter chooses the wording and the callback. */
export type BriefAction = {
  kind: 'review_email' | 'next_routine' | 'full_card' | 'mute_today';
  label: string;
  count?: number;
};

export type Brief = {
  kind: BriefKind;
  date: string;
  /** Plain text. Safe to show anywhere, with white-space: pre-line. */
  text: string;
  /** Messaging HTML, as the adapter sends it. Every dynamic string is escaped here. */
  html: string;
  actions: BriefAction[];
  archivableMessageIds?: string[];
};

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

/** Pure. True only when the owner has an explicit stored daily-rhythm record. A default that was never saved is not explicit. */
export function hasStoredDailyRhythm(profile: unknown, owner: string): boolean {
  return storedOwnerRecord(profile, owner) !== undefined;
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

/** The stored rhythm and whether the person saved it explicitly, from one profile read. */
export async function readDailyRhythmState(
  pool: Pool,
  workspace: string,
  owner: string
): Promise<{ config: DailyRhythmConfig; explicit: boolean }> {
  const profile = await readProfile(pool, workspace);
  return { config: readDailyRhythmFrom(profile, owner), explicit: hasStoredDailyRhythm(profile, owner) };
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

/* ---------- Pure helpers: dates, goals, escaping ---------- */

/**
 * "Thu 1 Jan" for a local day in a zone. An invalid zone falls back to UTC; an invalid day gives ''.
 * The raw YYYY-MM-DD is never returned.
 */
export function formatDayHeading(date: string, timeZone: string): string {
  if (!DAY.test(date)) return '';
  const zone = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  try {
    const { startMs } = dayWindow(date, zone);
    if (!Number.isFinite(startMs)) return '';
    return new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short' }).format(startMs);
  } catch {
    return '';
  }
}

export type GoalMark = '✓' | '↑' | '↓' | '·';

/** What a goal needs to be judged: its stored comparator, its target (or range), its value now, and the plateau flag. */
export type GoalStatusInput = {
  comparator: string;
  target: number;
  targetHigh?: number | null | undefined;
  actual: number | null | undefined;
  unit?: string | undefined;
  /** The stored period of a goal that is not a daily one: the target is per this period. */
  period?: string | undefined;
  plateau?: boolean | undefined;
};

/** A number for a person to read: at most one decimal, rounded up, so "to go" is never shown as zero while short. */
function roundedUp(n: number): string {
  return String(Math.ceil(Math.round(n * 1000) / 100) / 10);
}

/** A stored number as it was written, with up to two decimals. */
function showNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/**
 * Pure. One mark and a short summary for a goal. ✓ met or within, ↓ short of the target with the gap, ↑ over a limit
 * with the excess, · no value yet. A stored plateau adds " · Progress has stalled". Knows no subject: the unit is stored data.
 */
export function goalStatusMark(goal: GoalStatusInput): { mark: GoalMark; summary: string } {
  const unit = goal.unit ? ` ${goal.unit}` : '';
  const stalled = goal.plateau === true ? ' · Progress has stalled' : '';
  const actual = goal.actual;
  if (typeof actual !== 'number' || !Number.isFinite(actual)) return { mark: '·', summary: `No value yet${stalled}` };
  const target = goal.target;
  const high = typeof goal.targetHigh === 'number' ? goal.targetHigh : null;
  if (goal.comparator === 'between') {
    if (high !== null && actual > high) return { mark: '↑', summary: `over by ${roundedUp(actual - high)}${unit}${stalled}` };
    if (actual < target) return { mark: '↓', summary: `${roundedUp(target - actual)}${unit} to go${stalled}` };
    return { mark: '✓', summary: `in range${stalled}` };
  }
  if (goal.comparator === 'at-most') {
    if (actual > target) return { mark: '↑', summary: `over by ${roundedUp(actual - target)}${unit}${stalled}` };
    return { mark: '✓', summary: `within limit${stalled}` };
  }
  if (goal.comparator === 'at-least') {
    if (actual < target) return { mark: '↓', summary: `${roundedUp(target - actual)}${unit} to go${stalled}` };
    return { mark: '✓', summary: `target reached${stalled}` };
  }
  return { mark: '·', summary: `Goal not recognised${stalled}` };
}

const PERIOD_PHRASE: Record<string, string> = { day: 'per day', week: 'per week', month: 'per month' };

/** The target in words, from the stored comparator and period. */
function targetPhrase(goal: GoalStatusInput): string {
  const unit = goal.unit ? ` ${goal.unit}` : '';
  const per = goal.period && PERIOD_PHRASE[goal.period] ? ` ${PERIOD_PHRASE[goal.period]}` : '';
  if (goal.comparator === 'between' && typeof goal.targetHigh === 'number') return `${showNumber(goal.target)}–${showNumber(goal.targetHigh)}${unit}${per}`;
  if (goal.comparator === 'at-most') return `at most ${showNumber(goal.target)}${unit}${per}`;
  if (goal.comparator === 'at-least') return `at least ${showNumber(goal.target)}${unit}${per}`;
  return `${showNumber(goal.target)}${unit}${per}`;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ---------- Brief composition: one structure renders both the HTML and the plain text ---------- */

type Rich = { plain: string; html: string };
const plain = (s: string): Rich => ({ plain: s, html: escapeHtml(s) });
const bold = (s: string): Rich => ({ plain: s, html: `<b>${escapeHtml(s)}</b>` });
const join = (...parts: Rich[]): Rich => ({ plain: parts.map(p => p.plain).join(''), html: parts.map(p => p.html).join('') });

/** Lines shown under one heading. A longer list is cut, so a brief stays short. */
const MAX_SECTION_LINES = 10;

function section(emoji: string, title: string, lines: Rich[]): Rich | null {
  if (!lines.length) return null;
  const shown = lines.slice(0, MAX_SECTION_LINES);
  return {
    plain: [`${emoji} ${title}`, ...shown.map(l => `• ${l.plain}`)].join('\n'),
    html: [`${emoji} <b>${escapeHtml(title)}</b>`, ...shown.map(l => `• ${l.html}`)].join('\n')
  };
}

/** Header, then each non-empty block, one blank line apart. The text and the html are built from the same parts. */
function compose(header: Rich, blocks: Rich[]): { text: string; html: string } {
  return {
    text: [header.plain, ...blocks.map(b => b.plain)].join('\n\n'),
    html: [header.html, ...blocks.map(b => b.html)].join('\n\n')
  };
}

function present(blocks: Array<Rich | null>): Rich[] {
  return blocks.filter((b): b is Rich => b !== null);
}

/* ---------- Data reads used by both briefs ---------- */

function clock(iso: string, timeZone: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
}

function dueLine(item: WatchItem, timeZone: string): string {
  const when = item.daysAway < 0 ? `${-item.daysAway}d overdue` : item.daysAway === 0 ? 'today' : item.daysAway === 1 ? 'tomorrow' : `in ${item.daysAway}d`;
  const heading = formatDayHeading(item.date, timeZone);
  return `${item.title} (${heading ? `${heading}, ` : ''}${when})`;
}

async function watchItems(pool: Pool, workspace: string, owner: string, today: string, urgencies: ReadonlyArray<WatchItem['urgency']>): Promise<WatchItem[]> {
  const scan = await runExpiryWatchdogForUser(pool, workspace, owner, today);
  return scan.items.filter(i => urgencies.includes(i.urgency));
}

/** Today's goals against their targets: the daily ones by today's value, the period ones by where they stand. */
type GoalRow = GoalStatusInput & { tableName: string; label: string };

async function goalRows(pool: Pool, workspace: string, owner: string, date: string): Promise<GoalRow[]> {
  const board = await computeWorkspaceGoalForecasts(pool, workspace, owner, date);
  const daily: GoalRow[] = board.dailyGoals.map(g => ({
    tableName: g.tableName, label: g.label, unit: g.unit, comparator: g.comparator, target: g.target, targetHigh: g.valueHigh, actual: g.actual
  }));
  const trend: GoalRow[] = board.forecasts.map(f => ({
    tableName: f.tableName, label: f.label, unit: f.unit, comparator: f.comparator, target: f.targetValue, targetHigh: f.targetHigh, actual: f.currentValue, period: f.period, plateau: f.plateau
  }));
  return [...daily, ...trend];
}

function goalRowText(goal: GoalRow): Rich {
  const { mark, summary } = goalStatusMark(goal);
  const actual = typeof goal.actual === 'number' ? `${showNumber(goal.actual)}${goal.unit ? ` ${goal.unit}` : ''}` : 'no value yet';
  return plain(`${mark} ${goal.tableName} · ${goal.label}: ${actual} of ${targetPhrase(goal)} — ${summary}`);
}

/** One line per routine, from the stored rows: the next slot and its item count, or a question when the rows cannot tell. */
async function routineLines(pool: Pool, workspace: string, owner: string): Promise<Array<{ lineText: Rich; routineName: string }>> {
  const routines = await listRoutines(pool, workspace, owner);
  const out: Array<{ lineText: Rich; routineName: string }> = [];
  for (const routine of routines) {
    const result = await routineNext({ pool, workspace, owner, routineId: routine.id }).catch(() => null);
    if (!result?.found) continue;
    const text = 'needsAnswer' in result.position
      ? `${routine.name}: which slot are you on?`
      : `${routine.name}: next ${result.position.next.title}${result.position.next.isBlank ? ' (blank)' : ` · ${result.items.length} ${result.items.length === 1 ? 'item' : 'items'}`}`;
    out.push({ lineText: plain(text), routineName: routine.name });
  }
  return out;
}

/** Up to five lines, one per mail that needs a reply, then one compact count of bulk mail ready to archive. No sender or subject is used by the brief. */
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
export const INBOX_HIGHLIGHT_LIMIT = 5;

export type BriefDeps = {
  pool: Pool;
  workspace: string;
  owner: string;
  now?: Date;
  /** The zone the person is in now, when the caller knows it. Used for this brief only; the stored zone is not changed. */
  timeZone?: string;
};

export const CALENDAR_CONNECT_LINE = '📅 Calendar: Not connected yet — send /cal connect to include today\'s events & free slots.';

/** The inbox count line. Counts only: no sender and no subject. */
function inboxCountRich(needs: number, bulk: number): Rich {
  return join(plain('📬 '), bold('Inbox'), plain(`: ${needs} need attention · ${bulk} bulk`));
}

/* ---------- Morning ---------- */

export async function buildMorningBriefForUser(deps: BriefDeps): Promise<Brief> {
  const { pool, workspace, owner } = deps;
  const now = deps.now ?? new Date();
  const config = await readDailyRhythm(pool, workspace, owner).catch(() => DEFAULT_DAILY_RHYTHM);
  const timeZone = isValidTimeZone(deps.timeZone) ? deps.timeZone : config.timeZone;
  const date = localDayOf(now.getTime(), timeZone);
  const heading = formatDayHeading(date, timeZone);
  const header = join(plain('☀️ '), bold('Good morning'), plain(heading ? ` · ${heading}` : ''));
  const actions: BriefAction[] = [];
  const blocks: Array<Rich | null> = [];

  // Today: calendar events and the free blocks.
  if (!isMuted(config, 'calendar')) {
    try {
      const sources = await listCalendarSources(pool, workspace, owner);
      if (sources.length === 0) {
        blocks.push(plain(CALENDAR_CONNECT_LINE));
      } else if (sources.some(s => s.enabled)) {
        const day = await listUpcomingCalendarEventsForUser(pool, workspace, owner, { day: date, timeZone, now: now.getTime() });
        const lines = day.events.length
          ? day.events.map(e => plain(`${e.allDay ? 'All day' : `${clock(e.start, timeZone)}–${clock(e.end, timeZone)}`} ${e.title}`))
          : [plain('Nothing scheduled')];
        const free = day.freeSlots.slice(0, 3).map(s => `${clock(s.start, timeZone)}–${clock(s.end, timeZone)} (${s.minutes}m)`);
        if (free.length) lines.push(plain(`Free: ${free.join(', ')}`));
        blocks.push(section('📅', 'Today', lines));
      }
    } catch { /* Calendar is optional. */ }
  }

  // Next up: the next slot of each routine, with its item count.
  if (!isMuted(config, 'routines')) {
    try {
      const lines = (await routineLines(pool, workspace, owner)).map(l => l.lineText);
      if (lines.length) {
        blocks.push(section('🔁', 'Next up', lines));
        actions.push({ kind: 'next_routine', label: 'Next routine' });
      }
    } catch { /* Routines are optional. */ }
  }

  // Goals: where each one stands, with the mark and the gap.
  if (!isMuted(config, 'goals')) {
    try {
      const goals = (await goalRows(pool, workspace, owner, date)).slice(0, 8).map(goalRowText);
      blocks.push(section('🎯', 'Goals', goals));
    } catch { /* Goals are optional. */ }
  }

  // Coming up: dates due or expiring soon.
  if (!isMuted(config, 'watchdog')) {
    try {
      const items = await watchItems(pool, workspace, owner, date, ['overdue', 'due_1d', 'due_7d']);
      blocks.push(section('⏳', 'Coming up', items.slice(0, 8).map(i => plain(dueLine(i, timeZone)))));
    } catch { /* Watchdog is optional. */ }
  }

  // Not logged recently: tables with no row for a while.
  if (!isMuted(config, 'stale')) {
    try {
      const stale = await readStaleTrackers(pool, workspace, owner, date, timeZone, 3);
      const lines = stale.slice(0, 8).map(t => {
        const last = formatDayHeading(t.lastDay, timeZone);
        return plain(`${t.trackerName}: last entry ${last || 'not recorded'} (${t.daysAgo} days ago)`);
      });
      blocks.push(section('🕳️', 'Not logged recently', lines));
    } catch { /* Stale check is optional. */ }
  }

  // Inbox: counts only.
  if (!isMuted(config, 'inbox')) {
    try {
      const sync = await readEmailSync(pool, workspace, owner);
      if (sync.enabled) {
        const counts = await countInbox({ pool, workspace, owner, now });
        if (counts.total > 0) blocks.push(inboxCountRich(counts.needsAttentionCount, counts.bulkCount));
        if (counts.needsAttentionCount > 0) actions.push({ kind: 'review_email', label: 'Review emails', count: counts.needsAttentionCount });
      }
    } catch { /* Gmail is optional. */ }
  }

  const shown = present(blocks);
  const composed = compose(header, shown.length
    ? shown
    : [plain('Nothing connected or due yet. Connect a calendar or inbox, or add a date to a table.')]);
  actions.push({ kind: 'mute_today', label: 'Mute today' });
  return { kind: 'morning', date, ...composed, actions, archivableMessageIds: [] };
}

/* ---------- Evening ---------- */

export async function buildEveningBriefForUser(deps: BriefDeps): Promise<Brief> {
  const { pool, workspace, owner } = deps;
  const now = deps.now ?? new Date();
  const config = await readDailyRhythm(pool, workspace, owner).catch(() => DEFAULT_DAILY_RHYTHM);
  const timeZone = isValidTimeZone(deps.timeZone) ? deps.timeZone : config.timeZone;
  const date = localDayOf(now.getTime(), timeZone);
  const heading = formatDayHeading(date, timeZone);
  const header = join(plain('🌙 '), bold('Evening wrap'), plain(heading ? ` · ${heading}` : ''));
  const actions: BriefAction[] = [];
  const blocks: Array<Rich | null> = [];

  // Today against the targets: actual, target, and the mark.
  if (!isMuted(config, 'goals')) {
    try {
      const goals = (await goalRows(pool, workspace, owner, date)).slice(0, 8).map(goalRowText);
      blocks.push(section('📝', 'Today vs targets', goals));
    } catch { /* Goals are optional. */ }
  }

  // Still open: reminders that went out today and were not done or dismissed.
  if (!isMuted(config, 'reminders')) {
    try {
      const open: OpenReminderToday[] = await listOpenRemindersForDay(pool, workspace, owner, date, timeZone);
      const lines = open.map(r => plain(`${r.dueTime ? `${r.dueTime} ` : ''}${r.title}`));
      blocks.push(section('📋', 'Still open', lines));
    } catch { /* Reminders are optional. */ }
  }

  // Tomorrow: the events and the next routine slot.
  if (!isMuted(config, 'tomorrow')) {
    try {
      const tomorrow = shiftDate(date, 1);
      const lines: Rich[] = [];
      if (!isMuted(config, 'calendar')) {
        const sources = await listCalendarSources(pool, workspace, owner).catch(() => []);
        if (sources.some(s => s.enabled)) {
          const day = await listUpcomingCalendarEventsForUser(pool, workspace, owner, { day: tomorrow, timeZone });
          for (const e of day.events.slice(0, 5)) {
            lines.push(plain(`${e.allDay ? 'All day' : clock(e.start, timeZone)} ${e.title}`));
          }
        }
      }
      if (!isMuted(config, 'routines')) {
        for (const l of (await routineLines(pool, workspace, owner).catch(() => []))) lines.push(plain(`Routine: ${l.lineText.plain}`));
      }
      blocks.push(section('🌅', 'Tomorrow', lines));
    } catch { /* Tomorrow is optional. */ }
  }

  // Due soon: dates due today or tomorrow.
  if (!isMuted(config, 'watchdog')) {
    try {
      const items = (await watchItems(pool, workspace, owner, date, ['overdue', 'due_1d'])).filter(i => i.daysAway <= 1);
      blocks.push(section('⏳', 'Due soon', items.slice(0, 8).map(i => plain(dueLine(i, timeZone)))));
    } catch { /* Watchdog is optional. */ }
  }

  // Inbox: counts only, and only when something needs attention.
  if (!isMuted(config, 'inbox')) {
    try {
      const sync = await readEmailSync(pool, workspace, owner);
      if (sync.enabled) {
        const counts = await countInbox({ pool, workspace, owner, now });
        if (counts.needsAttentionCount > 0) {
          blocks.push(join(plain('📬 '), bold('Inbox'), plain(`: ${counts.needsAttentionCount} need attention`)));
          actions.push({ kind: 'review_email', label: 'Review emails', count: counts.needsAttentionCount });
        }
      }
    } catch { /* Gmail is optional. */ }
  }

  const shown = present(blocks);
  const composed = compose(header, shown.length ? shown : [plain('All quiet. Nothing open, due or planned for tomorrow.')]);
  actions.push({ kind: 'full_card', label: 'Full card' });
  return { kind: 'evening', date, ...composed, actions, archivableMessageIds: [] };
}
