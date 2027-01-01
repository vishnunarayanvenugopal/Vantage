import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import { dayWindow } from './calendar-sync.js';
import { cleanSpeechText, sendAlexaOutboundSpeech } from './alexa-bridge.js';
import { selectTrackerEntries } from './store-adapter.js';
import { listGoals, resolveEffectiveGoals, type TableGoal } from './table-goals.js';
import { evaluateFamilyCareOnEntry } from './family-care.js';
import { listTrackers, trackerContract } from './trackers.js';

/**
 * Generic multi-channel notification preferences, scheduled reminders, and outbox delivery engine.
 * Code knows shapes; stored data knows subjects.
 * Delivery channels are transport categories ('messaging' | 'voice' | 'web') so external adapters stay decoupled.
 */

export const notificationChannels = ['messaging', 'voice', 'web'] as const;
export type NotificationChannel = (typeof notificationChannels)[number];

export type NotifyEventFlags = {
  reminders: boolean;
  systemSync: boolean;
  goalAlerts: boolean;
  webEntries: boolean;
  eodSummary: boolean;
  weeklyDigest: boolean;
};

export type NotificationPreferences = {
  preferredChannels: NotificationChannel[];
  checkinEnabled: boolean;
  morningTime: string;
  eveningTime: string;
  timeZone: string;
  notifyEvents: NotifyEventFlags;
  syncTables: string[] | null;
  updatedAt: string;
};

export type EntrySyncMetricView = {
  field: string;
  label: string;
  unit: string;
  value: number;
  valueDisplay: string;
  delta: number | null;
  deltaDisplay: string;
  deltaTone: 'good' | 'warn' | 'neutral';
  avg7Display: string;
  targetDisplay: string;
  progressRatio: number | null;
  statusLabel?: string;
  sparkline?: number[];
};

export type EntrySyncVisualPayload = {
  tableName: string;
  entryId: string;
  recordedDate: string;
  recordedTime: string;
  sourceLabel: string;
  labels: Array<{ label: string; value: string }>;
  metrics: EntrySyncMetricView[];
  totalMetricsCount?: number;
};

export const reminderRecurrenceKinds = ['once', 'daily', 'weekly', 'monthly', 'yearly'] as const;
export type ReminderRecurrenceKind = (typeof reminderRecurrenceKinds)[number];

export type ReminderNagState = {
  date: string;
  slot: string;
  count: number;
  lastAt: string;
};

export type ReminderFiredSlotsState = {
  date?: string | undefined;
  slots?: string[] | undefined;
  nag?: ReminderNagState | null | undefined;
};

/** Skip a reminder when a row already logged today matches. Stored per reminder; the table and field are data. */
export type SkipIfLoggedRule = {
  tableName: string;
  matchField: string;
  matchValue: string;
  matchMode: 'equals' | 'contains';
};

export type ReminderSchedule = {
  id: string;
  title: string;
  timeOfDay: string;
  timesOfDay: string[];
  repeatEveryMinutes: number | null;
  windowEndTime: string | null;
  recurrenceKind: ReminderRecurrenceKind;
  intervalCount: number;
  anchorDate: string | null;
  daysOfWeek: number[];
  monthDays: number[];
  yearlyMonthDay: string | null;
  leadDays: number[];
  onceDate: string | null;
  untilDate: string | null;
  maxOccurrences: number | null;
  occurrenceCount: number;
  nagEveryMinutes: number | null;
  nagMaxRetries: number;
  scheduleSummary: string;
  nextFireDisplay: string | null;
  timeZone: string;
  channels: NotificationChannel[] | null;
  logPrompt: string | null;
  enabled: boolean;
  snoozedUntil: string | null;
  lastFiredDate: string | null;
  firedSlots: ReminderFiredSlotsState;
  skipIfLogged?: SkipIfLoggedRule | null;
  createdAt: string;
  updatedAt: string;
};

export type OutboxKind =
  | 'reminder'
  | 'checkin'
  | 'notice'
  | 'location_ping'
  | 'entry_sync'
  | 'eod_summary'
  | 'weekly_digest'
  | 'date_alert'
  | 'care_alert'
  | 'unresolved_followup'
  | 'sprint_nudge'
  | 'odometer_alert'
  | 'wisdom_reflection';

export type OutboxNotification = {
  id: string;
  channel: NotificationChannel;
  kind: OutboxKind;
  reminderId: string | null;
  title: string;
  body: string;
  scheduledFor: string;
  logPrompt: string | null;
  payload: Record<string, unknown>;
  status: 'pending' | 'delivered' | 'acted' | 'dismissed';
  createdAt: string;
};

export type ReminderProposalOperation =
  | {
      op: 'create';
      title: string;
      timeOfDay: string;
      timesOfDay?: string[] | undefined;
      repeatEveryMinutes?: number | null | undefined;
      windowEndTime?: string | null | undefined;
      recurrenceKind?: ReminderRecurrenceKind | undefined;
      intervalCount?: number | undefined;
      anchorDate?: string | null | undefined;
      daysOfWeek: number[];
      monthDays?: number[] | undefined;
      yearlyMonthDay?: string | null | undefined;
      leadDays?: number[] | undefined;
      onceDate?: string | null | undefined;
      untilDate?: string | null | undefined;
      maxOccurrences?: number | null | undefined;
      nagEveryMinutes?: number | null | undefined;
      nagMaxRetries?: number | undefined;
      timeZone?: string | undefined;
      channels?: NotificationChannel[] | null | undefined;
      logPrompt?: string | null | undefined;
    }
  | {
      op: 'update';
      id: string;
      matchTitle: string;
      title?: string | undefined;
      timeOfDay?: string | undefined;
      timesOfDay?: string[] | undefined;
      repeatEveryMinutes?: number | null | undefined;
      windowEndTime?: string | null | undefined;
      recurrenceKind?: ReminderRecurrenceKind | undefined;
      intervalCount?: number | undefined;
      anchorDate?: string | null | undefined;
      daysOfWeek?: number[] | undefined;
      monthDays?: number[] | undefined;
      yearlyMonthDay?: string | null | undefined;
      leadDays?: number[] | undefined;
      onceDate?: string | null | undefined;
      untilDate?: string | null | undefined;
      maxOccurrences?: number | null | undefined;
      nagEveryMinutes?: number | null | undefined;
      nagMaxRetries?: number | undefined;
      channels?: NotificationChannel[] | null | undefined;
      logPrompt?: string | null | undefined;
      enabled?: boolean | undefined;
    }
  | {
      op: 'delete';
      id: string;
      matchTitle: string;
    };

export type NotificationPreferencesPatch = {
  preferredChannels?: NotificationChannel[] | undefined;
  checkinEnabled?: boolean | undefined;
  morningTime?: string | undefined;
  eveningTime?: string | undefined;
  timeZone?: string | undefined;
  notifyEvents?: {
    reminders?: boolean | undefined;
    systemSync?: boolean | undefined;
    goalAlerts?: boolean | undefined;
    webEntries?: boolean | undefined;
    eodSummary?: boolean | undefined;
    weeklyDigest?: boolean | undefined;
  } | undefined;
  syncTables?: string[] | null | undefined;
};

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

let tablesCheckedPools = new WeakSet<Pool>();

export async function ensureNotificationTables(pool: Pool): Promise<void> {
  if (tablesCheckedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM reminder_schedules LIMIT 0');
    tablesCheckedPools.add(pool);
    return;
  } catch {
    // Attempt idempotent creation if running against a non-migrated test pool with DDL rights
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS notification_preferences (
        workspace text NOT NULL,
        owner text NOT NULL,
        preferred_channels text[] NOT NULL DEFAULT ARRAY['messaging']::text[],
        checkin_enabled boolean NOT NULL DEFAULT false,
        morning_time text NOT NULL DEFAULT '08:30',
        evening_time text NOT NULL DEFAULT '21:00',
        time_zone text NOT NULL DEFAULT 'Asia/Kolkata',
        notify_events jsonb NOT NULL DEFAULT '{"reminders":true,"systemSync":true,"goalAlerts":true,"webEntries":false}'::jsonb,
        sync_tables text[],
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace, owner)
      );
      CREATE TABLE IF NOT EXISTS reminder_schedules (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        title text NOT NULL,
        time_of_day text NOT NULL,
        days_of_week smallint[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,5,6]::smallint[],
        once_date text,
        recurrence_kind text NOT NULL DEFAULT 'weekly',
        interval_count integer NOT NULL DEFAULT 1,
        anchor_date text,
        month_days smallint[],
        yearly_month_day text,
        times_of_day text[],
        repeat_every_minutes integer,
        window_end_time text,
        lead_days smallint[],
        nag_every_minutes integer,
        nag_max_retries integer NOT NULL DEFAULT 0,
        until_date text,
        max_occurrences integer,
        occurrence_count integer NOT NULL DEFAULT 0,
        fired_slots jsonb NOT NULL DEFAULT '{}'::jsonb,
        time_zone text NOT NULL DEFAULT 'Asia/Kolkata',
        channels text[],
        log_prompt text,
        enabled boolean NOT NULL DEFAULT true,
        snoozed_until timestamptz,
        last_fired_date text,
        skip_if_logged jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE reminder_schedules ADD COLUMN IF NOT EXISTS skip_if_logged jsonb;
      CREATE TABLE IF NOT EXISTS notification_outbox (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        channel text NOT NULL CHECK (channel IN ('messaging', 'voice', 'web')),
        kind text NOT NULL CHECK (kind IN ('reminder', 'checkin', 'notice', 'location_ping', 'entry_sync', 'eod_summary', 'weekly_digest', 'date_alert', 'care_alert')),
        reminder_id uuid REFERENCES reminder_schedules(id) ON DELETE SET NULL,
        title text NOT NULL,
        body text NOT NULL DEFAULT '',
        scheduled_for text NOT NULL DEFAULT '',
        log_prompt text,
        payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'acted', 'dismissed')),
        created_at timestamptz NOT NULL DEFAULT now(),
        delivered_at timestamptz,
        acted_at timestamptz
      );
    `);
    tablesCheckedPools.add(pool);
  } catch {
    // Runtime role without DDL relies on 039–043 migrations
  }
}

export function normalizeChannelInput(raw: unknown): NotificationChannel | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!clean) return null;
  if (clean === 'voice' || clean === 'speaker' || clean === 'echo' || clean === 'alexa' || clean === 'audio') {
    return 'voice';
  }
  if (clean === 'web' || clean === 'browser' || clean === 'in_app' || clean === 'app' || clean === 'ui' || clean === 'desktop') {
    return 'web';
  }
  if (
    clean === 'messaging' ||
    clean === 'message' ||
    clean === 'chat' ||
    clean === 'bot' ||
    clean === 'adapter' ||
    clean === 'mobile' ||
    /^[a-z0-9_]{2,24}$/.test(clean)
  ) {
    return 'messaging';
  }
  return null;
}

export function normalizeChannelList(raw: unknown): NotificationChannel[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw
          .split(/[,+/&]|\band\b/i)
          .map(part => part.trim())
          .filter(Boolean)
      : [];
  const out: NotificationChannel[] = [];
  for (const item of items) {
    if (typeof item === 'string' && item.trim().toLowerCase() === 'all') {
      for (const ch of notificationChannels) {
        if (!out.includes(ch)) out.push(ch);
      }
      continue;
    }
    const mapped = normalizeChannelInput(item);
    if (mapped && !out.includes(mapped)) out.push(mapped);
  }
  return out;
}

export function normalizeTimeOfDay(
  raw: unknown,
  fallbackMorning = '08:30',
  fallbackEvening = '21:00'
): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw).trim().toLowerCase();
  if (!text) return null;
  if (text === 'morning' || text === 'mrng' || text === 'am') return fallbackMorning;
  if (text === 'noon' || text === 'midday') return '12:00';
  if (text === 'afternoon') return '13:30';
  if (text === 'evening' || text === 'night' || text === 'tonight') return fallbackEvening;

  const match = /^(\d{1,2})(?:[:.](\d{1,2}))?\s*(a\.?m\.?|p\.?m\.?)?$/i.exec(text);
  if (!match) return null;
  let hour = Number.parseInt(match[1] ?? '', 10);
  const minute = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  const meridiem = (match[3] ?? '').replace(/\./g, '').toLowerCase();

  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) return null;
  if (meridiem === 'pm') {
    if (hour < 1 || hour > 12) return null;
    if (hour < 12) hour += 12;
  } else if (meridiem === 'am') {
    if (hour < 1 || hour > 12) return null;
    if (hour === 12) hour = 0;
  } else if (hour < 0 || hour > 23) {
    return null;
  }

  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function formatTime12h(hhmm: string): string {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return hhmm;
  const h24 = Number.parseInt(m[1]!, 10);
  const min = m[2]!;
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${min} ${suffix}`;
}

export function normalizeDaysOfWeek(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [0, 1, 2, 3, 4, 5, 6];
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (!clean || clean === 'daily' || clean === 'every day' || clean === 'everyday' || clean === 'all') {
      return [0, 1, 2, 3, 4, 5, 6];
    }
    if (clean === 'weekdays' || clean === 'weekday' || clean === 'mon-fri') {
      return [1, 2, 3, 4, 5];
    }
    if (clean === 'weekends' || clean === 'weekend') {
      return [0, 6];
    }
    const parts = clean.split(/[\s,;/]+/).filter(Boolean);
    return normalizeDaysOfWeek(parts);
  }
  if (!Array.isArray(raw)) return [0, 1, 2, 3, 4, 5, 6];

  const nameMap: Record<string, number> = {
    sun: 0, sunday: 0,
    mon: 1, monday: 1,
    tue: 2, tues: 2, tuesday: 2,
    wed: 3, wednesday: 3,
    thu: 4, thur: 4, thurs: 4, thursday: 4,
    fri: 5, friday: 5,
    sat: 6, saturday: 6
  };
  const set = new Set<number>();
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 0 && item <= 6) {
      set.add(item);
    } else if (typeof item === 'string') {
      const k = item.trim().toLowerCase();
      if (/^[0-6]$/.test(k)) set.add(Number.parseInt(k, 10));
      else if (nameMap[k] !== undefined) set.add(nameMap[k]!);
    }
  }
  const sorted = [...set].sort((a, b) => a - b);
  return sorted.length ? sorted : [0, 1, 2, 3, 4, 5, 6];
}

export function formatDaysLabel(days: readonly number[], onceDate?: string | null): string {
  if (onceDate) return `Once (${onceDate})`;
  const uniq = [...new Set(days)].sort((a, b) => a - b);
  if (uniq.length >= 7) return 'Daily';
  if (uniq.length === 5 && uniq.join(',') === '1,2,3,4,5') return 'Weekdays';
  if (uniq.length === 2 && uniq.join(',') === '0,6') return 'Weekends';
  return uniq.map(d => DAY_LABELS[d] ?? String(d)).join(', ');
}

export function normalizeRecurrenceKind(raw: unknown): ReminderRecurrenceKind | null {
  if (typeof raw !== 'string') return null;
  const k = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!k) return null;
  if (k === 'once' || k === 'onetime' || k === 'single' || k === 'date') return 'once';
  if (k === 'daily' || k === 'day' || k === 'days' || k === 'everyday' || k === 'everyndays') return 'daily';
  if (k === 'weekly' || k === 'week' || k === 'weeks' || k === 'weekdays' || k === 'weekends' || k === 'biweekly') return 'weekly';
  if (k === 'monthly' || k === 'month' || k === 'months' || k === 'quarterly') return 'monthly';
  if (k === 'yearly' || k === 'year' || k === 'years' || k === 'annual' || k === 'annually') return 'yearly';
  return null;
}

export function normalizeMonthDays(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'number'
      ? [raw]
      : typeof raw === 'string'
        ? raw.split(/[\s,;/]+/).filter(Boolean)
        : [];
  const set = new Set<number>();
  for (const item of items) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      if (item === -1 || (item >= 1 && item <= 31)) set.add(item);
    } else if (typeof item === 'string') {
      const s = item.trim().toLowerCase().replace(/(st|nd|rd|th)$/i, '');
      if (s === 'last' || s === 'end' || s === '-1' || s === 'eom') set.add(-1);
      else if (/^\d{1,2}$/.test(s)) {
        const n = Number.parseInt(s, 10);
        if (n >= 1 && n <= 31) set.add(n);
      }
    }
  }
  return [...set].sort((a, b) => (a === -1 ? 1 : b === -1 ? -1 : a - b));
}

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
};

export function normalizeYearlyMonthDay(raw: unknown, fallbackIsoDate?: string | null): string | null {
  const tryParse = (val: unknown): string | null => {
    if (typeof val !== 'string') return null;
    const s = val.trim().toLowerCase();
    if (!s) return null;
    const isoFull = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (isoFull) {
      const m = Number.parseInt(isoFull[2]!, 10);
      const d = Number.parseInt(isoFull[3]!, 10);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
    const mmdd = /^(\d{1,2})[-/](\d{1,2})$/.exec(s);
    if (mmdd) {
      const m = Number.parseInt(mmdd[1]!, 10);
      const d = Number.parseInt(mmdd[2]!, 10);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
    const named1 = /^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?$/.exec(s);
    if (named1 && MONTH_NAME_MAP[named1[1]!]) {
      const m = MONTH_NAME_MAP[named1[1]!]!;
      const d = Number.parseInt(named1[2]!, 10);
      if (d >= 1 && d <= 31) return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    const named2 = /^(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]+)$/.exec(s);
    if (named2 && MONTH_NAME_MAP[named2[2]!]) {
      const m = MONTH_NAME_MAP[named2[2]!]!;
      const d = Number.parseInt(named2[1]!, 10);
      if (d >= 1 && d <= 31) return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return null;
  };
  return tryParse(raw) ?? (fallbackIsoDate ? tryParse(fallbackIsoDate) : null);
}

export function normalizeLeadDays(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'number'
      ? [raw]
      : typeof raw === 'string'
        ? raw.split(/[\s,;/]+/).filter(Boolean)
        : [];
  const set = new Set<number>();
  for (const item of items) {
    const n = typeof item === 'number' ? item : Number.parseInt(String(item).trim().replace(/d$/i, ''), 10);
    if (Number.isInteger(n) && n >= 1 && n <= 60) set.add(n);
  }
  return [...set].sort((a, b) => b - a);
}

export function normalizeTimesOfDay(
  primaryHHMM: string,
  extraRaw: unknown,
  fallbackMorning = '08:30',
  fallbackEvening = '21:00'
): string[] {
  const set = new Set<string>([primaryHHMM]);
  const items = Array.isArray(extraRaw)
    ? extraRaw
    : typeof extraRaw === 'string' && extraRaw.trim()
      ? extraRaw.split(/[,;/]+/).map(s => s.trim()).filter(Boolean)
      : [];
  for (const item of items) {
    const parsed = normalizeTimeOfDay(item, fallbackMorning, fallbackEvening);
    if (parsed) set.add(parsed);
  }
  return [...set].sort((a, b) => hhmmToMinutes(a) - hhmmToMinutes(b));
}

function ordinalDay(n: number): string {
  if (n === -1) return 'Last day';
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const mod10 = n % 10;
  if (mod10 === 1) return `${n}st`;
  if (mod10 === 2) return `${n}nd`;
  if (mod10 === 3) return `${n}rd`;
  return `${n}th`;
}

function formatRepeatIntervalLabel(mins: number): string {
  if (mins % 60 === 0) {
    const hrs = mins / 60;
    return hrs === 1 ? 'Every hour' : `Every ${hrs}h`;
  }
  if (mins > 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return `Every ${hrs}h ${rem}m`;
  }
  return `Every ${mins}m`;
}

function daysInCalendarMonth(year: number, month1to12: number): number {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

function isoDateToEpochDays(isoDate: string): number {
  const ms = Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / 86_400_000) : 0;
}

function isoWeekday(isoDate: string): number {
  const ms = Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms).getUTCDay() : 0;
}

export function expandDailyTimeSlots(
  spec: Pick<ReminderSchedule, 'timeOfDay' | 'timesOfDay' | 'repeatEveryMinutes' | 'windowEndTime'>
): string[] {
  if (spec.repeatEveryMinutes && spec.repeatEveryMinutes >= 5) {
    const startMin = hhmmToMinutes(spec.timeOfDay);
    const rawEnd = spec.windowEndTime ? hhmmToMinutes(spec.windowEndTime) : Math.max(startMin, 22 * 60);
    const endMin = rawEnd >= startMin ? rawEnd : 23 * 60 + 59;
    const step = Math.max(5, Math.min(720, Math.round(spec.repeatEveryMinutes)));
    const out: string[] = [];
    for (let m = startMin; m <= endMin && out.length < 48; m += step) {
      const hh = String(Math.floor(m / 60)).padStart(2, '0');
      const mm = String(m % 60).padStart(2, '0');
      out.push(`${hh}:${mm}`);
    }
    return out.length ? out : [spec.timeOfDay];
  }
  const list = spec.timesOfDay && spec.timesOfDay.length ? spec.timesOfDay : [spec.timeOfDay];
  return [...new Set(list)].sort((a, b) => hhmmToMinutes(a) - hhmmToMinutes(b));
}

export function doesReminderMatchDate(
  rem: Pick<
    ReminderSchedule,
    | 'recurrenceKind'
    | 'intervalCount'
    | 'anchorDate'
    | 'daysOfWeek'
    | 'monthDays'
    | 'yearlyMonthDay'
    | 'leadDays'
    | 'onceDate'
    | 'untilDate'
  >,
  localDate: string
): { matches: boolean; leadOffsetDays: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) return { matches: false, leadOffsetDays: 0 };
  if (rem.untilDate && /^\d{4}-\d{2}-\d{2}$/.test(rem.untilDate) && localDate > rem.untilDate) {
    return { matches: false, leadOffsetDays: 0 };
  }

  const interval = Math.max(1, Math.round(rem.intervalCount || 1));
  const candidateLeads =
    rem.recurrenceKind === 'once' || rem.recurrenceKind === 'monthly' || rem.recurrenceKind === 'yearly'
      ? [0, ...rem.leadDays.filter(d => d >= 1 && d <= 60)]
      : [0];

  if (rem.recurrenceKind === 'once' || (rem.onceDate && rem.recurrenceKind === 'weekly')) {
    if (!rem.onceDate) return { matches: false, leadOffsetDays: 0 };
    for (const lead of candidateLeads) {
      const target = lead === 0 ? localDate : shiftDate(localDate, lead);
      if (target === rem.onceDate) return { matches: true, leadOffsetDays: lead };
    }
    return { matches: false, leadOffsetDays: 0 };
  }

  if (rem.recurrenceKind === 'daily') {
    if (interval === 1) return { matches: true, leadOffsetDays: 0 };
    const anchor = rem.anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(rem.anchorDate) ? rem.anchorDate : localDate;
    const diff = isoDateToEpochDays(localDate) - isoDateToEpochDays(anchor);
    return { matches: diff >= 0 && diff % interval === 0, leadOffsetDays: 0 };
  }

  if (rem.recurrenceKind === 'weekly') {
    const wk = isoWeekday(localDate);
    if (!rem.daysOfWeek.includes(wk)) return { matches: false, leadOffsetDays: 0 };
    if (interval > 1 && rem.anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(rem.anchorDate)) {
      const anchorSunday = isoDateToEpochDays(rem.anchorDate) - isoWeekday(rem.anchorDate);
      const curSunday = isoDateToEpochDays(localDate) - wk;
      const weeksDiff = Math.round((curSunday - anchorSunday) / 7);
      if (weeksDiff < 0 || weeksDiff % interval !== 0) return { matches: false, leadOffsetDays: 0 };
    }
    return { matches: true, leadOffsetDays: 0 };
  }

  if (rem.recurrenceKind === 'monthly') {
    const anchor = rem.anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(rem.anchorDate) ? rem.anchorDate : localDate;
    const aYear = Number.parseInt(anchor.slice(0, 4), 10);
    const aMonth = Number.parseInt(anchor.slice(5, 7), 10);
    const aDay = Number.parseInt(anchor.slice(8, 10), 10);
    const targetDays = rem.monthDays.length ? rem.monthDays : [aDay || 1];

    for (const lead of candidateLeads) {
      const checkDate = lead === 0 ? localDate : shiftDate(localDate, lead);
      const yr = Number.parseInt(checkDate.slice(0, 4), 10);
      const mo = Number.parseInt(checkDate.slice(5, 7), 10);
      const dy = Number.parseInt(checkDate.slice(8, 10), 10);
      const monthsDiff = (yr - aYear) * 12 + (mo - aMonth);
      if (monthsDiff < 0 || monthsDiff % interval !== 0) continue;
      const dim = daysInCalendarMonth(yr, mo);
      const hit = targetDays.some(md => (md === -1 ? dim : Math.min(md, dim)) === dy);
      if (hit) return { matches: true, leadOffsetDays: lead };
    }
    return { matches: false, leadOffsetDays: 0 };
  }

  if (rem.recurrenceKind === 'yearly') {
    const md = rem.yearlyMonthDay ?? normalizeYearlyMonthDay(rem.anchorDate);
    if (!md) return { matches: false, leadOffsetDays: 0 };
    const tMonth = Number.parseInt(md.slice(0, 2), 10);
    const tDay = Number.parseInt(md.slice(3, 5), 10);
    const anchorYear =
      rem.anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(rem.anchorDate)
        ? Number.parseInt(rem.anchorDate.slice(0, 4), 10)
        : null;

    for (const lead of candidateLeads) {
      const checkDate = lead === 0 ? localDate : shiftDate(localDate, lead);
      const yr = Number.parseInt(checkDate.slice(0, 4), 10);
      const mo = Number.parseInt(checkDate.slice(5, 7), 10);
      const dy = Number.parseInt(checkDate.slice(8, 10), 10);
      if (interval > 1 && anchorYear !== null && (yr < anchorYear || (yr - anchorYear) % interval !== 0)) continue;
      const dim = daysInCalendarMonth(yr, tMonth);
      if (mo === tMonth && dy === Math.min(tDay, dim)) {
        return { matches: true, leadOffsetDays: lead };
      }
    }
    return { matches: false, leadOffsetDays: 0 };
  }

  return { matches: false, leadOffsetDays: 0 };
}

export function formatReminderScheduleLabel(
  rem: Pick<
    ReminderSchedule,
    | 'timeOfDay'
    | 'timesOfDay'
    | 'repeatEveryMinutes'
    | 'windowEndTime'
    | 'recurrenceKind'
    | 'intervalCount'
    | 'daysOfWeek'
    | 'monthDays'
    | 'yearlyMonthDay'
    | 'leadDays'
    | 'onceDate'
    | 'untilDate'
    | 'nagEveryMinutes'
    | 'nagMaxRetries'
  >
): string {
  const interval = Math.max(1, Math.round(rem.intervalCount || 1));
  let dayPart = '';

  if (rem.recurrenceKind === 'once' || (rem.onceDate && rem.recurrenceKind === 'weekly')) {
    dayPart = `Once (${rem.onceDate ?? 'scheduled'})`;
  } else if (rem.recurrenceKind === 'daily') {
    dayPart = interval === 1 ? 'Daily' : `Every ${interval} days`;
  } else if (rem.recurrenceKind === 'weekly') {
    const base = formatDaysLabel(rem.daysOfWeek, null);
    dayPart = interval === 1 ? base : `Every ${interval} weeks (${base})`;
  } else if (rem.recurrenceKind === 'monthly') {
    const daysTxt = (rem.monthDays.length ? rem.monthDays : [1]).map(ordinalDay).join(', ');
    dayPart =
      interval === 1
        ? `Monthly · ${daysTxt}`
        : interval === 3
          ? `Quarterly · ${daysTxt}`
          : `Every ${interval} months · ${daysTxt}`;
  } else if (rem.recurrenceKind === 'yearly') {
    let dateTxt = rem.yearlyMonthDay ?? '';
    if (/^\d{2}-\d{2}$/.test(dateTxt)) {
      const mIdx = Number.parseInt(dateTxt.slice(0, 2), 10) - 1;
      const dNum = Number.parseInt(dateTxt.slice(3, 5), 10);
      dateTxt = `${MONTH_LABELS[mIdx] ?? dateTxt.slice(0, 2)} ${dNum}`;
    }
    dayPart = interval === 1 ? `Yearly · ${dateTxt}` : `Every ${interval} years · ${dateTxt}`;
  }

  if (rem.leadDays.length > 0 && (rem.recurrenceKind === 'once' || rem.recurrenceKind === 'monthly' || rem.recurrenceKind === 'yearly')) {
    dayPart += ` (+${rem.leadDays.map(d => `${d}d`).join(', ')} early)`;
  }

  let timePart = '';
  if (rem.repeatEveryMinutes && rem.repeatEveryMinutes >= 5) {
    const endClock = rem.windowEndTime ?? '22:00';
    timePart = `${formatRepeatIntervalLabel(rem.repeatEveryMinutes)} (${formatTime12h(rem.timeOfDay)}–${formatTime12h(endClock)})`;
  } else if (rem.timesOfDay.length > 1) {
    timePart = rem.timesOfDay.map(formatTime12h).join(', ');
  } else {
    timePart = formatTime12h(rem.timeOfDay);
  }

  const extras: string[] = [];
  if (rem.nagEveryMinutes && rem.nagEveryMinutes >= 5 && rem.nagMaxRetries > 0) {
    extras.push(`repeat ${rem.nagEveryMinutes}m ×${rem.nagMaxRetries} until done`);
  }
  if (rem.untilDate) {
    extras.push(`until ${rem.untilDate}`);
  }

  return `${dayPart} · ${timePart}${extras.length ? ` (${extras.join(', ')})` : ''}`;
}

export function computeNextReminderFireDisplay(
  rem: Pick<
    ReminderSchedule,
    | 'enabled'
    | 'timeOfDay'
    | 'timesOfDay'
    | 'repeatEveryMinutes'
    | 'windowEndTime'
    | 'recurrenceKind'
    | 'intervalCount'
    | 'anchorDate'
    | 'daysOfWeek'
    | 'monthDays'
    | 'yearlyMonthDay'
    | 'leadDays'
    | 'onceDate'
    | 'untilDate'
    | 'maxOccurrences'
    | 'occurrenceCount'
    | 'timeZone'
    | 'lastFiredDate'
    | 'firedSlots'
  >,
  now = new Date()
): string | null {
  if (!rem.enabled) return null;
  if (rem.maxOccurrences !== null && rem.occurrenceCount >= rem.maxOccurrences) return null;
  const clock = localClockInZone(now, rem.timeZone);
  const slots = expandDailyTimeSlots(rem);
  const firedTodaySet = new Set<string>(
    rem.firedSlots.date === clock.localDate && Array.isArray(rem.firedSlots.slots) ? rem.firedSlots.slots : []
  );

  for (let offset = 0; offset <= 400; offset += 1) {
    const candidateDate = offset === 0 ? clock.localDate : shiftDate(clock.localDate, offset);
    if (rem.untilDate && candidateDate > rem.untilDate) return null;
    const match = doesReminderMatchDate(rem, candidateDate);
    if (!match.matches) continue;

    if (offset === 0) {
      if (slots.length === 1 && rem.lastFiredDate === clock.localDate) continue;
      const nextTodaySlot = slots.find(sl => {
        const slotKey = match.leadOffsetDays > 0 ? `lead:${match.leadOffsetDays}:${sl}` : sl;
        if (firedTodaySet.has(slotKey) || firedTodaySet.has(sl)) return false;
        return hhmmToMinutes(sl) >= clock.minutes;
      });
      if (nextTodaySlot) {
        return `Today ${formatTime12h(nextTodaySlot)}${match.leadOffsetDays > 0 ? ` (${match.leadOffsetDays}d early)` : ''}`;
      }
      continue;
    }

    const firstSlot = slots[0] ?? rem.timeOfDay;
    const dayPrefix = offset === 1 ? 'Tomorrow' : candidateDate;
    return `${dayPrefix} ${formatTime12h(firstSlot)}${match.leadOffsetDays > 0 ? ` (${match.leadOffsetDays}d early)` : ''}`;
  }
  return null;
}

export function formatChannelLabel(channels: readonly NotificationChannel[]): string {
  const map: Record<NotificationChannel, string> = {
    messaging: 'Messaging app',
    voice: 'Voice speaker',
    web: 'Web & browser'
  };
  return channels.map(ch => map[ch] ?? ch).join(' + ');
}

function localClockInZone(now: Date, timeZone: string): { localDate: string; weekday: number; minutes: number } {
  let tz = timeZone || 'Asia/Kolkata';
  let localDate: string;
  try {
    localDate = dateInZone(now.toISOString(), tz);
  } catch {
    tz = 'UTC';
    localDate = dateInZone(now.toISOString(), 'UTC');
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);
  const wkStr = (parts.find(p => p.type === 'weekday')?.value ?? 'Sun').slice(0, 3).toLowerCase();
  const hrRaw = Number.parseInt(parts.find(p => p.type === 'hour')?.value ?? '0', 10);
  const minRaw = Number.parseInt(parts.find(p => p.type === 'minute')?.value ?? '0', 10);
  const wkMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const hr = Number.isFinite(hrRaw) ? hrRaw % 24 : 0;
  const min = Number.isFinite(minRaw) ? minRaw : 0;
  return {
    localDate,
    weekday: wkMap[wkStr] ?? 0,
    minutes: hr * 60 + min
  };
}

function hhmmToMinutes(hhmm: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return 0;
  return Number.parseInt(m[1]!, 10) * 60 + Number.parseInt(m[2]!, 10);
}

function parseFiredSlots(raw: unknown): ReminderFiredSlotsState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const slots = Array.isArray(rec.slots) ? rec.slots.map(s => String(s)).filter(Boolean) : undefined;
  let nag: ReminderNagState | null = null;
  if (rec.nag && typeof rec.nag === 'object' && !Array.isArray(rec.nag)) {
    const n = rec.nag as Record<string, unknown>;
    if (typeof n.date === 'string' && typeof n.slot === 'string' && typeof n.lastAt === 'string') {
      nag = {
        date: n.date,
        slot: n.slot,
        count: Number.isFinite(Number(n.count)) ? Number(n.count) : 0,
        lastAt: n.lastAt
      };
    }
  }
  return {
    ...(typeof rec.date === 'string' ? { date: rec.date } : {}),
    ...(slots ? { slots } : {}),
    ...(nag ? { nag } : {})
  };
}

/** Reads a stored skip rule. Anything incomplete is no rule at all. */
export function normalizeSkipIfLogged(raw: unknown): SkipIfLoggedRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const tableName = typeof rec.tableName === 'string' ? rec.tableName.trim().slice(0, 120) : '';
  const matchField = typeof rec.matchField === 'string' ? rec.matchField.trim().slice(0, 120) : '';
  const matchValue = typeof rec.matchValue === 'string' ? rec.matchValue.trim().slice(0, 200) : '';
  if (!tableName || !matchField || !matchValue) return null;
  return { tableName, matchField, matchValue, matchMode: rec.matchMode === 'contains' ? 'contains' : 'equals' };
}

/** Pure. True when one logged row's values match the rule. Case-insensitive; a missing field never matches. */
export function matchesSkipRule(values: Record<string, unknown>, rule: SkipIfLoggedRule): boolean {
  const raw = values[rule.matchField];
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return false;
  const have = String(raw).trim().toLowerCase();
  const want = rule.matchValue.trim().toLowerCase();
  if (!want) return false;
  return rule.matchMode === 'contains' ? have.includes(want) : have === want;
}

/**
 * True when a row in the rule's table, logged on the local day in the reminder's zone, matches the rule.
 * Fails open: a missing table or a failed query returns false, so the reminder still fires.
 */
export async function alreadyLoggedToday(
  pool: Pool,
  workspace: string,
  owner: string,
  rule: SkipIfLoggedRule,
  now: Date,
  timeZone: string
): Promise<boolean> {
  try {
    const today = localClockInZone(now, timeZone).localDate;
    const { rows } = await pool.query<{ values: unknown }>(
      `SELECT e.values
         FROM tracker_entries e
         JOIN tracker_contracts c ON c.id = e.tracker_id
        WHERE e.workspace = $1 AND e.owner = $2
          AND lower(c.name) = lower($3)
          AND to_char(e.occurred_at AT TIME ZONE $4, 'YYYY-MM-DD') = $5
        LIMIT 200`,
      [workspace, owner, rule.tableName, timeZone, today]
    );
    return rows.some(row => {
      const values = row.values && typeof row.values === 'object' && !Array.isArray(row.values)
        ? (row.values as Record<string, unknown>)
        : {};
      return matchesSkipRule(values, rule);
    });
  } catch {
    return false;
  }
}

function mapReminderRow(row: Record<string, unknown>, now = new Date()): ReminderSchedule {
  const rawChannels = Array.isArray(row.channels) ? normalizeChannelList(row.channels) : [];
  const rawDays = Array.isArray(row.days_of_week)
    ? (row.days_of_week as unknown[]).map(v => Number(v)).filter(n => Number.isInteger(n) && n >= 0 && n <= 6)
    : [0, 1, 2, 3, 4, 5, 6];
  const timeOfDay = String(row.time_of_day ?? '08:30');
  const timesOfDay = normalizeTimesOfDay(timeOfDay, row.times_of_day);
  const onceDate = typeof row.once_date === 'string' && row.once_date ? row.once_date : null;
  const parsedKind = normalizeRecurrenceKind(row.recurrence_kind);
  const recurrenceKind: ReminderRecurrenceKind = parsedKind ?? (onceDate ? 'once' : 'weekly');
  const intervalCount = Math.max(1, Math.min(365, Number.parseInt(String(row.interval_count ?? '1'), 10) || 1));
  const anchorDate = typeof row.anchor_date === 'string' && row.anchor_date ? row.anchor_date : null;
  const monthDays = normalizeMonthDays(row.month_days);
  const yearlyMonthDay = normalizeYearlyMonthDay(row.yearly_month_day, recurrenceKind === 'yearly' ? (onceDate ?? anchorDate) : null);
  const leadDays = normalizeLeadDays(row.lead_days);
  const repeatRaw = row.repeat_every_minutes != null ? Number(row.repeat_every_minutes) : null;
  const repeatEveryMinutes = repeatRaw !== null && Number.isFinite(repeatRaw) && repeatRaw >= 5 ? Math.round(repeatRaw) : null;
  const windowEndTime = typeof row.window_end_time === 'string' && row.window_end_time ? normalizeTimeOfDay(row.window_end_time) : null;
  const untilDate = typeof row.until_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.until_date) ? row.until_date : null;
  const maxOccRaw = row.max_occurrences != null ? Number(row.max_occurrences) : null;
  const maxOccurrences = maxOccRaw !== null && Number.isFinite(maxOccRaw) && maxOccRaw >= 1 ? Math.round(maxOccRaw) : null;
  const occurrenceCount = Math.max(0, Number.parseInt(String(row.occurrence_count ?? '0'), 10) || 0);
  const nagMinRaw = row.nag_every_minutes != null ? Number(row.nag_every_minutes) : null;
  const nagEveryMinutes = nagMinRaw !== null && Number.isFinite(nagMinRaw) && nagMinRaw >= 5 ? Math.round(nagMinRaw) : null;
  const nagMaxRetries = nagEveryMinutes
    ? Math.max(1, Math.min(12, Number.parseInt(String(row.nag_max_retries ?? '3'), 10) || 3))
    : 0;
  const timeZone = typeof row.time_zone === 'string' && row.time_zone ? row.time_zone : 'Asia/Kolkata';
  const enabled = Boolean(row.enabled);
  const lastFiredDate = typeof row.last_fired_date === 'string' && row.last_fired_date ? row.last_fired_date : null;
  const firedSlots = parseFiredSlots(row.fired_slots);
  const daysOfWeek = rawDays.length ? rawDays : [0, 1, 2, 3, 4, 5, 6];

  const baseSpec = {
    timeOfDay,
    timesOfDay,
    repeatEveryMinutes,
    windowEndTime,
    recurrenceKind,
    intervalCount,
    anchorDate,
    daysOfWeek,
    monthDays,
    yearlyMonthDay,
    leadDays,
    onceDate,
    untilDate,
    maxOccurrences,
    occurrenceCount,
    nagEveryMinutes,
    nagMaxRetries,
    timeZone,
    enabled,
    lastFiredDate,
    firedSlots
  };

  return {
    id: String(row.id),
    title: String(row.title ?? ''),
    ...baseSpec,
    scheduleSummary: formatReminderScheduleLabel(baseSpec),
    nextFireDisplay: computeNextReminderFireDisplay(baseSpec, now),
    channels: rawChannels.length ? rawChannels : null,
    logPrompt: typeof row.log_prompt === 'string' && row.log_prompt.trim() ? row.log_prompt.trim() : null,
    skipIfLogged: normalizeSkipIfLogged(row.skip_if_logged),
    snoozedUntil:
      row.snoozed_until instanceof Date
        ? row.snoozed_until.toISOString()
        : typeof row.snoozed_until === 'string'
          ? row.snoozed_until
          : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? '')
  };
}

function parseNotifyEvents(raw: unknown): NotifyEventFlags {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    reminders: rec.reminders !== undefined ? Boolean(rec.reminders) : true,
    systemSync: rec.systemSync !== undefined ? Boolean(rec.systemSync) : rec.system_sync !== undefined ? Boolean(rec.system_sync) : true,
    goalAlerts: rec.goalAlerts !== undefined ? Boolean(rec.goalAlerts) : rec.goal_alerts !== undefined ? Boolean(rec.goal_alerts) : true,
    webEntries: rec.webEntries !== undefined ? Boolean(rec.webEntries) : rec.web_entries !== undefined ? Boolean(rec.web_entries) : false,
    eodSummary: rec.eodSummary !== undefined ? Boolean(rec.eodSummary) : rec.eod_summary !== undefined ? Boolean(rec.eod_summary) : true,
    weeklyDigest: rec.weeklyDigest !== undefined ? Boolean(rec.weeklyDigest) : rec.weekly_digest !== undefined ? Boolean(rec.weekly_digest) : true
  };
}

function mapOutboxRow(row: Record<string, unknown>): OutboxNotification {
  const ch = normalizeChannelInput(row.channel) ?? 'messaging';
  const kind: OutboxKind =
    row.kind === 'checkin' ||
    row.kind === 'notice' ||
    row.kind === 'location_ping' ||
    row.kind === 'entry_sync' ||
    row.kind === 'eod_summary' ||
    row.kind === 'weekly_digest' ||
    row.kind === 'date_alert' ||
    row.kind === 'care_alert' ||
    row.kind === 'unresolved_followup' ||
    row.kind === 'sprint_nudge' ||
    row.kind === 'odometer_alert' ||
    row.kind === 'wisdom_reflection'
      ? row.kind
      : 'reminder';
  const status =
    row.status === 'delivered' || row.status === 'acted' || row.status === 'dismissed' ? row.status : 'pending';
  const payloadObj =
    row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
      ? (row.payload as Record<string, unknown>)
      : {};
  return {
    id: String(row.id),
    channel: ch,
    kind,
    reminderId: typeof row.reminder_id === 'string' && row.reminder_id ? row.reminder_id : null,
    title: String(row.title ?? ''),
    body: String(row.body ?? ''),
    scheduledFor: String(row.scheduled_for ?? ''),
    logPrompt: typeof row.log_prompt === 'string' && row.log_prompt.trim() ? row.log_prompt.trim() : null,
    payload: payloadObj,
    status,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? '')
  };
}

export async function hasPairedDeviceAdapter(pool: Pool, workspace: string, owner: string): Promise<boolean> {
  try {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM device_logins WHERE workspace = $1 AND username = $2 LIMIT 1',
      [workspace, owner]
    );
    return (rowCount ?? 0) > 0;
  } catch {
    return false;
  }
}

export async function readNotificationPreferences(
  pool: Pool,
  workspace: string,
  owner: string
): Promise<NotificationPreferences> {
  await ensureNotificationTables(pool);
  const { rows } = await pool
    .query<Record<string, unknown>>(
      'SELECT * FROM notification_preferences WHERE workspace = $1 AND owner = $2 LIMIT 1',
      [workspace, owner]
    )
    .catch(() => ({ rows: [] as Record<string, unknown>[] }));

  const row = rows[0];
  if (!row) {
    const paired = await hasPairedDeviceAdapter(pool, workspace, owner);
    return {
      preferredChannels: paired ? ['messaging'] : ['web'],
      checkinEnabled: false,
      morningTime: '08:30',
      eveningTime: '21:00',
      timeZone: 'Asia/Kolkata',
      notifyEvents: parseNotifyEvents(undefined),
      syncTables: null,
      updatedAt: new Date(0).toISOString()
    };
  }

  const parsedChannels = normalizeChannelList(row.preferred_channels);
  const rawSyncTables = Array.isArray(row.sync_tables)
    ? (row.sync_tables as unknown[]).map(x => String(x ?? '').trim()).filter(Boolean)
    : null;
  return {
    preferredChannels: parsedChannels.length ? parsedChannels : ['messaging'],
    checkinEnabled: Boolean(row.checkin_enabled),
    morningTime: normalizeTimeOfDay(row.morning_time) ?? '08:30',
    eveningTime: normalizeTimeOfDay(row.evening_time) ?? '21:00',
    timeZone: typeof row.time_zone === 'string' && row.time_zone.trim() ? row.time_zone.trim() : 'Asia/Kolkata',
    notifyEvents: parseNotifyEvents(row.notify_events),
    syncTables: rawSyncTables,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? '')
  };
}

export const notificationPreferencesPatchSchema = z.strictObject({
  preferredChannels: z.array(z.string().trim().min(1).max(32)).min(1).max(4).optional(),
  checkinEnabled: z.boolean().optional(),
  morningTime: z.string().trim().min(1).max(20).optional(),
  eveningTime: z.string().trim().min(1).max(20).optional(),
  timeZone: z.string().trim().min(1).max(64).optional(),
  notifyEvents: z
    .strictObject({
      reminders: z.boolean().optional(),
      systemSync: z.boolean().optional(),
      goalAlerts: z.boolean().optional(),
      webEntries: z.boolean().optional(),
      eodSummary: z.boolean().optional(),
      weeklyDigest: z.boolean().optional()
    })
    .optional(),
  syncTables: z.array(z.string().trim().min(1).max(80)).max(60).nullable().optional()
});

export async function saveNotificationPreferences(
  pool: Pool,
  workspace: string,
  owner: string,
  patch: NotificationPreferencesPatch
): Promise<NotificationPreferences> {
  await ensureNotificationTables(pool);
  const prev = await readNotificationPreferences(pool, workspace, owner);
  const nextChannels =
    patch.preferredChannels && patch.preferredChannels.length
      ? normalizeChannelList(patch.preferredChannels)
      : prev.preferredChannels;
  const nextMorning =
    patch.morningTime !== undefined
      ? normalizeTimeOfDay(patch.morningTime, prev.morningTime, prev.eveningTime) ?? prev.morningTime
      : prev.morningTime;
  const nextEvening =
    patch.eveningTime !== undefined
      ? normalizeTimeOfDay(patch.eveningTime, prev.morningTime, prev.eveningTime) ?? prev.eveningTime
      : prev.eveningTime;
  const nextTz = patch.timeZone?.trim() || prev.timeZone;
  const nextCheckin = patch.checkinEnabled !== undefined ? patch.checkinEnabled : prev.checkinEnabled;
  const nextEvents: NotifyEventFlags = {
    ...prev.notifyEvents,
    ...(patch.notifyEvents
      ? {
          ...(patch.notifyEvents.reminders !== undefined ? { reminders: patch.notifyEvents.reminders } : {}),
          ...(patch.notifyEvents.systemSync !== undefined ? { systemSync: patch.notifyEvents.systemSync } : {}),
          ...(patch.notifyEvents.goalAlerts !== undefined ? { goalAlerts: patch.notifyEvents.goalAlerts } : {}),
          ...(patch.notifyEvents.webEntries !== undefined ? { webEntries: patch.notifyEvents.webEntries } : {}),
          ...(patch.notifyEvents.eodSummary !== undefined ? { eodSummary: patch.notifyEvents.eodSummary } : {}),
          ...(patch.notifyEvents.weeklyDigest !== undefined ? { weeklyDigest: patch.notifyEvents.weeklyDigest } : {})
        }
      : {})
  };
  const nextSyncTables =
    patch.syncTables !== undefined
      ? patch.syncTables === null
        ? null
        : patch.syncTables.map(t => t.trim()).filter(Boolean)
      : prev.syncTables;

  await pool.query(
    `INSERT INTO notification_preferences
       (workspace, owner, preferred_channels, checkin_enabled, morning_time, evening_time, time_zone, notify_events, sync_tables, updated_at)
     VALUES ($1, $2, $3::text[], $4, $5, $6, $7, $8::jsonb, $9::text[], now())
     ON CONFLICT (workspace, owner) DO UPDATE SET
       preferred_channels = EXCLUDED.preferred_channels,
       checkin_enabled = EXCLUDED.checkin_enabled,
       morning_time = EXCLUDED.morning_time,
       evening_time = EXCLUDED.evening_time,
       time_zone = EXCLUDED.time_zone,
       notify_events = EXCLUDED.notify_events,
       sync_tables = EXCLUDED.sync_tables,
       updated_at = now()`,
    [
      workspace,
      owner,
      nextChannels.length ? nextChannels : ['messaging'],
      nextCheckin,
      nextMorning,
      nextEvening,
      nextTz,
      JSON.stringify(nextEvents),
      nextSyncTables
    ]
  );

  return readNotificationPreferences(pool, workspace, owner);
}

export type CreateOrUpdateReminderInput = {
  title: string;
  timeOfDay: string;
  timesOfDay?: string[] | string | undefined;
  repeatEveryMinutes?: number | null | undefined;
  windowEndTime?: string | null | undefined;
  recurrenceKind?: ReminderRecurrenceKind | string | undefined;
  intervalCount?: number | undefined;
  anchorDate?: string | null | undefined;
  daysOfWeek?: number[] | string | undefined;
  monthDays?: number[] | string | undefined;
  yearlyMonthDay?: string | null | undefined;
  leadDays?: number[] | string | undefined;
  onceDate?: string | null | undefined;
  untilDate?: string | null | undefined;
  maxOccurrences?: number | null | undefined;
  nagEveryMinutes?: number | null | undefined;
  nagMaxRetries?: number | undefined;
  timeZone?: string | undefined;
  channels?: NotificationChannel[] | null | undefined;
  logPrompt?: string | null | undefined;
  enabled?: boolean | undefined;
  skipIfLogged?: SkipIfLoggedRule | null | undefined;
};

export async function listReminders(
  pool: Pool,
  workspace: string,
  owner: string,
  now = new Date()
): Promise<ReminderSchedule[]> {
  await ensureNotificationTables(pool);
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT * FROM reminder_schedules
      WHERE workspace = $1 AND owner = $2
      ORDER BY time_of_day ASC, created_at ASC`,
    [workspace, owner]
  );
  return rows.map(r => mapReminderRow(r, now));
}

export async function createReminder(
  pool: Pool,
  workspace: string,
  owner: string,
  input: CreateOrUpdateReminderInput,
  now = new Date()
): Promise<ReminderSchedule> {
  await ensureNotificationTables(pool);
  const prefs = await readNotificationPreferences(pool, workspace, owner);
  const cleanTitle = input.title.trim().slice(0, 200);
  if (!cleanTitle) throw new Error('Reminder title is required');
  const hhmm = normalizeTimeOfDay(input.timeOfDay, prefs.morningTime, prefs.eveningTime);
  if (!hhmm) throw new Error(`Invalid reminder time "${input.timeOfDay}"`);

  const tz = input.timeZone?.trim() || prefs.timeZone || 'Asia/Kolkata';
  const clock = localClockInZone(now, tz);
  const rawOnce = input.onceDate && /^\d{4}-\d{2}-\d{2}$/.test(input.onceDate.trim()) ? input.onceDate.trim() : null;
  const explicitKind = normalizeRecurrenceKind(input.recurrenceKind);
  const recurrenceKind: ReminderRecurrenceKind =
    explicitKind ??
    (input.yearlyMonthDay ? 'yearly' : input.monthDays ? 'monthly' : rawOnce ? 'once' : 'weekly');

  const intervalCount = Math.max(1, Math.min(365, Math.round(Number(input.intervalCount ?? 1) || 1)));
  const anchorDate =
    input.anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(input.anchorDate.trim())
      ? input.anchorDate.trim()
      : rawOnce ?? clock.localDate;

  const days = normalizeDaysOfWeek(input.daysOfWeek);
  let monthDays = normalizeMonthDays(input.monthDays);
  if (recurrenceKind === 'monthly' && monthDays.length === 0) {
    const fallbackDay = Number.parseInt(anchorDate.slice(8, 10), 10);
    monthDays = [Number.isInteger(fallbackDay) && fallbackDay >= 1 && fallbackDay <= 31 ? fallbackDay : 1];
  }
  const yearlyMonthDay =
    recurrenceKind === 'yearly'
      ? normalizeYearlyMonthDay(input.yearlyMonthDay, rawOnce ?? anchorDate) ?? anchorDate.slice(5, 10)
      : null;
  const onceDate = recurrenceKind === 'once' ? (rawOnce ?? anchorDate) : null;
  const leadDays = normalizeLeadDays(input.leadDays);

  const timesOfDay = normalizeTimesOfDay(hhmm, input.timesOfDay, prefs.morningTime, prefs.eveningTime);
  const primaryTime = timesOfDay[0] ?? hhmm;
  const repeatEveryMinutes =
    input.repeatEveryMinutes != null && Number.isFinite(Number(input.repeatEveryMinutes)) && Number(input.repeatEveryMinutes) >= 5
      ? Math.min(720, Math.round(Number(input.repeatEveryMinutes)))
      : null;
  const windowEndTime = repeatEveryMinutes
    ? (input.windowEndTime ? normalizeTimeOfDay(input.windowEndTime, prefs.morningTime, prefs.eveningTime) : '22:00')
    : null;

  const untilDate = input.untilDate && /^\d{4}-\d{2}-\d{2}$/.test(input.untilDate.trim()) ? input.untilDate.trim() : null;
  const maxOccurrences =
    input.maxOccurrences != null && Number.isFinite(Number(input.maxOccurrences)) && Number(input.maxOccurrences) >= 1
      ? Math.round(Number(input.maxOccurrences))
      : null;

  const nagEveryMinutes =
    input.nagEveryMinutes != null && Number.isFinite(Number(input.nagEveryMinutes)) && Number(input.nagEveryMinutes) >= 5
      ? Math.min(240, Math.round(Number(input.nagEveryMinutes)))
      : null;
  const nagMaxRetries = nagEveryMinutes
    ? Math.max(1, Math.min(12, Math.round(Number(input.nagMaxRetries ?? 3) || 3)))
    : 0;

  const channels = input.channels && input.channels.length ? normalizeChannelList(input.channels) : null;
  const logPrompt = input.logPrompt?.trim() ? input.logPrompt.trim().slice(0, 240) : null;
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;
  const skipIfLogged = normalizeSkipIfLogged(input.skipIfLogged);

  // Determine which of today's slots have already elapsed (>5m ago) so we don't fire stale morning slots on creation
  const slots = expandDailyTimeSlots({
    timeOfDay: primaryTime,
    timesOfDay,
    repeatEveryMinutes,
    windowEndTime
  });
  const elapsedSlots = slots.filter(sl => clock.minutes > hhmmToMinutes(sl) + 5);
  const appliesToday = !onceDate || onceDate === clock.localDate;
  const initialLastFired = appliesToday && elapsedSlots.length >= slots.length ? clock.localDate : null;
  const initialFiredSlots: ReminderFiredSlotsState =
    appliesToday && elapsedSlots.length > 0 ? { date: clock.localDate, slots: elapsedSlots } : {};

  // A retry or a restart must not stack a second identical reminder. Same title, time and day made in the last minute is the same one.
  if (enabled) {
    const recent = await pool.query<Record<string, unknown>>(
      `SELECT * FROM reminder_schedules
        WHERE workspace = $1 AND owner = $2 AND enabled = true AND created_at > now() - interval '1 minute'
        ORDER BY created_at DESC LIMIT 20`,
      [workspace, owner]
    );
    const twin = recent.rows.find(row => isDuplicateReminder(
      {
        title: String(row.title ?? ''),
        timeOfDay: String(row.time_of_day ?? ''),
        onceDate: row.once_date ? String(row.once_date).slice(0, 10) : null,
        daysOfWeek: Array.isArray(row.days_of_week) ? (row.days_of_week as unknown[]).map(Number) : [],
        enabled: row.enabled !== false,
        createdAtMs: row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(String(row.created_at ?? ''))
      },
      { title: cleanTitle, timeOfDay: primaryTime, onceDate, daysOfWeek: days },
      Date.now()
    ));
    if (twin) return mapReminderRow(twin, now);
  }

  const id = randomUUID();
  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO reminder_schedules
       (id, workspace, owner, title, time_of_day, days_of_week, once_date, time_zone, channels, log_prompt, enabled, last_fired_date,
        recurrence_kind, interval_count, anchor_date, month_days, yearly_month_day, times_of_day, repeat_every_minutes, window_end_time,
        lead_days, nag_every_minutes, nag_max_retries, until_date, max_occurrences, occurrence_count, fired_slots, skip_if_logged, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::smallint[], $7, $8, $9::text[], $10, $11, $12,
             $13, $14, $15, $16::smallint[], $17, $18::text[], $19, $20,
             $21::smallint[], $22, $23, $24, $25, 0, $26::jsonb, $27::jsonb, now(), now())
     RETURNING *`,
    [
      id,
      workspace,
      owner,
      cleanTitle,
      primaryTime,
      days,
      onceDate,
      tz,
      channels && channels.length ? channels : null,
      logPrompt,
      enabled,
      initialLastFired,
      recurrenceKind,
      intervalCount,
      anchorDate,
      monthDays.length ? monthDays : null,
      yearlyMonthDay,
      timesOfDay,
      repeatEveryMinutes,
      windowEndTime,
      leadDays.length ? leadDays : null,
      nagEveryMinutes,
      nagMaxRetries,
      untilDate,
      maxOccurrences,
      JSON.stringify(initialFiredSlots),
      skipIfLogged ? JSON.stringify(skipIfLogged) : null
    ]
  );
  return mapReminderRow(rows[0]!, now);
}

export type ReminderIdentity = { title: string; timeOfDay: string; onceDate: string | null; daysOfWeek: readonly number[] };

/** True when an active reminder made less than a minute ago says the same thing at the same time. */
export function isDuplicateReminder(
  existing: ReminderIdentity & { enabled: boolean; createdAtMs: number },
  candidate: ReminderIdentity,
  nowMs: number
): boolean {
  if (!existing.enabled || !Number.isFinite(existing.createdAtMs)) return false;
  if (nowMs - existing.createdAtMs >= 60_000) return false;
  const norm = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
  const days = (list: readonly number[]) => [...list].sort((a, b) => a - b).join(',');
  return norm(existing.title) === norm(candidate.title)
    && existing.timeOfDay === candidate.timeOfDay
    && (existing.onceDate ?? '') === (candidate.onceDate ?? '')
    && days(existing.daysOfWeek) === days(candidate.daysOfWeek);
}

export type OpenReminderToday = { id: string; title: string; dueTime: string };

/** The 'HH:MM' a stored outbox row was due at, or the clock time it was written in the zone. */
function dueTimeOf(row: Record<string, unknown>, timeZone: string): string {
  const slot = /(\d{2}:\d{2})$/.exec(String(row.scheduled_for ?? '').trim());
  if (slot) return slot[1]!;
  const at = row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at ?? ''));
  if (!Number.isFinite(at.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

/**
 * Read-only. The reminders that went out on one local day and are still open: no row for that occurrence was
 * acted on or dismissed. One occurrence is one reminder at one scheduled slot, so a nag or a later repeat of the
 * same reminder is not closed by an earlier one. A reminder that has not fired yet is not listed.
 * Sorted by due time, at most ten.
 */
export async function listOpenRemindersForDay(
  pool: Pool,
  workspace: string,
  owner: string,
  day: string,
  timeZone: string
): Promise<OpenReminderToday[]> {
  await ensureNotificationTables(pool);
  const { startMs, endMs } = dayWindow(day, timeZone);
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT id, reminder_id, title, scheduled_for, status, created_at FROM notification_outbox
      WHERE workspace = $1 AND owner = $2 AND kind = 'reminder' AND created_at >= $3 AND created_at < $4
      ORDER BY created_at ASC`,
    [workspace, owner, new Date(startMs).toISOString(), new Date(endMs).toISOString()]
  );
  const occurrences = new Map<string, { closed: boolean; latest: Record<string, unknown> }>();
  for (const row of rows) {
    const reminder = typeof row.reminder_id === 'string' && row.reminder_id ? row.reminder_id : String(row.id);
    const key = `${reminder}|${String(row.scheduled_for ?? '')}`;
    const closed = row.status === 'acted' || row.status === 'dismissed';
    const seen = occurrences.get(key);
    if (seen) {
      seen.closed = seen.closed || closed;
      seen.latest = row;
    } else {
      occurrences.set(key, { closed, latest: row });
    }
  }
  return [...occurrences.values()]
    .filter(o => !o.closed)
    .map(o => ({ id: String(o.latest.id), title: String(o.latest.title ?? ''), dueTime: dueTimeOf(o.latest, timeZone) }))
    .sort((a, b) => a.dueTime.localeCompare(b.dueTime))
    .slice(0, 10);
}

export type DeliveryRecord = { at: string; title: string; summary: string; status: string };

/** The newest delivery records, so "did it fire" is answered from what was sent, not from the schedule. */
export async function listRecentDeliveries(pool: Pool, workspace: string, owner: string, limit = 5): Promise<DeliveryRecord[]> {
  try {
    const { rows } = await pool.query<Record<string, unknown>>(
      `SELECT title, body, status, created_at, delivered_at FROM notification_outbox
        WHERE workspace = $1 AND owner = $2
        ORDER BY created_at DESC LIMIT $3`,
      [workspace, owner, Math.max(1, Math.min(20, limit))]
    );
    return rows.map(row => {
      const when = row.delivered_at ?? row.created_at;
      return {
        at: when instanceof Date ? when.toISOString() : String(when ?? ''),
        title: String(row.title ?? '').slice(0, 120),
        summary: String(row.body ?? '').slice(0, 160),
        status: String(row.status ?? '')
      };
    });
  } catch {
    return [];
  }
}

export async function updateReminder(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string,
  patch: Partial<CreateOrUpdateReminderInput>,
  now = new Date()
): Promise<ReminderSchedule | null> {
  await ensureNotificationTables(pool);
  const existingRows = await pool.query<Record<string, unknown>>(
    'SELECT * FROM reminder_schedules WHERE id = $1 AND workspace = $2 AND owner = $3 LIMIT 1',
    [id, workspace, owner]
  );
  if (!existingRows.rows[0]) return null;
  const prev = mapReminderRow(existingRows.rows[0], now);
  const prefs = await readNotificationPreferences(pool, workspace, owner);

  const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 200) : prev.title;
  if (!nextTitle) throw new Error('Reminder title cannot be empty');
  const nextTime =
    patch.timeOfDay !== undefined
      ? normalizeTimeOfDay(patch.timeOfDay, prefs.morningTime, prefs.eveningTime)
      : prev.timeOfDay;
  if (!nextTime) throw new Error(`Invalid reminder time "${patch.timeOfDay}"`);

  const nextTz = patch.timeZone?.trim() || prev.timeZone;
  const clock = localClockInZone(now, nextTz);

  const nextKind: ReminderRecurrenceKind =
    patch.recurrenceKind !== undefined
      ? normalizeRecurrenceKind(patch.recurrenceKind) ?? prev.recurrenceKind
      : patch.yearlyMonthDay
        ? 'yearly'
        : patch.monthDays
          ? 'monthly'
          : patch.onceDate
            ? 'once'
            : prev.recurrenceKind;

  const nextInterval =
    patch.intervalCount !== undefined
      ? Math.max(1, Math.min(365, Math.round(Number(patch.intervalCount) || 1)))
      : prev.intervalCount;
  const nextAnchor =
    patch.anchorDate !== undefined
      ? patch.anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.anchorDate.trim())
        ? patch.anchorDate.trim()
        : null
      : prev.anchorDate ?? clock.localDate;

  const nextDays = patch.daysOfWeek !== undefined ? normalizeDaysOfWeek(patch.daysOfWeek) : prev.daysOfWeek;
  const rawOnce =
    patch.onceDate !== undefined
      ? patch.onceDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.onceDate.trim())
        ? patch.onceDate.trim()
        : null
      : prev.onceDate;
  const nextOnce = nextKind === 'once' ? (rawOnce ?? nextAnchor ?? clock.localDate) : null;

  let nextMonthDays = patch.monthDays !== undefined ? normalizeMonthDays(patch.monthDays) : prev.monthDays;
  if (nextKind === 'monthly' && nextMonthDays.length === 0) {
    const src = rawOnce ?? nextAnchor ?? clock.localDate;
    const d = Number.parseInt(src.slice(8, 10), 10);
    nextMonthDays = [Number.isInteger(d) && d >= 1 && d <= 31 ? d : 1];
  }

  const nextYearlyMd =
    nextKind === 'yearly'
      ? patch.yearlyMonthDay !== undefined
        ? normalizeYearlyMonthDay(patch.yearlyMonthDay, rawOnce ?? nextAnchor ?? clock.localDate)
        : prev.yearlyMonthDay ?? normalizeYearlyMonthDay(rawOnce ?? nextAnchor ?? clock.localDate)
      : null;

  const nextLeadDays = patch.leadDays !== undefined ? normalizeLeadDays(patch.leadDays) : prev.leadDays;

  const nextTimesOfDay =
    patch.timesOfDay !== undefined
      ? normalizeTimesOfDay(nextTime, patch.timesOfDay, prefs.morningTime, prefs.eveningTime)
      : patch.timeOfDay !== undefined && prev.timesOfDay.length <= 1
        ? [nextTime]
        : normalizeTimesOfDay(nextTime, prev.timesOfDay, prefs.morningTime, prefs.eveningTime);
  const primaryTime = nextTimesOfDay[0] ?? nextTime;

  const nextRepeatMin =
    patch.repeatEveryMinutes !== undefined
      ? patch.repeatEveryMinutes != null && Number.isFinite(Number(patch.repeatEveryMinutes)) && Number(patch.repeatEveryMinutes) >= 5
        ? Math.min(720, Math.round(Number(patch.repeatEveryMinutes)))
        : null
      : prev.repeatEveryMinutes;
  const nextWindowEnd = nextRepeatMin
    ? patch.windowEndTime !== undefined
      ? patch.windowEndTime
        ? normalizeTimeOfDay(patch.windowEndTime, prefs.morningTime, prefs.eveningTime)
        : '22:00'
      : prev.windowEndTime ?? '22:00'
    : null;

  const nextUntil =
    patch.untilDate !== undefined
      ? patch.untilDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.untilDate.trim())
        ? patch.untilDate.trim()
        : null
      : prev.untilDate;
  const nextMaxOcc =
    patch.maxOccurrences !== undefined
      ? patch.maxOccurrences != null && Number.isFinite(Number(patch.maxOccurrences)) && Number(patch.maxOccurrences) >= 1
        ? Math.round(Number(patch.maxOccurrences))
        : null
      : prev.maxOccurrences;

  const nextNagMin =
    patch.nagEveryMinutes !== undefined
      ? patch.nagEveryMinutes != null && Number.isFinite(Number(patch.nagEveryMinutes)) && Number(patch.nagEveryMinutes) >= 5
        ? Math.min(240, Math.round(Number(patch.nagEveryMinutes)))
        : null
      : prev.nagEveryMinutes;
  const nextNagRetries = nextNagMin
    ? patch.nagMaxRetries !== undefined
      ? Math.max(1, Math.min(12, Math.round(Number(patch.nagMaxRetries) || 3)))
      : prev.nagMaxRetries > 0
        ? prev.nagMaxRetries
        : 3
    : 0;

  const nextChannels =
    patch.channels !== undefined
      ? patch.channels && patch.channels.length
        ? normalizeChannelList(patch.channels)
        : null
      : prev.channels;
  const nextLogPrompt =
    patch.logPrompt !== undefined ? (patch.logPrompt?.trim() ? patch.logPrompt.trim().slice(0, 240) : null) : prev.logPrompt;
  const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled;
  const nextSkip = patch.skipIfLogged !== undefined ? normalizeSkipIfLogged(patch.skipIfLogged) : prev.skipIfLogged ?? null;

  // When schedule times or recurrence changed, recompute today's elapsed slots so upcoming future slots fire cleanly today
  const scheduleChanged =
    primaryTime !== prev.timeOfDay ||
    nextKind !== prev.recurrenceKind ||
    nextRepeatMin !== prev.repeatEveryMinutes ||
    nextWindowEnd !== prev.windowEndTime ||
    nextTimesOfDay.join(',') !== prev.timesOfDay.join(',');

  let nextLastFired = prev.lastFiredDate;
  let nextFiredSlots = prev.firedSlots;
  if (scheduleChanged) {
    const slots = expandDailyTimeSlots({
      timeOfDay: primaryTime,
      timesOfDay: nextTimesOfDay,
      repeatEveryMinutes: nextRepeatMin,
      windowEndTime: nextWindowEnd
    });
    const elapsedSlots = slots.filter(sl => clock.minutes > hhmmToMinutes(sl) + 5);
    nextLastFired = elapsedSlots.length >= slots.length ? clock.localDate : null;
    nextFiredSlots = elapsedSlots.length > 0 ? { date: clock.localDate, slots: elapsedSlots } : {};
  }

  const { rows } = await pool.query<Record<string, unknown>>(
    `UPDATE reminder_schedules
        SET title = $4,
            time_of_day = $5,
            days_of_week = $6::smallint[],
            once_date = $7,
            time_zone = $8,
            channels = $9::text[],
            log_prompt = $10,
            enabled = $11,
            last_fired_date = $12,
            recurrence_kind = $13,
            interval_count = $14,
            anchor_date = $15,
            month_days = $16::smallint[],
            yearly_month_day = $17,
            times_of_day = $18::text[],
            repeat_every_minutes = $19,
            window_end_time = $20,
            lead_days = $21::smallint[],
            nag_every_minutes = $22,
            nag_max_retries = $23,
            until_date = $24,
            max_occurrences = $25,
            fired_slots = $26::jsonb,
            skip_if_logged = $27::jsonb,
            snoozed_until = CASE WHEN $11 = false THEN NULL ELSE snoozed_until END,
            updated_at = now()
      WHERE id = $1 AND workspace = $2 AND owner = $3
      RETURNING *`,
    [
      id,
      workspace,
      owner,
      nextTitle,
      primaryTime,
      nextDays,
      nextOnce,
      nextTz,
      nextChannels && nextChannels.length ? nextChannels : null,
      nextLogPrompt,
      nextEnabled,
      nextLastFired,
      nextKind,
      nextInterval,
      nextAnchor,
      nextMonthDays.length ? nextMonthDays : null,
      nextYearlyMd,
      nextTimesOfDay,
      nextRepeatMin,
      nextWindowEnd,
      nextLeadDays.length ? nextLeadDays : null,
      nextNagMin,
      nextNagRetries,
      nextUntil,
      nextMaxOcc,
      JSON.stringify(nextFiredSlots),
      nextSkip ? JSON.stringify(nextSkip) : null
    ]
  );
  return rows[0] ? mapReminderRow(rows[0], now) : null;
}

export async function deleteReminder(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string
): Promise<boolean> {
  await ensureNotificationTables(pool);
  const { rowCount } = await pool.query(
    'DELETE FROM reminder_schedules WHERE id = $1 AND workspace = $2 AND owner = $3',
    [id, workspace, owner]
  );
  return (rowCount ?? 0) > 0;
}

export async function dispatchNotificationToChannels(
  pool: Pool,
  workspace: string,
  owner: string,
  payload: {
    kind: OutboxKind;
    reminderId?: string | null | undefined;
    title: string;
    body?: string | undefined;
    scheduledFor?: string | undefined;
    logPrompt?: string | null | undefined;
    visualPayload?: Record<string, unknown> | undefined;
  },
  explicitChannels?: NotificationChannel[] | null,
  fetchImpl: typeof fetch = fetch
): Promise<{ deliveredVoice: boolean; queuedChannels: NotificationChannel[] }> {
  await ensureNotificationTables(pool);
  const prefs = await readNotificationPreferences(pool, workspace, owner);
  const channels =
    explicitChannels && explicitChannels.length ? explicitChannels : prefs.preferredChannels;
  const effective: NotificationChannel[] = channels.length ? [...new Set(channels)] : ['messaging'];
  const visualJson = JSON.stringify(payload.visualPayload ?? {});

  let deliveredVoice = false;
  const queuedChannels: NotificationChannel[] = [];

  for (const ch of effective) {
    const outboxId = randomUUID();
    const initialStatus = ch === 'voice' ? 'delivered' : 'pending';
    if (ch === 'voice') {
      const speech = cleanSpeechText(
        payload.kind === 'reminder'
          ? `Vantage reminder${payload.scheduledFor ? ` for ${formatTime12h(payload.scheduledFor)}` : ''}: ${payload.title}.`
          : payload.body || payload.title
      );
      try {
        await sendAlexaOutboundSpeech(pool, workspace, owner, { text: speech }, fetchImpl);
        deliveredVoice = true;
        await pool.query(
          `INSERT INTO notification_outbox
             (id, workspace, owner, channel, kind, reminder_id, title, body, scheduled_for, log_prompt, payload, status, created_at, delivered_at)
           VALUES ($1, $2, $3, 'voice', $4, $5, $6, $7, $8, $9, $10::jsonb, 'delivered', now(), now())`,
          [
            outboxId,
            workspace,
            owner,
            payload.kind,
            payload.reminderId ?? null,
            payload.title,
            payload.body ?? '',
            payload.scheduledFor ?? '',
            payload.logPrompt ?? null,
            visualJson
          ]
        );
      } catch {
        // Non-fatal if Echo speaker is offline or unconfigured
      }
      continue;
    }

    await pool.query(
      `INSERT INTO notification_outbox
         (id, workspace, owner, channel, kind, reminder_id, title, body, scheduled_for, log_prompt, payload, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, now())`,
      [
        outboxId,
        workspace,
        owner,
        ch,
        payload.kind,
        payload.reminderId ?? null,
        payload.title,
        payload.body ?? '',
        payload.scheduledFor ?? '',
        payload.logPrompt ?? null,
        visualJson,
        initialStatus
      ]
    );
    queuedChannels.push(ch);
  }

  return { deliveredVoice, queuedChannels };
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function formatMetricNumber(n: number, unit: string): string {
  const txt = Math.abs(n - Math.round(n)) < 0.005 ? String(Math.round(n)) : String(round2(n));
  return unit ? `${txt} ${unit}` : txt;
}

const numericTypes = new Set(['number', 'count', 'money', 'percent', 'duration']);

export async function notifySyncedTableEntry(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    trackerId?: string | undefined;
    tableName?: string | undefined;
    entryId?: string | undefined;
    values?: Record<string, unknown> | undefined;
    sourceKind: 'system_sync' | 'web_entry';
    sourceLabel?: string | undefined;
    forcePreview?: boolean | undefined;
  },
  fetchImpl: typeof fetch = fetch
): Promise<{ sent: boolean; tableName?: string; metricsCount?: number }> {
  await ensureNotificationTables(pool);
  const prefs = await readNotificationPreferences(pool, workspace, owner);
  const trackers = await listTrackers(pool, workspace, owner);
  const tracker = input.trackerId
    ? trackers.find(t => t.id === input.trackerId)
    : input.tableName
      ? trackers.find(t => t.name.toLowerCase() === input.tableName!.trim().toLowerCase())
      : trackers[0];
  if (!tracker) return { sent: false };

  if (!input.forcePreview && input.values && Object.keys(input.values).length > 0) {
    void evaluateFamilyCareOnEntry(pool, workspace, owner, tracker.name, input.values, fetchImpl).catch(() => null);
  }

  if (!input.forcePreview) {
    if (input.sourceKind === 'system_sync' && !prefs.notifyEvents.systemSync) return { sent: false };
    if (input.sourceKind === 'web_entry' && !prefs.notifyEvents.webEntries) return { sent: false };
  }

  if (
    !input.forcePreview &&
    prefs.syncTables !== null &&
    !prefs.syncTables.some(name => name.toLowerCase() === tracker.name.toLowerCase())
  ) {
    return { sent: false };
  }

  const contract = trackerContract.parse({
    name: tracker.name,
    timeField: tracker.timeField,
    fields: tracker.fields
  });
  const stored = await selectTrackerEntries(pool, workspace, owner, tracker.name, '1970-01-01T00:00:00.000Z', 60).catch(
    () => []
  );
  const targetStored = input.entryId ? stored.find(e => e.id === input.entryId) ?? stored[0] : stored[0];
  const entryValues = input.values && Object.keys(input.values).length ? input.values : targetStored?.values;
  if (!entryValues) return { sent: false };

  const entryId = input.entryId ?? targetStored?.id ?? '';
  if (!input.forcePreview && entryId) {
    const dupCheck = await pool
      .query(
        `SELECT 1 FROM notification_outbox
          WHERE workspace = $1
            AND owner = $2
            AND kind = 'entry_sync'
            AND payload->>'entryId' = $3
            AND created_at > now() - interval '90 seconds'
          LIMIT 1`,
        [workspace, owner, entryId]
      )
      .catch(() => ({ rowCount: 0 }));
    if ((dupCheck.rowCount ?? 0) > 0) return { sent: false };
  }

  const recordedDate = String(entryValues[contract.timeField] ?? '').slice(0, 10) || dateInZone(new Date().toISOString(), prefs.timeZone);
  const timeFieldObj = contract.fields.find(f => f.type === 'time');
  const recordedTime = timeFieldObj && typeof entryValues[timeFieldObj.name] === 'string'
    ? String(entryValues[timeFieldObj.name])
    : '';

  // Sort stored entries chronologically descending (most recent first) for clean per-field lookbacks
  const earlierRows = stored.filter(
    e => e.id !== entryId && String(e.values?.[contract.timeField] ?? '').slice(0, 10) <= recordedDate
  );
  const windowStart7 = shiftDate(recordedDate, -6);
  const window7Rows = stored.filter(e => {
    const d = String(e.values?.[contract.timeField] ?? '').slice(0, 10);
    return d >= windowStart7 && d <= recordedDate;
  });

  const storedGoals = await listGoals(pool, workspace, owner, tracker.id).catch(() => [] as TableGoal[]);
  const allGoals = resolveEffectiveGoals(storedGoals, contract);
  const goalByField = new Map<string, Partial<TableGoal> & Pick<TableGoal, 'comparator' | 'value' | 'period'>>();
  for (const g of allGoals) {
    if (g.field && !goalByField.has(g.field)) {
      goalByField.set(g.field, g);
    }
  }

  const labels: Array<{ label: string; value: string }> = [];
  const metrics: EntrySyncMetricView[] = [];

  for (const f of contract.fields) {
    if (f.name === contract.timeField || f.type === 'time' || f.type === 'date') continue;
    const rawVal = entryValues[f.name];
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;

    if (!numericTypes.has(f.type)) {
      labels.push({ label: f.label, value: String(rawVal) });
      continue;
    }

    const num = Number(rawVal);
    if (!Number.isFinite(num)) continue;
    const unit = f.unit ?? '';
    const g = goalByField.get(f.name);
    // A day goal on a sum is judged on the day's total. This entry is its contribution to that total.
    const daySum = g?.period === 'day' && g.measure === 'sum';
    const dayTotals = new Map<string, number>();
    if (daySum) {
      for (const r of stored) {
        if (r.id === entryId) continue;
        const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
        const raw = r.values?.[f.name];
        const v = Number(raw);
        if (d && d <= recordedDate && raw !== undefined && raw !== null && raw !== '' && Number.isFinite(v)) {
          dayTotals.set(d, (dayTotals.get(d) ?? 0) + v);
        }
      }
      dayTotals.set(recordedDate, (dayTotals.get(recordedDate) ?? 0) + num);
    }
    const judged = daySum ? dayTotals.get(recordedDate) ?? num : num;
    const valueDisplay = formatMetricNumber(judged, unit);

    // Per-field lookback: find the most recent prior entry that ACTUALLY contains this field
    // (avoids blank deltas when the immediately previous entry was a partial reading)
    const prevFieldRow = earlierRows.find(r => {
      const v = r.values?.[f.name];
      return v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
    });

    let delta: number | null = null;
    let deltaDisplay = '';
    if (daySum) {
      delta = round2(num);
      if (delta === 0) deltaDisplay = '→ 0';
      else if (delta > 0) deltaDisplay = `+${formatMetricNumber(delta, unit)}`;
      else deltaDisplay = `↓ ${formatMetricNumber(delta, unit)}`;
    } else if (prevFieldRow) {
      const prevNum = Number(prevFieldRow.values[f.name]);
      if (Number.isFinite(prevNum)) {
        delta = round2(num - prevNum);
        if (Math.abs(delta) < 0.005) {
          delta = 0;
          deltaDisplay = '→ 0';
        } else if (delta > 0) {
          deltaDisplay = `↑ +${formatMetricNumber(delta, unit)}`;
        } else {
          deltaDisplay = `↓ ${formatMetricNumber(delta, unit)}`;
        }
      }
    }

    // Build chronological daily sparkline (up to 10 most recent distinct days) + 7-day rolling mean.
    // A day-sum field uses each day's total; any other field uses one reading per day.
    const allByDay = new Map<string, number>();
    for (const r of stored) {
      const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
      const v = Number(r.values?.[f.name]);
      if (d && d <= recordedDate && Number.isFinite(v) && !allByDay.has(d)) {
        allByDay.set(d, v);
      }
    }
    allByDay.set(recordedDate, num);
    const perDay = daySum ? dayTotals : allByDay;
    const orderedDays = [...perDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const sparkline = orderedDays.slice(-10).map(([, v]) => round2(v));

    const byDay7 = new Map<string, number>();
    if (daySum) {
      for (const [d, total] of dayTotals) if (d >= windowStart7) byDay7.set(d, total);
    } else {
      for (const r of window7Rows) {
        const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
        const v = Number(r.values?.[f.name]);
        if (d && Number.isFinite(v) && !byDay7.has(d)) {
          byDay7.set(d, v);
        }
      }
      byDay7.set(recordedDate, num);
    }
    let avg7Display = '';
    if (byDay7.size >= 2) {
      const mean = round2([...byDay7.values()].reduce((acc, v) => acc + v, 0) / byDay7.size);
      avg7Display = formatMetricNumber(mean, unit);
    }

    let targetDisplay = '';
    let statusLabel = '';
    let deltaTone: 'good' | 'warn' | 'neutral' = 'neutral';
    let progressRatio: number | null = null;

    if (g && typeof g.value === 'number' && Number.isFinite(g.value)) {
      if (g.comparator === 'between' && typeof g.valueHigh === 'number') {
        targetDisplay = `${round2(g.value)}–${round2(g.valueHigh)}${unit ? ' ' + unit : ''}`;
        const inBand = judged >= g.value && judged <= g.valueHigh;
        if (inBand) {
          deltaTone = 'good';
          statusLabel = 'In Zone';
          progressRatio = 1;
        } else if (delta !== null && ((judged > g.valueHigh && delta < 0) || (judged < g.value && delta > 0))) {
          deltaTone = 'good';
          statusLabel = 'Improving';
          progressRatio =
            judged > g.valueHigh
              ? Math.max(0.25, Math.min(0.95, g.valueHigh / Math.max(judged, 1)))
              : Math.max(0.2, judged / Math.max(g.value, 1));
        } else {
          deltaTone = 'warn';
          statusLabel = judged > g.valueHigh ? 'Above Zone' : 'Below Zone';
          progressRatio =
            judged > g.valueHigh
              ? Math.max(0.25, Math.min(0.95, g.valueHigh / Math.max(judged, 1)))
              : Math.max(0.2, judged / Math.max(g.value, 1));
        }
      } else if (g.comparator === 'at-most') {
        targetDisplay = `≤ ${formatMetricNumber(g.value, unit)}`;
        if (judged <= g.value) {
          deltaTone = 'good';
          statusLabel = 'On Target';
        } else if (delta !== null && delta < 0) {
          deltaTone = 'good';
          statusLabel = 'Trending Down';
        } else if (judged > g.value && delta !== null && delta > 0) {
          deltaTone = 'warn';
          statusLabel = 'Above Target';
        } else {
          statusLabel = 'Tracking';
        }
        progressRatio = judged <= g.value ? 1 : Math.max(0.25, Math.min(0.96, g.value / Math.max(judged, 1)));
      } else {
        targetDisplay = `≥ ${formatMetricNumber(g.value, unit)}`;
        if (judged >= g.value) {
          deltaTone = 'good';
          statusLabel = 'Goal Met';
          progressRatio = 1;
        } else {
          deltaTone = delta !== null && delta < 0 ? 'warn' : 'neutral';
          statusLabel = delta !== null && delta > 0 ? 'Trending Up' : 'In Progress';
          progressRatio = g.value > 0 ? Math.max(0.1, Math.min(0.98, judged / g.value)) : 0.5;
        }
      }
    }

    metrics.push({
      field: f.name,
      label: f.label,
      unit,
      value: judged,
      valueDisplay,
      delta,
      deltaDisplay,
      deltaTone,
      avg7Display,
      targetDisplay,
      progressRatio,
      ...(statusLabel ? { statusLabel } : {}),
      ...(sparkline.length >= 2 ? { sparkline } : {})
    });
  }

  if (!metrics.length && !labels.length) return { sent: false };

  // Keep hero field first (table schema order), then prioritize fields with configured goals/targets
  // while preserving natural schema order within each group.
  const orderedMetrics =
    metrics.length > 2
      ? [
          metrics[0]!,
          ...metrics.slice(1).filter(m => Boolean(m.targetDisplay)),
          ...metrics.slice(1).filter(m => !m.targetDisplay)
        ]
      : metrics;

  const sourceLabel = input.sourceLabel || (input.sourceKind === 'system_sync' ? 'Auto-Synced' : 'Recorded');
  const visualPayload: EntrySyncVisualPayload = {
    tableName: tracker.name,
    entryId,
    recordedDate,
    recordedTime,
    sourceLabel,
    labels,
    metrics: orderedMetrics,
    totalMetricsCount: orderedMetrics.length
  };

  const summaryParts = [
    ...labels.slice(0, 2).map(l => `${l.label}: ${l.value}`),
    ...orderedMetrics.slice(0, 6).map(m => `${m.label}: ${m.valueDisplay}${m.deltaDisplay ? ` (${m.deltaDisplay})` : ''}`)
  ];
  const body = `${tracker.name} recorded (${recordedDate}${recordedTime ? ' ' + recordedTime : ''}): ${summaryParts.join(' · ')}.`;

  await dispatchNotificationToChannels(
    pool,
    workspace,
    owner,
    {
      kind: 'entry_sync',
      title: `${tracker.name} Recorded`,
      body,
      scheduledFor: recordedTime ? `${recordedDate} ${recordedTime}` : recordedDate,
      visualPayload: visualPayload as unknown as Record<string, unknown>
    },
    null,
    fetchImpl
  );

  return { sent: true, tableName: tracker.name, metricsCount: metrics.length };
}

export async function fireReminderNow(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ reminder: ReminderSchedule; deliveredVoice: boolean; queuedChannels: NotificationChannel[] } | null> {
  await ensureNotificationTables(pool);
  const { rows } = await pool.query<Record<string, unknown>>(
    'SELECT * FROM reminder_schedules WHERE id = $1 AND workspace = $2 AND owner = $3 LIMIT 1',
    [id, workspace, owner]
  );
  if (!rows[0]) return null;
  const reminder = mapReminderRow(rows[0]);
  const res = await dispatchNotificationToChannels(
    pool,
    workspace,
    owner,
    {
      kind: 'reminder',
      reminderId: reminder.id,
      title: reminder.title,
      body: reminder.title,
      scheduledFor: reminder.timeOfDay,
      logPrompt: reminder.logPrompt
    },
    reminder.channels,
    fetchImpl
  );
  return { reminder, ...res };
}

export async function pullPendingOutbox(
  pool: Pool,
  workspace: string,
  owner: string,
  channel: NotificationChannel,
  limit = 20
): Promise<OutboxNotification[]> {
  await ensureNotificationTables(pool);
  const cap = Math.max(1, Math.min(50, limit));
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT * FROM notification_outbox
      WHERE workspace = $1
        AND owner = $2
        AND channel = $3
        AND status = 'pending'
        AND created_at > now() - interval '24 hours'
      ORDER BY created_at ASC
      LIMIT $4`,
    [workspace, owner, channel, cap]
  );
  return rows.map(mapOutboxRow);
}

export async function ackOutboxItems(
  pool: Pool,
  workspace: string,
  owner: string,
  ids: readonly string[]
): Promise<number> {
  await ensureNotificationTables(pool);
  const cleanIds = ids.filter(id => /^[0-9a-f-]{36}$/i.test(id));
  if (!cleanIds.length) return 0;
  const { rowCount } = await pool.query(
    `UPDATE notification_outbox
        SET status = 'delivered', delivered_at = COALESCE(delivered_at, now())
      WHERE workspace = $1
        AND owner = $2
        AND id = ANY($3::uuid[])
        AND status = 'pending'`,
    [workspace, owner, cleanIds]
  );
  return rowCount ?? 0;
}

export async function actOnOutboxItem(
  pool: Pool,
  workspace: string,
  owner: string,
  outboxId: string,
  action: 'done' | 'dismiss' | 'snooze',
  snoozeMinutes = 30,
  now = new Date()
): Promise<{ ok: boolean; title?: string; logPrompt?: string | null; snoozedUntil?: string }> {
  await ensureNotificationTables(pool);
  if (!/^[0-9a-f-]{36}$/i.test(outboxId)) return { ok: false };
  const { rows } = await pool.query<Record<string, unknown>>(
    `UPDATE notification_outbox
        SET status = $4,
            delivered_at = COALESCE(delivered_at, now()),
            acted_at = now()
      WHERE id = $1 AND workspace = $2 AND owner = $3
      RETURNING *`,
    [outboxId, workspace, owner, action === 'dismiss' ? 'dismissed' : 'acted']
  );
  if (!rows[0]) return { ok: false };
  const item = mapOutboxRow(rows[0]);

  if (action === 'snooze') {
    const mins = Math.max(5, Math.min(240, Math.round(snoozeMinutes || 30)));
    const until = new Date(now.getTime() + mins * 60_000).toISOString();
    if (item.reminderId) {
      await pool.query(
        `UPDATE reminder_schedules
            SET snoozed_until = $4::timestamptz,
                fired_slots = COALESCE(fired_slots, '{}'::jsonb) - 'nag',
                updated_at = now()
          WHERE id = $1 AND workspace = $2 AND owner = $3`,
        [item.reminderId, workspace, owner, until]
      );
    }
    return { ok: true, title: item.title, logPrompt: item.logPrompt, snoozedUntil: until };
  }

  if (item.reminderId) {
    await pool.query(
      `UPDATE reminder_schedules
          SET snoozed_until = NULL,
              fired_slots = COALESCE(fired_slots, '{}'::jsonb) - 'nag',
              updated_at = now()
        WHERE id = $1 AND workspace = $2 AND owner = $3`,
      [item.reminderId, workspace, owner]
    );
  }
  return { ok: true, title: item.title, logPrompt: item.logPrompt };
}

export async function runScheduledReminders(
  pool: Pool,
  now = new Date(),
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  await ensureNotificationTables(pool);
  const { rows } = await pool
    .query<Record<string, unknown>>(
      `SELECT * FROM reminder_schedules
        WHERE enabled = true
        LIMIT 500`
    )
    .catch(() => ({ rows: [] as Record<string, unknown>[] }));

  let fired = 0;
  for (const raw of rows) {
    const workspace = String(raw.workspace ?? '');
    const owner = String(raw.owner ?? '');
    if (!workspace || !owner) continue;
    const prefs = await readNotificationPreferences(pool, workspace, owner).catch(() => null);
    if (prefs && prefs.notifyEvents.reminders === false) continue;
    const rem = mapReminderRow(raw, now);
    const clock = localClockInZone(now, rem.timeZone);
    // Smart skip: a reminder whose rule is already satisfied today records its slot and stops nagging, without dispatching.
    const skipCheck = async (sameDay = true): Promise<boolean> =>
      sameDay && rem.skipIfLogged
        ? alreadyLoggedToday(pool, workspace, owner, rem.skipIfLogged, now, rem.timeZone)
        : false;

    // 0. Auto-complete expired bounded schedules
    if (
      (rem.untilDate && clock.localDate > rem.untilDate && !rem.snoozedUntil) ||
      (rem.maxOccurrences !== null && rem.occurrenceCount >= rem.maxOccurrences && !rem.snoozedUntil && !rem.firedSlots.nag)
    ) {
      await pool
        .query('UPDATE reminder_schedules SET enabled = false, snoozed_until = NULL, updated_at = now() WHERE id = $1', [rem.id])
        .catch(() => null);
      continue;
    }

    // 1. Check active snooze expiry first
    if (rem.snoozedUntil) {
      const snoozeMs = Date.parse(rem.snoozedUntil);
      if (Number.isFinite(snoozeMs) && now.getTime() >= snoozeMs) {
        const shouldCompleteOnce =
          (rem.recurrenceKind === 'once' || Boolean(rem.onceDate)) &&
          (!rem.onceDate || clock.localDate >= rem.onceDate);
        const skippedSnooze = await skipCheck();
        const nextSlotsState: ReminderFiredSlotsState = {
          ...(rem.firedSlots.date === clock.localDate ? rem.firedSlots : { date: clock.localDate, slots: [] }),
          ...(rem.nagEveryMinutes && rem.nagMaxRetries > 0 && !skippedSnooze
            ? {
                nag: {
                  date: clock.localDate,
                  slot: rem.timeOfDay,
                  count: 0,
                  lastAt: now.toISOString()
                }
              }
            : { nag: null })
        };
        const claimed = await pool.query(
          `UPDATE reminder_schedules
              SET snoozed_until = NULL,
                  last_fired_date = $2,
                  enabled = CASE WHEN $3::boolean THEN false ELSE enabled END,
                  fired_slots = $4::jsonb,
                  updated_at = now()
            WHERE id = $1 AND snoozed_until IS NOT NULL
            RETURNING id`,
          [rem.id, clock.localDate, shouldCompleteOnce, JSON.stringify(nextSlotsState)]
        );
        if ((claimed.rowCount ?? 0) > 0 && !skippedSnooze) {
          await dispatchNotificationToChannels(
            pool,
            workspace,
            owner,
            {
              kind: 'reminder',
              reminderId: rem.id,
              title: rem.title,
              body: rem.title,
              scheduledFor: rem.timeOfDay,
              logPrompt: rem.logPrompt,
              visualPayload: { scheduleSummary: rem.scheduleSummary }
            },
            rem.channels,
            fetchImpl
          );
          fired += 1;
        }
      }
      continue;
    }

    // 2. Persistent "Repeat-Until-Done" follow-up nudge check
    if (
      rem.nagEveryMinutes &&
      rem.nagMaxRetries > 0 &&
      rem.firedSlots.nag &&
      rem.firedSlots.nag.count < rem.nagMaxRetries
    ) {
      const lastMs = Date.parse(rem.firedSlots.nag.lastAt);
      if (Number.isFinite(lastMs) && now.getTime() - lastMs >= rem.nagEveryMinutes * 60_000) {
        const nextCount = rem.firedSlots.nag.count + 1;
        const skippedNag = await skipCheck();
        const nextFiredState: ReminderFiredSlotsState = {
          ...rem.firedSlots,
          nag:
            skippedNag || nextCount >= rem.nagMaxRetries
              ? null
              : {
                  ...rem.firedSlots.nag,
                  count: nextCount,
                  lastAt: now.toISOString()
                }
        };
        const claimedNag = await pool.query(
          `UPDATE reminder_schedules
              SET fired_slots = $2::jsonb,
                  updated_at = now()
            WHERE id = $1 AND enabled = true
            RETURNING id`,
          [rem.id, JSON.stringify(nextFiredState)]
        );
        if ((claimedNag.rowCount ?? 0) > 0 && !skippedNag) {
          await dispatchNotificationToChannels(
            pool,
            workspace,
            owner,
            {
              kind: 'reminder',
              reminderId: rem.id,
              title: rem.title,
              body: `${rem.title} (Follow-up ${nextCount}/${rem.nagMaxRetries})`,
              scheduledFor: rem.firedSlots.nag.slot,
              logPrompt: rem.logPrompt,
              visualPayload: {
                scheduleSummary: rem.scheduleSummary,
                followUpCount: nextCount,
                followUpMax: rem.nagMaxRetries
              }
            },
            rem.channels,
            fetchImpl
          );
          fired += 1;
        }
      }
    }

    // 3. Full calendar + multi-slot / intra-day interval schedule check
    const dateMatch = doesReminderMatchDate(rem, clock.localDate);
    if (!dateMatch.matches) continue;

    const slots = expandDailyTimeSlots(rem);
    if (slots.length <= 1 && rem.lastFiredDate === clock.localDate && dateMatch.leadOffsetDays === 0) {
      continue;
    }

    const firedTodayList =
      rem.firedSlots.date === clock.localDate && Array.isArray(rem.firedSlots.slots)
        ? [...rem.firedSlots.slots]
        : [];
    const firedTodaySet = new Set(firedTodayList);

    // Find any due slot within the [schedMinutes, schedMinutes + 90] window not yet fired today
    const dueSlot = slots.find(sl => {
      const slotKey = dateMatch.leadOffsetDays > 0 ? `lead:${dateMatch.leadOffsetDays}:${sl}` : sl;
      if (firedTodaySet.has(slotKey) || (dateMatch.leadOffsetDays === 0 && firedTodaySet.has(sl))) return false;
      const schedMin = hhmmToMinutes(sl);
      return clock.minutes >= schedMin && clock.minutes <= schedMin + 90;
    });
    if (!dueSlot) continue;
    // A heads-up about a later day is not suppressed by what was logged today.
    const skippedDue = dateMatch.leadOffsetDays === 0 && await skipCheck();

    const slotKey = dateMatch.leadOffsetDays > 0 ? `lead:${dateMatch.leadOffsetDays}:${dueSlot}` : dueSlot;
    const updatedSlotsList = [...firedTodayList, slotKey];
    const allSlotsDoneForDay = slots.every(sl => {
      const k = dateMatch.leadOffsetDays > 0 ? `lead:${dateMatch.leadOffsetDays}:${sl}` : sl;
      return updatedSlotsList.includes(k) || (dateMatch.leadOffsetDays === 0 && updatedSlotsList.includes(sl));
    });

    const nextOccurrenceCount = rem.occurrenceCount + 1;
    const reachedMaxOcc = rem.maxOccurrences !== null && nextOccurrenceCount >= rem.maxOccurrences;
    const completedOnce =
      (rem.recurrenceKind === 'once' || (Boolean(rem.onceDate) && rem.recurrenceKind === 'weekly')) &&
      dateMatch.leadOffsetDays === 0 &&
      allSlotsDoneForDay;
    const shouldDisable = (completedOnce || reachedMaxOcc) && !(rem.nagEveryMinutes && rem.nagMaxRetries > 0);

    const nextSlotsState: ReminderFiredSlotsState = {
      date: clock.localDate,
      slots: updatedSlotsList,
      ...(rem.nagEveryMinutes && rem.nagMaxRetries > 0 && !skippedDue
        ? {
            nag: {
              date: clock.localDate,
              slot: dueSlot,
              count: 0,
              lastAt: now.toISOString()
            }
          }
        : {})
    };
    const nextLastFiredDate = allSlotsDoneForDay && dateMatch.leadOffsetDays === 0 ? clock.localDate : rem.lastFiredDate;

    const claimed = await pool.query(
      `UPDATE reminder_schedules
          SET last_fired_date = $2,
              snoozed_until = NULL,
              occurrence_count = $3,
              fired_slots = $4::jsonb,
              enabled = CASE WHEN $5::boolean THEN false ELSE enabled END,
              updated_at = now()
        WHERE id = $1
          AND enabled = true
        RETURNING id`,
      [rem.id, nextLastFiredDate, nextOccurrenceCount, JSON.stringify(nextSlotsState), shouldDisable]
    );
    if ((claimed.rowCount ?? 0) === 0) continue;
    if (skippedDue) continue;

    const displayTitle =
      dateMatch.leadOffsetDays === 1
        ? `Tomorrow: ${rem.title}`
        : dateMatch.leadOffsetDays > 1
          ? `In ${dateMatch.leadOffsetDays} days: ${rem.title}`
          : rem.title;

    await dispatchNotificationToChannels(
      pool,
      workspace,
      owner,
      {
        kind: 'reminder',
        reminderId: rem.id,
        title: displayTitle,
        body: displayTitle,
        scheduledFor: dueSlot,
        logPrompt: dateMatch.leadOffsetDays === 0 ? rem.logPrompt : null,
        visualPayload: {
          scheduleSummary: rem.scheduleSummary,
          ...(dateMatch.leadOffsetDays > 0 ? { leadDays: dateMatch.leadOffsetDays } : {})
        }
      },
      rem.channels,
      fetchImpl
    );
    fired += 1;
  }

  return fired;
}

export async function applyReminderProposal(
  pool: Pool,
  workspace: string,
  owner: string,
  proposal: {
    preferencesPatch?: NotificationPreferencesPatch | undefined;
    operations: ReminderProposalOperation[];
  },
  now = new Date()
): Promise<{ lines: string[] }> {
  const lines: string[] = [];
  let prefs = await readNotificationPreferences(pool, workspace, owner);

  if (proposal.preferencesPatch && Object.keys(proposal.preferencesPatch).length > 0) {
    prefs = await saveNotificationPreferences(pool, workspace, owner, proposal.preferencesPatch);
    lines.push(
      `Preferred delivery: ${formatChannelLabel(prefs.preferredChannels)}${
        prefs.checkinEnabled
          ? ` (daily check-ins at ${formatTime12h(prefs.morningTime)} & ${formatTime12h(prefs.eveningTime)})`
          : ''
      }.`
    );
  }

  for (const op of proposal.operations) {
    if (op.op === 'create') {
      const created = await createReminder(
        pool,
        workspace,
        owner,
        {
          title: op.title,
          timeOfDay: op.timeOfDay,
          timesOfDay: op.timesOfDay,
          repeatEveryMinutes: op.repeatEveryMinutes,
          windowEndTime: op.windowEndTime,
          recurrenceKind: op.recurrenceKind,
          intervalCount: op.intervalCount,
          anchorDate: op.anchorDate,
          daysOfWeek: op.daysOfWeek,
          monthDays: op.monthDays,
          yearlyMonthDay: op.yearlyMonthDay,
          leadDays: op.leadDays,
          onceDate: op.onceDate,
          untilDate: op.untilDate,
          maxOccurrences: op.maxOccurrences,
          nagEveryMinutes: op.nagEveryMinutes,
          nagMaxRetries: op.nagMaxRetries,
          timeZone: op.timeZone ?? prefs.timeZone,
          channels: op.channels,
          logPrompt: op.logPrompt
        },
        now
      );
      const chLabel = formatChannelLabel(created.channels ?? prefs.preferredChannels);
      lines.push(
        `Scheduled “${created.title}” (${created.scheduleSummary}) via ${chLabel}.`
      );
    } else if (op.op === 'update') {
      const updated = await updateReminder(
        pool,
        workspace,
        owner,
        op.id,
        {
          ...(op.title !== undefined ? { title: op.title } : {}),
          ...(op.timeOfDay !== undefined ? { timeOfDay: op.timeOfDay } : {}),
          ...(op.timesOfDay !== undefined ? { timesOfDay: op.timesOfDay } : {}),
          ...(op.repeatEveryMinutes !== undefined ? { repeatEveryMinutes: op.repeatEveryMinutes } : {}),
          ...(op.windowEndTime !== undefined ? { windowEndTime: op.windowEndTime } : {}),
          ...(op.recurrenceKind !== undefined ? { recurrenceKind: op.recurrenceKind } : {}),
          ...(op.intervalCount !== undefined ? { intervalCount: op.intervalCount } : {}),
          ...(op.anchorDate !== undefined ? { anchorDate: op.anchorDate } : {}),
          ...(op.daysOfWeek !== undefined ? { daysOfWeek: op.daysOfWeek } : {}),
          ...(op.monthDays !== undefined ? { monthDays: op.monthDays } : {}),
          ...(op.yearlyMonthDay !== undefined ? { yearlyMonthDay: op.yearlyMonthDay } : {}),
          ...(op.leadDays !== undefined ? { leadDays: op.leadDays } : {}),
          ...(op.onceDate !== undefined ? { onceDate: op.onceDate } : {}),
          ...(op.untilDate !== undefined ? { untilDate: op.untilDate } : {}),
          ...(op.maxOccurrences !== undefined ? { maxOccurrences: op.maxOccurrences } : {}),
          ...(op.nagEveryMinutes !== undefined ? { nagEveryMinutes: op.nagEveryMinutes } : {}),
          ...(op.nagMaxRetries !== undefined ? { nagMaxRetries: op.nagMaxRetries } : {}),
          ...(op.channels !== undefined ? { channels: op.channels } : {}),
          ...(op.logPrompt !== undefined ? { logPrompt: op.logPrompt } : {}),
          ...(op.enabled !== undefined ? { enabled: op.enabled } : {})
        },
        now
      );
      if (updated) {
        lines.push(
          `Updated “${updated.title}” (${updated.enabled ? updated.scheduleSummary : 'paused'}).`
        );
      }
    } else if (op.op === 'delete') {
      const removed = await deleteReminder(pool, workspace, owner, op.id);
      if (removed) lines.push(`Removed reminder “${op.matchTitle}”.`);
    }
  }

  return { lines };
}

const REMINDER_CHECK_INTERVAL_MS = 30 * 1000;
let reminderTimer: ReturnType<typeof setInterval> | undefined;

export function startReminderNotifications(pool: Pool): void {
  if (reminderTimer) return;
  reminderTimer = setInterval(() => {
    void runScheduledReminders(pool).catch(() => {
      // Non-fatal background reminder loop
    });
  }, REMINDER_CHECK_INTERVAL_MS);
  reminderTimer.unref();
}

export function stopReminderNotifications(): void {
  if (reminderTimer) clearInterval(reminderTimer);
  reminderTimer = undefined;
}
