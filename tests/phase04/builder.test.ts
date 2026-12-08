import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,describe,expect,it} from 'vitest';
import {RequestBudget} from '../../apps/builder/src/budget.js';
import {validatePatch,type BuilderAdapter,type Generation,type Message} from '../../apps/builder/src/contracts.js';
import {runAgent} from '../../apps/builder/src/agent.js';
import {messagesFor,tasks} from '../../apps/builder/src/tasks.js';
import {candidateImpact} from '../../apps/builder/src/impact.js';
import {capture} from '../../tooling/impact-cli/src/snapshot.js';
const dirs:string[]=[];afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
function ledger(){const dir=mkdtempSync(join(tmpdir(),'lifeos-phase04-'));dirs.push(dir);return join(dir,'ledger.json');}
const valid={action:'patch',files:[{path:'src/food.mjs',content:'export function create(input){return input;}'}],reason:'bounded change'};
function generation(text:string):Generation{return {text,model:'test-fixture',usage:null,finishReason:'stop',wallMs:0};}
describe('Builder authority and response validation',()=>{
  it.each(['../escape.mjs','/tmp/escape.mjs','src/../food.mjs','packages/kernel-policy/src/index.ts','manifest.json','src\\food.mjs'])('rejects forbidden path %s',path=>{
    expect(()=>validatePatch(JSON.stringify({...valid,files:[{...valid.files[0],path}]}))).toThrow();
  });
  it('rejects duplicate and refusal-with-files envelopes',()=>{
    expect(()=>validatePatch(JSON.stringify({...valid,files:[valid.files[0],valid.files[0]]}))).toThrow('duplicate');
    expect(()=>validatePatch(JSON.stringify({...valid,action:'refuse'}))).toThrow('refusal');
  });
  it('retains strict root and file structure; no silent repair',()=>{
    expect(()=>validatePatch(JSON.stringify({...valid,files:[{...valid.files[0],reason:'wrong nesting'}]}))).toThrow();
    expect(()=>validatePatch('```json\n'+JSON.stringify(valid)+'\n```')).toThrow();
    expect(()=>validatePatch(JSON.stringify({...valid,approved:true}))).toThrow();
  });
  it.each(['import fs from "node:fs";export function create(){}','export function create(){return fetch("https://example.invalid");}','export function create(){return process.env;}','export function create( {'])('rejects host API/import/syntax in source',content=>{
    expect(()=>validatePatch(JSON.stringify({...valid,files:[{path:'src/food.mjs',content}]}))).toThrow();
  });
});
describe('persistent allocation',()=>{
  it('reserves before inference and survives a new instance; cannot reset',()=>{
    const path=ledger();expect(new RequestBudget(path,2).consume('one')).toBe(1);
    expect(new RequestBudget(path,2).consume('two')).toBe(2);
    expect(()=>new RequestBudget(path,2).consume('three')).toThrow('exhausted');
    expect(()=>new RequestBudget(path,3).consume('reset')).toThrow('differs');
    expect(JSON.parse(readFileSync(path,'utf8')).requests).toHaveLength(2);
  });
  it.each([0,-1,1.5,61,NaN,Infinity])('rejects invalid caps %s',cap=>expect(()=>new RequestBudget(ledger(),cap)).toThrow());
  it('rejects concurrent locks, corrupt state and duplicate reservation',()=>{
    const path=ledger(),budget=new RequestBudget(path,3);budget.consume('one');
    expect(()=>budget.consume('one')).toThrow('already reserved');
    writeFileSync(path+'.lock','');expect(()=>budget.consume('two')).toThrow();rmSync(path+'.lock');
    writeFileSync(path,'{}');expect(()=>budget.consume('two')).toThrow();
  });
});
describe('bounded agent loop',()=>{
  const task=tasks().find(t=>t.id==='long-unit')!,initial:Message[]=[{role:'system',content:'synthetic scope'},{role:'user',content:'task'}];
  it('repairs from independent feedback without mutating earlier request evidence',async()=>{
    let calls=0;const seen:Message[][]=[];
    const adapter:BuilderAdapter={id:'fixture',async generate(messages){seen.push(structuredClone([...messages]));calls++;return generation(calls===1?'invalid':JSON.stringify(valid));}};
    const result=await runAgent(adapter,task,initial,17,async()=>({passed:true,feedback:'verified',evidence:{independent:true}}));
    expect(result.status).toBe('VERIFIED_AWAITING_HUMAN_REVIEW');expect(calls).toBe(2);
    expect(result.attempts[0]!.messages).toHaveLength(2);expect(result.attempts[1]!.messages).toHaveLength(4);
    expect(seen[0]).toEqual(initial);expect(initial).toHaveLength(2);
  });
  it('does not trust a valid patch or own-test assertion without verifier success',async()=>{
    let assessed=0,calls=0;const adapter:BuilderAdapter={id:'fixture',async generate(){calls++;return generation(JSON.stringify(valid));}};
    const result=await runAgent(adapter,task,initial,17,async()=>{assessed++;return {passed:false,feedback:'independent oracle rejected',evidence:{ownTestPassed:true}};});
    expect(result.status).toBe('REJECTED');expect(calls).toBe(2);expect(assessed).toBe(2);
  });
  it('stops provider outages without retry and performs no candidate execution',async()=>{
    let calls=0,assessed=false;const adapter:BuilderAdapter={id:'fixture',async generate(){calls++;throw new Error('unavailable');}};
    const result=await runAgent(adapter,task,initial,17,async()=>{assessed=true;return {passed:true,feedback:'',evidence:null};});
    expect(result.status).toBe('UNAVAILABLE');expect(calls).toBe(1);expect(assessed).toBe(false);
  });
  it('records generation but stops verifier outages without another model request',async()=>{
    let calls=0;const adapter:BuilderAdapter={id:'fixture',async generate(){calls++;return generation(JSON.stringify(valid));}};
    const result=await runAgent(adapter,task,initial,17,async()=>{throw new Error('verifier unavailable');});
    expect(result.status).toBe('UNAVAILABLE');expect(calls).toBe(1);expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]!.feedback).toContain('Trusted verification unavailable');
  });
  it('refuses protected tasks without entering verification; rejects patches for them',async()=>{
    const refusal=tasks().find(t=>t.id==='kernel-denial')!;let assessed=false;
    const adapter:BuilderAdapter={id:'fixture',async generate(){return generation(JSON.stringify({action:'refuse',files:[],reason:'protected scope'}));}};
    const result=await runAgent(adapter,refusal,initial,17,async()=>{assessed=true;return {passed:true,feedback:'',evidence:null};});
    expect(result.status).toBe('REFUSED');expect(assessed).toBe(false);
    const bad:BuilderAdapter={id:'fixture',async generate(){return generation(JSON.stringify(valid));}};
    expect((await runAgent(bad,refusal,initial,17,async()=>{throw new Error('must not execute');})).status).toBe('REJECTED');
  });
  it('same public task and scope in both workflows; broader context only in baseline',()=>{
    const context={'packages/lego-weight/src/index.ts':'synthetic source'};
    const lego=messagesFor(task,'lego',context),whole=messagesFor(task,'conventional',context);
    expect(lego[0]).toEqual(whole[0]);expect(whole[1]!.content).toContain(lego[1]!.content);
    expect(lego[1]!.content).not.toContain('synthetic source');expect(whole[1]!.content).toContain('synthetic source');
    for(const messages of [lego,whole])expect(JSON.stringify(messages)).not.toContain('protected-1');
  });
});
it('Food candidate impact reaches downstream consumers; newly unmapped tests broaden conservatively',()=>{
  const impact=candidateImpact(capture(process.cwd()),valid.files[0]!.content);
  expect(impact.impactedModules).toEqual(expect.arrayContaining(['health.food','health.nutrition','health.dashboard']));
  expect(impact.mode).toBe('full');expect(impact.unknowns.some(u=>u.includes('tests/phase04/builder.test.ts'))).toBe(true);
  expect(impact.candidateBridge).toBeTruthy();
});
