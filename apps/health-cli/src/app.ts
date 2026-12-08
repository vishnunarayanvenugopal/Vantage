import type { Policy } from '@life-os/kernel-contracts';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import { contracts } from '@life-os/health-contracts';
import { foodModule, memoryFoodRepository } from '@life-os/lego-food';
import { nutritionModule } from '@life-os/lego-nutrition';
import { weightModule, memoryWeightRepository } from '@life-os/lego-weight';
import { dashboardModule } from '@life-os/lego-dashboard';

// Fixed Phase 0.1 allowlist: local synthetic data, reviewed module IDs, no external side effects.
export const policy: Policy = {
  'health.food': { ownerDomain: 'health.food', provides: ['food.create', 'food.list'], reads: ['food.catalog', 'food.entries.own'], writes: ['food.entries.own'], versions: ['1.0.0', '1.1.0'] },
  'health.nutrition': { ownerDomain: 'health.nutrition', provides: ['nutrition.calculate', 'nutrition.summarize'], reads: [], writes: [], versions: ['1.0.0'] },
  'health.weight': { ownerDomain: 'health.weight', provides: ['weight.add', 'weight.trend', 'weight.daily-observations'], reads: ['weight.measurements.own'], writes: ['weight.measurements.own'], versions: ['1.0.0'] },
  'health.dashboard': { ownerDomain: 'health.dashboard', provides: ['dashboard.summary'], reads: [], writes: [], versions: ['1.0.0'] }
};
export const defaultBundle = { 'health.food': '1.0.0', 'health.nutrition': '1.0.0', 'health.weight': '1.0.0', 'health.dashboard': '1.0.0' };
export function createHealthApp() {
  const registry = new Registry(contracts, policy);
  const food = memoryFoodRepository(), weight = memoryWeightRepository();
  for (const module of [nutritionModule(), foodModule('1.0.0', food), foodModule('1.1.0', food), weightModule(weight), dashboardModule()]) registry.register(module);
  const sessions = localSessions(['synthetic-a', 'synthetic-b']);
  return {
    session: sessions.issue,
    router: (version: '1.0.0' | '1.1.0' = '1.0.0') => createRouter(contracts, registry, { ...defaultBundle, 'health.food': version }, sessions.validate)
  };
}
