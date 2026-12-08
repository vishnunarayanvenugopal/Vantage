import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { foodModule, memoryFoodRepository } from '@life-os/lego-food';
import { nutritionModule } from '@life-os/lego-nutrition';
import { weightModule, memoryWeightRepository } from '@life-os/lego-weight';
import { dashboardModule } from '@life-os/lego-dashboard';
import { policy, defaultBundle } from '../apps/health-cli/src/app.js';
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.name === 'node_modules' ? [] : e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]).sort();
}
function digest(paths: string[]): string {
  const h = createHash('sha256');
  for (const path of paths.sort()) { const data = readFileSync(path); h.update(`${relative(process.cwd(), path)}\0${data.length}\0`); h.update(data); }
  return `sha256:${h.digest('hex')}`;
}
const food = memoryFoodRepository();
const modules = [foodModule('1.0.0', food), foodModule('1.1.0', food), nutritionModule(), weightModule(memoryWeightRepository()), dashboardModule()];
const records = modules.map(module => {
  const packageName = `lego-${module.manifest.id.split('.')[1]}`;
  return {
    manifest: module.manifest,
    manifestDigest: `sha256:${createHash('sha256').update(JSON.stringify(module.manifest)).digest('hex')}`,
    moduleSourceDigest: digest(files(`packages/${packageName}`).filter(p => !p.includes('/node_modules/'))),
    digestScope: 'package source and package.json; shared dependencies bound separately by whole-source and lock digests'
  };
});
console.log(JSON.stringify({
  formatVersion: 1, trust: 'unsigned local inventory; not release approval', runtime: 'trusted-bundled-single-process',
  dependencyLockDigest: digest(['pnpm-lock.yaml']),
  kernelSourceDigest: digest(['kernel-contracts', 'kernel-policy', 'kernel-registry', 'kernel-router'].flatMap(name => files(`packages/${name}`))),
  policyDigest: `sha256:${createHash('sha256').update(JSON.stringify(policy)).digest('hex')}`,
  modules: records,
  compatibility: { kernelContract: 1, healthContract: 1, schemaRange: [1, 1], defaultBundle, alternativeBundle: { ...defaultBundle, 'health.food': '1.1.0' },
    rollback: 'new local router pinned to 1.0.0; shared entries retain snapshots; not a deployment rollback', migrations: 'none; memory only', humanReview: 'pending', automaticActivation: false }
}, null, 2));
