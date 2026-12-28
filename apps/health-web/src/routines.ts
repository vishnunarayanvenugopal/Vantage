import type { Pool } from 'pg';
import { z } from 'zod';
import { listEntries } from './trackers.js';

/**
 * Generic rolling schedules ("routines"): a cycle of slots, each with items, read against one stored table.
 * Code knows slots, items, dates and a link to a table. It knows no subject: every title, item, cue and rule
 * is the person's own stored text, shown verbatim and never parsed.
 * Stored per person in personal_profile.value.routinesByUser[owner], the same JSONB pattern as drive-vault.ts.
 */

export const MAX_ROUTINES_PER_OWNER = 20;
export const MAX_CYCLE_LENGTH = 60;
/** How many of the newest rows of the linked table are read. The latest day is always inside this window for normal use. */
const ROW_WINDOW = 400;

const short = (max: number) => z.string().trim().min(1).max(max);
const plain = (max: number) => z.string().trim().max(max);

const routineItem = z.strictObject({
  name: short(120),
  target: plain(200),
  startValue: plain(200),
  gap: plain(120).optional(),
  cue: plain(500)
});

const routineSlot = z.strictObject({
  dayIndex: z.number().int().min(0).max(MAX_CYCLE_LENGTH - 1),
  title: short(120),
  isBlank: z.boolean().optional(),
  summary: plain(1000),
  items: z.array(routineItem).max(40)
});

const routineLink = z.strictObject({
  timeField: short(80),
  slotField: short(80).optional(),
  itemField: short(80),
  valueFields: z.array(short(80)).max(20)
});

export const routineSchema = z.strictObject({
  id: short(80),
  name: short(120),
  linkedTrackerName: short(120),
  cycleLength: z.number().int().min(1).max(MAX_CYCLE_LENGTH),
  rules: plain(4000),
  link: routineLink,
  slots: z.array(routineSlot).min(1).max(MAX_CYCLE_LENGTH)
}).superRefine((routine, ctx) => {
  if (routine.slots.length !== routine.cycleLength) {
    ctx.addIssue({ code: 'custom', path: ['slots'], message: `slots must list exactly cycleLength (${routine.cycleLength}) entries` });
  }
  const seen = new Set<number>();
  routine.slots.forEach((slot, position) => {
    if (slot.dayIndex > routine.cycleLength - 1) {
      ctx.addIssue({ code: 'custom', path: ['slots', position, 'dayIndex'], message: 'dayIndex must be inside the cycle' });
    }
    if (seen.has(slot.dayIndex)) {
      ctx.addIssue({ code: 'custom', path: ['slots', position, 'dayIndex'], message: 'dayIndex must be unique' });
    }
    seen.add(slot.dayIndex);
  });
});

export type Routine = z.infer<typeof routineSchema>;
export type RoutineSlot = Routine['slots'][number];
export type RoutineItem = RoutineSlot['items'][number];
export type RoutineLink = Routine['link'];
/** One stored row of the linked table. `occurredAt` is used only when the time field is absent from the row. */
export type RoutineRow = { values: Record<string, unknown>; occurredAt?: string };
export type LastValues = { at: string; values: Record<string, unknown> };

export type NextSlotFound = {
  current: { index: number; title: string };
  next: RoutineSlot;
  basis: 'slot-field' | 'items' | 'named';
  lastDay?: string;
};
export type NextSlotAsk = { needsAnswer: string; slotTitles: string[] };
export type NextSlot = NextSlotFound | NextSlotAsk;

/** An item of the slot in progress today. `today` holds the values logged today for it. */
export type CompletedItem = RoutineItem & { today: LastValues };
export type RemainingItem = RoutineItem & { last: LastValues | null };

/**
 * The slot being worked on today, when the newest logged rows are on today's date (mid-session).
 * completedItems are the slot's items matched in today's rows; remainingItems are the rest, each with its history.
 */
export type ActiveToday = {
  slot: { dayIndex: number; title: string; summary: string; isBlank: boolean };
  completedItems: CompletedItem[];
  remainingItems: RemainingItem[];
};

export type RoutineNextResult =
  | { found: false; message: string }
  | {
      found: true;
      routine: Pick<Routine, 'id' | 'name' | 'linkedTrackerName' | 'cycleLength' | 'rules'>;
      position: NextSlot;
      items: Array<RoutineItem & { last: LastValues | null }>;
      activeToday?: ActiveToday;
    };

const ASK = 'which slot are you on?';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sameText(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** Two texts match when one contains the other, ignoring case. Empty text never matches. */
function looseMatch(left: string, right: string): boolean {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  return a !== '' && b !== '' && (a.includes(b) || b.includes(a));
}

function textValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function orderedTitles(routine: Routine): string[] {
  return [...routine.slots].sort((a, b) => a.dayIndex - b.dayIndex).map(slot => slot.title);
}

function askSlot(routine: Routine): NextSlotAsk {
  return { needsAnswer: ASK, slotTitles: orderedTitles(routine) };
}

/** Moves from one slot to the slot after it, wrapping from the last slot to the first. */
function advance(routine: Routine, current: RoutineSlot, basis: NextSlotFound['basis'], lastDay?: string): NextSlot {
  const index = (current.dayIndex + 1) % routine.cycleLength;
  const next = routine.slots.find(slot => slot.dayIndex === index);
  if (!next) return askSlot(routine);
  return {
    current: { index: current.dayIndex, title: current.title },
    next,
    basis,
    ...(lastDay ? { lastDay } : {})
  };
}

// ---------------------------------------------------------------------------
// Storage: personal_profile.value.routinesByUser[owner]
// ---------------------------------------------------------------------------

/** Reads one owner's routines. A stored entry that no longer passes the schema is skipped, never guessed at. */
export function readRoutinesFrom(value: unknown, owner: string): Routine[] {
  const record = isPlainRecord(value) ? value : {};
  const byUser = isPlainRecord(record.routinesByUser) ? record.routinesByUser : {};
  const mine = Array.isArray(byUser[owner]) ? byUser[owner] as unknown[] : [];
  const out: Routine[] = [];
  for (const entry of mine) {
    const parsed = routineSchema.safeParse(entry);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export async function listRoutines(pool: Pool, workspace: string, owner: string): Promise<Routine[]> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  return readRoutinesFrom(rows[0]?.value, owner);
}

function issueText(error: z.ZodError): string {
  return error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || 'routine'}: ${issue.message}`).join('; ');
}

async function mutateRoutines(pool: Pool, workspace: string, owner: string, change: (current: Routine[]) => Routine[]): Promise<Routine[]> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  const stored = rows[0]?.value;
  const profile: Record<string, unknown> = isPlainRecord(stored) ? { ...stored } : {};
  const byUser: Record<string, unknown> = isPlainRecord(profile.routinesByUser) ? { ...profile.routinesByUser } : {};
  const next = change(readRoutinesFrom(profile, owner));
  byUser[owner] = next;
  profile.routinesByUser = byUser;
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(profile)]
  );
  return next;
}

/** Inserts or replaces one routine by id. A new id beyond the per-owner limit is refused. */
export async function saveRoutine(pool: Pool, workspace: string, owner: string, input: unknown): Promise<Routine[]> {
  const parsed = routineSchema.safeParse(input);
  if (!parsed.success) throw new Error(issueText(parsed.error));
  const routine = parsed.data;
  return mutateRoutines(pool, workspace, owner, current => {
    const index = current.findIndex(item => item.id === routine.id);
    if (index < 0) {
      if (current.length >= MAX_ROUTINES_PER_OWNER) throw new Error(`A person can keep at most ${MAX_ROUTINES_PER_OWNER} routines.`);
      return [...current, routine];
    }
    return current.map((item, position) => (position === index ? routine : item));
  });
}

export async function deleteRoutine(pool: Pool, workspace: string, owner: string, id: string): Promise<Routine[]> {
  return mutateRoutines(pool, workspace, owner, current => current.filter(item => item.id !== id));
}

// ---------------------------------------------------------------------------
// Pure reading of the linked table's rows
// ---------------------------------------------------------------------------

const dayPattern = /^(\d{4}-\d{2}-\d{2})/;

/** The calendar day of a row: the time field when it holds a date, else the stored time when the field is absent. */
export function rowDay(row: RoutineRow, timeField: string): string | undefined {
  const raw = row.values[timeField];
  if (raw === undefined || raw === null || raw === '') {
    const fallback = row.occurredAt ? dayPattern.exec(row.occurredAt) : null;
    return fallback?.[1];
  }
  const match = typeof raw === 'string' ? dayPattern.exec(raw.trim()) : null;
  return match?.[1];
}

function latestDay(rows: RoutineRow[], timeField: string): string | undefined {
  let best: string | undefined;
  for (const row of rows) {
    const day = rowDay(row, timeField);
    if (day && (!best || day > best)) best = day;
  }
  return best;
}

/** The slot whose title the slot field of one day's rows names. The first row that names a slot wins. */
function slotFieldHit(routine: Routine, onDay: RoutineRow[]): RoutineSlot | undefined {
  const slotField = routine.link.slotField;
  if (!slotField) return undefined;
  for (const row of onDay) {
    const value = textValue(row.values[slotField]);
    const hit = value ? routine.slots.find(slot => sameText(slot.title, value)) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

function loggedItemsOn(routine: Routine, onDay: RoutineRow[]): string[] {
  return onDay.flatMap(row => {
    const value = textValue(row.values[routine.link.itemField]);
    return value ? [value] : [];
  });
}

/** The slots whose items match the most logged items. Empty when nothing logged matches any slot. */
function bestItemSlots(routine: Routine, logged: string[]): RoutineSlot[] {
  if (logged.length === 0) return [];
  const scored = routine.slots.map(slot => ({
    slot,
    score: slot.items.filter(item => logged.some(value => looseMatch(item.name, value))).length
  }));
  const best = Math.max(...scored.map(entry => entry.score));
  if (best === 0) return [];
  return scored.filter(entry => entry.score === best).map(entry => entry.slot);
}

function rowsOn(rows: RoutineRow[], timeField: string, day: string): RoutineRow[] {
  return rows.filter(row => rowDay(row, timeField) === day);
}

/** The one slot a day's rows point to, or undefined when none fits or more than one fits equally. */
function slotOnDay(routine: Routine, rows: RoutineRow[], day: string): RoutineSlot | undefined {
  const onDay = rowsOn(rows, routine.link.timeField, day);
  const byField = slotFieldHit(routine, onDay);
  if (byField) return byField;
  const top = bestItemSlots(routine, loggedItemsOn(routine, onDay));
  return top.length === 1 ? top[0] : undefined;
}

/**
 * Finds where the person is in the cycle from the newest day in the linked table, then gives the slot after it.
 * 1. When link.slotField is set and the newest day has a value that names a slot title, that slot is the current one.
 * 2. Otherwise the slot whose item names match the items logged on the newest day, by case-insensitive substring, is the current one.
 *    A tie between slots, or no match, asks the person instead of guessing.
 * With no rows, or no match, it asks which slot they are on.
 */
export function nextSlot(routine: Routine, rows: RoutineRow[]): NextSlot {
  const day = latestDay(rows, routine.link.timeField);
  if (!day) return askSlot(routine);
  const onDay = rowsOn(rows, routine.link.timeField, day);

  const byField = slotFieldHit(routine, onDay);
  if (byField) return advance(routine, byField, 'slot-field', day);

  const top = bestItemSlots(routine, loggedItemsOn(routine, onDay));
  if (top.length !== 1) return askSlot(routine);
  return advance(routine, top[0]!, 'items', day);
}

/**
 * The slot being worked on on `day`, for a mid-session read. Same reading as nextSlot, except that a tie between
 * slots is broken by the most recent earlier day whose slot is known: that slot plus one, wrapping at the cycle end.
 * The tie-break only counts when the predicted slot is one of the tied slots. Otherwise nothing is guessed.
 */
function activeSlotOn(routine: Routine, rows: RoutineRow[], day: string): RoutineSlot | undefined {
  const onDay = rowsOn(rows, routine.link.timeField, day);
  const byField = slotFieldHit(routine, onDay);
  if (byField) return byField;
  const tied = bestItemSlots(routine, loggedItemsOn(routine, onDay));
  if (tied.length <= 1) return tied[0];
  const earlier = [...new Set(rows.map(row => rowDay(row, routine.link.timeField)))]
    .filter((candidate): candidate is string => Boolean(candidate) && candidate! < day)
    .sort()
    .reverse();
  for (const prior of earlier) {
    const previous = slotOnDay(routine, rows, prior);
    if (!previous) continue;
    const predicted = (previous.dayIndex + 1) % routine.cycleLength;
    return tied.find(slot => slot.dayIndex === predicted);
  }
  return undefined;
}

/** Values of the routine's value fields on one row. Empty values are left out. */
function valuesOf(row: RoutineRow, link: RoutineLink): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of link.valueFields) {
    const value = row.values[field];
    if (value !== undefined && value !== null && value !== '') values[field] = value;
  }
  return values;
}

/**
 * The slot in progress on `asOfDate`, when the newest logged rows are on that day. Items logged that day are
 * completed; the rest of the slot's items remain, each with its history. Null when today's slot cannot be read.
 */
export function activeTodayOf(routine: Routine, rows: RoutineRow[], asOfDate: string | undefined): ActiveToday | undefined {
  if (!asOfDate || latestDay(rows, routine.link.timeField) !== asOfDate) return undefined;
  const slot = activeSlotOn(routine, rows, asOfDate);
  if (!slot) return undefined;
  const onDay = rowsOn(rows, routine.link.timeField, asOfDate);
  const completedItems: CompletedItem[] = [];
  const remainingItems: RemainingItem[] = [];
  for (const item of slot.items) {
    const row = onDay.find(candidate => {
      const value = textValue(candidate.values[routine.link.itemField]);
      return value !== undefined && looseMatch(item.name, value);
    });
    if (row) completedItems.push({ ...item, today: { at: asOfDate, values: valuesOf(row, routine.link) } });
    else remainingItems.push({ ...item, last: lastValues(rows, routine.link, item.name) });
  }
  return {
    slot: { dayIndex: slot.dayIndex, title: slot.title, summary: slot.summary, isBlank: Boolean(slot.isBlank) },
    completedItems,
    remainingItems
  };
}

/** The slot after the one the person named. Used when they answer the question from nextSlot. */
export function nextAfterSlot(routine: Routine, slotTitle: string): NextSlot {
  const hit = routine.slots.find(slot => sameText(slot.title, slotTitle));
  return hit ? advance(routine, hit, 'named') : askSlot(routine);
}

/**
 * The newest row whose item field names this item. An exact (case-insensitive) match wins over a substring match.
 * Returns the day and the chosen value fields. Null when the item was never logged.
 */
export function lastValues(rows: RoutineRow[], link: RoutineLink, itemName: string): LastValues | null {
  const wanted = itemName.trim();
  if (!wanted) return null;
  const candidates = rows.flatMap(row => {
    const day = rowDay(row, link.timeField);
    const value = textValue(row.values[link.itemField]);
    return day && value ? [{ row, day, value }] : [];
  });
  const newest = (list: typeof candidates) => list.reduce<(typeof candidates)[number] | undefined>(
    (best, item) => (!best || item.day > best.day ? item : best),
    undefined
  );
  const hit = newest(candidates.filter(item => sameText(item.value, wanted))) ?? newest(candidates.filter(item => looseMatch(item.value, wanted)));
  if (!hit) return null;
  return { at: hit.day, values: valuesOf(hit.row, link) };
}

// ---------------------------------------------------------------------------
// Reading the next slot for one routine
// ---------------------------------------------------------------------------

function occurredText(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value ?? '');
}

/**
 * Reads the stored rows of the linked table and works out the next slot.
 * Pick the routine by id, or by name. With one routine stored and nothing named, that one is used.
 * slotOverride is the slot title the person says they are on now; it skips the lookup.
 * asOfDate is the person's local day (YYYY-MM-DD). When the newest rows are on that day, activeToday is added.
 * canReadTable hides routines whose linked table the caller may not read; they are not listed or chosen.
 */
export async function routineNext(input: {
  pool: Pool;
  workspace: string;
  owner: string;
  routineId?: string;
  routineName?: string;
  slotOverride?: string;
  asOfDate?: string;
  canReadTable?: (tableName: string) => boolean;
}): Promise<RoutineNextResult> {
  const allRoutines = await listRoutines(input.pool, input.workspace, input.owner);
  const routines = input.canReadTable ? allRoutines.filter(item => input.canReadTable!(item.linkedTrackerName)) : allRoutines;
  const names = routines.map(item => item.name).join(', ') || 'none';
  const named = Boolean(input.routineId || input.routineName);
  const routine = input.routineId
    ? routines.find(item => item.id === input.routineId)
    : input.routineName
      ? routines.find(item => sameText(item.name, input.routineName ?? ''))
      : routines.length === 1 ? routines[0] : undefined;
  if (!routine) {
    return { found: false, message: named ? `No stored routine matches. Stored routines: ${names}.` : `Name the routine. Stored routines: ${names}.` };
  }

  const entries = await listEntries(input.pool, input.workspace, input.owner, routine.linkedTrackerName, '1970-01-01T00:00:00.000Z', ROW_WINDOW);
  const rows: RoutineRow[] = entries.map(entry => ({ values: entry.values as Record<string, unknown>, occurredAt: occurredText(entry.occurredAt) }));
  const position = input.slotOverride ? nextAfterSlot(routine, input.slotOverride) : nextSlot(routine, rows);
  const items = 'needsAnswer' in position
    ? []
    : position.next.items.map(item => ({ ...item, last: lastValues(rows, routine.link, item.name) }));
  const activeToday = activeTodayOf(routine, rows, input.asOfDate);
  return {
    found: true,
    routine: { id: routine.id, name: routine.name, linkedTrackerName: routine.linkedTrackerName, cycleLength: routine.cycleLength, rules: routine.rules },
    position,
    items,
    ...(activeToday ? { activeToday } : {})
  };
}

/** Plain text for the chat model. Names the slot, its items, the last logged values and the rules, exactly as stored. */
/** One item as a line: its stored target, start, gap and cue, then its last logged values. */
function itemLine(item: RoutineItem, last: LastValues | null): string {
  const parts = [
    `target ${item.target || 'none'}`,
    `start ${item.startValue || 'none'}`,
    item.gap ? `gap ${item.gap}` : '',
    item.cue ? `cue ${item.cue}` : '',
    `last logged ${last ? `${last.at} ${JSON.stringify(last.values)}` : 'never'}`
  ].filter(Boolean);
  return `- ${item.name}: ${parts.join('; ')}.`;
}

function inProgressLines(active: ActiveToday): string[] {
  const lines = [
    `Today's In-Progress Slot (Completed vs Remaining): ${active.slot.title}${active.slot.isBlank ? ' (blank: nothing is planned)' : ''}.`
  ];
  if (active.slot.summary) lines.push(active.slot.summary);
  lines.push(`Completed today (${active.completedItems.length} of ${active.completedItems.length + active.remainingItems.length}):`);
  if (active.completedItems.length === 0) lines.push('- none yet.');
  for (const item of active.completedItems) {
    lines.push(`- ${item.name}: logged today ${item.today.at} ${JSON.stringify(item.today.values)}.`);
  }
  lines.push(`Remaining today (${active.remainingItems.length}):`);
  if (active.remainingItems.length === 0) lines.push('- none: the slot is complete.');
  for (const item of active.remainingItems) lines.push(itemLine(item, item.last));
  return lines;
}

/** Plain text for the chat model. Names the slot, its items, the last logged values and the rules, exactly as stored. */
export function describeRoutineNext(result: RoutineNextResult): string {
  if (!result.found) return result.message;
  const { routine, position, items, activeToday } = result;
  const lines = [`Routine "${routine.name}", cycle of ${routine.cycleLength}, read from the table "${routine.linkedTrackerName}".`];
  if ('needsAnswer' in position) {
    if (activeToday) {
      lines.push(`Today's slot is ${activeToday.slot.title}, read from today's logged items. The next slot is not settled, so do not name one.`);
    } else {
      lines.push(`The position in the cycle cannot be found from the stored rows. Ask the person: ${position.needsAnswer} Slots in order: ${position.slotTitles.join(', ')}. Then call routine.next again, passing as slot the title they name.`);
    }
  } else {
    const from = position.basis === 'named' ? 'the slot the person named' : position.lastDay ? `the stored rows on ${position.lastDay}` : 'the stored rows';
    lines.push(`Current slot: ${position.current.title} (from ${from}).`);
    lines.push(`Next slot: ${position.next.title}${position.next.isBlank ? ' (blank: nothing is planned)' : ''}.`);
    if (position.next.summary) lines.push(position.next.summary);
    for (const item of items) lines.push(itemLine(item, item.last));
  }
  if (activeToday) lines.push(...inProgressLines(activeToday));
  lines.push(routine.rules ? `Rules, as stored: ${routine.rules}` : 'No rules are stored.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Today's slot, as the screens and the session runner show it
// ---------------------------------------------------------------------------

/** The slot the person is on next, with each item's last logged values. Read by Today and by the session runner. */
export type RoutineSlotPlan = {
  routineId: string;
  routineName: string;
  dayIndex: number;
  title: string;
  summary: string;
  isBlank: boolean;
  items: Array<RoutineItem & { last: LastValues | null }>;
};

/** The next slot as a plan, or null when the position in the cycle is unknown (the person must be asked first). */
export function todaySlotOf(result: RoutineNextResult): RoutineSlotPlan | null {
  if (!result.found || 'needsAnswer' in result.position) return null;
  const { position, items, routine } = result;
  return {
    routineId: routine.id,
    routineName: routine.name,
    dayIndex: position.next.dayIndex,
    title: position.next.title,
    summary: position.next.summary,
    isBlank: Boolean(position.next.isBlank),
    items
  };
}

/**
 * The slot plan for the one routine that links to this table. When no routine or more than one links to it,
 * returns null: the table's screen then shows no routine rather than guessing which routine applies.
 */
export async function routineSlotForTable(pool: Pool, workspace: string, owner: string, trackerName: string): Promise<RoutineSlotPlan | null> {
  const linked = (await listRoutines(pool, workspace, owner)).filter(item => sameText(item.linkedTrackerName, trackerName));
  if (linked.length !== 1) return null;
  return todaySlotOf(await routineNext({ pool, workspace, owner, routineId: linked[0]!.id }));
}
