import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { Pool as PgPool } from 'pg';
import { startAr1aDatabase } from '../../agent-runtime/src/db.js';
import { createPhase2Job, runPhase2Worker, transitionPhase2ToReviewReady } from '../../phase2-builder/src/ar1a-adapter.js';
import { spawnVerifier } from '../../phase2-builder/src/verifier-client.js';
import { buildPlanForRecipe, type BuildPlan } from './build-plan.js';
import { loadActivePolicy, recordDecision, evaluatePolicy, type PolicyCandidate } from './personal-policy.js';
import { rawWeightPageSpec } from './page-spec.js';
async function privateLaneEnabled(pool: Pick<Pool, 'query'>): Promise<boolean> {
  const result = await pool.query('SELECT enabled FROM personal_adaptive_control WHERE singleton');
  return result.rows[0]?.enabled === true;
}

let failOnceUsed = false;
const backend = 'health.weight.daily-observations@1';
const ui = 'ui.raw-weight-line-chart@1';

/** A recipe id has to be one of the reviewed plans. The chat does not supply source. */
function planForRecipe(recipeId: string): BuildPlan {
  return buildPlanForRecipe(recipeId);
}

function legoIdFor(plan: BuildPlan, role: BuildPlan['jobs'][number]['role']): string {
  if (plan.recipeId === 'raw-weight') return role === 'backend' ? backend : ui;
  const name = plan.jobs.length === 1 ? plan.requestedCapability : `${plan.requestedCapability}.${role}`;
  return name.slice(0, 120);
}

export async function findReusablePrivateLego(pool: Pool, workspace: string, owner: string, recipeId = 'raw-weight') {
  const plan = planForRecipe(recipeId);
  const active = await pool.query(
    "SELECT id,status FROM personal_lego_builds WHERE workspace=$1 AND owner=$2 AND recipe=$3 AND status IN ('REQUESTED','BUILDING','REVIEW_READY') ORDER BY created_at DESC LIMIT 1",
    [workspace, owner, plan.recipeId]);
  if (active.rows[0]) return { id: String(active.rows[0].id), status: String(active.rows[0].status), reused: true };
  const available = plan.recipeId === 'raw-weight'
    ? await pool.query(
      "SELECT build_id FROM personal_private_legos WHERE workspace=$1 AND owner=$2 AND lego_id=$3 AND state='AVAILABLE_DISABLED' ORDER BY created_at DESC LIMIT 1",
      [workspace, owner, ui])
    : await pool.query(
      `SELECT l.build_id FROM personal_private_legos l
       JOIN personal_lego_builds b ON b.id=l.build_id
       WHERE l.workspace=$1 AND l.owner=$2 AND b.recipe=$3 AND l.state='AVAILABLE_DISABLED'
       ORDER BY l.created_at DESC LIMIT 1`,
      [workspace, owner, plan.recipeId]);
  if (available.rows[0]) return { id: String(available.rows[0].build_id), status: 'AVAILABLE_DISABLED', reused: true };
  return null;
}
export async function requestPrivateLego(pool: Pool, workspace: string, owner: string, text: string, recipeId = 'raw-weight') {
  const plan = planForRecipe(recipeId);
  const result = await pool.query('SELECT personal_request_lego_build($1,$2,$3) AS id', [owner, plan.recipeId, text]);
  return { id: String(result.rows[0]!.id), status: 'REQUESTED', reused: false };
}
export async function listPrivateBuilds(pool: Pool, workspace: string, owner: string) {
  const { rows } = await pool.query(`SELECT id,recipe,status,failure_reason,created_at,updated_at,evidence
    FROM personal_lego_builds WHERE workspace=$1 AND owner=$2 ORDER BY created_at DESC LIMIT 30`, [workspace, owner]);
  return rows;
}
export async function listPrivateNotifications(pool: Pool, workspace: string, owner: string) {
  const { rows } = await pool.query(`SELECT n.id,n.build_id,n.kind,n.created_at,
    EXISTS(SELECT 1 FROM personal_private_lego_optins o WHERE o.workspace=n.workspace AND o.owner=n.owner
      AND o.lego_id=$3 AND o.enabled) AS enabled
    FROM personal_lego_notifications n WHERE n.workspace=$1 AND n.owner=$2 ORDER BY n.created_at DESC`,
  [workspace, owner, backend]);
  return rows;
}
export async function setPrivateOptIn(pool: Pool, owner: string, enabled: boolean) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const first = await client.query('SELECT personal_set_private_lego_optin($1,$2,$3) AS ok', [owner, backend, enabled]);
    const second = await client.query('SELECT personal_set_private_lego_optin($1,$2,$3) AS ok', [owner, ui, enabled]);
    if (!first.rows[0]?.ok || !second.rows[0]?.ok) { await client.query('ROLLBACK'); return false; }
    await client.query('COMMIT');
    return true;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
export async function privateLegoAllowed(pool: Pool, workspace: string, owner: string) {
  const result = await pool.query(`SELECT EXISTS (
    SELECT 1 FROM personal_private_legos r
    JOIN personal_private_lego_optins o ON o.workspace=r.workspace AND o.owner=r.owner
      AND o.lego_id=r.lego_id AND o.enabled=true
    WHERE r.workspace=$1 AND r.owner=$2 AND r.state='AVAILABLE_DISABLED' AND r.lego_id=ANY($3::text[])
    GROUP BY r.build_id HAVING count(DISTINCT r.lego_id)=2
  ) AS allowed`,
  [workspace, owner, [backend, ui]]);
  return Boolean(result.rows[0]?.allowed);
}
export const rawWeightPage = rawWeightPageSpec;

type BuildRow = { id: string; workspace: string; owner: string; request_text: string; status: string; recipe: string };
type ArtifactRow = { artifact_digest: string; manifest_digest: string; manifest: { evidence: { expiresAt: string } } };

/** One bounded attempt. The disposable AR1A database contains synthetic candidate code only. */
export async function runPrivateBuildOnce(personal: Pool): Promise<'NO_WORK' | 'BUILT' | 'FAILED'> {
  if (!(await privateLaneEnabled(personal))) return 'NO_WORK';
  const client = await personal.connect();
  let build: BuildRow | undefined;
  const runToken = randomUUID();
  try {
    await client.query('BEGIN');
    const claimed = await client.query<BuildRow>(`SELECT * FROM personal_lego_builds WHERE status='REQUESTED'
      OR (status='BUILDING' AND updated_at < now() - interval '90 seconds')
      ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`);
    build = claimed.rows[0];
    if (!build) { await client.query('COMMIT'); return 'NO_WORK'; }
    const policy = await loadActivePolicy(client, build.workspace, build.owner);
    if (!policy || !policy.allowedRecipes.includes(build.recipe)) { await client.query('COMMIT'); return 'NO_WORK'; }
    await client.query("UPDATE personal_lego_builds SET status='BUILDING',run_token=$2,updated_at=now() WHERE id=$1", [build.id, runToken]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }

  const heartbeat = setInterval(() => {
    void personal.query("UPDATE personal_lego_builds SET updated_at=now() WHERE id=$1 AND status='BUILDING' AND run_token=$2",
      [build.id, runToken]).catch(() => undefined);
  }, 10_000);
  heartbeat.unref();
  try {
    if (process.env.LIFE_OS_PRIVATE_BUILD_FAIL_ONCE === '1' && !failOnceUsed) {
      failOnceUsed = true;
      throw new Error('Synthetic verifier outage (disposable fixture)');
    }
    const policy = await loadActivePolicy(personal, build.workspace, build.owner);
    if (!policy) throw new Error('Owner build consent expired.');
    const plan = planForRecipe(build.recipe);
    const db = await startAr1aDatabase({ includePhase2: true });
    const requestPool = new PgPool({ connectionString: db.webUrl });
    const workerPool = new PgPool({ connectionString: db.workerUrl });
    const finalizerPool = new PgPool({ connectionString: db.finalizerUrl });
    let verifier: Awaited<ReturnType<typeof spawnVerifier>> | undefined;
    try {
      const bundledVerifier = join(process.cwd(), 'verifier.mjs');
      const verifierTimeout = Number(process.env.LIFE_OS_PRIVATE_VERIFIER_TIMEOUT_MS ?? 20_000);
      verifier = await spawnVerifier(verifierTimeout, existsSync(bundledVerifier) ? bundledVerifier : undefined);
      const trusted = { keyId: verifier.keyId, publicKey: verifier.publicKey };
      const artifacts: Array<{ lego: string; artifact: ArtifactRow; candidate: PolicyCandidate }> = [];
      for (const job of plan.jobs) {
        const created = await createPhase2Job(requestPool, { workspace: build.workspace, owner: build.owner }, {
          kind: job.kind, requestedOutcome: plan.summary, idempotencyKey: randomUUID(),
          ...(job.variant ? { variant: job.variant } : {})
        });
        const result = await runPhase2Worker(workerPool, { workerId: randomUUID(), leaseMs: 60_000,
          heartbeatMs: 2_000, verifier, trusted });
        if (result.outcome !== 'REVIEW_PENDING' || !result.artifactId || result.jobId !== created.jobId)
          throw new Error(`Candidate verification failed: ${result.reason}`);
        const final = await transitionPhase2ToReviewReady(finalizerPool, created.jobId, result.artifactId, trusted);
        if (!final.ok) throw new Error(`Independent finalizer refused candidate: ${final.reason}`);
        const found = await requestPool.query<ArtifactRow>(
          'SELECT artifact_digest,manifest_digest,manifest FROM agent_artifacts WHERE id=$1 AND job_id=$2 AND publication_state=$3',
          [result.artifactId, created.jobId, 'absent']);
        const artifact = found.rows[0];
        if (!artifact) throw new Error('Verified artifact missing.');
        const candidate: PolicyCandidate = { workspace: build.workspace, owner: build.owner, policyVersion: policy.version,
          recipe: plan.recipeId, candidateDigest: artifact.artifact_digest, artifactDigest: artifact.artifact_digest,
          manifestDigest: artifact.manifest_digest, verifierKeyId: trusted.keyId,
          evidencePassed: true, evidenceExpiresAt: artifact.manifest.evidence.expiresAt,
          effects: { writes: [], egress: [], secrets: [], subprocesses: false, protectedPaths: [] },
          rollbackTarget: 'standard-dashboard' };
        const verdict = evaluatePolicy(policy, candidate);
        if (!verdict.allow) throw new Error(`Owner policy denied candidate: ${verdict.reason}`);
        artifacts.push({ lego: legoIdFor(plan, job.role), artifact, candidate });
      }
      const transaction = await personal.connect();
      try {
        await transaction.query('BEGIN');
        if (!(await privateLaneEnabled(transaction))) throw new Error('Adaptive lane paused before registration.');
        const current = await transaction.query('SELECT status,run_token FROM personal_lego_builds WHERE id=$1 FOR UPDATE', [build.id]);
        if (current.rows[0]?.status !== 'BUILDING' || current.rows[0]?.run_token !== runToken)
          throw new Error('Build lease changed during verification.');
        await transaction.query("UPDATE personal_lego_builds SET status='REVIEW_READY',updated_at=now() WHERE id=$1", [build.id]);
        for (const item of artifacts) {
          const decisionId = await recordDecision(transaction, { policy, candidate: item.candidate, ttlMinutes: 1 });
          await transaction.query('SELECT personal_consume_adaptive_decision($1)', [decisionId]);
          await transaction.query(`INSERT INTO personal_private_legos
            (build_id,workspace,owner,lego_id,artifact_digest,manifest_digest,verifier_key_id,decision_id)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [build.id, build.workspace, build.owner, item.lego,
            item.artifact.artifact_digest, item.artifact.manifest_digest, item.candidate.verifierKeyId, decisionId]);
        }
        await transaction.query(`INSERT INTO personal_lego_notifications(build_id,workspace,owner,kind)
          VALUES($1,$2,$3,'PREVIEW_READY')`, [build.id, build.workspace, build.owner]);
        await transaction.query("UPDATE personal_lego_builds SET status='AVAILABLE_DISABLED',evidence=$2,updated_at=now() WHERE id=$1",
          [build.id, JSON.stringify(artifacts.map(item => ({ lego: item.lego, artifactDigest: item.artifact.artifact_digest,
            manifestDigest: item.artifact.manifest_digest, verifierKeyId: item.candidate.verifierKeyId,
            signedEvidence: item.artifact.manifest })))]);
        await transaction.query('COMMIT');
      } catch (error) { await transaction.query('ROLLBACK'); throw error; }
      finally { transaction.release(); }
      return 'BUILT';
    } finally {
      await verifier?.close();
      await Promise.all([requestPool.end(), workerPool.end(), finalizerPool.end()]);
      await db.close();
    }
  } catch (error) {
    await personal.query("UPDATE personal_lego_builds SET status='FAILED',failure_reason=$2,updated_at=now() WHERE id=$1 AND status='BUILDING' AND run_token=$3",
      [build.id, error instanceof Error ? error.message.slice(0, 300) : 'build failed', runToken]);
    return 'FAILED';
  } finally { clearInterval(heartbeat); }
}
