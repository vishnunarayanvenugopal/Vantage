import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { sha256 } from '../../phase2-builder/src/contracts.js';
import type { BuildPlan } from './build-plan.js';

export type BuildStatus =
  | 'REQUESTED'
  | 'JOB_CREATED'
  | 'VERIFYING'
  | 'REVIEW_READY'
  | 'REGISTERED'
  | 'FAILED'
  | 'CANCELLED';

export interface BuildRequestInput {
  workspace: string;
  owner: string;
  pageName: string;
  pageRevision: number;
  requestText: string;
  plan?: BuildPlan;
}

export interface BuildRequestRow {
  id: string;
  workspace: string;
  owner: string;
  page_name: string;
  page_revision: string;
  request_text: string;
  status: BuildStatus;
  job_id: string | null;
  artifact_id: string | null;
  registry_id: string | null;
  failure_reason: string | null;
  review_packet: unknown | null;
  review_packet_digest: string | null;
  reviewed_page_spec: unknown | null;
  created_at: string;
  updated_at: string;
}

/** Create a durable, owner-scoped build request linked to the requested page revision. */
export async function createBuildRequest(pool: Pool, input: BuildRequestInput): Promise<BuildRequestRow> {
  const id = randomUUID();
  try {
    const result = await pool.query(
      `INSERT INTO adaptive_build_requests
         (id, workspace, owner, page_name, page_revision, request_text, status, plan)
       VALUES ($1,$2,$3,$4,$5,$6,'REQUESTED',$7)
       RETURNING *`,
      [id, input.workspace, input.owner, input.pageName, input.pageRevision, input.requestText, JSON.stringify(input.plan ?? {})]
    );
    return result.rows[0] as BuildRequestRow;
  } catch (error) {
    if ((error as { code?: string }).code !== '23505' || !input.plan) throw error;
    const existing = await pool.query(
      `SELECT * FROM adaptive_build_requests WHERE workspace=$1 AND owner=$2
       AND page_name=$3 AND page_revision=$4 AND plan->>'recipeId'=$5
       AND status IN ('REQUESTED','JOB_CREATED','VERIFYING') ORDER BY created_at LIMIT 1`,
      [input.workspace, input.owner, input.pageName, input.pageRevision, input.plan.recipeId]
    );
    if (!existing.rows[0]) throw error;
    return existing.rows[0] as BuildRequestRow;
  }
}

/** Owner-scoped read. A caller cannot see another owner's build request. */
export async function getBuildRequest(pool: Pool, workspace: string, owner: string, id: string): Promise<BuildRequestRow | null> {
  const result = await pool.query(
    'SELECT * FROM adaptive_build_requests WHERE id=$1 AND workspace=$2 AND owner=$3',
    [id, workspace, owner]
  );
  return (result.rows[0] as BuildRequestRow | undefined) ?? null;
}

/** List this owner's build requests, newest first. */
export async function listBuildRequests(pool: Pool, workspace: string, owner: string): Promise<BuildRequestRow[]> {
  const result = await pool.query(
    'SELECT * FROM adaptive_build_requests WHERE workspace=$1 AND owner=$2 ORDER BY created_at DESC',
    [workspace, owner]
  );
  return result.rows as BuildRequestRow[];
}

/** Move to a safe intermediate state. The database only accepts known transitions. */
export async function updateBuildStatus(
  pool: Pool,
  id: string,
  status: BuildStatus,
  patch: Partial<Pick<BuildRequestRow, 'job_id' | 'artifact_id' | 'registry_id' | 'failure_reason'>> = {}
): Promise<void> {
  const sets: string[] = ['status=$2', 'updated_at=now()'];
  const values: unknown[] = [id, status];
  if (patch.job_id !== undefined) { values.push(patch.job_id); sets.push(`job_id=$${values.length}`); }
  if (patch.artifact_id !== undefined) { values.push(patch.artifact_id); sets.push(`artifact_id=$${values.length}`); }
  if (patch.registry_id !== undefined) { values.push(patch.registry_id); sets.push(`registry_id=$${values.length}`); }
  if (patch.failure_reason !== undefined) { values.push(patch.failure_reason); sets.push(`failure_reason=$${values.length}`); }
  await pool.query(`UPDATE adaptive_build_requests SET ${sets.join(', ')} WHERE id=$1`, values);
}

/**
 * Update the review packet for a build request. The packet is a presentation
 * snapshot of the verified candidates; it does not grant approval or change
 * registry state. The approval gate remains the registry decision/consumption.
 */
export async function updateReviewPacket(pool: Pool, id: string, packet: unknown, pageSpec: unknown): Promise<void> {
  await pool.query(
    'UPDATE adaptive_build_requests SET review_packet=$2, review_packet_digest=$3, reviewed_page_spec=$4, updated_at=now() WHERE id=$1',
    [id, JSON.stringify(packet), sha256(packet), JSON.stringify(pageSpec)]
  );
}

/**
 * Cancel at a safe boundary. Only REQUESTED, JOB_CREATED and VERIFYING can be
 * cancelled; a REVIEW_READY or REGISTERED request is already past the safe
 * boundary and must not be silently discarded.
 */
export async function cancelBuildRequest(pool: Pool, workspace: string, owner: string, id: string): Promise<BuildRequestRow> {
  const result = await pool.query(
    `UPDATE adaptive_build_requests
       SET status='CANCELLED', updated_at=now()
     WHERE id=$1 AND workspace=$2 AND owner=$3
       AND status IN ('REQUESTED','JOB_CREATED','VERIFYING')
     RETURNING *`,
    [id, workspace, owner]
  );
  if (!result.rowCount) {
    const current = await getBuildRequest(pool, workspace, owner, id);
    if (!current) throw new Error('build request not found');
    throw new Error(`cannot cancel a build request in status ${current.status}`);
  }
  return result.rows[0] as BuildRequestRow;
}

export interface NotificationRow {
  id: string;
  workspace: string;
  owner: string;
  build_request_id: string;
  registry_id: string;
  ui_registry_id: string | null;
  kind: 'PREVIEW_READY';
  title: string;
  body: string;
  old_page_revision: string;
  old_page_spec: unknown | null;
  new_page_spec: unknown;
  read_at: string | null;
  created_at: string;
}

/**
 * Create the requester-only preview-ready notification. The database trigger
 * rejects this unless the build request is REGISTERED and the registry row is
 * AVAILABLE_DISABLED. The unique index makes a second notification impossible.
 */
export async function createPreviewNotification(
  pool: Pool,
  input: {
    workspace: string;
    owner: string;
    buildRequestId: string;
    registryId: string;
    uiRegistryId: string;
    title: string;
    body: string;
    oldPageRevision: number;
    newPageSpec: unknown;
  }
): Promise<NotificationRow> {
  const result = await pool.query(
    `INSERT INTO adaptive_notifications
       (id, workspace, owner, build_request_id, registry_id, ui_registry_id, kind, title, body, old_page_revision, new_page_spec)
     VALUES ($1,$2,$3,$4,$5,$6,'PREVIEW_READY',$7,$8,$9,$10)
     RETURNING *`,
    [randomUUID(), input.workspace, input.owner, input.buildRequestId, input.registryId,
      input.uiRegistryId, input.title, input.body, input.oldPageRevision, JSON.stringify(input.newPageSpec)]
  );
  return result.rows[0] as NotificationRow;
}

/** Requester-only notification list. */
export async function listNotifications(pool: Pool, workspace: string, owner: string): Promise<NotificationRow[]> {
  const result = await pool.query(
    'SELECT * FROM adaptive_notifications WHERE workspace=$1 AND owner=$2 ORDER BY created_at DESC',
    [workspace, owner]
  );
  return result.rows as NotificationRow[];
}

export async function markNotificationRead(pool: Pool, workspace: string, owner: string, id: string): Promise<void> {
  await pool.query(
    'UPDATE adaptive_notifications SET read_at=now() WHERE id=$1 AND workspace=$2 AND owner=$3',
    [id, workspace, owner]
  );
}

/**
 * Reuse: a second owner selects a registered LEGO without rebuilding it. The
 * row starts disabled. The database trigger requires an existing requester-only
 * notification for this owner and registry row.
 */
export async function selectRegisteredLego(
  pool: Pool,
  input: { workspace: string; owner: string; registryId: string }
): Promise<void> {
  await pool.query(
    `INSERT INTO adaptive_lego_optins (workspace, owner, registry_id, enabled)
     VALUES ($1,$2,$3,false)
     ON CONFLICT (workspace, owner, registry_id) DO NOTHING`,
    [input.workspace, input.owner, input.registryId]
  );
}

/** Owner opt-in is a separate action from registration. */
export async function setOptIn(
  pool: Pool,
  input: { workspace: string; owner: string; registryId: string; enabled: boolean }
): Promise<void> {
  await pool.query(
    `UPDATE adaptive_lego_optins SET enabled=$4, enabled_at=CASE WHEN $4 THEN now() ELSE NULL END
     WHERE workspace=$1 AND owner=$2 AND registry_id=$3`,
    [input.workspace, input.owner, input.registryId, input.enabled]
  );
}

export async function listOptIns(pool: Pool, workspace: string, owner: string) {
  const result = await pool.query(
    'SELECT * FROM adaptive_lego_optins WHERE workspace=$1 AND owner=$2 ORDER BY created_at DESC',
    [workspace, owner]
  );
  return result.rows;
}
