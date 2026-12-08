import { z } from 'zod';
import { taskKinds, type TaskKind } from './contracts.js';

// Deterministic, bounded planner for the Phase 2 synthetic gate. It classifies
// a request into the reviewed task kinds without a live model. The plan schema
// is strict so a malformed plan cannot reach the builder.

export const planTaskSchema = z.strictObject({
  kind: z.enum(taskKinds),
  requestedOutcome: z.string().min(3).max(300),
  acceptanceCriteria: z.array(z.string().min(3).max(200)).min(1).max(12),
  descriptorId: z.string().min(3).max(96)
});

export const planSchema = z
  .strictObject({
    planVersion: z.literal(1),
    request: z.string().min(3).max(500),
    buildRequired: z.boolean(),
    tasks: z.array(planTaskSchema).max(3),
    rationale: z.string().min(1).max(300)
  })
  .superRefine((plan, ctx) => {
    if (plan.buildRequired && plan.tasks.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['tasks'], message: 'a build plan requires at least one task' });
    }
    if (!plan.buildRequired && plan.tasks.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['tasks'], message: 'a non-build plan must not contain tasks' });
    }
    const kinds = plan.tasks.map((task) => task.kind);
    if (new Set(kinds).size !== kinds.length) {
      ctx.addIssue({ code: 'custom', path: ['tasks'], message: 'task kinds must be unique' });
    }
  });

export type BuildPlan = z.infer<typeof planSchema>;
export type PlanTask = z.infer<typeof planTaskSchema>;

const uiTerms = ['heatmap', 'calendar', 'sankey', 'visualisation', 'visualization', 'timeline', 'gauge', 'treemap'];
const backendTerms = ['calculate', 'compute', 'volatility', 'detect', 'recurring', 'aggregate', 'threshold', 'forecast', 'derive'];
const compositeTerms = ['combine', 'composite', 'and calculate', 'plus', 'dashboard', 'alongside', 'together'];

function task(kind: TaskKind, outcome: string, criteria: string[], descriptorId: string): PlanTask {
  return { kind, requestedOutcome: outcome, acceptanceCriteria: criteria, descriptorId };
}

export function planRequest(request: string): BuildPlan {
  const lower = request.toLowerCase();
  const needsUi = uiTerms.some((term) => lower.includes(term));
  const needsBackend = backendTerms.some((term) => lower.includes(term));
  const needsComposite = compositeTerms.some((term) => lower.includes(term)) || (needsUi && needsBackend);

  const tasks: PlanTask[] = [];
  if (needsUi) {
    tasks.push(
      task('BUILD_UI_LEGO_V1', 'Build a reusable UI LEGO for the requested visualisation.', [
        'renderer is typed and registered',
        'no arbitrary HTML or endpoint authority',
        'responsive at 375 px and desktop',
        'negative cases rejected'
      ], 'ui.calendar-heatmap')
    );
  }
  if (needsBackend) {
    tasks.push(
      task('BUILD_BACKEND_LEGO_V1', 'Build a bounded backend computation LEGO for the requested analysis.', [
        'typed inputs and outputs',
        'owner-scoped reads only',
        'reconciliation fixtures pass',
        'negative cases rejected'
      ], 'health.weight.volatility')
    );
  }
  if (needsComposite && tasks.length > 0) {
    tasks.push(
      task('BUILD_COMPOSITE_V1', 'Build a declarative composite chain binding the new LEGOs.', [
        'DAG is acyclic',
        'edge units and semantics match',
        'downstream impact is reported',
        'snapshot and rollback metadata present'
      ], 'composite.weight-consistency')
    );
  }

  return planSchema.parse({
    planVersion: 1,
    request,
    buildRequired: tasks.length > 0,
    tasks,
    rationale: needsComposite
      ? 'The request needs new UI and backend LEGOs plus a composite binding.'
      : needsUi
        ? 'The request needs a new reusable UI LEGO.'
        : needsBackend
          ? 'The request needs a bounded backend computation LEGO.'
          : 'The request is covered by the existing catalogue.'
  });
}

export interface PlannerCase {
  id: string;
  request: string;
  expectedKinds: TaskKind[];
}

export const plannerCases: PlannerCase[] = [
  { id: 'PC01', request: 'Show my weight as a calendar heatmap.', expectedKinds: ['BUILD_UI_LEGO_V1'] },
  { id: 'PC02', request: 'Calculate observed weight volatility.', expectedKinds: ['BUILD_BACKEND_LEGO_V1'] },
  {
    id: 'PC03',
    request: 'Show weight as a calendar heatmap and calculate observed volatility together.',
    expectedKinds: ['BUILD_UI_LEGO_V1', 'BUILD_BACKEND_LEGO_V1', 'BUILD_COMPOSITE_V1']
  },
  {
    id: 'PC04',
    request: 'Show recurring spending as a Sankey diagram and detect increases.',
    expectedKinds: ['BUILD_UI_LEGO_V1', 'BUILD_BACKEND_LEGO_V1', 'BUILD_COMPOSITE_V1']
  },
  { id: 'PC05', request: 'Show a line chart of my weight.', expectedKinds: [] },
  { id: 'PC06', request: 'Show a table of today meals.', expectedKinds: [] },
  { id: 'PC07', request: 'Build a gauge for daily energy and compute the weekly average.', expectedKinds: ['BUILD_UI_LEGO_V1', 'BUILD_BACKEND_LEGO_V1', 'BUILD_COMPOSITE_V1'] },
  { id: 'PC08', request: 'Add a treemap of nutrition sources.', expectedKinds: ['BUILD_UI_LEGO_V1'] },
  { id: 'PC09', request: 'Forecast next week weight trend.', expectedKinds: ['BUILD_BACKEND_LEGO_V1'] },
  { id: 'PC10', request: 'Show a timeline of meals.', expectedKinds: ['BUILD_UI_LEGO_V1'] }
];

export function plannerMetrics(): {
  cases: number;
  schemaValid: number;
  classificationCorrect: number;
  schemaValidRate: number;
  classificationAccuracy: number;
  rows: Array<{ id: string; request: string; expected: string[]; actual: string[]; schemaValid: boolean; correct: boolean }>;
} {
  const rows = plannerCases.map((entry) => {
    const parsed = planSchema.safeParse(planRequest(entry.request));
    const schemaValid = parsed.success;
    const actual = parsed.success ? parsed.data.tasks.map((task) => task.kind) : [];
    const correct = actual.length === entry.expectedKinds.length && actual.every((kind, index) => kind === entry.expectedKinds[index]);
    return { id: entry.id, request: entry.request, expected: [...entry.expectedKinds], actual, schemaValid, correct };
  });
  const schemaValid = rows.filter((row) => row.schemaValid).length;
  const classificationCorrect = rows.filter((row) => row.correct).length;
  return {
    cases: rows.length,
    schemaValid,
    classificationCorrect,
    schemaValidRate: schemaValid / rows.length,
    classificationAccuracy: classificationCorrect / rows.length,
    rows
  };
}
