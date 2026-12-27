import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { listCalendarSources, listUpcomingCalendarEventsForUser, localDayOf, type CalendarEvent, type FreeSlot } from './calendar-sync.js';
import { runExpiryWatchdogForUser, type Urgency } from './expiry-watchdog.js';
import { readActiveGoals, readStaleTrackers, type GoalLine, type StaleTracker } from './daily-signals.js';
import { isValidTimeZone, readDailyRhythm, DEFAULT_DAILY_RHYTHM } from './daily-rhythm.js';
import { listRoutines, routineNext, todaySlotOf, type RoutineSlotPlan } from './routines.js';
import { selectTrackerEntries } from './store-adapter.js';
import { listTrackers, saveEntry, trackerContract, type TrackerContract } from './trackers.js';

/**
 * The one payload for the Today screen on the Web, in Telegram and in the Mini App. Code knows a day, an event,
 * a due item, a routine slot, a goal, a table and its newest row. It knows no subject: every title, item and value
 * shown is the person's own stored text. Nothing here calls a model. A quick repeat writes a row only after the
 * person's tap, which is their yes.
 */

const EPOCH = '1970-01-01T00:00:00.000Z';
const WATCH_URGENCIES: ReadonlyArray<Urgency> = ['overdue', 'due_1d', 'due_7d'];
const MAX_CHIPS = 6;
const MAX_TABLES_SCANNED = 30;

export type TodayCalendar = {
  enabled: boolean;
  events: Array<Pick<CalendarEvent, 'title' | 'start' | 'end' | 'allDay'>>;
  freeSlots: FreeSlot[];
};

export type TodayWatchItem = { title: string; date: string; daysAway: number; urgency: Urgency; tableName?: string };

export type TodayRoutine = {
  routineId: string;
  name: string;
  linkedTrackerName: string;
  /** The next slot, or null when the position in the cycle must be asked first. */
  slot: RoutineSlotPlan | null;
  /** The question to ask and the slot titles in order, when the position is unknown. */
  ask: { question: string; slotTitles: string[] } | null;
};

export type QuickRepeatChip = {
  trackerId: string;
  trackerName: string;
  label: string;
  lastDay: string;
  /** The stored values of the newest row, without its time field. Posted back as `values` on a tap. */
  lastValues: Record<string, unknown>;
};

export type TodayHome = {
  date: string;
  calendar: TodayCalendar;
  watchdog: TodayWatchItem[];
  routines: TodayRoutine[];
  goals: GoalLine[];
  staleTrackers: StaleTracker[];
  quickRepeatChips: QuickRepeatChip[];
};

export type TodayHomeOptions = { workspace: string; owner: string; timeZone?: string | undefined; now?: Date | undefined };

function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
}

async function calendarToday(pool: Pool, workspace: string, owner: string, date: string, timeZone: string, now: Date): Promise<TodayCalendar> {
  const sources = await listCalendarSources(pool, workspace, owner).catch(() => []);
  if (!sources.some(source => source.enabled)) return { enabled: false, events: [], freeSlots: [] };
  const day = await listUpcomingCalendarEventsForUser(pool, workspace, owner, { day: date, timeZone, now: now.getTime() })
    .catch(() => null);
  if (!day) return { enabled: true, events: [], freeSlots: [] };
  return {
    enabled: true,
    events: day.events.map(event => ({ title: event.title, start: event.start, end: event.end, allDay: event.allDay })),
    freeSlots: day.freeSlots
  };
}

async function watchdogToday(pool: Pool, workspace: string, owner: string, date: string): Promise<TodayWatchItem[]> {
  const scan = await runExpiryWatchdogForUser(pool, workspace, owner, date).catch(() => ({ items: [] }));
  return scan.items
    .filter(item => WATCH_URGENCIES.includes(item.urgency))
    .slice(0, 8)
    .map(item => ({
      title: item.title,
      date: item.date,
      daysAway: item.daysAway,
      urgency: item.urgency,
      ...(item.tableName ? { tableName: item.tableName } : {})
    }));
}

async function routinesToday(pool: Pool, workspace: string, owner: string): Promise<TodayRoutine[]> {
  const routines = await listRoutines(pool, workspace, owner);
  const out: TodayRoutine[] = [];
  for (const routine of routines) {
    const result = await routineNext({ pool, workspace, owner, routineId: routine.id }).catch(() => null);
    if (!result?.found) continue;
    if ('needsAnswer' in result.position) {
      out.push({
        routineId: routine.id,
        name: routine.name,
        linkedTrackerName: routine.linkedTrackerName,
        slot: null,
        ask: { question: result.position.needsAnswer, slotTitles: result.position.slotTitles }
      });
    } else {
      out.push({
        routineId: routine.id,
        name: routine.name,
        linkedTrackerName: routine.linkedTrackerName,
        slot: todaySlotOf(result),
        ask: null
      });
    }
  }
  return out;
}

/** "3 units, 2 notes": the first few stored values of a row, with their units. Pure. */
export function summarizeRow(contract: TrackerContract, values: Record<string, unknown>): string {
  return contract.fields
    .filter(field => field.name !== contract.timeField && hasValue(values[field.name]))
    .slice(0, 3)
    .map(field => `${String(values[field.name])}${field.unit ? ` ${field.unit}` : ''}`)
    .join(', ');
}

/**
 * One chip per recently active table, newest first: the newest row, offered as "Repeat last". A table with no
 * stored values beyond its time field gets no chip.
 */
export async function readQuickRepeatChips(pool: Pool, workspace: string, owner: string, limit = MAX_CHIPS): Promise<QuickRepeatChip[]> {
  const trackers = (await listTrackers(pool, workspace, owner)).slice(0, MAX_TABLES_SCANNED);
  const found: Array<{ at: number; chip: QuickRepeatChip }> = [];
  for (const tracker of trackers) {
    const latest = (await selectTrackerEntries(pool, workspace, owner, tracker.name, EPOCH, 1).catch(() => []))[0];
    if (!latest) continue;
    const contract = trackerContract.safeParse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
    if (!contract.success) continue;
    const values = latest.values as Record<string, unknown>;
    const lastValues: Record<string, unknown> = {};
    for (const field of contract.data.fields) {
      if (field.name !== contract.data.timeField && hasValue(values[field.name])) lastValues[field.name] = values[field.name];
    }
    const summary = summarizeRow(contract.data, lastValues);
    if (!summary) continue;
    const at = latest.occurredAt instanceof Date ? latest.occurredAt.getTime() : Date.parse(String(latest.occurredAt));
    const lastDay = typeof values[contract.data.timeField] === 'string' ? String(values[contract.data.timeField]).slice(0, 10) : '';
    found.push({
      at: Number.isFinite(at) ? at : 0,
      chip: { trackerId: tracker.id, trackerName: tracker.name, label: `Repeat last: ${summary}`, lastDay, lastValues }
    });
  }
  return found.sort((a, b) => b.at - a.at).slice(0, limit).map(entry => entry.chip);
}

/** The Today payload. The time zone is the one passed in, else the person's stored zone, else the product default. */
export async function buildTodayHomeForUser(pool: Pool, opts: TodayHomeOptions): Promise<TodayHome> {
  const { workspace, owner } = opts;
  const now = opts.now ?? new Date();
  const stored = await readDailyRhythm(pool, workspace, owner).catch(() => DEFAULT_DAILY_RHYTHM);
  const timeZone = isValidTimeZone(opts.timeZone) ? opts.timeZone : stored.timeZone;
  const date = localDayOf(now.getTime(), timeZone);

  const [calendar, watchdog, routines, goals, staleTrackers, quickRepeatChips] = await Promise.all([
    calendarToday(pool, workspace, owner, date, timeZone, now),
    watchdogToday(pool, workspace, owner, date),
    routinesToday(pool, workspace, owner).catch((): TodayRoutine[] => []),
    readActiveGoals(pool, workspace, owner, date).catch((): GoalLine[] => []),
    readStaleTrackers(pool, workspace, owner, date, timeZone, 3).catch((): StaleTracker[] => []),
    readQuickRepeatChips(pool, workspace, owner).catch((): QuickRepeatChip[] => [])
  ]);

  return { date, calendar, watchdog, routines, goals, staleTrackers, quickRepeatChips };
}

/**
 * Writes one row for today from a quick repeat. The values are the ones the person tapped on the chip, so this is
 * their yes. The row goes through the same parse and validation as any saved row, and costs nothing to write.
 */
export async function quickRepeatLast(
  pool: Pool,
  input: { workspace: string; owner: string; trackerName: string; values: Record<string, unknown>; timeZone?: string | undefined; now?: Date | undefined }
): Promise<{ ok: true; entryId: string; trackerId: string; trackerName: string; values: Record<string, unknown> }> {
  const trackers = await listTrackers(pool, input.workspace, input.owner);
  const wanted = input.trackerName.trim().toLowerCase();
  const tracker = trackers.find(item => item.name.toLowerCase() === wanted);
  if (!tracker) throw new Error(`No table named "${input.trackerName}".`);
  const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
  const payload = Object.fromEntries(Object.entries(input.values).filter(([key]) => key !== contract.timeField && hasValue(input.values[key])));
  if (Object.keys(payload).length === 0) throw new Error('Nothing to repeat: the row has no values.');
  const now = input.now ?? new Date();
  const stored = await readDailyRhythm(pool, input.workspace, input.owner).catch(() => DEFAULT_DAILY_RHYTHM);
  const timeZone = isValidTimeZone(input.timeZone) ? input.timeZone : stored.timeZone;
  const today = localDayOf(now.getTime(), timeZone);
  const saved = await saveEntry(
    pool, input.workspace, input.owner, input.owner, tracker.id,
    { ...payload, [contract.timeField]: today },
    now.toISOString(), timeZone,
    `quick-repeat-${tracker.id}-${now.getTime()}-${randomUUID().slice(0, 8)}`
  );
  return { ok: true, entryId: saved.id, trackerId: tracker.id, trackerName: tracker.name, values: saved.values };
}
