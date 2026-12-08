import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const lookups = vi.hoisted(() => ({
  lookupPublic: vi.fn(async () => { throw new Error('lookupPublic was called'); }),
  readPublic: vi.fn(async () => { throw new Error('readPublic was called'); }),
  lookupNutrition: vi.fn(async () => { throw new Error('lookupNutrition was called'); }),
  publishedFoodBasis: vi.fn(async (): Promise<unknown> => null)
}));

vi.mock('../apps/health-web/src/web-lookup.js', async original => ({
  ...(await original<typeof import('../apps/health-web/src/web-lookup.js')>()),
  ...lookups
}));

import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { loadPendingByKey } from '../apps/health-web/src/conversation-pending.js';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import {
  adoptExistingFills, fillFromRules, filledSentence, registerFillSource, unregisterFillSource, type FillContext
} from '../apps/health-web/src/field-fill.js';
import { foodFillSource } from '../apps/health-web/src/food-resolve.js';
import { readTableSettings, saveTableSettings } from '../apps/health-web/src/table-settings.js';
import { saveEntry, saveTracker, type TrackerContract } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const today = '2026-11-27';
const home = mkdtempSync(join(tmpdir(), 'field-fill-'));
const outputs = ['energy_kcal', 'protein_g', 'fat_g', 'carbs_g'];

const mealsLike = (name: string): TrackerContract => ({
  name,
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'amount', label: 'Amount', type: 'number', required: false },
    { name: 'unit', label: 'Unit', type: 'text', required: false },
    { name: 'energy_kcal', label: 'Energy', type: 'number', required: false },
    { name: 'protein_g', label: 'Protein', type: 'number', required: false },
    { name: 'fat_g', label: 'Fat', type: 'number', required: false },
    { name: 'carbs_g', label: 'Carbs', type: 'number', required: false }
  ]
});

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;
const network = vi.fn(async () => { throw new Error('the network is unavailable'); });
const sourceSpy = vi.spyOn(foodFillSource, 'lookup');

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
  vi.stubGlobal('fetch', network);
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await runtime?.end();
  await database?.close();
}, 60_000);

beforeEach(() => {
  sourceSpy.mockClear();
  network.mockClear();
  for (const call of Object.values(lookups)) call.mockClear();
});

function db(): Pool {
  if (!runtime) throw new Error('database did not start');
  return runtime;
}

/** A model that asks for one row add, and answers the source's own questions from fixed text. */
function scripted(table: string, values: Record<string, unknown>, seen: string[]) {
  const ask = JSON.stringify({ action: 'tools', calls: [{ tool: 'tracker.propose', input: { name: table, values } }] });
  const done = JSON.stringify({ action: 'final', reply: 'Shall I keep this row?' });
  return async (messages: ReadonlyArray<{ role: string; content: string }>) => {
    const system = messages[0]?.content ?? '';
    if (system.startsWith('Split every food')) {
      seen.push('split');
      return { text: JSON.stringify({ items: [{ name: 'test porridge', amount: 200, unit: 'g', preparation: 'not-applicable' }] }), model: 'test' };
    }
    if (system.startsWith('Return JSON only for')) {
      seen.push('estimate');
      return { text: JSON.stringify({ energyKcal: 1, proteinG: 1, fatG: 1, carbsG: 1 }), model: 'test' };
    }
    return { text: messages.some(item => item.content.includes('toolResults')) ? done : ask, model: 'test' };
  };
}

function turn(owner: string, generate: ConversationTurnInput['generate'], sessionKey: string): ConversationTurnInput {
  return {
    pool: db(), workspace, owner,
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never, context: undefined as never, composer: undefined as never,
    registered: false, allowUi: true,
    sessionKey, message: 'add 200 g test porridge', generate
  } as ConversationTurnInput;
}

async function stagedValues(tableId: string): Promise<Record<string, unknown>> {
  const pending = await loadPendingByKey(db(), workspace, `rows:${tableId}`);
  if (pending?.kind === 'tracker-batch') return pending.entries.at(-1)?.values ?? {};
  const { rows } = await db().query(
    `SELECT values FROM tracker_entries WHERE tracker_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [tableId]
  );
  return (rows[0]?.values ?? {}) as Record<string, unknown>;
}

it('fills a row from the stored rule, and says which source filled it', async () => {
  const owner = 'fill-with-rule';
  const table = await saveTracker(db(), workspace, owner, mealsLike('Plates'));
  await saveTableSettings(db(), workspace, owner, table.id, { fills: [{ fields: outputs, source: 'food-database', keyField: 'name' }] });
  lookups.publishedFoodBasis.mockResolvedValueOnce({ basisAmount: 100, nutrients: { energyKcal: 80, proteinG: 3, fatG: 2, carbsG: 12 } });
  const seen: string[] = [];

  const result = await conversationTurn(turn(owner, scripted('Plates', { name: 'test porridge', amount: 200, unit: 'g' }, seen), 'fill-rule'));

  expect(sourceSpy).toHaveBeenCalledTimes(1);
  expect(sourceSpy.mock.calls[0]?.[0]).toBe('test porridge');
  expect(await stagedValues(table.id)).toMatchObject({
    name: 'test porridge', amount: 200, unit: 'g', energy_kcal: 160, protein_g: 6, fat_g: 4, carbs_g: 24
  });
  expect(result.reply).toContain('energy_kcal, protein_g, fat_g, carbs_g filled from food-database.');
  expect(seen).toEqual([]);
  expect(network).not.toHaveBeenCalled();
}, 60_000);

it('scales the same stored name and leaves a similar name empty', async () => {
  const owner = 'fill-scale';
  const table = await saveTracker(db(), workspace, owner, mealsLike('Plates'));
  const at = `${today}T08:00:00.000Z`;
  await saveEntry(db(), workspace, owner, owner, table.id, {
    on_date: '2026-11-20', name: 'plantain banana', amount: 1, unit: 'count', energy_kcal: 220, protein_g: 2, fat_g: 0.5, carbs_g: 50
  }, at, 'Asia/Kolkata', 'scale-plantain');
  await saveEntry(db(), workspace, owner, owner, table.id, {
    on_date: '2026-11-20', name: 'green grape', amount: 8, unit: 'piece', energy_kcal: 27.6, protein_g: 0.29, fat_g: 0.06, carbs_g: 7.24
  }, at, 'Asia/Kolkata', 'scale-grape');
  const ask = JSON.stringify({
    action: 'tools',
    calls: [{
      tool: 'tracker.propose',
      input: {
        name: 'Plates',
        rows: [
          { name: 'banana', amount: 1, unit: 'count', energy_kcal: 999, protein_g: 9, fat_g: 9, carbs_g: 9 },
          { name: 'green raw grape', amount: 12, unit: 'piece' }
        ]
      }
    }]
  });
  const done = JSON.stringify({ action: 'final', reply: 'Check the rows.' });
  const result = await conversationTurn(turn(owner, async messages => ({
    text: messages.some(item => item.content.includes('toolResults')) ? done : ask,
    model: 'test'
  }), 'fill-scale'));
  const { rows } = await db().query(
    `SELECT values FROM tracker_entries WHERE tracker_id=$1 AND created_at >= $2 ORDER BY created_at`,
    [table.id, at]
  );
  const entries = rows.map(row => ({ values: row.values as Record<string, unknown> }));
  const banana = entries.find(item => item.values.name === 'banana');
  const grape = entries.filter(item => String(item.values.name).includes('grape')).at(-1);
  expect(banana?.values).toMatchObject({ name: 'banana', amount: 1, unit: 'count' });
  expect(banana?.values).not.toHaveProperty('energy_kcal');
  expect(grape?.values).toMatchObject({ name: 'green grape', amount: 12, unit: 'piece', energy_kcal: 41.4, protein_g: 0.44 });
  const summary = `${result.meta.toolTrace.map(item => item.summary).join('\n')}\n${result.reply}`;
  expect(summary).toMatch(/plantain banana/);
  expect(summary).toMatch(/Saved from your stored row for green grape/);
  expect(lookups.publishedFoodBasis).not.toHaveBeenCalled();
}, 60_000);

it('scales a piece from a stored count of the same name', async () => {
  const owner = 'fill-other-unit';
  const table = await saveTracker(db(), workspace, owner, mealsLike('Plates'));
  await saveTableSettings(db(), workspace, owner, table.id, { fills: [{ fields: outputs, source: 'food-database', keyField: 'name' }] });
  await saveEntry(db(), workspace, owner, owner, table.id, {
    on_date: '2026-11-20', name: 'test porridge', amount: 1, unit: 'count', energy_kcal: 50, protein_g: 1, fat_g: 1, carbs_g: 8
  }, `${today}T08:00:00.000Z`, 'Asia/Kolkata', 'porridge-count');
  const seen: string[] = [];
  const input = turn(owner, scripted('Plates', { name: 'test porridge', amount: 0.5, unit: 'piece' }, seen), 'fill-other-unit');
  input.message = 'save this row';
  const result = await conversationTurn(input);
  expect(lookups.publishedFoodBasis).not.toHaveBeenCalled();
  const values = await stagedValues(table.id);
  expect(values).toMatchObject({ name: 'test porridge', amount: 0.5, unit: 'piece', energy_kcal: 25 });
  expect(result.reply).toContain('stored row');
  expect(result.reply).toContain('| name | test porridge |');
  expect(seen).toEqual([]);
}, 60_000);

it('makes no lookup for a table without a rule, even with the same field names', async () => {
  const owner = 'fill-no-rule';
  const table = await saveTracker(db(), workspace, owner, mealsLike('Plates'));
  const seen: string[] = [];

  await conversationTurn(turn(owner, scripted('Plates', { name: 'test porridge', amount: 200, unit: 'g' }, seen), 'fill-none'));

  expect(sourceSpy).not.toHaveBeenCalled();
  expect(seen).toEqual([]);
  expect(lookups.publishedFoodBasis).not.toHaveBeenCalled();
  expect(lookups.lookupNutrition).not.toHaveBeenCalled();
  const values = await stagedValues(table.id);
  expect(values).toMatchObject({ name: 'test porridge', amount: 200, unit: 'g' });
  expect(values).not.toHaveProperty('energy_kcal');
}, 60_000);

it('adopts a rule once for an older table, and leaves a table with a rule alone', async () => {
  const owner = 'fill-adopt';
  const plain = await saveTracker(db(), workspace, owner, mealsLike('Plates'));
  const ruled = await saveTracker(db(), workspace, owner, mealsLike('Snacks'));
  const other = await saveTracker(db(), workspace, owner, {
    name: 'Shelf log', timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false },
      { name: 'name', label: 'Name', type: 'text', required: false }
    ]
  });
  const own = { fills: [{ fields: ['energy_kcal'], source: 'https://example.org/figures', keyField: 'name', approvedAt: '2026-11-01' }] };
  await saveTableSettings(db(), workspace, owner, ruled.id, own);

  const first = await adoptExistingFills(db(), workspace, owner);
  expect(first).toEqual([{ table: 'Plates', fields: outputs, source: 'food-database', keyField: 'name' }]);
  const stored = await readTableSettings(db(), workspace, owner, plain.id);
  expect(stored.fills).toHaveLength(1);
  expect(stored.fills?.[0]).toMatchObject({ fields: outputs, source: 'food-database', keyField: 'name' });

  const second = await adoptExistingFills(db(), workspace, owner);
  expect(second).toEqual([]);
  expect(await readTableSettings(db(), workspace, owner, plain.id)).toEqual(stored);
  expect((await readTableSettings(db(), workspace, owner, ruled.id)).fills).toEqual(own.fills);
  expect((await readTableSettings(db(), workspace, owner, other.id)).fills).toBeUndefined();
  expect(sourceSpy).not.toHaveBeenCalled();
}, 60_000);

it('keeps the given values when a source asks instead of filling', async () => {
  const lookup = vi.fn(async () => ({ ask: 'How many grams is one scoop?' }));
  registerFillSource({ name: 'asks-source', outputs, usualKeys: ['name'], lookup });
  try {
    const filled = await fillFromRules(
      [{ fields: outputs, source: 'asks-source', keyField: 'name' }],
      { name: 'whey', amount: 1, unit: 'scoop', protein_g: 25 },
      { pool: db(), workspace, owner: 'fill-ask' }
    );
    expect(filled).toMatchObject({
      values: { name: 'whey', amount: 1, unit: 'scoop', protein_g: 25 },
      filled: []
    });
    expect('notes' in filled ? filled.notes.join(' ') : '').toContain('How many grams is one scoop?');
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    unregisterFillSource('asks-source');
  }
});

it('fills only absent fields, maps names, and skips unknown sources', async () => {
  const context: Omit<FillContext, 'row'> = { pool: db(), workspace, owner: 'fill-unit' };
  const lookup = vi.fn(async (key: string) => ({ values: { count: key.length, grade: 'b', spare: 9 }, row: { shelf: 'top', loft: 'x' }, note: 'From the shelf list.' }));
  registerFillSource({ name: 'shelf-list', outputs: ['count', 'grade'], usualKeys: ['title'], lookup });
  try {
    const none = await fillFromRules(undefined, { title: 'abc' }, context);
    expect(none).toEqual({ values: { title: 'abc' }, filled: [], notes: [] });

    const rules = [
      { fields: ['pages', 'grade'], source: 'shelf-list', keyField: 'title', map: { pages: 'count' } },
      { fields: ['price'], source: 'https://example.org/unknown', keyField: 'title' }
    ];
    const filled = await fillFromRules(rules, { title: 'abc', grade: 'a' }, context, ['title', 'pages', 'grade', 'shelf', 'price']);
    expect(filled).toEqual({
      values: { title: 'abc', grade: 'a', pages: 3, shelf: 'top' },
      filled: [{ field: 'pages', source: 'shelf-list' }],
      notes: ['From the shelf list.']
    });
    expect(filledSentence('filled' in filled ? filled.filled : [])).toBe('pages filled from shelf-list.');
    expect(lookup).toHaveBeenCalledTimes(1);

    await fillFromRules(rules, { title: 'abc', grade: 'a', pages: 1 }, context);
    await fillFromRules(rules, { grade: 'a' }, context);
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    unregisterFillSource('shelf-list');
  }
});
