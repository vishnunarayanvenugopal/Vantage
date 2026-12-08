import {expect,it} from 'vitest';
import {weightModule,memoryWeightRepository} from '@life-os/lego-weight';
import {contracts} from '@life-os/health-contracts';
it('Weight uses daily calendar means rather than count-of-records means',async()=>{
  const module=weightModule(memoryWeightRepository()),context={workspaceId:'synthetic-a'},broker={call:async()=>{throw new Error('no nested calls');}};
  for(const [day,value,key] of [['2026-11-17',84,'a'],['2026-11-18',82,'b'],['2026-11-18',80,'c']] as const)await module.handlers['weight.add']!({occurredAt:`${day}T07:00:00Z`,timeZone:'UTC',weightKg:value,idempotencyKey:key},context,broker);
  const result=contracts['weight.trend'].output.parse(await module.handlers['weight.trend']!({localDate:'2026-11-18',timeZone:'UTC',windowDays:7},context,broker));
  expect(result.averageKg).toBe(82.5);expect(result.observedDays).toBe(2);expect(result.missingDays).toBe(5);
});
