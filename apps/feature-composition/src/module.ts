import type { ModuleDefinition } from '@life-os/kernel-contracts';
import { moduleManifest } from '@life-os/health-contracts';
import { planSchema, plannedFeatureSchema, validatePlan } from './plans.js';
export const compositionContracts = {
    'composition.validate-plan': { input: planSchema, output: plannedFeatureSchema, contractVersion: 1 as const, semantics: 'typed-feature-plan-validation-v1' }
};
export function compositionModule(): ModuleDefinition {
    return {
        manifest: moduleManifest('platform.composition', Object.keys(compositionContracts), [], [], [], []),
        handlers: { 'composition.validate-plan': input => validatePlan(input) }
    };
}
