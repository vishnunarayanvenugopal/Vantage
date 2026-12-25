import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import { cleanSpeechText, sendAlexaOutboundSpeech } from './alexa-bridge.js';
import { selectTrackerEntries } from './store-adapter.js';
import { limitsAsGoals, listGoals, type TableGoal } from './table-goals.js';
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

export type ReminderSchedule = {
  id: string;
  title: string;
  timeOfDay: string;
  daysOfWeek: number[];
  onceDate: string | null;
  timeZone: string;
  channels: NotificationChannel[] | null;
  logPrompt: string | null;
  enabled: boolean;
  snoozedUntil: string | null;
  lastFiredDate: string | null;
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
  | 'care_alert';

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
      daysOfWeek: number[];
      onceDate?: string | null | undefined;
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
      daysOfWeek?: number[] | undefined;
      onceDate?: string | null | undefined;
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
        time_zone text NOT NULL DEFAULT 'Asia/Kolkata',
        channels text[],
        log_prompt text,
        enabled boolean NOT NULL DEFAULT true,
        snoozed_until timestamptz,
        last_fired_date text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS notification_outbox (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        channel text NOT NULL CHECK (channel IN ('messaging', 'voice', 'web')),
        kind text NOT NULL CHECK (kind IN ('reminder', 'checkin', 'notice', 'location_ping', 'entry_sync')),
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
    // Runtime role without DDL relies on 039 migration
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

function mapReminderRow(row: Record<string, unknown>): ReminderSchedule {
  const rawChannels = Array.isArray(row.channels) ? normalizeChannelList(row.channels) : [];
  const rawDays = Array.isArray(row.days_of_week)
    ? (row.days_of_week as unknown[]).map(v => Number(v)).filter(n => Number.isInteger(n) && n >= 0 && n <= 6)
    : [0, 1, 2, 3, 4, 5, 6];
  return {
    id: String(row.id),
    title: String(row.title ?? ''),
    timeOfDay: String(row.time_of_day ?? '08:30'),
    daysOfWeek: rawDays.length ? rawDays : [0, 1, 2, 3, 4, 5, 6],
    onceDate: typeof row.once_date === 'string' && row.once_date ? row.once_date : null,
    timeZone: typeof row.time_zone === 'string' && row.time_zone ? row.time_zone : 'Asia/Kolkata',
    channels: rawChannels.length ? rawChannels : null,
    logPrompt: typeof row.log_prompt === 'string' && row.log_prompt.trim() ? row.log_prompt.trim() : null,
    enabled: Boolean(row.enabled),
    snoozedUntil:
      row.snoozed_until instanceof Date
        ? row.snoozed_until.toISOString()
        : typeof row.snoozed_until === 'string'
          ? row.snoozed_until
          : null,
    lastFiredDate: typeof row.last_fired_date === 'string' && row.last_fired_date ? row.last_fired_date : null,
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
    row.kind === 'care_alert'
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

export async function listReminders(
  pool: Pool,
  workspace: string,
  owner: string
): Promise<ReminderSchedule[]> {
  await ensureNotificationTables(pool);
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT * FROM reminder_schedules
      WHERE workspace = $1 AND owner = $2
      ORDER BY time_of_day ASC, created_at ASC`,
    [workspace, owner]
  );
  return rows.map(mapReminderRow);
}

export async function createReminder(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    title: string;
    timeOfDay: string;
    daysOfWeek?: number[] | undefined;
    onceDate?: string | null | undefined;
    timeZone?: string | undefined;
    channels?: NotificationChannel[] | null | undefined;
    logPrompt?: string | null | undefined;
    enabled?: boolean | undefined;
  },
  now = new Date()
): Promise<ReminderSchedule> {
  await ensureNotificationTables(pool);
  const prefs = await readNotificationPreferences(pool, workspace, owner);
  const cleanTitle = input.title.trim().slice(0, 200);
  if (!cleanTitle) throw new Error('Reminder title is required');
  const hhmm = normalizeTimeOfDay(input.timeOfDay, prefs.morningTime, prefs.eveningTime);
  if (!hhmm) throw new Error(`Invalid reminder time "${input.timeOfDay}"`);

  const tz = input.timeZone?.trim() || prefs.timeZone || 'Asia/Kolkata';
  const days = normalizeDaysOfWeek(input.daysOfWeek);
  const onceDate = input.onceDate && /^\d{4}-\d{2}-\d{2}$/.test(input.onceDate.trim()) ? input.onceDate.trim() : null;
  const channels = input.channels && input.channels.length ? normalizeChannelList(input.channels) : null;
  const logPrompt = input.logPrompt?.trim() ? input.logPrompt.trim().slice(0, 240) : null;
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;

  // If today's scheduled time already passed by more than 5 minutes, mark today as already elapsed so we don't fire late on creation.
  const clock = localClockInZone(now, tz);
  const schedMin = hhmmToMinutes(hhmm);
  const initialLastFired =
    (!onceDate || onceDate === clock.localDate) && clock.minutes > schedMin + 5 ? clock.localDate : null;

  const id = randomUUID();
  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO reminder_schedules
       (id, workspace, owner, title, time_of_day, days_of_week, once_date, time_zone, channels, log_prompt, enabled, last_fired_date, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::smallint[], $7, $8, $9::text[], $10, $11, $12, now(), now())
     RETURNING *`,
    [
      id,
      workspace,
      owner,
      cleanTitle,
      hhmm,
      days,
      onceDate,
      tz,
      channels && channels.length ? channels : null,
      logPrompt,
      enabled,
      initialLastFired
    ]
  );
  return mapReminderRow(rows[0]!);
}

export async function updateReminder(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string,
  patch: {
    title?: string | undefined;
    timeOfDay?: string | undefined;
    daysOfWeek?: number[] | undefined;
    onceDate?: string | null | undefined;
    timeZone?: string | undefined;
    channels?: NotificationChannel[] | null | undefined;
    logPrompt?: string | null | undefined;
    enabled?: boolean | undefined;
  },
  now = new Date()
): Promise<ReminderSchedule | null> {
  await ensureNotificationTables(pool);
  const existingRows = await pool.query<Record<string, unknown>>(
    'SELECT * FROM reminder_schedules WHERE id = $1 AND workspace = $2 AND owner = $3 LIMIT 1',
    [id, workspace, owner]
  );
  if (!existingRows.rows[0]) return null;
  const prev = mapReminderRow(existingRows.rows[0]);
  const prefs = await readNotificationPreferences(pool, workspace, owner);

  const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 200) : prev.title;
  if (!nextTitle) throw new Error('Reminder title cannot be empty');
  const nextTime =
    patch.timeOfDay !== undefined
      ? normalizeTimeOfDay(patch.timeOfDay, prefs.morningTime, prefs.eveningTime)
      : prev.timeOfDay;
  if (!nextTime) throw new Error(`Invalid reminder time "${patch.timeOfDay}"`);

  const nextDays = patch.daysOfWeek !== undefined ? normalizeDaysOfWeek(patch.daysOfWeek) : prev.daysOfWeek;
  const nextOnce =
    patch.onceDate !== undefined
      ? patch.onceDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.onceDate.trim())
        ? patch.onceDate.trim()
        : null
      : prev.onceDate;
  const nextTz = patch.timeZone?.trim() || prev.timeZone;
  const nextChannels =
    patch.channels !== undefined
      ? patch.channels && patch.channels.length
        ? normalizeChannelList(patch.channels)
        : null
      : prev.channels;
  const nextLogPrompt =
    patch.logPrompt !== undefined ? (patch.logPrompt?.trim() ? patch.logPrompt.trim().slice(0, 240) : null) : prev.logPrompt;
  const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled;

  // When rescheduled to a future minute today, clear last_fired_date so the new time triggers today
  let nextLastFired = prev.lastFiredDate;
  if (nextTime !== prev.timeOfDay) {
    const clock = localClockInZone(now, nextTz);
    const schedMin = hhmmToMinutes(nextTime);
    nextLastFired = clock.minutes > schedMin + 5 ? clock.localDate : null;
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
            snoozed_until = CASE WHEN $11 = false THEN NULL ELSE snoozed_until END,
            updated_at = now()
      WHERE id = $1 AND workspace = $2 AND owner = $3
      RETURNING *`,
    [
      id,
      workspace,
      owner,
      nextTitle,
      nextTime,
      nextDays,
      nextOnce,
      nextTz,
      nextChannels && nextChannels.length ? nextChannels : null,
      nextLogPrompt,
      nextEnabled,
      nextLastFired
    ]
  );
  return rows[0] ? mapReminderRow(rows[0]) : null;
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
  const allGoals = [...storedGoals, ...limitsAsGoals(contract)];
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
    const valueDisplay = formatMetricNumber(num, unit);

    // Per-field lookback: find the most recent prior entry that ACTUALLY contains this field
    // (avoids blank deltas when the immediately previous entry was a partial reading)
    const prevFieldRow = earlierRows.find(r => {
      const v = r.values?.[f.name];
      return v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
    });

    let delta: number | null = null;
    let deltaDisplay = '';
    if (prevFieldRow) {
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

    // Build chronological daily sparkline (up to 10 most recent distinct days) + 7-day rolling mean
    const allByDay = new Map<string, number>();
    for (const r of stored) {
      const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
      const v = Number(r.values?.[f.name]);
      if (d && d <= recordedDate && Number.isFinite(v) && !allByDay.has(d)) {
        allByDay.set(d, v);
      }
    }
    allByDay.set(recordedDate, num);
    const orderedDays = [...allByDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const sparkline = orderedDays.slice(-10).map(([, v]) => round2(v));

    const byDay7 = new Map<string, number>();
    for (const r of window7Rows) {
      const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
      const v = Number(r.values?.[f.name]);
      if (d && Number.isFinite(v) && !byDay7.has(d)) {
        byDay7.set(d, v);
      }
    }
    byDay7.set(recordedDate, num);
    let avg7Display = '';
    if (byDay7.size >= 2) {
      const mean = round2([...byDay7.values()].reduce((acc, v) => acc + v, 0) / byDay7.size);
      avg7Display = formatMetricNumber(mean, unit);
    }

    const g = goalByField.get(f.name);
    let targetDisplay = '';
    let statusLabel = '';
    let deltaTone: 'good' | 'warn' | 'neutral' = 'neutral';
    let progressRatio: number | null = null;

    if (g && typeof g.value === 'number' && Number.isFinite(g.value)) {
      if (g.comparator === 'between' && typeof g.valueHigh === 'number') {
        targetDisplay = `${round2(g.value)}–${round2(g.valueHigh)}${unit ? ' ' + unit : ''}`;
        const inBand = num >= g.value && num <= g.valueHigh;
        if (inBand) {
          deltaTone = 'good';
          statusLabel = 'In Zone';
          progressRatio = 1;
        } else if (delta !== null && ((num > g.valueHigh && delta < 0) || (num < g.value && delta > 0))) {
          deltaTone = 'good';
          statusLabel = 'Improving';
          progressRatio =
            num > g.valueHigh
              ? Math.max(0.25, Math.min(0.95, g.valueHigh / Math.max(num, 1)))
              : Math.max(0.2, num / Math.max(g.value, 1));
        } else {
          deltaTone = 'warn';
          statusLabel = num > g.valueHigh ? 'Above Zone' : 'Below Zone';
          progressRatio =
            num > g.valueHigh
              ? Math.max(0.25, Math.min(0.95, g.valueHigh / Math.max(num, 1)))
              : Math.max(0.2, num / Math.max(g.value, 1));
        }
      } else if (g.comparator === 'at-most') {
        targetDisplay = `≤ ${formatMetricNumber(g.value, unit)}`;
        if (num <= g.value) {
          deltaTone = 'good';
          statusLabel = 'On Target';
        } else if (delta !== null && delta < 0) {
          deltaTone = 'good';
          statusLabel = 'Trending Down';
        } else if (num > g.value && delta !== null && delta > 0) {
          deltaTone = 'warn';
          statusLabel = 'Above Target';
        } else {
          statusLabel = 'Tracking';
        }
        progressRatio = num <= g.value ? 1 : Math.max(0.25, Math.min(0.96, g.value / Math.max(num, 1)));
      } else {
        targetDisplay = `≥ ${formatMetricNumber(g.value, unit)}`;
        if (num >= g.value) {
          deltaTone = 'good';
          statusLabel = 'Goal Met';
          progressRatio = 1;
        } else {
          deltaTone = delta !== null && delta < 0 ? 'warn' : 'neutral';
          statusLabel = delta !== null && delta > 0 ? 'Trending Up' : 'In Progress';
          progressRatio = g.value > 0 ? Math.max(0.1, Math.min(0.98, num / g.value)) : 0.5;
        }
      }
    }

    metrics.push({
      field: f.name,
      label: f.label,
      unit,
      value: num,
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
            SET snoozed_until = $4::timestamptz, updated_at = now()
          WHERE id = $1 AND workspace = $2 AND owner = $3`,
        [item.reminderId, workspace, owner, until]
      );
    }
    return { ok: true, title: item.title, logPrompt: item.logPrompt, snoozedUntil: until };
  }

  if (item.reminderId) {
    await pool.query(
      `UPDATE reminder_schedules
          SET snoozed_until = NULL, updated_at = now()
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
    const rem = mapReminderRow(raw);
    const clock = localClockInZone(now, rem.timeZone);

    // 1. Check active snooze expiry first
    if (rem.snoozedUntil) {
      const snoozeMs = Date.parse(rem.snoozedUntil);
      if (Number.isFinite(snoozeMs) && now.getTime() >= snoozeMs) {
        const claimed = await pool.query(
          `UPDATE reminder_schedules
              SET snoozed_until = NULL,
                  last_fired_date = $2,
                  updated_at = now()
            WHERE id = $1 AND snoozed_until IS NOT NULL
            RETURNING id`,
          [rem.id, clock.localDate]
        );
        if ((claimed.rowCount ?? 0) > 0) {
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
              logPrompt: rem.logPrompt
            },
            rem.channels,
            fetchImpl
          );
          fired += 1;
        }
      }
      continue;
    }

    // 2. Normal daily / weekday / one-shot schedule check
    if (rem.lastFiredDate === clock.localDate) continue;
    if (rem.onceDate && rem.onceDate !== clock.localDate) continue;
    if (!rem.onceDate && !rem.daysOfWeek.includes(clock.weekday)) continue;

    const schedMinutes = hhmmToMinutes(rem.timeOfDay);
    if (clock.minutes < schedMinutes || clock.minutes > schedMinutes + 90) continue;

    const claimed = await pool.query(
      `UPDATE reminder_schedules
          SET last_fired_date = $2,
              snoozed_until = NULL,
              enabled = CASE WHEN once_date IS NOT NULL THEN false ELSE enabled END,
              updated_at = now()
        WHERE id = $1
          AND enabled = true
          AND (last_fired_date IS DISTINCT FROM $2)
        RETURNING id`,
      [rem.id, clock.localDate]
    );
    if ((claimed.rowCount ?? 0) === 0) continue;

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
        logPrompt: rem.logPrompt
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
          daysOfWeek: op.daysOfWeek,
          onceDate: op.onceDate,
          timeZone: op.timeZone ?? prefs.timeZone,
          channels: op.channels,
          logPrompt: op.logPrompt
        },
        now
      );
      const chLabel = formatChannelLabel(created.channels ?? prefs.preferredChannels);
      lines.push(
        `Scheduled “${created.title}” at ${formatTime12h(created.timeOfDay)} (${formatDaysLabel(created.daysOfWeek, created.onceDate)}) via ${chLabel}.`
      );
    } else if (op.op === 'update') {
      const updated = await updateReminder(
        pool,
        workspace,
        owner,
        op.id,
        {
          title: op.title,
          timeOfDay: op.timeOfDay,
          daysOfWeek: op.daysOfWeek,
          onceDate: op.onceDate,
          channels: op.channels,
          logPrompt: op.logPrompt,
          enabled: op.enabled
        },
        now
      );
      if (updated) {
        lines.push(
          `Updated “${updated.title}” (${updated.enabled ? `${formatTime12h(updated.timeOfDay)}, ${formatDaysLabel(updated.daysOfWeek, updated.onceDate)}` : 'paused'}).`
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
