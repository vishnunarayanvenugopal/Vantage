import type { ModuleDefinition } from '@life-os/kernel-contracts';
import { contracts, moduleManifest } from '@life-os/health-contracts';
export function dashboardModule(): ModuleDefinition {
  return {
    manifest: moduleManifest('health.dashboard', ['dashboard.summary'], ['food.list', 'nutrition.summarize', 'weight.trend'], [
      { module: 'health.food', range: '^1.0.0' }, { module: 'health.nutrition', range: '^1.0.0' }, { module: 'health.weight', range: '^1.0.0' }
    ], [], []),
    handlers: {
      async 'dashboard.summary'(input, _context, broker) {
        const query = contracts['dashboard.summary'].input.parse(input);
        const entries = await broker.call('food.list', query);
        const nutrition = await broker.call('nutrition.summarize', { ...query, entries });
        const weight7 = await broker.call('weight.trend', { ...query, windowDays: 7 });
        const weight28 = await broker.call('weight.trend', { ...query, windowDays: 28 });
        return { ...query, nutrition, weight7, weight28 };
      }
    }
  };
}
