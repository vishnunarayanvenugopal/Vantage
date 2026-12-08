import assert from 'node:assert/strict';
import {contracts,foodEntry} from '@life-os/health-contracts';
import {Registry} from '@life-os/kernel-registry';
import {createRouter, localSessions} from '@life-os/kernel-router';
import {foodModule,memoryFoodRepository} from '@life-os/lego-food';
import {nutritionModule} from '@life-os/lego-nutrition';
import {weightModule,memoryWeightRepository} from '@life-os/lego-weight';
import {dashboardModule} from '@life-os/lego-dashboard';
import {defaultBundle,policy} from '../../health-cli/src/app.js';
import type {Observation} from '../../sandbox-runner/src/types.js';

export interface ExpectedDay {request:string; key:string; date:string; amount:number; energyKcal:number; proteinG:number}
export async function verifyDays(observations:Observation[], expected:ExpectedDay[], timeZone:string){
  assert(expected.length>0,'daily expectations missing');
  const repo=memoryFoodRepository(), registry=new Registry(contracts,policy);
  for(const module of [foodModule('1.1.0',repo),nutritionModule(),weightModule(memoryWeightRepository()),dashboardModule()])registry.register(module);
  const sessions=localSessions(['synthetic-a','synthetic-b']), context=sessions.issue('synthetic-a');
  const router=createRouter(contracts,registry,{...defaultBundle,'health.food':'1.1.0'},sessions.validate);
  for(const test of expected){
    const observation=observations.find(o=>o.name===test.request);
    assert(observation,'missing candidate observation');
    const command=contracts['food.create'].input.parse(observation.input);
    const response=JSON.parse(observation.run.stdout);
    assert.equal(response.kind,'result');
    const entry=foodEntry.parse(response.value);
    assert.equal(entry.idempotencyKey,test.key);
    assert.equal(entry.localDate,test.date);
    assert.equal(entry.occurredAt,command.occurredAt);
    assert.equal(entry.timeZone,timeZone);
    assert.equal(entry.snapshot.quantity.amount,test.amount);
    assert.equal(entry.snapshot.quantity.unit,'g');
    repo.save(context.workspaceId,test.key,JSON.stringify(command),entry);
  }
  const results=[];
  for(const test of expected){
    const day={localDate:test.date,timeZone};
    const entries=await router.call('food.list',day,context);
    assert.deepEqual(entries.map(e=>e.idempotencyKey),[test.key]);
    const nutrition=await router.call('nutrition.summarize',{...day,entries},context);
    const dashboard=await router.call('dashboard.summary',day,context);
    assert.equal(dashboard.localDate,test.date);
    assert.equal(nutrition.localDate,test.date);
    assert.equal(nutrition.entryCount,1);
    assert.equal(nutrition.nutrients?.energyKcal,test.energyKcal);
    assert.equal(nutrition.nutrients?.proteinG,test.proteinG);
    assert.deepEqual(dashboard.nutrition,nutrition);
    const other=await router.call('dashboard.summary',day,sessions.issue('synthetic-b'));
    assert.equal(other.nutrition.entryCount,0);
    results.push({request:test.request,...day,key:test.key,amount:test.amount,unit:'g',entryCount:nutrition.entryCount,nutrients:dashboard.nutrition.nutrients});
  }
  return results;
}
