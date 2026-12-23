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
  pullPendingOutbox,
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
      const row = {
        workspace: params[0],
        owner: params[1],
        preferred_channels: params[2],
        checkin_enabled: params[3],
        morning_time: params[4],
        evening_time: params[5],
        time_zone: params[6],
        updated_at: new Date()
      };
      prefs.set(key, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO reminder_schedules')) {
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
        snoozed_until: null,
        created_at: new Date(),
        updated_at: new Date()
      };
      reminders.set(String(row.id), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('SELECT * FROM reminder_schedules WHERE enabled = true')) {
      const list = [...reminders.values()].filter(r => Boolean(r.enabled));
      return { rows: list, rowCount: list.length };
    }
    if (sql.includes('UPDATE reminder_schedules SET snoozed_until = NULL, last_fired_date = $2')) {
      const r = reminders.get(String(params[0]));
      if (!r || !r.snoozed_until) return { rows: [], rowCount: 0 };
      r.snoozed_until = null;
      r.last_fired_date = params[1];
      return { rows: [{ id: r.id }], rowCount: 1 };
    }
    if (sql.includes('UPDATE reminder_schedules SET last_fired_date = $2')) {
      const r = reminders.get(String(params[0]));
      if (!r || !r.enabled || r.last_fired_date === params[1]) return { rows: [], rowCount: 0 };
      r.last_fired_date = params[1];
      r.snoozed_until = null;
      if (r.once_date) r.enabled = false;
      return { rows: [{ id: r.id }], rowCount: 1 };
    }
    if (sql.includes('UPDATE reminder_schedules SET snoozed_until = $4::timestamptz')) {
      const r = reminders.get(String(params[0]));
      if (r && r.workspace === params[1] && r.owner === params[2]) {
        r.snoozed_until = params[3];
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE reminder_schedules SET snoozed_until = NULL, updated_at = now() WHERE id = $1')) {
      const r = reminders.get(String(params[0]));
      if (r) r.snoozed_until = null;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO notification_outbox')) {
      const row: Record<string, unknown> = {
        id: params[0],
        workspace: params[1],
        owner: params[2],
        channel: params[3],
        kind: params[4],
        reminder_id: params[5],
        title: params[6],
        body: params[7],
        scheduled_for: params[8],
        log_prompt: params[9],
        status: params[10] ?? 'pending',
        created_at: new Date(),
        delivered_at: null,
        acted_at: null
      };
      outbox.set(String(row.id), row);
      return { rows: [row], rowCount: 1 };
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
});
