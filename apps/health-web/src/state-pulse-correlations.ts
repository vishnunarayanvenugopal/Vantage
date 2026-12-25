import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import { buildDailyRouteTimeline } from './location-sharing.js';
import { selectTrackerEntries } from './store-adapter.js';
import { correctEntry, listTrackers, saveEntry, type TrackerField } from './trackers.js';
import {
  createReminder,
  listReminders,
  updateReminder,
  type ReminderSchedule
} from './reminder-notifications.js';

/**
 * Generic multi-times-per-day qualitative state check-in & cross-activity correlation engine.
 * Code knows table/field shapes (date, time, primary state label, numeric intensity, context text,
 * and cross-table timestamps/aggregates). Stored data knows subjects.
 */

export const PULSE_PROMPT_PREFIX = 'pulse_checkin:';

export type PulseTableShape = {
  trackerId: string;
  tableName: string;
  timeField: string;
  clockField: string | null;
  stateField: string;
  intensityField: string | null;
  contextField: string | null;
  notesField: string | null;
};

export type PulseTimeWindowStat = {
  id: 'morning' | 'midday' | 'evening' | 'night';
  label: string;
  hoursLabel: string;
  count: number;
  avgIntensity: number | null;
  dominantState: string | null;
  topLinkedActivity: string | null;
};

export type PulseStateDistribution = {
  state: string;
  count: number;
  sharePct: number;
  avgIntensity: number | null;
};

export type PulseContextDriver = {
  context: string;
  count: number;
  avgIntensity: number | null;
  deltaVsBaseline: number | null;
};

export type PulseActivityCorrelation = {
  tableName: string;
  metricLabel: string;
  kind: 'within_4h_after' | 'active_day_vs_idle' | 'high_vs_low_metric';
  withAvgIntensity: number;
  withoutAvgIntensity: number;
  delta: number;
  sampleWith: number;
  sampleWithout: number;
  dominantStateWhenPresent: string | null;
  summary: string;
};

export type EnrichedPulseTimelineItem = {
  entryId: string;
  onDate: string;
  atTime: string | null;
  state: string;
  intensity: number | null;
  context: string;
  notes: string;
  linkedActivities: string[];
};

export type StateCorrelationPicture = {
  tableName: string | null;
  availableStateTables: string[];
  schedule: {
    reminderId: string | null;
    enabled: boolean;
    timesPerDay: number;
    timesOfDay: string[];
    nextFireDisplay: string | null;
  };
  summary: {
    totalEntries: number;
    activeDays: number;
    overallAvgIntensity: number | null;
    avg7dIntensity: number | null;
    dominantState: string | null;
  };
  timeWindows: PulseTimeWindowStat[];
  topStates: PulseStateDistribution[];
  contextDrivers: PulseContextDriver[];
  activityCorrelations: PulseActivityCorrelation[];
  recentTimeline: EnrichedPulseTimelineItem[];
  pictureNarrative: string[];
  placeInsights: PulsePlaceInsight[];
};

export type PulsePlaceInsight = {
  place: string;
  count: number;
  avgIntensity: number;
  deltaFromBaseline: number;
};

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

export function defaultPulseSlotsForCount(count: number): string[] {
  const clamped = Math.max(3, Math.min(6, Math.round(count || 4)));
  if (clamped === 3) return ['09:30', '15:00', '21:00'];
  if (clamped === 4) return ['09:30', '13:45', '17:45', '21:30'];
  if (clamped === 5) return ['09:00', '12:30', '16:00', '19:00', '21:45'];
  return ['08:30', '11:15', '14:00', '16:45', '19:30', '22:00'];
}

function hhmmToMinutes(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(raw.trim());
  if (!m) return null;
  const h = Number.parseInt(m[1]!, 10);
  const min = Number.parseInt(m[2]!, 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function localClockParts(now: Date, timeZone: string): { localDate: string; atTime: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(now);
    const get = (t: string) => parts.find(p => p.type === t)?.value ?? '';
    const hh = get('hour') === '24' ? '00' : get('hour');
    return {
      localDate: `${get('year')}-${get('month')}-${get('day')}`,
      atTime: `${hh}:${get('minute')}`
    };
  } catch {
    const iso = now.toISOString();
    return { localDate: iso.slice(0, 10), atTime: iso.slice(11, 16) };
  }
}

/**
 * Identifies candidate qualitative pulse/state tables purely by column shapes:
 * - date timeField
 * - primary text/choice state column
 * - optional rating or 1..10 numeric intensity column
 * - optional time, context, and notes columns
 */
export function detectPulseTableShapes(
  trackers: ReadonlyArray<{
    id: string;
    name: string;
    timeField: string;
    fields: readonly TrackerField[];
  }>
): PulseTableShape[] {
  const candidates: Array<{ score: number; shape: PulseTableShape }> = [];

  for (const tr of trackers) {
    const clockField = tr.fields.find(f => f.type === 'time')?.name ?? null;
    const textOrChoice = tr.fields.filter(
      f => (f.type === 'text' || f.type === 'choice') && f.name !== tr.timeField
    );
    if (textOrChoice.length === 0) continue;

    const numericFields = tr.fields.filter(
      f => (f.type === 'rating' || f.type === 'number' || f.type === 'count') && f.name !== tr.timeField
    );

    // Prefer tables that have a rating or intensity-like single bounded numeric column + 1..3 text columns
    // and avoid pure financial/inventory tables (which have 'money' fields or >= 4 numeric fields).
    const hasMoney = tr.fields.some(f => f.type === 'money');
    if (hasMoney || numericFields.length > 3) continue;

    const ratingField =
      tr.fields.find(f => f.type === 'rating') ??
      numericFields.find(f => /\(1[-–]10\)|1[-–]10|scale|level|intensity|rating|score/i.test(`${f.label} ${f.name}`)) ??
      (numericFields.length === 1 && !numericFields[0]!.unit ? numericFields[0] : undefined);

    if (!ratingField && textOrChoice.length < 2) continue;

    const stateCol = textOrChoice[0]!;
    const contextCol = textOrChoice[1] ?? null;
    const notesCol = textOrChoice[2] ?? null;

    let score = 10;
    if (ratingField) score += 25;
    if (clockField) score += 15;
    if (contextCol) score += 15;
    if (notesCol) score += 10;
    if (numericFields.length === 1) score += 10;

    candidates.push({
      score,
      shape: {
        trackerId: tr.id,
        tableName: tr.name,
        timeField: tr.timeField,
        clockField,
        stateField: stateCol.name,
        intensityField: ratingField?.name ?? null,
        contextField: contextCol?.name ?? null,
        notesField: notesCol?.name ?? null
      }
    });
  }

  return candidates.sort((a, b) => b.score - a.score).map(c => c.shape);
}

export async function configureDailyPulseSchedule(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    tableName?: string | undefined;
    timesPerDay?: number | undefined;
    timesOfDay?: string[] | undefined;
    enabled?: boolean | undefined;
    timeZone?: string | undefined;
  }
): Promise<ReminderSchedule> {
  const trackers = await listTrackers(pool, workspace, owner);
  const shapes = detectPulseTableShapes(trackers);
  const chosen =
    (input.tableName
      ? shapes.find(s => s.tableName.toLowerCase() === input.tableName!.trim().toLowerCase())
      : undefined) ?? shapes[0];

  const targetTableName = chosen?.tableName ?? input.tableName?.trim() ?? 'Pulse';
  const slots =
    input.timesOfDay && input.timesOfDay.length >= 2 && input.timesOfDay.length <= 8
      ? input.timesOfDay
      : defaultPulseSlotsForCount(input.timesPerDay ?? 4);

  const reminders = await listReminders(pool, workspace, owner);
  const existing = reminders.find(
    r =>
      (r.logPrompt && r.logPrompt.toLowerCase().startsWith(PULSE_PROMPT_PREFIX)) ||
      /how are you feeling/i.test(r.title)
  );

  const title = `How are you feeling right now? (${slots.length}x daily check-in)`;
  const logPrompt = `${PULSE_PROMPT_PREFIX}${targetTableName}`;

  if (existing) {
    const updated = await updateReminder(pool, workspace, owner, existing.id, {
      title,
      timeOfDay: slots[0]!,
      timesOfDay: slots,
      recurrenceKind: 'daily',
      repeatEveryMinutes: null,
      windowEndTime: null,
      logPrompt,
      enabled: input.enabled ?? true,
      ...(input.timeZone ? { timeZone: input.timeZone } : {})
    });
    if (updated) return updated;
  }

  return createReminder(pool, workspace, owner, {
    title,
    timeOfDay: slots[0]!,
    timesOfDay: slots,
    recurrenceKind: 'daily',
    logPrompt,
    enabled: input.enabled ?? true,
    ...(input.timeZone ? { timeZone: input.timeZone } : {})
  });
}

type OtherTableRowSummary = {
  tableName: string;
  onDate: string;
  minutesOfDay: number | null;
  label: string;
  numericValues: Record<string, { label: string; value: number }>;
};

async function loadCrossTableActivityIndex(
  pool: Pool,
  workspace: string,
  owner: string,
  excludeTableId: string,
  sinceIso: string
): Promise<OtherTableRowSummary[]> {
  const trackers = await listTrackers(pool, workspace, owner);
  const out: OtherTableRowSummary[] = [];

  for (const tr of trackers) {
    if (tr.id === excludeTableId) continue;
    const rows = await selectTrackerEntries(pool, workspace, owner, tr.name, sinceIso, 450).catch(() => []);
    if (!rows.length) continue;

    const clockCol = tr.fields.find(f => f.type === 'time')?.name ?? null;
    const labelCol =
      tr.fields.find(f => f.role === 'label')?.name ??
      tr.fields.find(f => (f.type === 'text' || f.type === 'choice') && f.name !== tr.timeField)?.name ??
      null;
    const numCols = tr.fields.filter(
      f =>
        (f.type === 'number' || f.type === 'count' || f.type === 'duration' || f.type === 'percent' || f.type === 'rating') &&
        f.name !== tr.timeField
    );

    for (const r of rows) {
      const vals = (r.values ?? {}) as Record<string, unknown>;
      const rawDate = String(vals[tr.timeField] ?? '').slice(0, 10) || String(r.occurredAt ?? '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;

      const rawClock = clockCol && typeof vals[clockCol] === 'string' ? String(vals[clockCol]) : null;
      const mins = hhmmToMinutes(rawClock);
      const itemText = labelCol && vals[labelCol] != null ? String(vals[labelCol]).trim() : '';

      const numericValues: Record<string, { label: string; value: number }> = {};
      for (const nf of numCols) {
        const n = Number(vals[nf.name]);
        if (Number.isFinite(n)) {
          numericValues[nf.name] = { label: nf.label, value: n };
        }
      }

      out.push({
        tableName: tr.name,
        onDate: rawDate,
        minutesOfDay: mins,
        label: itemText ? `${tr.name}: ${itemText}` : tr.name,
        numericValues
      });
    }
  }

  return out;
}

const PLACE_LOOKBACK_MS = 3 * 60 * 60 * 1000;
const PLACE_MATCH_MS = 2 * 60 * 60 * 1000;

function placeLabelOf(areaText: string | null | undefined, placeText: string | null | undefined): string {
  return String(areaText ?? '').trim() || String(placeText ?? '').trim();
}

async function lookupRecentPlaceLabel(pool: Pool, workspace: string, owner: string, now: Date): Promise<string> {
  const since = new Date(now.getTime() - PLACE_LOOKBACK_MS).toISOString();
  try {
    const { rows } = await pool.query<{ area_text: string; place_text: string }>(
      `SELECT area_text, place_text FROM location_history
        WHERE workspace = $1 AND lower(owner) = lower($2)
          AND recorded_at >= $3::timestamptz AND recorded_at <= $4::timestamptz
        ORDER BY recorded_at DESC LIMIT 1`,
      [workspace, owner, since, now.toISOString()]
    );
    const label = placeLabelOf(rows[0]?.area_text, rows[0]?.place_text);
    if (label) return label;
  } catch {
    // table may not exist yet
  }
  try {
    const { rows } = await pool.query<{ area_text: string; place_text: string }>(
      `SELECT area_text, place_text FROM user_locations
        WHERE workspace = $1 AND lower(owner) = lower($2)
          AND location_updated_at >= $3::timestamptz AND location_updated_at <= $4::timestamptz
        LIMIT 1`,
      [workspace, owner, since, now.toISOString()]
    );
    return placeLabelOf(rows[0]?.area_text, rows[0]?.place_text);
  } catch {
    return '';
  }
}

export async function recordPulseEntry(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    tableName?: string | undefined;
    stateLabel: string;
    intensity?: number | null | undefined;
    contextText?: string | undefined;
    notesText?: string | undefined;
    timeZone?: string | undefined;
    now?: Date | undefined;
  }
): Promise<{
  entryId: string;
  tableName: string;
  onDate: string;
  atTime: string;
  autoLinkedActivities: string[];
}> {
  const tz = input.timeZone || 'Asia/Kolkata';
  const now = input.now ?? new Date();
  const { localDate, atTime } = localClockParts(now, tz);
  const trackers = await listTrackers(pool, workspace, owner);
  const shapes = detectPulseTableShapes(trackers);
  const shape =
    (input.tableName
      ? shapes.find(s => s.tableName.toLowerCase() === input.tableName!.trim().toLowerCase())
      : undefined) ?? shapes[0];

  if (!shape) {
    throw new Error('No qualitative pulse/state table found in workspace.');
  }

  // Look up same-day preceding activities (within prior 4 hours when timestamped)
  const sinceTodayIso = `${shiftDate(localDate, -1)}T00:00:00.000Z`;
  const crossRows = await loadCrossTableActivityIndex(pool, workspace, owner, shape.trackerId, sinceTodayIso);
  const curMin = hhmmToMinutes(atTime);
  const recentTableCounts = new Map<string, { count: number; sample: string }>();

  for (const cr of crossRows) {
    if (cr.onDate !== localDate) continue;
    if (curMin !== null && cr.minutesOfDay !== null) {
      const diff = curMin - cr.minutesOfDay;
      if (diff < -15 || diff > 240) continue;
    }
    const prev = recentTableCounts.get(cr.tableName);
    if (prev) {
      prev.count += 1;
    } else {
      recentTableCounts.set(cr.tableName, { count: 1, sample: cr.label });
    }
  }

  const autoLinkedActivities = [...recentTableCounts.entries()]
    .slice(0, 4)
    .map(([tbl, info]) => (info.count > 1 ? `${tbl} (${info.count} entries)` : info.sample));

  const nearbyPlace = await lookupRecentPlaceLabel(pool, workspace, owner, now);
  if (nearbyPlace) autoLinkedActivities.unshift(`Place: ${nearbyPlace}`);

  const values: Record<string, unknown> = {
    [shape.timeField]: localDate,
    [shape.stateField]: input.stateLabel.trim().slice(0, 120)
  };
  if (shape.clockField) {
    values[shape.clockField] = atTime;
  }
  if (shape.intensityField && typeof input.intensity === 'number' && Number.isFinite(input.intensity)) {
    values[shape.intensityField] = Math.max(1, Math.min(10, round1(input.intensity)));
  }
  const explicitContext = (input.contextText ?? '').trim();
  if (shape.contextField) {
    if (explicitContext) {
      values[shape.contextField] = explicitContext.slice(0, 240);
    } else if (autoLinkedActivities.length > 0) {
      values[shape.contextField] = `Auto-context: ${autoLinkedActivities.join(' · ')}`.slice(0, 240);
    }
  }
  if (shape.notesField && input.notesText?.trim()) {
    values[shape.notesField] = input.notesText.trim().slice(0, 400);
  }

  const saved = await saveEntry(
    pool,
    workspace,
    owner,
    owner,
    shape.trackerId,
    values,
    now.toISOString(),
    tz,
    `pulse:${randomBytes(10).toString('hex')}`
  );

  return {
    entryId: saved.id,
    tableName: shape.tableName,
    onDate: localDate,
    atTime,
    autoLinkedActivities
  };
}

export async function appendPulseContext(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    entryId: string;
    tableName?: string | undefined;
    contextText: string;
    notesText?: string | undefined;
  }
): Promise<boolean> {
  const trackers = await listTrackers(pool, workspace, owner);
  const shapes = detectPulseTableShapes(trackers);
  const shape =
    (input.tableName
      ? shapes.find(s => s.tableName.toLowerCase() === input.tableName!.trim().toLowerCase())
      : undefined) ?? shapes[0];
  if (!shape) return false;

  const patch: Record<string, unknown> = {};
  if (shape.contextField && input.contextText.trim()) {
    patch[shape.contextField] = input.contextText.trim().slice(0, 240);
  }
  if (shape.notesField && input.notesText?.trim()) {
    patch[shape.notesField] = input.notesText.trim().slice(0, 400);
  }
  if (Object.keys(patch).length === 0) return false;
  await correctEntry(pool, workspace, owner, input.entryId, patch);
  return true;
}

function dominantItem(items: readonly string[]): string | null {
  if (!items.length) return null;
  const counts = new Map<string, number>();
  for (const raw of items) {
    const k = raw.trim();
    if (!k) continue;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestN = 0;
  for (const [k, n] of counts.entries()) {
    if (n > bestN) {
      best = k;
      bestN = n;
    }
  }
  return best;
}

export async function buildStateCorrelationPicture(
  pool: Pool,
  workspace: string,
  owner: string,
  options?: {
    tableName?: string | undefined;
    windowDays?: number | undefined;
    timeZone?: string | undefined;
  }
): Promise<StateCorrelationPicture> {
  const tz = options?.timeZone || 'Asia/Kolkata';
  const windowDays = Math.max(7, Math.min(90, options?.windowDays ?? 30));
  const today = dateInZone(new Date().toISOString(), tz);
  const sinceDate = shiftDate(today, -windowDays);
  const sinceIso = `${sinceDate}T00:00:00.000Z`;

  const [trackers, reminders] = await Promise.all([
    listTrackers(pool, workspace, owner),
    listReminders(pool, workspace, owner).catch(() => [] as ReminderSchedule[])
  ]);

  const shapes = detectPulseTableShapes(trackers);
  const shape =
    (options?.tableName
      ? shapes.find(s => s.tableName.toLowerCase() === options.tableName!.trim().toLowerCase())
      : undefined) ?? shapes[0];

  const pulseRem = reminders.find(
    r =>
      (r.logPrompt && r.logPrompt.toLowerCase().startsWith(PULSE_PROMPT_PREFIX)) ||
      /how are you feeling/i.test(r.title)
  );

  const schedule = {
    reminderId: pulseRem?.id ?? null,
    enabled: pulseRem ? pulseRem.enabled : false,
    timesPerDay: pulseRem ? Math.max(1, pulseRem.timesOfDay.length) : 4,
    timesOfDay: pulseRem ? pulseRem.timesOfDay : defaultPulseSlotsForCount(4),
    nextFireDisplay: pulseRem?.nextFireDisplay ?? null
  };

  const emptyWindows: PulseTimeWindowStat[] = [
    { id: 'morning', label: 'Morning', hoursLabel: '05:00–11:59', count: 0, avgIntensity: null, dominantState: null, topLinkedActivity: null },
    { id: 'midday', label: 'Midday', hoursLabel: '12:00–15:59', count: 0, avgIntensity: null, dominantState: null, topLinkedActivity: null },
    { id: 'evening', label: 'Evening', hoursLabel: '16:00–19:59', count: 0, avgIntensity: null, dominantState: null, topLinkedActivity: null },
    { id: 'night', label: 'Night', hoursLabel: '20:00–04:59', count: 0, avgIntensity: null, dominantState: null, topLinkedActivity: null }
  ];

  if (!shape) {
    return {
      tableName: null,
      availableStateTables: [],
      schedule,
      summary: { totalEntries: 0, activeDays: 0, overallAvgIntensity: null, avg7dIntensity: null, dominantState: null },
      timeWindows: emptyWindows,
      topStates: [],
      contextDrivers: [],
      activityCorrelations: [],
      recentTimeline: [],
      pictureNarrative: ['Create or open a qualitative state table to start tracking intra-day check-ins and activity correlations.'],
      placeInsights: []
    };
  }

  const [rawEntries, crossRows] = await Promise.all([
    selectTrackerEntries(pool, workspace, owner, shape.tableName, sinceIso, 400).catch(() => []),
    loadCrossTableActivityIndex(pool, workspace, owner, shape.trackerId, sinceIso)
  ]);

  // Index cross-table rows by date
  const crossByDate = new Map<string, OtherTableRowSummary[]>();
  for (const cr of crossRows) {
    const list = crossByDate.get(cr.onDate) ?? [];
    list.push(cr);
    crossByDate.set(cr.onDate, list);
  }

  type ParsedPulse = {
    entryId: string;
    onDate: string;
    atTime: string | null;
    minutesOfDay: number | null;
    state: string;
    intensity: number | null;
    context: string;
    notes: string;
    linkedTables4h: Set<string>;
    linkedLabels: string[];
  };

  const pulses: ParsedPulse[] = [];
  for (const row of rawEntries) {
    const vals = (row.values ?? {}) as Record<string, unknown>;
    const onDate = String(vals[shape.timeField] ?? '').slice(0, 10) || String(row.occurredAt ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(onDate)) continue;
    const state = String(vals[shape.stateField] ?? '').trim();
    if (!state) continue;

    const atTime =
      shape.clockField && typeof vals[shape.clockField] === 'string' && vals[shape.clockField]
        ? String(vals[shape.clockField]).slice(0, 5)
        : null;
    const minutesOfDay = hhmmToMinutes(atTime);
    const rawInt = shape.intensityField != null ? Number(vals[shape.intensityField]) : NaN;
    const intensity = Number.isFinite(rawInt) ? rawInt : null;
    const context = shape.contextField && vals[shape.contextField] != null ? String(vals[shape.contextField]).trim() : '';
    const notes = shape.notesField && vals[shape.notesField] != null ? String(vals[shape.notesField]).trim() : '';

    const dayCross = crossByDate.get(onDate) ?? [];
    const linkedTables4h = new Set<string>();
    const linkedLabelCounts = new Map<string, number>();

    for (const cr of dayCross) {
      if (minutesOfDay !== null && cr.minutesOfDay !== null) {
        const diff = minutesOfDay - cr.minutesOfDay;
        if (diff >= -15 && diff <= 240) {
          linkedTables4h.add(cr.tableName);
          linkedLabelCounts.set(cr.tableName, (linkedLabelCounts.get(cr.tableName) ?? 0) + 1);
        }
      } else {
        linkedLabelCounts.set(cr.tableName, (linkedLabelCounts.get(cr.tableName) ?? 0) + 1);
      }
    }

    const linkedLabels = [...linkedLabelCounts.entries()]
      .slice(0, 4)
      .map(([tbl, cnt]) => `${tbl} (${cnt})`);

    pulses.push({
      entryId: row.id,
      onDate,
      atTime,
      minutesOfDay,
      state,
      intensity,
      context,
      notes,
      linkedTables4h,
      linkedLabels
    });
  }

  const activeDaysSet = new Set(pulses.map(p => p.onDate));
  const withInt = pulses.filter(p => p.intensity !== null);
  const overallAvg =
    withInt.length > 0 ? round1(withInt.reduce((a, b) => a + (b.intensity ?? 0), 0) / withInt.length) : null;

  const since7d = shiftDate(today, -7);
  const withInt7d = withInt.filter(p => p.onDate >= since7d);
  const avg7d =
    withInt7d.length > 0 ? round1(withInt7d.reduce((a, b) => a + (b.intensity ?? 0), 0) / withInt7d.length) : null;

  const dominantState = dominantItem(pulses.map(p => p.state));

  // 1. Time-of-day rhythm windows
  const bucketMap: Record<PulseTimeWindowStat['id'], ParsedPulse[]> = {
    morning: [],
    midday: [],
    evening: [],
    night: []
  };
  for (const p of pulses) {
    const m = p.minutesOfDay ?? 720;
    if (m >= 300 && m < 720) bucketMap.morning.push(p);
    else if (m >= 720 && m < 960) bucketMap.midday.push(p);
    else if (m >= 960 && m < 1200) bucketMap.evening.push(p);
    else bucketMap.night.push(p);
  }

  const timeWindows: PulseTimeWindowStat[] = emptyWindows.map(w => {
    const arr = bucketMap[w.id];
    const ints = arr.filter(x => x.intensity !== null);
    const avg = ints.length > 0 ? round1(ints.reduce((a, b) => a + (b.intensity ?? 0), 0) / ints.length) : null;
    const activities = arr.flatMap(x => x.linkedLabels.map(l => l.replace(/\s*\(\d+\)$/, '')));
    return {
      ...w,
      count: arr.length,
      avgIntensity: avg,
      dominantState: dominantItem(arr.map(x => x.state)),
      topLinkedActivity: dominantItem(activities)
    };
  });

  // 2. Top states distribution
  const stateBuckets = new Map<string, { count: number; intSum: number; intCnt: number }>();
  for (const p of pulses) {
    const key = p.state;
    const b = stateBuckets.get(key) ?? { count: 0, intSum: 0, intCnt: 0 };
    b.count += 1;
    if (p.intensity !== null) {
      b.intSum += p.intensity;
      b.intCnt += 1;
    }
    stateBuckets.set(key, b);
  }
  const topStates: PulseStateDistribution[] = [...stateBuckets.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 8)
    .map(([st, b]) => ({
      state: st,
      count: b.count,
      sharePct: pulses.length > 0 ? Math.round((b.count / pulses.length) * 100) : 0,
      avgIntensity: b.intCnt > 0 ? round1(b.intSum / b.intCnt) : null
    }));

  // 3. Context triggers
  const ctxBuckets = new Map<string, { count: number; intSum: number; intCnt: number }>();
  for (const p of pulses) {
    const cleanCtx = p.context.replace(/^Auto-context:\s*/i, '').trim();
    if (!cleanCtx) continue;
    const b = ctxBuckets.get(cleanCtx) ?? { count: 0, intSum: 0, intCnt: 0 };
    b.count += 1;
    if (p.intensity !== null) {
      b.intSum += p.intensity;
      b.intCnt += 1;
    }
    ctxBuckets.set(cleanCtx, b);
  }
  const contextDrivers: PulseContextDriver[] = [...ctxBuckets.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 6)
    .map(([ctx, b]) => {
      const avg = b.intCnt > 0 ? round1(b.intSum / b.intCnt) : null;
      return {
        context: ctx,
        count: b.count,
        avgIntensity: avg,
        deltaVsBaseline: avg !== null && overallAvg !== null ? round1(avg - overallAvg) : null
      };
    });

  // 4. Cross-table activity correlations (4h preceding window + daily presence + high/low numeric split)
  const activityCorrelations: PulseActivityCorrelation[] = [];
  const distinctTables = [...new Set(crossRows.map(c => c.tableName))];

  // Daily average intensity map
  const dayIntensityMap = new Map<string, { sum: number; cnt: number; states: string[] }>();
  for (const p of pulses) {
    const d = dayIntensityMap.get(p.onDate) ?? { sum: 0, cnt: 0, states: [] };
    if (p.intensity !== null) {
      d.sum += p.intensity;
      d.cnt += 1;
    }
    d.states.push(p.state);
    dayIntensityMap.set(p.onDate, d);
  }

  for (const tbl of distinctTables) {
    // A. Preceding 4h window correlation
    const pulsesWith4h = withInt.filter(p => p.linkedTables4h.has(tbl));
    const pulsesWithout4h = withInt.filter(p => !p.linkedTables4h.has(tbl));
    if (pulsesWith4h.length >= 2 && pulsesWithout4h.length >= 2) {
      const avgWith = round1(pulsesWith4h.reduce((a, b) => a + (b.intensity ?? 0), 0) / pulsesWith4h.length);
      const avgWithout = round1(pulsesWithout4h.reduce((a, b) => a + (b.intensity ?? 0), 0) / pulsesWithout4h.length);
      const delta = round1(avgWith - avgWithout);
      const dom = dominantItem(pulsesWith4h.map(p => p.state));
      activityCorrelations.push({
        tableName: tbl,
        metricLabel: `${tbl} (within prior 4h)`,
        kind: 'within_4h_after',
        withAvgIntensity: avgWith,
        withoutAvgIntensity: avgWithout,
        delta,
        sampleWith: pulsesWith4h.length,
        sampleWithout: pulsesWithout4h.length,
        dominantStateWhenPresent: dom,
        summary: `Within 4h after ${tbl}, average intensity is ${avgWith}/10 vs ${avgWithout}/10 otherwise (${delta >= 0 ? '+' : ''}${delta})${dom ? `, most often "${dom}"` : ''}.`
      });
      continue;
    }

    // B. Same-day active vs idle comparison
    const activeDatesForTbl = new Set(crossRows.filter(c => c.tableName === tbl).map(c => c.onDate));
    const withDays: number[] = [];
    const withoutDays: number[] = [];
    const statesWhenActive: string[] = [];

    for (const [dt, info] of dayIntensityMap.entries()) {
      if (info.cnt === 0) continue;
      const dayAvg = info.sum / info.cnt;
      if (activeDatesForTbl.has(dt)) {
        withDays.push(dayAvg);
        statesWhenActive.push(...info.states);
      } else {
        withoutDays.push(dayAvg);
      }
    }

    if (withDays.length >= 1 && withoutDays.length >= 1 && withDays.length + withoutDays.length >= 3) {
      const avgWith = round1(withDays.reduce((a, b) => a + b, 0) / withDays.length);
      const avgWithout = round1(withoutDays.reduce((a, b) => a + b, 0) / withoutDays.length);
      const delta = round1(avgWith - avgWithout);
      const dom = dominantItem(statesWhenActive);
      activityCorrelations.push({
        tableName: tbl,
        metricLabel: `${tbl} days vs non-${tbl} days`,
        kind: 'active_day_vs_idle',
        withAvgIntensity: avgWith,
        withoutAvgIntensity: avgWithout,
        delta,
        sampleWith: withDays.length,
        sampleWithout: withoutDays.length,
        dominantStateWhenPresent: dom,
        summary: `On days with ${tbl}, state intensity averages ${avgWith}/10 vs ${avgWithout}/10 on days without (${delta >= 0 ? '+' : ''}${delta})${dom ? ` — typically "${dom}"` : ''}.`
      });
    }
  }

  activityCorrelations.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

  // 5. Recent enriched timeline
  const recentTimeline: EnrichedPulseTimelineItem[] = pulses.slice(0, 12).map(p => ({
    entryId: p.entryId,
    onDate: p.onDate,
    atTime: p.atTime,
    state: p.state,
    intensity: p.intensity,
    context: p.context,
    notes: p.notes,
    linkedActivities: p.linkedLabels
  }));

  // 6. Synthesize "The Picture So Far" narrative
  const pictureNarrative: string[] = [];
  if (pulses.length === 0) {
    pictureNarrative.push(
      `Your ${schedule.timesPerDay}x/day check-in schedule is ready (${schedule.timesOfDay.join(', ')}). Tap any quick state chip when prompted to start building your activity-to-state picture.`
    );
  } else {
    pictureNarrative.push(
      `Recorded ${pulses.length} check-in${pulses.length === 1 ? '' : 's'} across ${activeDaysSet.size} day${activeDaysSet.size === 1 ? '' : 's'}${overallAvg !== null ? ` · average intensity ${overallAvg}/10` : ''}${dominantState ? ` · most frequent state: "${dominantState}"` : ''}.`
    );

    const populatedWindows = timeWindows.filter(w => w.count > 0 && w.avgIntensity !== null);
    if (populatedWindows.length >= 2) {
      const sortedW = [...populatedWindows].sort((a, b) => (b.avgIntensity ?? 0) - (a.avgIntensity ?? 0));
      const peak = sortedW[0]!;
      const dip = sortedW[sortedW.length - 1]!;
      if (peak.id !== dip.id) {
        pictureNarrative.push(
          `Intra-day rhythm peaks in the ${peak.label} (${peak.avgIntensity}/10${peak.dominantState ? `, "${peak.dominantState}"` : ''}) and dips in the ${dip.label} (${dip.avgIntensity}/10${dip.dominantState ? `, "${dip.dominantState}"` : ''}).`
        );
      }
    }

    if (activityCorrelations.length > 0) {
      for (const corr of activityCorrelations.slice(0, 2)) {
        pictureNarrative.push(corr.summary);
      }
    } else if (pulses[0] && pulses[0].linkedLabels.length > 0) {
      pictureNarrative.push(
        `Latest check-in ("${pulses[0].state}"${pulses[0].intensity !== null ? ` · ${pulses[0].intensity}/10` : ''}) coincided with ${pulses[0].linkedLabels.join(', ')}. After 3+ multi-time check-in days, automatic lift/dip deltas across activities will lock in.`
      );
    }
  }

  // 7. Place -> State correlations from location breadcrumbs (nearest within 2h) + movement-day split
  const placeInsights: PulsePlaceInsight[] = [];
  try {
    const { rows: crumbRows } = await pool.query<Record<string, unknown>>(
      `SELECT latitude, longitude, area_text, place_text, city_text, local_date, recorded_at
         FROM location_history
        WHERE workspace = $1 AND lower(owner) = lower($2) AND recorded_at >= now() - interval '30 days'
        ORDER BY recorded_at ASC`,
      [workspace, owner]
    );
    const crumbs = crumbRows.map(r => ({
      latitude: Number(r.latitude),
      longitude: Number(r.longitude),
      placeText: String(r.place_text ?? ''),
      areaText: String(r.area_text ?? ''),
      cityText: String(r.city_text ?? ''),
      localDate: String(r.local_date ?? ''),
      recordedAt: new Date(r.recorded_at as string | Date).toISOString(),
      ms: new Date(r.recorded_at as string | Date).getTime()
    }));
    if (crumbs.length > 0 && withInt.length > 0) {
      const crumbsByDate = new Map<string, typeof crumbs>();
      for (const c of crumbs) {
        const list = crumbsByDate.get(c.localDate) ?? [];
        list.push(c);
        crumbsByDate.set(c.localDate, list);
      }
      const placeBuckets = new Map<string, { count: number; sum: number }>();
      for (const p of withInt) {
        if (p.minutesOfDay === null) continue;
        let best: { label: string; diff: number } | null = null;
        for (const c of crumbsByDate.get(p.onDate) ?? []) {
          const { atTime: crumbClock } = localClockParts(new Date(c.ms), tz);
          const cm = hhmmToMinutes(crumbClock);
          if (cm === null) continue;
          const diffMs = Math.abs(cm - p.minutesOfDay) * 60_000;
          const label = placeLabelOf(c.areaText, c.placeText);
          if (!label || diffMs > PLACE_MATCH_MS) continue;
          if (!best || diffMs < best.diff) best = { label, diff: diffMs };
        }
        if (best) {
          const b = placeBuckets.get(best.label) ?? { count: 0, sum: 0 };
          b.count += 1;
          b.sum += p.intensity ?? 0;
          placeBuckets.set(best.label, b);
        }
      }
      for (const [place, b] of placeBuckets.entries()) {
        if (b.count < 2 || overallAvg === null) continue;
        const avg = round1(b.sum / b.count);
        placeInsights.push({ place, count: b.count, avgIntensity: avg, deltaFromBaseline: round1(avg - overallAvg) });
      }
      placeInsights.sort((a, b) => Math.abs(b.deltaFromBaseline) - Math.abs(a.deltaFromBaseline));
      placeInsights.splice(5);

      for (const pi of placeInsights.slice(0, 2)) {
        pictureNarrative.push(
          `At ${pi.place}, intensity averages ${pi.avgIntensity}/10 across ${pi.count} check-ins (${pi.deltaFromBaseline >= 0 ? '+' : ''}${pi.deltaFromBaseline} vs your baseline).`
        );
      }

      // High-movement (>5 km or >=3 stops) vs low-movement days
      const highDays: number[] = [];
      const lowDays: number[] = [];
      for (const [dt, info] of dayIntensityMap.entries()) {
        if (info.cnt === 0) continue;
        const dayCrumbs = crumbsByDate.get(dt);
        if (!dayCrumbs || dayCrumbs.length === 0) continue;
        const tl = buildDailyRouteTimeline(dayCrumbs, dt);
        const dayAvg = info.sum / info.cnt;
        if (tl.totalDistanceKm > 5 || tl.stopCount >= 3) highDays.push(dayAvg);
        else lowDays.push(dayAvg);
      }
      if (highDays.length >= 1 && lowDays.length >= 1) {
        const hi = round1(highDays.reduce((a, b) => a + b, 0) / highDays.length);
        const lo = round1(lowDays.reduce((a, b) => a + b, 0) / lowDays.length);
        const d = round1(hi - lo);
        pictureNarrative.push(
          `High-movement days (${highDays.length}) average ${hi}/10 vs ${lo}/10 on low-movement days (${lowDays.length}) (${d >= 0 ? '+' : ''}${d}).`
        );
      }
    }
  } catch {
    // location history unavailable; skip place insights
  }

  return {
    tableName: shape.tableName,
    availableStateTables: shapes.map(s => s.tableName),
    schedule,
    summary: {
      totalEntries: pulses.length,
      activeDays: activeDaysSet.size,
      overallAvgIntensity: overallAvg,
      avg7dIntensity: avg7d,
      dominantState
    },
    timeWindows,
    topStates,
    contextDrivers,
    activityCorrelations: activityCorrelations.slice(0, 6),
    recentTimeline,
    pictureNarrative,
    placeInsights
  };
}
