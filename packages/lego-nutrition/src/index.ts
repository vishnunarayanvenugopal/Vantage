import type { ModuleDefinition } from '@life-os/kernel-contracts';
import { contracts, dateInZone, moduleManifest, round, type Snapshot } from '@life-os/health-contracts';
export function nutritionModule(): ModuleDefinition {
  return {
    manifest: moduleManifest('health.nutrition', ['nutrition.calculate', 'nutrition.summarize'], [], [], [], []),
    handlers: {
      'nutrition.calculate'(input) {
        const value = contracts['nutrition.calculate'].input.parse(input);
        if (value.reference.unit !== value.quantity.unit || value.reference.preparation !== value.quantity.preparation) throw new Error('unit/preparation mismatch');
        const ratio = value.quantity.amount / value.reference.amount;
        return { ...value, nutrients: Object.fromEntries(Object.entries(value.reference.nutrients).map(([key, n]) => [key, round(n * ratio)])) };
      },
      'nutrition.summarize'(input) {
        const { localDate, timeZone, entries } = contracts['nutrition.summarize'].input.parse(input);
        if (entries.some(e => dateInZone(e.occurredAt, timeZone) !== localDate)) throw new Error('summary date mismatch');
        const sum = (key: keyof Snapshot['nutrients']) => round(entries.reduce((total, e) => total + e.snapshot.nutrients[key], 0));
        return {
          localDate, nutrients: entries.length ? { energyKcal: sum('energyKcal'), proteinG: sum('proteinG'), fatG: sum('fatG'), carbsG: sum('carbsG') } : null,
          entryCount: entries.length, completeness: entries.length ? 'partial' : 'missing',
          estimated: entries.some(e => e.snapshot.reference.estimated),
          provenance: entries.length ? ['illustrative-synthetic-fixture'] : []
        };
      }
    }
  };
}
