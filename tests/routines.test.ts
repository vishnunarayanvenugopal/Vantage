import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  describeRoutineNext, deleteRoutine, lastValues, listRoutines, nextSlot, routineNext, routineSchema, saveRoutine,
  type Routine, type RoutineRow
} from '../apps/health-web/src/routines.js';

/** A neutral table: a day, pages read, and the shelf a book was on. Slots A, B and C; C is blank. */
const link = { timeField: 'on_date', slotField: 'session', itemField: 'shelf', valueFields: ['pages'] };

function fixture(overrides: Partial<Routine> = {}): Routine {
  return {
    id: 'cycle-1',
    name: 'Shelf cycle',
    linkedTrackerName: 'Reading',
    cycleLength: 3,
    rules: 'Read each shelf once per cycle. Shown verbatim.',
    link,
    slots: [
      { dayIndex: 0, title: 'A', summary: 'first slot', items: [
        { name: 'top shelf', target: '20', startValue: '5', cue: 'start at the top', gap: 'one day' },
        { name: 'low shelf', target: '10', startValue: '2', cue: 'bottom row' }
      ] },
      { dayIndex: 1, title: 'B', summary: 'second slot', items: [{ name: 'desk', target: '15', startValue: '3', cue: 'desk first' }] },
      { dayIndex: 2, title: 'C', isBlank: true, summary: 'nothing planned', items: [] }
    ],
    ...overrides
  };
}

function row(day: string, values: Record<string, unknown> = {}): RoutineRow {
  return { values: { on_date: day, ...values }, occurredAt: `${day}T09:00:00.000Z` };
}

/** A pool that holds one personal_profile row and answers the tracker_entries read. */
function fakePool(entries: Array<{ id: string; values: Record<string, unknown>; occurredAt: Date }> = []) {
  let stored: unknown;
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM personal_profile')) return { rows: stored === undefined ? [] : [{ value: stored }] };
      if (sql.includes('INSERT INTO personal_profile')) {
        stored = JSON.parse(String(params[1]));
        return { rows: [] };
      }
      if (sql.includes('FROM tracker_entries')) return { rows: entries };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    }
  };
  return pool as unknown as Pool;
}

describe('routine shape', () => {
  it('accepts a cycle whose slots match its length', () => {
    expect(routineSchema.safeParse(fixture()).success).toBe(true);
  });

  it('rejects slots that do not match cycleLength', () => {
    const short = fixture({ cycleLength: 4 });
    expect(routineSchema.safeParse(short).success).toBe(false);
    const extra = fixture({ cycleLength: 2 });
    expect(routineSchema.safeParse(extra).success).toBe(false);
  });

  it('rejects a duplicate or out-of-range dayIndex and an unknown key', () => {
    const duplicate = fixture({ slots: [fixture().slots[0]!, { ...fixture().slots[1]!, dayIndex: 0 }, fixture().slots[2]!] });
    expect(routineSchema.safeParse(duplicate).success).toBe(false);
    const outside = fixture({ slots: [fixture().slots[0]!, fixture().slots[1]!, { ...fixture().slots[2]!, dayIndex: 3 }] });
    expect(routineSchema.safeParse(outside).success).toBe(false);
    expect(routineSchema.safeParse({ ...fixture(), extra: true }).success).toBe(false);
  });
});

describe('nextSlot', () => {
  it('wraps from the last slot back to the first', () => {
    const result = nextSlot(fixture(), [row('2026-01-03', { session: 'C' })]);
    expect(result).toMatchObject({ current: { index: 2, title: 'C' }, next: { title: 'A', dayIndex: 0 }, basis: 'slot-field', lastDay: '2026-01-03' });
  });

  it('matches the slot title case-insensitively and reaches a blank slot', () => {
    const result = nextSlot(fixture(), [row('2026-01-02', { session: ' b ' })]);
    expect(result).toMatchObject({ current: { title: 'B' }, next: { title: 'C', isBlank: true } });
  });

  it('falls back to the logged items when the slot field is absent', () => {
    const rows = [row('2026-01-04', { shelf: 'Desk' }), row('2026-01-03', { shelf: 'Top Shelf' })];
    expect(nextSlot(fixture(), rows)).toMatchObject({ current: { title: 'B' }, next: { title: 'C' }, basis: 'items' });
  });

  it('asks instead of guessing when two slots match the logged items equally', () => {
    const rows = [row('2026-01-04', { shelf: 'top' }), row('2026-01-04', { shelf: 'desk' })];
    expect(nextSlot(fixture(), rows)).toEqual({ needsAnswer: 'which slot are you on?', slotTitles: ['A', 'B', 'C'] });
  });

  it('asks when the history is empty', () => {
    expect(nextSlot(fixture(), [])).toEqual({ needsAnswer: 'which slot are you on?', slotTitles: ['A', 'B', 'C'] });
  });

  it('asks when nothing logged matches any slot', () => {
    expect(nextSlot(fixture(), [row('2026-01-05', { shelf: 'garage' })])).toMatchObject({ needsAnswer: 'which slot are you on?' });
  });
});

describe('lastValues', () => {
  const rows = [
    row('2026-01-01', { shelf: 'top shelf', pages: 5 }),
    row('2026-01-03', { shelf: 'top shelf', pages: 9 }),
    row('2026-01-02', { shelf: 'desk', pages: 7 })
  ];

  it('returns the newest row for an item', () => {
    expect(lastValues(rows, link, 'top shelf')).toEqual({ at: '2026-01-03', values: { pages: 9 } });
  });

  it('matches a part of the item name when no exact name is logged', () => {
    expect(lastValues(rows, link, 'Top')).toEqual({ at: '2026-01-03', values: { pages: 9 } });
  });

  it('returns null for an item with no history', () => {
    expect(lastValues(rows, link, 'garage')).toBeNull();
    expect(lastValues([], link, 'desk')).toBeNull();
  });
});

describe('routine storage', () => {
  it('saves by id, keeps other owners apart, and deletes one routine', async () => {
    const pool = fakePool();
    const workspace = 'personal-0123456789abcdef';
    await saveRoutine(pool, workspace, 'owner-a', fixture());
    await saveRoutine(pool, workspace, 'owner-a', fixture({ id: 'cycle-2', name: 'Second' }));
    expect((await listRoutines(pool, workspace, 'owner-a')).map(item => item.id)).toEqual(['cycle-1', 'cycle-2']);
    expect(await listRoutines(pool, workspace, 'owner-b')).toEqual([]);

    await saveRoutine(pool, workspace, 'owner-a', fixture({ name: 'Renamed' }));
    const after = await listRoutines(pool, workspace, 'owner-a');
    expect(after).toHaveLength(2);
    expect(after[0]!.name).toBe('Renamed');

    const remaining = await deleteRoutine(pool, workspace, 'owner-a', 'cycle-1');
    expect(remaining.map(item => item.id)).toEqual(['cycle-2']);
  });

  it('refuses a 21st routine and a routine that fails the shape', async () => {
    const pool = fakePool();
    const workspace = 'personal-0123456789abcdef';
    for (let index = 0; index < 20; index += 1) await saveRoutine(pool, workspace, 'owner-a', fixture({ id: `c-${index}` }));
    await expect(saveRoutine(pool, workspace, 'owner-a', fixture({ id: 'c-20' }))).rejects.toThrow(/at most 20/);
    await expect(saveRoutine(pool, workspace, 'owner-a', fixture({ id: 'c-0', cycleLength: 5 }))).rejects.toThrow(/cycleLength/);
  });
});

describe('routineNext', () => {
  const workspace = 'personal-0123456789abcdef';

  it('reads the linked table, names the next slot, and attaches the last values of its items', async () => {
    const pool = fakePool([
      { id: 'e1', values: { on_date: '2026-01-03', session: 'A', shelf: 'top shelf', pages: 9 }, occurredAt: new Date('2026-01-03T09:00:00Z') },
      { id: 'e2', values: { on_date: '2026-01-01', shelf: 'top shelf', pages: 5 }, occurredAt: new Date('2026-01-01T09:00:00Z') },
      { id: 'e3', values: { on_date: '2026-01-02', shelf: 'desk', pages: 4 }, occurredAt: new Date('2026-01-02T09:00:00Z') }
    ]);
    await saveRoutine(pool, workspace, 'owner-a', fixture());
    const result = await routineNext({ pool, workspace, owner: 'owner-a', routineId: 'cycle-1' });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.position).toMatchObject({ next: { title: 'B' } });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ name: 'desk', last: { at: '2026-01-02', values: { pages: 4 } } });
  });

  it('takes a slot the person names, and says so when no routine matches', async () => {
    const pool = fakePool();
    await saveRoutine(pool, workspace, 'owner-a', fixture());
    const named = await routineNext({ pool, workspace, owner: 'owner-a', routineName: 'shelf cycle', slotOverride: 'C' });
    expect(named.found && 'next' in named.position ? named.position.next.title : undefined).toBe('A');
    const missing = await routineNext({ pool, workspace, owner: 'owner-a', routineName: 'nope' });
    expect(missing).toMatchObject({ found: false });
  });

  it('describes a blank slot and an unanswered position in plain text', async () => {
    const pool = fakePool();
    await saveRoutine(pool, workspace, 'owner-a', fixture());
    const text = describeRoutineNext(await routineNext({ pool, workspace, owner: 'owner-a', routineId: 'cycle-1' }));
    expect(text).toMatch(/Ask the person: which slot are you on\?/);
    expect(text).toContain('Slots in order: A, B, C');
    expect(text).toContain('Rules, as stored: Read each shelf once per cycle.');
  });
});
