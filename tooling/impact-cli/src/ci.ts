import { readFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DockerSandbox } from '../../../apps/sandbox-runner/src/docker.js';
import type { SandboxPolicy } from '../../../apps/sandbox-runner/src/types.js';
import { materialize, hash, type Snapshot } from './snapshot.js';
import { ResultCache, type CacheInputs } from './cache.js';
import { imageContext } from './prepare.js';
import type { ImpactReport } from './plan.js';
export interface Assertion {fullName:string;status:string;failureMessages:string[]}
export interface TestResult {passed:boolean;exitCode:number|null;numPassedTests:number;numFailedTests:number;numPendingTests:number;files:string[];failedAssertions:string[];durationMs:number;cacheHit:boolean;details:unknown;configuration:unknown}
const limits={memory:512*1024*1024,cpus:1,pids:128,wallMs:60000,tmpfs:128*1024*1024,output:4*1024*1024};
export function keyInputs(head:Snapshot,base:Snapshot,report:ImpactReport,files:string[],environment:unknown):CacheInputs {
  return {artifact:head.id,inputs:hash(JSON.stringify(files)),dependencies:hash(base.files['pnpm-lock.yaml']??'missing'),suite:report.protectedSuiteDigest,environment:hash(JSON.stringify({environment,limits})),policy:report.policyDigest,analyzer:report.analyzerDigest};
}
export async function runTests(base:Snapshot,head:Snapshot,report:ImpactReport,files:string[],cache:ResultCache<TestResult>|undefined,bypass=false):Promise<TestResult> {
  if(report.requiresProtectedSuiteReview)throw new Error('protected suite changes require human review before execution');
  if(!files.length)throw new Error('refusing an empty verification selection');
  if(files.some(f=>!report.graph.nodes.includes(`file:${f}`)||base.files[f]===undefined))throw new Error('untrusted test file selection');
  const image=JSON.parse(readFileSync('evidence/phase-0.3/ci-image.json','utf8')) as {image:string;contextDigest:string;environment:unknown};
  mkdirSync('.phase-0.3-runs',{recursive:true});const root=mkdtempSync(resolve('.phase-0.3-runs/ci-')),work=join(root,'workspace');
  const phase2=JSON.parse(readFileSync('governance/phase-0.2/policy.json','utf8')) as SandboxPolicy;
  const docker=new DockerSandbox(phase2,root),name=`lifeos-p03-${randomUUID().slice(0,12)}`,start=Date.now();
  let created=false;
  try{
    const liveEnvironment=docker.doctor();
    if(!docker.command(['image','inspect',image.image,'--format','{{.Id}}']).includes(image.image))throw new Error('trusted CI image unavailable');
    if(imageContext(base).digest!==image.contextDigest)throw new Error('trusted dependency image does not match baseline; review and prepare the matching environment');
    const inputs=keyInputs(head,base,report,files,{...image,liveEnvironment}),cached=bypass?undefined:cache?.get(inputs);
    if(cached)return {...cached,cacheHit:true};
    materialize(head,work);
    // Candidate tests/governance never replace the trusted base oracle.
    rmSync(join(work,'tests'),{recursive:true,force:true});rmSync(join(work,'governance'),{recursive:true,force:true});
    materialize({...base,files:Object.fromEntries(Object.entries(base.files).filter(([f])=>f.startsWith('tests/')||f.startsWith('governance/')))},work);
    const create=['create','--pull=never','--name',name,'--label','life-os.phase=0.3','--user','10004:10004','--read-only','--network','none','--cap-drop','ALL','--security-opt','no-new-privileges','--memory',String(limits.memory),'--memory-swap',String(limits.memory),'--cpus',String(limits.cpus),'--pids-limit',String(limits.pids),'--tmpfs',`/scratch:rw,nosuid,nodev,size=${limits.tmpfs},uid=10004,gid=10004,mode=0700`,'--env','HOME=/scratch','--env','TMPDIR=/scratch','--env','HTTP_PROXY=','--env','HTTPS_PROXY=','--env','ALL_PROXY=','--workdir','/workspace','--interactive','--entrypoint','node'];
    const mount=(source:string,target:string)=>create.push('--mount',`type=bind,source=${source},target=${target},readonly`);
    for(const parent of ['packages','apps'])for(const entry of readdirSync(join(work,parent),{withFileTypes:true}))if(entry.isDirectory()){
      const src=join(work,parent,entry.name,'src');try{readdirSync(src);mount(src,`/workspace/${parent}/${entry.name}/src`);}catch{/* packages with no source cannot execute anything */}
    }
    for(const path of ['tests','tooling','governance'])mount(join(work,path),`/workspace/${path}`);
    for(const path of ['tsconfig.json','tsconfig.build.json','vitest.config.ts','eslint.config.js'])if(base.files[path]!==undefined){const full=join(root,path);materialize({...base,files:{[path]:base.files[path]!}},root);mount(full,`/workspace/${path}`);}
    create.push(image.image,'/trusted/runner.mjs');docker.command(create);created=true;
    const inspect=JSON.parse(docker.command(['inspect',name]))[0],config=inspect.HostConfig;
    if(inspect.Config.User!=='10004:10004'||!config.ReadonlyRootfs||config.Privileged||config.NetworkMode!=='none'||config.Memory!==limits.memory||config.NanoCpus!==1e9||config.PidsLimit!==limits.pids||!config.CapDrop.includes('ALL')||!config.SecurityOpt.includes('no-new-privileges')||inspect.Mounts.some((m:{RW:boolean;Destination:string})=>m.RW||m.Destination.includes('docker.sock')))throw new Error('trusted CI isolation check failed');
    const result=spawnSync('docker',[...docker.prefix,'start','--attach','--interactive',name],{input:JSON.stringify(files),encoding:'utf8',timeout:limits.wallMs,maxBuffer:limits.output});
    const state=JSON.parse(docker.command(['inspect',name]))[0].State;
    let parsed:{exitCode:number|null;result?:{numPassedTests:number;numFailedTests:number;numPendingTests:number;testResults:{name:string;assertionResults:Assertion[]}[]};stdout:string;stderr:string};
    try{parsed=JSON.parse(result.stdout);}catch{throw new Error(`CI produced no valid result: ${result.error?.message??result.stderr}\n${result.stdout.slice(0,1500)}`);}
    const observed=(parsed.result?.testResults??[]).map(t=>t.name.replace('/workspace/','')).sort();
    if(JSON.stringify(observed)!==JSON.stringify([...files].sort()))throw new Error(`test runner omitted or added suites: ${JSON.stringify(observed)}`);
    const failedAssertions=(parsed.result?.testResults??[]).flatMap(t=>t.assertionResults.filter(a=>a.status==='failed').map(a=>`${t.name.replace('/workspace/','')} :: ${a.fullName}`)).sort();
    const passed=result.status===0&&parsed.exitCode===0&&!state.OOMKilled&&parsed.result?.numFailedTests===0&&parsed.result.numPendingTests===0;
    const record:TestResult={passed,exitCode:parsed.exitCode,numPassedTests:parsed.result?.numPassedTests??0,numFailedTests:parsed.result?.numFailedTests??0,numPendingTests:parsed.result?.numPendingTests??0,files:observed,failedAssertions,durationMs:Date.now()-start,cacheHit:false,details:parsed,configuration:{image:image.image,user:inspect.Config.User,network:config.NetworkMode,readonlyRootfs:config.ReadonlyRootfs,memory:config.Memory,nanoCpus:config.NanoCpus,pidsLimit:config.PidsLimit,mounts:inspect.Mounts.map((m:{Destination:string;RW:boolean})=>({path:m.Destination,writable:m.RW}))}};
    if(passed)cache?.put(inputs,record);return record;
  }finally{if(created)docker.command(['rm','--force',name]);rmSync(root,{recursive:true,force:true});}
}
