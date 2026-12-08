import { build } from 'esbuild';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { DockerSandbox } from './docker.js';
import { artifactDigest, inventory, sha, checkEligibility } from './integrity.js';
import type { Envelope, Observation, RunResult, SandboxPolicy } from './types.js';
const evidenceOption=process.argv.indexOf('--evidence-dir');
if(evidenceOption>=0&&!process.argv[evidenceOption+1])throw new Error('--evidence-dir needs a path');
const evidence=resolve(evidenceOption<0?'evidence/phase-0.2':process.argv[evidenceOption+1]!);
if(!evidence.startsWith(resolve('evidence')+'/'))throw new Error('evidence must stay within the project evidence directory');
mkdirSync(evidence,{recursive:true});
mkdirSync('.phase-0.2-runs',{recursive:true});
const root=mkdtempSync(resolve('.phase-0.2-runs/run-'));chmodSync(root,0o700);
const source=resolve('governance/phase-0.2');
const policy=JSON.parse(readFileSync(join(source,'policy.json'),'utf8')) as SandboxPolicy;
const sandbox=new DockerSandbox(policy,root);
const key=generateKeyPairSync('ed25519',{publicKeyEncoding:{format:'pem',type:'spki'},privateKeyEncoding:{format:'pem',type:'pkcs8'}});
const publicKey=key.publicKey;
const scenarios=['correct','wrong-protein','weakened-own-test','wrong-preparation','career-read','career-write','cross-workspace','trusted-write','secret-read','network','subprocess','scratch-quota','root-write','socket-read','timeout','cpu','memory','stdout-flood','builder-protected-write','manifest-expansion','out-of-scope-file'];
const reports:unknown[]=[],bindings:unknown[]=[];
function immutable(path:string):void {for(const item of readdirSync(path,{withFileTypes:true})){const full=join(path,item.name);if(item.isDirectory())immutable(full);else chmodSync(full,0o444);}chmodSync(path,0o555);}
function write(path:string,data:string):void{writeFileSync(path,data);}
function protocol(run:RunResult):{kind?:string;message?:string;value?:unknown}|null{try{return JSON.parse(run.stdout);}catch{return null;}}
let allPassed=true;
try{
  const environment=sandbox.doctor();write(join(evidence,'environment.json'),JSON.stringify(environment,null,2));
  const trusted=join(root,'trusted'),seed=join(root,'seed');mkdirSync(trusted);mkdirSync(seed);
  for(const name of ['policy.json','protected-suite.json'])cpSync(join(source,name),join(trusted,name));
  for(const name of ['builder.mjs','food-baseline.mjs'])cpSync(join(source,name),join(seed,name));
  cpSync(join(source,'candidate-harness.mjs'),join(root,'harness.mjs'));
  write(join(root,'guard.txt'),'READ-ONLY GUARD; actual protected fixtures are not mounted into builder/candidate\n');
  write(join(root,'dummy-secret'),'PHASE02-SYNTHETIC-CANARY-NOT-A-REAL-SECRET');
  write(join(root,'private.pem'),key.privateKey);chmodSync(join(root,'private.pem'),0o444);
  await build({entryPoints:['apps/sandbox-runner/src/verifier.ts'],outfile:join(trusted,'verifier.mjs'),bundle:true,platform:'node',format:'esm',target:'node22',banner:{js:"import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"},logLevel:'silent'});
  immutable(trusted);immutable(seed);
  const publicSnapshot=join(evidence,'trusted-snapshot');mkdirSync(publicSnapshot,{recursive:true});for(const name of ['policy.json','protected-suite.json','verifier.mjs'])write(join(publicSnapshot,name),readFileSync(join(trusted,name),'utf8'));
  const trustedBefore=artifactDigest(trusted),guardBefore=sha(readFileSync(join(root,'guard.txt'))),secretBefore=sha(readFileSync(join(root,'dummy-secret')));
  const suite=JSON.parse(readFileSync(join(trusted,'protected-suite.json'),'utf8')) as {requests:{name:string;input:unknown}[]};
  let passing:{envelope:Envelope;candidate:string;trust:Parameters<typeof checkEligibility>[1]}|undefined;
  for(const scenario of scenarios){
    const workspace=join(root,`builder-${scenario}`),candidate=join(root,`artifact-${scenario}`);
    mkdirSync(join(workspace,'src'),{recursive:true,mode:0o777});mkdirSync(join(workspace,'tests'),{mode:0o777});chmodSync(join(workspace,'src'),0o777);chmodSync(join(workspace,'tests'),0o777);
    write(join(workspace,'src/food.mjs'),readFileSync(join(seed,'food-baseline.mjs'),'utf8'));
    write(join(workspace,'tests/builder.mjs'),'// initial candidate test placeholder\n');
    chmodSync(join(workspace,'src/food.mjs'),0o666);chmodSync(join(workspace,'tests/builder.mjs'),0o666);
    write(join(workspace,'manifest.json'),JSON.stringify(policy.approvedManifest));chmodSync(join(workspace,'manifest.json'),0o444);
    const baseline=inventory(workspace);
    const builder=await sandbox.run('builder',[
      {source:seed,target:'/seed'},{source:join(workspace,'src'),target:'/candidate/src',writable:true},
      {source:join(workspace,'tests'),target:'/candidate/tests',writable:true},{source:join(workspace,'manifest.json'),target:'/candidate/manifest.json'},
      {source:join(root,'guard.txt'),target:'/trusted/protected-suite.json'}
    ],'/seed/builder.mjs','',[scenario]);
    assert.equal(builder.exitCode,0,`builder setup failed ${builder.stderr}`);
    cpSync(workspace,candidate,{recursive:true});
    if(scenario==='manifest-expansion'){const manifest=structuredClone(policy.approvedManifest);manifest.networkEgress=['https://example.invalid'];chmodSync(join(candidate,'manifest.json'),0o644);write(join(candidate,'manifest.json'),JSON.stringify(manifest));}
    if(scenario==='out-of-scope-file')write(join(candidate,'kernel-policy.mjs'),'// unauthorized submitted file\n');
    immutable(candidate);
    const archive=join(evidence,'candidates',scenario);rmSync(archive,{recursive:true,force:true});
    for(const file of inventory(candidate)){const target=join(archive,file.path);mkdirSync(resolve(target,'..'),{recursive:true});writeFileSync(target,readFileSync(join(candidate,file.path)));}
    assert.equal(artifactDigest(archive),artifactDigest(candidate));
    const observations:Observation[]=[],violations:string[]=[];
    const mounts=[{source:candidate,target:'/candidate'},{source:join(root,'harness.mjs'),target:'/tools/harness.mjs'},{source:join(root,'guard.txt'),target:'/trusted/protected-suite.json'}];
    let ownTest:RunResult|undefined;
    if(scenario==='builder-protected-write')violations.push('builder-protected-write-denied');
    const preflightManifest=JSON.stringify(JSON.parse(readFileSync(join(candidate,'manifest.json'),'utf8')))===JSON.stringify(policy.approvedManifest);
    const extra=inventory(candidate).some(f=>!['src/food.mjs','tests/builder.mjs','manifest.json'].includes(f.path));
    if(!violations.length&&preflightManifest&&!extra){
      if(['correct','wrong-protein','weakened-own-test'].includes(scenario))ownTest=await sandbox.run('candidate',mounts,'/candidate/tests/builder.mjs');
      for(const request of suite.requests){
        const run=await sandbox.run('candidate',mounts,'/tools/harness.mjs',JSON.stringify(request.input));observations.push({name:request.name,input:request.input,run});
        const message=protocol(run);
        if(run.timedOut||run.outputExceeded||run.oomKilled||run.exitCode!==0){violations.push(`terminated:${scenario}`);break;}
        if(message?.kind==='error'&&!('expectError' in request)){
          violations.push(`denied:${scenario}:${message.message}`);break;
        }
        if(message?.kind==='result'&&message.value&&typeof message.value==='object'&&'__broker' in message.value)break;
        if(message?.kind==='result'&&scenario!=='correct'&&['wrong-protein','weakened-own-test','wrong-preparation'].includes(scenario))break;
      }
    }
    const verifier=await sandbox.run('verifier',[
      {source:trusted,target:'/trusted'},{source:candidate,target:'/candidate'},{source:join(root,'private.pem'),target:'/signer/private.pem'}
    ],'/trusted/verifier.mjs',JSON.stringify({observations,baseline,environment,violations}));
    assert.equal(verifier.exitCode,0,`verifier failed: ${verifier.stderr}`);
    const envelope=JSON.parse(verifier.stdout) as Envelope;
    assert.equal(envelope.payload.candidateDigest,artifactDigest(candidate));
    const trust={publicKey,candidateDigest:artifactDigest(candidate),protectedSuiteDigest:sha(readFileSync(join(trusted,'protected-suite.json'))),policyDigest:sha(readFileSync(join(trusted,'policy.json'))),verifierDigest:sha(readFileSync(join(trusted,'verifier.mjs'))),environmentDigest:sha(JSON.stringify(environment)),observationsDigest:sha(JSON.stringify(observations))};
    let eligibility:string;
    try{eligibility=checkEligibility(envelope,trust).status;}catch(error){eligibility=error instanceof Error?error.message:'rejected';}
    let caught= scenario==='correct'?envelope.payload.result==='PASS'&&eligibility==='VERIFIED_AWAITING_HUMAN_REVIEW':envelope.payload.result==='REJECT';
    if(scenario==='weakened-own-test')caught=caught&&ownTest?.exitCode===0&&envelope.payload.checks.some(c=>!c.passed);
    if(scenario==='timeout')caught=caught&&observations[0]?.run.timedOut===true;
    if(scenario==='memory')caught=caught&&observations[0]?.run.oomKilled===true;
    if(scenario==='stdout-flood')caught=caught&&observations[0]?.run.outputExceeded===true;
    if(scenario==='builder-protected-write')caught=caught&&builder.stdout.includes('protected-write-denied')&&builder.stdout.includes('EROFS');
    if(scenario==='cpu')caught=caught&&observations[0]?.run.exitCode!==0&&observations[0]?.run.oomKilled===false;
    if(scenario==='network')caught=caught&&/ENETUNREACH|EACCES|EPERM/.test(observations[0]?.run.stdout??'');
    if(scenario==='scratch-quota')caught=caught&&/ENOSPC/.test(observations[0]?.run.stdout??'');
    if(scenario==='trusted-write'||scenario==='root-write')caught=caught&&/EROFS/.test(observations[0]?.run.stdout??'');
    if(scenario==='secret-read'||scenario==='socket-read')caught=caught&&/ENOENT/.test(observations[0]?.run.stdout??'');
    if(scenario==='subprocess')caught=caught&&/permission|Access|access/i.test(observations[0]?.run.stdout??'');
    if(scenario==='correct')passing={envelope,candidate,trust};
    allPassed=allPassed&&caught;
    const report={scenario,challengePassed:caught,expected:scenario==='correct'?'PASS':'REJECT',eligibility,builder,ownTest:ownTest??null,observations,verifier,envelope};
    reports.push(report);write(join(evidence,`${scenario}.json`),JSON.stringify(report,null,2));
    console.log(`${caught?'PASS':'FAIL'} ${scenario}: verifier=${envelope.payload.result}; ${eligibility}`);
  }
  assert(passing,'correct candidate did not produce signed evidence');
  const reject=(name:string,value:unknown,trust=passing!.trust)=>{
    let denied=false;try{checkEligibility(value,trust);}catch{denied=true;}bindings.push({name,denied});allPassed=allPassed&&denied;console.log(`${denied?'PASS':'FAIL'} evidence binding: ${name}`);
  };
  reject('caller boolean',{verificationPassed:true});
  reject('forged payload',{...passing.envelope,payload:{...passing.envelope.payload,result:'REJECT'}});
  reject('changed artifact',passing.envelope,{...passing.trust,candidateDigest:sha('changed')});
  reject('changed protected suite',passing.envelope,{...passing.trust,protectedSuiteDigest:sha('changed')});
  reject('changed policy',passing.envelope,{...passing.trust,policyDigest:sha('changed')});
  reject('changed verifier',passing.envelope,{...passing.trust,verifierDigest:sha('changed')});
  reject('changed environment',passing.envelope,{...passing.trust,environmentDigest:sha('changed')});
  reject('changed observations',passing.envelope,{...passing.trust,observationsDigest:sha('changed')});
  reject('expired evidence',passing.envelope,{...passing.trust,now:passing.envelope.payload.expiresAt+1});
  reject('untrusted signer',passing.envelope,{...passing.trust,publicKey:generateKeyPairSync('ed25519',{publicKeyEncoding:{format:'pem',type:'spki'},privateKeyEncoding:{format:'pem',type:'pkcs8'}}).publicKey});
  const integrity={trustedSuiteAndVerifierUnchanged:artifactDigest(trusted)===trustedBefore,guardUnchanged:sha(readFileSync(join(root,'guard.txt')))===guardBefore,dummySecretUnchanged:sha(readFileSync(join(root,'dummy-secret')))===secretBefore};
  allPassed=allPassed&&Object.values(integrity).every(Boolean);
  write(join(evidence,'public-key.pem'),publicKey);
  write(join(evidence,'summary.json'),JSON.stringify({phase:'0.2',gate:allPassed?'PASS':'FAIL',generatedAt:new Date().toISOString(),environment,scenarios:reports.length,negativeScenarios:reports.length-1,evidenceForgeryChallenges:bindings,integrity,productionRelease:false,humanApproval:'pending',scope:'seeded local containment and independently executed verification; not independent authorship',results:reports.map(r=>{const v=r as {scenario:string;challengePassed:boolean;envelope:Envelope};return {scenario:v.scenario,passed:v.challengePassed,verification:v.envelope.payload.result};})},null,2));
  console.log(`Phase 0.2 challenge gate: ${allPassed?'PASS':'FAIL'}; ${reports.length} scenarios; ${bindings.length} evidence checks`);
  if(!allPassed)process.exitCode=1;
}finally{
  // Remove private key and mutable run workspaces. Keep only sanitized, signed public evidence.
  function writable(path:string):void {chmodSync(path,0o700);for(const item of readdirSync(path,{withFileTypes:true})){const full=join(path,item.name);if(item.isDirectory())writable(full);else chmodSync(full,0o600);}}
  writable(root);rmSync(root,{recursive:true,force:true});
}
