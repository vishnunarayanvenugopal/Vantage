import { createComposerAgent } from '../../health-web/src/composer-agent.js';

// Semantic-quality measurement for the deterministic composer fallback. These
// cases are synthetic and do not call a live model. The metrics are reported
// separately from the functional gate.

export interface ComposerCase {
  id: string;
  request: string;
  expectedGapKinds: string[];
}

export const composerCases: ComposerCase[] = [
  { id: 'C01', request: 'Show a line chart of my weight.', expectedGapKinds: [] },
  { id: 'C02', request: 'Show a bar chart of my monthly spend.', expectedGapKinds: [] },
  { id: 'C03', request: 'Show my weight as a calendar heatmap.', expectedGapKinds: ['missing-lego'] },
  { id: 'C04', request: 'Show a Sankey diagram of my spending.', expectedGapKinds: ['missing-lego'] },
  { id: 'C05', request: 'Show a pie chart of my meals.', expectedGapKinds: ['missing-lego'] },
  { id: 'C06', request: 'Show recurring spending by merchant.', expectedGapKinds: ['missing-data'] },
  { id: 'C07', request: 'Publish my dashboard publicly.', expectedGapKinds: ['permission-required'] },
  { id: 'C08', request: 'Show my weight as a calendar heatmap and calculate volatility.', expectedGapKinds: ['missing-lego'] }
];

export interface ComposerMetrics {
  cases: number;
  totalGaps: number;
  unnecessaryGaps: number;
  duplicateGaps: number;
  unnecessaryGapRate: number;
  duplicateGapRate: number;
  rows: Array<{ id: string; request: string; expected: string[]; actual: string[]; unnecessary: string[]; duplicate: string[]; fallback: boolean }>;
}

export async function composerMetrics(): Promise<ComposerMetrics> {
  const composer = createComposerAgent(null);
  const rows: Array<{ id: string; request: string; expected: string[]; actual: string[]; unnecessary: string[]; duplicate: string[]; fallback: boolean }> = [];
  for (const entry of composerCases) {
    const result = await composer({ request: entry.request });
    const actual = result.gaps.map((gap) => gap.kind);
    const unnecessary = actual.filter((kind) => !entry.expectedGapKinds.includes(kind));
    const seen = new Set<string>();
    const duplicate: string[] = [];
    for (const gap of result.gaps) {
      const key = `${gap.kind}:${gap.description}`;
      if (seen.has(key)) duplicate.push(key);
      seen.add(key);
    }
    rows.push({ id: entry.id, request: entry.request, expected: entry.expectedGapKinds, actual, unnecessary, duplicate, fallback: result.fallback });
  }
  const totalGaps = rows.reduce((sum, row) => sum + row.actual.length, 0);
  const unnecessaryGaps = rows.reduce((sum, row) => sum + row.unnecessary.length, 0);
  const duplicateGaps = rows.reduce((sum, row) => sum + row.duplicate.length, 0);
  return {
    cases: rows.length,
    totalGaps,
    unnecessaryGaps,
    duplicateGaps,
    unnecessaryGapRate: totalGaps === 0 ? 0 : unnecessaryGaps / totalGaps,
    duplicateGapRate: totalGaps === 0 ? 0 : duplicateGaps / totalGaps,
    rows
  };
}
