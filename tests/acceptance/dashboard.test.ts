import {expect,it} from 'vitest';
import {createHealthApp} from '../../apps/health-cli/src/app.js';
it('Dashboard retains Food protein after cross-module composition',async()=>{
  const app=createHealthApp(),router=app.router(),context=app.session('synthetic-a');
  await router.call('food.create',{text:'150g raw chicken',occurredAt:'2026-11-18T07:00:00Z',timeZone:'UTC',idempotencyKey:'dashboard-acceptance'},context);
  const summary=await router.call('dashboard.summary',{localDate:'2026-11-18',timeZone:'UTC'},context);
  expect(summary.nutrition.entryCount).toBe(1);expect(summary.nutrition.nutrients?.proteinG).toBe(34.5);expect(summary.weight7.averageKg).toBeNull();
});
