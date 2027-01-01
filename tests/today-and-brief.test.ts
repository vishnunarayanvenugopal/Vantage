import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  buildEveningBriefForUser, buildMorningBriefForUser, DAILY_SECTIONS, DEFAULT_DAILY_RHYTHM, normalizeDailyRhythm, readDailyRhythm,
  shouldTriggerBrief, updateDailyRhythm, type DailyRhythmConfig
} from '../apps/health-web/src/daily-rhythm.js';
import { automaticEodCardSuppressed, runScheduledDigestsAndWatchdog } from '../apps/health-web/src/date-watchdog.js';
import { listOpenRemindersForDay } from '../apps/health-web/src/reminder-notifications.js';
import { buildSessionRunnerState } from '../apps/health-web/src/session-runner.js';
import { buildTodayHomeForUser, quickRepeatLast, readQuickRepeatChips, summarizeRow } from '../apps/health-web/src/today-home.js';

/**
 * Neutral fixtures: a table called Reading (on_date, pages, shelf), a table called Garden (on_date, stems, bed),
 * and a routine that reads Reading. Nothing here is about health or money.
 * The pool is an in-memory fake that answers the SQL these modules send, and records what was written.
 */

const WORKSPACE = 'personal-0123456789abcdef';
const OWNER = 'reader';
const READING = 'a1111111-1111-4111-8111-111111111111';
const GARDEN = 'b2222222-2222-4222-8222-222222222222';
const GOAL = 'c3333333-3333-4333-8333-333333333333';
// Monday 2026-03-09 is in the same week as 2026-03-10. 02:10 UTC is 07:40 in Asia/Kolkata on 2026-03-10.
const NOW = new Date('2026-03-10T02:10:00Z');

type Entry = { id: string; values: Record<string, unknown>; occurredAt: Date; timeZone: string };

const readingFields = [
  { name: 'on_date', label: 'Date', type: 'date', required: true },
  { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false },
  { name: 'shelf', label: 'Shelf', type: 'text', required: false }
];
const gardenFields = [
  { name: 'on_date', label: 'Date', type: 'date', required: true },
  { name: 'stems', label: 'Stems', type: 'number', unit: 'stems', required: false },
  { name: 'bed', label: 'Bed', type: 'text', required: false }
];

function contract(id: string, name: string, fields: unknown[]) {
  return { id, name, version: 1, timeField: 'on_date', fields };
}

function entry(id: string, day: string, values: Record<string, unknown>): Entry {
  return { id, values: { on_date: day, ...values }, occurredAt: new Date(`${day}T09:00:00Z`), timeZone: 'Asia/Kolkata' };
}

const routine = {
  id: 'cycle-1',
  name: 'Shelf cycle',
  linkedTrackerName: 'Reading',
  cycleLength: 3,
  rules: 'Read each shelf once per cycle.',
  link: { timeField: 'on_date', itemField: 'shelf', valueFields: ['pages'] },
  slots: [
    { dayIndex: 0, title: 'A', summary: 'first slot', items: [{ name: 'top shelf', target: '20', startValue: '5', cue: 'start at the top' }, { name: 'low shelf', target: '10', startValue: '2', cue: 'bottom row' }] },
    { dayIndex: 1, title: 'B', summary: 'second slot', items: [{ name: 'desk', target: '15', startValue: '3', cue: 'desk first' }] },
    { dayIndex: 2, title: 'C', summary: 'nothing planned', isBlank: true, items: [] }
  ]
};

const goalRow = {
  id: GOAL, workspace: WORKSPACE, owner: OWNER, tracker_id: READING, field: 'pages', formula: null, filter: null,
  group_by: null, comparator: 'at-least', value: 20, value_high: null, period: 'week', window_days: null,
  end_date: null, measure: 'sum', note: null, created_at: '2026-03-01T00:00:00.000Z'
};

type Fixture = {
  profile?: Record<string, unknown>;
  contracts?: ReturnType<typeof contract>[];
  entries?: Record<string, Entry[]>;
  goals?: Array<Record<string, unknown>>;
};

/** A pool that answers the queries used here. Unknown queries return no rows, as an empty table would. */
function fakePool(fixture: Fixture = {}) {
  const state = {
    profile: fixture.profile as Record<string, unknown> | undefined,
    contracts: fixture.contracts ?? [],
    entries: fixture.entries ?? {},
    goals: fixture.goals ?? [],
    inserts: [] as unknown[][]
  };
  const pool = {
    state,
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('INSERT INTO personal_profile')) {
        state.profile = JSON.parse(String(params[1]));
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO tracker_entries')) {
        state.inserts.push(params);
        return { rows: [] };
      }
      if (sql.includes('FROM personal_profile')) return { rows: state.profile === undefined ? [] : [{ value: state.profile }] };
      if (sql.includes('retry_key')) return { rows: [] };
      if (sql.includes('FROM table_goals')) return { rows: state.goals };
      if (sql.includes('FROM tracker_contracts') && sql.includes('WHERE id=$1')) {
        return { rows: state.contracts.filter(row => row.id === params[0]) };
      }
      if (sql.includes('FROM tracker_contracts')) return { rows: state.contracts };
      if (sql.includes('FROM tracker_entries')) {
        const name = String(params[2]).toLowerCase();
        const key = Object.keys(state.entries).find(item => item.toLowerCase() === name);
        const rows = [...(key ? state.entries[key]! : [])].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
        return { rows: rows.slice(0, Number(params[4] ?? rows.length)) };
      }
      return { rows: [] };
    }
  };
  return pool as unknown as Pool & { state: typeof state };
}

const profileWithRoutine = {
  routinesByUser: { [OWNER]: [routine] },
  dailyRhythmByUser: { [OWNER]: { enabled: true, morningTime: '07:30', eveningTime: '21:30', timeZone: 'Asia/Kolkata' } }
};

function fullFixture(): Fixture {
  return {
    profile: profileWithRoutine,
    contracts: [contract(READING, 'Reading', readingFields), contract(GARDEN, 'Garden', gardenFields)],
    entries: {
      Reading: [entry('r1', '2026-03-01', { pages: 4, shelf: 'low shelf' }), entry('r2', '2026-03-05', { pages: 8, shelf: 'top shelf' })],
      Garden: [entry('g1', '2026-03-09', { stems: 12, bed: 'north bed' })]
    },
    goals: [goalRow]
  };
}

const base: DailyRhythmConfig = { ...DEFAULT_DAILY_RHYTHM };
const at = (iso: string) => new Date(iso);

describe('daily rhythm: skipDate and mutedSections', () => {
  it('sends no brief on the skipped local day, and sends again the day after', () => {
    const skipped = { ...base, skipDate: '2026-03-10' };
    expect(shouldTriggerBrief(skipped, at('2026-03-10T02:10:00Z'), 'morning')).toBe(false);
    expect(shouldTriggerBrief(skipped, at('2026-03-11T02:10:00Z'), 'morning')).toBe(true);
  });

  it('skips the evening brief on the skipped day too', () => {
    expect(shouldTriggerBrief({ ...base, skipDate: '2026-03-10' }, at('2026-03-10T16:10:00Z'), 'evening')).toBe(false);
  });

  it('keeps only known section names, once each, in a fixed order', () => {
    expect(normalizeDailyRhythm({ mutedSections: ['goals', 'nonsense', 'goals', 'calendar', 7] }).mutedSections).toEqual(['calendar', 'goals']);
    expect(DAILY_SECTIONS).toEqual(['calendar', 'watchdog', 'inbox', 'routines', 'goals', 'stale', 'reminders', 'tomorrow']);
  });

  it('drops a malformed skipDate on read', () => {
    expect(normalizeDailyRhythm({ skipDate: '10/03/2026' }).skipDate).toBeUndefined();
    expect(normalizeDailyRhythm({ skipDate: '2026-03-10' }).skipDate).toBe('2026-03-10');
  });

  it('saves and clears skipDate and mutedSections through the update', async () => {
    const pool = fakePool();
    await updateDailyRhythm(pool, WORKSPACE, OWNER, { skipDate: '2026-03-10', mutedSections: ['routines', 'stale'] });
    expect(await readDailyRhythm(pool, WORKSPACE, OWNER)).toMatchObject({ skipDate: '2026-03-10', mutedSections: ['routines', 'stale'] });
    await updateDailyRhythm(pool, WORKSPACE, OWNER, { skipDate: null, mutedSections: [] });
    const cleared = await readDailyRhythm(pool, WORKSPACE, OWNER);
    expect(cleared.skipDate).toBeUndefined();
    expect(cleared.mutedSections).toEqual([]);
  });

  it('refuses a skipDate that is not a day', async () => {
    await expect(updateDailyRhythm(fakePool(), WORKSPACE, OWNER, { skipDate: 'tomorrow' })).rejects.toThrow(/YYYY-MM-DD/);
  });
});

describe('morning brief: the three new sections and mutes', () => {
  it('shows the next routine slot, the active goal and the table that has not been logged recently', async () => {
    const text = (await buildMorningBriefForUser({ pool: fakePool(fullFixture()), workspace: WORKSPACE, owner: OWNER, now: NOW })).text;
    expect(text).toContain('🔁 Next up\n• Shelf cycle: next B · 1 item');
    expect(text).toContain('🎯 Goals\n• ↓ Reading · Pages: 8 pages of at least 20 pages per week — 12 pages to go');
    expect(text).toContain('🕳️ Not logged recently\n• Reading: last entry Thu 5 Mar (5 days ago)');
    // Garden was logged one day ago, so it is not listed.
    expect(text).not.toContain('Garden: last entry');
  });

  it('skips a muted section and reads nothing for it', async () => {
    const pool = fakePool(fullFixture());
    const text = (await buildMorningBriefForUser({ pool, workspace: WORKSPACE, owner: OWNER, now: NOW })).text;
    await updateDailyRhythm(pool, WORKSPACE, OWNER, { mutedSections: ['routines', 'goals', 'stale'] });
    const muted = (await buildMorningBriefForUser({ pool, workspace: WORKSPACE, owner: OWNER, now: NOW })).text;
    expect(text).toContain('🔁 Next up');
    expect(muted).not.toContain('🔁 Next up');
    expect(muted).not.toContain('🎯 Goals');
    expect(muted).not.toContain('🕳️ Not logged recently');
    // Calendar is not muted and nothing is connected, so the connect prompt is shown instead of the fallback.
    expect(muted).toContain('📅 Calendar: Not connected yet — send /cal connect');
    expect(muted).not.toContain('Nothing connected or due yet');
  });

  it('shows the fallback line when every section is muted', async () => {
    const pool = fakePool(fullFixture());
    await updateDailyRhythm(pool, WORKSPACE, OWNER, { mutedSections: [...DAILY_SECTIONS] });
    const text = (await buildMorningBriefForUser({ pool, workspace: WORKSPACE, owner: OWNER, now: NOW })).text;
    expect(text).toBe('☀️ Good morning · Tue 10 Mar\n\nNothing connected or due yet. Connect a calendar or inbox, or add a date to a table.');
  });

  it('asks which slot the person is on when the stored rows cannot tell', async () => {
    const fixture = fullFixture();
    fixture.entries = { Reading: [] };
    const text = (await buildMorningBriefForUser({ pool: fakePool(fixture), workspace: WORKSPACE, owner: OWNER, now: NOW })).text;
    expect(text).toContain('• Shelf cycle: which slot are you on?');
  });
});

describe('time zone: passed in, not overwritten', () => {
  it('uses a zone passed for one brief and leaves the stored zone alone', async () => {
    const pool = fakePool(fullFixture());
    const brief = await buildMorningBriefForUser({ pool, workspace: WORKSPACE, owner: OWNER, now: NOW, timeZone: 'America/New_York' });
    // 02:10 UTC is still the evening of 2026-03-09 in New York.
    expect(brief.date).toBe('2026-03-09');
    expect((await readDailyRhythm(pool, WORKSPACE, OWNER)).timeZone).toBe('Asia/Kolkata');
  });

  it('ignores a zone that is not valid and uses the stored one', async () => {
    const brief = await buildMorningBriefForUser({ pool: fakePool(fullFixture()), workspace: WORKSPACE, owner: OWNER, now: NOW, timeZone: 'Nowhere/Land' });
    expect(brief.date).toBe('2026-03-10');
  });

  it('does not write a default zone back when the person has not chosen one', async () => {
    const pool = fakePool({ profile: {} });
    await updateDailyRhythm(pool, WORKSPACE, OWNER, { morningTime: '08:00' });
    const stored = (pool.state.profile?.dailyRhythmByUser as Record<string, Record<string, unknown>>)[OWNER]!;
    expect(stored).toMatchObject({ morningTime: '08:00' });
    expect(stored).not.toHaveProperty('timeZone');
  });

  it('keeps a zone the person chose when a later change does not name one', async () => {
    const pool = fakePool({ profile: {} });
    await updateDailyRhythm(pool, WORKSPACE, OWNER, { timeZone: 'America/New_York' });
    await updateDailyRhythm(pool, WORKSPACE, OWNER, { morningTime: '08:00' });
    expect((await readDailyRhythm(pool, WORKSPACE, OWNER)).timeZone).toBe('America/New_York');
  });

  it('uses the same zone rule for the evening brief', async () => {
    const brief = await buildEveningBriefForUser({ pool: fakePool(fullFixture()), workspace: WORKSPACE, owner: OWNER, now: NOW, timeZone: 'America/New_York' });
    expect(brief.date).toBe('2026-03-09');
  });
});

describe('today home', () => {
  it('returns one payload with the agreed keys, for Web, Telegram and the Mini App', async () => {
    const home = await buildTodayHomeForUser(fakePool(fullFixture()), { workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(Object.keys(home).sort()).toEqual(['calendar', 'date', 'goals', 'quickRepeatChips', 'routines', 'staleTrackers', 'watchdog']);
    expect(home.date).toBe('2026-03-10');
    expect(home.calendar).toEqual({ enabled: false, events: [], freeSlots: [] });
    expect(home.watchdog).toEqual([]);
  });

  it('gives the next routine slot with its items, and the last values logged for each', async () => {
    const home = await buildTodayHomeForUser(fakePool(fullFixture()), { workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(home.routines).toHaveLength(1);
    const [today] = home.routines;
    expect(today).toMatchObject({ routineId: 'cycle-1', name: 'Shelf cycle', ask: null });
    expect(today!.slot).toMatchObject({ dayIndex: 1, title: 'B', isBlank: false });
    expect(today!.slot!.items).toEqual([expect.objectContaining({ name: 'desk', last: null })]);
  });

  it('lists the active goal with its target in words, and the tables not logged recently', async () => {
    const home = await buildTodayHomeForUser(fakePool(fullFixture()), { workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(home.goals).toEqual([expect.objectContaining({ tableName: 'Reading', label: 'Pages', target: 'at least 20 pages per week' })]);
    expect(home.staleTrackers).toEqual([expect.objectContaining({ trackerName: 'Reading', lastDay: '2026-03-05', daysAgo: 5 })]);
  });

  it('drops a goal whose end date has passed', async () => {
    const fixture = fullFixture();
    fixture.goals = [{ ...goalRow, period: 'until-date', end_date: '2026-03-01' }];
    const home = await buildTodayHomeForUser(fakePool(fixture), { workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(home.goals).toEqual([]);
  });

  it('gives a "Repeat last" chip per recently active table, newest first, from the newest row only', async () => {
    const home = await buildTodayHomeForUser(fakePool(fullFixture()), { workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(home.quickRepeatChips).toEqual([
      { trackerId: GARDEN, trackerName: 'Garden', label: 'Repeat last: 12 stems, north bed', lastDay: '2026-03-09', lastValues: { stems: 12, bed: 'north bed' } },
      { trackerId: READING, trackerName: 'Reading', label: 'Repeat last: 8 pages, top shelf', lastDay: '2026-03-05', lastValues: { pages: 8, shelf: 'top shelf' } }
    ]);
  });

  it('gives at most six chips and no chip for a table with nothing but its date', async () => {
    const extra = Array.from({ length: 7 }, (_, index) => {
      const id = `d000000${index}-0000-4000-8000-000000000000`;
      return { id, name: `Table ${index}`, fields: gardenFields, day: `2026-03-0${index + 1}` };
    });
    const fixture: Fixture = {
      contracts: [...extra.map(item => contract(item.id, item.name, item.fields)), contract('e5555555-5555-4555-8555-555555555555', 'Empty', gardenFields)],
      entries: Object.fromEntries([
        ...extra.map((item, index) => [item.name, [entry(`x-${index}`, item.day, { stems: index + 1, bed: 'bed' })]]),
        ['Empty', [entry('empty', '2026-03-09', {})]]
      ])
    };
    const chips = await readQuickRepeatChips(fakePool(fixture), WORKSPACE, OWNER);
    expect(chips).toHaveLength(6);
    expect(chips.map(chip => chip.trackerName)).not.toContain('Empty');
    expect(chips[0]!.trackerName).toBe('Table 6');
  });

  it('summarizes a row with its units and leaves out empty values', () => {
    const shaped = { name: 'Reading', timeField: 'on_date', fields: readingFields } as never;
    expect(summarizeRow(shaped, { on_date: '2026-03-05', pages: 8, shelf: '' })).toBe('8 pages');
  });
});

describe('quick repeat: one tap writes one row for today', () => {
  it('writes a row for today with the tapped values and the stored zone, with no model or web call', async () => {
    const pool = fakePool(fullFixture());
    const saved = await quickRepeatLast(pool, {
      workspace: WORKSPACE, owner: OWNER, trackerName: 'garden', values: { stems: 12, bed: 'north bed' }, now: NOW
    });
    expect(saved).toMatchObject({ ok: true, trackerId: GARDEN, trackerName: 'Garden' });
    expect(pool.state.inserts).toHaveLength(1);
    const values = JSON.parse(String(pool.state.inserts[0]![8]));
    expect(values).toMatchObject({ on_date: '2026-03-10', stems: 12, bed: 'north bed' });
  });

  it('refuses a table that does not exist', async () => {
    await expect(quickRepeatLast(fakePool(fullFixture()), { workspace: WORKSPACE, owner: OWNER, trackerName: 'Nope', values: { stems: 1 }, now: NOW }))
      .rejects.toThrow(/No table named "Nope"/);
  });

  it('refuses an empty row', async () => {
    await expect(quickRepeatLast(fakePool(fullFixture()), { workspace: WORKSPACE, owner: OWNER, trackerName: 'Garden', values: { on_date: '2026-03-01' }, now: NOW }))
      .rejects.toThrow(/Nothing to repeat/);
  });
});

describe('session runner: today\'s routine slot', () => {
  it('gives the linked routine\'s next slot, with items and last values, for the table it links to', async () => {
    const { active } = await buildSessionRunnerState(fakePool(fullFixture()), WORKSPACE, OWNER, 'Reading', '2026-03-10');
    expect(active?.routineSlot).toMatchObject({ routineId: 'cycle-1', routineName: 'Shelf cycle', dayIndex: 1, title: 'B', summary: 'second slot', isBlank: false });
    expect(active?.routineSlot?.items).toEqual([expect.objectContaining({ name: 'desk', last: null })]);
  });

  it('gives no routine slot for a table no routine links to', async () => {
    const { active } = await buildSessionRunnerState(fakePool(fullFixture()), WORKSPACE, OWNER, 'Garden', '2026-03-10');
    expect(active?.tableName).toBe('Garden');
    expect(active?.routineSlot).toBeNull();
  });

  it('gives no routine slot when the position in the cycle cannot be found', async () => {
    const fixture = fullFixture();
    fixture.entries = { Reading: [] };
    const { active } = await buildSessionRunnerState(fakePool(fixture), WORKSPACE, OWNER, 'Reading', '2026-03-10');
    expect(active?.routineSlot).toBeNull();
  });
});

describe('Telegram HTML: stored names are escaped; the plain text keeps them as typed', () => {
  it('escapes a routine name in the html, and leaves the text as written', async () => {
    const fixture = fullFixture();
    const named = { ...routine, name: 'Shelf <i>&</i> cycle' };
    fixture.profile = { ...profileWithRoutine, routinesByUser: { [OWNER]: [named] } };
    const brief = await buildMorningBriefForUser({ pool: fakePool(fixture), workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(brief.html).toContain('• Shelf &lt;i&gt;&amp;&lt;/i&gt; cycle: next B · 1 item');
    expect(brief.html).not.toContain('<i>');
    expect(brief.text).toContain('• Shelf <i>&</i> cycle: next B · 1 item');
  });

  it('bolds the heading words in the html, with the emoji outside the tag', async () => {
    const brief = await buildMorningBriefForUser({ pool: fakePool(fullFixture()), workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(brief.html.startsWith('☀️ <b>Good morning</b> · Tue 10 Mar')).toBe(true);
    expect(brief.html).toContain('🔁 <b>Next up</b>\n• Shelf cycle');
    expect(brief.html).toContain('🎯 <b>Goals</b>');
    expect(brief.text).not.toContain('<b>');
  });

  it('offers Mute today on every morning brief, and Next routine when a routine was listed', async () => {
    const brief = await buildMorningBriefForUser({ pool: fakePool(fullFixture()), workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(brief.actions).toEqual([{ kind: 'next_routine', label: 'Next routine' }, { kind: 'mute_today', label: 'Mute today' }]);
  });
});

describe('evening: still open reminders, read from what was sent today', () => {
  // Outbox rows as stored. The fake does not filter by day: the day window is checked through the query parameters.
  const outboxRow = (id: string, reminder: string, scheduled: string, status: string, at: string) => ({
    id, reminder_id: reminder, title: `Title ${id}`, scheduled_for: scheduled, status, created_at: new Date(at)
  });
  function outboxPool(rows: Array<Record<string, unknown>>) {
    const inner = fakePool();
    const calls: unknown[][] = [];
    return {
      calls,
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM notification_outbox')) { calls.push(params); return { rows }; }
        return inner.query(sql, params);
      }
    } as unknown as Pool;
  }

  it('lists the reminders that went out today and are not done or dismissed, by due time', async () => {
    const pool = outboxPool([
      outboxRow('o1', 'R-water', '18:00', 'delivered', '2026-03-10T12:30:00Z'),
      outboxRow('o2', 'R-log', '09:00', 'acted', '2026-03-10T03:30:00Z'),
      outboxRow('o3', 'R-stretch', '07:30', 'pending', '2026-03-10T02:00:00Z'),
      outboxRow('o4', 'R-dismissed', '11:00', 'dismissed', '2026-03-10T05:30:00Z')
    ]);
    expect(await listOpenRemindersForDay(pool, WORKSPACE, OWNER, '2026-03-10', 'Asia/Kolkata')).toEqual([
      { id: 'o3', title: 'Title o3', dueTime: '07:30' },
      { id: 'o1', title: 'Title o1', dueTime: '18:00' }
    ]);
  });

  it('reads only the local day: from local midnight to the next local midnight', async () => {
    const seen: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM notification_outbox')) seen.push(params);
        return { rows: [] };
      }
    } as unknown as Pool;
    await listOpenRemindersForDay(pool, WORKSPACE, OWNER, '2026-03-10', 'Asia/Kolkata');
    // Kolkata is UTC+5:30, so local midnight on 2026-03-10 is 18:30 UTC on 2026-03-09.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual([WORKSPACE, OWNER, '2026-03-09T18:30:00.000Z', '2026-03-10T18:30:00.000Z']);
  });

  it('keeps an open later repeat when an earlier repeat of the same reminder was acted on', async () => {
    const pool = outboxPool([
      outboxRow('early', 'R-drink', '09:00', 'acted', '2026-03-10T03:30:00Z'),
      outboxRow('late', 'R-drink', '14:00', 'delivered', '2026-03-10T08:30:00Z')
    ]);
    expect(await listOpenRemindersForDay(pool, WORKSPACE, OWNER, '2026-03-10', 'Asia/Kolkata')).toEqual([
      { id: 'late', title: 'Title late', dueTime: '14:00' }
    ]);
  });

  it('gives an empty list when nothing was sent today', async () => {
    expect(await listOpenRemindersForDay(outboxPool([]), WORKSPACE, OWNER, '2026-03-10', 'Asia/Kolkata')).toEqual([]);
  });
});

describe('the automatic end-of-day card is left to the Evening wrap only when all five hold', () => {
  const all = { enabled: true, explicit: true, linkedMessaging: true, goalsMuted: false, skippedToday: false };

  it('is suppressed when all five hold', () => {
    expect(automaticEodCardSuppressed(all)).toBe(true);
  });
  it('is not suppressed for a web-only user (no messaging channel linked)', () => {
    expect(automaticEodCardSuppressed({ ...all, linkedMessaging: false })).toBe(false);
  });
  it('is not suppressed for the implicit default (rhythm never saved)', () => {
    expect(automaticEodCardSuppressed({ ...all, explicit: false })).toBe(false);
  });
  it('is not suppressed when the goals section is muted', () => {
    expect(automaticEodCardSuppressed({ ...all, goalsMuted: true })).toBe(false);
  });
  it('is not suppressed when the wrap is skipped today', () => {
    expect(automaticEodCardSuppressed({ ...all, skippedToday: true })).toBe(false);
  });
  it('is not suppressed when the rhythm is off, and a missing config sends the card', () => {
    expect(automaticEodCardSuppressed({ ...all, enabled: false })).toBe(false);
    expect(automaticEodCardSuppressed(null)).toBe(false);
    expect(automaticEodCardSuppressed(undefined)).toBe(false);
  });

  /**
   * A pool for one owner whose only scheduled work is the evening window. Records every query.
   * `messaging` controls whether the owner's notification preferences have a messaging channel linked.
   */
  function ownerPool(profile: Record<string, unknown>, messaging = true) {
    const inner = fakePool({ profile });
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      calls,
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('DISTINCT workspace, owner')) return { rows: [{ workspace: WORKSPACE, owner: OWNER }] };
        if (sql.includes('FROM notification_preferences')) {
          return { rows: [{ preferred_channels: messaging ? ['messaging'] : ['web'], time_zone: 'Asia/Kolkata' }] };
        }
        return inner.query(sql, params);
      }
    };
    return pool as unknown as Pool & { calls: typeof calls };
  }
  // 21:10 on 2026-03-10 in Asia/Kolkata: inside the default evening window (21:00 to 22:00).
  const EVENING = new Date('2026-03-10T15:40:00Z');
  const fetchImpl = (async () => ({ ok: true, json: async () => ({}) })) as unknown as typeof fetch;
  const eodClaims = (pool: { calls: Array<{ sql: string; params: unknown[] }> }) =>
    pool.calls.filter(c => c.sql.includes('scheduled_digest_ledger') && c.params[2] === 'eod_summary|2026-03-10');

  it('does not send the automatic card when the rhythm is on', async () => {
    const pool = ownerPool({ dailyRhythmByUser: { [OWNER]: { enabled: true, timeZone: 'Asia/Kolkata' } } });
    await runScheduledDigestsAndWatchdog(pool, EVENING, fetchImpl);
    expect(eodClaims(pool)).toHaveLength(0);
  });

  it('still tries the automatic card when the rhythm is off (control)', async () => {
    const pool = ownerPool({ dailyRhythmByUser: { [OWNER]: { enabled: false, timeZone: 'Asia/Kolkata' } } });
    await runScheduledDigestsAndWatchdog(pool, EVENING, fetchImpl);
    expect(eodClaims(pool)).toHaveLength(1);
  });

  it('still sends the card for a web-only user with the rhythm on', async () => {
    const pool = ownerPool({ dailyRhythmByUser: { [OWNER]: { enabled: true, timeZone: 'Asia/Kolkata' } } }, false);
    await runScheduledDigestsAndWatchdog(pool, EVENING, fetchImpl);
    expect(eodClaims(pool)).toHaveLength(1);
  });

  it('still sends the card for the implicit default (rhythm never saved)', async () => {
    const pool = ownerPool({});
    await runScheduledDigestsAndWatchdog(pool, EVENING, fetchImpl);
    expect(eodClaims(pool)).toHaveLength(1);
  });
});

describe('the evening wrap is read-only', () => {
  it('writes nothing to the rows it reads', async () => {
    const pool = fakePool(fullFixture());
    await buildEveningBriefForUser({ pool, workspace: WORKSPACE, owner: OWNER, now: NOW });
    expect(pool.state.inserts).toHaveLength(0);
  });
});
