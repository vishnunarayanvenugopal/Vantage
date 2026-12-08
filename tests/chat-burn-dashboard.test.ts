import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { personalLatest } from '../apps/health-web/src/personal-adaptive.js';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { saveProfile } from '../apps/health-web/src/profile-read.js';
import { listGoals } from '../apps/health-web/src/table-goals.js';
import { readTableSettings } from '../apps/health-web/src/table-settings.js';
import { loadSettingsPage } from '../apps/health-web/src/page-from-settings.js';
import { listTrackers } from '../apps/health-web/src/trackers.js';
import type { PageSpec } from '../apps/health-web/src/page-spec.js';

/**
 * Chat path like a physique / daily burn board: table + calculations (activity from today's row, not profile),
 * goals on deficit and protein only, dashboard via page.insight, then page.save as a named view.
 */

const workspace = 'synthetic-personal';
const person = 'owner';
const today = '2026-11-27';
const sessionKey = 'burn-dashboard';
const home = mkdtempSync(join(tmpdir(), 'burn-dashboard-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
  await saveProfile(runtime, workspace, {
    heightCm: 175,
    age: 28,
    gender: 'male',
    goal: 'lose 0.5 kg per week',
    activity: null,
    values: []
  });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

function pool(): Pool {
  if (!runtime) throw new Error('database did not start');
  return runtime;
}

let lastPage: PageSpec | undefined;

async function say(message: string, script?: unknown[]) {
  const answers = (script ?? []).map(item => JSON.stringify(item));
  const input: ConversationTurnInput = {
    pool: pool(),
    workspace,
    owner: person,
    day: { localDate: today, timeZone: 'Asia/Kolkata' },
    router: undefined as never,
    context: undefined as never,
    composer: undefined as never,
    registered: false,
    allowUi: true,
    sessionKey,
    message,
    ...(lastPage ? { current: lastPage } : {}),
    generate: script
      ? async () => ({ text: answers.shift() ?? JSON.stringify({ action: 'final', reply: 'No script.' }), model: 'test' })
      : undefined
  };
  const turn = await conversationTurn(input);
  if (turn.ui?.kind === 'page' && turn.ui.pageSpec) lastPage = turn.ui.pageSpec;
  return turn;
}

const design = {
  action: 'tool',
  tool: 'tracker.design',
  input: {
    contract: {
      name: 'Daily burn',
      timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'weight_kg', label: 'Weight', type: 'number', required: false },
        { name: 'eaten_kcal', label: 'Eaten', type: 'number', required: false },
        { name: 'protein_g', label: 'Protein', type: 'number', required: false },
        { name: 'activity_factor', label: 'Activity factor', type: 'number', required: false }
      ]
    },
    goals: [
      { formula: 'Deficit', comparator: 'at-least', value: 500, period: 'day' },
      { field: 'protein_g', comparator: 'at-least', value: 120, period: 'day' }
    ],
    calculations: [
      {
        name: 'Eaten',
        unit: 'kcal',
        expression: 'kcal',
        inputs: { kcal: { table: 'Daily burn', field: 'eaten_kcal', aggregate: 'sum', period: 'day' } }
      },
      {
        starter: 'bmr-mifflin',
        name: 'Resting energy',
        from: { weightKg: { table: 'Daily burn', field: 'weight_kg', aggregate: 'latest', period: 'day' } }
      },
      {
        starter: 'daily-energy-need',
        name: 'Daily need',
        from: {
          bmrKcal: { calculation: 'Resting energy' },
          activity: { table: 'Daily burn', field: 'activity_factor', aggregate: 'latest', period: 'day' }
        }
      },
      {
        name: 'Deficit',
        unit: 'kcal',
        expression: 'need - eaten',
        inputs: {
          need: { calculation: 'Daily need' },
          eaten: { calculation: 'Eaten' }
        }
      }
    ],
    blocks: [
      { title: 'Eaten today', shows: { calculation: 'Eaten' }, period: 'day' },
      { title: 'Deficit', shows: { calculation: 'Deficit' }, period: 'day' },
      { title: 'Protein today', shows: { field: 'protein_g', aggregate: 'sum' }, period: 'day' },
      { title: 'Deficit line', shows: { calculation: 'Deficit' }, lego: 'ui.line-chart@1', period: 'week' }
    ]
  }
};

it('creates a burn dashboard from chat, logs activity on the row, and saves the view', async () => {
  const proposed = await say('Build a daily burn dashboard. Activity factor is logged each day, not in profile.', [
    design,
    { action: 'final', reply: 'Say yes to create Daily burn.', did: ['staged'], asksToSave: true }
  ]);
  expect(proposed.pending?.kind).toBe('table-setup');

  const made = await say('yes');
  expect(made.reply).toMatch(/Daily burn/);

  const id = (await listTrackers(pool(), workspace, person)).find(item => item.name === 'Daily burn')?.id;
  if (!id) throw new Error('Daily burn missing');
  let built;
  try {
    built = await loadSettingsPage(pool(), workspace, person, id, { day: today, period: 'day' });
  } catch (error) {
    throw new Error(`loadSettingsPage failed: ${error instanceof Error ? error.message : error}`);
  }
  expect(built.fromRecord).toBe(true);
  expect(made.ui?.kind).toBe('page');
  const goals = await listGoals(pool(), workspace, person, id);
  expect(goals.map(goal => goal.field ?? goal.formula)).toEqual(['Deficit', 'protein_g']);
  expect(goals.some(goal => goal.field === 'activity_factor')).toBe(false);

  const stored = await readTableSettings(pool(), workspace, person, id);
  expect(stored?.calculations.find(item => item.name === 'Daily need')?.inputs.activity).toMatchObject({
    table: 'Daily burn',
    field: 'activity_factor'
  });

  await say('log weight 80, eaten 2600, protein 90, activity 1.55 for today', [
    {
      action: 'tools',
      calls: [{
        tool: 'tracker.propose',
        input: {
          name: 'Daily burn',
          values: { on_date: today, weight_kg: 80, eaten_kcal: 2600, protein_g: 90, activity_factor: 1.55 }
        }
      }]
    },
    { action: 'final', reply: 'Say yes to save the row.', did: ['staged'], asksToSave: true }
  ]);
  const savedRow = await say('yes');
  expect(savedRow.reply).toMatch(/saved/i);
  expect(savedRow.ui?.kind).toBe('page');

  const viewed = await say('show daily burn for today', [
    { action: 'tool', tool: 'page.insight', input: { name: 'Daily burn', period: 'day' } },
    { action: 'final', reply: 'Today.', did: ['read'], tables: ['Daily burn'] }
  ]);
  expect(viewed.ui?.kind).toBe('page');
  const spec = viewed.ui?.pageSpec as PageSpec;
  const after = await loadSettingsPage(pool(), workspace, person, id, { day: today, period: 'day' });
  expect(spec.components.some(item => item.lego === 'ui.line-chart@1')).toBe(true);
  const deficit = spec.components.find(item => item.calculation === 'Deficit');
  expect(deficit).toMatchObject({ table: 'Daily burn', goalComparator: 'at-least', options: { tone: 'danger' } });
  expect(after.numbers.some(item => item.target === 120 && item.relation === 'under')).toBe(true);
  expect(spec.components.some(item => item.target === 120 && item.options?.tone === 'danger')).toBe(true);

  if (!lastPage) throw new Error('no page on canvas');
  const savedView = await say('save this as Physique dashboard', [
    { action: 'tool', tool: 'page.save', input: { name: 'Physique dashboard' } },
    { action: 'final', reply: 'Saved the view.', did: ['saved'] }
  ]);
  expect(savedView.reply).toMatch(/Saved/i);
  const latest = await personalLatest(pool(), workspace, person, 'Physique dashboard');
  expect(latest?.pageSpec.components.some(item => item.calculation === 'Deficit')).toBe(true);
}, 120_000);