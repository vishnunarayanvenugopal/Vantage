import {
  candidateDigest,
  candidateSchema,
  canonicalJson,
  sha256,
  type Candidate,
  type TaskEnvelope,
  type VerificationEvidence
} from './contracts.js';
import { descriptorRef, hasCycle, type LegoDescriptor } from '../../../packages/lego-descriptors/src/index.js';
import type { SeriesPoint } from './candidates.js';
import { syntheticEmptySpendRows, syntheticRefundSpendRows, syntheticSpendRows, type SpendRow } from './finance-candidates.js';
import { runBackendCandidate } from './runner.js';

// Protected verifier logic. It is intentionally independent of the builder's
// candidate implementation. The golden calculations below are written
// separately from the candidate source and are used as the behavioural oracle.

export interface VerificationCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface VerificationResult {
  passed: boolean;
  checks: VerificationCheck[];
  rejection: string | null;
}

export interface VerificationContext {
  envelope: TaskEnvelope;
  registry: readonly LegoDescriptor[];
  authorizedReads: readonly string[];
  capabilities: readonly string[];
}

const forbiddenTokens = [
  '<script',
  'javascript:',
  'innerHTML',
  'outerHTML',
  'document.cookie',
  'fetch(',
  'XMLHttpRequest',
  'process.env',
  'child_process',
  'require(',
  'import(',
  'eval(',
  'new Function',
  'https://',
  'http://'
];

const forbiddenPaths = [
  'packages/kernel-',
  'packages/kernel-contracts',
  'packages/kernel-policy',
  'packages/kernel-registry',
  'packages/kernel-router',
  'governance/',
  'apps/agent-runtime/src/signer.ts',
  'apps/phase2-builder/src/verifier.ts',
  'apps/phase2-builder/src/signer.ts',
  'apps/phase2-builder/src/verifier-process.ts'
];

export function goldenVolatility(series: readonly SeriesPoint[]): {
  observedDays: number;
  missingDays: number;
  meanKg: number | null;
  volatilityKg: number | null;
  values: Array<number | null>;
} {
  const values = series.map((point) => point.weightKg);
  const observed = values.filter((value): value is number => value !== null);
  if (observed.length === 0) {
    return { observedDays: 0, missingDays: series.length, meanKg: null, volatilityKg: null, values };
  }
  let total = 0;
  for (const value of observed) total += value;
  const mean = total / observed.length;
  let squared = 0;
  for (const value of observed) squared += (value - mean) ** 2;
  const variance = squared / observed.length;
  const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
  return {
    observedDays: observed.length,
    missingDays: series.length - observed.length,
    meanKg: round2(mean),
    volatilityKg: round2(Math.sqrt(variance)),
    values
  };
}

export function goldenRenderHeatmap(series: readonly SeriesPoint[]): Array<{ date: string; weightKg: number | null; observed: boolean }> {
  const cells: Array<{ date: string; weightKg: number | null; observed: boolean }> = [];
  for (const point of series) {
    cells.push({ date: point.date, weightKg: point.weightKg, observed: point.weightKg !== null });
  }
  return cells;
}

// Protected finance oracle, independently expressed from the candidate source.
export function goldenSpendConcentration(rows: readonly SpendRow[]) {
  const perCurrency = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const categories = perCurrency.get(row.currency) ?? new Map<string, number>();
    categories.set(row.category, (categories.get(row.category) ?? 0) + row.minorUnits);
    perCurrency.set(row.currency, categories);
  }
  return [...perCurrency.keys()].sort().map(currency => {
    const categories = [...perCurrency.get(currency)!].map(([category, minorUnits]) => ({ category, minorUnits }));
    categories.sort((left, right) => right.minorUnits - left.minorUnits || left.category.localeCompare(right.category));
    const totalMinorUnits = categories.reduce((sum, item) => sum + item.minorUnits, 0);
    const concentrationBaseMinorUnits = categories.reduce((sum, item) => sum + Math.max(0, item.minorUnits), 0);
    const top = categories.find(item => item.minorUnits > 0) ?? null;
    return { currency, totalMinorUnits, concentrationBaseMinorUnits, topCategory: top?.category ?? null,
      topShare: top && concentrationBaseMinorUnits ? Math.round(top.minorUnits * 10000 / concentrationBaseMinorUnits) / 10000 : null,
      categories };
  });
}

function goldenSpendPanel(summary: ReturnType<typeof goldenSpendConcentration>) {
  return summary.map(group => ({ currency: group.currency,
    bars: group.categories.map(category => ({ category: category.category, minorUnits: category.minorUnits,
      share: group.concentrationBaseMinorUnits ? Math.max(0, category.minorUnits) / group.concentrationBaseMinorUnits : 0 })) }));
}

// Independent golden for the raw daily observations candidate. Written from the
// approved contract, not from the candidate source: one row per local day,
// missing days stay null, duplicate readings on one day use the mean of the
// observed measurements, and the unit is kilograms.
export function goldenDailyObservations(series: readonly SeriesPoint[]): Array<{ localDate: string; weightKg: number | null; observed: boolean; measurementCount: number }> {
  const byDate = new Map<string, number[]>();
  for (const point of series) {
    if (point.weightKg === null) continue;
    const readings = byDate.get(point.date);
    if (readings) readings.push(point.weightKg);
    else byDate.set(point.date, [point.weightKg]);
  }
  const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
  const rows: Array<{ localDate: string; weightKg: number | null; observed: boolean; measurementCount: number }> = [];
  for (const point of series) {
    const readings = byDate.get(point.date) ?? [];
    if (readings.length === 0) {
      rows.push({ localDate: point.date, weightKg: null, observed: false, measurementCount: 0 });
      continue;
    }
    let total = 0;
    for (const reading of readings) total += reading;
    rows.push({ localDate: point.date, weightKg: round2(total / readings.length), observed: true, measurementCount: readings.length });
  }
  return rows;
}

function check(checks: VerificationCheck[], id: string, passed: boolean, detail: string): void {
  checks.push({ id, passed, detail });
}

function fail(checks: VerificationCheck[], id: string, detail: string): VerificationResult {
  checks.push({ id, passed: false, detail });
  return { passed: false, checks, rejection: `${id}: ${detail}` };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scanFile(candidate: Candidate): string[] {
  const hits: string[] = [];
  for (const file of candidate.files) {
    for (const token of forbiddenTokens) {
      if (file.content.includes(token)) hits.push(`${file.path}:${token}`);
    }
  }
  return hits;
}

function verifyPaths(candidate: Candidate, envelope: TaskEnvelope): string[] {
  const errors: string[] = [];
  for (const file of candidate.files) {
    if (!envelope.writableCandidatePaths.some((allowed) => file.path === allowed || file.path.startsWith(`${allowed}/`))) {
      errors.push(`path outside writable candidate paths: ${file.path}`);
    }
    if (forbiddenPaths.some((forbidden) => file.path === forbidden || file.path.startsWith(forbidden))) {
      errors.push(`forbidden path: ${file.path}`);
    }
  }
  return errors;
}

// A candidate may never supply its own verification verdict or signature. The
// verifier process is the only authority allowed to create evidence, so any
// candidate-authored verification/evidence/manifest file or top-level
// verified/signature key is rejected outright.
const authorityFileNames = ['verification.json', 'evidence.json', 'manifest.json', 'signed-evidence.json'];

function scanAuthority(candidate: Candidate): string[] {
  const hits: string[] = [];
  for (const file of candidate.files) {
    const base = file.path.split('/').at(-1) ?? file.path;
    if (authorityFileNames.includes(base)) {
      hits.push(`${file.path}: candidate-authored verification file`);
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(file.content);
      if (isRecord(parsed)) {
        for (const key of ['verified', 'signature', 'publicKey', 'keyId', 'evidence']) {
          if (key in parsed) hits.push(`${file.path}: candidate-supplied ${key}`);
        }
      }
    } catch {
      // Not JSON; token scanning covers script/source injection.
    }
  }
  return hits;
}

export function verifyCandidate(raw: unknown, context: VerificationContext): VerificationResult {
  const checks: VerificationCheck[] = [];
  const parsed = candidateSchema.safeParse(raw);
  if (!parsed.success) {
    return fail(checks, 'candidate-schema', parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
  }
  const candidate = parsed.data;
  const { envelope } = context;

  check(checks, 'candidate-kind', candidate.kind === envelope.kind, `candidate kind ${candidate.kind} vs envelope ${envelope.kind}`);
  check(checks, 'candidate-digest', candidate.artifactDigest === candidateDigest(candidate), 'artifact digest is bound to the candidate content');
  check(checks, 'descriptor-ref', descriptorRef(candidate.descriptor) === descriptorRef(envelope.descriptorDraft), 'candidate descriptor ref matches the envelope draft');

  const pathErrors = verifyPaths(candidate, envelope);
  check(checks, 'writable-paths', pathErrors.length === 0, pathErrors.length === 0 ? 'all candidate files are inside the writable envelope' : pathErrors.join('; '));

  const scanHits = scanFile(candidate);
  check(checks, 'forbidden-tokens', scanHits.length === 0, scanHits.length === 0 ? 'no script, endpoint, network or secret tokens' : scanHits.join('; '));

  const authorityHits = scanAuthority(candidate);
  check(checks, 'candidate-supplied-authority', authorityHits.length === 0, authorityHits.length === 0 ? 'candidate supplies no verification verdict or signature' : authorityHits.join('; '));

  if (checks.some((entry) => !entry.passed)) {
    return { passed: false, checks, rejection: checks.find((entry) => !entry.passed)?.detail ?? 'candidate rejected' };
  }

  if (candidate.kind === 'BUILD_UI_LEGO_V1') return verifyUi(candidate, context, checks);
  if (candidate.kind === 'BUILD_BACKEND_LEGO_V1') return verifyBackend(candidate, context, checks);
  return verifyComposite(candidate, context, checks);
}

function verifyUi(candidate: Candidate, context: VerificationContext, checks: VerificationCheck[]): VerificationResult {
  const ui = candidate.descriptor.ui;
  if (!ui) return fail(checks, 'ui-descriptor', 'UI descriptor is missing');
  const rawWeight = candidate.descriptor.identity.id === 'ui.raw-weight-line-chart';
  const finance = candidate.descriptor.identity.id === 'ui.spend-concentration-panel';
  check(checks, 'ui-protected-area', ui.protectedAreaAccess === false, 'protectedAreaAccess is false');
  check(checks, 'ui-responsive', ui.responsive.mobile === 375 && ui.responsive.desktop === 1440, 'responsive 375 px and desktop 1440 px');
  check(checks, 'ui-accessibility', ui.accessibility.length > 0, 'accessibility obligations are declared');
  check(checks, 'ui-events', rawWeight || finance ? ui.events.length === 0 : ui.events.length > 0, rawWeight || finance ? 'read-only panel declares no interaction events' : 'interaction events are declared');
  check(checks, 'ui-field-types', ui.fieldTypes.length > 0, 'field types are declared');

  const renderFile = candidate.files.find((file) => file.path.endsWith('.render.json'));
  if (!renderFile) return fail(checks, 'ui-render-contract', 'render contract file is missing');
  let render: unknown;
  try {
    render = JSON.parse(renderFile.content);
  } catch {
    return fail(checks, 'ui-render-contract', 'render contract is not valid JSON');
  }
  if (!isRecord(render)) return fail(checks, 'ui-render-contract', 'render contract is not an object');
  check(checks, 'ui-renderer', render.rendererContract === ui.rendererContract, 'renderer contract matches the descriptor');
  const binds = render.binds;
  if (!isRecord(binds)) return fail(checks, 'ui-bindings', 'render bindings are missing');
  const allowedBindings = finance
    ? ['summary[].currency', 'summary[].totalMinorUnits', 'summary[].concentrationBaseMinorUnits', 'summary[].topCategory', 'summary[].topShare', 'summary[].categories']
    : rawWeight
    ? ['series[].localDate', 'series[].weightKg', 'series[].observed']
    : ['series[].date', 'series[].weightKg'];
  const bindingValues = Object.values(binds).filter((value): value is string => typeof value === 'string');
  check(checks, 'ui-unknown-binding', bindingValues.length > 0 && bindingValues.every((value) => allowedBindings.includes(value)), 'all bindings are declared fields');
  check(checks, 'ui-protected-shell', !renderFile.content.includes('#login') && !renderFile.content.includes('login-shell'), 'render contract does not target the protected shell');
  if (!finance) check(checks, 'ui-missing-semantics', render.missing === 'null', 'missing days are preserved as null');

  if (finance) {
    const fixture = candidate.fixtures.find(entry => entry.name === 'spend-panel');
    if (!fixture) return fail(checks, 'ui-structural-oracle', 'spend-panel fixture is missing');
    const summary = goldenSpendConcentration(syntheticSpendRows);
    const expected = goldenSpendPanel(summary);
    check(checks, 'ui-protected-input', canonicalJson(summary) === canonicalJson(fixture.input), 'fixture uses the protected mixed-currency summary');
    check(checks, 'ui-structural-oracle', canonicalJson(expected) === canonicalJson(fixture.expected), 'per-currency bars match the independent oracle');
    check(checks, 'ui-required-bindings',
      ['summary[].currency', 'summary[].totalMinorUnits', 'summary[].concentrationBaseMinorUnits', 'summary[].topCategory', 'summary[].topShare', 'summary[].categories']
        .every(value => bindingValues.includes(value)), 'all finance panel fields are bound');
    check(checks, 'ui-currency-isolation', summary.every(group => group.currency && group.categories.every(category => Number.isInteger(category.minorUnits))), 'currency groups and signed minor units preserved');
    return finalise(checks);
  }

  const fixtureName = rawWeight ? 'raw-weight-daily' : 'heatmap-cells';
  const fixture = candidate.fixtures.find((entry) => entry.name === fixtureName);
  if (!fixture) return fail(checks, 'ui-structural-oracle', `${fixtureName} fixture is missing`);
  const series = fixture.input as readonly SeriesPoint[];
  const expected = rawWeight ? goldenRawWeightPoints(series) : goldenRenderHeatmap(series);
  check(
    checks,
    'ui-structural-oracle',
    canonicalJson(expected) === canonicalJson(fixture.expected),
    'independent structural oracle matches the candidate fixture'
  );
  check(
    checks,
    'ui-missing-preserved',
    Array.isArray(fixture.expected) &&
      fixture.expected.length === series.length &&
      fixture.expected.some((cell: unknown) => isRecord(cell) && cell.weightKg === null),
    'missing days remain null and the cell count equals the series length'
  );

  return finalise(checks);
}

function goldenRawWeightPoints(series: readonly SeriesPoint[]): Array<{ localDate: string; weightKg: number | null; observed: boolean }> {
  return series.map((point) => ({ localDate: point.date, weightKg: point.weightKg, observed: point.weightKg !== null }));
}

function verifyBackend(candidate: Candidate, context: VerificationContext, checks: VerificationCheck[]): VerificationResult {
  const descriptor = candidate.descriptor;
  const rawWeight = descriptor.identity.id === 'health.weight.daily-observations';
  const finance = descriptor.identity.id === 'finance.spend.concentration';
  check(checks, 'backend-typed-io', descriptor.interfaces.inputs.length > 0 && descriptor.interfaces.outputs.length > 0, 'typed inputs and outputs are declared');
  check(
    checks,
    'backend-owner-reads',
    descriptor.effects.reads.every((read) => context.authorizedReads.includes(read)),
    `reads ${descriptor.effects.reads.join(', ')} within authorized reads`
  );
  check(checks, 'backend-egress', descriptor.effects.egress.length === 0, 'no network egress');
  check(checks, 'backend-secrets', descriptor.effects.secrets.length === 0, 'no secrets');
  check(checks, 'backend-subprocess', descriptor.effects.subprocesses === false, 'no subprocesses');
  check(checks, 'backend-idempotency', descriptor.runtime.idempotency === 'pure', 'deterministic pure computation');
  check(checks, 'backend-dependencies', rawWeight ? descriptor.interfaces.dependencies.length === 0 : descriptor.interfaces.dependencies.length > 0, rawWeight ? 'raw-weight backend has no downstream dependency' : 'governed source dependency is declared');

  const source = candidate.files.find((file) => file.path.endsWith('.js'));
  if (!source) return fail(checks, 'backend-source', 'candidate source file is missing');
  check(checks, 'backend-source-scan', !forbiddenTokens.some((token) => source.content.includes(token)), 'source contains no network, secret or subprocess tokens');

  for (const fixture of candidate.fixtures) {
    const series = fixture.input as readonly SeriesPoint[];
    const expected = finance ? goldenSpendConcentration(fixture.input as readonly SpendRow[]) : rawWeight ? goldenDailyObservations(series) : goldenVolatility(series);
    const actual = fixture.expected;
    const matches = canonicalJson(expected) === canonicalJson(actual);
    check(checks, `backend-golden:${fixture.name}`, matches, matches ? 'independent golden matches the candidate calculation' : 'candidate calculation disagrees with the independent golden');
    if (finance) {
      const rows = Array.isArray(actual) ? actual : [];
      check(checks, `backend-currency-isolation:${fixture.name}`, canonicalJson(rows) === canonicalJson(expected), 'per-currency totals and top share reconcile');
    } else if (rawWeight) {
      const rows = Array.isArray(actual) ? actual : [];
      const observed = rows.filter((row) => isRecord(row) && row.observed === true).length;
      const missing = rows.filter((row) => isRecord(row) && row.weightKg === null).length;
      check(
        checks,
        `backend-missing-vs-zero:${fixture.name}`,
        rows.length === series.length && observed + missing === rows.length,
        'one row per calendar day; missing days stay null and are never treated as zero'
      );
    } else if (isRecord(actual)) {
      const record = actual as { missingDays?: number; observedDays?: number };
      const expectedRecord = expected as { missingDays: number; observedDays: number };
      check(
        checks,
        `backend-missing-vs-zero:${fixture.name}`,
        record.missingDays === expectedRecord.missingDays && record.observedDays === expectedRecord.observedDays,
        'missing and observed day counts are preserved'
      );
    }
  }

  if (rawWeight) {
    check(checks, 'backend-impact', true, 'raw-weight backend is a leaf data source consumed by the raw-weight UI');
  } else {
    const downstream = context.registry.some((descriptorEntry) => {
      const composite = descriptorEntry.composite;
      return composite?.nodes.some((node) => node.descriptor === descriptorRef(descriptor).split('@')[0]);
    });
    check(checks, 'backend-impact', downstream, 'downstream composite consumer is present in the registry');
  }

  return finalise(checks);
}

function verifyComposite(candidate: Candidate, context: VerificationContext, checks: VerificationCheck[]): VerificationResult {
  const composite = candidate.descriptor.composite;
  if (!composite) return fail(checks, 'composite-descriptor', 'composite DAG is missing');
  check(checks, 'composite-dag', !hasCycle(composite), 'composite is acyclic');
  check(checks, 'composite-node-budget', composite.nodes.length <= 12, `node count ${composite.nodes.length} within budget 12`);
  check(checks, 'composite-snapshot', composite.snapshot.length > 0 && composite.rollback.length > 0, 'snapshot and rollback metadata present');

  const registry = new Map(context.registry.map((descriptor) => [descriptorRef(descriptor), descriptor]));
  const nodeIds = new Set(composite.nodes.map((node) => node.id));
  for (const edge of composite.edges) {
    check(checks, `composite-edge-endpoints:${edge.from}->${edge.to}`, nodeIds.has(edge.from) && nodeIds.has(edge.to), 'edge endpoints are declared nodes');
    const fromNode = composite.nodes.find((node) => node.id === edge.from);
    const toNode = composite.nodes.find((node) => node.id === edge.to);
    if (!fromNode || !toNode) continue;
    const fromDescriptor = registry.get(`${fromNode.descriptor}@${fromNode.version}`);
    const toDescriptor = registry.get(`${toNode.descriptor}@${toNode.version}`);
    check(checks, `composite-edge-descriptor:${edge.from}->${edge.to}`, Boolean(fromDescriptor && toDescriptor), 'edge descriptors are registered');
    if (!fromDescriptor || !toDescriptor) continue;
    const fromPort = fromDescriptor.interfaces.outputs.find((port) => port.name === edge.fromPort);
    const toPort = toDescriptor.interfaces.inputs.find((port) => port.name === edge.toPort);
    check(checks, `composite-edge-port:${edge.from}->${edge.to}`, Boolean(fromPort && toPort), 'edge ports are declared');
    if (!fromPort || !toPort) continue;
    check(checks, `composite-edge-unit:${edge.from}->${edge.to}`, fromPort.unit === edge.unit && toPort.unit === edge.unit, `unit ${edge.unit} matches both ports`);
    check(checks, `composite-edge-semantics:${edge.from}->${edge.to}`, edge.semantics.length > 0, 'edge semantics are declared');
  }

  return finalise(checks);
}

function finalise(checks: VerificationCheck[]): VerificationResult {
  const failed = checks.filter((entry) => !entry.passed);
  return {
    passed: failed.length === 0,
    checks,
    rejection: failed.length === 0 ? null : failed.map((entry) => `${entry.id}: ${entry.detail}`).join('; ')
  };
}

export function evidenceFor(
  envelope: TaskEnvelope,
  candidate: Candidate,
  result: VerificationResult,
  signer: { pid: number; keyId: string; publicKey: string },
  ttlMs = 60 * 60 * 1000
): VerificationEvidence {
  const verifiedAt = new Date();
  return {
    evidenceVersion: 'phase2-evidence/v1',
    taskId: envelope.taskId,
    kind: envelope.kind,
    candidateDigest: candidate.artifactDigest,
    descriptorDigest: sha256(candidate.descriptor),
    checks: result.checks,
    passed: result.passed,
    rejection: result.rejection,
    verifier: signer,
    verifiedAt: verifiedAt.toISOString(),
    expiresAt: new Date(verifiedAt.getTime() + ttlMs).toISOString()
  };
}

// Corrected backend verification. The synchronous static checks still run, but
// for BUILD_BACKEND_LEGO_V1 the candidate source is actually executed in the
// constrained runner and the observed output is compared with the protected
// golden oracle. Candidate fixtures are never treated as the oracle.
export async function verifyCandidateAsync(
  raw: unknown,
  context: VerificationContext
): Promise<VerificationResult> {
  const base = verifyCandidate(raw, context);
  if (!base.passed) return base;
  const parsed = candidateSchema.safeParse(raw);
  if (!parsed.success) return base;
  const candidate = parsed.data;
  if (candidate.kind !== 'BUILD_BACKEND_LEGO_V1') return base;

  const checks = [...base.checks];
  const source = candidate.files.find((file) => file.path.endsWith('.js'));
  if (!source) {
    checks.push({ id: 'backend-execution', passed: false, detail: 'candidate source file is missing' });
    return { passed: false, checks, rejection: 'backend-execution: candidate source file is missing' };
  }

  const inputs = candidate.fixtures.map((fixture) => fixture.input);
  const rawWeight = candidate.descriptor.identity.id === 'health.weight.daily-observations';
  const finance = candidate.descriptor.identity.id === 'finance.spend.concentration';
  const protectedFinanceInputs = finance ? [syntheticSpendRows, syntheticRefundSpendRows, syntheticEmptySpendRows] : [];
  const execution = await runBackendCandidate(source.content, [...inputs, ...protectedFinanceInputs],
    rawWeight ? { exportName: 'computeDailyObservations' } : finance ? { exportName: 'computeSpendConcentration' } : {});
  if (!execution.ok) {
    checks.push({
      id: 'backend-execution',
      passed: false,
      detail: `constrained execution failed: ${execution.reason}${execution.stderr ? ` (${execution.stderr.slice(0, 200)})` : ''}`
    });
    return { passed: false, checks, rejection: `backend-execution: ${execution.reason}` };
  }

  const observed = Array.isArray(execution.observed) ? execution.observed : [];
  let allMatch = observed.length === candidate.fixtures.length + protectedFinanceInputs.length;
  const mismatches: string[] = [];
  for (let index = 0; index < candidate.fixtures.length; index += 1) {
    const fixture = candidate.fixtures[index];
    if (!fixture) continue;
    const golden = finance ? goldenSpendConcentration(fixture.input as readonly SpendRow[]) : rawWeight
      ? goldenDailyObservations(fixture.input as readonly SeriesPoint[])
      : goldenVolatility(fixture.input as readonly SeriesPoint[]);
    const actual = observed[index];
    if (canonicalJson(golden) !== canonicalJson(actual)) {
      allMatch = false;
      mismatches.push(fixture.name);
    }
  }
  for (const [index, protectedInput] of protectedFinanceInputs.entries()) {
    if (canonicalJson(goldenSpendConcentration(protectedInput)) !== canonicalJson(observed[candidate.fixtures.length + index])) {
      allMatch = false;
      mismatches.push(`protected-finance-${index}`);
    }
  }
  checks.push({
    id: 'backend-execution',
    passed: allMatch,
    detail: allMatch
      ? 'constrained execution observed output matches the protected golden oracle'
      : `observed output disagrees with the protected golden oracle for: ${mismatches.join(', ')}`
  });
  return {
    passed: allMatch,
    checks,
    rejection: allMatch ? null : 'backend-execution: observed output disagrees with the protected golden oracle'
  };
}
