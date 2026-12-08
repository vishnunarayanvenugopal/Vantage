import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze, type ImpactReport } from '../../tooling/impact-cli/src/plan.js';
import { snapshot, capture, hash } from '../../tooling/impact-cli/src/snapshot.js';
import { ResultCache, cacheKey, type CacheInputs } from '../../tooling/impact-cli/src/cache.js';
import type { TestMap } from '../../tooling/impact-cli/src/graph.js';
const dirs:string[]=[];afterEach(()=>{for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});});
function temp(){const d=mkdtempSync(join(tmpdir(),'life-os-impact-'));dirs.push(d);return d;}
function fixture(){
  const map:TestMap={version:'test-map',suites:[{file:'tests/food.test.ts',capabilities:['food.list'],mandatory:false},{file:'tests/nutrition.test.ts',capabilities:['nutrition.summarize'],mandatory:false},{file:'tests/dashboard.test.ts',capabilities:['dashboard.summary'],mandatory:false},{file:'tests/security.test.ts',capabilities:[],mandatory:true},{file:'tests/career.test.ts',capabilities:[],mandatory:false}],events:[],policyFiles:[],schemaFiles:[],sharedRuntimeFiles:[],fullSuitePrefixes:['packages/kernel-','packages/health-contracts/','tooling/impact-cli/','governance/'],fullSuiteFiles:['pnpm-lock.yaml','package.json'],alwaysRunSecurity:true,cacheLifetimeMs:100};
  const files:Record<string,string>={'governance/phase-0.3/test-map.json':JSON.stringify(map),'pnpm-lock.yaml':'lock-v1'};
  for(const name of ['food','nutrition','dashboard'])files[`packages/lego-${name}/package.json`]=JSON.stringify({name:`@life-os/lego-${name}`,exports:'./src/index.ts'});
  files['packages/lego-food/src/index.ts']="moduleManifest('health.food',['food.list'],[],[],[],['food.entries.own']);";
  files['packages/lego-nutrition/src/index.ts']="moduleManifest('health.nutrition',['nutrition.summarize'],[],[],[],[]);";
  files['packages/lego-dashboard/src/index.ts']="moduleManifest('health.dashboard',['dashboard.summary'],['food.list','nutrition.summarize'],[{module:'health.food',range:'^1.0.0'},{module:'health.nutrition',range:'^1.0.0'}],[],[]); async function summary(broker){const entries=await broker.call('food.list',{});const result=await broker.call('nutrition.summarize',{entries});return result;}";
  for(const suite of map.suites)files[suite.file]="import {it} from 'vitest'; it('fixture',()=>{});";
  return {map,files,base:snapshot(files)};
}
const selected=(r:ImpactReport)=>r.selectedTests.map(t=>t.file);
describe('conservative impact selection',()=>{
  it('selects transitive composition and mandatory security; skips proven independent Career',()=>{
    const {files,base}=fixture();files['packages/lego-food/src/index.ts']+='\n// parser extension';const r=analyze(base,snapshot(files));
    expect(r.unknowns).toEqual([]);expect(r.mode).toBe('affected');expect(selected(r)).toEqual(['tests/dashboard.test.ts','tests/food.test.ts','tests/nutrition.test.ts','tests/security.test.ts']);
    expect(r.impactedModules).toContain('health.nutrition');expect(r.graph.edges.some(e=>e.type==='CONSUMES')).toBe(true);expect(r.skippedTests[0]?.file).toBe('tests/career.test.ts');
  });
  it('retains removed import edges from the base graph',()=>{
    const f=fixture();f.files['tests/career.test.ts']="import '../packages/lego-food/src/index.js';";
    const base=snapshot(f.files);f.files['tests/career.test.ts']='// import deleted';const r=analyze(base,snapshot(f.files));expect(selected(r)).toContain('tests/career.test.ts');expect(r.requiresProtectedSuiteReview).toBe(true);
  });
  it.each([
    "async function x(broker,key){return broker.call(key,{})}",
    "const loader=import(variablePath);",
    "import {missing} from './absent.js';",
    "function x(broker){const invoke=broker.call;return invoke('food.list',{})}"
  ])('unknown edges broaden to full suite: %s',code=>{
    const {files,base}=fixture();files['packages/lego-food/src/index.ts']+='\n'+code;const r=analyze(base,snapshot(files));expect(r.mode).toBe('full');expect(r.unknowns.length).toBeGreaterThan(0);expect(selected(r)).toContain('tests/career.test.ts');
  });
  it('rejects an unmapped new test by expanding and requiring protected-suite review',()=>{const {files,base}=fixture();files['tests/new.test.ts']='// new test';const r=analyze(base,snapshot(files));expect(r.mode).toBe('full');expect(r.requiresProtectedSuiteReview).toBe(true);expect(selected(r)).toContain('tests/new.test.ts');});
  it('does not let candidate test-map edits remove mandatory checks',()=>{const {files,base,map}=fixture();map.suites=[];files['governance/phase-0.3/test-map.json']=JSON.stringify(map);const r=analyze(base,snapshot(files));expect(r.mode).toBe('full');expect(selected(r)).toContain('tests/security.test.ts');});
  it.each(['packages/kernel-router/src/index.ts','packages/health-contracts/src/index.ts','tooling/impact-cli/src/plan.ts','pnpm-lock.yaml'])('shared or trusted change triggers full suite: %s',file=>{const {files,base}=fixture();files[file]='// changed';expect(analyze(base,snapshot(files)).mode).toBe('full');});
  it('detects unknown manifest requirements',()=>{const {files,base}=fixture();files['packages/lego-food/src/index.ts']=files['packages/lego-food/src/index.ts']!.replace("[],[],[],['food.entries.own']","['unknown.capability'],[],[],['food.entries.own']");const r=analyze(base,snapshot(files));expect(r.mode).toBe('full');expect(r.unknowns.join()).toContain('unknown required capability');});
  it('uses data-owner edges for cross-module readers',()=>{const {files}=fixture();files['packages/lego-nutrition/src/index.ts']="moduleManifest('health.nutrition',['nutrition.summarize'],[],[],['food.entries.own'],[]);";const base=snapshot(files);files['packages/lego-food/src/index.ts']+='\n// changed';expect(selected(analyze(base,snapshot(files)))).toContain('tests/nutrition.test.ts');});
  it('includes registered event consumers',()=>{const {map,files}=fixture();map.events=[{producer:'food.list',consumer:'nutrition.summarize',name:'food.updated'}];files['governance/phase-0.3/test-map.json']=JSON.stringify(map);const base=snapshot(files);files['packages/lego-food/src/index.ts']+='\n// changed';expect(analyze(base,snapshot(files)).graph.edges.some(e=>e.type==='EVENT_CONSUMES')).toBe(true);});
  it('builds the real repository graph without silently losing tests',()=>{
    const base=capture(process.cwd()),files={...base.files};files['packages/lego-food/src/index.ts']+='\n// isolated parser probe';
    const report=analyze(base,snapshot(files));expect(selected(report)).toContain('tests/acceptance/nutrition.test.ts');if(report.unknowns.length){expect(report.mode).toBe('full');expect(report.skippedTests).toEqual([]);}else{expect(report.mode).toBe('affected');expect(report.skippedTests.map(t=>t.file)).toContain('tests/independence/career.test.ts');}
  });
});
describe('signed success-only result caching',()=>{
  const fields:CacheInputs={artifact:'a',inputs:'i',dependencies:'d',suite:'s',environment:'e',policy:'p',analyzer:'g'};
  it('reuses an identical successful run before expiry',()=>{const cache=new ResultCache<{passed:boolean;value:number}>(temp(),100);cache.put(fields,{passed:true,value:7},1000);expect(cache.get(fields,1050)?.value).toBe(7);expect(cache.get(fields,1100)).toBeUndefined();});
  it.each(Object.keys(fields) as (keyof CacheInputs)[])('invalidates when %s changes',field=>{const cache=new ResultCache<{passed:boolean}>(temp());cache.put(fields,{passed:true});expect(cache.get({...fields,[field]:'changed'})).toBeUndefined();});
  it('does not cache failures',()=>{const cache=new ResultCache<{passed:boolean}>(temp());cache.put(fields,{passed:false});expect(cache.get(fields)).toBeUndefined();});
  it('detects a tampered result receipt',()=>{const dir=temp(),cache=new ResultCache<{passed:boolean;value:number}>(dir);cache.put(fields,{passed:true,value:7});const path=join(dir,cacheKey(fields).slice(7)+'.json');const value=JSON.parse(readFileSync(path,'utf8'));value.payload.result.value=999;writeFileSync(path,JSON.stringify(value));expect(cache.get(fields)).toBeUndefined();});
  it('rejects future-created cache entries',()=>{const cache=new ResultCache<{passed:boolean}>(temp());cache.put(fields,{passed:true},2000);expect(cache.get(fields,1000)).toBeUndefined();});
});
describe('protected control-plane review',()=>{
  it.each(['tests/fixtures/helper.ts','pnpm-lock.yaml','vitest.config.ts','packages/lego-food/package.json'])('requires review instead of silently running old configuration: %s',path=>{const {files,base}=fixture();files[path]='// changed';expect(analyze(base,snapshot(files)).requiresProtectedSuiteReview).toBe(true);});
  it('detects an undeclared external import',()=>{const {files,base}=fixture();files['packages/lego-food/src/index.ts']+="\nimport plugin from 'unapproved-plugin';";expect(analyze(base,snapshot(files)).mode).toBe('full');});
  it('models exact reviewed container imports without ignoring unknown ones',()=>{const {map,files}=fixture();map.runtimeImports=[{file:'governance/harness.mjs',specifier:'/candidate/food.mjs',boundary:'isolated-food'}];files['governance/phase-0.3/test-map.json']=JSON.stringify(map);files['governance/harness.mjs']="import food from '/candidate/food.mjs';";const base=snapshot(files);files['packages/lego-food/src/index.ts']+='\n// changed';const result=analyze(base,snapshot(files));expect(result.unknowns).toEqual([]);expect(result.graph.edges.some(e=>e.type==='ISOLATED_EXECUTABLE_IMPORT')).toBe(true);});
  it('detects a broker passed to an opaque helper',()=>{const {files,base}=fixture();files['packages/lego-food/src/index.ts']+='\nfunction x(broker){return opaqueHelper(broker)}';expect(analyze(base,snapshot(files)).unknowns.join()).toContain('broker escapes');});
});
describe('snapshot identity',()=>{
  it('binds source content and filenames',()=>{expect(snapshot({'a.ts':'x'}).id).not.toBe(snapshot({'b.ts':'x'}).id);expect(snapshot({'a.ts':'x'}).id).not.toBe(snapshot({'a.ts':'y'}).id);});
  it.each(['../escape.ts','/absolute.ts','a/../b.ts','a\\b.ts'])('rejects unsafe paths %s',path=>expect(()=>snapshot({[path]:'x'})).toThrow('unsafe'));
  it('binds cache input fields independent of object property order',()=>{expect(cacheKey({artifact:'a',inputs:'i',dependencies:'d',suite:'s',environment:'e',policy:'p',analyzer:'g'})).toBe(hash(JSON.stringify({analyzer:'g',artifact:'a',dependencies:'d',environment:'e',inputs:'i',policy:'p',suite:'s'})));});
});
