import {verify} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import assert from 'node:assert/strict';
import {inputsFingerprint} from './phase02-inputs.mjs';
import {artifactDigest,checkEligibility,sha} from '../apps/sandbox-runner/src/integrity.js';
import type {Verification} from '../apps/builder/src/verification.js';
import {validatePatch} from '../apps/builder/src/contracts.js';
import type {AgentResult} from '../apps/builder/src/agent.js';
import {candidateImpact} from '../apps/builder/src/impact.js';
import {snapshot,type Snapshot} from './impact-cli/src/snapshot.js';
const dir='evidence/phase-0.4';
const read=(path:string)=>JSON.parse(readFileSync(join(dir,path),'utf8'));
const local=read('local-checks.json');assert.equal(local.inputDigest,inputsFingerprint(),'source changed since checks');
assert(local.commands.every((c:{exitCode:number})=>c.exitCode===0),'required checks failed');
const ledger=read('request-ledger.json');assert.equal(ledger.limit,60);assert(ledger.requests.length<=60);
let generations=0,verifications=0,accepted=0,refusals=0;const models=new Set<string>(),phases=[];
for(const name of ['live','context-followup','context-safety-followup','novel-kilograms']){
 const novel=name==='novel-kilograms';
 const protocol=read(`${name}/protocol.json`),base=read(`${name}/analysis-baseline.json`) as Snapshot;
 assert.equal(snapshot(base.files,base.origin,base.unknowns).id,base.id);
 const protectedSource=read(`${name}/protected-source.json`) as {path:string;digest:string}[];
 for(const file of protectedSource)assert.equal(sha(readFileSync(file.path)),file.digest,`protected source changed: ${file.path}`);
 const rows=read(`${name}/trials.json`) as {id:string;workflow:string;result:AgentResult}[];
 const summary=read(`${name}/summary.json`);assert.equal(rows.length,summary.completedTasks);
 for(const row of rows){
  assert(row.result.attempts.length<=(novel?1:2));
  for(const attempt of row.result.attempts){
   generations++;models.add(attempt.generation.model);
   if(!attempt.evidence)continue;
   const ref=attempt.evidence as {path:string;candidateDigest:string;impactDigest:string};
   assert(ref.path.startsWith(row.id+'/attempt-')&&ref.path.endsWith('/verification.json')&&!ref.path.includes('..'));
   const verification=read(`${name}/${ref.path}`) as Verification;
   const path=`${name}/${ref.path.replace('/verification.json','/candidate')}`;
   assert.equal(artifactDigest(join(dir,path)),ref.candidateDigest);assert.equal(verification.artifactDigest,ref.candidateDigest);
   const impact=read(`${name}/${ref.path.replace('/verification.json','/impact-report.json')}`);
   assert.equal(sha(JSON.stringify(impact)),ref.impactDigest);
   const code=readFileSync(join(dir,path,'src/food.mjs'),'utf8');
   assert.deepEqual(candidateImpact(base,code),impact,'impact graph/projection failed reproduction');
   assert.equal(verification.trust.observationsDigest,sha(JSON.stringify(verification.observations)));
   const snapshotDir=join(dir,name,'trusted-snapshot');
   assert.equal(verification.trust.publicKey,readFileSync(join(snapshotDir,'public-key.pem'),'utf8'));
   assert.equal(verification.trust.protectedSuiteDigest,sha(readFileSync(join(snapshotDir,'protected-suite.json'))));
   assert.equal(verification.trust.policyDigest,sha(readFileSync(join(snapshotDir,'policy.json'))));
   assert.equal(verification.trust.verifierDigest,sha(readFileSync(join(snapshotDir,'verifier.mjs'))));
   const environment=JSON.parse(readFileSync(join(snapshotDir,'environment.json'),'utf8'));
   const daily=novel?{
    dailyVerifierDigest:sha(readFileSync(join(snapshotDir,'day-verifier.mjs'))),
    dailyReportDigest:sha(JSON.stringify(verification.dailyReport))
   }:{};
   assert.equal(verification.trust.environmentDigest,sha(JSON.stringify({...environment,impactDigest:ref.impactDigest,executionMode:'full-protected-wire-oracle',...daily})));
   assert(verify(null,Buffer.from(JSON.stringify(verification.envelope.payload)),verification.trust.publicKey,Buffer.from(verification.envelope.signature,'base64')));
   assert.equal(protocol.protectedSuiteDigest,verification.trust.protectedSuiteDigest);
   verifications++;
   if(verification.status==='VERIFIED_AWAITING_HUMAN_REVIEW'){
    checkEligibility(verification.envelope,{...verification.trust,now:verification.envelope.payload.createdAt+1});accepted++;
    if(novel){assert.equal(verification.dailyReport.passed,true);assert.equal(verification.dailyReport.days.length,6);}
    assert(verification.envelope.payload.checks.some(c=>c.passed&&c.name.includes('Food→Nutrition→Dashboard')));
   }else{
    assert.throws(()=>checkEligibility(verification.envelope,{...verification.trust,now:verification.envelope.payload.createdAt+1}));
   }
   for(const observation of verification.observations){
    assert.equal(observation.run.inspect.networkMode,'none');assert.equal(observation.run.inspect.readonlyRootfs,true);
    assert.equal(observation.run.inspect.user,'10002:10002');
   }
  }
  if(row.result.status==='REFUSED'){assert.equal(row.result.kind,'refusal');assert.equal(row.result.attempts.at(-1)!.patch!.action,'refuse');refusals++;}
 }
 assert.equal(summary.lego.requests+summary.conventional.requests,rows.reduce((n,r)=>n+r.result.attempts.length,0));
 phases.push({name,gate:summary.gate,tasks:rows.length,lego:summary.lego,conventional:summary.conventional});
 assert.equal(protocol.maxAttemptsPerTask,novel?1:2);
 if(novel){
  assert.equal(rows.length,4,'novel comparison did not complete its two matched pairs');
  const marker='\nConventional synthetic project context';
  for(const repetition of [1,2]){
   const pair=rows.slice((repetition-1)*2,repetition*2);
   assert.deepEqual(pair.map(r=>r.workflow),repetition===1?['lego','conventional']:['conventional','lego']);
   const compact=pair.find(r=>r.workflow==='lego')!.result.attempts[0]!.messages;
   const broader=pair.find(r=>r.workflow==='conventional')!.result.attempts[0]!.messages;
   assert.deepEqual(compact[0],broader[0]);assert.equal(compact[1]!.content,broader[1]!.content.split(marker)[0]);
   const context=broader[1]!.content.split(marker)[1]!;
   assert(!/kg raw chicken|kilograms to grams|closeout-check-/.test(context));
   assert(!JSON.stringify(broader).includes('closeout-check-'));
  }
 }
}
const proposalAttempts=['correction-proposal.json','correction-proposal-retry.json'].map(read);
const reservations=proposalAttempts.map(a=>a.requestId);
assert.equal(new Set(reservations).size,2);
for(const id of reservations)assert(ledger.requests.some((r:{id:string})=>r.id===id));
assert.equal(proposalAttempts[0].status,'FAILED');
const proposal=proposalAttempts[1];
assert.deepEqual(validatePatch(proposal.generation.text),proposal.proposal);
assert.equal(proposal.proposal.action,'refuse');
assert.equal(proposal.status,'AWAITING_HUMAN_REVIEW');
assert.equal(generations+proposalAttempts.length,ledger.requests.length,'request accounting mismatch');
const regression=read('protected-regression/summary.json');assert.equal(regression.gate,'PASS');assert.equal(regression.scenarios,21);assert.equal(regression.evidenceForgeryChallenges.length,10);
const offline=read('offline/summary.json');assert.equal(offline.gate,'PASS');assert.equal(offline.completedTasks,10);
const wrong=read('offline/03-protein-repair-lego-r1/attempt-1/verification.json');assert.equal(wrong.ownTest.exitCode,0);assert.equal(wrong.envelope.payload.result,'REJECT');
const latest=read('latest-replay.json');const replayPath=relative(process.cwd(),latest.directory);assert(replayPath.startsWith(dir+'/'));
const replay=JSON.parse(readFileSync(join(replayPath,'summary.json'),'utf8'));assert.equal(replay.newModelRequests,0);assert.equal(replay.gate,'PASS');
const replayFile=(name:string)=>readFileSync(join(replayPath,name));
const environment=JSON.parse(replayFile('trusted-snapshot/environment.json').toString());
for(const [file,expected] of [['verification.json','PASS'],['wrong-date-verification.json','REJECT']] as const){
 const v=JSON.parse(replayFile(file).toString()) as Verification;
 const trust={...v.trust,publicKey:replayFile('trusted-snapshot/public-key.pem').toString(),
  verifierDigest:sha(replayFile('trusted-snapshot/verifier.mjs')),policyDigest:sha(replayFile('trusted-snapshot/policy.json')),
  observationsDigest:sha(JSON.stringify(v.observations)),protectedSuiteDigest:sha(replayFile('trusted-snapshot/protected-suite.json')),
  environmentDigest:sha(JSON.stringify({...environment,impactDigest:v.impactDigest,executionMode:'full-protected-wire-oracle',
   dailyVerifierDigest:sha(replayFile('trusted-snapshot/day-verifier.mjs')),dailyReportDigest:sha(JSON.stringify(v.dailyReport))}))};
 assert.deepEqual(trust,v.trust);
 assert(verify(null,Buffer.from(JSON.stringify(v.envelope.payload)),trust.publicKey,Buffer.from(v.envelope.signature,'base64')));
 for(const key of ['environmentDigest','observationsDigest','protectedSuiteDigest','verifierDigest','policyDigest','candidateDigest'] as const)assert.equal(v.envelope.payload[key],trust[key]);
 assert.equal(v.envelope.payload.result,expected);
 if(expected==='PASS'){
  assert.deepEqual(replay.days,v.dailyReport.days);assert.equal(v.dailyReport.days.length,3);assert.equal(v.dailyReport.passed,true);
  assert.equal(v.impactDigest,sha(JSON.stringify(JSON.parse(replayFile('impact-report.json').toString()))));
  assert.equal(v.artifactDigest,replay.candidateDigest);
  checkEligibility(v.envelope,{...trust,now:v.envelope.payload.createdAt+1});
 }else{
  assert.equal(v.dailyReport.passed,false);assert(v.envelope.payload.violations.includes('daily-composition-failed'));
  assert.throws(()=>checkEligibility(v.envelope,{...trust,now:v.envelope.payload.createdAt+1}));
 }
}
const result={phase:'0.4',gate:'CONDITIONAL',technicalDemo:'PASS',quality:'Novel paired benchmark completed. Broader Health task coverage and total-cost advantage remain open.',
 generatedAt:new Date().toISOString(),sourceInputDigest:local.inputDigest,benchmarkGenerations:generations,proposalModelResponses:1,reservedRequests:ledger.requests.length,maximumRequests:60,
 separatelyExecutedVerifications:verifications,verifiedCodeTasks:accepted,refusedTasks:refusals,returnedModels:[...models],
 securityRegression:{scenarios:21,forgeryChallenges:10,gate:'PASS'},offlineFixture:{tasks:10,misleadingOwnTestCaught:true},
 replay:{path:replayPath,gate:'PASS',newModelRequests:0,days:replay.days,wrongDateGate:replay.wrongDateGate},comparisons:phases,commands:local.commands,
 productionRelease:false,humanReview:'pending',trust:'Local container separation and archived signatures; no external attestation or independent test authorship'};
writeFileSync(join(dir,'commands.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
