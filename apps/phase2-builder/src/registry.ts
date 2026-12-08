import { descriptorSchema, type LegoDescriptor } from '../../../packages/lego-descriptors/src/index.js';
import { descriptorCatalog } from '../../health-web/src/descriptor-catalog.js';
import {
  backendDescriptorDraft,
  compositeDescriptorDraft,
  rawWeightBackendDescriptorDraft,
  rawWeightUiDescriptorDraft,
  uiDescriptorDraft
} from './candidates.js';
import { spendConcentrationBackendDescriptor, spendConcentrationCompositeDescriptor, spendConcentrationUiDescriptor } from './finance-candidates.js';

// Registry used by the Phase 2 verifier. It combines the Phase 1 catalogue
// descriptors with the Phase 2 candidate descriptors and one synthetic
// weight-series data descriptor used by the composite demonstration.

export function weightSeriesDescriptor(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: { id: 'health.weight.series', kind: 'data', version: '1.0.0', owner: 'health.weight', artifactDigest: null },
    interfaces: {
      inputs: [],
      outputs: [
        {
          name: 'series',
          schema: 'health.weight.Series.v1',
          unit: 'kg',
          semantics: 'one weight point per calendar day; missing days remain null'
        }
      ],
      semanticsVersion: '1.0.0',
      dependencies: []
    },
    effects: {
      reads: ['weight.measurements.own'],
      writes: [],
      egress: [],
      secrets: [],
      subprocesses: false,
      sideEffects: []
    },
    data: {
      classification: 'synthetic',
      ownerScope: 'workspace',
      provenance: 'phase-2-synthetic-weight-series',
      retention: 'ephemeral',
      freshness: 'on-request'
    },
    runtime: { timeoutMs: 1000, memoryMb: 32, cpuMs: 100, requestBudget: 1, idempotency: 'pure' },
    verification: {
      protectedSuites: ['data-schema', 'owner-scope'],
      negativeCases: ['cross-workspace-read'],
      reconciliation: ['missing-vs-zero'],
      evidenceRequirements: ['descriptor-digest']
    },
    governance: {
      author: 'phase-2-builder',
      reviewer: 'human',
      approvalRequirements: ['data-owner-review'],
      rollbackTarget: null,
      publicationDefault: 'off'
    }
  });
}

export function descriptorRegistry(): LegoDescriptor[] {
  return [
    ...descriptorCatalog(),
    weightSeriesDescriptor(),
    uiDescriptorDraft(),
    backendDescriptorDraft(),
    compositeDescriptorDraft(),
    rawWeightUiDescriptorDraft(),
    rawWeightBackendDescriptorDraft(),
    spendConcentrationBackendDescriptor(),
    spendConcentrationUiDescriptor(),
    spendConcentrationCompositeDescriptor()
  ];
}

export function authorizedReads(): string[] {
  return ['weight.measurements.own', 'finance.spend.monthly-summary'];
}

export function knownCapabilities(): string[] {
  return ['weight.add', 'weight.trend', 'food.create', 'nutrition.calculate', 'finance.summary'];
}
