import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { readProfile } from '../apps/health-web/src/profile-read.js';
import { listGoals } from '../apps/health-web/src/table-goals.js';
import { readTableSettings } from '../apps/health-web/src/table-settings.js';
import {
  calculationsReading, proposeProfileValue, proposeSetup, runStoredCalculations, saveProfileValue, saveSetup, starterData, undoSetup
} from '../apps/health-web/src/table-setup.js';
import { listTrackers, saveEntry } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const person = 'owner';
const day = '2026-11-26';
const page = 'https://example.org/how-to-pace-a-shelf';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;
const db = () => {
  if (!runtime) throw new Error('database did not start');
  return runtime;
};

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

const shelf = {
  name: 'Shelf log',
  contract: { name: 'Shelf log', timeField: 'on_date', fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'pages', label: 'Pages', type: 'number', required: false },
    { name: 'shelf', label: 'Shelf', type: 'text', required: false }
  ] },
  goals: [{ field: 'pages', comparator: 'at-least', value: 100, period: 'week' }],
  calculations: [{
    name: 'Pages left', unit: 'pages', expression: 'book_pages - read', source: page,
    inputs: { book_pages: { profile: 'book pages' }, read: { table: 'Shelf log', field: 'pages', aggregate: 'sum', period: 'all' } }
  }],
  blocks: [
    { title: 'Pages this week', shows: { field: 'pages', aggregate: 'sum' }, period: 'week' },
    { title: 'Weekly goal', shows: { goal: 'pages' }, period: 'week' },
    { title: 'Pages left', shows: { calculation: 'Pages left' }, period: 'all' }
  ],
  labelField: 'shelf'
};

it('refuses a calculation whose source is not a page the lookup returned', async () => {
  const proposal = await proposeSetup(db(), workspace, person, shelf, { day, sources: new Set(['https://example.org/another']) });
  expect(proposal.ok).toBe(false);
  expect(proposal.ok ? [] : proposal.problems.join(' ')).toMatch(/is not a page the lookup returned/);
});

it('reports a field that does not exist and stores nothing', async () => {
  const proposal = await proposeSetup(db(), workspace, person, {
    ...shelf, blocks: [{ title: 'Wrong', shows: { field: 'chapters', aggregate: 'sum' }, period: 'week' }]
  }, { day, sources: new Set([page]) });
  expect(proposal.ok).toBe(false);
  expect(proposal.ok ? '' : proposal.problems.join(' ')).toMatch(/Shelf log has no field named chapters/);
  expect(await listTrackers(db(), workspace, person)).toEqual([]);
});

it('lists a new table, its goal, its calculation with source and example, and its blocks, and stores nothing until yes', async () => {
  const proposal = await proposeSetup(db(), workspace, person, shelf, { day, sources: new Set([page]) });
  if (!proposal.ok) throw new Error(proposal.problems.join(' '));
  const text = proposal.lines.join('\n');
  expect(proposal.lines[0]).toBe('Create the table "Shelf log".');
  expect(text).toContain('Fields: Date (date), Pages (number), Shelf (text).');
  expect(text).toContain('Add goal: Pages at least 100 per week.');
  expect(text).toMatch(/Add calculation "Pages left" \(pages\) = book_pages - read, where .*Source: https:\/\/example\.org\/how-to-pace-a-shelf\./);
  expect(text).toContain('Example for "Pages left": not yet. It needs book_pages (profile value "book pages", not saved yet)');
  expect(text).toMatch(/Add block "Weekly goal" \(ui\.goal@1\): goal "pages", this week/);
  expect(text).toContain('Use shelf as the row label.');
  expect(proposal.pending.preview.text.split('\n')[0]).toBe('This will create the Shelf log table with 1 goal, 1 calculation, 3 dashboard blocks.');
  // The check created the table inside a transaction and rolled it back.
  expect(await listTrackers(db(), workspace, person)).toEqual([]);
  expect((await db().query('SELECT count(*)::int AS n FROM table_settings WHERE workspace=$1', [workspace])).rows[0].n).toBe(0);

  const saved = await saveSetup(db(), workspace, person, proposal.pending);
  expect(saved).toMatchObject({ table: 'Shelf log', created: true });
  const record = await readTableSettings(db(), workspace, person, saved.trackerId);
  expect(record.labelField).toBe('shelf');
  expect(record.blocks.map(block => block.title)).toEqual(['Pages this week', 'Weekly goal', 'Pages left']);
  expect(record.calculations[0]).toMatchObject({ name: 'Pages left', expression: 'book_pages - read', source: page });
  expect((await listGoals(db(), workspace, person, saved.trackerId)).map(goal => [goal.field, goal.value, goal.period])).toEqual([['pages', 100, 'week']]);
}, 60_000);

it('names a missing profile value, saves it once, and then works the calculation out', async () => {
  const table = (await listTrackers(db(), workspace, person)).find(item => item.name === 'Shelf log');
  if (!table) throw new Error('table missing');
  await saveEntry(db(), workspace, person, person, table.id, { on_date: day, pages: 45, shelf: 'top' }, `${day}T12:00:00.000Z`, 'UTC', 'setup-row-1');
  const before = await runStoredCalculations(db(), workspace, person, 'shelf log', day, 'Pages left');
  if (!Array.isArray(before)) throw new Error(before.problem);
  expect(before[0]?.run.ok).toBe(false);
  expect(before[0]?.missingProfile).toEqual(['book pages']);
  expect(before[0]?.line).toMatch(/Pages left needs book_pages .* Nothing was guessed\./);

  expect(proposeProfileValue({ name: 'book pages', value: 'many' })).toMatchObject({ problem: expect.stringMatching(/nothing was guessed/) });
  const pending = proposeProfileValue({ name: 'Book Pages', value: 320, unit: 'pages' });
  if ('problem' in pending) throw new Error(pending.problem);
  // The stored calculation spells the name its own way, and that spelling is the one saved.
  expect(await saveProfileValue(db(), workspace, person, pending)).toEqual({ name: 'book pages' });
  expect((await readProfile(db(), workspace, person)).values).toEqual([{ name: 'book pages', value: 320, unit: 'pages' }]);
  expect(await calculationsReading(db(), workspace, person, 'book pages', day)).toEqual(['Pages left is 320 - 45 = 275 pages.']);
}, 60_000);

it('adds a starting calculation by id with its inputs mapped, shows an example from the stored rows, and can be undone', async () => {
  const unmapped = await proposeSetup(db(), workspace, person, { name: 'Shelf log', calculations: [{ starter: 'completion-rate' }] }, { day });
  expect(unmapped.ok ? '' : unmapped.problems.join(' ')).toMatch(/completion-rate still needs a place for done, expected/);

  const proposal = await proposeSetup(db(), workspace, person, {
    name: 'Shelf log',
    calculations: [{ starter: 'completion-rate', name: 'Share of the weekly goal', from: {
      done: { table: 'Shelf log', field: 'pages', aggregate: 'sum', period: 'all' },
      expected: { constant: 100 }
    } }],
    goals: [{ field: 'pages', comparator: 'at-least', value: 150, period: 'week' }]
  }, { day });
  if (!proposal.ok) throw new Error(proposal.problems.join(' '));
  const text = proposal.lines.join('\n');
  expect(proposal.lines[0]).toBe('Change what is stored for "Shelf log".');
  expect(text).toContain('Change goal: Pages at least 150 per week.');
  expect(text).toContain('Add calculation "Share of the weekly goal"');
  expect(text).toMatch(/Example for "Share of the weekly goal" from your own rows: .*45.* = /);
  expect(proposal.pending.contract).toBeUndefined();

  const saved = await saveSetup(db(), workspace, person, proposal.pending);
  expect(saved).toMatchObject({ created: false, undoable: true });
  expect((await readTableSettings(db(), workspace, person, saved.trackerId)).calculations.map(item => item.name)).toEqual(['Pages left', 'Share of the weekly goal']);
  expect((await listGoals(db(), workspace, person, saved.trackerId)).map(goal => goal.value)).toEqual([150]);

  expect(await undoSetup(db(), workspace, person, 'Shelf log')).toEqual({ table: 'Shelf log' });
  expect((await readTableSettings(db(), workspace, person, saved.trackerId)).calculations.map(item => item.name)).toEqual(['Pages left']);
  expect(await undoSetup(db(), workspace, person, 'Shelf log')).toMatchObject({ problem: expect.stringMatching(/no earlier stored record/) });
}, 60_000);

it('says so when nothing would change or the table does not exist', async () => {
  const nothing = await proposeSetup(db(), workspace, person, { name: 'Shelf log' }, { day });
  expect(nothing).toEqual({ ok: false, problems: ['Nothing would change. Nothing was staged.'] });
  const missing = await proposeSetup(db(), workspace, person, { name: 'Garden', goals: [] }, { day });
  expect(missing.ok ? '' : missing.problems.join(' ')).toMatch(/No table named Garden\. Tables: Shelf log\./);
});

it('offers starters as data', () => {
  const starters = starterData();
  expect(starters.calculations.find(item => item.id === 'completion-rate')?.needs).toEqual(['done', 'expected']);
  expect(Array.isArray(starters.tables)).toBe(true);
});
