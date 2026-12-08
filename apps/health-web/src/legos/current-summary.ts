import type { ModuleDefinition } from '@life-os/kernel-contracts';
import { moduleManifest } from '@life-os/health-contracts';
import { contracts } from '@life-os/health-contracts/current';
export function currentNutritionModule(): ModuleDefinition {
    return { manifest: moduleManifest('health.nutrition.current', ['nutrition.summarize-current'], ['nutrition.summarize'], [{ module: 'health.nutrition', range: '^1.0.0' }], [], []), handlers: {
            async 'nutrition.summarize-current'(input, _ctx, broker) {
                const q = contracts['nutrition.summarize-current'].input.parse(input);
                return broker.call('nutrition.summarize', { ...q, entries: q.entries.filter(e => !e.deleted).map(({ deleted, revision, ...entry }) => { void deleted; void revision; return { ...entry, revision: 1 }; }) });
            }
        } };
}
export function currentDashboardModule(): ModuleDefinition {
    const requires = ['food.current-list', 'nutrition.summarize-current', 'weight.trend', 'context.get', 'goals.get'] as const;
    const manifest = moduleManifest('health.dashboard.current', ['dashboard.current-summary'], [], [
        { module: 'health.food', range: '^1.0.0' }, { module: 'health.nutrition.current', range: '^1.0.0' }, { module: 'health.weight', range: '^1.0.0' }, { module: 'health.context', range: '^1.0.0' }, { module: 'health.goals', range: '^1.0.0' }
    ], [], []);
    manifest.requires = requires.map(capability => ({ capability, contractVersion: 1, semantics: contracts[capability].semantics }));
    return { manifest, handlers: {
            async 'dashboard.current-summary'(input, _ctx, broker) {
                const q = contracts['dashboard.current-summary'].input.parse(input);
                const entries = await broker.call('food.current-list', q);
                const nutrition = contracts['nutrition.summarize-current'].output.parse(await broker.call('nutrition.summarize-current', { ...q, entries }));
                const [weight7, weight28, context, goals] = await Promise.all([
                    broker.call('weight.trend', { ...q, windowDays: 7 }), broker.call('weight.trend', { ...q, windowDays: 28 }),
                    broker.call('context.get', q), broker.call('goals.get', {})
                ]);
                const status = contracts['context.get'].output.parse(context);
                const contextConflict = status?.completeness === 'confirmed-zero' && nutrition.entryCount > 0;
                let reported = { ...nutrition, completeness: nutrition.completeness as string };
                if (status?.completeness === 'confirmed-zero' && !contextConflict)
                    reported = { ...nutrition, nutrients: { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0 }, estimated: false, completeness: 'confirmed-zero' };
                if (status?.completeness === 'complete' && nutrition.entryCount > 0)
                    reported = { ...nutrition, completeness: 'complete' };
                if (status?.completeness === 'skipped' && nutrition.entryCount === 0)
                    reported = { ...nutrition, completeness: 'skipped' };
                return { ...q, nutrition: reported, weight7, weight28, context, goals, contextConflict };
            }
        } };
}
