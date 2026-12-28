import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { cleanDisplayNameFromUsername } from './location-sharing.js';
import { dispatchNotificationToChannels } from './reminder-notifications.js';
import { selectTrackerEntries } from './store-adapter.js';
import { evaluateGoal, listGoals, resolveEffectiveGoals, tableGoal, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { listTrackers, trackerContract } from './trackers.js';

/**
 * Consent-Based Family Care & Threshold Sharing (Extending Trusted Relationships).
 *
 * Strict Security & Privacy Model:
 * 1. ONLY the data owner (`ownerWorkspace`, `ownerUsername`) can grant, modify, or revoke a share.
 * 2. Private tables are NEVER exposed — only tables explicitly listed in `sharedTables` are summarized.
 * 3. Viewers never query raw `tracker_entries` directly; they read only the owner-computed `sharedSnapshot`
 *    stored on `family_care_shares` (works across single or distinct personal workspaces under RLS).
 * 4. Optional Threshold & Inactivity Care Alerts notify the trusted viewer when a newly recorded entry
 *    breaches an opted-in threshold or when an opted-in daily table goes unlogged past `inactivityHours`.
 *
 * Code knows shapes; data knows subjects. Zero subject words live here.
 */

export type CareThresholdRule = {
  tableName: string;
  field: string;
  min?: number | null | undefined;
  max?: number | null | undefined;
  label?: string | undefined;
};

export type SharedTableDigest = {
  tableName: string;
  lastRecordedDate: string | null;
  lastRecordedTime: string | null;
  lastUpdatedIso: string | null;
  metrics: Array<{
    field: string;
    label: string;
    unit: string;
    latestValue: number;
    avg7Value: number | null;
    goalStatus: 'ok' | 'breach' | 'none';
    targetLabel: string;
  }>;
};

export type FamilyCareShare = {
  id: string;
  ownerWorkspace: string;
  ownerUsername: string;
  ownerDisplayName: string;
  viewerWorkspace: string;
  viewerUsername: string;
  relationLabel: string;
  sharedTables: string[];
  alertOnGoalBreach: boolean;
  inactivityHours: number | null;
  thresholds: CareThresholdRule[];
  sharedSnapshot: {
    generatedAt?: string;
    tables?: SharedTableDigest[];
  };
  snapshotUpdatedAt: string | null;
  enabled: boolean;
};

const checkedPools = new WeakSet<Pool>();
const numericTypes = new Set<string>(['number', 'count', 'duration', 'money', 'percent', 'rating']);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export async function ensureFamilyCareTables(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM family_care_shares LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Fallback for local test pools
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS family_care_shares (
        id uuid PRIMARY KEY,
        owner_workspace text NOT NULL,
        owner_username text NOT NULL,
        owner_display_name text NOT NULL,
        viewer_workspace text NOT NULL,
        viewer_username text NOT NULL,
        relation_label text NOT NULL DEFAULT '',
        shared_tables text[] NOT NULL DEFAULT ARRAY[]::text[],
        alert_on_goal_breach boolean NOT NULL DEFAULT true,
        inactivity_hours integer,
        thresholds jsonb NOT NULL DEFAULT '[]'::jsonb,
        shared_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
        snapshot_updated_at timestamptz,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (owner_workspace, owner_username, viewer_workspace, viewer_username)
      );
    `);
    checkedPools.add(pool);
  } catch {
    // Relies on 042 migration
  }
}

function mapShareRow(row: Record<string, unknown>): FamilyCareShare {
  return {
    id: String(row.id),
    ownerWorkspace: String(row.owner_workspace ?? ''),
    ownerUsername: String(row.owner_username ?? ''),
    ownerDisplayName: String(row.owner_display_name ?? ''),
    viewerWorkspace: String(row.viewer_workspace ?? ''),
    viewerUsername: String(row.viewer_username ?? ''),
    relationLabel: String(row.relation_label ?? ''),
    sharedTables: Array.isArray(row.shared_tables) ? (row.shared_tables as unknown[]).map(String) : [],
    alertOnGoalBreach: row.alert_on_goal_breach !== false,
    inactivityHours: row.inactivity_hours != null ? Number(row.inactivity_hours) : null,
    thresholds: Array.isArray(row.thresholds) ? (row.thresholds as CareThresholdRule[]) : [],
    sharedSnapshot:
      row.shared_snapshot && typeof row.shared_snapshot === 'object' && !Array.isArray(row.shared_snapshot)
        ? (row.shared_snapshot as FamilyCareShare['sharedSnapshot'])
        : {},
    snapshotUpdatedAt:
      row.snapshot_updated_at instanceof Date
        ? row.snapshot_updated_at.toISOString()
        : typeof row.snapshot_updated_at === 'string'
          ? row.snapshot_updated_at
          : null,
    enabled: row.enabled !== false
  };
}

async function resolveViewerWorkspace(
  pool: Pool,
  fallbackWorkspace: string,
  viewerUsername: string
): Promise<{ workspace: string; canonicalUsername: string }> {
  const clean = viewerUsername.trim();
  const res = await pool
    .query<{ workspace: string; owner: string }>(
      `SELECT workspace, owner FROM tracker_contracts
        WHERE lower(owner) = lower($1)
        LIMIT 1`,
      [clean]
    )
    .catch(() => ({ rows: [] as Array<{ workspace: string; owner: string }> }));
  if (res.rows[0]) {
    return { workspace: res.rows[0].workspace, canonicalUsername: res.rows[0].owner };
  }
  const relRes = await pool
    .query<{ viewer_workspace: string; viewer_username: string }>(
      `SELECT viewer_workspace, viewer_username FROM location_relationships
        WHERE lower(viewer_username) = lower($1) OR lower(relation_label) = lower($1)
        LIMIT 1`,
      [clean]
    )
    .catch(() => ({ rows: [] as Array<{ viewer_workspace: string; viewer_username: string }> }));
  if (relRes.rows[0]) {
    return {
      workspace: relRes.rows[0].viewer_workspace,
      canonicalUsername: relRes.rows[0].viewer_username
    };
  }
  return { workspace: fallbackWorkspace, canonicalUsername: clean };
}

/** Compute a sanitized read-only summary snapshot strictly for the owner's explicitly shared tables. */
export async function buildOwnerSharedSnapshot(
  pool: Pool,
  ownerWorkspace: string,
  ownerUsername: string,
  sharedTables: readonly string[]
): Promise<{ generatedAt: string; tables: SharedTableDigest[] }> {
  const wanted = new Set(sharedTables.map(t => t.trim().toLowerCase()).filter(Boolean));
  if (!wanted.size) return { generatedAt: new Date().toISOString(), tables: [] };

  const trackers = await listTrackers(pool, ownerWorkspace, ownerUsername);
  const digests: SharedTableDigest[] = [];

  for (const tr of trackers) {
    if (!wanted.has(tr.name.toLowerCase())) continue;
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const stored = await selectTrackerEntries(
      pool,
      ownerWorkspace,
      ownerUsername,
      tr.name,
      '1970-01-01T00:00:00.000Z',
      45
    ).catch(() => []);

    const latest = stored[0];
    if (!latest) {
      digests.push({
        tableName: tr.name,
        lastRecordedDate: null,
        lastRecordedTime: null,
        lastUpdatedIso: null,
        metrics: []
      });
      continue;
    }

    const recDate = String(latest.values?.[contract.timeField] ?? '').slice(0, 10) || null;
    const timeF = contract.fields.find(f => f.type === 'time')?.name ?? null;
    const recTime = timeF && latest.values?.[timeF] != null ? String(latest.values[timeF]) : null;

    const storedGoals = await listGoals(pool, ownerWorkspace, ownerUsername, tr.id).catch(() => [] as TableGoal[]);
    const allGoals = resolveEffectiveGoals(storedGoals, contract);
    const tableRows: TableRow[] = stored.map(e => ({
      id: e.id,
      at: e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt),
      values: e.values
    }));

    const metrics: SharedTableDigest['metrics'] = [];
    for (const f of contract.fields) {
      if (f.name === contract.timeField || !numericTypes.has(f.type)) continue;
      const num = Number(latest.values?.[f.name]);
      if (!Number.isFinite(num)) continue;

      const recentVals = stored
        .slice(0, 7)
        .map(r => Number(r.values?.[f.name]))
        .filter(v => Number.isFinite(v));
      const avg7 =
        recentVals.length >= 2
          ? round2(recentVals.reduce((a, b) => a + b, 0) / recentVals.length)
          : null;

      const g = allGoals.find(goal => goal.field === f.name);
      let goalStatus: 'ok' | 'breach' | 'none' = 'none';
      let targetLabel = '';
      if (g && recDate) {
        const parsedGoal = tableGoal.safeParse({
          ...g,
          id: (g as { id?: string }).id ?? '00000000-0000-4000-8000-000000000001',
          workspace: ownerWorkspace,
          owner: ownerUsername,
          table: tr.id,
          createdAt: `${recDate}T00:00:00.000Z`
        });
        if (parsedGoal.success) {
          const ev = evaluateGoal(contract, tableRows, parsedGoal.data, recDate);
          goalStatus = ev.relation === 'met' || ev.relation === 'inside' ? 'ok' : 'breach';
        }
        targetLabel =
          g.comparator === 'between' && typeof g.valueHigh === 'number'
            ? `${g.value}–${g.valueHigh}${f.unit ? ' ' + f.unit : ''}`
            : `${g.comparator === 'at-most' ? '≤' : '≥'} ${g.value}${f.unit ? ' ' + f.unit : ''}`;
      }

      metrics.push({
        field: f.name,
        label: f.label || f.name,
        unit: f.unit ?? '',
        latestValue: round2(num),
        avg7Value: avg7,
        goalStatus,
        targetLabel
      });
      if (metrics.length >= 8) break;
    }

    digests.push({
      tableName: tr.name,
      lastRecordedDate: recDate,
      lastRecordedTime: recTime,
      lastUpdatedIso: latest.occurredAt instanceof Date ? latest.occurredAt.toISOString() : String(latest.occurredAt),
      metrics
    });
  }

  return { generatedAt: new Date().toISOString(), tables: digests };
}

/** Owner grants or updates a Family Care & Threshold Share for a trusted viewer. */
export async function upsertFamilyCareShare(
  pool: Pool,
  ownerWorkspace: string,
  ownerUsername: string,
  input: {
    viewerUsername: string;
    relationLabel?: string | undefined;
    ownerDisplayName?: string | undefined;
    sharedTables: string[];
    alertOnGoalBreach?: boolean | undefined;
    inactivityHours?: number | null | undefined;
    thresholds?: CareThresholdRule[] | undefined;
    enabled?: boolean | undefined;
  }
): Promise<FamilyCareShare> {
  await ensureFamilyCareTables(pool);
  const resolvedViewer = await resolveViewerWorkspace(pool, ownerWorkspace, input.viewerUsername);
  if (
    resolvedViewer.workspace === ownerWorkspace &&
    resolvedViewer.canonicalUsername.toLowerCase() === ownerUsername.toLowerCase()
  ) {
    throw new Error('Cannot create a family share with your own account');
  }

  const cleanTables = [...new Set(input.sharedTables.map(t => t.trim()).filter(Boolean))].slice(0, 25);
  const snapshot = await buildOwnerSharedSnapshot(pool, ownerWorkspace, ownerUsername, cleanTables);
  const displayName = (input.ownerDisplayName?.trim() || cleanDisplayNameFromUsername(ownerUsername)).slice(0, 60);
  const relationLabel = (input.relationLabel?.trim() || 'Family').slice(0, 40);
  const id = randomUUID();

  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO family_care_shares
       (id, owner_workspace, owner_username, owner_display_name, viewer_workspace, viewer_username,
        relation_label, shared_tables, alert_on_goal_breach, inactivity_hours, thresholds,
        shared_snapshot, snapshot_updated_at, enabled, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text[],$9,$10,$11::jsonb,$12::jsonb,now(),$13,now())
     ON CONFLICT (owner_workspace, owner_username, viewer_workspace, viewer_username)
     DO UPDATE SET
       owner_display_name = EXCLUDED.owner_display_name,
       relation_label = EXCLUDED.relation_label,
       shared_tables = EXCLUDED.shared_tables,
       alert_on_goal_breach = EXCLUDED.alert_on_goal_breach,
       inactivity_hours = EXCLUDED.inactivity_hours,
       thresholds = EXCLUDED.thresholds,
       shared_snapshot = EXCLUDED.shared_snapshot,
       snapshot_updated_at = now(),
       enabled = EXCLUDED.enabled,
       updated_at = now()
     RETURNING *`,
    [
      id,
      ownerWorkspace,
      ownerUsername,
      displayName,
      resolvedViewer.workspace,
      resolvedViewer.canonicalUsername,
      relationLabel,
      cleanTables,
      input.alertOnGoalBreach ?? true,
      input.inactivityHours ?? null,
      JSON.stringify(input.thresholds ?? []),
      JSON.stringify(snapshot),
      input.enabled ?? true
    ]
  );

  return mapShareRow(rows[0]!);
}

export async function revokeFamilyCareShare(
  pool: Pool,
  ownerWorkspace: string,
  ownerUsername: string,
  idOrViewer: string
): Promise<boolean> {
  await ensureFamilyCareTables(pool);
  const clean = idOrViewer.trim();
  if (/^[0-9a-f-]{36}$/i.test(clean)) {
    const { rowCount } = await pool.query(
      'DELETE FROM family_care_shares WHERE id = $1 AND owner_workspace = $2 AND lower(owner_username) = lower($3)',
      [clean, ownerWorkspace, ownerUsername]
    );
    if ((rowCount ?? 0) > 0) return true;
  }
  const { rowCount } = await pool.query(
    `DELETE FROM family_care_shares
      WHERE owner_workspace = $1
        AND lower(owner_username) = lower($2)
        AND (lower(viewer_username) = lower($3) OR lower(relation_label) = lower($3))`,
    [ownerWorkspace, ownerUsername, clean]
  );
  return (rowCount ?? 0) > 0;
}

/** List both outgoing shares I granted AND incoming read-only family summaries shared with me. */
export async function listFamilyCareStatus(
  pool: Pool,
  workspace: string,
  username: string
): Promise<{
  myTables: string[];
  sharingWith: FamilyCareShare[];
  sharedWithMe: FamilyCareShare[];
}> {
  await ensureFamilyCareTables(pool);
  const [trackers, outRes, inRes] = await Promise.all([
    listTrackers(pool, workspace, username).catch(() => []),
    pool.query<Record<string, unknown>>(
      `SELECT * FROM family_care_shares
        WHERE owner_workspace = $1 AND lower(owner_username) = lower($2)
        ORDER BY created_at ASC`,
      [workspace, username]
    ),
    pool.query<Record<string, unknown>>(
      `SELECT * FROM family_care_shares
        WHERE viewer_workspace = $1 AND lower(viewer_username) = lower($2) AND enabled = true
        ORDER BY created_at ASC`,
      [workspace, username]
    )
  ]);

  // Refresh outgoing snapshots on read so viewers always have current numbers
  const sharingWith: FamilyCareShare[] = [];
  for (const r of outRes.rows) {
    const mapped = mapShareRow(r);
    if (mapped.enabled && mapped.sharedTables.length > 0) {
      const fresh = await buildOwnerSharedSnapshot(pool, workspace, username, mapped.sharedTables).catch(() => null);
      if (fresh) {
        mapped.sharedSnapshot = fresh;
        await pool
          .query(
            'UPDATE family_care_shares SET shared_snapshot = $2::jsonb, snapshot_updated_at = now() WHERE id = $1',
            [mapped.id, JSON.stringify(fresh)]
          )
          .catch(() => null);
      }
    }
    sharingWith.push(mapped);
  }

  // Also refresh incoming snapshots if the owner is in the same workspace
  const sharedWithMe: FamilyCareShare[] = [];
  for (const r of inRes.rows) {
    const mapped = mapShareRow(r);
    if (mapped.ownerWorkspace === workspace && mapped.sharedTables.length > 0) {
      const fresh = await buildOwnerSharedSnapshot(
        pool,
        mapped.ownerWorkspace,
        mapped.ownerUsername,
        mapped.sharedTables
      ).catch(() => null);
      if (fresh) mapped.sharedSnapshot = fresh;
    }
    sharedWithMe.push(mapped);
  }

  return {
    myTables: trackers.map(t => t.name),
    sharingWith,
    sharedWithMe
  };
}

/**
 * Evaluate Family Care shares whenever an owner records or syncs an entry:
 * 1. Refreshes `shared_snapshot` for all active shares covering that table.
 * 2. Checks custom `thresholds` (and optional `alertOnGoalBreach` for `entry`-period / explicit limits)
 *    and dispatches a respectful care notification to the linked family viewer!
 */
export async function evaluateFamilyCareOnEntry(
  pool: Pool,
  ownerWorkspace: string,
  ownerUsername: string,
  tableName: string,
  values: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  await ensureFamilyCareTables(pool);
  const { rows } = await pool
    .query<Record<string, unknown>>(
      `SELECT * FROM family_care_shares
        WHERE owner_workspace = $1
          AND lower(owner_username) = lower($2)
          AND enabled = true`,
      [ownerWorkspace, ownerUsername]
    )
    .catch(() => ({ rows: [] as Record<string, unknown>[] }));

  if (!rows.length) return 0;

  let alertsSent = 0;
  for (const raw of rows) {
    const share = mapShareRow(raw);
    const coversTable = share.sharedTables.some(t => t.toLowerCase() === tableName.toLowerCase());
    if (!coversTable) continue;

    const fresh = await buildOwnerSharedSnapshot(pool, ownerWorkspace, ownerUsername, share.sharedTables).catch(
      () => null
    );
    if (fresh) {
      await pool
        .query(
          'UPDATE family_care_shares SET shared_snapshot = $2::jsonb, snapshot_updated_at = now() WHERE id = $1',
          [share.id, JSON.stringify(fresh)]
        )
        .catch(() => null);
    }

    const breaches: string[] = [];

    // 1. Check explicit custom care thresholds on this table
    for (const rule of share.thresholds) {
      if (rule.tableName.toLowerCase() !== tableName.toLowerCase()) continue;
      const num = Number(values[rule.field]);
      if (!Number.isFinite(num)) continue;
      const lbl = rule.label || rule.field;
      if (typeof rule.max === 'number' && num > rule.max) {
        breaches.push(`${lbl}: ${round2(num)} (above ${rule.max})`);
      } else if (typeof rule.min === 'number' && num < rule.min) {
        breaches.push(`${lbl}: ${round2(num)} (below ${rule.min})`);
      }
    }

    // 2. Check immediate out-of-range metric breaches from fresh table digest if alertOnGoalBreach is enabled
    //    (only for single-entry state readings, never partial morning additive totals!)
    if (!breaches.length && share.alertOnGoalBreach && fresh) {
      const digest = fresh.tables.find(t => t.tableName.toLowerCase() === tableName.toLowerCase());
      if (digest) {
        for (const m of digest.metrics) {
          if (m.goalStatus === 'breach' && m.targetLabel.startsWith('≤')) {
            const cap = Number(m.targetLabel.replace(/[^0-9.-]/g, ''));
            // Only alert on meaningful >12% excursions above upper threshold to prevent noisy daily alerts
            if (Number.isFinite(cap) && cap > 0 && m.latestValue > cap * 1.12) {
              breaches.push(`${m.label}: ${m.latestValue}${m.unit ? ' ' + m.unit : ''} (target ${m.targetLabel})`);
            }
          }
        }
      }
    }

    if (breaches.length > 0) {
      await dispatchNotificationToChannels(
        pool,
        share.viewerWorkspace,
        share.viewerUsername,
        {
          kind: 'care_alert',
          title: `Family Care Heads-Up — ${share.ownerDisplayName}`,
          body: `${share.ownerDisplayName} (${tableName}): ${breaches.slice(0, 3).join(' · ')}.`
        },
        null,
        fetchImpl
      ).catch(() => null);
      alertsSent += 1;
    }
  }

  return alertsSent;
}
