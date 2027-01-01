import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isAlreadyDoneReply } from '../apps/health-web/src/assistant-config.js';
import { buildEveningBriefForUser, buildMorningBriefForUser, CALENDAR_CONNECT_LINE, inboxHighlightLines } from '../apps/health-web/src/daily-rhythm.js';
import {
  classifyDigestMessages, countInbox, generateEmailDigestForUser, readEmailSync, type DigestItem, type EmailDigest
} from '../apps/health-web/src/gmail-sync.js';
import { listTrackers } from '../apps/health-web/src/trackers.js';
import { selectTrackerEntriesBetween } from '../apps/health-web/src/store-adapter.js';
import {
  alreadyLoggedToday, matchesSkipRule, normalizeSkipIfLogged, runScheduledReminders, type SkipIfLoggedRule
} from '../apps/health-web/src/reminder-notifications.js';

/*
 * Neutral fixtures: a table called Reading (on_date, pages, shelf) and a table called Garden (on_date, stems, bed).
 * Nothing here is about health or money. Gmail reads and the tracker lookups are replaced at the edge; the
 * classifier, the highlight lines and the brief text are the real code.
 */

vi.mock('../apps/health-web/src/gmail-sync.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/health-web/src/gmail-sync.js')>()),
  readEmailSync: vi.fn(),
  countInbox: vi.fn(),
  generateEmailDigestForUser: vi.fn()
}));
vi.mock('../apps/health-web/src/trackers.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/health-web/src/trackers.js')>()),
  listTrackers: vi.fn()
}));
vi.mock('../apps/health-web/src/store-adapter.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/health-web/src/store-adapter.js')>()),
  selectTrackerEntriesBetween: vi.fn()
}));

const WORKSPACE = 'personal-0123456789abcdef';
const OWNER = 'reader';
const OWN_EMAIL = 'me@example.test';
// 2026-03-10 02:10 UTC is 07:40 in Asia/Kolkata on 2026-03-10.
const MORNING = new Date('2026-03-10T02:10:00Z');
// 2026-03-10 16:10 UTC is 21:40 in Asia/Kolkata on 2026-03-10.
const EVENING = new Date('2026-03-10T16:10:00Z');

/* ---------- fakes ---------- */

type LoggedRow = { table: string; day: string; values: Record<string, unknown> };

/** Answers only the SQL these functions send. `day` is the local day the query asks for (parameter 5). */
function fakePool(opts: { logged?: LoggedRow[]; reminders?: Record<string, unknown>[]; tableMissing?: boolean } = {}) {
  const reminders = opts.reminders ?? [];
  const outbox: unknown[][] = [];
  const pool = {
    outbox,
    reminders,
    async query(sqlRaw: string, params: unknown[] = []) {
      const sql = sqlRaw.replace(/\s+/g, ' ').trim();
      if (sql.includes('FROM tracker_entries e')) {
        if (opts.tableMissing) throw new Error('relation "tracker_entries" does not exist');
        const name = String(params[2]).toLowerCase();
        const day = String(params[4]);
        const rows = (opts.logged ?? [])
          .filter(row => row.table.toLowerCase() === name && row.day === day)
          .map(row => ({ values: row.values }));
        return { rows, rowCount: rows.length };
      }
      if (sql.startsWith('SELECT 1 FROM reminder_schedules')) return { rows: [], rowCount: 0 };
      if (sql.startsWith('SELECT * FROM notification_preferences')) return { rows: [], rowCount: 0 };
      if (sql.startsWith('SELECT * FROM reminder_schedules WHERE enabled = true')) return { rows: reminders, rowCount: reminders.length };
      if (sql.startsWith('UPDATE reminder_schedules SET last_fired_date')) {
        const row = reminders.find(r => r.id === params[0]);
        if (!row || row.enabled === false) return { rows: [], rowCount: 0 };
        row.last_fired_date = params[1];
        row.occurrence_count = params[2];
        row.fired_slots = JSON.parse(String(params[3]));
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO notification_outbox')) {
        outbox.push(params);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  };
  return pool;
}

/** A pool for the brief builders. Every read returns nothing, so the optional sections stay empty. */
const emptyPool = () => ({ query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }) as unknown as Pool;

const rule = (over: Partial<SkipIfLoggedRule> = {}): SkipIfLoggedRule => ({
  tableName: 'Reading',
  matchField: 'shelf',
  matchValue: 'top',
  matchMode: 'equals',
  ...over
});

/* ---------- skip rule: pure matcher ---------- */

describe('matchesSkipRule', () => {
  it('matches an equal value whatever the case and surrounding spaces', () => {
    expect(matchesSkipRule({ shelf: '  Top ' }, rule())).toBe(true);
    expect(matchesSkipRule({ shelf: 'TOP' }, rule())).toBe(true);
  });

  it('requires the whole value for equals', () => {
    expect(matchesSkipRule({ shelf: 'top shelf' }, rule())).toBe(false);
  });

  it('matches a part of the value for contains, case-insensitively', () => {
    expect(matchesSkipRule({ shelf: 'Top shelf, east' }, rule({ matchValue: 'SHELF', matchMode: 'contains' }))).toBe(true);
    expect(matchesSkipRule({ shelf: 'Low' }, rule({ matchValue: 'top', matchMode: 'contains' }))).toBe(false);
  });

  it('never matches when the field is missing, empty, or not a plain value', () => {
    expect(matchesSkipRule({ pages: 12 }, rule())).toBe(false);
    expect(matchesSkipRule({ shelf: null }, rule())).toBe(false);
    expect(matchesSkipRule({ shelf: ['top'] }, rule())).toBe(false);
    expect(matchesSkipRule({ shelf: '' }, rule())).toBe(false);
    expect(matchesSkipRule({ shelf: 'top' }, rule({ matchValue: '   ' }))).toBe(false);
  });

  it('matches a number by its text', () => {
    expect(matchesSkipRule({ pages: 12 }, rule({ matchField: 'pages', matchValue: '12' }))).toBe(true);
  });
});

describe('normalizeSkipIfLogged', () => {
  it('reads a complete rule and treats any other value as no rule', () => {
    expect(normalizeSkipIfLogged({ tableName: 'Reading', matchField: 'shelf', matchValue: 'top', matchMode: 'contains' }))
      .toEqual({ tableName: 'Reading', matchField: 'shelf', matchValue: 'top', matchMode: 'contains' });
    expect(normalizeSkipIfLogged({ tableName: 'Reading', matchField: 'shelf', matchValue: 'top' })?.matchMode).toBe('equals');
    expect(normalizeSkipIfLogged({ tableName: 'Reading', matchField: '', matchValue: 'top' })).toBeNull();
    expect(normalizeSkipIfLogged(['Reading'])).toBeNull();
    expect(normalizeSkipIfLogged(null)).toBeNull();
  });
});

/* ---------- skip rule: lookup in stored rows ---------- */

describe('alreadyLoggedToday', () => {
  const now = new Date('2026-03-10T04:00:00Z'); // 09:30 on 2026-03-10 in Asia/Kolkata

  it('is true when a row logged today matches', async () => {
    const pool = fakePool({ logged: [{ table: 'Reading', day: '2026-03-10', values: { shelf: 'Top' } }] });
    expect(await alreadyLoggedToday(pool as unknown as Pool, WORKSPACE, OWNER, rule(), now, 'Asia/Kolkata')).toBe(true);
  });

  it('is false when nothing matching was logged today', async () => {
    const pool = fakePool({
      logged: [
        { table: 'Reading', day: '2026-03-09', values: { shelf: 'top' } },
        { table: 'Reading', day: '2026-03-10', values: { shelf: 'low' } }
      ]
    });
    expect(await alreadyLoggedToday(pool as unknown as Pool, WORKSPACE, OWNER, rule(), now, 'Asia/Kolkata')).toBe(false);
  });

  it('fails open to false when the table is missing or the query throws', async () => {
    const pool = fakePool({ tableMissing: true });
    await expect(alreadyLoggedToday(pool as unknown as Pool, WORKSPACE, OWNER, rule(), now, 'Asia/Kolkata')).resolves.toBe(false);
  });
});

/* ---------- skip rule: the scheduler ---------- */

function reminderRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'a1111111-1111-4111-8111-111111111111',
    workspace: WORKSPACE,
    owner: OWNER,
    title: 'Take the morning step',
    time_of_day: '08:00',
    times_of_day: ['08:00'],
    days_of_week: [0, 1, 2, 3, 4, 5, 6],
    recurrence_kind: 'daily',
    interval_count: 1,
    anchor_date: '2026-03-01',
    time_zone: 'Asia/Kolkata',
    enabled: true,
    fired_slots: {},
    occurrence_count: 0,
    skip_if_logged: rule(),
    created_at: new Date('2026-03-01T00:00:00Z'),
    updated_at: new Date('2026-03-01T00:00:00Z'),
    ...over
  };
}

describe('runScheduledReminders with a skip rule', () => {
  // 08:01 in Asia/Kolkata on 2026-03-10: the 08:00 slot is due.
  const due = new Date('2026-03-10T02:31:00Z');
  const fetchStub = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;

  beforeEach(() => vi.clearAllMocks());

  it('does not dispatch when a matching row is already logged today, and records the slot', async () => {
    const pool = fakePool({
      reminders: [reminderRow()],
      logged: [{ table: 'Reading', day: '2026-03-10', values: { shelf: 'top' } }]
    });
    expect(await runScheduledReminders(pool as unknown as Pool, due, fetchStub)).toBe(0);
    expect(pool.outbox).toHaveLength(0);
    expect(pool.reminders[0]!.fired_slots).toEqual({ date: '2026-03-10', slots: ['08:00'] });
  });

  it('clears a follow-up nag when the rule is already satisfied', async () => {
    const pool = fakePool({
      reminders: [reminderRow({
        nag_every_minutes: 30,
        nag_max_retries: 3,
        fired_slots: { date: '2026-03-10', slots: ['07:00'], nag: { date: '2026-03-10', slot: '07:00', count: 1, lastAt: '2026-03-10T01:00:00.000Z' } },
        skip_if_logged: rule({ matchValue: 'top' })
      })],
      logged: [{ table: 'Reading', day: '2026-03-10', values: { shelf: 'top' } }]
    });
    // 08:00 is not in the list yet, so the slot is due now and the rule is satisfied.
    await runScheduledReminders(pool as unknown as Pool, due, fetchStub);
    expect(pool.outbox).toHaveLength(0);
    expect(pool.reminders[0]!.fired_slots).toMatchObject({ slots: ['07:00', '08:00'] });
    expect((pool.reminders[0]!.fired_slots as { nag?: unknown }).nag).toBeUndefined();
  });

  it('fires as usual when nothing matching is logged today', async () => {
    const pool = fakePool({
      reminders: [reminderRow()],
      logged: [{ table: 'Reading', day: '2026-03-09', values: { shelf: 'top' } }]
    });
    expect(await runScheduledReminders(pool as unknown as Pool, due, fetchStub)).toBe(1);
    expect(pool.outbox).toHaveLength(1);
  });

  it('fires as usual when the rule names a table that does not exist', async () => {
    const pool = fakePool({ reminders: [reminderRow()], tableMissing: true });
    expect(await runScheduledReminders(pool as unknown as Pool, due, fetchStub)).toBe(1);
  });

  it('fires a reminder with no rule without looking at any table', async () => {
    const pool = fakePool({ reminders: [reminderRow({ skip_if_logged: null })], tableMissing: true });
    expect(await runScheduledReminders(pool as unknown as Pool, due, fetchStub)).toBe(1);
  });
});

/* ---------- already done ---------- */

describe('isAlreadyDoneReply', () => {
  it('recognises a short "already did" reply, with or without a full stop', () => {
    expect(isAlreadyDoneReply('already did')).toBe(true);
    expect(isAlreadyDoneReply('I already had it.')).toBe(true);
    expect(isAlreadyDoneReply('already took it!')).toBe(true);
    expect(isAlreadyDoneReply('Already done')).toBe(true);
    expect(isAlreadyDoneReply("I've already done")).toBe(true);
  });

  it('does not take a longer sentence or an undo', () => {
    expect(isAlreadyDoneReply('I already did the walk, so add a row')).toBe(false);
    expect(isAlreadyDoneReply('undo')).toBe(false);
    expect(isAlreadyDoneReply('already had lunch somewhere else')).toBe(false);
  });
});

/* ---------- inbox: needs reply, direct and bulk ---------- */

describe('inbox classification: needs reply, direct and bulk', () => {
  const msg = (id: string, labelIds: string[], headers: Record<string, string> = {}) => ({
    id,
    labelIds,
    snippet: `snip ${id}`,
    payload: {
      headers: Object.entries({ From: `sender-${id}@example.test`, Subject: `subject ${id}`, Date: 'Mon', ...headers })
        .map(([name, value]) => ({ name, value }))
    }
  });
  const classify = (messages: Array<Record<string, unknown>>, attachmentIds: string[] = []) =>
    classifyDigestMessages(messages, new Date('2026-03-10T00:00:00Z'), { ownEmail: OWN_EMAIL, attachmentIds: new Set(attachmentIds) });

  it('never asks the person to reply to their own mail', () => {
    const digest = classify([msg('own', ['INBOX', 'UNREAD'], { From: `Me <${OWN_EMAIL}>` })]);
    expect(digest.needsReplyItems).toEqual([]);
    expect(digest.directItems.map(i => i.id)).toEqual(['own']);
  });

  it('puts unread mail from someone else in needs reply', () => {
    const digest = classify([msg('u1', ['INBOX', 'UNREAD'])]);
    expect(digest.needsReplyItems.map(i => i.id)).toEqual(['u1']);
  });

  it('puts important and starred mail from others in needs reply, and never in bulk', () => {
    const digest = classify([
      msg('i1', ['INBOX', 'IMPORTANT']),
      msg('s1', ['INBOX', 'STARRED', 'CATEGORY_UPDATES'], { 'List-Unsubscribe': '<mailto:u@example.test>' })
    ]);
    expect(digest.needsReplyItems.map(i => i.id)).toEqual(['i1', 's1']);
    expect(digest.bulkItems).toEqual([]);
    expect(digest.needsReplyItems[0]).toMatchObject({ isImportant: true, isStarred: false });
    expect(digest.needsReplyItems[1]).toMatchObject({ isImportant: false, isStarred: true });
  });

  it('puts mail that carries a file in needs reply and flags it', () => {
    const digest = classify([msg('a1', ['INBOX'])], ['a1']);
    expect(digest.needsReplyItems.map(i => i.id)).toEqual(['a1']);
    expect(digest.needsReplyItems[0]!.hasAttachment).toBe(true);
  });

  it('keeps newsletters and notices in bulk, the only mail offered for archiving', () => {
    const digest = classify([
      msg('b1', ['INBOX'], { 'List-Unsubscribe': '<mailto:u@example.test>' }),
      msg('b2', ['INBOX', 'CATEGORY_PROMOTIONS']),
      msg('d1', ['INBOX'])
    ]);
    expect(digest.bulkItems.map(i => i.id)).toEqual(['b1', 'b2']);
    expect(digest.archivableMessageIds).toEqual(['b1', 'b2']);
    expect(digest.directItems.map(i => i.id)).toEqual(['d1']);
    expect(digest.totalCount).toBe(3);
  });

  it('shows the display name as the sender, or the address when there is no name', () => {
    const digest = classify([
      msg('n1', ['INBOX', 'UNREAD'], { From: 'Priya Sharma <priya@example.test>', Subject: 'Reading list for June' }),
      msg('n2', ['INBOX', 'UNREAD'], { From: 'plain@example.test' })
    ]);
    expect(digest.needsReplyItems[0]).toMatchObject({ from: 'Priya Sharma <priya@example.test>', sender: 'Priya Sharma', subject: 'Reading list for June' });
    expect(digest.needsReplyItems[1]).toMatchObject({ sender: 'plain@example.test' });
  });
});

/* ---------- inbox highlight lines ---------- */

describe('inboxHighlightLines', () => {
  const item = (id: string, over: Partial<DigestItem> = {}): DigestItem => ({
    id, from: `${id} <${id}@example.test>`, sender: `Sender ${id}`, subject: `Subject ${id}`, date: '', snippet: '',
    hasAttachment: false, isImportant: false, isStarred: false, ...over
  });
  const digest = (needsReplyItems: DigestItem[], bulkItems: DigestItem[] = []) =>
    ({ needsReplyItems, bulkItems } as Pick<EmailDigest, 'needsReplyItems' | 'bulkItems'>);

  it('shows at most five actionable lines, with markers for reply, file and star', () => {
    const lines = inboxHighlightLines(digest([
      item('a', { hasAttachment: true, isStarred: true }),
      item('b'), item('c'), item('d'), item('e'), item('f')
    ]));
    expect(lines).toEqual([
      '• ↩️ 📎 ⭐ Sender a — Subject a',
      '• ↩️ Sender b — Subject b',
      '• ↩️ Sender c — Subject c',
      '• ↩️ Sender d — Subject d',
      '• ↩️ Sender e — Subject e'
    ]);
  });

  it('adds one compact bulk line only when there is bulk mail', () => {
    expect(inboxHighlightLines(digest([item('a')], [item('x'), item('y')])).at(-1)).toBe('+ 2 bulk/updates ready to archive');
    expect(inboxHighlightLines(digest([item('a')]))).toEqual(['• ↩️ Sender a — Subject a']);
  });

  it('says so plainly when nothing needs a reply', () => {
    expect(inboxHighlightLines(digest([]))).toEqual(['• Nothing needs a reply today.']);
  });
});

/* ---------- morning and evening briefs ---------- */

describe('morning brief: counts only, and a review action only when mail needs attention', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readEmailSync).mockResolvedValue({ enabled: true, googleEmail: OWN_EMAIL, processedCount: 0, rules: [] } as never);
  });

  it('shows the inbox as counts, and never a sender or a subject', async () => {
    vi.mocked(countInbox).mockResolvedValue({ needsAttentionCount: 2, bulkCount: 2, total: 5 });
    const brief = await buildMorningBriefForUser({ pool: emptyPool(), workspace: WORKSPACE, owner: OWNER, now: MORNING });
    expect(brief.text).toContain('📬 Inbox: 2 need attention · 2 bulk');
    expect(brief.html).toContain('📬 <b>Inbox</b>: 2 need attention · 2 bulk');
    for (const name of ['Priya Sharma', 'Ravi', 'Reading list for June', 'Signed lease', 'Note to self']) {
      expect(brief.text).not.toContain(name);
    }
    expect(brief.archivableMessageIds).toEqual([]);
  });

  it('offers review only when something needs attention', async () => {
    vi.mocked(countInbox).mockResolvedValue({ needsAttentionCount: 0, bulkCount: 3, total: 3 });
    const quiet = await buildMorningBriefForUser({ pool: emptyPool(), workspace: WORKSPACE, owner: OWNER, now: MORNING });
    expect(quiet.actions.map(a => a.kind)).not.toContain('review_email');
    vi.mocked(countInbox).mockResolvedValue({ needsAttentionCount: 1, bulkCount: 0, total: 1 });
    const busy = await buildMorningBriefForUser({ pool: emptyPool(), workspace: WORKSPACE, owner: OWNER, now: MORNING });
    expect(busy.actions).toContainEqual({ kind: 'review_email', label: 'Review emails', count: 1 });
  });

  it('shows the calendar connect prompt when no calendar is connected', async () => {
    const brief = await buildMorningBriefForUser({ pool: emptyPool(), workspace: WORKSPACE, owner: OWNER, now: MORNING });
    expect(brief.text).toContain(CALENDAR_CONNECT_LINE);
    expect(CALENDAR_CONNECT_LINE).toBe("📅 Calendar: Not connected yet — send /cal connect to include today's events & free slots.");
  });

  it('leaves the calendar prompt out when the calendar section is muted', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => sql.includes('FROM personal_profile')
        ? { rows: [{ value: { dailyRhythmByUser: { [OWNER]: { mutedSections: ['calendar'] } } } }], rowCount: 1 }
        : { rows: [], rowCount: 0 })
    } as unknown as Pool;
    const brief = await buildMorningBriefForUser({ pool, workspace: WORKSPACE, owner: OWNER, now: MORNING });
    expect(brief.text).not.toContain('Calendar: Not connected yet');
  });
});

describe('evening brief: the wrap, open reminders, and the review action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listTrackers).mockResolvedValue([] as never);
    vi.mocked(readEmailSync).mockResolvedValue({ enabled: false, processedCount: 0, rules: [] } as never);
  });

  it('shows the heading and one quiet line when nothing is open, due or planned', async () => {
    const brief = await buildEveningBriefForUser({ pool: emptyPool(), workspace: WORKSPACE, owner: OWNER, now: EVENING });
    expect(brief.text).toBe('🌙 Evening wrap · Tue 10 Mar\n\nAll quiet. Nothing open, due or planned for tomorrow.');
    expect(brief.html).toBe('🌙 <b>Evening wrap</b> · Tue 10 Mar\n\nAll quiet. Nothing open, due or planned for tomorrow.');
    expect(brief.actions).toEqual([{ kind: 'full_card', label: 'Full card' }]);
  });

  it('does not list entry counts any more: the wrap shows targets', async () => {
    vi.mocked(selectTrackerEntriesBetween).mockImplementation(async (_pool, _ws, _owner, name) =>
      (name === 'Reading' ? [{}, {}] : []) as never);
    const brief = await buildEveningBriefForUser({ pool: emptyPool(), workspace: WORKSPACE, owner: OWNER, now: EVENING });
    expect(brief.text).not.toContain('Logged today');
    expect(brief.text).not.toContain('entries today');
  });

  it('counts only when mail needs attention, and then offers review', async () => {
    vi.mocked(readEmailSync).mockResolvedValue({ enabled: true, googleEmail: OWN_EMAIL, processedCount: 0, rules: [] } as never);
    vi.mocked(countInbox).mockResolvedValue({ needsAttentionCount: 0, bulkCount: 4, total: 4 });
    const quiet = await buildEveningBriefForUser({ pool: emptyPool(), workspace: WORKSPACE, owner: OWNER, now: EVENING });
    expect(quiet.text).not.toContain('📬 Inbox');
    expect(quiet.actions.map(a => a.kind)).toEqual(['full_card']);
    vi.mocked(countInbox).mockResolvedValue({ needsAttentionCount: 3, bulkCount: 0, total: 3 });
    const busy = await buildEveningBriefForUser({ pool: emptyPool(), workspace: WORKSPACE, owner: OWNER, now: EVENING });
    expect(busy.text).toContain('📬 Inbox: 3 need attention');
    expect(busy.actions).toEqual([
      { kind: 'review_email', label: 'Review emails', count: 3 },
      { kind: 'full_card', label: 'Full card' }
    ]);
  });
});
