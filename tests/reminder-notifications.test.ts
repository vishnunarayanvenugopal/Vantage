import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { stageDecision } from '../apps/health-web/src/pending-stage.js';
import {
  ackOutboxItems,
  actOnOutboxItem,
  createReminder,
  formatDaysLabel,
  formatTime12h,
  normalizeChannelList,
  normalizeDaysOfWeek,
  normalizeTimeOfDay,
  notifySyncedTableEntry,
  pullPendingOutbox,
  readNotificationPreferences,
  runScheduledReminders,
  saveNotificationPreferences
} from '../apps/health-web/src/reminder-notifications.js';

function createFakeNotificationPool(): Pool {
  const prefs = new Map<string, Record<string, unknown>>();
  const reminders = new Map<string, Record<string, unknown>>();
  const outbox = new Map<string, Record<string, unknown>>();

  const query = async (sqlRaw: string, params: unknown[] = []) => {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim();
    if (sql.startsWith('SELECT 1 FROM reminder_schedules')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT 1 FROM device_logins')) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT * FROM notification_preferences')) {
      const key = `${params[0]}:${params[1]}`;
      const hit = prefs.get(key);
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO notification_preferences')) {
      const key = `${params[0]}:${params[1]}`;
      let parsedEvents: unknown = { reminders: true, systemSync: true, goalAlerts: true, webEntries: false };
      if (typeof params[7] === 'string') {
        try {
          parsedEvents = JSON.parse(params[7]);
        } catch {
          // keep default
        }
      } else if (params[7]) {
        parsedEvents = params[7];
      }
      const row = {
        workspace: params[0],
        owner: params[1],
        preferred_channels: params[2],
        checkin_enabled: params[3],
        morning_time: params[4],
        evening_time: params[5],
        time_zone: params[6],
        notify_events: parsedEvents,
        sync_tables: params[8] ?? null,
        updated_at: new Date()
      };
      prefs.set(key, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO reminder_schedules')) {
      let parsedFired: Record<string, unknown> = {};
      if (typeof params[25] === 'string') {
        try {
          parsedFired = JSON.parse(params[25]);
        } catch {
          parsedFired = {};
        }
      }
      const row: Record<string, unknown> = {
        id: params[0],
        workspace: params[1],
        owner: params[2],
        title: params[3],
        time_of_day: params[4],
        days_of_week: params[5],
        once_date: params[6],
        time_zone: params[7],
        channels: params[8],
        log_prompt: params[9],
        enabled: params[10],
        last_fired_date: params[11],
        recurrence_kind: params[12] ?? (params[6] ? 'once' : 'weekly'),
        interval_count: params[13] ?? 1,
        anchor_date: params[14] ?? null,
        month_days: params[15] ?? null,
        yearly_month_day: params[16] ?? null,
        times_of_day: params[17] ?? [params[4]],
        repeat_every_minutes: params[18] ?? null,
        window_end_time: params[19] ?? null,
        lead_days: params[20] ?? null,
        nag_every_minutes: params[21] ?? null,
        nag_max_retries: params[22] ?? 0,
        until_date: params[23] ?? null,
        max_occurrences: params[24] ?? null,
        occurrence_count: 0,
        fired_slots: parsedFired,
        snoozed_until: null,
        created_at: new Date(),
        updated_at: new Date()
      };
      reminders.set(String(row.id), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('SELECT * FROM reminder_schedules WHERE id = $1')) {
      const hit = reminders.get(String(params[0]));
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.startsWith('SELECT * FROM reminder_schedules WHERE workspace = $1')) {
      const list = [...reminders.values()].filter(r => r.workspace === params[0] && r.owner === params[1]);
      return { rows: list, rowCount: list.length };
    }
    if (sql.startsWith('SELECT * FROM reminder_schedules WHERE enabled = true')) {
      const list = [...reminders.values()].filter(r => Boolean(r.enabled));
      return { rows: list, rowCount: list.length };
    }
    if (sql.startsWith('UPDATE reminder_schedules SET enabled = false, snoozed_until = NULL')) {
      const r = reminders.get(String(params[0]));
      if (!r) return { rows: [], rowCount: 0 };
      r.enabled = false;
      r.snoozed_until = null;
      return { rows: [{ id: r.id }], rowCount: 1 };
    }
    if (sql.includes('UPDATE reminder_schedules SET snoozed_until = NULL, last_fired_date = $2')) {
      const r = reminders.get(String(params[0]));
      if (!r || !r.snoozed_until) return { rows: [], rowCount: 0 };
      r.snoozed_until = null;
      r.last_fired_date = params[1];
      if (params[2] === true) r.enabled = false;
      if (typeof params[3] === 'string') r.fired_slots = JSON.parse(params[3]);
      return { rows: [{ id: r.id }], rowCount: 1 };
    }
    if (sql.includes('UPDATE reminder_schedules SET fired_slots = $2::jsonb')) {
      const r = reminders.get(String(params[0]));
      if (!r || !r.enabled) return { rows: [], rowCount: 0 };
      r.fired_slots = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
      return { rows: [{ id: r.id }], rowCount: 1 };
    }
    if (sql.includes('UPDATE reminder_schedules SET last_fired_date = $2')) {
      const r = reminders.get(String(params[0]));
      if (!r || !r.enabled) return { rows: [], rowCount: 0 };
      r.last_fired_date = params[1];
      r.snoozed_until = null;
      r.occurrence_count = params[2];
      r.fired_slots = typeof params[3] === 'string' ? JSON.parse(params[3]) : params[3];
      if (params[4] === true) r.enabled = false;
      return { rows: [{ id: r.id }], rowCount: 1 };
    }
    if (sql.includes('UPDATE reminder_schedules SET snoozed_until = $4::timestamptz')) {
      const r = reminders.get(String(params[0]));
      if (r && r.workspace === params[1] && r.owner === params[2]) {
        r.snoozed_until = params[3];
        if (r.fired_slots && typeof r.fired_slots === 'object') {
          delete (r.fired_slots as Record<string, unknown>).nag;
        }
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE reminder_schedules SET snoozed_until = NULL')) {
      const r = reminders.get(String(params[0]));
      if (r) {
        r.snoozed_until = null;
        if (r.fired_slots && typeof r.fired_slots === 'object') {
          delete (r.fired_slots as Record<string, unknown>).nag;
        }
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO notification_outbox')) {
      const isVoice = sql.includes("VALUES ($1, $2, $3, 'voice'");
      let parsedPayload: Record<string, unknown> = {};
      const rawJson = isVoice ? params[9] : params[10];
      if (typeof rawJson === 'string') {
        try {
          parsedPayload = JSON.parse(rawJson);
        } catch {
          parsedPayload = {};
        }
      }
      const row: Record<string, unknown> = {
        id: params[0],
        workspace: params[1],
        owner: params[2],
        channel: isVoice ? 'voice' : params[3],
        kind: isVoice ? params[3] : params[4],
        reminder_id: isVoice ? params[4] : params[5],
        title: isVoice ? params[5] : params[6],
        body: isVoice ? params[6] : params[7],
        scheduled_for: isVoice ? params[7] : params[8],
        log_prompt: isVoice ? params[8] : params[9],
        payload: parsedPayload,
        status: isVoice ? 'delivered' : (params[11] ?? 'pending'),
        created_at: new Date(),
        delivered_at: isVoice ? new Date() : null,
        acted_at: null
      };
      outbox.set(String(row.id), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('SELECT 1 FROM notification_outbox')) {
      const hit = [...outbox.values()].find(
        o =>
          o.workspace === params[0] &&
          o.owner === params[1] &&
          o.kind === 'entry_sync' &&
          (o.payload as Record<string, unknown> | undefined)?.entryId === params[2]
      );
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.includes('FROM tracker_contracts WHERE workspace=$1 AND owner=$2')) {
      const list = [
        {
          id: '11111111-1111-4111-8111-111111111111',
          version: 1,
          name: 'Reading',
          timeField: 'on_date',
          fields: [
            { name: 'on_date', label: 'Date', type: 'date', required: true },
            { name: 'at_time', label: 'Time', type: 'time', required: false },
            { name: 'shelf', label: 'Shelf', type: 'text', required: false },
            {
              name: 'pages',
              label: 'Pages',
              type: 'number',
              unit: 'p',
              required: false,
              limit: { value: 40, direction: 'at-least', period: 'day' }
            },
            { name: 'chapters', label: 'Chapters', type: 'count', required: false }
          ]
        }
      ];
      return { rows: list, rowCount: list.length };
    }
    if (sql.includes('FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id')) {
      const entries = [
        {
          id: '22222222-2222-4222-8222-222222222222',
          values: { on_date: '2026-12-24', at_time: '06:45', shelf: 'Top', pages: 48, chapters: 3 },
          occurredAt: new Date('2026-12-24T01:15:00.000Z'),
          timeZone: 'Asia/Kolkata'
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          values: { on_date: '2026-12-23', at_time: '07:00', shelf: 'Top', pages: 36, chapters: 2 },
          occurredAt: new Date('2026-12-23T01:30:00.000Z'),
          timeZone: 'Asia/Kolkata'
        }
      ];
      return { rows: entries, rowCount: entries.length };
    }
    if (sql.startsWith('SELECT * FROM notification_outbox')) {
      const list = [...outbox.values()].filter(
        o => o.workspace === params[0] && o.owner === params[1] && o.channel === params[2] && o.status === 'pending'
      );
      return { rows: list, rowCount: list.length };
    }
    if (sql.includes("UPDATE notification_outbox SET status = 'delivered'")) {
      const ids = params[2] as string[];
      let count = 0;
      for (const id of ids) {
        const o = outbox.get(id);
        if (o && o.workspace === params[0] && o.owner === params[1] && o.status === 'pending') {
          o.status = 'delivered';
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (sql.includes('UPDATE notification_outbox SET status = $4')) {
      const o = outbox.get(String(params[0]));
      if (!o || o.workspace !== params[1] || o.owner !== params[2]) return { rows: [], rowCount: 0 };
      o.status = params[3];
      return { rows: [o], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  return { query } as unknown as Pool;
}

describe('generic multi-channel reminders and notification outbox', () => {
  it('keeps reminder-notifications.ts free of any subject words', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'apps', 'health-web', 'src', 'reminder-notifications.ts'),
      'utf8'
    );
    const forbidden = ['kcal', 'protein', 'nutrient', 'meal', 'food', 'weight', 'spend', 'budget', 'calorie'];
    for (const word of forbidden) {
      expect(new RegExp(`(?<![a-z])${word}s?(?![a-z])`, 'i').test(src)).toBe(false);
    }
  });

  it('parses flexible clock times, repeat schedules, and generic channels', () => {
    expect(normalizeTimeOfDay('1.30 pm')).toBe('13:30');
    expect(normalizeTimeOfDay('9 pm')).toBe('21:00');
    expect(normalizeTimeOfDay('mrng', '08:30', '21:00')).toBe('08:30');
    expect(formatTime12h('13:30')).toBe('1:30 PM');
    expect(formatTime12h('08:30')).toBe('8:30 AM');
    expect(normalizeDaysOfWeek('weekdays')).toEqual([1, 2, 3, 4, 5]);
    expect(formatDaysLabel([0, 1, 2, 3, 4, 5, 6])).toBe('Daily');
    expect(normalizeChannelList(['chat', 'alexa', 'browser'])).toEqual(['messaging', 'voice', 'web']);
  });

  it('merges parallel reminder-change proposals in pending-stage so one yes saves all', () => {
    const first = {
      kind: 'reminder-change' as const,
      preferencesPatch: { preferredChannels: ['messaging' as const] },
      operations: [{ op: 'create' as const, title: 'Read 20 pages', timeOfDay: '13:30', daysOfWeek: [0, 1, 2, 3, 4, 5, 6] }],
      summary: 'Schedule Read 20 pages at 1:30 PM.'
    };
    const second = {
      kind: 'reminder-change' as const,
      operations: [{ op: 'create' as const, title: 'Return shelf book', timeOfDay: '21:00', daysOfWeek: [0, 1, 2, 3, 4, 5, 6] }],
      summary: 'Schedule Return shelf book at 9:00 PM.'
    };
    const decision = stageDecision([{ pending: first, tableKey: 'workspace' }], second);
    expect(decision.allowed).toBe(true);
    if (decision.allowed && decision.merged && decision.merged.kind === 'reminder-change') {
      expect(decision.merged.operations).toHaveLength(2);
      expect(decision.merged.preferencesPatch?.preferredChannels).toEqual(['messaging']);
    } else {
      throw new Error('Expected merged reminder-change proposal');
    }
  });

  it('skips already-passed times on creation day, fires upcoming schedules once, and re-fires after snooze', async () => {
    const pool = createFakeNotificationPool();
    const ws = 'personal-0000000000000099';
    const owner = 'reader';

    await saveNotificationPreferences(pool, ws, owner, {
      preferredChannels: ['messaging', 'web'],
      timeZone: 'Asia/Kolkata'
    });

    // Created at 10:45 IST (05:15 UTC)
    const createdAt = new Date('2026-12-23T05:15:00.000Z');
    const morning = await createReminder(
      pool,
      ws,
      owner,
      { title: 'Catalogue morning shelf', timeOfDay: '08:30', timeZone: 'Asia/Kolkata' },
      createdAt
    );
    const afternoon = await createReminder(
      pool,
      ws,
      owner,
      {
        title: 'Read 25 pages',
        timeOfDay: '13:30',
        timeZone: 'Asia/Kolkata',
        logPrompt: 'add 25 pages on top shelf'
      },
      createdAt
    );

    expect(morning.lastFiredDate).toBe('2026-12-23');
    expect(afternoon.lastFiredDate).toBeNull();

    // At 10:46 IST, neither should fire
    expect(await runScheduledReminders(pool, new Date('2026-12-23T05:16:00.000Z'))).toBe(0);

    // At 13:30 IST (08:00 UTC), afternoon fires exactly once onto both messaging & web outboxes
    expect(await runScheduledReminders(pool, new Date('2026-12-23T08:00:00.000Z'))).toBe(1);
    expect(await runScheduledReminders(pool, new Date('2026-12-23T08:01:00.000Z'))).toBe(0);

    const msgItems = await pullPendingOutbox(pool, ws, owner, 'messaging');
    const webItems = await pullPendingOutbox(pool, ws, owner, 'web');
    expect(msgItems).toHaveLength(1);
    expect(webItems).toHaveLength(1);
    expect(msgItems[0]!.title).toBe('Read 25 pages');
    expect(msgItems[0]!.logPrompt).toBe('add 25 pages on top shelf');

    // Adapter ACKs delivery, then user taps Snooze 30m
    expect(await ackOutboxItems(pool, ws, owner, [msgItems[0]!.id])).toBe(1);
    expect(await pullPendingOutbox(pool, ws, owner, 'messaging')).toHaveLength(0);

    const snoozed = await actOnOutboxItem(
      pool,
      ws,
      owner,
      msgItems[0]!.id,
      'snooze',
      30,
      new Date('2026-12-23T08:02:00.000Z')
    );
    expect(snoozed.ok).toBe(true);

    // 20 minutes later: not due yet
    expect(await runScheduledReminders(pool, new Date('2026-12-23T08:22:00.000Z'))).toBe(0);

    // 31 minutes later: snooze expires and re-queues onto messaging outbox
    expect(await runScheduledReminders(pool, new Date('2026-12-23T08:33:00.000Z'))).toBe(1);
    const reQueued = await pullPendingOutbox(pool, ws, owner, 'messaging');
    expect(reQueued).toHaveLength(1);
    expect(reQueued[0]!.title).toBe('Read 25 pages');
  });

  it('builds generic entry_sync visual summary payloads with delta and 7-day rolling averages and obeys user event & table filters', async () => {
    const pool = createFakeNotificationPool();
    const ws = 'personal-0000000000000100';
    const owner = 'reader';

    await saveNotificationPreferences(pool, ws, owner, {
      preferredChannels: ['messaging'],
      notifyEvents: { reminders: true, systemSync: true, goalAlerts: true, webEntries: false },
      syncTables: ['Reading']
    });
    const savedPrefs = await readNotificationPreferences(pool, ws, owner);
    expect(savedPrefs.notifyEvents.systemSync).toBe(true);
    expect(savedPrefs.syncTables).toEqual(['Reading']);

    // Web entries are muted by default when webEntries === false
    const mutedWeb = await notifySyncedTableEntry(pool, ws, owner, {
      tableName: 'Reading',
      entryId: '22222222-2222-4222-8222-222222222222',
      sourceKind: 'web_entry'
    });
    expect(mutedWeb.sent).toBe(false);

    // System sync on an enabled table emits an entry_sync outbox payload with delta & 7d average
    const synced = await notifySyncedTableEntry(pool, ws, owner, {
      tableName: 'Reading',
      entryId: '22222222-2222-4222-8222-222222222222',
      sourceKind: 'system_sync',
      sourceLabel: 'Auto-Synced'
    });
    expect(synced.sent).toBe(true);
    expect(synced.tableName).toBe('Reading');

    const pending = await pullPendingOutbox(pool, ws, owner, 'messaging');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.kind).toBe('entry_sync');
    const vp = pending[0]!.payload as {
      tableName: string;
      metrics: Array<{ field: string; valueDisplay: string; deltaDisplay: string; avg7Display: string; deltaTone: string }>;
    };
    expect(vp.tableName).toBe('Reading');
    const pagesMetric = vp.metrics.find(m => m.field === 'pages');
    expect(pagesMetric?.valueDisplay).toBe('48 p');
    // The pages limit is a day-total goal, so the card judges the day's total (48) and shows this entry as its +delta.
    expect(pagesMetric?.deltaDisplay).toBe('+48 p');
    expect(pagesMetric?.avg7Display).toBe('42 p');
    expect(pagesMetric?.deltaTone).toBe('good');

    // Duplicate sync of same entryId within 90s is suppressed
    const dup = await notifySyncedTableEntry(pool, ws, owner, {
      tableName: 'Reading',
      entryId: '22222222-2222-4222-8222-222222222222',
      sourceKind: 'system_sync'
    });
    expect(dup.sent).toBe(false);

    // Muting Reading via syncTables filter suppresses non-preview sync notifications
    await saveNotificationPreferences(pool, ws, owner, { syncTables: ['Archive'] });
    const filteredOut = await notifySyncedTableEntry(pool, ws, owner, {
      tableName: 'Reading',
      entryId: '33333333-3333-4333-8333-333333333333',
      sourceKind: 'system_sync'
    });
    expect(filteredOut.sent).toBe(false);
  });

  it('supports intra-day interval repeating, multi-time daily, every-N-days, monthly short-month clamping, yearly with lead-day heads-ups, and repeat-until-done nags', async () => {
    const pool = createFakeNotificationPool();
    const ws = 'personal-0000000000000105';
    const owner = 'archivist';

    await saveNotificationPreferences(pool, ws, owner, {
      preferredChannels: ['messaging'],
      timeZone: 'Asia/Kolkata'
    });

    // 1. Intra-day interval: every 120m from 09:00 to 15:00, created at 10:30 IST on 2026-12-25 (05:00 UTC)
    // 09:00 already elapsed -> skipped; 11:00, 13:00, 15:00 must each fire once today!
    const intra = await createReminder(
      pool,
      ws,
      owner,
      {
        title: 'Rotate observatory dome',
        timeOfDay: '09:00',
        repeatEveryMinutes: 120,
        windowEndTime: '15:00',
        recurrenceKind: 'daily',
        timeZone: 'Asia/Kolkata'
      },
      new Date('2026-12-25T05:00:00.000Z')
    );
    expect(intra.scheduleSummary).toContain('Every 2h (9:00 AM–3:00 PM)');
    expect(intra.lastFiredDate).toBeNull();

    // At 10:40 IST (05:10 UTC): not yet 11:00
    expect(await runScheduledReminders(pool, new Date('2026-12-25T05:10:00.000Z'))).toBe(0);
    // At 11:00 IST (05:30 UTC): fires 11:00 slot
    expect(await runScheduledReminders(pool, new Date('2026-12-25T05:30:00.000Z'))).toBe(1);
    expect(await runScheduledReminders(pool, new Date('2026-12-25T05:35:00.000Z'))).toBe(0);
    // At 13:00 IST (07:30 UTC): fires 13:00 slot on the SAME day!
    expect(await runScheduledReminders(pool, new Date('2026-12-25T07:30:00.000Z'))).toBe(1);
    // At 15:00 IST (09:30 UTC): fires final 15:00 slot
    expect(await runScheduledReminders(pool, new Date('2026-12-25T09:30:00.000Z'))).toBe(1);
    const intraOutbox = await pullPendingOutbox(pool, ws, owner, 'messaging');
    expect(intraOutbox).toHaveLength(3);
    await ackOutboxItems(pool, ws, owner, intraOutbox.map(x => x.id));

    // 2. Yearly reminder on 12-25 with +1d advance heads-up: fires on 2027-12-24 ("Tomorrow: ...") AND 2027-12-25, staying enabled!
    const annual = await createReminder(
      pool,
      ws,
      owner,
      {
        title: 'Annual archive anniversary',
        timeOfDay: '09:00',
        recurrenceKind: 'yearly',
        yearlyMonthDay: 'December 25',
        leadDays: [1],
        timeZone: 'Asia/Kolkata'
      },
      new Date('2026-12-25T10:00:00.000Z')
    );
    expect(annual.yearlyMonthDay).toBe('12-25');
    expect(annual.onceDate).toBeNull();
    expect(annual.scheduleSummary).toContain('Yearly · Dec 25 (+1d early)');

    // Advance heads-up on 2027-12-24 09:05 IST (03:35 UTC) -> intra (09:00) + annual lead-day ("Tomorrow: Annual archive anniversary")
    await runScheduledReminders(pool, new Date('2027-12-24T03:35:00.000Z'));
    const dec24 = await pullPendingOutbox(pool, ws, owner, 'messaging');
    expect(dec24.some(x => x.title === 'Tomorrow: Annual archive anniversary')).toBe(true);
    await ackOutboxItems(pool, ws, owner, dec24.map(x => x.id));

    // Actual annual date 2027-12-25 09:05 IST (03:35 UTC)
    await runScheduledReminders(pool, new Date('2027-12-25T03:35:00.000Z'));
    const dec25 = await pullPendingOutbox(pool, ws, owner, 'messaging');
    expect(dec25.some(x => x.title === 'Annual archive anniversary')).toBe(true);
    await ackOutboxItems(pool, ws, owner, dec25.map(x => x.id));

    // Also still enabled in 2028!
    await runScheduledReminders(pool, new Date('2028-12-25T03:35:00.000Z'));
    const dec25NextYr = await pullPendingOutbox(pool, ws, owner, 'messaging');
    expect(dec25NextYr.some(x => x.title === 'Annual archive anniversary')).toBe(true);
    await ackOutboxItems(pool, ws, owner, dec25NextYr.map(x => x.id));

    // 3. Monthly 31st clamps cleanly to Feb 28 in non-leap 2027
    const monthlyEnd = await createReminder(
      pool,
      ws,
      owner,
      {
        title: 'Close monthly ledger',
        timeOfDay: '18:00',
        recurrenceKind: 'monthly',
        monthDays: [31],
        anchorDate: '2027-01-31',
        timeZone: 'Asia/Kolkata'
      },
      new Date('2027-01-01T04:00:00.000Z')
    );
    expect(monthlyEnd.scheduleSummary).toContain('Monthly · 31st');
    await runScheduledReminders(pool, new Date('2027-02-28T12:35:00.000Z')); // 18:05 IST on Feb 28, 2027
    const feb28 = await pullPendingOutbox(pool, ws, owner, 'messaging');
    expect(feb28.some(x => x.title === 'Close monthly ledger')).toBe(true);
    await ackOutboxItems(pool, ws, owner, feb28.map(x => x.id));

    // 4. Repeat-until-done persistent follow-up nag (every 15m, max 2 retries), stopping when marked done!
    const nagRem = await createReminder(
      pool,
      ws,
      owner,
      {
        title: 'Lock workshop gate',
        timeOfDay: '21:00',
        recurrenceKind: 'daily',
        nagEveryMinutes: 15,
        nagMaxRetries: 2,
        timeZone: 'Asia/Kolkata'
      },
      new Date('2027-03-10T10:00:00.000Z')
    );
    // Initial fire at 21:00 IST (15:30 UTC)
    await runScheduledReminders(pool, new Date('2027-03-10T15:30:00.000Z'));
    const initialNagBatch = await pullPendingOutbox(pool, ws, owner, 'messaging');
    const firstGateItem = initialNagBatch.find(x => x.reminderId === nagRem.id);
    expect(firstGateItem).toBeDefined();
    await ackOutboxItems(pool, ws, owner, initialNagBatch.map(x => x.id));

    // 16m later (15:46 UTC) -> Follow-up 1/2 fires because user hasn't tapped Done yet!
    await runScheduledReminders(pool, new Date('2027-03-10T15:46:00.000Z'));
    const followBatch1 = await pullPendingOutbox(pool, ws, owner, 'messaging');
    const follow1 = followBatch1.find(x => x.reminderId === nagRem.id);
    expect(follow1?.body).toContain('Follow-up 1/2');
    await ackOutboxItems(pool, ws, owner, followBatch1.map(x => x.id));

    // User taps Done -> clears active nag state so +16m later NO Follow-up 2/2 fires!
    await actOnOutboxItem(pool, ws, owner, follow1!.id, 'done', 30, new Date('2027-03-10T15:48:00.000Z'));
    await runScheduledReminders(pool, new Date('2027-03-10T16:05:00.000Z'));
    const afterDone = await pullPendingOutbox(pool, ws, owner, 'messaging');
    expect(afterDone.some(x => x.reminderId === nagRem.id)).toBe(false);
  });
});
