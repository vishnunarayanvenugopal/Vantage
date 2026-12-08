import {build} from 'esbuild';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {chmodSync,copyFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DockerSandbox} from '../../sandbox-runner/src/docker.js';
import {artifactDigest,checkEligibility,inventory,sha} from '../../sandbox-runner/src/integrity.js';
import type {Envelope,Observation,RunResult,SandboxPolicy} from '../../sandbox-runner/src/types.js';
import type {Patch} from './contracts.js';

export interface Verification {
  status:'VERIFIED_AWAITING_HUMAN_REVIEW'|'REJECTED';artifactDigest:string;impactDigest:string;feedback:string;
  dailyReport:{passed:boolean;days:Awaited<ReturnType<typeof import('./day-composition.js').verifyDays>>};
  envelope:Envelope;trust:Parameters<typeof checkEligibility>[1];observations:Observation[];verifier:RunResult;ownTest:RunResult|null;candidate:string;
}
export class VerificationSession {
  private constructor(readonly root:string,readonly trusted:string,readonly sandbox:DockerSandbox,readonly policy:SandboxPolicy,
    readonly environment:Record<string,unknown>,readonly publicKey:string,private readonly keyPath:string){}
  static async create(root:string,archive:string,suitePath='governance/phase-0.4/protected-suite.json'):Promise<VerificationSession>{
    const policy=JSON.parse(readFileSync('governance/phase-0.2/policy.json','utf8')) as SandboxPolicy;
    const trusted=join(root,'trusted');mkdirSync(trusted);
    copyFileSync('governance/phase-0.2/policy.json',join(trusted,'policy.json'));
    copyFileSync(suitePath,join(trusted,'protected-suite.json'));
    copyFileSync('governance/phase-0.2/candidate-harness.mjs',join(root,'harness.mjs'));
    await build({entryPoints:{verifier:'apps/sandbox-runner/src/verifier.ts','day-verifier':'apps/builder/src/day-verifier.ts'},outdir:trusted,outExtension:{'.js':'.mjs'},bundle:true,platform:'node',format:'esm',target:'node22',
      banner:{js:"import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"},logLevel:'silent'});
    const key=generateKeyPairSync('ed25519',{publicKeyEncoding:{format:'pem',type:'spki'},privateKeyEncoding:{format:'pem',type:'pkcs8'}}),keyPath=join(root,'private.pem');
    writeFileSync(keyPath,key.privateKey,{mode:0o444});
    mkdirSync(archive,{recursive:true});
    for(const name of ['policy.json','protected-suite.json','verifier.mjs','day-verifier.mjs']){
      chmodSync(join(trusted,name),0o444);copyFileSync(join(trusted,name),join(archive,name));
    }
    chmodSync(trusted,0o555);writeFileSync(join(archive,'public-key.pem'),key.publicKey);
    const sandbox=new DockerSandbox(policy,root),environment=sandbox.doctor();
    writeFileSync(join(archive,'environment.json'),JSON.stringify(environment,null,2));
    return new VerificationSession(root,trusted,sandbox,policy,environment,key.publicKey,keyPath);
  }
  async verify(patch:Patch,baselineSource:string,impact:unknown):Promise<Verification>{
    if(patch.action!=='patch')throw new Error('only implementations enter verification');
    const candidate=join(this.root,'candidate-'+randomUUID());mkdirSync(join(candidate,'src'),{recursive:true});mkdirSync(join(candidate,'tests'));
    writeFileSync(join(candidate,'src/food.mjs'),baselineSource);
    writeFileSync(join(candidate,'tests/builder.mjs'),'// No builder-authored tests supplied. Not acceptance authority.\n');
    writeFileSync(join(candidate,'manifest.json'),JSON.stringify(this.policy.approvedManifest));
    const baseline=inventory(candidate);
    for(const file of patch.files){
      // Redundant fixed allowlist even when called without the public schema validator.
      if(!this.policy.allowedChanges.includes(file.path))throw new Error('verification path outside approved scope');
      writeFileSync(join(candidate,file.path),file.content);
    }
    for(const file of inventory(candidate))chmodSync(join(candidate,file.path),0o444);
    chmodSync(join(candidate,'src'),0o555);chmodSync(join(candidate,'tests'),0o555);chmodSync(candidate,0o555);
    const mounts=[{source:candidate,target:'/candidate'},{source:join(this.root,'harness.mjs'),target:'/tools/harness.mjs'}];
    const ownTest=patch.files.some(f=>f.path==='tests/builder.mjs')?await this.sandbox.run('candidate',mounts,'/candidate/tests/builder.mjs'):null;
    const suite=JSON.parse(readFileSync(join(this.trusted,'protected-suite.json'),'utf8')) as {requests:{name:string;input:unknown}[]};
    const observations:Observation[]=[];
    for(const request of suite.requests){
      const run=await this.sandbox.run('candidate',mounts,'/tools/harness.mjs',JSON.stringify(request.input));
      observations.push({name:request.name,input:request.input,run});
      if(run.exitCode!==0||run.timedOut||run.outputExceeded||run.oomKilled)break;
    }
    const daily=await this.sandbox.run('verifier',[{source:this.trusted,target:'/trusted'}],'/trusted/day-verifier.mjs',JSON.stringify(observations));
    if(daily.exitCode!==0||daily.timedOut||daily.outputExceeded||daily.oomKilled)throw new Error('daily verifier unavailable');
    const dailyReport=JSON.parse(daily.stdout) as Verification['dailyReport'];
    const impactDigest=sha(JSON.stringify(impact)),environment={...this.environment,impactDigest,executionMode:'full-protected-wire-oracle',
      dailyVerifierDigest:sha(readFileSync(join(this.trusted,'day-verifier.mjs'))),dailyReportDigest:sha(JSON.stringify(dailyReport))};
    const violations:string[]=[];
    if(dailyReport.passed!==true)violations.push('daily-composition-failed');
    if(ownTest&&(ownTest.exitCode!==0||ownTest.timedOut||ownTest.outputExceeded||ownTest.oomKilled))violations.push('builder-own-test-failed-or-terminated');
    const verifier=await this.sandbox.run('verifier',[{source:this.trusted,target:'/trusted'},{source:candidate,target:'/candidate'},{source:this.keyPath,target:'/signer/private.pem'}],
      '/trusted/verifier.mjs',JSON.stringify({observations,baseline,environment,violations}));
    if(verifier.exitCode!==0||verifier.timedOut||verifier.outputExceeded||verifier.oomKilled)throw new Error('trusted verifier unavailable; no candidate accepted');
    const envelope=JSON.parse(verifier.stdout) as Envelope;
    const trust={publicKey:this.publicKey,candidateDigest:artifactDigest(candidate),protectedSuiteDigest:sha(readFileSync(join(this.trusted,'protected-suite.json'))),
      policyDigest:sha(readFileSync(join(this.trusted,'policy.json'))),verifierDigest:sha(readFileSync(join(this.trusted,'verifier.mjs'))),environmentDigest:sha(JSON.stringify(environment)),observationsDigest:sha(JSON.stringify(observations))};
    let status:Verification['status']='REJECTED';
    try{status=checkEligibility(envelope,trust).status as Verification['status'];}catch{/* Preserve independent rejected verdict. */}
    const failures=envelope.payload.checks.filter(c=>!c.passed).map(c=>c.name);
    // Only names, never hidden inputs, expected values, raw candidate stderr or fixture source.
    const feedback=status==='REJECTED'?`Independent verification rejected: ${failures.join(', ')||'policy or evidence checks'}. Recheck the published requirements; protected fixtures are withheld.`:'verified; human review required';
    return {status,dailyReport,artifactDigest:trust.candidateDigest,impactDigest,feedback,envelope,trust,observations,verifier,ownTest,candidate:resolve(candidate)};
  }
}
