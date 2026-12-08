import { describe, expect, it } from 'vitest';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import { contracts } from '@life-os/health-contracts';
import { foodModule, memoryFoodRepository } from '@life-os/lego-food';
import { nutritionModule } from '@life-os/lego-nutrition';
import { dashboardModule } from '@life-os/lego-dashboard';
import { createHealthApp, policy } from '../apps/health-cli/src/app.js';
import type { Manifest } from '@life-os/kernel-contracts';
const food = () => foodModule('1.0.0', memoryFoodRepository());
const bundle = { 'health.food': '1.0.0', 'health.nutrition': '1.0.0' };
function registry() { const r = new Registry(contracts, policy); r.register(nutritionModule()); return r; }

describe('kernel registration, policy and dependency validation', () => {
  it('rejects duplicate version registration', () => { const r = registry(); expect(() => r.register(nutritionModule())).toThrow('immutable'); });
  it('rejects missing dependencies', () => { const r = new Registry(contracts, policy); r.register(food()); expect(() => r.resolve({ 'health.food': '1.0.0' })).toThrow('missing dependency'); });
  it('rejects unknown versions', () => { expect(() => registry().resolve({ 'health.nutrition': '2.0.0' })).toThrow('unknown version'); });
  it('rejects dependency version incompatibility', () => { const r = registry(), f = food(); f.manifest.dependencies[0]!.range = '^2.0.0'; r.register(f); expect(() => r.resolve(bundle)).toThrow('incompatible dependency'); });
  it('rejects invalid semver ranges', () => { const r = registry(), f = food(); f.manifest.dependencies[0]!.range = 'banana'; expect(() => r.register(f)).toThrow('range'); });
  it('detects cycles', () => {
    const r = new Registry(contracts, policy), n = nutritionModule(); n.manifest.dependencies.push({ module: 'health.food', range: '^1.0.0' }); r.register(n); r.register(food());
    expect(() => r.resolve(bundle)).toThrow('cycle');
  });
  it('rejects incompatible semantic contracts', () => { const r = registry(), f = food(); f.manifest.requires[0]!.semantics = 'cooked-grams-v99'; r.register(f); expect(() => r.resolve(bundle)).toThrow('incompatible capability'); });
  it('rejects incompatible contract versions', () => { const r = registry(), f = food(); Reflect.set(f.manifest, 'contractVersion', 2); expect(() => r.register(f)).toThrow(); });
  it('rejects undeclared provider dependencies', () => { const r = registry(), f = food(); f.manifest.dependencies = []; r.register(f); expect(() => r.resolve(bundle)).toThrow('undeclared provider'); });
  it('rejects manifest/handler mismatches', () => { const r = registry(), f = food(); delete f.handlers['food.list']; expect(() => r.register(f)).toThrow('manifest/handler'); });
  it.each([
    ['writes', ['career.notes']], ['reads', ['food.entries.any']], ['networkEgress', ['https://example.com']],
    ['secrets', ['TOKEN']], ['subprocesses', true], ['version', '2.0.0'], ['schemaRange', [2, 3]], ['maxExecutionMs', 1001], ['provides', ['unknown.capability']]
  ])('rejects forbidden or unsupported manifest field %s', (key, value) => {
    const r = registry(), f = food(); Reflect.set(f.manifest, key, value); expect(() => r.register(f)).toThrow();
  });
  it('does not allow metadata mutation after registration', () => {
    const r = registry(), f = food(); r.register(f); f.manifest.dependencies[0]!.range = '^99.0.0';
    const resolved = r.resolve(bundle); resolved.get('health.food')!.manifest.writes.push('career.notes');
    expect(r.resolve(bundle).get('health.food')!.manifest.writes).toEqual(['food.entries.own']);
  });
  it('fails when a required provider capability is absent', () => {
    const r = registry(), f = food(); f.manifest.requires[0]!.capability = 'weight.trend'; r.register(f);
    expect(() => r.resolve(bundle)).toThrow('missing capability');
  });
  it('rejects malformed manifest input at runtime', () => {
    const r = registry(), f = food(); f.manifest = {} as Manifest; expect(() => r.register(f)).toThrow();
  });
});

describe('router fail-closed checks', () => {
  it('rejects forged context and unauthorized local workspace', async () => {
    const app = createHealthApp(), router = app.router();
    expect(() => app.session('production')).toThrow('workspace');
    await expect(router.call('food.list', { localDate: '2026-11-18', timeZone: 'UTC' }, { workspaceId: 'synthetic-a' })).rejects.toThrow('untrusted context');
  });
  it('rejects unknown capability and missing required input', async () => {
    const app = createHealthApp(), router = app.router(), context = app.session('synthetic-a');
    // Deliberately cross the TypeScript boundary to simulate untrusted JSON.
    // @ts-expect-error unknown capability must also fail at runtime
    await expect(router.call('career.notes', {}, context)).rejects.toThrow('unknown capability');
    // @ts-expect-error missing values must also fail at runtime
    await expect(router.call('food.create', {}, context)).rejects.toThrow();
    await expect(router.call('food.list', { localDate: '2026-11-18', timeZone: 'UTC', workspaceId: 'synthetic-b' } as never, context)).rejects.toThrow();
  });
  it('validates module output at runtime', async () => {
    const r = registry(), f = food(); f.handlers['food.list'] = () => [{ invented: true }]; r.register(f);
    const sessions = localSessions(['a']), router = createRouter(contracts, r, bundle, sessions.validate);
    await expect(router.call('food.list', { localDate: '2026-11-18', timeZone: 'UTC' }, sessions.issue('a'))).rejects.toThrow();
  });
  it('rejects undeclared nested calls even if target capability exists', async () => {
    const appPolicy = { ...policy }, r = new Registry(contracts, appPolicy), n = nutritionModule(), f = food();
    n.handlers['nutrition.calculate'] = (_input, _ctx, broker) => broker.call('food.list', { localDate: '2026-11-18', timeZone: 'UTC' });
    r.register(n); r.register(f); const sessions = localSessions(['a']), router = createRouter(contracts, r, bundle, sessions.validate);
    await expect(router.call('food.create', { text: '150g raw chicken', occurredAt: '2026-11-18T07:00:00Z', timeZone: 'UTC', idempotencyKey: 'm' }, sessions.issue('a'))).rejects.toThrow('undeclared capability');
  });
  it('dashboard manifest declares its full composition dependencies', () => {
    expect(dashboardModule().manifest.dependencies.map(d => d.module).sort()).toEqual(['health.food', 'health.nutrition', 'health.weight']);
  });
});
