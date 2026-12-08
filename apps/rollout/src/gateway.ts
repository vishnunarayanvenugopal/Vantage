import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { contracts, dateInZone, foodEntry, type FoodEntry } from '@life-os/health-contracts';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import { foodModule, memoryFoodRepository, syntheticCatalog } from '@life-os/lego-food';
import { nutritionModule } from '@life-os/lego-nutrition';
import { weightModule, memoryWeightRepository } from '@life-os/lego-weight';
import { dashboardModule } from '@life-os/lego-dashboard';
import { defaultBundle, policy } from '../../health-cli/src/app.js';
import type { FoodVersion } from './food-storage.js';
import type { FoodRepository } from '@life-os/lego-food';
import type { CreateFood } from './ai-preview.js';

const stable = '1.0.0', candidate = '1.1.0';
const versions = [stable, candidate] as const;
const workspaces = ['synthetic-a', 'synthetic-b'] as const;
export type Workspace = typeof workspaces[number];
class FoodFault extends Error {}
const errorResponse = z.object({ error: z.string() });

export function createRolloutGateway(endpoints: Record<FoodVersion, number>, token: string, preview?: {
  repository: FoodRepository;
  calculate(input: CreateFood): Promise<FoodEntry>;
}) {
  const registry = new Registry(contracts, policy);
  const sessions = localSessions(workspaces);
  const nutrition = nutritionModule();
  const refs = syntheticCatalog();
  const metrics: { module_id: string; module_version: FoodVersion; workspace: Workspace; capability: string; result: string; ms: number }[] = [];
  const events: { action: string; workspace: Workspace; reason: string; at: string }[] = [];
  const assignments = new Set<Workspace>();
  let generation = 0;
  for (const module of [nutrition, weightModule(memoryWeightRepository()), dashboardModule()]) registry.register(module);

  async function validate(entry: FoodEntry, workspace: Workspace) {
    if (entry.id !== `food-${workspace}-${entry.idempotencyKey}`) throw new FoodFault('workspace-violation');
    if (entry.localDate !== dateInZone(entry.occurredAt, entry.timeZone)) throw new FoodFault('contract-violation');
    const ref = refs.find(ref => isDeepStrictEqual(ref, entry.snapshot.reference));
    if (!ref) throw new FoodFault('unknown-reference');
    const snapshot = await nutrition.handlers['nutrition.calculate']!(
      { reference: ref, quantity: entry.snapshot.quantity }, sessions.issue(workspace),
      { call() { throw new Error('unexpected Nutrition dependency'); } }
    );
    if (!isDeepStrictEqual(snapshot, entry.snapshot)) throw new FoodFault('nutrition-violation');
  }

  async function previewCreate(workspace: Workspace, command: CreateFood) {
    const amount = /^(\d+(?:\.\d+)?)\s*kg\s+raw chicken$/i.exec(command.text)?.[1];
    if (!preview || workspace !== 'synthetic-a' || !amount) return undefined;
    const grams = Number(amount) * 1000;
    if (!Number.isFinite(grams) || grams <= 0 || grams > 100000) throw new Error('unsupported food quantity/unit/state');
    const fingerprint = JSON.stringify(command);
    const existing = await preview.repository.findRetry(workspace, command.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('idempotency conflict');
      return existing.entry;
    }

    let entry: FoodEntry;
    try {
      const observed = await preview.calculate(command);
      entry = { ...observed, id: `food-${workspace}-${command.idempotencyKey}` };
      if (entry.snapshot.quantity.amount !== grams || entry.snapshot.reference.id !== 'chicken' ||
          entry.idempotencyKey !== command.idempotencyKey || entry.occurredAt !== command.occurredAt ||
          entry.timeZone !== command.timeZone) throw new FoodFault('preview-result-mismatch');
      await validate(entry, workspace);
    } catch (error) {
      if (error instanceof FoodFault) throw error;
      throw new FoodFault('preview-evidence-or-runtime-failure');
    }
    return preview.repository.save(workspace, command.idempotencyKey, fingerprint, entry);
  }

  async function dispatch(version: FoodVersion, workspace: Workspace, capability: 'food.create' | 'food.list', input: unknown) {
    const start = performance.now();
    let result = 'ok';
    try {
      if (version === candidate && capability === 'food.create' && preview) {
        const entry = await previewCreate(workspace, contracts['food.create'].input.parse(input));
        if (entry) return entry;
      }
      let response: Response, body: { result?: unknown; reason?: string };
      try {
        response = await fetch(`http://127.0.0.1:${endpoints[version]}/food`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ workspace, capability, input }),
          signal: AbortSignal.timeout(650)
        });
        body = await response.json();
      } catch (error) {
        throw new FoodFault(error instanceof Error && error.name === 'TimeoutError' ? 'runtime-latency' : 'runtime-unreachable');
      }
      if (response.status === 422) throw new Error(errorResponse.parse(body).error);
      if (!response.ok) throw new FoodFault(body.reason === 'database-timeout' ? 'database-timeout' : 'runtime-error');
      if (capability === 'food.create') {
        const command = contracts[capability].input.parse(input);
        const entry = foodEntry.parse(body.result);
        await validate(entry, workspace);
        if (entry.idempotencyKey !== command.idempotencyKey || entry.occurredAt !== command.occurredAt || entry.timeZone !== command.timeZone) {
          throw new FoodFault('contract-violation');
        }
        return entry;
      }
      const query = contracts[capability].input.parse(input);
      const entries = contracts[capability].output.parse(body.result);
      const seen = new Set<string>();
      for (const entry of entries) {
        await validate(entry, workspace);
        if (seen.has(entry.id) || dateInZone(entry.occurredAt, query.timeZone) !== query.localDate) throw new FoodFault('contract-violation');
        seen.add(entry.id);
      }
      return entries;
    } catch (error) {
      const failure = error instanceof z.ZodError ? new FoodFault('contract-violation') : error;
      result = failure instanceof FoodFault ? failure.message : 'request-rejected';
      throw failure;
    } finally {
      metrics.push({ module_id: 'health.food', module_version: version, workspace, capability, result, ms: Math.round(performance.now() - start) });
    }
  }

  for (const version of versions) {
    const food = foodModule(version, memoryFoodRepository());
    food.handlers['food.create'] = (input, ctx) => dispatch(version, ctx.workspaceId as Workspace, 'food.create', input);
    food.handlers['food.list'] = (input, ctx) => dispatch(version, ctx.workspaceId as Workspace, 'food.list', input);
    registry.register(food);
  }
  const routers = Object.fromEntries(versions.map(version => [version,
    createRouter(contracts, registry, { ...defaultBundle, 'health.food': version }, sessions.validate)
  ])) as Record<FoodVersion, ReturnType<typeof createRouter<typeof contracts>>>;

  function event(action: string, workspace: Workspace, reason: string) {
    events.push({ action, workspace, reason, at: new Date().toISOString() });
  }

  return {
    metrics, events,
    enableCanary(workspace: Workspace) {
      generation++;
      assignments.add(workspace);
      event('reviewed-canary', workspace, 'operator-enabled');
    },
    async call<K extends keyof typeof contracts>(workspace: Workspace, capability: K, input: z.input<(typeof contracts)[K]['input']>) {
      const context = sessions.issue(workspace);
      const selectedGeneration = generation;
      const version = assignments.has(workspace) ? candidate : stable;
      try {
        return await routers[version].call(capability, input, context);
      } catch (error) {
        if (version !== candidate || !(error instanceof FoodFault)) throw error;
        if (generation === selectedGeneration) {
          generation++;
          assignments.clear();
          event('automatic-rollback', workspace, error.message);
        }
        return routers[stable].call(capability, input, context);
      }
    }
  };
}
