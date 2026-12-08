import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const lookups = vi.hoisted(() => ({
  lookupPublic: vi.fn(async () => { throw new Error('lookupPublic was called'); }),
  readPublic: vi.fn(async () => { throw new Error('readPublic was called'); }),
  lookupNutrition: vi.fn(async () => { throw new Error('lookupNutrition was called'); }),
  publishedFoodBasis: vi.fn(async () => { throw new Error('publishedFoodBasis was called'); })
}));

vi.mock('../apps/health-web/src/web-lookup.js', async original => ({
  ...(await original<typeof import('../apps/health-web/src/web-lookup.js')>()),
  ...lookups
}));

import * as webLookup from '../apps/health-web/src/web-lookup.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { stagePending } from '../apps/health-web/src/conversation-pending.js';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { saveGoal } from '../apps/health-web/src/table-goals.js';
import { saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const today = '2026-11-26';
const savedDay = '2026-11-20';
const home = mkdtempSync(join(tmpdir(), 'save-view-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;
let tableId = '';
const network = vi.fn(async () => { throw new Error('the network is unavailable'); });

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
  const table = await saveTracker(runtime, workspace, person, {
    name: 'Shelf log',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false },
      { name: 'shelf', label: 'Shelf', type: 'text', required: false }
    ]
  });
  tableId = table.id;
  await saveGoal(runtime, { workspace, owner: person, table: tableId, field: 'pages', comparator: 'at-least', value: 30, period: 'day' });
  await saveEntry(runtime, workspace, person, person, tableId, { on_date: '2026-11-18', pages: 99, shelf: 'older' }, '2026-11-18T12:00:00.000Z', 'Asia/Kolkata', 'shelf-older');
  vi.stubGlobal('fetch', network);
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await runtime?.end();
  await database?.close();
}, 60_000);

function turn(extra: Partial<ConversationTurnInput> & Pick<ConversationTurnInput, 'sessionKey' | 'message'>): ConversationTurnInput {
  if (!runtime) throw new Error('database did not start');
  return {
    pool: runtime,
    workspace,
    owner: person,
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never,
    context: undefined as never,
    composer: undefined as never,
    registered: false,
    allowUi: true,
    ...extra
  };
}

type Shown = { pageSpec: { queries: Array<{ source: string; params?: Record<string, unknown> }>; components: Array<{ lego: string; text?: string }> }; data: unknown };

function pageOf(ui: unknown): Shown {
  expect(ui).toMatchObject({ kind: 'page' });
  return ui as Shown;
}

/** The stored goal as the chat card shows it: the day's total next to its target. */
function goalNumber(ui: unknown): { label: string; value: number | null; target?: number } | undefined {
  const numbers = (ui as { compact?: { numbers?: Array<{ label: string; value: number | null; target?: number }> } }).compact?.numbers ?? [];
  return numbers.find(item => item.target !== undefined);
}

function requestOf(page: Shown): { from?: string; to?: string } {
  return JSON.parse(String(page.pageSpec.queries[0]?.params?.request ?? '{}')) as { from?: string; to?: string };
}

function noLookup() {
  expect(vi.isMockFunction(webLookup.lookupPublic)).toBe(true);
  expect(vi.isMockFunction(webLookup.readPublic)).toBe(true);
  for (const call of Object.values(lookups)) expect(call).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
}

it('shows the saved day and the stored goal after a save, with no lookup', async () => {
  if (!runtime) throw new Error('database did not start');
  await stagePending(runtime, workspace, person, {
    kind: 'tracker-batch',
    trackerId: tableId,
    name: 'Shelf log',
    entries: [
      { values: { on_date: savedDay, pages: 12, shelf: 'top' }, occurredAt: `${savedDay}T12:00:00.000Z`, timeZone: 'Asia/Kolkata', idempotencyKey: 'shelf-save-1' },
      { values: { on_date: savedDay, pages: 8, shelf: 'low' }, occurredAt: `${savedDay}T12:00:00.000Z`, timeZone: 'Asia/Kolkata', idempotencyKey: 'shelf-save-2' }
    ]
  }, `rows:${tableId}`);

  const saved = await conversationTurn(turn({ sessionKey: 'save-view-yes', message: 'yes', generate: undefined }));

  expect(saved.reply).toMatch(/^Saved 2 Shelf log entries/);
  const page = pageOf(saved.ui);
  expect(page.pageSpec.queries[0]?.source).toBe('tables.query@1');
  expect(requestOf(page)).toMatchObject({ from: savedDay, to: savedDay });
  expect(page.pageSpec.components.some(item => item.lego === 'ui.table@1')).toBe(true);
  expect(goalNumber(saved.ui)).toMatchObject({ value: 20, target: 30 });
  expect(JSON.stringify(page.pageSpec)).not.toMatch(/public/i);
  const drawn = JSON.stringify(page.data);
  expect(drawn).toContain('top');
  expect(drawn).toContain('low');
  expect(drawn).not.toContain('older');
  noLookup();
}, 60_000);

it('shows a one-day read from stored rows and goals, with no lookup', async () => {
  const ask = JSON.stringify({ action: 'tools', calls: [{ tool: 'table.query', input: { table: 'Shelf log', from: savedDay, to: savedDay } }] });
  const done = JSON.stringify({ action: 'final', reply: 'Two rows that day.' });
  const read = await conversationTurn(turn({
    sessionKey: 'save-view-read',
    message: 'show the shelf log for 20 November',
    generate: async messages => ({ text: messages.some(item => item.content.includes('toolResults')) ? done : ask, model: 'test' })
  }));

  expect(read.reply).toBe('Two rows that day.');
  const page = pageOf(read.ui);
  expect(requestOf(page)).toMatchObject({ from: savedDay, to: savedDay });
  expect(goalNumber(read.ui)).toMatchObject({ value: 20, target: 30 });
  expect(JSON.stringify(page.data)).toContain('top');
  noLookup();
}, 60_000);
