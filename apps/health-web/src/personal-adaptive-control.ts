import type { Pool } from 'pg';

/**
 * Operator kill switch for the personal adaptive lane.
 *
 * The switch only gates adaptive requests and rollout. The pinned personal
 * dashboard, saved views and trusted data-entry forms keep working while it is
 * off. The state is a single row so an operator can flip it without a deploy.
 */

export type AdaptiveControl = {
  enabled: boolean;
  reason: string | null;
  updatedAt: string;
  updatedBy: string | null;
};

export const adaptiveControlSql = 'governance/personal-stable/002-personal-adaptive-control.sql';

export async function readAdaptiveControl(pool: Pick<Pool, 'query'>): Promise<AdaptiveControl> {
  try {
    const { rows } = await pool.query(
      'SELECT enabled, reason, updated_at, updated_by FROM personal_adaptive_control WHERE singleton'
    );
    const row = rows[0] as { enabled: boolean; reason: string | null; updated_at: string; updated_by: string | null } | undefined;
    if (!row) return { enabled: true, reason: null, updatedAt: new Date(0).toISOString(), updatedBy: null };
    return { enabled: row.enabled, reason: row.reason, updatedAt: row.updated_at, updatedBy: row.updated_by };
  } catch (error) {
    // An un-migrated personal database has no control table yet. Treat the
    // adaptive lane as enabled so the existing dashboard keeps working; the
    // migration preflight installs the real switch.
    if ((error as { code?: string }).code === '42P01') {
      return { enabled: true, reason: null, updatedAt: new Date(0).toISOString(), updatedBy: null };
    }
    throw error;
  }
}

export async function setAdaptiveControl(
  pool: Pool,
  input: { enabled: boolean; reason: string; updatedBy: string }
): Promise<AdaptiveControl> {
  await pool.query(
    `UPDATE personal_adaptive_control
        SET enabled=$1, reason=$2, updated_by=$3, updated_at=now()
      WHERE singleton`,
    [input.enabled, input.reason, input.updatedBy]
  );
  return readAdaptiveControl(pool);
}

/** True when adaptive requests/rollout are allowed. Missing row means enabled. */
export async function adaptiveLaneEnabled(pool: Pick<Pool, 'query'>): Promise<boolean> {
  return (await readAdaptiveControl(pool)).enabled;
}
