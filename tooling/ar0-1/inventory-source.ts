// Deterministic AR0.1 inventory generator.
// Reads the real module factories, policy and contracts, so the inventory cannot
// silently drift from source. Exports buildSourceInventory() for the consistency
// checker to call live; also writes JSON when run as a CLI.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { capabilities } from '../../apps/feature-composition/src/plans.js';
import { financeContracts } from '../../apps/finance/src/contracts.js';
import { evolutionContracts } from '../../apps/evolution/src/contracts.js';
import { currentFoodModule } from '../../packages/lego-food/src/current.js';
import { nutritionModule } from '../../packages/lego-nutrition/src/index.js';
import { currentNutritionModule, currentDashboardModule } from '../../apps/health-web/src/legos/current-summary.js';
import { contextModule, goalsModule } from '../../apps/health-web/src/legos/context-goals.js';
import { weightModule } from '../../packages/lego-weight/src/index.js';
import { dashboardModule } from '../../packages/lego-dashboard/src/index.js';
import { evolutionModule } from '../../apps/evolution/src/module.js';
import { financeModule } from '../../apps/finance/src/module.js';
import { appearanceModule } from '../../apps/appearance/src/module.js';
import { compositionModule } from '../../apps/feature-composition/src/module.js';
import { contracts as healthContracts } from '../../packages/health-contracts/src/current.js';
import { appearanceContracts } from '../../apps/appearance/src/contracts.js';
import { compositionContracts } from '../../apps/feature-composition/src/module.js';
import type { ModuleManifest, SourceInventory } from './types.js';

const root = resolve(import.meta.dirname, '../..');

function manifestOf(module: { manifest: unknown }): ModuleManifest {
  const m = module.manifest as ModuleManifest;
  return {
    id: m.id, version: m.version, provides: m.provides,
    requires: m.requires, dependencies: m.dependencies, reads: m.reads, writes: m.writes,
    networkEgress: m.networkEgress, secrets: m.secrets, subprocesses: m.subprocesses
  };
}

export function buildSourceInventory(): SourceInventory {
  const policy = JSON.parse(readFileSync(resolve(root, 'governance/phase-0.2/policy.json'), 'utf8')) as {
    image: string; uids: Record<string, number>; version: string;
  };
  const protectedSuite = JSON.parse(readFileSync(resolve(root, 'governance/phase-0.4/protected-suite.json'), 'utf8')) as {
    requests: unknown[]; version: string;
  };
  const protectedKilograms = JSON.parse(readFileSync(resolve(root, 'governance/phase-0.4/protected-suite-kilograms.json'), 'utf8')) as {
    requests: unknown[];
  };

  // Minimal stubs: module factories build manifests synchronously without I/O.
  const pool = {
    connect: async () => { throw new Error('inventory stub: no database access'); },
    query: async () => { throw new Error('inventory stub: no database access'); }
  } as never;
  const owner = () => 'owner-stub';
  const enabled = async () => true;
  const repository = {
    findRetry: () => undefined,
    save: () => { throw new Error('inventory stub: no write'); },
    list: () => [],
    find: () => undefined,
    all: () => []
  } as never;

  const modules = [
    { file: 'packages/lego-food/src/current.ts', module: currentFoodModule(pool, owner, repository) },
    { file: 'packages/lego-nutrition/src/index.ts', module: nutritionModule() },
    { file: 'apps/health-web/src/legos/current-summary.ts', module: currentNutritionModule() },
    { file: 'apps/health-web/src/legos/current-summary.ts', module: currentDashboardModule() },
    { file: 'apps/health-web/src/legos/context-goals.ts', module: contextModule(pool) },
    { file: 'apps/health-web/src/legos/context-goals.ts', module: goalsModule(pool) },
    { file: 'packages/lego-weight/src/index.ts', module: weightModule(repository) },
    { file: 'packages/lego-dashboard/src/index.ts', module: dashboardModule() },
    { file: 'apps/evolution/src/module.ts', module: evolutionModule(pool, owner) },
    { file: 'apps/finance/src/module.ts', module: financeModule(repository, owner) },
    { file: 'apps/appearance/src/module.ts', module: appearanceModule(pool, owner, enabled) },
    { file: 'apps/feature-composition/src/module.ts', module: compositionModule() }
  ].map(({ file, module }) => ({ file, ...manifestOf(module) }));

  const contractIds: Record<string, string[]> = {
    health: Object.keys(healthContracts),
    evolution: Object.keys(evolutionContracts),
    appearance: Object.keys(appearanceContracts),
    composition: Object.keys(compositionContracts),
    finance: Object.keys(financeContracts)
  };
  const byModule: Record<string, number> = {};
  for (const [module, ids] of Object.entries(contractIds)) byModule[module] = ids.length;
  const contractCount = Object.values(byModule).reduce((sum, count) => sum + count, 0);

  return {
    generatedFrom: 'source',
    policy: { image: policy.image, uids: policy.uids, version: policy.version },
    protectedSuite: { requests: protectedSuite.requests.length, kilograms: protectedKilograms.requests.length, version: protectedSuite.version },
    modules,
    contracts: { count: contractCount, byModule, ids: contractIds },
    catalogue: capabilities.map(c => ({
      id: c.id, version: c.version, layer: c.layer, effect: c.effect, inputTypes: c.inputTypes, inputUnits: c.inputUnits,
      outputType: c.outputType, unit: c.unit, bounds: c.bounds
    })),
    worker: {
      claimStatuses: ['QUEUED', 'BUILDING', 'VERIFYING'],
      lock: 'pg_try_advisory_lock(hashtextextended(\'evolution-job:\' + job.id, 0))',
      concurrency: 'one tick processes jobs sequentially inside one worker process; the advisory lock is per job id, so multiple worker processes can run concurrently; there is no global concurrency-one enforcement'
    }
  };
}

// Only emit JSON when executed directly as a CLI, never when imported by the
// consistency checker (which calls buildSourceInventory() live).
const invokedDirectly = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  const out = JSON.stringify(buildSourceInventory(), null, 2) + '\n';
  const target = process.argv[2];
  if (target) writeFileSync(target, out);
  else process.stdout.write(out);
}
