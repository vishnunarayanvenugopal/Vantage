import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DAILY_SECTIONS, DEFAULT_DAILY_RHYTHM, dueBriefKind, formatDayHeading, goalStatusMark, normalizeDailyRhythm, shouldTriggerBrief,
  type DailyRhythmConfig
} from '../apps/health-web/src/daily-rhythm.js';
import {
  BRIEF_CALLBACK_MAX_BYTES, briefKeyboard, briefSendKey, createSentBriefLedger, deliverBriefOnce
// @ts-expect-error -- untyped JS adapter module
} from '../tooling/telegram-adapter/miniapp.mjs';

const repo = join(import.meta.dirname, '..');

const base: DailyRhythmConfig = { ...DEFAULT_DAILY_RHYTHM };
// 07:30 in Asia/Kolkata is 02:00 UTC.
const at = (iso: string) => new Date(iso);

describe('shouldTriggerBrief', () => {
  it('fires inside the window and not outside it', () => {
    expect(shouldTriggerBrief(base, at('2026-03-10T02:00:00Z'), 'morning')).toBe(true);
    expect(shouldTriggerBrief(base, at('2026-03-10T02:59:00Z'), 'morning')).toBe(true);
    expect(shouldTriggerBrief(base, at('2026-03-10T01:59:00Z'), 'morning')).toBe(false);
    expect(shouldTriggerBrief(base, at('2026-03-10T03:00:00Z'), 'morning')).toBe(false);
  });
  it('uses the configured time zone', () => {
    const ny = { ...base, timeZone: 'America/New_York' };
    // 07:30 New York in March (EDT) is 11:30 UTC.
    expect(shouldTriggerBrief(ny, at('2026-03-10T11:40:00Z'), 'morning')).toBe(true);
    expect(shouldTriggerBrief(ny, at('2026-03-10T02:10:00Z'), 'morning')).toBe(false);
  });
  it('handles the evening window', () => {
    expect(shouldTriggerBrief(base, at('2026-03-10T16:00:00Z'), 'evening')).toBe(true); // 21:30 IST
    expect(shouldTriggerBrief(base, at('2026-03-10T16:00:00Z'), 'morning')).toBe(false);
  });
  it('sends at most once per local day', () => {
    const sent = { ...base, lastMorningDate: '2026-03-10' };
    expect(shouldTriggerBrief(sent, at('2026-03-10T02:10:00Z'), 'morning')).toBe(false);
    expect(shouldTriggerBrief(sent, at('2026-03-11T02:10:00Z'), 'morning')).toBe(true);
    expect(shouldTriggerBrief({ ...base, lastMorningDate: '2026-03-10' }, at('2026-03-10T16:00:00Z'), 'evening')).toBe(true);
  });
  it('uses the local date, not the UTC date, for dedupe', () => {
    // 2026-03-10 21:40 IST is still 2026-03-10 locally.
    expect(shouldTriggerBrief({ ...base, lastEveningDate: '2026-03-10' }, at('2026-03-10T16:10:00Z'), 'evening')).toBe(false);
  });
  it('never fires when disabled', () => {
    expect(shouldTriggerBrief({ ...base, enabled: false }, at('2026-03-10T02:10:00Z'), 'morning')).toBe(false);
    expect(dueBriefKind({ ...base, enabled: false }, at('2026-03-10T02:10:00Z'))).toBeNull();
  });
  it('dueBriefKind picks the matching kind', () => {
    expect(dueBriefKind(base, at('2026-03-10T02:10:00Z'))).toBe('morning');
    expect(dueBriefKind(base, at('2026-03-10T16:10:00Z'))).toBe('evening');
    expect(dueBriefKind(base, at('2026-03-10T08:00:00Z'))).toBeNull();
  });
});

describe('normalizeDailyRhythm', () => {
  it('fills defaults and rejects bad values', () => {
    expect(normalizeDailyRhythm(undefined)).toEqual(DEFAULT_DAILY_RHYTHM);
    expect(normalizeDailyRhythm({ morningTime: '25:00', timeZone: 'Nowhere/Land', lastMorningDate: 'x' })).toEqual(DEFAULT_DAILY_RHYTHM);
    expect(normalizeDailyRhythm({ enabled: false, eveningTime: '20:00', lastEveningDate: '2026-03-10' })).toMatchObject({ enabled: false, eveningTime: '20:00', lastEveningDate: '2026-03-10' });
  });
});

describe('formatDayHeading: a weekday, a day and a month, never the raw date', () => {
  it('writes the day in words, in the zone given', () => {
    expect(formatDayHeading('2026-01-01', 'Asia/Kolkata')).toBe('Thu 1 Jan');
    expect(formatDayHeading('2026-03-10', 'Asia/Kolkata')).toBe('Tue 10 Mar');
  });
  it('never returns the ISO date', () => {
    expect(formatDayHeading('2026-03-10', 'Asia/Kolkata')).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
  it('falls back to UTC for a zone that is not valid', () => {
    expect(formatDayHeading('2026-01-01', 'Nowhere/Land')).toBe('Thu 1 Jan');
  });
  it('gives nothing for a value that is not a day', () => {
    expect(formatDayHeading('10/03/2026', 'Asia/Kolkata')).toBe('');
  });
});

describe('goalStatusMark: the mark and the short summary, from the stored comparator', () => {
  it('at least: short by the gap, or reached', () => {
    expect(goalStatusMark({ comparator: 'at-least', target: 20, actual: 12, unit: 'pages' })).toEqual({ mark: '↓', summary: '8 pages to go' });
    expect(goalStatusMark({ comparator: 'at-least', target: 20, actual: 20 })).toEqual({ mark: '✓', summary: 'target reached' });
    expect(goalStatusMark({ comparator: 'at-least', target: 20, actual: 25 })).toEqual({ mark: '✓', summary: 'target reached' });
  });
  it('at most: over the limit by the excess, or within it', () => {
    expect(goalStatusMark({ comparator: 'at-most', target: 20, actual: 23 })).toEqual({ mark: '↑', summary: 'over by 3' });
    expect(goalStatusMark({ comparator: 'at-most', target: 20, actual: 15 })).toEqual({ mark: '✓', summary: 'within limit' });
  });
  it('between: short of the low end, over the high end, or in range', () => {
    const range = { comparator: 'between', target: 20, targetHigh: 30 };
    expect(goalStatusMark({ ...range, actual: 12 })).toEqual({ mark: '↓', summary: '8 to go' });
    expect(goalStatusMark({ ...range, actual: 35 })).toEqual({ mark: '↑', summary: 'over by 5' });
    expect(goalStatusMark({ ...range, actual: 25 })).toEqual({ mark: '✓', summary: 'in range' });
  });
  it('rounds a gap up, so a short goal is never shown as zero to go', () => {
    expect(goalStatusMark({ comparator: 'at-least', target: 20, actual: 19.96 }).summary).toBe('0.1 to go');
  });
  it('adds the plateau note when the goal has stalled', () => {
    expect(goalStatusMark({ comparator: 'at-least', target: 20, actual: 12, unit: 'pages', plateau: true }))
      .toEqual({ mark: '↓', summary: '8 pages to go · Progress has stalled' });
  });
  it('gives a dot when there is no value yet, or the comparator is not one it knows', () => {
    expect(goalStatusMark({ comparator: 'at-least', target: 20, actual: null })).toEqual({ mark: '·', summary: 'No value yet' });
    expect(goalStatusMark({ comparator: 'sometime', target: 20, actual: 3 }).mark).toBe('·');
  });
});

describe('the section names are one list in three places', () => {
  it('the Web UI offers exactly the sections the server accepts', () => {
    const source = readFileSync(join(repo, 'apps/health-web/public/connected-accounts.js'), 'utf8');
    const block = source.slice(source.indexOf('const RHYTHM_SECTIONS = ['), source.indexOf('];', source.indexOf('const RHYTHM_SECTIONS = [')));
    const keys = [...block.matchAll(/\['([a-z]+)',/g)].map(m => m[1]);
    expect([...keys].sort()).toEqual([...DAILY_SECTIONS].sort());
  });
  it('the server validates the names with the same list', () => {
    const server = readFileSync(join(repo, 'apps/health-web/src/server.ts'), 'utf8');
    expect(server).toContain('mutedSections: z.array(z.enum(DAILY_SECTIONS))');
  });
});

describe('brief delivery: one chat gets one brief per kind and day', () => {
  it('sends the first owner\'s brief, and marks the second owner sent without a second message', async () => {
    const ledger = createSentBriefLedger();
    const send = async () => ({ ok: true });
    const sentOut: string[] = [];
    const recorded: string[] = [];
    const deliver = (owner: string) => deliverBriefOnce({
      ledger, chatId: 555, kind: 'morning', date: '2026-03-10',
      send: async () => { sentOut.push(owner); return send(); },
      recordSent: async () => { recorded.push(owner); }
    });
    expect(await deliver('first')).toBe('sent');
    expect(await deliver('second')).toBe('duplicate');
    expect(sentOut).toEqual(['first']);
    expect(recorded).toEqual(['first', 'second']);
  });

  it('keys by chat, kind and day: another kind or day is a new brief', async () => {
    const ledger = createSentBriefLedger();
    ledger.mark(briefSendKey(555, 'morning', '2026-03-10'));
    expect(ledger.has(briefSendKey(555, 'evening', '2026-03-10'))).toBe(false);
    expect(ledger.has(briefSendKey(555, 'morning', '2026-03-11'))).toBe(false);
    expect(ledger.has(briefSendKey(666, 'morning', '2026-03-10'))).toBe(false);
    expect(briefSendKey(555, 'morning', '2026-03-10')).toBe('555|morning|2026-03-10');
  });

  it('a failed send is not recorded, so the next pass tries again', async () => {
    const ledger = createSentBriefLedger();
    const outcome = await deliverBriefOnce({ ledger, chatId: 1, kind: 'evening', date: '2026-03-10', send: async () => null, recordSent: async () => {} });
    expect(outcome).toBe('failed');
    expect(ledger.size).toBe(0);
  });

  it('drops keys older than its time to live on a sweep', () => {
    const ledger = createSentBriefLedger({ ttlMs: 1000 });
    ledger.mark('old', 0);
    ledger.mark('new', 900);
    ledger.sweep(1500);
    expect(ledger.has('old')).toBe(false);
    expect(ledger.has('new')).toBe(true);
  });
});

describe('brief buttons', () => {
  const everything = [
    { kind: 'review_email', label: 'Review emails', count: 3 },
    { kind: 'next_routine', label: 'Next routine' },
    { kind: 'full_card', label: 'Full card' },
    { kind: 'mute_today', label: 'Mute today' }
  ];
  const all = (kb: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }) => kb.inline_keyboard.flat();

  it('shows the review count, and the routine, card and quiet buttons the brief offers', () => {
    const buttons = all(briefKeyboard(everything));
    expect(buttons.map(b => b.callback_data)).toEqual(['em:open', 'briefnext:routine', 'ui:eod_card', 'briefquiet:today', 'briefquiet:skip', 'briefquiet:off']);
    expect(buttons[0]!.text).toBe('📬 Review emails (3)');
  });

  it('keeps Skip Tomorrow and Pause Briefs even when the brief offers nothing else', () => {
    expect(all(briefKeyboard([])).map(b => b.callback_data)).toEqual(['briefquiet:skip', 'briefquiet:off']);
  });

  it('never sends a button without a review action', () => {
    expect(all(briefKeyboard([{ kind: 'mute_today', label: 'Mute today' }])).map(b => b.callback_data)).not.toContain('em:open');
  });

  it('keeps every callback_data within the Telegram limit, for every section name too', () => {
    for (const b of all(briefKeyboard(everything))) expect(Buffer.byteLength(b.callback_data, 'utf8')).toBeLessThanOrEqual(BRIEF_CALLBACK_MAX_BYTES);
    for (const name of DAILY_SECTIONS) {
      expect(Buffer.byteLength(`briefquiet:sec:${name}`, 'utf8')).toBeLessThanOrEqual(BRIEF_CALLBACK_MAX_BYTES);
    }
  });
});
