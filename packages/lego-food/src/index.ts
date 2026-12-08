import type { ModuleDefinition } from '@life-os/kernel-contracts';
import { contracts, dateInZone, moduleManifest, snapshot, reference, type FoodEntry, type FoodReference } from '@life-os/health-contracts';

// These are test references, not a nutritional recommendation or validated real catalog.
export function syntheticCatalog(): FoodReference[] {
  return [
    { id: 'chicken', name: 'chicken', version: 'synthetic-v1', amount: 100, unit: 'g', preparation: 'raw', nutrients: { energyKcal: 120, proteinG: 23, fatG: 3, carbsG: 0 }, provenance: 'illustrative-synthetic-fixture', estimated: true },
    { id: 'rice', name: 'rice', version: 'synthetic-v1', amount: 100, unit: 'g', preparation: 'cooked', nutrients: { energyKcal: 130, proteinG: 2.7, fatG: 0.3, carbsG: 28 }, provenance: 'illustrative-synthetic-fixture', estimated: true },
    { id: 'milk', name: 'milk', version: 'synthetic-v1', amount: 100, unit: 'ml', preparation: 'not-applicable', nutrients: { energyKcal: 60, proteinG: 3.2, fatG: 3.2, carbsG: 4.8 }, provenance: 'illustrative-synthetic-fixture', estimated: true },
    { id: 'eggs', name: 'eggs', version: 'synthetic-v1', amount: 1, unit: 'count', preparation: 'not-applicable', nutrients: { energyKcal: 70, proteinG: 6, fatG: 5, carbsG: 0.5 }, provenance: 'illustrative-synthetic-fixture', estimated: true }
  ].map(value => reference.parse(value));
}
type StoredFood = { fingerprint: string; entry: FoodEntry };

export interface FoodRepository {
  findRetry(workspace: string, key: string): StoredFood | undefined | Promise<StoredFood | undefined>;
  save(workspace: string, key: string, fingerprint: string, entry: FoodEntry): FoodEntry | Promise<FoodEntry>;
  list(workspace: string): FoodEntry[] | Promise<FoodEntry[]>;
}
export function memoryFoodRepository() {
  const records = new Map<string, Map<string, { fingerprint: string; entry: FoodEntry }>>();
  return {
    findRetry: (workspace: string, key: string) => { const found = records.get(workspace)?.get(key); return found ? structuredClone(found) : undefined; },
    save(workspace: string, key: string, fingerprint: string, entry: FoodEntry) {
      const scoped = records.get(workspace) ?? new Map();
      const existing = scoped.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error('idempotency conflict');
        return structuredClone(existing.entry);
      }
      scoped.set(key, structuredClone({ fingerprint, entry }));
      records.set(workspace, scoped);
      return entry;
    },
    list: (workspace: string) => [...(records.get(workspace)?.values() ?? [])].map(value => structuredClone(value.entry))
  };
}
export function parseFoodText(inputText: string, version: '1.0.0' | '1.1.0', references = syntheticCatalog()) {
  const grammar = version === '1.0.0'
    ? /^(\d+(?:\.\d+)?)\s*(g|ml|count)\s+(?:of\s+)?(?:(raw|cooked|whole)\s+)?(chicken|rice|milk|eggs)$/
    : /^(\d+(?:\.\d+)?)\s*(g|grams?|ml|count)\s+(?:of\s+)?(?:(raw|cooked|whole)\s+)?(chicken|rice|milk|eggs)$/;
  // Human-friendly egg count is still deterministic grammar.
  const text = inputText.toLowerCase().replace(/^(\d+)\s+(whole\s+)?eggs$/, '$1 count eggs');
  const match = text.match(grammar);
  if (!match) throw new Error('unsupported food quantity/unit/state');
  const item = references.find(r => r.id === match[4]);
  if (!item) throw new Error('unknown reference');
  const unit = match[2]!.startsWith('gram') ? 'g' : match[2];
  const state = match[3] === 'whole' ? 'not-applicable' : match[3] ?? (item.preparation === 'not-applicable' ? 'not-applicable' : undefined);
  if (unit !== item.unit || state !== item.preparation) throw new Error('unit/preparation mismatch or missing state');
  return { reference:item, quantity:{ amount:Number(match[1]), unit, preparation:state } };
}
export function foodModule(version: '1.0.0' | '1.1.0', repository: FoodRepository, catalog = syntheticCatalog()): ModuleDefinition {
  const references = catalog.map(value => reference.parse(value));
  return {
    manifest: moduleManifest('health.food', ['food.create', 'food.list'], ['nutrition.calculate'], [{ module: 'health.nutrition', range: '^1.0.0' }], ['food.catalog', 'food.entries.own'], ['food.entries.own'], version),
    handlers: {
      async 'food.create'(input, context, broker) {
        const command = contracts['food.create'].input.parse(input);
        const fingerprint = JSON.stringify(command);
        const existing = await repository.findRetry(context.workspaceId, command.idempotencyKey);
        if (existing) { if (existing.fingerprint !== fingerprint) throw new Error('idempotency conflict'); return existing.entry; }
        const parsed = parseFoodText(command.text,version,references);
        const nutrients = snapshot.parse(await broker.call('nutrition.calculate', parsed));
        const record: FoodEntry = { id: `food-${context.workspaceId}-${command.idempotencyKey}`, occurredAt: command.occurredAt, timeZone: command.timeZone, idempotencyKey: command.idempotencyKey, localDate: dateInZone(command.occurredAt, command.timeZone), snapshot: nutrients, revision: 1 };
        return repository.save(context.workspaceId, command.idempotencyKey, fingerprint, record);
      },
      async 'food.list'(input, context) {
        const query = contracts['food.list'].input.parse(input);
        return (await repository.list(context.workspaceId)).filter(e => dateInZone(e.occurredAt, query.timeZone) === query.localDate);
      }
    }
  };
}

export { currentFoodModule } from './current.js';
