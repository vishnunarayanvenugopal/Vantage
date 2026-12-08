import {expect,it} from 'vitest';
import {nutritionModule} from '@life-os/lego-nutrition';
import {contracts} from '@life-os/health-contracts';
it('Nutrition aggregates preserved Food snapshots into recorded daily totals',async()=>{
  const entry={id:'fixture',occurredAt:'2026-11-18T07:00:00Z',timeZone:'UTC',localDate:'2026-11-18',idempotencyKey:'n',revision:1,
    snapshot:{reference:{id:'chicken',name:'chicken',version:'fixture-v1',amount:100,unit:'g',preparation:'raw',nutrients:{energyKcal:120,proteinG:23,fatG:3,carbsG:0},provenance:'illustrative-synthetic-fixture',estimated:true},quantity:{amount:150,unit:'g',preparation:'raw'},nutrients:{energyKcal:180,proteinG:34.5,fatG:4.5,carbsG:0}}};
  const module=nutritionModule(),context={workspaceId:'synthetic-a'},broker={call:async()=>{throw new Error('no storage reads');}};
  const result=contracts['nutrition.summarize'].output.parse(await module.handlers['nutrition.summarize']!({localDate:'2026-11-18',timeZone:'UTC',entries:[entry]},context,broker));
  expect(result.nutrients?.proteinG).toBe(34.5);expect(result.completeness).toBe('partial');
});
