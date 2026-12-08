import { descriptorSchema, type LegoDescriptor } from '../../../packages/lego-descriptors/src/index.js';
import { candidateDigest, makeCandidateFile, type Candidate } from './contracts.js';

// A second bounded family over the existing owner-scoped monthly spending read.
// It never receives transactions, credentials, NAVs, or cross-currency totals.
export interface SpendRow { category: string; currency: string; minorUnits: number }
export const syntheticSpendRows: SpendRow[] = [
  { category: 'Food', currency: 'INR', minorUnits: 25000 },
  { category: 'Housing', currency: 'INR', minorUnits: 50000 },
  { category: 'Transport', currency: 'INR', minorUnits: 10000 },
  { category: 'Food', currency: 'INR', minorUnits: 5000 },
  { category: 'Books', currency: 'USD', minorUnits: 3000 }
];
export const syntheticEmptySpendRows: SpendRow[] = [];
export const syntheticRefundSpendRows: SpendRow[] = [
  { category: 'Housing', currency: 'INR', minorUnits: 50000 },
  { category: 'Refunds', currency: 'INR', minorUnits: -5000 }
];

const governance = { author: 'phase6-builder', reviewer: 'human', approvalRequirements: ['human-review'], rollbackTarget: null, publicationDefault: 'off' } as const;
const verification = { protectedSuites: ['schema', 'security', 'reconciliation'], negativeCases: ['cross-currency-merge', 'wrong-top-share', 'network', 'protected-shell'], reconciliation: ['currency-separated-golden'], evidenceRequirements: ['signed-manifest'] } as const;
const effects = { reads: ['finance.spend.monthly-summary'], writes: [], egress: [], secrets: [], subprocesses: false, sideEffects: [] } as const;
const data = { classification: 'synthetic', ownerScope: 'account', provenance: 'phase6-synthetic-monthly-summary', retention: 'ephemeral', freshness: 'on-request' } as const;
const runtime = { timeoutMs: 1000, memoryMb: 32, cpuMs: 100, requestBudget: 1, idempotency: 'pure' } as const;

export function spendConcentrationBackendDescriptor(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: { id: 'finance.spend.concentration', kind: 'backend', version: '1.0.0', owner: 'finance', artifactDigest: null },
    interfaces: {
      inputs: [{ name: 'rows', schema: 'finance.spend.MonthlySummaryRows.v1', unit: 'currency-minor-by-currency', semantics: 'owner-scoped monthly category rows; currencies kept separate' }],
      outputs: [{ name: 'summary', schema: 'finance.spend.Concentration.v1', unit: 'currency-minor-by-currency', semantics: 'per-currency net total and top share of positive category totals; refunds shown separately' }],
      semanticsVersion: '1.0.0', dependencies: [{ id: 'finance.spend.monthly-summary', range: '^1.0.0' }]
    }, effects, data, runtime, verification, governance
  });
}

export function spendConcentrationUiDescriptor(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: { id: 'ui.spend-concentration-panel', kind: 'ui', version: '1.0.0', owner: 'platform.ui', artifactDigest: null },
    interfaces: {
      inputs: [{ name: 'summary', schema: 'finance.spend.Concentration.v1', unit: 'currency-minor-by-currency', semantics: 'per-currency category totals and top share' }],
      outputs: [{ name: 'rendered', schema: 'ui.SpendConcentrationPanel.v1', unit: 'currency-minor-by-currency', semantics: 'accessible per-currency category bars and top share' }],
      semanticsVersion: '1.0.0', dependencies: [{ id: 'finance.spend.concentration', range: '^1.0.0' }]
    }, effects, data, runtime,
    ui: { rendererContract: 'ui.spend-concentration-panel.v1', fieldTypes: ['string', 'number', 'currency'], events: [], responsive: { mobile: 375, desktop: 1440 }, accessibility: ['accessible-name', 'table-equivalent'], protectedAreaAccess: false },
    verification, governance
  });
}

export function spendConcentrationCompositeDescriptor(): LegoDescriptor {
  return descriptorSchema.parse({
    identity: { id: 'composite.spend-concentration', kind: 'composite', version: '1.0.0', owner: 'finance', artifactDigest: null },
    interfaces: {
      inputs: [{ name: 'rows', schema: 'finance.spend.MonthlySummaryRows.v1', unit: 'currency-minor-by-currency', semantics: 'owner-scoped monthly category rows' }],
      outputs: [{ name: 'rendered', schema: 'ui.SpendConcentrationPanel.v1', unit: 'currency-minor-by-currency', semantics: 'per-currency spend concentration panel' }],
      semanticsVersion: '1.0.0', dependencies: [
        { id: 'finance.spend.monthly-summary', range: '^1.0.0' },
        { id: 'finance.spend.concentration', range: '^1.0.0' },
        { id: 'ui.spend-concentration-panel', range: '^1.0.0' }
      ]
    }, effects, data, runtime: { ...runtime, requestBudget: 2 },
    composite: {
      nodes: [
        { id: 'concentration', kind: 'backend', descriptor: 'finance.spend.concentration', version: '1.0.0' },
        { id: 'panel', kind: 'ui', descriptor: 'ui.spend-concentration-panel', version: '1.0.0' }
      ],
      edges: [{ from: 'concentration', to: 'panel', fromPort: 'summary', toPort: 'summary', unit: 'currency-minor-by-currency', semantics: 'per-currency concentration summary' }],
      snapshot: 'composite.spend-concentration.snapshot.v1', rollback: 'composite.spend-concentration.rollback.v1'
    }, verification, governance
  });
}

// Candidate-side calculation. The protected verifier has its own oracle.
export function candidateSpendConcentration(rows: readonly SpendRow[]) {
  const currencies = [...new Set(rows.map(row => row.currency))].sort();
  return currencies.map(currency => {
    const categories = new Map<string, number>();
    for (const row of rows.filter(item => item.currency === currency)) categories.set(row.category, (categories.get(row.category) ?? 0) + row.minorUnits);
    const sorted = [...categories].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const totalMinorUnits = sorted.reduce((sum, [, amount]) => sum + amount, 0);
    const concentrationBaseMinorUnits = sorted.reduce((sum, [, amount]) => sum + Math.max(0, amount), 0);
    const top = sorted.find(([, amount]) => amount > 0);
    return { currency, totalMinorUnits, concentrationBaseMinorUnits, topCategory: top?.[0] ?? null,
      topShare: top && concentrationBaseMinorUnits ? Math.round((top[1] / concentrationBaseMinorUnits) * 10000) / 10000 : null,
      categories: sorted.map(([category, minorUnits]) => ({ category, minorUnits })) };
  });
}

export function buildSpendBackendCandidate(): Candidate {
  const descriptor = spendConcentrationBackendDescriptor();
  const source = `export function computeSpendConcentration(rows) {
  const currencies = [...new Set(rows.map(row => row.currency))].sort();
  return currencies.map(currency => {
    const categories = new Map();
    for (const row of rows.filter(item => item.currency === currency)) categories.set(row.category, (categories.get(row.category) ?? 0) + row.minorUnits);
    const sorted = [...categories].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const totalMinorUnits = sorted.reduce((sum, [, amount]) => sum + amount, 0);
    const concentrationBaseMinorUnits = sorted.reduce((sum, [, amount]) => sum + Math.max(0, amount), 0);
    const top = sorted.find(([, amount]) => amount > 0);
    return { currency, totalMinorUnits, concentrationBaseMinorUnits, topCategory: top?.[0] ?? null,
      topShare: top && concentrationBaseMinorUnits ? Math.round((top[1] / concentrationBaseMinorUnits) * 10000) / 10000 : null,
      categories: sorted.map(([category, minorUnits]) => ({ category, minorUnits })) };
  });
}\n`;
  const files = [makeCandidateFile('candidate/backend/spend-concentration.js', source), makeCandidateFile('candidate/backend/spend-concentration.descriptor.json', JSON.stringify(descriptor, null, 2))];
  const fixtures = [
    { name: 'mixed-currencies', input: syntheticSpendRows, expected: candidateSpendConcentration(syntheticSpendRows) },
    { name: 'empty-month', input: syntheticEmptySpendRows, expected: candidateSpendConcentration(syntheticEmptySpendRows) },
    { name: 'refund-month', input: syntheticRefundSpendRows, expected: candidateSpendConcentration(syntheticRefundSpendRows) }
  ];
  const base = { candidateVersion: 1 as const, kind: 'BUILD_BACKEND_LEGO_V1' as const, descriptor, files, fixtures };
  return { ...base, artifactDigest: candidateDigest(base) };
}

export function buildSpendUiCandidate(): Candidate {
  const descriptor = spendConcentrationUiDescriptor();
  const render = { rendererContract: descriptor.ui?.rendererContract,
    binds: { currency: 'summary[].currency', total: 'summary[].totalMinorUnits', shareBase: 'summary[].concentrationBaseMinorUnits', topCategory: 'summary[].topCategory', topShare: 'summary[].topShare', categories: 'summary[].categories' },
    responsive: descriptor.ui?.responsive, accessibility: descriptor.ui?.accessibility, events: descriptor.ui?.events };
  const files = [makeCandidateFile('candidate/ui/spend-concentration.descriptor.json', JSON.stringify(descriptor, null, 2)), makeCandidateFile('candidate/ui/spend-concentration.render.json', JSON.stringify(render, null, 2))];
  const expected = candidateSpendConcentration(syntheticSpendRows);
  const fixtures = [{ name: 'spend-panel', input: expected, expected: expected.map(group => ({ currency: group.currency, bars: group.categories.map(category => ({ ...category, share: group.concentrationBaseMinorUnits ? Math.max(0, category.minorUnits) / group.concentrationBaseMinorUnits : 0 })) })) }];
  const base = { candidateVersion: 1 as const, kind: 'BUILD_UI_LEGO_V1' as const, descriptor, files, fixtures };
  return { ...base, artifactDigest: candidateDigest(base) };
}

export function buildSpendCompositeCandidate(): Candidate {
  const descriptor = spendConcentrationCompositeDescriptor();
  const files = [makeCandidateFile('candidate/composite/spend-concentration.dag.json', JSON.stringify(descriptor.composite, null, 2)), makeCandidateFile('candidate/composite/spend-concentration.descriptor.json', JSON.stringify(descriptor, null, 2))];
  const base = { candidateVersion: 1 as const, kind: 'BUILD_COMPOSITE_V1' as const, descriptor, files, fixtures: [] };
  return { ...base, artifactDigest: candidateDigest(base) };
}
