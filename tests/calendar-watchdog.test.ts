import { describe, expect, it } from 'vitest';
import { computeFreeSlots, normalizeIcsUrl, parseIcsEvents, sanitizeSource, toPublicSource, sortEvents } from '../apps/health-web/src/calendar-sync.js';
import { createOAuthState, encryptSecret, verifyOAuthState } from '../apps/health-web/src/drive-oauth.js';
import { scanExpiries, urgencyFor, type WatchTable } from '../apps/health-web/src/expiry-watchdog.js';
import type { DocumentArchive } from '../apps/health-web/src/drive-vault.js';

process.env.VANTAGE_TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);

const ICS = [
  'BEGIN:VCALENDAR',
  'BEGIN:VEVENT',
  'SUMMARY:Planning\\, weekly',
  'DTSTART:20261226T090000Z',
  'DTEND:20261226T100000Z',
  'LOCATION:Room 4',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:Long title that is',
  '  folded here',
  'DTSTART;TZID=Asia/Kolkata:20261226T150000',
  'DTEND;TZID=Asia/Kolkata:20261226T153000',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:Day off',
  'DTSTART;VALUE=DATE:20261226',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:Other day',
  'DTSTART:20270101T090000Z',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

const win = { fromMs: Date.parse('2026-12-25T18:30:00Z'), toMs: Date.parse('2026-12-26T18:30:00Z'), timeZone: 'Asia/Kolkata' };

describe('ICS parsing', () => {
  it('reads SUMMARY, DTSTART, DTEND, LOCATION, folding, TZID and all-day', () => {
    const events = parseIcsEvents(ICS, win);
    expect(events.map(e => e.title)).toEqual(['Planning, weekly', 'Long title that is folded here', 'Day off']);
    expect(events[0]).toMatchObject({ startMs: Date.parse('2026-12-26T09:00:00Z'), endMs: Date.parse('2026-12-26T10:00:00Z'), location: 'Room 4', allDay: false });
    expect(events[1]!.startMs).toBe(Date.parse('2026-12-26T09:30:00Z'));
    expect(events[2]!.allDay).toBe(true);
  });

  it('expands a weekly rule inside the window', () => {
    const text = 'BEGIN:VEVENT\nSUMMARY:Standup\nDTSTART:20261201T040000Z\nDTEND:20261201T041500Z\nRRULE:FREQ=WEEKLY;BYDAY=TU,SA\nEND:VEVENT';
    const events = parseIcsEvents(text, win);
    expect(events).toHaveLength(1); // 2026-12-26 is a Saturday
    expect(events[0]!.startMs).toBe(Date.parse('2026-12-26T04:00:00Z'));
  });

  it('finds free gaps between timed events', () => {
    const events = sortEvents(parseIcsEvents(ICS, win).filter(e => !e.allDay).map(e => ({ title: e.title, start: new Date(e.startMs).toISOString(), end: new Date(e.endMs).toISOString(), allDay: e.allDay, source: 'Work' })), 'UTC');
    const slots = computeFreeSlots(events.filter(e => !e.allDay), { day: '2026-12-26', timeZone: 'UTC', startHour: 8, endHour: 12 });
    expect(slots.map(s => [s.start.slice(11, 16), s.end.slice(11, 16)])).toEqual([['08:00', '09:00'], ['10:00', '12:00']]);
  });
});

describe('secrets stay private', () => {
  it('redacts tokens and feed addresses in public output', () => {
    const google = sanitizeSource({ id: 'a1', label: 'Personal', type: 'google_oauth', googleEmail: 'x@example.com', encryptedRefreshToken: encryptSecret('refresh-secret'), enabled: true, connectedAt: 'now' })!;
    const ics = sanitizeSource({ id: 'b1', label: 'Work', type: 'ics_url', encryptedUrl: encryptSecret('https://example.com/private.ics'), enabled: true, connectedAt: 'now' })!;
    const text = JSON.stringify([toPublicSource(google), toPublicSource(ics)]);
    expect(text).not.toMatch(/encrypted|refresh-secret|private\.ics/);
    expect(text).toContain('x@example.com');
  });

  it('accepts only public https feeds and turns webcal into https', () => {
    expect(normalizeIcsUrl('webcal://example.com/a.ics')).toBe('https://example.com/a.ics');
    expect(() => normalizeIcsUrl('http://example.com/a.ics')).toThrow();
    expect(() => normalizeIcsUrl('https://192.168.1.4/a.ics')).toThrow();
    expect(() => normalizeIcsUrl('https://localhost/a.ics')).toThrow();
  });

  it('carries the label through the signed state', () => {
    const state = createOAuthState({ workspaceId: 'w', owner: 'o', exp: Date.now() + 60_000, label: 'Work' });
    expect(verifyOAuthState(state)?.label).toBe('Work');
    expect(verifyOAuthState(`${state}x`)).toBeNull();
  });
});

describe('expiry watchdog', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 11, 26 + n)).toISOString().slice(0, 10);
  const table: WatchTable = {
    name: 'Shelf',
    timeField: 'on_date',
    fields: [{ name: 'on_date', type: 'date' }, { name: 'item', type: 'text' }, { name: 'renew_by', label: 'Renew by', type: 'date' }, { name: 'seen', type: 'date' }],
    rows: [
      { id: 'r1', values: { on_date: day(-9), item: 'Alpha', renew_by: day(-3), seen: day(-40) } },
      { id: 'r2', values: { on_date: day(-9), item: 'Beta', renew_by: day(1) } },
      { id: 'r3', values: { on_date: day(-9), item: 'Gamma', renew_by: day(5) } },
      { id: 'r4', values: { on_date: day(-9), item: 'Delta', renew_by: day(20), seen: day(9) } },
      { id: 'r5', values: { on_date: day(-9), item: 'Far', renew_by: day(90) } }
    ]
  };
  const doc = { archiveId: 'd1', name: 'Gamma file.pdf', webViewLink: 'https://example.com/f', tags: ['gamma'], category: '', notes: '', folderPath: '', remotePath: '', mimeType: 'application/pdf', documentDate: '', expiryDate: day(3) } as unknown as DocumentArchive;

  it('buckets by urgency', () => {
    expect([-1, 0, 1, 2, 7, 8, 30].map(urgencyFor)).toEqual(['overdue', 'due_1d', 'due_1d', 'due_7d', 'due_7d', 'due_30d', 'due_30d']);
  });

  it('finds rows and documents inside the window and links documents', () => {
    const { totalUpcoming, items } = scanExpiries({ tables: [table], documents: [doc] }, { today: '2026-12-26' });
    const byTitle = Object.fromEntries(items.map(i => [i.title, i]));
    expect(byTitle.Alpha!.urgency).toBe('overdue');
    expect(byTitle.Beta!.urgency).toBe('due_1d');
    expect(byTitle.Gamma!.urgency).toBe('due_7d');
    expect(byTitle.Gamma!.document?.archiveId).toBe('d1');
    expect(byTitle.Delta!.urgency).toBe('due_30d');
    expect(byTitle.Far).toBeUndefined();
    expect(byTitle['Gamma file.pdf']!.kind).toBe('document');
    // an unnamed past date column is ignored; an unnamed future one counts
    expect(items.filter(i => i.fieldName === 'seen').map(i => i.title)).toEqual(['Delta']);
    expect(totalUpcoming).toBe(items.length);
  });
});
