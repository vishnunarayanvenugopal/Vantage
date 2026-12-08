import {readFileSync} from 'node:fs';
import {it,expect} from 'vitest';
import {verifyDays, type ExpectedDay} from '../../apps/builder/src/day-composition.js';
import {createHealthApp} from '../../apps/health-cli/src/app.js';
import type {Observation} from '../../apps/sandbox-runner/src/types.js';
import {contracts} from '@life-os/health-contracts';
const suite=JSON.parse(readFileSync('governance/phase-0.4/protected-suite.json','utf8')) as {
  timeZone:string; expectedDays:ExpectedDay[]; requests:{name:string;input:unknown}[]
};
async function observations():Promise<Observation[]>{
  const app=createHealthApp(),router=app.router('1.1.0');
  return Promise.all(suite.expectedDays.map(async test=>{
    const input=contracts['food.create'].input.parse(suite.requests.find(r=>r.name===test.request)!.input);
    const entry=await router.call('food.create',input,app.session('synthetic-a'));
    return {name:test.request,input,run:{role:'candidate',stdout:JSON.stringify({kind:'result',value:entry}),exitCode:0,stderr:'',timedOut:false,outputExceeded:false,oomKilled:false,signal:null,durationMs:0,inspect:{}}};
  }));
}
it('routes each recorded entry through its local-day Food, Nutrition and Dashboard reads',async()=>{
  const days=await verifyDays(await observations(),suite.expectedDays,suite.timeZone);
  expect(days.map(d=>[d.localDate,d.entryCount,d.nutrients?.proteinG])).toEqual([
    ['2026-11-18',1,34.5],['2026-11-19',1,34.5],['2026-11-20',1,46]]);
});
it('rejects a UTC date on the after-midnight local record even with correct nutrients',async()=>{
  const rows=await observations(),row=rows[2]!,wire=JSON.parse(row.run.stdout);
  wire.value.localDate='2026-11-19';row.run.stdout=JSON.stringify(wire);
  await expect(verifyDays(rows,suite.expectedDays,suite.timeZone)).rejects.toThrow();
});
it('rejects a missing observed entry',async()=>{
  await expect(verifyDays((await observations()).slice(1),suite.expectedDays,suite.timeZone)).rejects.toThrow('missing candidate observation');
});
