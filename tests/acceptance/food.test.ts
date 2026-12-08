import {expect,it} from 'vitest';
import {foodModule,memoryFoodRepository} from '@life-os/lego-food';
import {nutritionModule} from '@life-os/lego-nutrition';
import {contracts} from '@life-os/health-contracts';
it('Food module preserves the 150g raw chicken reference golden',async()=>{
  const food=foodModule('1.1.0',memoryFoodRepository()),nutrition=nutritionModule();
  const input={text:'150g raw chicken',occurredAt:'2026-11-18T07:00:00Z',timeZone:'UTC',idempotencyKey:'acceptance'};
  const context={workspaceId:'synthetic-a'},broker={call:async(_cap:string,value:unknown)=>nutrition.handlers['nutrition.calculate']!(value,context,{call:async()=>{throw new Error('unexpected nested call');}})};
  const entry=contracts['food.create'].output.parse(await food.handlers['food.create']!(input,context,broker));
  expect(entry.snapshot.nutrients.proteinG).toBe(34.5);expect(entry.snapshot.quantity.preparation).toBe('raw');
});
