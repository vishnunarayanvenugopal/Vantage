import { z } from 'zod';
import { unavailableFeatures } from './features.js';
import { protectedShellIntent, viewSchema, type View } from './views.js';

export const adaptiveCatalogVersion = 'adaptive-catalog@1';

// The planner sees descriptions and synthetic examples. Actual records stay
// behind the authenticated, capability-routed view-data endpoint.
export const adaptiveCatalog = {
  weight7: {
    id: 'health.weight.rolling-average@1',
    description: 'Seven plotted dates of the observed seven-day rolling average',
    fields: ['localDate', 'averageKg', 'observedDays'], units: ['kg'],
    timeSemantics: 'Seven local calendar dates ending on the selected date',
    example: { localDate: '2026-11-19', averageKg: 82.5, observedDays: 3 },
    components: ['display', 'trend'], requiresFeature: 'trend-chart@1'
  },
  spend: {
    id: 'finance.spend.monthly-summary@1',
    description: 'Net recorded monthly spending and categories grouped by currency',
    fields: ['month', 'currency', 'category', 'minorUnits', 'share'], units: ['currency minor units'],
    timeSemantics: 'One complete local calendar month',
    example: { month: '2026-11', currency: 'INR', category: 'Food', minorUnits: 25000 },
    components: ['display'], requiresFeature: null
  }
} as const;

const description = z.string().trim().min(1).max(240);
export const adaptiveGapSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('missing-capability'), id: z.string().regex(/^[a-z][a-z0-9.-]+@\d+$/),
    description, inputs: z.array(z.enum(['weight7', 'spend'])).min(1).max(2),
    acceptance: z.array(description).min(1).max(5)
  }),
  z.strictObject({ kind: z.literal('missing-data'), description }),
  z.strictObject({ kind: z.literal('permission-required'), description })
]);
export type AdaptiveGap = z.infer<typeof adaptiveGapSchema>;
const proposalSchema = z.strictObject({ layoutNow: viewSchema.nullable(), gaps: z.array(adaptiveGapSchema).max(5) })
  .refine(value => value.layoutNow !== null || value.gaps.length > 0, 'An empty response needs an explanation');

export function eligibleAdaptiveCatalog(enabledFeatures: string[]) {
  return Object.fromEntries(Object.entries(adaptiveCatalog).filter(([, item]) =>
    item.requiresFeature === null || enabledFeatures.includes(item.requiresFeature)));
}

export function classifyAdaptiveGaps(request: string): AdaptiveGap[] {
  const gaps: AdaptiveGap[] = [];
  if (/\b(compact|small|mini)\b.*\b(category|spend)/i.test(request) || /\b(category|spend)\b.*\b(bar chart|compact card)/i.test(request)) {
    gaps.push({ kind: 'missing-capability', id: 'finance.spend.category-bars@1',
      description: 'Add a reusable compact spending-by-category bar card', inputs: ['spend'], acceptance: [
        'Display each supplied currency separately.',
        'Reconcile category amounts against the monthly net recorded spend.',
        'Keep the month and currency visible at 375 px.'
      ] });
  }
  if (/\b(subscription|recurring|merchant)\b/i.test(request))
    gaps.push({ kind: 'missing-data', description: 'Recurring and merchant identifiers are not present in the eligible monthly summary.' });
  if (/\b(sync|publish|share publicly)\b/i.test(request))
    gaps.push({ kind: 'permission-required', description: 'External publication or synchronization requires a separately reviewed permission.' });
  return gaps;
}

export function validateAdaptiveProposal(input: unknown, enabledFeatures: string[]) {
  const proposal = proposalSchema.parse(input);
  const layout = proposal.layoutNow;
  if (layout) {
    if (unavailableFeatures(layout, enabledFeatures).length)
      throw new Error('The immediate dashboard references a disabled component.');
    const eligible = eligibleAdaptiveCatalog(enabledFeatures);
    if (!layout.widgets.length || layout.widgets.some(widget => !Object.hasOwn(eligible, widget.metric)))
      throw new Error('The immediate dashboard can only use eligible catalog read models.');
    if (layout.schemaVersion !== 2) throw new Error('The adaptive dashboard requires a component layout.');
    if (layout.nodes.some(node => !['section', 'row', 'column', 'heading', 'text', 'display', 'trend'].includes(node.type)))
      throw new Error('The immediate dashboard can only use read-only components.');
  }
  return { layoutNow: layout,
    buildProposals: proposal.gaps.filter(gap => gap.kind === 'missing-capability'),
    blockers: proposal.gaps.filter(gap => gap.kind !== 'missing-capability') };
}

export function adaptiveProposalFor(request: string, layout: View | null, enabledFeatures: string[]) {
  if (protectedShellIntent.test(request)) return { status: 'clarify' as const,
    message: 'The app identity, session and Sign out controls are protected platform areas.' };
  const gaps = classifyAdaptiveGaps(request);
  if (!layout) return { status: 'clarify' as const,
    message: gaps[0]?.description ?? 'No eligible layout is available for this request.', gaps };
  if (layout.schemaVersion !== 2) return { status: 'clarify' as const,
    message: 'Adaptive Studio currently supports the weekly weight and calendar-month spending composition.', gaps };
  const eligible = eligibleAdaptiveCatalog(enabledFeatures);
  const unavailable = layout.widgets.filter(widget => !Object.hasOwn(eligible, widget.metric)).map(widget => widget.metric);
  if (unavailable.length) return { status: 'clarify' as const,
    message: `This account has not enabled the required ${[...new Set(unavailable)].join(', ')} data LEGO.`,
    gaps: [...gaps, { kind: 'permission-required' as const, description: 'Enable the required account feature before composing this view.' }] };
  return { status: 'preview' as const, proposal: validateAdaptiveProposal({ layoutNow: layout, gaps }, enabledFeatures) };
}
