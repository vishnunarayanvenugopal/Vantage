import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { startAr1aDatabase } from '../../agent-runtime/src/db.js';
import { createPhase2Job, runPhase2Worker, transitionPhase2ToReviewReady } from '../../phase2-builder/src/ar1a-adapter.js';
import { spawnVerifier } from '../../phase2-builder/src/verifier-client.js';
import { sha256 } from '../../phase2-builder/src/contracts.js';
import { registerLego, listRegistry } from './index.js';

const results: Array<{ case: string; passed: boolean; detail?: string }> = [];
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); results.push({ case: name, passed: true }); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { results.push({ case: name, passed: false, detail: String(error) }); process.stdout.write(`FAIL ${name}: ${String(error)}\n`); }
}

const db = await startAr1aDatabase({ includePhase2: true });
const owner = new Pool({ connectionString: db.ownerUrl });
const web = new Pool({ connectionString: db.webUrl });
const worker = new Pool({ connectionString: db.workerUrl });
const finalizer = new Pool({ connectionString: db.finalizerUrl });
const verifier = await spawnVerifier();
const trusted = { keyId: verifier.keyId, publicKey: verifier.publicKey };
try {
  await owner.query(readFileSync('governance/phase-3a/registry.sql', 'utf8'));
  const kinds = ['BUILD_UI_LEGO_V1','BUILD_BACKEND_LEGO_V1','BUILD_COMPOSITE_V1'] as const;
  const entries: Array<{ jobId: string; contractId: string; reviewerId: string }> = [];
  for (const kind of kinds) {
    const created = await createPhase2Job(web,{ workspace:'synthetic-registry',owner:'synthetic-reviewer' },
      { kind, requestedOutcome:`Synthetic ${kind} registry demonstration`,idempotencyKey:randomUUID() });
    const worked = await runPhase2Worker(worker,{ workerId:randomUUID(),leaseMs:120000,heartbeatMs:2000,verifier,trusted,evidenceTtlMs:120000 });
    assert.equal(worked.outcome,'REVIEW_PENDING');
    const finalized = await transitionPhase2ToReviewReady(finalizer,created.jobId,worked.artifactId!,trusted);
    assert.equal(finalized.ok,true,finalized.reason);
    const artifact = (await owner.query('SELECT * FROM agent_artifacts WHERE id=$1',[worked.artifactId])).rows[0]!;
    const contractId = randomUUID();
    const digest = sha256(created.candidate.descriptor);
    const descriptor=created.candidate.descriptor;
    const approver=await owner.connect();
    try {
      await approver.query('BEGIN');
      await approver.query('SET LOCAL ROLE lego_registry_approver');
      await approver.query('INSERT INTO lego_contracts (id,descriptor_digest,artifact_digest,provides,requires) VALUES ($1,$2,$3,$4,$5)',
        [contractId,digest,artifact.artifact_digest,[descriptor.action?.capability ?? descriptor.identity.id],
          descriptor.interfaces.dependencies.map(item=>item.id)]);
      await approver.query('COMMIT');
    } catch(error) { await approver.query('ROLLBACK'); throw error; }
    finally { approver.release(); }
    const requestId=randomUUID(), approvalId=randomUUID(), nonce=randomUUID();
    const registrar=await owner.connect();
    try {
      await registrar.query('BEGIN');
      await registrar.query('SET LOCAL ROLE lego_registry_registrar');
      await registrar.query(`INSERT INTO lego_registry_approval_requests
        (id,job_id,descriptor_digest,artifact_digest,manifest_digest,contract_id,nonce,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '90 seconds')`,
        [requestId,created.jobId,digest,artifact.artifact_digest,artifact.manifest_digest,contractId,nonce]);
      await registrar.query('COMMIT');
    } catch(error) { await registrar.query('ROLLBACK'); throw error; }
    finally { registrar.release(); }
    const reviewer=await owner.connect();
    try {
      await reviewer.query('BEGIN');
      await reviewer.query('SET LOCAL ROLE lego_registry_approver');
      await reviewer.query(`INSERT INTO lego_registry_approval_decisions
        (id,request_id,reviewer_id,decision,reason,nonce,descriptor_digest,artifact_digest,manifest_digest)
        VALUES ($1,$2,$3,'APPROVED','synthetic review',$4,$5,$6,$7)`,
        [approvalId,requestId,'synthetic-reviewer',nonce,digest,artifact.artifact_digest,artifact.manifest_digest]);
      await reviewer.query('COMMIT');
    } catch(error) { await reviewer.query('ROLLBACK'); throw error; }
    finally { reviewer.release(); }
    entries.push({jobId:created.jobId,contractId,reviewerId:'synthetic-reviewer'});
    await check(`register ${kind}`,async()=>{
      const registration={...entries.at(-1)!,trustedVerifier:trusted};
      if (kind === 'BUILD_UI_LEGO_V1') {
        const attempts=await Promise.allSettled([registerLego(owner,registration),registerLego(owner,registration)]);
        assert.equal(attempts.filter(item=>item.status==='fulfilled').length,1);
        assert.equal(attempts.filter(item=>item.status==='rejected').length,1);
        assert.equal((await owner.query('SELECT count(*)::int AS n FROM lego_registry_approval_consumptions')).rows[0]!.n,1);
      } else {
        const result=await registerLego(owner,registration);
        assert.equal(result.state,'AVAILABLE_DISABLED');
      }
    });
  }
  await check('safe registry read',async()=>{
    const rows=await listRegistry(owner);
    assert.equal(rows.length,3);
    assert(rows.every(row=>row.lifecycle_state==='AVAILABLE_DISABLED'));
    assert(rows.every(row=>!Object.hasOwn(row,'approval_id') && !Object.hasOwn(row,'manifest_digest')));
    assert(rows.every(row=>typeof row.descriptor_digest==='string' && Array.isArray(row.data_read_scopes)));
    const metadata=await owner.query('SELECT task_id,verifier_key_id,evidence_location,kernel_range,contract_range,schema_range,network_scopes,secret_scopes,subprocess_scopes FROM lego_registry');
    assert(metadata.rows.every(row=>row.task_id && row.verifier_key_id===trusted.keyId &&
      row.evidence_location.startsWith('synthetic:agent_artifacts/') && row.kernel_range==='1' &&
      row.contract_range==='1' && row.schema_range==='1' &&
      row.network_scopes.length===0 && row.secret_scopes.length===0 && row.subprocess_scopes.length===0));
  });
  await check('conflicting capability declaration rejected',async()=>{
    const original=(await owner.query('SELECT descriptor_digest,artifact_digest FROM lego_contracts LIMIT 1')).rows[0]!;
    const contractId=randomUUID();
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE lego_registry_approver');
      await assert.rejects(client.query('INSERT INTO lego_contracts (id,descriptor_digest,artifact_digest,provides,requires) VALUES ($1,$2,$3,$4,$5)',
        [contractId,original.descriptor_digest,original.artifact_digest,['invented.capability'],[]]));
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });
  await check('approval replay rejected',async()=>{
    await assert.rejects(registerLego(owner,{...entries[0]!,trustedVerifier:trusted}));
  });
  await check('attacker verifier key rejected',async()=>{
    await assert.rejects(registerLego(owner,{...entries[0]!,trustedVerifier:{keyId:'attacker',publicKey:trusted.publicKey}}),
      /candidate evidence binding invalid/);
  });
  await check('direct registrar insert without consumed approval rejected',async()=>{
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE lego_registry_registrar');
      const row=(await client.query('SELECT * FROM lego_registry LIMIT 1')).rows[0]!;
      await assert.rejects(client.query(`INSERT INTO lego_registry
        (id,lego_id,version,kind,descriptor_digest,artifact_digest,manifest_digest,job_id,
         approval_id,contract_id,content_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [randomUUID(),'forged', '1.0.0',row.kind,row.descriptor_digest,row.artifact_digest,
          row.manifest_digest,row.job_id,row.approval_id,row.contract_id,sha256('forged')]));
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });
  await check('database commit guard rejects approved but unconsumed insert',async()=>{
    const source=(await owner.query(`SELECT r.*,q.nonce FROM lego_registry r
      JOIN lego_registry_approval_decisions d ON d.id=r.approval_id
      JOIN lego_registry_approval_requests q ON q.id=d.request_id LIMIT 1`)).rows[0]!;
    const requestId=randomUUID(), approvalId=randomUUID(), nonce=randomUUID();
    await owner.query(`INSERT INTO lego_registry_approval_requests
      (id,job_id,descriptor_digest,artifact_digest,manifest_digest,contract_id,nonce,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '90 seconds')`,
      [requestId,source.job_id,source.descriptor_digest,source.artifact_digest,source.manifest_digest,source.contract_id,nonce]);
    const reviewer=await owner.connect();
    try {
      await reviewer.query('BEGIN');
      await reviewer.query('SET LOCAL ROLE lego_registry_approver');
      await reviewer.query(`INSERT INTO lego_registry_approval_decisions
        (id,request_id,reviewer_id,decision,reason,nonce,descriptor_digest,artifact_digest,manifest_digest)
        VALUES ($1,$2,'synthetic-reviewer','APPROVED','direct SQL negative',$3,$4,$5,$6)`,
        [approvalId,requestId,nonce,source.descriptor_digest,source.artifact_digest,source.manifest_digest]);
      await reviewer.query('COMMIT');
    } finally { reviewer.release(); }
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE lego_registry_registrar');
      await client.query(`INSERT INTO lego_registry
        (id,lego_id,version,kind,descriptor_digest,artifact_digest,manifest_digest,job_id,
         task_id,verifier_key_id,evidence_location,kernel_range,contract_range,schema_range,
         data_read_scopes,data_write_scopes,network_scopes,secret_scopes,subprocess_scopes,
         approval_id,contract_id,content_hash)
        SELECT $1,'synthetic.forbidden','1.0.0',kind,descriptor_digest,artifact_digest,manifest_digest,job_id,
          task_id,verifier_key_id,evidence_location,kernel_range,contract_range,schema_range,
          data_read_scopes,data_write_scopes,network_scopes,secret_scopes,subprocess_scopes,
          $2,contract_id,$3 FROM lego_registry WHERE id=$4`,
        [randomUUID(),approvalId,sha256('unconsumed-negative'),source.id]);
      await assert.rejects(client.query('COMMIT'),/registration lacks consumed, bound approval/);
      await client.query('ROLLBACK');
    } finally { client.release(); }
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM lego_registry WHERE lego_id='synthetic.forbidden'")).rows[0]!.n,0);
  });
  await check('concurrent replay cannot register twice',async()=>{
    const outcomes=await Promise.allSettled([
      registerLego(owner,{...entries[1]!,trustedVerifier:trusted}),
      registerLego(owner,{...entries[1]!,trustedVerifier:trusted})
    ]);
    assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM lego_registry_approval_consumptions')).rows[0]!.n,3);
  });
  await check('registrar cannot change immutable content',async()=>{
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE lego_registry_registrar');
      await assert.rejects(client.query("UPDATE lego_registry SET lego_id='forged'"));
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });
  await check('registrar cannot reverse lifecycle',async()=>{
    const first=(await owner.query('SELECT id FROM lego_registry ORDER BY created_at LIMIT 1')).rows[0]!.id;
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE lego_registry_registrar');
      await client.query("UPDATE lego_registry SET lifecycle_state='DEPRECATED' WHERE id=$1",[first]);
      await assert.rejects(client.query("UPDATE lego_registry SET lifecycle_state='AVAILABLE_DISABLED' WHERE id=$1",[first]));
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });
  await check('lifecycle transition writes audit event',async()=>{
    const first=(await owner.query('SELECT id FROM lego_registry ORDER BY created_at LIMIT 1')).rows[0]!.id;
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE lego_registry_registrar');
      await client.query("UPDATE lego_registry SET lifecycle_state='DEPRECATED', updated_at=now() WHERE id=$1",[first]);
      await client.query('COMMIT');
    } catch(error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    const events=await owner.query("SELECT count(*)::int AS n FROM lego_registry_events WHERE registry_id=$1 AND event='DEPRECATED'",[first]);
    assert.equal(events.rows[0]!.n,1);
  });
  await check('registrar cannot approve',async()=>{
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE lego_registry_registrar');
      await assert.rejects(client.query(`INSERT INTO lego_registry_approval_decisions
        (id,request_id,reviewer_id,decision,reason,nonce,descriptor_digest,artifact_digest,manifest_digest)
        SELECT gen_random_uuid(),id,'forged','APPROVED','forged',nonce,descriptor_digest,artifact_digest,manifest_digest
        FROM lego_registry_approval_requests LIMIT 1`));
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });
  await check('rollback blocks registration and preserves history',async()=>{
    await owner.query("UPDATE lego_registry_control SET state='ROLLED_BACK' WHERE singleton");
    assert.equal((await listRegistry(owner)).length,3);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM lego_registry_events')).rows[0]!.n,4);
    await assert.rejects(registerLego(owner,{...entries[0]!,trustedVerifier:trusted}));
  });
  await check('migration-owner recovery retains history and allows lifecycle progress',async()=>{
    await owner.query("UPDATE lego_registry_control SET state='ACTIVE' WHERE singleton");
    const row=(await owner.query("SELECT id FROM lego_registry WHERE lifecycle_state='AVAILABLE_DISABLED' LIMIT 1")).rows[0]!;
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE lego_registry_registrar');
      await client.query("UPDATE lego_registry SET lifecycle_state='REVOKED', updated_at=now() WHERE id=$1",[row.id]);
      await client.query('COMMIT');
    } catch(error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM lego_registry_approval_consumptions')).rows[0]!.n,3);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM lego_registry_events')).rows[0]!.n,5);
  });
  const dir='evidence/adaptive-platform/phase-3a'; mkdirSync(dir,{recursive:true});
  const catalogue=await listRegistry(owner);
  const escape=(value:unknown)=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const cards=catalogue.map(row=>`<article><small>${escape(row.kind)}</small><h2>${escape(row.lego_id)}</h2>
    <p>Version ${escape(row.version)}</p><strong>${escape(row.lifecycle_state)}</strong>
    <p>Provides ${escape(row.provides.join(', '))}</p></article>`).join('');
  writeFileSync(`${dir}/catalogue.html`,`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Synthetic LEGO registry</title><style>body{font:16px system-ui;background:#f4f7f8;color:#142c32;margin:0;padding:40px}main{max-width:1050px;margin:auto}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:18px}article{background:white;border:1px solid #dbe5e7;border-radius:16px;padding:20px;box-shadow:0 8px 24px #1d445014}
    h1{font-size:clamp(28px,4vw,44px)}h2{overflow-wrap:anywhere}small{text-transform:uppercase;color:#527783}strong{display:inline-block;background:#e6f4e9;color:#246a3f;padding:8px 12px;border-radius:8px}
    p{color:#49646c}@media(max-width:500px){body{padding:18px}}</style><main><h1>Verified LEGO catalogue</h1><p>Synthetic local demo · ${catalogue.length} registered · all disabled</p><section class="grid">${cards}</section></main></html>`);
  writeFileSync(`${dir}/results.json`,JSON.stringify({verification:results.every(x=>x.passed)?'PASS':'REVISE',
    gate:'CONDITIONAL',screenshotEvidence:'BLOCKED_BY_BROWSER_POLICY',cases:results},null,2));
  writeFileSync(`${dir}/RESULTS.md`, `# Phase 3A synthetic local registry\n\n${results.map(x=>`- ${x.passed?'PASS':'FAIL'} ${x.case}${x.detail?` — ${x.detail}`:''}`).join('\n')}\n\nNo registry entry was enabled or published.\n`);
  if(results.some(x=>!x.passed)) process.exitCode=1;
} finally {
  await Promise.all([owner.end(),web.end(),worker.end(),finalizer.end()]);
  await verifier.close();
  await db.close();
}
