import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { decryptSecret, encryptSecret, refreshAccessToken } from './drive-oauth.js';

/**
 * Multiple named calendar sources per person: Google accounts (OAuth, read-only) and secret ICS feed addresses.
 * Code knows an event, a start, an end and a gap. It knows no subject: the label is whatever the person typed.
 * Tokens reuse the Google client in drive-oauth.ts; only the scope and callback path differ.
 */

export const CALENDAR_OAUTH_SCOPES = 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/userinfo.email';
export const CALENDAR_CALLBACK_PATH = '/api/v1/calendar/oauth/callback';
export const MAX_CALENDAR_SOURCES = 10;
export const MAX_ICS_BYTES = 5 * 1024 * 1024;

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';

export type CalendarSource =
  | { id: string; label: string; type: 'google_oauth'; googleEmail?: string; encryptedRefreshToken: string; enabled: boolean; connectedAt: string }
  | { id: string; label: string; type: 'ics_url'; encryptedUrl: string; enabled: boolean; connectedAt: string };

/** What may leave the server. Never carries a token or a feed address. */
export type PublicCalendarSource = { id: string; label: string; type: CalendarSource['type']; googleEmail?: string; enabled: boolean; connectedAt: string };

export type CalendarEvent = {
  title: string;
  /** ISO instant, or a plain `YYYY-MM-DD` day for an all-day event. */
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  /** The label of the source the event came from. */
  source: string;
};

export type FreeSlot = { start: string; end: string; minutes: number };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '';
}

/* ---------- Stored sources ---------- */

export function sanitizeSource(raw: unknown): CalendarSource | null {
  if (!isPlainRecord(raw)) return null;
  const id = clean(raw.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
  const label = clean(raw.label, 60);
  if (!id || !label) return null;
  const enabled = raw.enabled !== false;
  const connectedAt = clean(raw.connectedAt, 40) || new Date(0).toISOString();
  if (raw.type === 'google_oauth' && typeof raw.encryptedRefreshToken === 'string' && raw.encryptedRefreshToken) {
    const googleEmail = clean(raw.googleEmail, 200);
    return { id, label, type: 'google_oauth', ...(googleEmail ? { googleEmail } : {}), encryptedRefreshToken: raw.encryptedRefreshToken, enabled, connectedAt };
  }
  if (raw.type === 'ics_url' && typeof raw.encryptedUrl === 'string' && raw.encryptedUrl) {
    return { id, label, type: 'ics_url', encryptedUrl: raw.encryptedUrl, enabled, connectedAt };
  }
  return null;
}

export function readCalendarSourcesFrom(value: unknown, owner: string): CalendarSource[] {
  const byUser = isPlainRecord(value) && isPlainRecord(value.calendarSourcesByUser) ? value.calendarSourcesByUser : {};
  const list = Array.isArray(byUser[owner]) ? byUser[owner] as unknown[] : [];
  return list.map(sanitizeSource).filter((s): s is CalendarSource => s !== null);
}

/** Drops every secret. */
export function toPublicSource(source: CalendarSource): PublicCalendarSource {
  return {
    id: source.id,
    label: source.label,
    type: source.type,
    ...(source.type === 'google_oauth' && source.googleEmail ? { googleEmail: source.googleEmail } : {}),
    enabled: source.enabled,
    connectedAt: source.connectedAt
  };
}

async function readProfile(pool: Pool, workspace: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  return isPlainRecord(rows[0]?.value) ? { ...rows[0].value } : {};
}

async function writeSources(pool: Pool, workspace: string, owner: string, update: (current: CalendarSource[]) => CalendarSource[]): Promise<CalendarSource[]> {
  const profile = await readProfile(pool, workspace);
  const next = update(readCalendarSourcesFrom(profile, owner));
  const byUser = isPlainRecord(profile.calendarSourcesByUser) ? { ...profile.calendarSourcesByUser } : {};
  byUser[owner] = next;
  profile.calendarSourcesByUser = byUser;
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(profile)]
  );
  return next;
}

export async function listCalendarSources(pool: Pool, workspace: string, owner: string): Promise<PublicCalendarSource[]> {
  return readCalendarSourcesFrom(await readProfile(pool, workspace), owner).map(toPublicSource);
}

function withRoom(list: CalendarSource[], replaceAt: number): void {
  if (replaceAt < 0 && list.length >= MAX_CALENDAR_SOURCES) throw new Error(`At most ${MAX_CALENDAR_SOURCES} calendars.`);
}

/** Connecting the same Google account (or the same label) again replaces the earlier entry. */
export async function connectGoogleCalendar(pool: Pool, workspace: string, owner: string, input: { label: string; refreshToken: string; googleEmail: string | null }): Promise<PublicCalendarSource[]> {
  const label = clean(input.label, 60) || 'Calendar';
  const encryptedRefreshToken = encryptSecret(input.refreshToken);
  const saved = await writeSources(pool, workspace, owner, current => {
    const at = current.findIndex(s => s.type === 'google_oauth' && ((input.googleEmail && s.googleEmail === input.googleEmail) || s.label.toLowerCase() === label.toLowerCase()));
    withRoom(current, at);
    const source: CalendarSource = {
      id: at >= 0 ? current[at]!.id : `cal-${randomUUID().slice(0, 8)}`,
      label,
      type: 'google_oauth',
      ...(input.googleEmail ? { googleEmail: input.googleEmail } : {}),
      encryptedRefreshToken,
      enabled: true,
      connectedAt: new Date().toISOString()
    };
    return at >= 0 ? current.map((s, i) => (i === at ? source : s)) : [...current, source];
  });
  return saved.map(toPublicSource);
}

/** Refuses anything but an https feed on a public-looking host. */
export function normalizeIcsUrl(raw: string): string {
  const text = String(raw ?? '').trim().replace(/^webcal:\/\//i, 'https://');
  let parsed: URL;
  try { parsed = new URL(text); } catch { throw new Error('That is not a valid calendar link.'); }
  if (parsed.protocol !== 'https:') throw new Error('The calendar link must start with https:// or webcal://.');
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host === '[::1]' || host.startsWith('[')) {
    throw new Error('That calendar link points to a private address.');
  }
  return parsed.toString();
}

export async function addIcsCalendar(pool: Pool, workspace: string, owner: string, input: { label: string; url: string }): Promise<PublicCalendarSource[]> {
  const label = clean(input.label, 60);
  if (!label) throw new Error('A calendar needs a label.');
  const encryptedUrl = encryptSecret(normalizeIcsUrl(input.url));
  const saved = await writeSources(pool, workspace, owner, current => {
    const at = current.findIndex(s => s.type === 'ics_url' && s.label.toLowerCase() === label.toLowerCase());
    withRoom(current, at);
    const source: CalendarSource = { id: at >= 0 ? current[at]!.id : `cal-${randomUUID().slice(0, 8)}`, label, type: 'ics_url', encryptedUrl, enabled: true, connectedAt: new Date().toISOString() };
    return at >= 0 ? current.map((s, i) => (i === at ? source : s)) : [...current, source];
  });
  return saved.map(toPublicSource);
}

export async function removeCalendarSource(pool: Pool, workspace: string, owner: string, id: string): Promise<PublicCalendarSource[]> {
  const saved = await writeSources(pool, workspace, owner, current => current.filter(s => s.id !== id));
  return saved.map(toPublicSource);
}

/* ---------- Google OAuth ---------- */

export function calendarRedirectUri(requestOrigin: string): string {
  return process.env.GOOGLE_CALENDAR_REDIRECT_URI?.trim() || `${requestOrigin.replace(/\/+$/, '')}${CALENDAR_CALLBACK_PATH}`;
}

export function buildCalendarAuthUrl(opts: { state: string; redirectUri: string; loginHint?: string }): string {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() ?? '',
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: CALENDAR_OAUTH_SCOPES,
    access_type: 'offline',
    prompt: 'consent select_account',
    state: opts.state
  });
  if (opts.loginHint) params.set('login_hint', opts.loginHint);
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

/* ---------- Time helpers ---------- */

/** Minutes the zone is ahead of UTC at the given instant. */
function zoneOffsetMinutes(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
}

/** The instant a wall-clock time has in a zone. */
export function zonedToInstant(y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const first = guess - zoneOffsetMinutes(guess, timeZone) * 60_000;
  return guess - zoneOffsetMinutes(first, timeZone) * 60_000;
}

export function localDayOf(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** The [start, end) instants of a local day. */
export function dayWindow(day: string, timeZone: string): { startMs: number; endMs: number } {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return { startMs: zonedToInstant(y, m, d, 0, 0, 0, timeZone), endMs: zonedToInstant(y, m, d + 1, 0, 0, 0, timeZone) };
}

/* ---------- ICS (RFC 5545) VEVENT parser ---------- */

type IcsLine = { name: string; params: Record<string, string>; value: string };

/** Joins folded lines and splits `NAME;PARAM=X:value`. */
function icsLines(text: string): IcsLine[] {
  const unfolded = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
  const out: IcsLine[] = [];
  for (const raw of unfolded.split('\n')) {
    let inQuote = false;
    let colon = -1;
    for (let i = 0; i < raw.length; i += 1) {
      const c = raw[i];
      if (c === '"') inQuote = !inQuote;
      else if (c === ':' && !inQuote) { colon = i; break; }
    }
    if (colon < 1) continue;
    const [name = '', ...paramParts] = raw.slice(0, colon).split(';');
    const params: Record<string, string> = {};
    for (const part of paramParts) {
      const eq = part.indexOf('=');
      if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, '');
    }
    out.push({ name: name.toUpperCase(), params, value: raw.slice(colon + 1) });
  }
  return out;
}

export function unescapeIcsText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

type IcsTime = { ms: number; allDay: boolean };

function parseIcsTime(line: IcsLine, fallbackZone: string): IcsTime | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(line.value.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (m[4] === undefined) return { ms: zonedToInstant(y, mo, d, 0, 0, 0, fallbackZone), allDay: true };
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (m[7]) return { ms: Date.UTC(y, mo - 1, d, h, mi, s), allDay: false };
  let zone = fallbackZone;
  const tzid = line.params.TZID;
  if (tzid) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: tzid }); zone = tzid; } catch { /* unknown zone name: use the fallback */ }
  }
  return { ms: zonedToInstant(y, mo, d, h, mi, s, zone), allDay: false };
}

export type ParsedIcsEvent = { title: string; startMs: number; endMs: number; allDay: boolean; location?: string };

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** Lists occurrences of a simple daily or weekly rule that start inside [fromMs, toMs). */
function expandRule(rule: string, startMs: number, fromMs: number, toMs: number, timeZone: string, excluded: Set<number>): number[] {
  const parts = Object.fromEntries(rule.split(';').map(p => p.split('=') as [string, string]));
  const freq = parts.FREQ;
  if (freq !== 'DAILY' && freq !== 'WEEKLY') return [];
  const interval = Math.max(1, Number(parts.INTERVAL ?? 1) || 1);
  const count = parts.COUNT ? Number(parts.COUNT) : Infinity;
  const until = parts.UNTIL ? parseIcsTime({ name: 'UNTIL', params: {}, value: parts.UNTIL }, timeZone)?.ms ?? Infinity : Infinity;
  const startDay = localDayOf(startMs, timeZone);
  const [y, mo, d] = startDay.split('-').map(Number) as [number, number, number];
  const startOfDay = zonedToInstant(y, mo, d, 0, 0, 0, timeZone);
  const timeOfDayMs = startMs - startOfDay;
  const startWeekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const byDay = freq === 'WEEKLY' ? (parts.BYDAY ? parts.BYDAY.split(',').map(x => WEEKDAYS.indexOf(x.slice(-2))).filter(x => x >= 0) : [startWeekday]) : [];
  const out: number[] = [];
  let produced = 0;
  for (let n = 0; n < 4000 && produced < count; n += 1) {
    const dayStart = zonedToInstant(y, mo, d + n, 0, 0, 0, timeZone);
    if (dayStart > toMs || dayStart > until) break;
    const weekday = (startWeekday + n) % 7;
    const weekIndex = Math.floor((n + startWeekday) / 7);
    const ok = freq === 'DAILY' ? n % interval === 0 : byDay.includes(weekday) && weekIndex % interval === 0;
    if (!ok) continue;
    const at = zonedToInstant(y, mo, d + n, 0, 0, 0, timeZone) + timeOfDayMs;
    produced += 1;
    if (at <= until && at >= fromMs && at < toMs && !excluded.has(at)) out.push(at);
  }
  return out;
}

/**
 * Reads VEVENT blocks. Keeps SUMMARY, DTSTART, DTEND, LOCATION.
 * Simple DAILY and WEEKLY repeat rules are expanded across [fromMs, toMs); other rules keep only the first occurrence.
 */
export function parseIcsEvents(text: string, opts: { fromMs: number; toMs: number; timeZone: string }): ParsedIcsEvent[] {
  const events: ParsedIcsEvent[] = [];
  let block: IcsLine[] | null = null;
  const finish = (lines: IcsLine[]) => {
    const find = (name: string) => lines.find(l => l.name === name);
    const startLine = find('DTSTART');
    if (!startLine) return;
    const start = parseIcsTime(startLine, opts.timeZone);
    if (!start) return;
    const endLine = find('DTEND');
    const end = endLine ? parseIcsTime(endLine, opts.timeZone) : null;
    const endMs = end && end.ms >= start.ms ? end.ms : start.allDay ? start.ms + 86_400_000 : start.ms;
    const length = endMs - start.ms;
    const title = clean(unescapeIcsText(find('SUMMARY')?.value ?? ''), 200) || '(no title)';
    const location = clean(unescapeIcsText(find('LOCATION')?.value ?? ''), 200);
    const make = (ms: number): ParsedIcsEvent => ({ title, startMs: ms, endMs: ms + length, allDay: start.allDay, ...(location ? { location } : {}) });
    const rule = find('RRULE')?.value;
    if (rule) {
      const excluded = new Set(lines.filter(l => l.name === 'EXDATE').flatMap(l => l.value.split(',').map(v => parseIcsTime({ ...l, value: v }, opts.timeZone)?.ms).filter((x): x is number => x !== undefined)));
      const hits = expandRule(rule, start.ms, opts.fromMs - length, opts.toMs, opts.timeZone, excluded);
      if (hits.length || /FREQ=(DAILY|WEEKLY)/.test(rule)) { for (const ms of hits) if (ms + length > opts.fromMs) events.push(make(ms)); return; }
    }
    if (endMs > opts.fromMs && start.ms < opts.toMs) events.push(make(start.ms));
  };
  for (const line of icsLines(text)) {
    if (line.name === 'BEGIN' && line.value.toUpperCase() === 'VEVENT') block = [];
    else if (line.name === 'END' && line.value.toUpperCase() === 'VEVENT') { if (block) finish(block); block = null; }
    else if (block) block.push(line);
  }
  return events;
}

/* ---------- Fetching ---------- */

async function fetchIcsEvents(source: Extract<CalendarSource, { type: 'ics_url' }>, win: { fromMs: number; toMs: number; timeZone: string }): Promise<CalendarEvent[]> {
  const url = normalizeIcsUrl(decryptSecret(source.encryptedUrl));
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'follow' });
  if (!res.ok) throw new Error(`Calendar feed failed (${res.status})`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_ICS_BYTES) throw new Error('Calendar feed is too large');
  return parseIcsEvents(bytes.toString('utf8'), win).map(e => toEvent(e, source.label, win.timeZone));
}

async function fetchGoogleEvents(source: Extract<CalendarSource, { type: 'google_oauth' }>, win: { fromMs: number; toMs: number; timeZone: string }): Promise<CalendarEvent[]> {
  const { accessToken } = await refreshAccessToken(decryptSecret(source.encryptedRefreshToken));
  const params = new URLSearchParams({ timeMin: new Date(win.fromMs).toISOString(), timeMax: new Date(win.toMs).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '100' });
  const res = await fetch(`${CALENDAR_API}?${params}`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Calendar request failed (${res.status})`);
  const data = await res.json().catch(() => ({})) as { items?: unknown };
  const out: CalendarEvent[] = [];
  for (const item of Array.isArray(data.items) ? data.items : []) {
    if (!isPlainRecord(item) || item.status === 'cancelled') continue;
    const s = isPlainRecord(item.start) ? item.start : {};
    const e = isPlainRecord(item.end) ? item.end : {};
    const allDay = typeof s.date === 'string';
    const start = allDay ? s.date as string : typeof s.dateTime === 'string' ? new Date(s.dateTime).toISOString() : '';
    const end = allDay ? (typeof e.date === 'string' ? e.date : start) : typeof e.dateTime === 'string' ? new Date(e.dateTime).toISOString() : start;
    if (!start) continue;
    const location = clean(item.location, 200);
    out.push({ title: clean(item.summary, 200) || '(no title)', start, end, allDay, ...(location ? { location } : {}), source: source.label });
  }
  return out;
}

function toEvent(e: ParsedIcsEvent, label: string, timeZone: string): CalendarEvent {
  return {
    title: e.title,
    start: e.allDay ? localDayOf(e.startMs, timeZone) : new Date(e.startMs).toISOString(),
    end: e.allDay ? localDayOf(Math.max(e.startMs, e.endMs - 1), timeZone) : new Date(e.endMs).toISOString(),
    allDay: e.allDay,
    ...(e.location ? { location: e.location } : {}),
    source: label
  };
}

/* ---------- Merge and free time ---------- */

function eventStartMs(e: CalendarEvent, timeZone: string): number {
  return e.allDay ? dayWindow(e.start, timeZone).startMs : Date.parse(e.start);
}

function eventEndMs(e: CalendarEvent, timeZone: string): number {
  return e.allDay ? dayWindow(e.end, timeZone).endMs : Date.parse(e.end);
}

export function sortEvents(events: CalendarEvent[], timeZone: string): CalendarEvent[] {
  return [...events].sort((a, b) => eventStartMs(a, timeZone) - eventStartMs(b, timeZone) || a.title.localeCompare(b.title));
}

/**
 * Gaps between timed events inside a window of the day. All-day events do not block time.
 * When `notBeforeMs` is set (the day is today) the window starts no earlier than that instant.
 */
export function computeFreeSlots(events: CalendarEvent[], opts: { day: string; timeZone: string; startHour?: number; endHour?: number; minMinutes?: number; notBeforeMs?: number }): FreeSlot[] {
  const [y, m, d] = opts.day.split('-').map(Number) as [number, number, number];
  const startHour = opts.startHour ?? 8;
  const endHour = opts.endHour ?? 20;
  const minMs = (opts.minMinutes ?? 30) * 60_000;
  let cursor = Math.max(zonedToInstant(y, m, d, startHour, 0, 0, opts.timeZone), opts.notBeforeMs ?? 0);
  const limit = zonedToInstant(y, m, d, endHour, 0, 0, opts.timeZone);
  const busy = events.filter(e => !e.allDay).map(e => [eventStartMs(e, opts.timeZone), eventEndMs(e, opts.timeZone)] as const).sort((a, b) => a[0] - b[0]);
  const slots: FreeSlot[] = [];
  const push = (from: number, to: number) => {
    if (to - from >= minMs) slots.push({ start: new Date(from).toISOString(), end: new Date(to).toISOString(), minutes: Math.round((to - from) / 60_000) });
  };
  for (const [s, e] of busy) {
    if (e <= cursor) continue;
    if (s >= limit) break;
    if (s > cursor) push(cursor, s);
    cursor = Math.max(cursor, e);
  }
  if (cursor < limit) push(cursor, limit);
  return slots;
}

export type CalendarDay = {
  day: string;
  timeZone: string;
  events: CalendarEvent[];
  freeSlots: FreeSlot[];
  sources: Array<{ label: string; ok: boolean; error?: string }>;
};

/** Merges every enabled source for one local day. One failing source never hides the others. */
export async function listUpcomingCalendarEventsForUser(pool: Pool, workspace: string, owner: string, opts: { day: string; timeZone: string; startHour?: number; endHour?: number; now?: number }): Promise<CalendarDay> {
  const sources = readCalendarSourcesFrom(await readProfile(pool, workspace), owner).filter(s => s.enabled);
  const { startMs, endMs } = dayWindow(opts.day, opts.timeZone);
  const win = { fromMs: startMs, toMs: endMs, timeZone: opts.timeZone };
  const results = await Promise.all(sources.map(async source => {
    try {
      const events = source.type === 'google_oauth' ? await fetchGoogleEvents(source, win) : await fetchIcsEvents(source, win);
      return { label: source.label, ok: true as const, events };
    } catch (error) {
      return { label: source.label, ok: false as const, error: error instanceof Error ? error.message : 'failed', events: [] as CalendarEvent[] };
    }
  }));
  const inDay = (e: CalendarEvent) => eventEndMs(e, opts.timeZone) > startMs && eventStartMs(e, opts.timeZone) < endMs;
  const events = sortEvents(results.flatMap(r => r.events).filter(inDay), opts.timeZone);
  const now = opts.now ?? Date.now();
  return {
    day: opts.day,
    timeZone: opts.timeZone,
    events,
    freeSlots: computeFreeSlots(events, { day: opts.day, timeZone: opts.timeZone, ...(opts.startHour !== undefined ? { startHour: opts.startHour } : {}), ...(opts.endHour !== undefined ? { endHour: opts.endHour } : {}), ...(now >= startMs && now < endMs ? { notBeforeMs: now } : {}) }),
    sources: results.map(r => ({ label: r.label, ok: r.ok, ...(r.ok ? {} : { error: r.error }) }))
  };
}
