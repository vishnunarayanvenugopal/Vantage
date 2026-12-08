import {
  descriptorRef,
  descriptorSchema,
  validateDescriptorSet,
  type LegoDescriptor
} from '../../../packages/lego-descriptors/src/index.js';
import { actionCatalog, componentCatalog, dataCatalog } from './page-spec.js';

// Phase 2A: the Phase 1 PageSpec data/UI/action catalogue is represented as
// read-only governed descriptors. The descriptor set is derived from the same
// constants the composer already uses, so there is one source of truth. This is
// an application-level governance view; it does not register anything in the
// kernel or change a public contract.

const baseVerification = {
  protectedSuites: ['descriptor-catalog', 'page-spec'],
  negativeCases: ['unknown-field', 'undeclared-read'],
  reconciliation: ['catalog-field-match'],
  evidenceRequirements: ['descriptor-digest']
} as const;

const baseGovernance = {
  author: 'phase-1-page-spec-catalog',
  reviewer: 'human',
  approvalRequirements: ['human-review'],
  rollbackTarget: null,
  publicationDefault: 'off'
} as const;

const uiFieldTypes: Record<string, Array<'date' | 'number' | 'string' | 'boolean' | 'currency' | 'enum'>> = {
  'ui.heading': ['string'],
  'ui.text': ['string'],
  'ui.kpi': ['number', 'string'],
  'ui.line-chart': ['date', 'number', 'string'],
  'ui.raw-weight-line-chart': ['date', 'number', 'boolean'],
  'ui.bar-chart': ['string', 'number'],
  'ui.table': ['string', 'number', 'date', 'currency'],
  'ui.calendar-heatmap': ['date', 'number', 'boolean']
};

const uiEvents: Record<string, string[]> = {
  'ui.heading': [],
  'ui.text': [],
  'ui.kpi': [],
  'ui.line-chart': ['select'],
  'ui.raw-weight-line-chart': [],
  'ui.bar-chart': ['select'],
  'ui.table': ['select'],
  'ui.calendar-heatmap': ['select-day']
};

const uiPorts: Record<
  string,
  {
    input: { name: string; unit: string; semantics: string } | null;
    output: { name: string; unit: string; semantics: string };
  }
> = {
  'ui.heading': { input: null, output: { name: 'rendered', unit: 'text', semantics: 'rendered heading text' } },
  'ui.text': { input: null, output: { name: 'rendered', unit: 'text', semantics: 'rendered explanatory text' } },
  'ui.kpi': { input: { name: 'value', unit: 'kg', semantics: 'numeric metric value in the bound unit' }, output: { name: 'rendered', unit: 'kg', semantics: 'rendered KPI' } },
  'ui.line-chart': { input: { name: 'value', unit: 'kg', semantics: 'time series in the bound unit' }, output: { name: 'rendered', unit: 'kg', semantics: 'rendered line chart' } },
  'ui.raw-weight-line-chart': { input: { name: 'series', unit: 'kg', semantics: 'raw daily weight observations with explicit missing-day semantics' }, output: { name: 'rendered', unit: 'kg', semantics: 'rendered raw weight line chart' } },
  'ui.bar-chart': { input: { name: 'value', unit: 'kg', semantics: 'categorical series in the bound unit' }, output: { name: 'rendered', unit: 'kg', semantics: 'rendered bar chart' } },
  'ui.table': { input: { name: 'value', unit: 'kg', semantics: 'rows in the bound unit' }, output: { name: 'rendered', unit: 'kg', semantics: 'rendered table' } },
  'ui.calendar-heatmap': { input: { name: 'series', unit: 'kg', semantics: 'calendar-day weight series' }, output: { name: 'rendered', unit: 'kg', semantics: 'rendered calendar heatmap' } }
};

const actionBindings: Record<string, { capability: string; inputSchema: string; outputSchema: string; effect: 'read' | 'write'; writes: string[] }> = {
  'health.weight.add': {
    capability: 'weight.add',
    inputSchema: 'health.weight.AddWeight.v1',
    outputSchema: 'health.weight.Measurement.v1',
    effect: 'write',
    writes: ['weight.measurements.own']
  },
  'health.food.log': {
    capability: 'food.create',
    inputSchema: 'health.food.CreateEntry.v1',
    outputSchema: 'health.food.Entry.v1',
    effect: 'write',
    writes: ['food.entries.own']
  }
};

function splitCatalogId(catalogId: string): { id: string; version: string } {
  const [id, version] = catalogId.split('@');
  if (!id || !version) throw new Error(`invalid catalog id: ${catalogId}`);
  return { id, version: `${version}.0.0` };
}

export function dataDescriptors(): LegoDescriptor[] {
  return Object.entries(dataCatalog).map(([catalogId, entry]) => {
    const { id, version } = splitCatalogId(catalogId);
    return descriptorSchema.parse({
      identity: { id, kind: 'data', version, owner: id.split('.')[0] ?? 'health', artifactDigest: null },
      interfaces: {
        inputs: [],
        outputs: [
          {
            name: 'rows',
            schema: `${id}.v1`,
            unit: null,
            semantics: entry.description
          }
        ],
        semanticsVersion: '1.0.0',
        dependencies: []
      },
      effects: {
        reads: [id],
        writes: [],
        egress: [],
        secrets: [],
        subprocesses: false,
        sideEffects: []
      },
      data: {
        classification: 'synthetic',
        ownerScope: id === 'health.weight.daily-observations' ? 'account' : 'workspace',
        provenance: 'phase-1-page-spec-catalog',
        retention: 'ephemeral',
        freshness: 'on-request'
      },
      runtime: { timeoutMs: 1000, memoryMb: 16, cpuMs: 1000, requestBudget: 1, idempotency: 'pure' },
      verification: baseVerification,
      governance: baseGovernance
    });
  });
}

export function uiDescriptors(): LegoDescriptor[] {
  return Object.entries(componentCatalog).map(([catalogId]) => {
    const { id, version } = splitCatalogId(catalogId);
    const ports = uiPorts[id] ?? { input: null, output: { name: 'rendered', unit: 'text', semantics: 'rendered component' } };
    return descriptorSchema.parse({
      identity: { id, kind: 'ui', version, owner: 'platform.ui', artifactDigest: null },
      interfaces: {
        inputs: ports.input
          ? [{ name: ports.input.name, schema: `${id}.Input.v1`, unit: ports.input.unit, semantics: ports.input.semantics }]
          : [],
        outputs: [{ name: ports.output.name, schema: `${id}.Output.v1`, unit: ports.output.unit, semantics: ports.output.semantics }],
        semanticsVersion: '1.0.0',
        dependencies: []
      },
      effects: {
        reads: [],
        writes: [],
        egress: [],
        secrets: [],
        subprocesses: false,
        sideEffects: []
      },
      data: {
        classification: 'synthetic',
        ownerScope: 'none',
        provenance: 'phase-1-page-spec-catalog',
        retention: 'ephemeral',
        freshness: 'on-request'
      },
      runtime: { timeoutMs: 100, memoryMb: 8, cpuMs: 100, requestBudget: 1, idempotency: 'pure' },
      ui: {
        rendererContract: `${id}.v1`,
        fieldTypes: uiFieldTypes[id] ?? ['string'],
        events: uiEvents[id] ?? [],
        responsive: { mobile: 375, desktop: 1440 },
        accessibility: ['visible-heading', 'text-alternative'],
        protectedAreaAccess: false
      },
      verification: {
        ...baseVerification,
        protectedSuites: ['descriptor-catalog', 'ui-schema', 'ui-security'],
        negativeCases: ['script-injection', 'endpoint-authority', 'protected-shell-overlap']
      },
      governance: baseGovernance
    });
  });
}

export function actionDescriptors(): LegoDescriptor[] {
  return Object.entries(actionCatalog).map(([catalogId, entry]) => {
    const { id, version } = splitCatalogId(catalogId);
    const binding = actionBindings[id];
    if (!binding) throw new Error(`missing action binding for ${id}`);
    return descriptorSchema.parse({
      identity: { id, kind: 'action', version, owner: 'health.action', artifactDigest: null },
      interfaces: {
        inputs: [
          {
            name: 'command',
            schema: binding.inputSchema,
            unit: null,
            semantics: entry.description
          }
        ],
        outputs: [
          {
            name: 'result',
            schema: binding.outputSchema,
            unit: null,
            semantics: 'owner-scoped action result'
          }
        ],
        semanticsVersion: '1.0.0',
        dependencies: []
      },
      effects: {
        reads: [],
        writes: binding.writes,
        egress: [],
        secrets: [],
        subprocesses: false,
        sideEffects: ['owner-scoped write']
      },
      data: {
        classification: 'synthetic',
        ownerScope: 'workspace',
        provenance: 'phase-1-page-spec-catalog',
        retention: 'persistent',
        freshness: 'on-request'
      },
      runtime: { timeoutMs: 1000, memoryMb: 16, cpuMs: 1000, requestBudget: 1, idempotency: 'idempotent' },
      action: {
        capability: binding.capability,
        inputSchema: binding.inputSchema,
        outputSchema: binding.outputSchema,
        effect: binding.effect
      },
      verification: {
        ...baseVerification,
        protectedSuites: ['descriptor-catalog', 'action-binding'],
        negativeCases: ['missing-capability', 'cross-workspace-write'],
        reconciliation: ['capability-binding-digest']
      },
      governance: baseGovernance
    });
  });
}

export function descriptorCatalog(): LegoDescriptor[] {
  return [...dataDescriptors(), ...uiDescriptors(), ...actionDescriptors()];
}

export function descriptorInventory(capabilities: readonly string[]): {
  version: string;
  descriptors: LegoDescriptor[];
  errors: string[];
  refs: string[];
} {
  const descriptors = descriptorCatalog();
  const errors = validateDescriptorSet(descriptors, capabilities);
  return {
    version: 'descriptor-catalog@1',
    descriptors,
    errors,
    refs: descriptors.map((descriptor) => descriptorRef(descriptor))
  };
}
