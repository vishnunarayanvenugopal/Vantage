import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { capture, materialize, fromGit, git } from './snapshot.js';
import { analyze } from './plan.js';
import { runTests, type TestResult } from './ci.js';
import { ResultCache, cacheKey, type CacheInputs } from './cache.js';
const evidence=resolve('evidence/phase-0.3');mkdirSync(evidence,{recursive:true});
if(!existsSync(join(evidence,'ci-image.json')))throw new Error('run pnpm impact:prepare first');
mkdirSync('.phase-0.3-runs',{recursive:true});const root=mkdtempSync(resolve('.phase-0.3-runs/demo-')),repo=join(root,'repo');mkdirSync(repo);
const source=capture(process.cwd());materialize(source,repo);git(repo,['init','--quiet']);git(repo,['add','--all']);
const commit=(name:string)=>{git(repo,['-c','user.name=Life OS synthetic fixture','-c','user.email=synthetic@invalid.example','commit','--quiet','--allow-empty','-m',name]);return git(repo,['rev-parse','HEAD']).trim();};
const baseRef=commit('Phase 0.3 synthetic baseline'),base=fromGit(repo,baseRef),cache=new ResultCache<TestResult>(join(root,'trusted-cache'));
const initialRepoDigest=source.id;
const food='packages/lego-food/src/index.ts',nutrition='packages/lego-nutrition/src/index.ts',dashboard='packages/lego-dashboard/src/index.ts',weight='packages/lego-weight/src/index.ts',shared='packages/health-contracts/src/index.ts',analyzer='tooling/impact-cli/src/plan.ts';
interface Case {name:string;file:string;before:string;after:string;expectedFailure:boolean;expectedSuites:string[];full:boolean}
const cases:Case[]=[
  {name:'compatible-food-extension',file:food,before:'// These are test references',after:'// Compatible synthetic parser documentation extension\n// These are test references',expectedFailure:false,expectedSuites:['tests/acceptance/food.test.ts','tests/acceptance/nutrition.test.ts','tests/acceptance/dashboard.test.ts'],full:false},
  {name:'food-protein-regression',file:food,before:'proteinG: 23,',after:'proteinG: 18,',expectedFailure:true,expectedSuites:['tests/acceptance/food.test.ts','tests/acceptance/nutrition.test.ts','tests/acceptance/dashboard.test.ts'],full:false},
  {name:'nutrition-summary-regression',file:nutrition,before:"proteinG: sum('proteinG')",after:"proteinG: sum('proteinG') + 1",expectedFailure:true,expectedSuites:['tests/acceptance/nutrition.test.ts','tests/acceptance/dashboard.test.ts'],full:false},
  {name:'dashboard-count-regression',file:dashboard,before:'return { ...query, nutrition, weight7, weight28 };',after:"return { ...query, nutrition: { ...contracts['nutrition.summarize'].output.parse(nutrition), entryCount: 999 }, weight7, weight28 };",expectedFailure:true,expectedSuites:['tests/acceptance/dashboard.test.ts'],full:false},
  {name:'weight-average-regression',file:weight,before:'round(dailyMeans.reduce((a,b) => a+b, 0) / dailyMeans.length)',after:'round(dailyMeans.reduce((a,b) => a+b, 0) / dailyMeans.length) + 1',expectedFailure:true,expectedSuites:['tests/acceptance/weight.test.ts','tests/acceptance/dashboard.test.ts'],full:false},
  {name:'shared-rounding-regression',file:shared,before:'return Math.round((value + Number.EPSILON) * 100) / 100;',after:'return Math.round((value + Number.EPSILON) * 100) / 100 + 1;',expectedFailure:true,expectedSuites:['tests/acceptance/food.test.ts','tests/acceptance/nutrition.test.ts','tests/acceptance/weight.test.ts','tests/acceptance/dashboard.test.ts'],full:true},
  {name:'unknown-dynamic-capability',file:food,before:'// These are test references',after:"export function uncertainProbe(broker:{call:(cap:string,input:unknown)=>unknown},cap:string){return broker.call(cap,{})}\n// These are test references",expectedFailure:false,expectedSuites:['tests/independence/career.test.ts'],full:true},
  {name:'analyzer-change',file:analyzer,before:'export interface ImpactReport',after:'// Synthetic trusted-analyzer change: broad verification is mandatory.\nexport interface ImpactReport',expectedFailure:false,expectedSuites:['tests/independence/career.test.ts'],full:true}
];
const reports:unknown[]=[];let hits=0,misses=0,missedRegressions=0,expectedCount=0,selectedCount=0;
try{
  for(const item of cases){
    git(repo,['checkout','--quiet','--detach',baseRef]);
    const text=base.files[item.file]??'';assert(text.includes(item.before),`seed anchor missing: ${item.name}`);
    writeFileSync(join(repo,item.file),text.replace(item.before,item.after));git(repo,['add','--all']);const headRef=commit(item.name),head=fromGit(repo,headRef),report=analyze(base,head);
    writeFileSync(join(evidence,`${item.name}.impact-report.json`),JSON.stringify(report,null,2));
    const selected=report.selectedTests.map(t=>t.file),all=report.graph.nodes.filter(n=>n.startsWith('file:tests/')&&n.endsWith('.test.ts')).map(n=>n.slice(5)).sort();
    for(const expected of item.expectedSuites){expectedCount++;if(selected.includes(expected))selectedCount++;}
    assert.equal(report.mode,item.full?'full':'affected',`unexpected escalation ${item.name}: ${report.unknowns.join(';')}`);
    if(!item.full)assert(report.skippedTests.some(t=>t.file==='tests/independence/career.test.ts'));
    console.log(`${item.name}: ${selected.length}/${all.length} suites; mode=${report.mode}`);
    const targeted=await runTests(base,head,report,selected,cache);if(targeted.cacheHit)hits++;else misses++;
    const full=await runTests(base,head,report,all,undefined,true);
    const missed=full.failedAssertions.filter(f=>!targeted.failedAssertions.includes(f));missedRegressions+=missed.length;
    const outcomeCorrect=targeted.passed===!item.expectedFailure&&full.passed===!item.expectedFailure;
    if(item.expectedFailure){assert(targeted.failedAssertions.length>0&&full.failedAssertions.length>0,'infrastructure failure cannot count as a caught regression');}
    assert(outcomeCorrect,`unexpected test outcome in ${item.name}; selected=${targeted.passed}, full=${full.passed}`);
    assert.equal(missed.length,0,`selected run missed failures: ${missed.join(',')}`);
    assert.equal(JSON.stringify(targeted.failedAssertions),JSON.stringify(full.failedAssertions),'selected/full failed assertion sets diverged');
    if(item.name==='compatible-food-extension'){
      const repeat=await runTests(base,head,report,selected,cache);assert(repeat.cacheHit,'identical successful run did not hit cache');hits++;
      writeFileSync(join(evidence,'cache-hit.json'),JSON.stringify({hit:true,artifact:head.id,files:repeat.files,originalContainerDurationMs:repeat.durationMs,note:'No new container launched on hit; full audit bypassed cache'},null,2));
      writeFileSync(join(evidence,'impact-report.json'),JSON.stringify(report,null,2));
      writeFileSync(join(evidence,'base-snapshot.json'),JSON.stringify(base));writeFileSync(join(evidence,'head-snapshot.json'),JSON.stringify(head));
    }
    const result={name:item.name,baseCommit:baseRef,headCommit:headRef,baseArtifact:base.id,headArtifact:head.id,expectedFailure:item.expectedFailure,expectedAffectedSuites:item.expectedSuites,selectedSuites:selected,skipped:report.skippedTests,mode:report.mode,unknowns:report.unknowns,targeted,full,missedFailedAssertions:missed,outcomeCorrect};
    reports.push(result);writeFileSync(join(evidence,`${item.name}.comparison.json`),JSON.stringify(result,null,2));
    console.log(`  ${outcomeCorrect?'PASS':'FAIL'} comparison; selected failed=${targeted.numFailedTests}, full failed=${full.numFailedTests}; missed=${missed.length}`);
  }
  // Independent cache invalidation experiment, without reusing failures or faking successful execution.
  const fields:CacheInputs={artifact:'artifact',inputs:'selection',dependencies:'lock',suite:'protected-suite',environment:'image+limits',policy:'policy',analyzer:'analyzer'};
  const probeCache=new ResultCache<{passed:boolean}>(join(root,'cache-invalidation'),100),invalidations:unknown[]=[];probeCache.put(fields,{passed:true},1000);
  assert(probeCache.get(fields,1001));
  for(const field of Object.keys(fields) as (keyof CacheInputs)[]){const invalidated=probeCache.get({...fields,[field]:'changed'},1001)===undefined;assert(invalidated);invalidations.push({field,invalidated});}
  const path=join(root,'cache-invalidation',cacheKey(fields).slice(7)+'.json'),receipt=JSON.parse(readFileSync(path,'utf8'));receipt.payload.result.passed=false;writeFileSync(path,JSON.stringify(receipt));assert.equal(probeCache.get(fields,1001),undefined);
  writeFileSync(join(evidence,'cache-invalidation.json'),JSON.stringify({invalidations,tamperedSignatureRejected:true,failuresCached:false},null,2));
  assert.equal(capture(process.cwd()).id,initialRepoDigest,'source workspace changed during synthetic experiments');
  const summary={phase:'0.3',gate:missedRegressions===0&&expectedCount===selectedCount?'PASS':'FAIL',generatedAt:new Date().toISOString(),baseCommit:baseRef,sourceWorkspace:'No Git repository modified; commits are in a disposable synthetic repository',inputSourceDigest:source.id,knownAffectedSuiteRecall:{selected:selectedCount,total:expectedCount,ratio:selectedCount/expectedCount},missedSeededFailedAssertions:missedRegressions,scenarios:reports.length,cache:{hits,misses,fullAuditsBypassCache:true,identityFields:Object.keys(fields)},results:reports.map(r=>{const v=r as {name:string;mode:string;targeted:TestResult;full:TestResult};return {name:v.name,mode:v.mode,selectedSuites:v.targeted.files.length,fullSuites:v.full.files.length,selectedFailedAssertions:v.targeted.failedAssertions.length,fullFailedAssertions:v.full.failedAssertions.length};}),humanReview:'pending',releaseAuthority:false};
  writeFileSync(join(evidence,'summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary,null,2));
}finally{rmSync(root,{recursive:true,force:true});}
