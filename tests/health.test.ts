import { describe, expect, it } from 'vitest';
import { createHealthApp } from '../apps/health-cli/src/app.js';
import { syntheticCatalog, memoryFoodRepository, foodModule } from '@life-os/lego-food';
import { nutritionModule } from '@life-os/lego-nutrition';
import { contracts, dateInZone, snapshot } from '@life-os/health-contracts';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import { policy } from '../apps/health-cli/src/app.js';
const timeZone = 'Asia/Kolkata', localDate = '2026-11-18';
const command = { text: '150g raw chicken', occurredAt: '2026-11-18T07:00:00Z', timeZone, idempotencyKey: 'meal-1' };
const day = { localDate, timeZone };
function setup() { const app = createHealthApp(); return { app, router: app.router(), context: app.session('synthetic-a') }; }

describe('Food and Nutrition golden contracts', () => {
  for (const version of ['1.0.0', '1.1.0'] as const) it(`preserves golden and raw reference in Food ${version}`, async () => {
    const { app, context } = setup(); const entry = await app.router(version).call('food.create', command, context);
    expect(entry.snapshot.nutrients).toEqual({ energyKcal: 180, proteinG: 34.5, fatG: 4.5, carbsG: 0 });
    expect(entry.snapshot.quantity).toEqual({ amount: 150, unit: 'g', preparation: 'raw' });
    expect(entry.snapshot.reference).toMatchObject({ version: 'synthetic-v1', provenance: 'illustrative-synthetic-fixture', estimated: true });
    expect(entry).not.toHaveProperty('text');
  });
  it('1.1 adds long units and both versions retain existing records', async () => {
    const { app, context } = setup();
    await expect(app.router().call('food.create', { ...command, text: '150 grams raw chicken' }, context)).rejects.toThrow();
    await app.router('1.1.0').call('food.create', { ...command, text: '150 grams raw chicken' }, context);
    expect(await app.router().call('food.list', day, context)).toHaveLength(1);
  });
  it.each([
    ['500ml milk', 300, 16, 'ml', 'not-applicable'],
    ['3 whole eggs', 210, 18, 'count', 'not-applicable'],
    ['100g cooked rice', 130, 2.7, 'g', 'cooked']
  ])('supports compatible units: %s', async (text, calories, protein, unit, preparation) => {
    const { router, context } = setup(); const entry = await router.call('food.create', { ...command, text }, context);
    expect(entry.snapshot.nutrients.energyKcal).toBe(calories); expect(entry.snapshot.nutrients.proteinG).toBe(protein);
    expect(entry.snapshot.quantity).toMatchObject({ unit, preparation });
  });
  it.each(['-1g raw chicken', '0g raw chicken', '150ml raw chicken', '150g cooked chicken', '150g chicken', '100g raw rice', '1 cup milk', 'NaNg raw chicken', 'Infinityg raw chicken', '1g raw unknown', '100001g raw chicken'])('rejects invalid input: %s', async text => {
    const { router, context } = setup();
    await expect(router.call('food.create', { ...command, text }, context)).rejects.toThrow();
    expect(await router.call('food.list', day, context)).toEqual([]);
  });
  it('idempotent retries write once, including simultaneous calls', async () => {
    const { router, context } = setup();
    const results = await Promise.all([router.call('food.create', command, context), router.call('food.create', command, context)]);
    expect(results[0]).toEqual(results[1]); expect(await router.call('food.list', day, context)).toHaveLength(1);
    await expect(router.call('food.create', { ...command, text: '100g raw chicken' }, context)).rejects.toThrow('idempotency conflict');
  });
  it('catalog changes and caller mutations cannot rewrite a saved snapshot', async () => {
    const catalog = syntheticCatalog(), repo = memoryFoodRepository();
    const registry = new Registry(contracts, policy); registry.register(nutritionModule()); registry.register(foodModule('1.0.0', repo, catalog));
    const sessions = localSessions(['a']), context = sessions.issue('a');
    const router = createRouter(contracts, registry, { 'health.food': '1.0.0', 'health.nutrition': '1.0.0' }, sessions.validate);
    const first = await router.call('food.create', command, context);
    first.snapshot.nutrients.proteinG = 999; catalog[0]!.nutrients.proteinG = 1;
    const records = await router.call('food.list', day, context);
    expect(records[0]!.snapshot.nutrients.proteinG).toBe(34.5);
    expect(records[0]!.snapshot.reference.nutrients.proteinG).toBe(23);
  });
  it('detects a schema-valid wrong protein factor using an independent expected constant', async () => {
    const candidate = nutritionModule();
    candidate.handlers['nutrition.calculate'] = input => {
      const parsed = contracts['nutrition.calculate'].input.parse(input);
      return { ...parsed, nutrients: { energyKcal: 180, proteinG: 27, fatG: 4.5, carbsG: 0 } };
    };
    const registry = new Registry(contracts, policy); registry.register(candidate); registry.register(foodModule('1.0.0', memoryFoodRepository()));
    const sessions = localSessions(['a']), context = sessions.issue('a');
    const router = createRouter(contracts, registry, { 'health.food': '1.0.0', 'health.nutrition': '1.0.0' }, sessions.validate);
    const result = await router.call('food.create', command, context);
    expect(snapshot.safeParse(result.snapshot).success).toBe(true);
    expect(() => expect(result.snapshot.nutrients.proteinG).toBe(34.5)).toThrow();
  });
});

describe('calendar trends, composition and workspace scoping', () => {
  it('composes real Food → Nutrition → Dashboard and Weight → Dashboard results', async () => {
    const { router, context } = setup(); await router.call('food.create', command, context);
    await router.call('weight.add', { occurredAt: '2026-11-17T02:00:00Z', timeZone, weightKg: 84, idempotencyKey: 'w1' }, context);
    await router.call('weight.add', { occurredAt: '2026-11-18T02:00:00Z', timeZone, weightKg: 83, idempotencyKey: 'w2' }, context);
    const summary = await router.call('dashboard.summary', day, context);
    expect(summary.nutrition).toMatchObject({ nutrients: { proteinG: 34.5 }, completeness: 'partial', estimated: true });
    expect(summary.weight7).toMatchObject({ averageKg: 83.5, observedDays: 2, missingDays: 5 });
  });
  it('missing is null, while a recorded zero carbohydrate remains zero', async () => {
    const { router, context } = setup(); const empty = await router.call('dashboard.summary', day, context);
    expect(empty.nutrition.nutrients).toBeNull(); expect(empty.weight7.averageKg).toBeNull();
    expect(empty.nutrition.completeness).toBe('missing');
    await router.call('food.create', command, context);
    expect((await router.call('dashboard.summary', day, context)).nutrition.nutrients!.carbsG).toBe(0);
  });
  it('uses calendar windows, excludes old/future records, averages daily means', async () => {
    const { router, context } = setup();
    for (const [date, weightKg, key] of [['2026-10-01', 100, 'old'], ['2026-11-11', 90, 'outside7'], ['2026-11-12', 84, 'boundary'], ['2026-11-18', 80, 'same1'], ['2026-11-18', 82, 'same2'], ['2026-11-19', 99, 'future']] as const) {
      await router.call('weight.add', { occurredAt: `${date}T02:00:00Z`, timeZone, weightKg, idempotencyKey: key }, context);
    }
    expect(await router.call('weight.trend', { ...day, windowDays: 7 }, context)).toMatchObject({ startDate: '2026-11-12', averageKg: 82.5, observedDays: 2, measurementCount: 3, missingDays: 5 });
    expect(await router.call('weight.trend', { ...day, windowDays: 28 }, context)).toMatchObject({ startDate: '2026-10-22', averageKg: 85, observedDays: 3 });
  });
  it('derives local dates across UTC midnight and groups in the query zone', async () => {
    const { router, context } = setup(); const instant = '2026-11-17T20:00:00Z';
    expect(dateInZone(instant, timeZone)).toBe('2026-11-18');
    const entry = await router.call('food.create', { ...command, occurredAt: instant }, context);
    expect(entry.localDate).toBe('2026-11-18');
    const utcEntries = await router.call('food.list', { localDate: '2026-11-17', timeZone: 'UTC' }, context);
    expect(utcEntries).toHaveLength(1);
    expect(utcEntries[0]).toMatchObject({ localDate: '2026-11-18', timeZone });
    expect((await router.call('dashboard.summary', { localDate: '2026-11-17', timeZone: 'UTC' }, context)).nutrition.nutrients!.proteinG).toBe(34.5);
    expect(await router.call('food.list', { localDate: '2026-11-18', timeZone: 'UTC' }, context)).toHaveLength(0);
  });
  it('handles a DST transition by calendar dates', () => {
    expect(dateInZone('2026-11-01T05:30:00Z', 'America/New_York')).toBe('2026-11-01');
    expect(dateInZone('2026-11-01T06:30:00Z', 'America/New_York')).toBe('2026-11-01');
  });
  it('scopes identical retry keys independently by workspace', async () => {
    const { app, router, context } = setup(); const b = app.session('synthetic-b');
    await router.call('food.create', command, context);
    await router.call('weight.add', { occurredAt: command.occurredAt, timeZone, weightKg: 84, idempotencyKey: 'w' }, context);
    expect(await router.call('food.list', day, b)).toEqual([]);
    expect((await router.call('weight.trend', { ...day, windowDays: 7 }, b)).averageKg).toBeNull();
    const entry = await router.call('food.create', { ...command, text: '100g raw chicken' }, b);
    expect(entry.snapshot.nutrients.proteinG).toBe(23);
    expect((await router.call('food.list', day, context))[0]!.snapshot.nutrients.proteinG).toBe(34.5);
  });
  it('weight retries are idempotent and conflicting values fail', async () => {
    const { router, context } = setup(); const value = { occurredAt: command.occurredAt, timeZone, weightKg: 84, idempotencyKey: 'w' };
    const first = await router.call('weight.add', value, context); expect(await router.call('weight.add', value, context)).toEqual(first);
    await expect(router.call('weight.add', { ...value, weightKg: 83 }, context)).rejects.toThrow('idempotency conflict');
  });
  it.each(['2026-02-30', '2026-13-01', 'not-a-date'])('rejects invalid local date %s', async localDate => {
    const { router, context } = setup(); await expect(router.call('dashboard.summary', { ...day, localDate }, context)).rejects.toThrow();
  });
  it.each(['Mars/Olympus', '+05:30', ''])('rejects invalid IANA zone %s', async timeZone => {
    const { router, context } = setup(); await expect(router.call('food.create', { ...command, timeZone }, context)).rejects.toThrow();
  });
  it.each([0, -1, NaN, Infinity])('rejects invalid weight %s', async weightKg => {
    const { router, context } = setup(); await expect(router.call('weight.add', { occurredAt: command.occurredAt, timeZone, weightKg, idempotencyKey: 'w' }, context)).rejects.toThrow();
  });
});
