import type { Pool } from 'pg';
import { z } from 'zod';

/** Stored privacy, AI tier, and bring-your-own-Drive preferences for a workspace. */
export const privacyPreferencesSchema = z.object({
  telemetryOptIn: z.boolean().default(false),
  aiTier: z.enum(['zero-training', 'standard', 'manual-only']).default('zero-training'),
  byoDriveEnabled: z.boolean().default(false),
  byoDriveFolder: z.string().trim().max(120).default('Vantage-Backups')
});

export type PrivacyPreferences = z.infer<typeof privacyPreferencesSchema>;

/** Partial patch accepted when updating stored privacy preferences. */
export const privacyPreferencesPatchSchema = z.strictObject({
  telemetryOptIn: z.boolean().optional(),
  aiTier: z.enum(['zero-training', 'standard', 'manual-only']).optional(),
  byoDriveEnabled: z.boolean().optional(),
  byoDriveFolder: z.string().trim().max(120).optional()
});

export type PrivacyPreferencesPatch = z.infer<typeof privacyPreferencesPatchSchema>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizePrivacyPreferences(raw: unknown): PrivacyPreferences {
  if (!isPlainRecord(raw)) {
    return privacyPreferencesSchema.parse({});
  }
  const clean: Record<string, unknown> = {};
  if (typeof raw.telemetryOptIn === 'boolean') {
    clean.telemetryOptIn = raw.telemetryOptIn;
  }
  if (raw.aiTier === 'zero-training' || raw.aiTier === 'standard' || raw.aiTier === 'manual-only') {
    clean.aiTier = raw.aiTier;
  }
  if (typeof raw.byoDriveEnabled === 'boolean') {
    clean.byoDriveEnabled = raw.byoDriveEnabled;
  }
  if (typeof raw.byoDriveFolder === 'string') {
    const trimmed = raw.byoDriveFolder.trim();
    if (trimmed.length <= 120) {
      clean.byoDriveFolder = trimmed;
    }
  }
  return privacyPreferencesSchema.parse(clean);
}

/** Reads privacy preferences from `personal_profile.value.privacy`, returning defaults when unset. */
export async function readPrivacyPreferences(pool: Pool, workspace: string): Promise<PrivacyPreferences> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace=$1',
    [workspace]
  );
  const record = isPlainRecord(rows[0]?.value) ? rows[0].value : {};
  return normalizePrivacyPreferences(record.privacy);
}

/**
 * Merges and persists privacy preferences under `personal_profile.value.privacy`
 * while preserving all other fields stored in `personal_profile.value`.
 */
export async function savePrivacyPreferences(
  pool: Pool,
  workspace: string,
  patch: unknown
): Promise<PrivacyPreferences> {
  const parsedPatch = privacyPreferencesPatchSchema.parse(patch);
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace=$1',
    [workspace]
  );
  const existingValue = isPlainRecord(rows[0]?.value) ? rows[0].value : {};
  const currentPrivacy = normalizePrivacyPreferences(existingValue.privacy);
  const nextPrivacy = privacyPreferencesSchema.parse({
    ...currentPrivacy,
    ...parsedPatch
  });
  const nextValue: Record<string, unknown> = {
    ...existingValue,
    privacy: nextPrivacy
  };
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(nextValue)]
  );
  return nextPrivacy;
}
