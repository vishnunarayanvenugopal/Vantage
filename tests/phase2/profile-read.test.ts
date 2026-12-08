import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import { profileInput, profileValueLimit, profileValueMap, readProfile, readStoredProfile, saveProfile } from '../../apps/health-web/src/profile-read.js';
import { rememberItem } from '../../apps/health-web/src/user-memory.js';

const workspace = 'profile-read-tests';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let owner: Pool | undefined;

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  owner = new Pool({ connectionString: database.ownerUrl });
}, 120_000);

afterAll(async () => {
  await owner?.end();
  await database?.close();
}, 60_000);

function pool(): Pool {
  if (!owner) throw new Error('database did not start');
  return owner;
}

it('reads the saved profile and fact, limit, and intent text', async () => {
  const db = pool();
  const person = 'reader';
  const saved = { heightCm: 180, age: 30, gender: 'male', goal: 'Stay near 75 kg' };
  await db.query(
    'INSERT INTO personal_profile(workspace, value) VALUES ($1, $2)',
    [workspace, JSON.stringify(saved)]
  );
  await rememberItem(db, workspace, person, { kind: 'fact', body: 'Lives in one city' }, { force: true });
  await rememberItem(db, workspace, person, { kind: 'limit', body: 'No late reminders' }, { force: true });
  await rememberItem(db, workspace, person, { kind: 'intent', body: 'Walk most days' }, { force: true });
  await rememberItem(db, workspace, person, { kind: 'preference', body: 'Short answers' }, { force: true });

  const profile = await readProfile(db, workspace, person);
  expect(profile.heightCm).toBe(180);
  expect(profile.age).toBe(30);
  expect(profile.gender).toBe('male');
  expect(profile.goal).toBe('Stay near 75 kg');
  expect(profile.facts).toEqual(expect.arrayContaining(['Lives in one city', 'No late reminders', 'Walk most days']));
  expect(profile.facts).not.toContain('Short answers');
});

const fixed = { heightCm: 170, age: 41, gender: 'female', goal: 'Keep going', activity: 1.4 } as const;

it('loads a profile stored before named values existed', async () => {
  const db = pool();
  const old = 'profile-read-old';
  await db.query('INSERT INTO personal_profile(workspace, value) VALUES ($1, $2)', [old, JSON.stringify({ heightCm: 165, age: 50, gender: 'female', goal: null })]);
  const profile = await readProfile(db, old, 'reader');
  expect(profile.heightCm).toBe(165);
  expect(profile.activity).toBeNull();
  expect(profile.values).toEqual([]);
  expect(profileValueMap(profile)).toEqual({ heightCm: 165, age: 50, gender: 'female' });
});

it('saves named values, returns them, and removes one', async () => {
  const db = pool();
  const space = 'profile-read-values';
  const saved = await saveProfile(db, space, {
    ...fixed,
    values: [{ name: '  amount per week ', value: 0.5, unit: ' units ' }, { name: 'monthly total', value: 1200 }]
  });
  expect(saved.values).toEqual([{ name: 'amount per week', value: 0.5, unit: 'units' }, { name: 'monthly total', value: 1200 }]);

  const profile = await readProfile(db, space, 'reader');
  expect(profile.values).toEqual(saved.values);
  expect(profileValueMap(profile)).toEqual({ ...fixed, 'amount per week': 0.5, 'monthly total': 1200 });

  // A client that does not send the list keeps what is stored.
  await saveProfile(db, space, { heightCm: 171, age: 41, gender: 'female', goal: null });
  expect((await readProfile(db, space, 'reader')).values).toHaveLength(2);

  await saveProfile(db, space, { ...fixed, values: [{ name: 'monthly total', value: 1300 }] });
  const after = await readProfile(db, space, 'reader');
  expect(after.values).toEqual([{ name: 'monthly total', value: 1300 }]);
  expect(profileValueMap(after)).not.toHaveProperty('amount per week');

  await saveProfile(db, space, { ...fixed, values: [] });
  expect((await readProfile(db, space, 'reader')).values).toEqual([]);
});

it('refuses names that are empty, too long, repeated, or a fixed field, and lists that are too long', () => {
  const tryValues = (values: unknown) => profileInput.safeParse({ ...fixed, values }).success;
  expect(tryValues([{ name: 'a', value: 1 }])).toBe(true);
  expect(tryValues([{ name: '   ', value: 1 }])).toBe(false);
  expect(tryValues([{ name: 'x'.repeat(41), value: 1 }])).toBe(false);
  expect(tryValues([{ name: 'Rate', value: 1 }, { name: ' rate', value: 2 }])).toBe(false);
  expect(tryValues([{ name: 'HeightCM', value: 1 }])).toBe(false);
  expect(tryValues([{ name: 'a', value: '1' }])).toBe(false);
  expect(tryValues([{ name: 'a', value: 1, extra: true }])).toBe(false);
  expect(tryValues(Array.from({ length: profileValueLimit + 1 }, (_, index) => ({ name: `n${index}`, value: index })))).toBe(false);
  expect(profileInput.safeParse(fixed).success).toBe(true);
  expect(readStoredProfile({ ...fixed, values: [{ name: 'age', value: 1 }, { name: 'ok', value: 2 }, 'junk'] }).values).toEqual([{ name: 'ok', value: 2 }]);
});
