import { randomUUID, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  importJournalIntoTables, listStarters, starterContract, syncJournalIntoExistingTables
} from '../../apps/health-web/src/journal-to-tracker.js';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import { startWeb } from '../../apps/health-web/src/server.js';
import { listEntries, listTrackers } from '../../apps/health-web/src/trackers.js';

const workspace = 'personal-0000000000000001';
const ownerName = 'owner';
const password = 'synthetic-starter-pass';
const salt = '0123456789abcdef0123456789abcdef';
const accounts = [{ username: ownerName, workspace, salt, digest: scryptSync(password, salt, 64).toString('hex') }];
const starterNames = ['Meals', 'Weight', 'Spending', 'Budgets', 'Investments', 'Career', 'Workouts', 'Body training', 'Daily routine', 'Insurance', 'Cards'];

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;
let admin: Pool | undefined;

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  admin = new Pool({ connectionString: database.ownerUrl });
  await admin.query("UPDATE runtime_identity SET workspace=$1 WHERE role_name='health_personal_runtime'", [workspace]);
  await admin.query('UPDATE personal_release SET workspace=$1', [workspace]);
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await admin?.end();
  await database?.close();
}, 60_000);

function pool(): Pool {
  if (!runtime) throw new Error('database did not start');
  return runtime;
}

function foodEntry(name: string, nutrients: Record<string, number>) {
  return {
    localDate: '2026-11-25',
    occurredAt: '2026-11-25T02:30:00.000Z',
    timeZone: 'Asia/Kolkata',
    snapshot: {
      reference: { name },
      quantity: { amount: 250, unit: 'ml' },
      nutrients
    }
  };
}

const finance = {
  transactions: [{
    id: 'a0000000-0000-4000-8000-000000000001', date: '2026-11-20', kind: 'expense', group: 'Essentials',
    category: 'Groceries', description: 'Synthetic grocery', account: 'Test account', toAccount: '',
    amountMinor: 12550, currency: 'INR', status: 'posted', source: 'manual'
  }],
  budgets: [],
  holdings: []
};

const contractCount = async () =>
  Number((await pool().query('SELECT count(*)::int AS n FROM tracker_contracts')).rows[0].n);

it('lists the starters from the data file and keeps their definitions out of the code', () => {
  const starters = listStarters();
  expect(starters.map(item => item.name)).toEqual(starterNames);
  for (const starter of starters) {
    expect(starter.description.length).toBeGreaterThan(0);
    expect(starter.fields.some(field => field.name === starter.timeField)).toBe(true);
  }
  expect(starters.find(item => item.name === 'Meals')?.fields.map(field => field.name)).toEqual([
    'on_date', 'name', 'amount', 'unit', 'energy_kcal', 'protein_g', 'fat_g', 'carbs_g', 'fiber_g'
  ]);
  expect(starters.find(item => item.name === 'Spending')?.fields.find(field => field.name === 'kind')?.choices)
    .toEqual(['expense', 'income', 'transfer', 'investment']);
  expect(starterContract('weight')?.fields).toEqual([
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'weight', label: 'Weight', type: 'number', unit: 'kg', required: true },
    { name: 'visceral_fat', label: 'Visceral fat', type: 'number', required: false },
    { name: 'body_fat', label: 'Body fat', type: 'number', unit: 'kg', required: false },
    { name: 'body_fat_pct', label: 'Body fat percentage', type: 'percent', unit: '%', required: false },
    { name: 'muscle_pct', label: 'Muscle mass percentage', type: 'percent', unit: '%', required: false },
    { name: 'lean_body_mass', label: 'Lean body mass', type: 'number', unit: 'kg', required: false }
  ]);
  expect(starterContract('Reading')).toBeUndefined();

  const source = readFileSync('apps/health-web/src/journal-to-tracker.ts', 'utf8');
  for (const word of [...starterNames, 'on_date', 'energy_kcal', 'weightKg', 'amountMinor']) {
    expect(source, word).not.toMatch(new RegExp(`['"\`]${word}['"\`]`));
  }
  expect(source).not.toMatch(/trackerContract\.parse\(\{\s*name: '/);
});

it('gives a new person no tables at startup, at sign-in, or when a journal is saved', async () => {
  await pool().query(
    'INSERT INTO food_entries (workspace, retry_key, fingerprint, entry) VALUES ($1,$2,$3,$4)',
    [workspace, 'meal-old', 'meal-old', JSON.stringify(foodEntry('milk', { energyKcal: 150, proteinG: 8, fatG: 8, carbsG: 12 }))]
  );
  await pool().query(
    'INSERT INTO weight_measurements (workspace, owner, retry_key, fingerprint, entry) VALUES ($1,$2,$3,$4,$5)',
    [workspace, ownerName, 'weigh-old', 'weigh-old', JSON.stringify({
      localDate: '2026-11-25', occurredAt: '2026-11-25T02:00:00.000Z', timeZone: 'Asia/Kolkata', weightKg: 80
    })]
  );
  if (!database?.personalUrl) throw new Error('database did not start');
  const web = await startWeb(database.personalUrl(), accounts, 0, undefined, undefined, 'personal');
  try {
    const call = (path: string, cookie = '', data?: unknown) => fetch(web.url + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { cookie, origin: web.url, 'content-type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) })
    });
    const signedIn = await call('/api/login', '', { username: ownerName, password });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
    const saved = await call('/api/personal/journals/finance', cookie, { revision: 0, value: finance });
    expect(saved.status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 500));
    const listed = await (await call('/api/trackers', cookie)).json() as { trackers: unknown[] };
    expect(listed.trackers).toEqual([]);
  } finally {
    await web.close();
  }
  expect(await contractCount()).toBe(0);
  expect(await syncJournalIntoExistingTables(pool(), workspace, ownerName)).toEqual({ tables: [] });
  expect(await contractCount()).toBe(0);
}, 60_000);

const priorId = randomUUID();
const priorEntry = randomUUID();
const priorFields = [
  { name: 'on_date', label: 'Date', type: 'date', required: true },
  { name: 'name', label: 'Name', type: 'text', required: true },
  { name: 'amount', label: 'Amount', type: 'number', required: true },
  { name: 'unit', label: 'Unit', type: 'text', required: true },
  { name: 'energy_kcal', label: 'Energy', type: 'number', required: false }
];

it('leaves an existing table as it is and only adds new old rows to it', async () => {
  await pool().query(
    `INSERT INTO tracker_contracts (id, workspace, owner, name, version, time_field, fields)
     VALUES ($1,$2,$3,'Meals',1,'on_date',$4::jsonb)`,
    [priorId, workspace, ownerName, JSON.stringify(priorFields)]
  );
  await pool().query(
    `INSERT INTO tracker_entries (id, workspace, owner, writer, tracker_id, contract_version, occurred_at, time_zone, values, retry_key)
     VALUES ($1,$2,$3,$3,$4,1,'2026-11-25T02:30:00.000Z','Asia/Kolkata',$5::jsonb,'meal:meal-old')`,
    [priorEntry, workspace, ownerName, priorId, JSON.stringify({
      on_date: '2026-11-25', name: 'milk', amount: 250, unit: 'ml', energy_kcal: 150
    })]
  );
  await pool().query(
    'INSERT INTO food_entries (workspace, retry_key, fingerprint, entry) VALUES ($1,$2,$3,$4)',
    [workspace, 'meal-new', 'meal-new', JSON.stringify(foodEntry('eggs', { energyKcal: 140, proteinG: 12, fatG: 10, carbsG: 1 }))]
  );

  const synced = await syncJournalIntoExistingTables(pool(), workspace, ownerName);
  expect(synced).toEqual({ tables: [{ name: 'Meals', created: false, copied: 2, added: 1 }] });

  const contracts = await pool().query('SELECT id, name, version, fields FROM tracker_contracts');
  expect(contracts.rows).toEqual([{ id: priorId, name: 'Meals', version: 1, fields: priorFields }]);
  const rows = await listEntries(pool(), workspace, ownerName, 'Meals', '2026-11-01T00:00:00.000Z', 20);
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.id === priorEntry)?.values).toEqual({
    on_date: '2026-11-25', name: 'milk', amount: 250, unit: 'ml', energy_kcal: 150
  });
  expect(rows.find(row => row.values.name === 'eggs')?.values).toEqual({
    on_date: '2026-11-25', name: 'eggs', amount: 250, unit: 'ml', energy_kcal: 140
  });

  const again = await syncJournalIntoExistingTables(pool(), workspace, ownerName);
  expect(again).toEqual({ tables: [{ name: 'Meals', created: false, copied: 2, added: 0 }] });
  expect(await contractCount()).toBe(1);
});

it('copies old rows once when the person starts the import, and adds nothing the second time', async () => {
  const first = await importJournalIntoTables(pool(), workspace, ownerName);
  expect(first.tables).toEqual([
    { name: 'Meals', created: false, copied: 2, added: 0 },
    { name: 'Weight', created: true, copied: 1, added: 1 },
    { name: 'Spending', created: true, copied: 1, added: 1 },
    { name: 'Budgets', created: false, copied: 0, added: 0 },
    { name: 'Investments', created: false, copied: 0, added: 0 },
    { name: 'Career', created: false, copied: 0, added: 0 },
    { name: 'Workouts', created: false, copied: 0, added: 0 },
    { name: 'Body training', created: false, copied: 0, added: 0 },
    { name: 'Daily routine', created: false, copied: 0, added: 0 },
    { name: 'Insurance', created: false, copied: 0, added: 0 },
    { name: 'Cards', created: false, copied: 0, added: 0 }
  ]);

  const trackers = await listTrackers(pool(), workspace, ownerName);
  expect(trackers.map(tracker => tracker.name).sort()).toEqual(['Meals', 'Spending', 'Weight']);
  expect(trackers.find(tracker => tracker.name === 'Meals')?.fields.map(field => field.name)).toEqual([
    'on_date', 'name', 'amount', 'unit', 'energy_kcal', 'protein_g', 'fat_g', 'carbs_g', 'fiber_g'
  ]);
  const meals = await listEntries(pool(), workspace, ownerName, 'Meals', '2026-11-01T00:00:00.000Z', 20);
  expect(meals).toHaveLength(2);
  expect(meals.find(row => row.values.name === 'milk')?.values).toMatchObject({
    protein_g: 8, fat_g: 8, carbs_g: 12, energy_kcal: 150
  });
  expect(meals.find(row => row.values.name === 'eggs')?.values).toMatchObject({
    protein_g: 12, fat_g: 10, carbs_g: 1
  });
  const kept = await pool().query(
    'SELECT id FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND retry_key=$3',
    [workspace, ownerName, 'meal:meal-old']
  );
  expect(kept.rows.map(row => row.id)).toEqual([priorEntry]);
  const weight = await listEntries(pool(), workspace, ownerName, 'Weight', '2026-11-01T00:00:00.000Z', 20);
  expect(weight.map(row => row.values)).toEqual([{ on_date: '2026-11-25', weight: 80 }]);
  const spending = await listEntries(pool(), workspace, ownerName, 'Spending', '2026-11-01T00:00:00.000Z', 20);
  expect(spending.map(row => row.values)).toEqual([{
    on_date: '2026-11-20', kind: 'expense', group: 'Essentials', category: 'Groceries',
    description: 'Synthetic grocery', amount: 125.5, account: 'Test account', status: 'posted'
  }]);

  const before = await pool().query('SELECT id, values FROM tracker_entries ORDER BY id');
  const contractsBefore = await contractCount();
  const second = await importJournalIntoTables(pool(), workspace, ownerName);
  expect(second.tables.every(table => !table.created && table.added === 0)).toBe(true);
  expect(second.tables.map(table => table.copied)).toEqual([2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  const after = await pool().query('SELECT id, values FROM tracker_entries ORDER BY id');
  expect(after.rows).toEqual(before.rows);
  expect(await contractCount()).toBe(contractsBefore);
});

it('imports only the starters that are named and refuses an unknown name', async () => {
  const one = await importJournalIntoTables(pool(), workspace, ownerName, ['weight']);
  expect(one.tables).toEqual([{ name: 'Weight', created: false, copied: 1, added: 0 }]);
  await expect(importJournalIntoTables(pool(), workspace, ownerName, ['Reading'])).rejects.toThrow('No starter named Reading.');
});

it('skips duplicate stored entries with identical timestamp and values under a different retry key', async () => {
  await pool().query(
    'INSERT INTO weight_measurements (workspace, owner, retry_key, fingerprint, entry) VALUES ($1,$2,$3,$4,$5)',
    [workspace, ownerName, 'weigh-dup', 'weigh-dup', JSON.stringify({
      localDate: '2026-11-25', occurredAt: '2026-11-25T02:00:00.000Z', timeZone: 'Asia/Kolkata', weightKg: 80
    })]
  );
  const synced = await syncJournalIntoExistingTables(pool(), workspace, ownerName);
  expect(synced.tables.find(item => item.name === 'Weight')?.added).toBe(0);
  const rows = await listEntries(pool(), workspace, ownerName, 'Weight', '2026-11-01T00:00:00.000Z', 20);
  expect(rows).toHaveLength(1);
});
