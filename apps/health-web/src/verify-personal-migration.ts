import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { startLocalDatabase } from './local-db.js';
import { buildManifest, compareManifests } from './personal-restore.js';
import { adaptiveLaneEnabled, readAdaptiveControl, setAdaptiveControl } from './personal-adaptive-control.js';
import { consumeDecision, grantPolicy, loadActivePolicy, recordDecision, revokePolicy } from './personal-policy.js';

/**
 * Migration preflight for the personal adaptive control table.
 *
 * Proves the migration is idempotent and does not change any domain-table row
 * or dashboard total. The DDL runs inside a transaction that is rolled back, so
 * a disposable copy is never left modified. Synthetic data only.
 */

const checks: string[] = [];
const db = await startLocalDatabase(undefined, 'personal');
const owner = new Pool({ connectionString: db.ownerUrl });
try {
  await owner.query("UPDATE runtime_identity SET workspace='synthetic-personal'");
  await owner.query("UPDATE personal_release SET workspace='synthetic-personal'");
  await owner.query(
    "INSERT INTO food_entries (workspace, retry_key, fingerprint, entry) VALUES ('synthetic-personal','migration-food','f','{\"note\":\"synthetic\"}') ON CONFLICT DO NOTHING"
  );
  await owner.query(
    "INSERT INTO weight_measurements (workspace, retry_key, fingerprint, entry) VALUES ('synthetic-personal','migration-weight','f','{\"weight\":80}') ON CONFLICT DO NOTHING"
  );

  const before = await buildManifest(owner);
  checks.push('pre-migration manifest captured');

  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    await client.query(readFileSync('governance/personal-stable/002-personal-adaptive-control.sql', 'utf8'));
    await client.query(readFileSync('governance/phase-3a/delegated-policy.sql', 'utf8'));
    const after = await buildManifest(client);
    assert.deepEqual(compareManifests(before, after), []);
    checks.push('migration changes no domain row or dashboard total');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }

  const afterRollback = await buildManifest(owner);
  assert.deepEqual(compareManifests(before, afterRollback), []);
  checks.push('rolled-back migration leaves the database unchanged');

  const control = await readAdaptiveControl(owner);
  assert.equal(control.enabled, true);
  checks.push('adaptive lane defaults to enabled');

  await setAdaptiveControl(owner, { enabled: false, reason: 'synthetic preflight', updatedBy: 'verifier' });
  assert.equal(await adaptiveLaneEnabled(owner), false);
  checks.push('kill switch disables the adaptive lane');

  await setAdaptiveControl(owner, { enabled: true, reason: 'synthetic preflight restore', updatedBy: 'verifier' });
  assert.equal(await adaptiveLaneEnabled(owner), true);
  checks.push('kill switch re-enables the adaptive lane');

  const policy = await grantPolicy(owner, { workspace: 'synthetic-personal', owner: 'owner', allowedRecipes: ['raw-weight'] });
  assert.equal(policy.writes.length, 0);
  assert.equal(policy.egress.length, 0);
  assert.equal(policy.subprocesses, false);
  assert.equal((await loadActivePolicy(owner, 'synthetic-personal', 'owner'))?.id, policy.id);
  checks.push('owner policy grant and load work');

  const candidate = {
    workspace: 'synthetic-personal', owner: 'owner', policyVersion: policy.version, recipe: 'raw-weight',
    candidateDigest: 'sha256:candidate', artifactDigest: 'sha256:artifact', manifestDigest: 'sha256:manifest',
    verifierKeyId: 'verifier', effects: { writes: [], egress: [], secrets: [], subprocesses: false, protectedPaths: [] },
    evidencePassed: true, evidenceExpiresAt: new Date(Date.now() + 60_000).toISOString(), rollbackTarget: 'release-1'
  };
  const decisionId = await recordDecision(owner, { policy, candidate });
  assert.equal(await consumeDecision(owner, decisionId), true);
  assert.equal(await consumeDecision(owner, decisionId), false);
  checks.push('delegated decision is consumed exactly once');

  // Negative tests under the actual runtime role, not the owner.
  const runtime = new Pool({ connectionString: db.personalUrl!() });
  try {
    await assert.rejects(
      () => runtime.query(
        "INSERT INTO adaptive_policy_decisions (id,policy_id,workspace,owner,recipe,candidate_digest,artifact_digest,manifest_digest,verifier_key_id,effects,rollback_target,nonce,expires_at) VALUES (gen_random_uuid(),$1,'synthetic-personal','owner','raw-weight','c','a','m','v','{}','r',gen_random_uuid(),now()+interval '1 hour')",
        [policy.id]
      ),
      /permission denied/
    );
    checks.push('runtime role cannot insert a policy decision directly');

    await assert.rejects(
      () => runtime.query('UPDATE adaptive_policy_decisions SET consumed_at=now() WHERE id=$1', [decisionId]),
      /permission denied/
    );
    checks.push('runtime role cannot stamp consumed_at directly');

    const runtimePolicy = await grantPolicy(runtime, {
      workspace: 'synthetic-personal', owner: 'owner', allowedRecipes: ['raw-weight']
    });
    checks.push('runtime role can record an owner consent inside the bounded lane');

    const runtimeCandidate = { ...candidate, policyVersion: runtimePolicy.version };
    const runtimeDecision = await recordDecision(runtime, { policy: runtimePolicy, candidate: runtimeCandidate });
    checks.push('runtime role records a decision only through the guarded function');

    const runtimeClient = await runtime.connect();
    try {
      await runtimeClient.query('BEGIN');
      assert.equal(await consumeDecision(runtimeClient, runtimeDecision), true);
      await runtimeClient.query('ROLLBACK');
    } finally {
      runtimeClient.release();
    }
    const stillOpen = await runtime.query('SELECT consumed_at FROM adaptive_policy_decisions WHERE id=$1', [runtimeDecision]);
    assert.equal(stillOpen.rows[0]!.consumed_at, null);
    checks.push('failed registration rolls the decision consumption back');

    assert.equal(await consumeDecision(runtime, runtimeDecision), true);
    assert.equal(await consumeDecision(runtime, runtimeDecision), false);
    checks.push('runtime consumption is single use');

    const runtimeDecision2 = await recordDecision(runtime, { policy: runtimePolicy, candidate: runtimeCandidate });
    await revokePolicy(runtime, runtimePolicy.id, 'synthetic revoke');
    await assert.rejects(() => consumeDecision(runtime, runtimeDecision2), /policy revoked/);
    checks.push('revoked policy blocks a later decision consumption');

    const foreignPolicy = await grantPolicy(owner, {
      workspace: 'synthetic-foreign', owner: 'owner', allowedRecipes: ['raw-weight']
    });
    const foreignDecision = await recordDecision(owner, {
      policy: foreignPolicy, candidate: { ...candidate, workspace: 'synthetic-foreign', policyVersion: foreignPolicy.version }
    });
    await assert.rejects(() => consumeDecision(runtime, foreignDecision), /workspace does not match/);
    checks.push('runtime cannot consume a foreign-workspace decision');
  } finally {
    await runtime.end();
  }

  await revokePolicy(owner, policy.id, 'synthetic preflight');
  assert.equal(await loadActivePolicy(owner, 'synthetic-personal', 'owner'), null);
  checks.push('owner policy revoke works');

  console.log(JSON.stringify({ status: 'PASS', checks }, null, 2));
} finally {
  await owner.end();
  await db.close();
}
