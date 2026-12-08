import { expect, it } from 'vitest';
import { createHealthApp } from '../apps/health-cli/src/app.js';
import { syntheticCatalog } from '@life-os/lego-food';
it('rejects a malformed timestamp and invalid catalog provenance', async () => {
  const app = createHealthApp(), context = app.session('synthetic-a');
  await expect(app.router().call('food.create', { text: '150g raw chicken', occurredAt: '2026-11-18', timeZone: 'UTC', idempotencyKey: 'bad' }, context)).rejects.toThrow();
  const ref = syntheticCatalog()[0]!;
  await expect(app.router().call('nutrition.calculate', { reference: { ...ref, provenance: 'verified-real-catalog' } as never, quantity: { amount: 150, unit: 'g', preparation: 'raw' } }, context)).rejects.toThrow();
});
it('rejects raw/cooked semantic joins even when numbers and schemas look compatible', async () => {
  const app = createHealthApp(), context = app.session('synthetic-a');
  await expect(app.router().call('nutrition.calculate', { reference: syntheticCatalog()[0]!, quantity: { amount: 150, unit: 'g', preparation: 'cooked' } }, context)).rejects.toThrow('unit/preparation');
});
