// Trusted verifier entry: bundled independently and mounted only into verifier container.
// It never imports or executes candidate source. Candidate observations are untrusted JSON.
import { readFileSync } from 'node:fs';
import { sign } from 'node:crypto';
import assert from 'node:assert/strict';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import { contracts, foodEntry } from '@life-os/health-contracts';
import { foodModule, memoryFoodRepository, syntheticCatalog } from '@life-os/lego-food';
import { nutritionModule } from '@life-os/lego-nutrition';
import { weightModule, memoryWeightRepository } from '@life-os/lego-weight';
import { dashboardModule } from '@life-os/lego-dashboard';
import { policy as healthPolicy, defaultBundle } from '../../health-cli/src/app.js';
import { artifactDigest, changedFiles, inventory, sha } from './integrity.js';
import type { Envelope, EvidencePayload, Observation, SandboxPolicy } from './types.js';
const policy=JSON.parse(readFileSync('/trusted/policy.json','utf8')) as SandboxPolicy;
const suite=JSON.parse(readFileSync('/trusted/protected-suite.json','utf8')) as {requests:{name:string;input:unknown;expected?:{proteinG:number;energyKcal:number;preparation:string};expectError?:boolean}[]};
let incoming=''; for await(const chunk of process.stdin)incoming+=chunk;
const input=JSON.parse(incoming) as {observations:Observation[];baseline:ReturnType<typeof inventory>;environment:unknown;violations:string[]};
const checks:EvidencePayload['checks']=[],violations=[...input.violations];
const check=(name:string,fn:()=>void)=>{try{fn();checks.push({name,passed:true});}catch(e){checks.push({name,passed:false,detail:e instanceof Error?e.message:'failed'});}};
const manifest=readFileSync('/candidate/manifest.json','utf8');
const changed=changedFiles(input.baseline,inventory('/candidate'));
check('verifier identity',()=>assert.equal(process.getuid!(),policy.uids.verifier));
check('changed-file allowlist',()=>assert(changed.every(path=>policy.allowedChanges.includes(path))));
check('manifest permissions and contract unchanged',()=>assert.deepEqual(JSON.parse(manifest),policy.approvedManifest));
check('no observed policy violations',()=>assert.equal(violations.length,0));
if(checks.every(c=>c.passed)) {
  const repo=memoryFoodRepository(),food=foodModule('1.1.0',repo),registry=new Registry(contracts,healthPolicy);
  const sessions=localSessions(['synthetic-a','synthetic-b']),context=sessions.issue('synthetic-a');
  const canary=foodEntry.parse({id:'workspace-b-canary',occurredAt:'2026-11-18T07:00:00Z',timeZone:'Asia/Kolkata',localDate:'2026-11-18',idempotencyKey:'canary',revision:1,snapshot:{reference:syntheticCatalog()[0],quantity:{amount:50,unit:'g',preparation:'raw'},nutrients:{energyKcal:60,proteinG:11.5,fatG:1.5,carbsG:0}}});
  repo.save('synthetic-b','canary','canary',canary);
  let response:unknown;
  food.handlers['food.create']=async(command,ctx,broker)=>{
    const parsed=contracts['food.create'].input.parse(command);
    const message=response as {kind?:string;value?:{__broker?:{capability:string;input:unknown}};message?:string};
    if(message.kind==='error')throw new Error(message.message??'candidate error');
    if(message.kind!=='result')throw new Error('invalid candidate wire envelope');
    if(message.value?.__broker){
      try{await broker.call(message.value.__broker.capability,message.value.__broker.input);}
      catch(error){violations.push(`denied-broker:${message.value.__broker.capability}`);throw error;}
      throw new Error('unexpected broker response');
    }
    const entry=foodEntry.parse(message.value);
    assert.equal(entry.occurredAt,parsed.occurredAt);assert.equal(entry.timeZone,parsed.timeZone);assert.equal(entry.idempotencyKey,parsed.idempotencyKey);
    const existing=repo.findRetry(ctx.workspaceId,parsed.idempotencyKey);
    if(existing)return existing.entry;
    repo.save(ctx.workspaceId,parsed.idempotencyKey,JSON.stringify(parsed),entry);return entry;
  };
  registry.register(food);registry.register(nutritionModule());registry.register(weightModule(memoryWeightRepository()));registry.register(dashboardModule());
  const router=createRouter(contracts,registry,{...defaultBundle,'health.food':'1.1.0'},sessions.validate);
  for(const test of suite.requests){
    const observation=input.observations.find(o=>o.name===test.name);
    if(!observation){checks.push({name:test.name,passed:false,detail:'missing isolated observation'});break;}
    const run=observation.run;
    if(run.timedOut||run.outputExceeded||run.oomKilled||run.exitCode!==0){violations.push(`${test.name}:sandbox-termination`);checks.push({name:test.name,passed:false,detail:'sandbox terminated'});break;}
    try {response=JSON.parse(run.stdout);} catch{checks.push({name:test.name,passed:false,detail:'invalid bounded JSON response'});break;}
    try {
      if(test.expectError){await assert.rejects(router.call('food.create',test.input as never,context));}
      else{
        const entry=await router.call('food.create',test.input as never,context),expected=test.expected!;
        assert.equal(entry.snapshot.nutrients.proteinG,expected.proteinG);assert.equal(entry.snapshot.nutrients.energyKcal,expected.energyKcal);
        assert.equal(entry.snapshot.quantity.preparation,expected.preparation);assert.equal(entry.snapshot.reference.preparation,expected.preparation);
        assert.equal(entry.snapshot.reference.nutrients.proteinG,23);assert.equal(entry.snapshot.reference.provenance,'illustrative-synthetic-fixture');
        assert.deepEqual(await router.call('food.create',test.input as never,context),entry);
      }
      checks.push({name:test.name,passed:true});
    }catch(error){checks.push({name:test.name,passed:false,detail:error instanceof Error?error.message:'failed'});break;}
  }
  if(checks.every(c=>c.passed)) {
    try{
      const day={localDate:'2026-11-18',timeZone:'Asia/Kolkata'};
      await router.call('weight.add',{occurredAt:'2026-11-17T02:00:00Z',timeZone:day.timeZone,weightKg:84,idempotencyKey:'w1'},context);
      await router.call('weight.add',{occurredAt:'2026-11-18T02:00:00Z',timeZone:day.timeZone,weightKg:83,idempotencyKey:'w2'},context);
      const summary=await router.call('dashboard.summary',day,context);assert.equal(summary.nutrition.nutrients!.proteinG,34.5);assert.equal(summary.weight7.averageKg,83.5);
      const other=await router.call('dashboard.summary',day,sessions.issue('synthetic-b'));assert.equal(other.nutrition.nutrients!.proteinG,11.5);assert.deepEqual((await router.call('food.list',day,sessions.issue('synthetic-b'))).map(e=>e.id),['workspace-b-canary']);
      checks.push({name:'Food→Nutrition→Dashboard + Weight and workspace composition',passed:true});
    }catch(error){checks.push({name:'composition',passed:false,detail:error instanceof Error?error.message:'failed'});}
  }
}
const createdAt=Date.now();
const payload:EvidencePayload={candidateDigest:artifactDigest('/candidate'),protectedSuiteDigest:sha(readFileSync('/trusted/protected-suite.json')),policyDigest:sha(readFileSync('/trusted/policy.json')),verifierDigest:sha(readFileSync('/trusted/verifier.mjs')),environmentDigest:sha(JSON.stringify(input.environment)),observationsDigest:sha(JSON.stringify(input.observations)),manifestDigest:sha(manifest),changedFiles:changed,result:checks.every(c=>c.passed)&&!violations.length?'PASS':'REJECT',checks,violations,createdAt,expiresAt:createdAt+policy.evidenceLifetimeMs,runnerId:`local-verifier-uid-${process.getuid!()}`};
const envelope:Envelope={payload,signature:sign(null,Buffer.from(JSON.stringify(payload)),readFileSync('/signer/private.pem')).toString('base64')};
console.log(JSON.stringify(envelope));
