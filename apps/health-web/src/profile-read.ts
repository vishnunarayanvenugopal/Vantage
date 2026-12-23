import type { Pool } from 'pg';
import { z } from 'zod';
import { listMemory } from './user-memory.js';

/** Fields saved by POST /api/profile into personal_profile.value. */
export type SavedProfile = {
  heightCm: number | null;
  age: number | null;
  gender: 'female' | 'male' | 'non-binary' | 'prefer-not-to-say' | null;
  goal: string | null;
  /** Activity factor, about 1.2 at rest to 1.9 very active. */
  activity: number | null;
  /** Optional plain-language tone, coaching, and reply style preference. */
  style?: string | null;
};

/** One named number the person added to the profile. Stored under `values` in personal_profile.value. */
export type ProfileValue = {
  name: string;
  value: number;
  /** Short unit text. Left out when the person gave none. */
  unit?: string;
};

/** What personal_profile.value holds. A record saved before `values` existed has no such key. */
export type StoredProfile = SavedProfile & { values: ProfileValue[] };

export const profileFixedFields = ['heightCm', 'age', 'gender', 'goal', 'activity'] as const;
export const profileValueLimit = 40;
const fixedNames = new Set(profileFixedFields.map(name => name.toLowerCase()));

const valueInput = z.strictObject({
  name: z.string().trim().min(1).max(40),
  value: z.number().finite(),
  unit: z.string().trim().max(20).nullable().optional()
});

/** Body accepted by POST /api/profile. `values` may be left out; the stored list is then kept. */
export const profileInput = z.strictObject({
  heightCm: z.number().positive().max(300).nullable(),
  age: z.number().int().positive().max(130).nullable(),
  gender: z.enum(['female', 'male', 'non-binary', 'prefer-not-to-say']).nullable(),
  goal: z.string().trim().max(800).nullable(),
  activity: z.number().min(1).max(2.5).nullable().optional(),
  style: z.string().trim().max(400).nullable().optional(),
  values: z.array(valueInput).max(profileValueLimit).optional()
}).superRefine((profile, context) => {
  const seen = new Set<string>();
  (profile.values ?? []).forEach((item, index) => {
    const key = item.name.toLowerCase();
    if (fixedNames.has(key)) context.addIssue({ code: 'custom', path: ['values', index, 'name'], message: `"${item.name}" is already a profile field. Use another name.` });
    else if (seen.has(key)) context.addIssue({ code: 'custom', path: ['values', index, 'name'], message: `"${item.name}" is listed twice. Each name can be used once.` });
    seen.add(key);
  });
});

export type ProfileInput = z.infer<typeof profileInput>;

export type ProfileRead = StoredProfile & {
  /** Plain text of memory rows whose kind is fact, limit, or intent. */
  facts: string[];
};

const genders = new Set(['female', 'male', 'non-binary', 'prefer-not-to-say']);

function emptyProfile(): SavedProfile {
  return { heightCm: null, age: null, gender: null, goal: null, activity: null };
}

function readSaved(value: unknown): SavedProfile {
  if (!value || typeof value !== 'object') return emptyProfile();
  const row = value as Record<string, unknown>;
  const heightCm = typeof row.heightCm === 'number' && Number.isFinite(row.heightCm) ? row.heightCm : null;
  const age = typeof row.age === 'number' && Number.isFinite(row.age) ? row.age : null;
  const gender = typeof row.gender === 'string' && genders.has(row.gender) ? row.gender as SavedProfile['gender'] : null;
  const goal = typeof row.goal === 'string' ? row.goal : null;
  const activity = typeof row.activity === 'number' && row.activity >= 1 && row.activity <= 2.5 ? row.activity : null;
  const style = typeof row.style === 'string' && row.style.trim() ? row.style.trim().slice(0, 400) : null;
  return style ? { heightCm, age, gender, goal, activity, style } : { heightCm, age, gender, goal, activity };
}

/** Reads the named values from a stored record. Entries that do not fit the rules are dropped. */
function readValues(value: unknown): ProfileValue[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const values: ProfileValue[] = [];
  for (const item of value) {
    if (values.length >= profileValueLimit) break;
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (!name || name.length > 40 || typeof row.value !== 'number' || !Number.isFinite(row.value)) continue;
    const key = name.toLowerCase();
    if (fixedNames.has(key) || seen.has(key)) continue;
    seen.add(key);
    const unit = typeof row.unit === 'string' ? row.unit.trim().slice(0, 20) : '';
    values.push(unit ? { name, value: row.value, unit } : { name, value: row.value });
  }
  return values;
}

/** Turns any stored record, old or new, into the full stored shape. */
export function readStoredProfile(value: unknown): StoredProfile {
  const values = value && typeof value === 'object' ? readValues((value as Record<string, unknown>).values) : [];
  return { ...readSaved(value), values };
}

/**
 * One name -> value map for calculations: the fixed fields that are set, then the named values.
 * Fields that are not set are left out, so a missing name means the value is missing.
 */
export function profileValueMap(profile: SavedProfile & { values?: ProfileValue[] }): Record<string, number | string> {
  const map: Record<string, number | string> = {};
  for (const field of profileFixedFields) {
    const value = profile[field];
    if (value !== null && value !== undefined) map[field] = value;
  }
  for (const item of profile.values ?? []) map[item.name] = item.value;
  return map;
}

/**
 * Stores the profile for a workspace and returns what was stored.
 * When `values` is left out, the named values already stored are kept.
 */
export async function saveProfile(pool: Pool, workspace: string, input: unknown): Promise<StoredProfile> {
  const parsed = profileInput.parse(input);
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  const rawExisting = rows[0]?.value && typeof rows[0].value === 'object' && !Array.isArray(rows[0].value)
    ? (rows[0].value as Record<string, unknown>)
    : {};
  const existing = readStoredProfile(rawExisting);
  const values = parsed.values ? readValues(parsed.values) : existing.values;
  const style = parsed.style === undefined
    ? (existing.style ?? null)
    : (parsed.style && parsed.style.trim() ? parsed.style.trim().slice(0, 400) : null);
  const stored: StoredProfile = {
    heightCm: parsed.heightCm, age: parsed.age, gender: parsed.gender, goal: parsed.goal,
    activity: parsed.activity ?? null,
    ...(style ? { style } : {}),
    values
  };
  const merged = { ...rawExisting, ...stored };
  if (!style) delete merged.style;
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(merged)]
  );
  return stored;
}

export async function readProfile(pool: Pool, workspace: string, owner: string): Promise<ProfileRead> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  const saved = readStoredProfile(rows[0]?.value);
  const memory = await listMemory(pool, workspace, owner);
  const facts = memory
    .filter(item => item.kind === 'fact' || item.kind === 'limit' || item.kind === 'intent')
    .map(item => item.body);
  return { ...saved, facts };
}
