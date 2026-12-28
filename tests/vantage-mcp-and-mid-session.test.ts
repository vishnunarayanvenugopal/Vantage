import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

const goalState = vi.hoisted(() => ({ byTracker: {} as Record<string, unknown[]> }));

vi.mock('../apps/health-web/src/table-goals.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../apps/health-web/src/table-goals.js')>();
  return {
    ...actual,
    listGoals: async (_pool: unknown, _workspace: string, _owner: string, trackerId?: string) => goalState.byTracker[trackerId ?? ''] ?? []
  };
});

import type { DeviceTokenPublic } from '../apps/health-web/src/core-ingest.js';
import { runCoreRead } from '../apps/health-web/src/core-read.js';
import { describeRoutineNext, routineNext, saveRoutine, type Routine, type RoutineRow } from '../apps/health-web/src/routines.js';
import { handleMcpRequest, VANTAGE_MCP_TOOLS, type CoreCall } from '../apps/health-web/src/life-os-mcp.js';

const workspace = 'personal-0123456789abcdef';
const owner = 'owner-a';

/** A neutral table: a day, pages read, and the shelf a book was on. Slot A has three items, B two, C is blank. */
const link = { timeField: 'on_date', slotField: 'session', itemField: 'shelf', valueFields: ['pages'] };

const cycle: Routine = {
  id: 'cycle-3',
  name: 'Shelf cycle',
  linkedTrackerName: 'Reading',
  cycleLength: 3,
  rules: 'Read each shelf once per cycle. Shown verbatim.',
  link,
  slots: [
    { dayIndex: 0, title: 'A', summary: 'first slot', items: [
      { name: 'top shelf', target: '20', startValue: '5', cue: 'start at the top' },
      { name: 'low shelf', target: '10', startValue: '2', cue: 'bottom row' },
      { name: 'back shelf', target: '8', startValue: '1', cue: 'behind the door' }
    ] },
    { dayIndex: 1, title: 'B', summary: 'second slot', items: [
      { name: 'desk', target: '15', startValue: '3', cue: 'desk first' },
      { name: 'window ledge', target: '6', startValue: '1', cue: 'by the window' }
    ] },
    { dayIndex: 2, title: 'C', isBlank: true, summary: 'nothing planned', items: [] }
  ]
};

function row(day: string, values: Record<string, unknown> = {}): RoutineRow {
  return { values: { on_date: day, ...values }, occurredAt: `${day}T09:00:00.000Z` };
}

/** Turns rows into the shape the tracker_entries read returns. */
function stored(rows: RoutineRow[]) {
  return rows.map((item, index) => ({ id: `entry-${index}`, values: item.values, occurredAt: new Date(item.occurredAt ?? `${item.values.on_date}T09:00:00.000Z`), timeZone: 'UTC' }));
}

type FakeOptions = { trackers?: Array<{ id: string; name: string; version: number; timeField: string; fields: unknown[] }>; entries?: RoutineRow[] };

/** A pool that answers the reads these modules make: the profile, the table contracts and the rows. */
function fakeDb(options: FakeOptions = {}) {
  let profile: unknown;
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM personal_profile')) return { rows: profile === undefined ? [] : [{ value: profile }] };
      if (sql.includes('INSERT INTO personal_profile')) {
        profile = JSON.parse(String(params[1]));
        return { rows: [] };
      }
      if (sql.includes('FROM tracker_entries')) return { rows: stored(options.entries ?? []) };
      if (sql.includes('FROM tracker_contracts')) return { rows: options.trackers ?? [] };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    }
  };
  return pool as unknown as Pool;
}

describe('mid-session routine.next', () => {
  it('splits today\'s slot into completed and remaining when one of three items is logged today', async () => {
    const rows = [row('2026-01-02', { shelf: 'top shelf', pages: 5 }), row('2026-01-03', { shelf: 'top shelf', pages: 9 })];
    const pool = fakeDb({ entries: rows });
    await saveRoutine(pool, workspace, owner, cycle);

    const result = await routineNext({ pool, workspace, owner, asOfDate: '2026-01-03' });
    expect(result.found).toBe(true);
    if (!result.found) return;

    expect(result.activeToday?.slot).toEqual({ dayIndex: 0, title: 'A', summary: 'first slot', isBlank: false });
    expect(result.activeToday?.completedItems).toHaveLength(1);
    expect(result.activeToday?.completedItems[0]).toMatchObject({ name: 'top shelf', today: { at: '2026-01-03', values: { pages: 9 } } });
    expect(result.activeToday?.remainingItems.map(item => item.name)).toEqual(['low shelf', 'back shelf']);
    expect(result.activeToday?.remainingItems.every(item => item.last === null)).toBe(true);

    // Existing fields keep their meaning: the position is the slot after today, and items are that slot's items.
    expect(result.position).toMatchObject({ current: { title: 'A' }, next: { title: 'B', dayIndex: 1 }, basis: 'items' });
    expect(result.items.map(item => item.name)).toEqual(['desk', 'window ledge']);
  });

  it('breaks a tie between two slots with the slot after yesterday\'s', async () => {
    // Yesterday was slot A, so today is B. Today's rows match A (top shelf) and B (desk) equally.
    const rows = [row('2026-01-02', { shelf: 'top shelf' }), row('2026-01-03', { shelf: 'top shelf' }), row('2026-01-03', { shelf: 'desk', pages: 4 })];
    const pool = fakeDb({ entries: rows });
    await saveRoutine(pool, workspace, owner, cycle);

    const result = await routineNext({ pool, workspace, owner, asOfDate: '2026-01-03' });
    if (!result.found) throw new Error('routine should be found');
    expect(result.position).toEqual({ needsAnswer: 'which slot are you on?', slotTitles: ['A', 'B', 'C'] });
    expect(result.activeToday?.slot.title).toBe('B');
    expect(result.activeToday?.completedItems.map(item => item.name)).toEqual(['desk']);
    expect(result.activeToday?.remainingItems.map(item => item.name)).toEqual(['window ledge']);
  });

  it('does not guess a tied slot when yesterday\'s slot points at one that is not tied', async () => {
    // Yesterday was B, so the predicted slot is C, which matches nothing today. The tie stays open.
    const rows = [row('2026-01-02', { shelf: 'desk' }), row('2026-01-03', { shelf: 'top shelf' }), row('2026-01-03', { shelf: 'desk' })];
    const pool = fakeDb({ entries: rows });
    await saveRoutine(pool, workspace, owner, cycle);

    const result = await routineNext({ pool, workspace, owner, asOfDate: '2026-01-03' });
    if (!result.found) throw new Error('routine should be found');
    expect(result).not.toHaveProperty('activeToday');
    expect(result.position).toMatchObject({ needsAnswer: 'which slot are you on?' });
  });

  it('adds nothing when the newest rows are not on the asked day, or no day is asked', async () => {
    const rows = [row('2026-01-02', { shelf: 'top shelf' }), row('2026-01-03', { shelf: 'desk' })];
    const pool = fakeDb({ entries: rows });
    await saveRoutine(pool, workspace, owner, cycle);

    const later = await routineNext({ pool, workspace, owner, asOfDate: '2026-01-04' });
    const none = await routineNext({ pool, workspace, owner });
    expect(later).not.toHaveProperty('activeToday');
    expect(none).not.toHaveProperty('activeToday');
  });

  it('writes the in-progress slot into the text for the chat model', async () => {
    const rows = [row('2026-01-02', { shelf: 'top shelf' }), row('2026-01-03', { shelf: 'top shelf', pages: 9 })];
    const pool = fakeDb({ entries: rows });
    await saveRoutine(pool, workspace, owner, cycle);

    const text = describeRoutineNext(await routineNext({ pool, workspace, owner, asOfDate: '2026-01-03' }));
    expect(text).toContain("Today's In-Progress Slot (Completed vs Remaining): A.");
    expect(text).toContain('Completed today (1 of 3):');
    expect(text).toContain('- top shelf: logged today 2026-01-03 {"pages":9}.');
    expect(text).toContain('Remaining today (2):');
    expect(text).toContain('- low shelf: target 10;');
    expect(text).toContain('Rules, as stored: Read each shelf once per cycle. Shown verbatim.');
  });
});

describe('VANTAGE_MCP_TOOLS', () => {
  it('exposes the five generic verbs with JSON object schemas', () => {
    expect(VANTAGE_MCP_TOOLS.map(tool => tool.name)).toEqual(['tables.list', 'entries.query', 'entries.ingest', 'goals.evaluate', 'routines.next']);
    for (const tool of VANTAGE_MCP_TOOLS) {
      expect(tool.inputSchema).toMatchObject({ type: 'object' });
      expect(tool.description.length).toBeGreaterThan(20);
    }
  });

  it('requires the table name for a query and a table name with values for an ingest', () => {
    const byName = Object.fromEntries(VANTAGE_MCP_TOOLS.map(tool => [tool.name, tool]));
    expect(byName['entries.query']!.inputSchema.required).toEqual(['tableName']);
    expect(byName['entries.ingest']!.inputSchema.required).toEqual(['tableName', 'values']);
    expect(byName['tables.list']!.inputSchema).toMatchObject({ properties: {} });
  });
});

describe('handleMcpRequest', () => {
  function recorder(status = 200, body: unknown = { ok: true }) {
    const calls: CoreCall[] = [];
    return { calls, deps: { callCore: async (call: CoreCall) => { calls.push(call); return { status, body }; } } };
  }

  it('answers initialize and tools/list, and gives no reply to a notification', async () => {
    const { deps } = recorder();
    const init = await handleMcpRequest({ id: 1, method: 'initialize', params: {} }, deps);
    expect(init).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } });

    const list = await handleMcpRequest({ id: 2, method: 'tools/list' }, deps);
    const tools = (list?.result as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
    expect(tools.map(tool => tool.name)).toEqual(VANTAGE_MCP_TOOLS.map(tool => tool.name));
    expect(tools.every(tool => typeof tool.inputSchema === 'object')).toBe(true);

    expect(await handleMcpRequest({ method: 'notifications/initialized' }, deps)).toBeNull();
  });

  it('maps each verb to its Core route, with the arguments passed through', async () => {
    const cases: Array<{ name: string; args: Record<string, unknown>; call: CoreCall }> = [
      { name: 'tables.list', args: {}, call: { method: 'GET', path: '/api/core/v1/tables' } },
      { name: 'entries.query', args: { tableName: 'Reading', limit: 5 }, call: { method: 'POST', path: '/api/core/v1/entries/query', body: { tableName: 'Reading', limit: 5 } } },
      {
        name: 'entries.ingest',
        args: { tableName: 'Reading', values: { on_date: '2026-01-03', pages: 12 }, idempotencyKey: 'read-0001' },
        call: { method: 'POST', path: '/api/core/v1/ingest', body: { tableName: 'Reading', values: { on_date: '2026-01-03', pages: 12 }, idempotencyKey: 'read-0001' } }
      },
      { name: 'goals.evaluate', args: {}, call: { method: 'GET', path: '/api/core/v1/goals' } },
      { name: 'routines.next', args: { routineName: 'Shelf cycle', day: '2026-01-03' }, call: { method: 'GET', path: '/api/core/v1/routines/next?routineName=Shelf+cycle&day=2026-01-03' } }
    ];
    for (const item of cases) {
      const { calls, deps } = recorder(200, { echoed: item.name });
      const reply = await handleMcpRequest({ id: item.name, method: 'tools/call', params: { name: item.name, arguments: item.args } }, deps);
      expect(calls).toEqual([item.call]);
      expect(reply?.result).toMatchObject({ isError: false, content: [{ type: 'text' }] });
      expect((reply?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain(item.name);
    }
  });

  it('returns a tool error without calling Core when the arguments are wrong', async () => {
    const { calls, deps } = recorder();
    const bad = [
      { name: 'entries.query', args: {} },
      { name: 'entries.query', args: { tableName: 'Reading', limit: 9999 } },
      { name: 'entries.ingest', args: { tableName: 'Reading', values: ['not', 'an', 'object'] } },
      { name: 'tables.list', args: { extra: true } }
    ];
    for (const item of bad) {
      const reply = await handleMcpRequest({ id: 9, method: 'tools/call', params: { name: item.name, arguments: item.args } }, deps);
      expect(reply?.result).toMatchObject({ isError: true });
    }
    expect(calls).toEqual([]);
  });

  it('reports a refused or failed Core call as a tool error', async () => {
    const refused = recorder(403, { error: 'This device may not read that table.' });
    const refusedReply = await handleMcpRequest({ id: 3, method: 'tools/call', params: { name: 'entries.query', arguments: { tableName: 'Notebook' } } }, refused.deps);
    expect(refusedReply?.result).toMatchObject({ isError: true });

    const broken = { callCore: async () => { throw new Error('connect ECONNREFUSED'); } };
    const brokenReply = await handleMcpRequest({ id: 4, method: 'tools/call', params: { name: 'tables.list', arguments: {} } }, broken);
    expect(brokenReply?.result).toMatchObject({ isError: true });
    expect((brokenReply?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain('ECONNREFUSED');
  });

  it('returns JSON-RPC errors for an unknown tool and an unknown method', async () => {
    const { deps } = recorder();
    expect((await handleMcpRequest({ id: 5, method: 'tools/call', params: { name: 'nope.nothing' } }, deps))?.error?.code).toBe(-32602);
    expect((await handleMcpRequest({ id: 6, method: 'resources/list' }, deps))?.error?.code).toBe(-32601);
  });
});

describe('Core read routes', () => {
  const trackers = [
    { id: 't-reading', name: 'Reading', version: 1, timeField: 'on_date', fields: [{ name: 'on_date', type: 'date' }, { name: 'pages', type: 'number' }] },
    { id: 't-notebook', name: 'Notebook', version: 1, timeField: 'on_date', fields: [{ name: 'on_date', type: 'date' }] }
  ];

  function device(overrides: Partial<DeviceTokenPublic> = {}): DeviceTokenPublic {
    return { id: '6f1f5e4c-3d2b-4a1e-9c8b-7a6f5e4d3c2b', label: 'Reader laptop', scopes: ['tables:read'], allowedTables: ['Reading'], createdAt: '2026-01-01T00:00:00.000Z', ...overrides };
  }

  it('lists only the tables a device may read, and needs the tables:read scope', async () => {
    const pool = fakeDb({ trackers });
    const scoped = await runCoreRead(pool, { workspace, owner, device: device() }, { pathname: '/api/core/v1/tables', search: new URLSearchParams(), body: undefined });
    expect(scoped.status).toBe(200);
    expect((scoped.body as { tables: Array<{ name: string }> }).tables.map(table => table.name)).toEqual(['Reading']);

    const ingestOnly = await runCoreRead(pool, { workspace, owner, device: device({ scopes: ['ingest'] }) }, { pathname: '/api/core/v1/tables', search: new URLSearchParams(), body: undefined });
    expect(ingestOnly.status).toBe(403);
  });

  it('answers a query for an allowed table and refuses one the device may not read', async () => {
    const pool = fakeDb({ trackers, entries: [row('2026-01-03', { pages: 9 })] });
    const allowed = await runCoreRead(pool, { workspace, owner, device: device() }, { pathname: '/api/core/v1/entries/query', search: new URLSearchParams(), body: { tableName: 'Reading', limit: 5 } });
    expect(allowed.status).toBe(200);
    expect((allowed.body as { rows: Array<{ values: unknown }> }).rows[0]?.values).toEqual({ on_date: '2026-01-03', pages: 9 });

    const refused = await runCoreRead(pool, { workspace, owner, device: device() }, { pathname: '/api/core/v1/entries/query', search: new URLSearchParams(), body: { tableName: 'Notebook' } });
    expect(refused.status).toBe(403);

    const invalid = await runCoreRead(pool, { workspace, owner }, { pathname: '/api/core/v1/entries/query', search: new URLSearchParams(), body: { limit: 5 } });
    expect(invalid.status).toBe(400);
  });

  it('gives goals only for the tables the device may read', async () => {
    goalState.byTracker = {
      't-reading': [{ id: 'g1', table: 't-reading', field: 'pages', comparator: 'at-least', value: 10, period: 'day' }],
      't-notebook': [{ id: 'g2', table: 't-notebook', field: 'on_date', comparator: 'at-least', value: 1, period: 'day' }]
    };
    const pool = fakeDb({ trackers });
    const reply = await runCoreRead(pool, { workspace, owner, device: device() }, { pathname: '/api/core/v1/goals', search: new URLSearchParams(), body: undefined });
    const goals = (reply.body as { goals: Array<{ tableName: string; field: string }> }).goals;
    expect(goals.map(goal => [goal.tableName, goal.field])).toEqual([['Reading', 'pages']]);
  });

  it('reads the next routine slot for a session, with the day from the query', async () => {
    const pool = fakeDb({ entries: [row('2026-01-02', { shelf: 'top shelf' }), row('2026-01-03', { shelf: 'top shelf' })] });
    await saveRoutine(pool, workspace, owner, cycle);
    const reply = await runCoreRead(pool, { workspace, owner }, {
      pathname: '/api/core/v1/routines/next',
      search: new URLSearchParams('day=2026-01-03'),
      body: undefined
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ found: true, activeToday: { slot: { title: 'A' }, completedItems: [{ name: 'top shelf' }] } });
  });
});
