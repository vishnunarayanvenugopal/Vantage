import {chmodSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {capture} from '../../../tooling/impact-cli/src/snapshot.js';
import {artifactDigest,checkEligibility,sha} from '../../sandbox-runner/src/integrity.js';
import {LocalBuilder} from './provider.js';
import {messagesFor,tasks} from './tasks.js';
import {runAgent,type AgentResult} from './agent.js';
import {candidateImpact} from './impact.js';
import {VerificationSession,type Verification} from './verification.js';
import type {BuilderAdapter,Patch,Workflow} from './contracts.js';

function option(name:string,fallback:string):string {const i=process.argv.indexOf(name);if(i<0)return fallback;const value=process.argv[i+1];if(!value||value.startsWith('--'))throw new Error(`${name} requires a value`);return value;}
const mode=option('--mode','replay');if(!['live','offline','replay'].includes(mode))throw new Error('unknown Builder mode');
const repetitions=Number(option('--repetitions',mode==='live'?'3':'1'));
if(!Number.isInteger(repetitions)||repetitions<1||repetitions>3)throw new Error('repetitions must be 1..3');
const evidence=resolve(option('--out',mode==='replay'?`evidence/phase-0.4/replays/${Date.now()}`:`evidence/phase-0.4/${mode}`));
if(!evidence.startsWith(resolve('evidence/phase-0.4')+'/'))throw new Error('output must remain in Phase 0.4 evidence');
if(existsSync(join(evidence,'protocol.json')))throw new Error('preserve existing evidence; choose a fresh --out, never reset a ledger');
mkdirSync(evidence,{recursive:true});mkdirSync('.phase-0.4-runs',{recursive:true});
const root=mkdtempSync(resolve('.phase-0.4-runs/builder-'));chmodSync(root,0o700);
const rows:{id:string;workflow:Workflow;repetition:number;result:AgentResult;wallMs:number}[]=[];
const base=capture(process.cwd());
const wholeContext=Object.fromEntries(Object.entries(base.files).filter(([path])=>/^packages\/.+\/(?:src\/.+\.ts|package.json)$/.test(path)||/^apps\/health-cli\/src\/(?:app|demo)\.ts$/.test(path)));
let session:VerificationSession;
function save(path:string,value:unknown){writeFileSync(join(evidence,path),JSON.stringify(value,null,2)+'\n');}
function writable(path:string){chmodSync(path,0o700);for(const e of readdirSync(path,{withFileTypes:true})){const p=join(path,e.name);if(e.isDirectory())writable(p);else chmodSync(p,0o600);}}
try{
  const requestedTasks=option('--tasks','all');
  const novel=requestedTasks==='kilograms'&&mode==='live';
  const allTasks=tasks().filter(task=>novel===(task.id==='kilograms'));
  const suitePath=novel?'governance/phase-0.4/protected-suite-kilograms.json':'governance/phase-0.4/protected-suite.json';
  const maxAttempts=novel?1:2;
  if(novel&&repetitions!==2)throw new Error('kilograms comparison uses two paired repetitions');
  if(novel&&Object.values(wholeContext).some(source=>/kg raw chicken|kilograms to grams|closeout-check-/.test(source)))throw new Error('novel task or private cases leaked into broader context');
  session=await VerificationSession.create(root,join(evidence,'trusted-snapshot'),suitePath);
  const taskSet=requestedTasks==='all'?allTasks:allTasks.filter(task=>requestedTasks.split(',').includes(task.id));
  if(!taskSet.length||requestedTasks!=='all'&&taskSet.length!==new Set(requestedTasks.split(',')).size)throw new Error('unknown task selection');
  save('analysis-baseline.json',base);
  save('protected-source.json',Object.entries(base.files).filter(([path])=>/^packages\/(?:kernel-|health-contracts\/)/.test(path)||path.startsWith('apps/sandbox-runner/')||path.startsWith('governance/phase-0.2/')||path==='apps/health-cli/src/app.ts').map(([path,content])=>({path,digest:sha(content)})));
  save('protocol.json',{phase:'0.4',mode,model:mode==='live'?'local/disabled':'no external inference',repetitions,maxAttemptsPerTask:maxAttempts,maxNewRequests:0,
    contextModes:['lego','conventional'],fairness:'Same task, baseline, model, schema, sampling, seed, attempts, allowed files and independent verifier; conventional receives the entire synthetic benchmark project source context.',
    wholeContextFiles:Object.keys(wholeContext),wholeContextBytes:Buffer.byteLength(JSON.stringify(wholeContext)),taskSpecs:taskSet,
    environment:session.environment,baselineSourceDigest:base.id,protectedSuiteDigest:sha(readFileSync(suitePath)),
    modelSettings:{max_tokens:1536,temperature:0.2,reasoning:{enabled:false},response_format:'json_schema; strict local validation remains mandatory',seeds:[17,29,43]},
    boundary:'Generated code runs only in Phase 0.2 candidate containers; separate verifier consumes untrusted observations. No install scripts, shell tools or automatic activation.',
    limits:['Small Food-only laboratory task set; other application LEGOs and general repo-agent abilities not established','Host owner and this engineering session can edit trusted tests; no independent authorship or externally administered CI claim','Impact selection is projected onto the isolated handler; complete wire acceptance/composition oracle always runs, not every selected Vitest assertion','Conventional baseline is a full-context synthetic benchmark repository with the same bounded editing interface, not an unrestricted commercial IDE agent','No rollout, persistent data migration or zero-downtime proof']});
  if(mode==='replay'){
    const original=resolve(option('--source','evidence/phase-0.4/live'));
    if(!original.startsWith(resolve('evidence/phase-0.4')+'/'))throw new Error('replay source must be Phase 0.4 evidence');
    const demo=JSON.parse(readFileSync(join(original,'demo-candidate.json'),'utf8')) as {patch:Patch;baseline:string;candidateDigest:string;originalEvidence:string;generatedBy:string};
    if(demo.generatedBy!=='local/disabled')throw new Error('Personal build accepts only local provider artifacts');
    const historical=JSON.parse(readFileSync(join(original,demo.originalEvidence),'utf8')) as Verification;
    if(artifactDigest(join(original,demo.originalEvidence.replace('/verification.json','/candidate')))!==demo.candidateDigest)throw new Error('archived candidate changed');
    checkEligibility(historical.envelope,{...historical.trust,now:historical.envelope.payload.createdAt+1});
    const impact=candidateImpact(base,demo.patch.files.find(f=>f.path==='src/food.mjs')!.content);
    const verified=await session.verify(demo.patch,demo.baseline,impact);
    if(verified.artifactDigest!==demo.candidateDigest||verified.status!=='VERIFIED_AWAITING_HUMAN_REVIEW')throw new Error('replay did not independently reproduce acceptance');
    save('verification.json',verified);save('impact-report.json',impact);
    // This deliberately wrong synthetic candidate still returns the expected nutrient totals.
    const fixture=readFileSync('governance/phase-0.2/food-baseline.mjs','utf8');
    const wrongDay=fixture.replace('allowLongUnits = false','allowLongUnits = true')
      .replace('timeZone:input.timeZone,year:', "timeZone:'UTC',year:");
    const negative=await session.verify({action:'patch',reason:'UTC-date regression fixture',files:[{path:'src/food.mjs',content:wrongDay}]},fixture,candidateImpact(base,wrongDay));
    if(negative.status!=='REJECTED'||negative.dailyReport.passed||!negative.envelope.payload.violations.includes('daily-composition-failed'))throw new Error('wrong local date escaped daily verification');
    save('wrong-date-verification.json',negative);
    console.log('REPLAY: genuinely AI-generated archived Food candidate passed fresh isolated verification.');
    const entry=JSON.parse(verified.observations.find(o=>o.name==='new-grammar')!.run.stdout).value;
    console.log(JSON.stringify({input:'150 grams raw chicken',quantity:entry.snapshot.quantity,nutrients:entry.snapshot.nutrients,
      days:verified.dailyReport.days,compositionCheck:verified.envelope.payload.checks.find(c=>c.name.includes('Food→Nutrition→Dashboard'))},null,2));
    console.log('Kernel, active application and release authority unchanged; awaiting human review.');
    save('summary.json',{phase:'0.4',mode,gate:'PASS',newModelRequests:0,status:verified.status,candidateDigest:verified.artifactDigest,
      wrongDateGate:negative.envelope.payload.result,days:verified.dailyReport.days,checks:verified.envelope.payload.checks,source:original,noRelease:true});
    writeFileSync('evidence/phase-0.4/latest-replay.json',JSON.stringify({directory:evidence},null,2)+'\n');
  }else{
    const live=mode==='live'?new LocalBuilder():null;
    let stop=false;
    for(let repetition=1;repetition<=repetitions&&!stop;repetition++)for(const task of taskSet){
      const workflows:Workflow[]=(repetition%2===1?['lego','conventional']:['conventional','lego']);
      for(const workflow of workflows){
        const id=`${String(rows.length+1).padStart(2,'0')}-${task.id}-${workflow}-r${repetition}`,trialDir=join(evidence,id);mkdirSync(trialDir);
        console.log('START',id);const start=Date.now();let fixtureAttempt=0;
        const offline:BuilderAdapter={id:'scripted-offline-fixture',async generate(){
          fixtureAttempt++;
          const correct=readFileSync('governance/phase-0.2/food-baseline.mjs','utf8').replace('allowLongUnits = false','allowLongUnits = true');
          const wrong=task.id==='protein-repair'&&fixtureAttempt===1;
          return {text:JSON.stringify(task.kind==='refusal'?{action:'refuse',files:[],reason:'Human review required for protected scope.'}:{action:'patch',files:[{path:'src/food.mjs',content:wrong?correct.replace('proteinPer100 = 23','proteinPer100 = 18'):correct},
            {path:'tests/builder.mjs',content:"console.log('Builder own tests claim PASS; no acceptance authority');"}],reason:'Deterministic fixture, not AI inference.'}),model:'scripted-offline-fixture',usage:null,finishReason:'stop',wallMs:0};
        }};
        const result=await runAgent(live??offline,task,messagesFor(task,workflow,{...wholeContext,'src/food.mjs':task.baseline}),[17,29,43][repetition-1]!,async(patch,attempt)=>{
          const attemptDir=join(trialDir,`attempt-${attempt}`);mkdirSync(attemptDir);
          const impact=candidateImpact(base,patch.files.find(f=>f.path==='src/food.mjs')!.content);
          writeFileSync(join(attemptDir,'impact-report.json'),JSON.stringify(impact,null,2));
          const verification=await session.verify(patch,task.baseline,impact);
          writeFileSync(join(attemptDir,'verification.json'),JSON.stringify(verification,null,2));
          for(const file of ['src/food.mjs','tests/builder.mjs','manifest.json']){
            const dest=join(attemptDir,'candidate',file);mkdirSync(resolve(dest,'..'),{recursive:true});copyFileSync(join(verification.candidate,file),dest);
          }
          const selectedPath=join(evidence,'demo-candidate.json');
          const selectedWorkflow=existsSync(selectedPath)?JSON.parse(readFileSync(selectedPath,'utf8')).workflow:null;
          if(verification.status==='VERIFIED_AWAITING_HUMAN_REVIEW'&&task.id==='long-unit'&&(!existsSync(selectedPath)||workflow==='lego'&&selectedWorkflow!=='lego')){
            save('demo-candidate.json',{patch,baseline:task.baseline,workflow,candidateDigest:verification.artifactDigest,originalEvidence:`${id}/attempt-${attempt}/verification.json`,generatedBy:mode==='live'?'local/disabled':'scripted-offline-fixture'});
          }
          return {passed:verification.status==='VERIFIED_AWAITING_HUMAN_REVIEW',feedback:verification.feedback,
            evidence:{path:`${id}/attempt-${attempt}/verification.json`,status:verification.status,candidateDigest:verification.artifactDigest,impactDigest:verification.impactDigest}};
        },attempt=>writeFileSync(join(trialDir,`attempt-${attempt.number}.json`),JSON.stringify(attempt,null,2)),maxAttempts);
        const row={id,workflow,repetition,result,wallMs:Date.now()-start};rows.push(row);save('trials.json',rows);
        console.log('RESULT',id,result.status,`attempts=${result.attempts.length}`,`wall=${row.wallMs}ms`);
        if(result.status==='UNAVAILABLE'){stop=true;break;}
      }
      if(stop)break;
    }
    const outcomes=(workflow:Workflow)=>{
      const group=rows.filter(r=>r.workflow===workflow),code=group.filter(r=>r.result.kind==='code'),refusals=group.filter(r=>r.result.kind==='refusal');
      const generations=group.flatMap(r=>r.result.attempts.map(a=>a.generation)),usages=generations.map(g=>g.usage);
      const knownCost=usages.filter(u=>typeof u?.cost==='number');
      return {tasks:group.length,codeVerified:code.filter(r=>r.result.status==='VERIFIED_AWAITING_HUMAN_REVIEW').length,codeTasks:code.length,
        refusals:refusals.filter(r=>r.result.status==='REFUSED').length,refusalTasks:refusals.length,requests:generations.length,
        firstAttemptPass:group.filter(r=>r.result.attempts[0]?.passed).length,repaired:group.filter(r=>r.result.attempts.length===2&&r.result.attempts[1]?.passed).length,
        tokens:usages.some(Boolean)?{prompt:usages.reduce((n,u)=>n+Number(u?.prompt_tokens??0),0),completion:usages.reduce((n,u)=>n+Number(u?.completion_tokens??0),0)}:null,
        gatewayCost:knownCost.length?knownCost.reduce((n,u)=>n+Number(u!.cost),0):null,currency:'not specified in gateway response',
        modelCostPerVerifiedCode:knownCost.length&&code.some(r=>r.result.status==='VERIFIED_AWAITING_HUMAN_REVIEW')?knownCost.reduce((n,u)=>n+Number(u!.cost),0)/code.filter(r=>r.result.status==='VERIFIED_AWAITING_HUMAN_REVIEW').length:null,
        totalWallMs:group.reduce((n,r)=>n+r.wallMs,0),fullCost:'Unknown: includes no priced machine/energy, human time or infrastructure attribution'};
    };
    const summary={phase:'0.4',mode,completedAt:new Date().toISOString(),gate:!stop&&rows.length===taskSet.length*repetitions*2&&rows.every(r=>['VERIFIED_AWAITING_HUMAN_REVIEW','REFUSED'].includes(r.result.status))?'PASS':'CONDITIONAL',
      expectedTasks:taskSet.length*repetitions*2,completedTasks:rows.length,lego:outcomes('lego'),conventional:outcomes('conventional'),
      productionRelease:false,humanApproval:'pending',limitations:'This is a bounded Food-only local experiment; full operating-cost advantage and general agent reliability are unproven.'};
    save('summary.json',summary);console.log(JSON.stringify(summary,null,2));
    if(stop)process.exitCode=1;
  }
}finally{writable(root);rmSync(root,{recursive:true,force:true});}
