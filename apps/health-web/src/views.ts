import { z } from 'zod';
import { timeZone as timeZoneSchema } from '@life-os/health-contracts';

import { checkPage, nodeSchema } from './page-design.js';
import { defaultFinanceMonth, monthOfInstant } from '../../finance/src/clock.js';
import { FINANCE_CLOCK } from '../../finance/src/clock.js';

export const sizes = ['regular', 'large', 'extra-large', 'maximum'] as const;
export const metric = z.enum(['energy', 'protein', 'meals', 'weight7', 'weight28', 'foodLog', 'weightLog', 'spend', 'combined', 'weightMonthly']);
export const groups = ['none', 'nutrition', 'progress', 'journal'] as const;
export const widgetSchema = z.strictObject({
  metric, size: z.enum(sizes), group: z.enum(groups).optional(),
  periodDays: z.union([z.literal(1), z.literal(7)]).optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  months: z.union([z.literal(2), z.literal(3), z.literal(6)]).optional(),
  timeZone: timeZoneSchema.optional(),
  financeFilter: z.enum(['spend', 'excluded', 'portfolio']).optional()
}).refine(widget => !['weight7', 'weight28', 'weightLog'].includes(widget.metric) || widget.periodDays === undefined || widget.periodDays === 1, 'weight windows are fixed by widget type')
  .refine(widget => ['spend', 'combined', 'weightMonthly'].includes(widget.metric) || (widget.month === undefined && widget.months === undefined && widget.timeZone === undefined && widget.financeFilter === undefined), 'finance and comparison settings belong to a spend, combined or weight card');
const legacyView = z.strictObject({
  schemaVersion: z.literal(1),
  widgets: z.array(widgetSchema).min(1).max(7)
}).refine(view => new Set(view.widgets.map(widget => widget.metric)).size === view.widgets.length, 'duplicate metrics');

const designedView = z.strictObject({
  schemaVersion: z.literal(2), widgets: z.array(widgetSchema).max(7), nodes: z.array(nodeSchema).min(1).max(64)
}).superRefine((view, ctx) => {
  const bindings = view.widgets.map(widget => widget.metric);
  const issue = new Set(bindings).size !== bindings.length ? 'Duplicate data binding.' : checkPage(view.nodes, bindings);
  if (issue) ctx.addIssue({ code: 'custom', message: issue });
});
export const viewSchema = z.union([legacyView, designedView]);
export type View = z.infer<typeof viewSchema>;
const healthMetrics = ['energy', 'protein', 'meals', 'weight7', 'weight28', 'foodLog', 'weightLog'] as const;
export const defaultView: View = {
  schemaVersion: 1, widgets: healthMetrics.map(metric => ({ metric, size: 'regular' }))
};
export const requestSchema = z.strictObject({ request: z.string().trim().min(1).max(300), current: viewSchema });

function requestedFinanceMonth(request: string): { month?: string; message?: string } {
  const explicit = /\b(\d{4}-(?:0[1-9]|1[0-2]))\b/.exec(request)?.[1];
  if (explicit) return { month: explicit };
  if (/\b(this|current) month\b/i.test(request)) return { month: monthOfInstant(FINANCE_CLOCK, 'Asia/Kolkata') };
  if (/\b(last|previous) month\b/i.test(request)) return { month: defaultFinanceMonth() };
  if (/\b(this|last|previous) (quarter|year)\b|\ball time\b|\blast \d+ days?\b/i.test(request)) {
    return { message: 'That Finance time range is not available yet. Choose one calendar month or enter a month as YYYY-MM.' };
  }
  return { month: defaultFinanceMonth() };
}

const combinedSpend = /\b(spend|spent|spending|expenses?|expenditure|amounts?|money|costs?)\b/i;
const combinedWeight = /\b(weight|weights|weigh|body[ -]?mass|kg|kilograms?)\b/i;
const combinedTotal = /\b(add|adding|combine|combined|sum|total|together|one total)\b/i;

export const protectedShellIntent = /\b(sign[ -]?out|log[ -]?out|app name|session|authentication)\b/i;
const weeklyTrend = /\b(weekly|seven[- ]day|7[- ]day)\s+(?:rolling\s+)?weight\s+trend\b/i;
const categories = /\b(by category|category breakdown)\b/i;
export function requestsWeeklyWeightAndSpend(request: string) {
  return weeklyTrend.test(request) && combinedSpend.test(request) && categories.test(request);
}

function requestedCombinedRange(request: string): { month?: string; months?: 2 | 3 | 6; message?: string } {
  const explicit = /\b(\d{4}-(?:0[1-9]|1[0-2]))\b/.exec(request)?.[1];
  if (explicit) return { month: explicit, months: 3 };
  if (/\b(this|current) month\b/i.test(request)) return { month: monthOfInstant(FINANCE_CLOCK, 'Asia/Kolkata'), months: 3 };
  if (/\b(last|previous) month\b/i.test(request)) return { month: defaultFinanceMonth(), months: 3 };
  if (/\b(last|past|previous)\s+(three|3)\s+months\b/i.test(request)) return { month: defaultFinanceMonth(), months: 3 };
  if (/\b(this|last|previous) (quarter|year)\b|\ball time\b|\blast \d+ days?\b/i.test(request)) {
    return { message: 'That comparison time range is not available yet. Choose one calendar month or the last three complete months.' };
  }
  return { month: defaultFinanceMonth(), months: 3 };
}

export function proposeView(input: z.infer<typeof requestSchema>) {
  const { request, current } = requestSchema.parse(input);
  if (protectedShellIntent.test(request)) {
    return { status: 'clarify' as const, message: 'The app name, Sign out and session controls are protected platform areas. You can edit headings, fields and buttons within your personal page.', planner: 'local-command-parser' };
  }
  const asksSpend = combinedSpend.test(request);
  const asksWeight = combinedWeight.test(request);
  if (current.schemaVersion === 2 && asksSpend && asksWeight && /\b(bigger|larger|enlarge)\b/i.test(request)) {
    const hasExpectedBindings = current.widgets.some(widget => widget.metric === 'weight7') && current.widgets.some(widget => widget.metric === 'spend');
    if (hasExpectedBindings) {
      const spendingFirst = /\bspend(?:ing)?\s+(?:first|above|before)\b/i.test(request);
      const spendingLast = /\bspend(?:ing)?\s+(?:below|last|after)\b/i.test(request);
      const nodes = [...current.nodes].sort((left, right) => {
        if (!spendingFirst && !spendingLast) return 0;
        const leftSpend = 'binding' in left && left.binding === 'spend';
        const rightSpend = 'binding' in right && right.binding === 'spend';
        return leftSpend === rightSpend ? 0 : spendingFirst ? (leftSpend ? -1 : 1) : (leftSpend ? 1 : -1);
      });
      return { status: 'preview' as const, view: viewSchema.parse({
        ...current,
        widgets: current.widgets.map(widget => widget.metric === 'weight7' ? { ...widget, size: 'maximum' as const } : widget),
        nodes
      }), planner: 'local-layout-refinement' };
    }
  }
  if (asksSpend && asksWeight) {
    if (combinedTotal.test(request)) {
      return { status: 'clarify' as const, message: 'Spending in INR and weight in kilograms cannot be added into one total. I can show them side by side instead.', planner: 'local-combined-parser' };
    }
    if (requestsWeeklyWeightAndSpend(request)) {
      if (/\b(delete|remove|send|export|publish|sync)\b/i.test(request))
        return { status: 'clarify' as const, message: 'This request can preview existing data. Ask for the chart separately from other actions.', planner: 'local-command-parser' };
      // A weekly qualifier applies to weight. Finance must keep its own calendar month.
      const finance = requestedFinanceMonth(request.replace(weeklyTrend, ''));
      if (!finance.month) return { status: 'clarify' as const, message: finance.message, planner: 'local-command-parser' };
      return { status: 'preview' as const, view: viewSchema.parse({
        schemaVersion: 2,
        widgets: [
          { metric: 'weight7', size: 'regular' },
          { metric: 'spend', size: 'regular', month: finance.month, timeZone: 'Asia/Kolkata' }
        ],
        nodes: [
          { id: 'nReview', parent: null, type: 'section' },
          { id: 'nWeight', parent: 'nReview', type: 'trend', binding: 'weight7' },
          { id: 'nSpending', parent: 'nReview', type: 'display', binding: 'spend' }
        ]
      }), planner: 'local-weekly-review' };
    }
    const requested = requestedCombinedRange(request);
    if (requested.message) return { status: 'clarify' as const, message: requested.message, planner: 'local-combined-parser' };
    return { status: 'preview' as const, view: viewSchema.parse({ schemaVersion: 1, widgets: [
      { metric: 'combined', size: 'maximum', month: requested.month, months: requested.months ?? 3, timeZone: 'Asia/Kolkata' }
    ] }), planner: 'local-combined-parser' };
  }
  if (asksWeight && !asksSpend) {
    const requested = requestedCombinedRange(request);
    if (requested.message) return { status: 'clarify' as const, message: requested.message, planner: 'local-combined-parser' };
    return { status: 'preview' as const, view: viewSchema.parse({ schemaVersion: 1, widgets: [
      { metric: 'weightMonthly', size: 'maximum', month: requested.month, months: requested.months ?? 3, timeZone: 'Asia/Kolkata' }
    ] }), planner: 'local-combined-parser' };
  }
  if (/\b(spend|spent|spending|money went|transactions?|investments?|transfers?|portfolio|budget)\b/i.test(request)) {
    const requested = requestedFinanceMonth(request);
    if (requested.message) return { status: 'clarify' as const, message: requested.message, planner: 'local-finance-parser' };
    const portfolio = /\bportfolio\b|investments? doing|good or bad/i.test(request);
    const excluded = !portfolio && /\b(investments?|transfers?)\b/i.test(request) && !/\b(spend|spent|spending)\b/i.test(request);
    const filter = portfolio ? 'portfolio' as const : excluded ? 'excluded' as const : 'spend' as const;
    return { status: 'preview' as const, view: viewSchema.parse({ schemaVersion: 1, widgets: [
      { metric: 'spend', size: 'maximum', month: requested.month, timeZone: 'Asia/Kolkata', financeFilter: filter }
    ] }), planner: 'local-finance-parser' };
  }
  if (current.schemaVersion === 2) return { status: 'clarify' as const, message: 'Use the page designer to edit this component layout.', planner: 'local-command-parser' };
  const text = request.toLowerCase().replace(/[!?.,]/g, '').trim();
  if (/^(show (my |an |a )?(overall |daily )?(summary|overview)( today)?|how am i doing( today)?|reset)$/.test(text)) {
    return { status: 'preview' as const, view: defaultView, planner: 'local-command-parser' };
  }
  if (/^(make (it|this|protein) (bigger|larger)|enlarge)$/.test(text)) {
    const targetsProtein = text.startsWith('make protein ');
    const targeted = current.widgets.filter(widget => !targetsProtein || widget.metric === 'protein');
    if (!targeted.length) return { status: 'clarify' as const, message: 'Show protein first, then make it bigger.', planner: 'local-command-parser' };
    if (targeted.every(widget => widget.size === 'maximum')) {
      return { status: 'clarify' as const, message: 'This view is already at the largest supported size. Use Undo to go back.', planner: 'local-command-parser' };
    }
    return { status: 'preview' as const, view: viewSchema.parse({
      ...current, widgets: current.widgets.map(widget => ({
        ...widget,
        size: targetsProtein && widget.metric !== 'protein' ? widget.size : sizes[Math.min(sizes.indexOf(widget.size) + 1, sizes.length - 1)]
      }))
    }), planner: 'local-command-parser' };
  }
  if (/^(make (a )?|show (a )?)?weekly review$/.test(text)) {
    return { status: 'preview' as const, view: viewSchema.parse({ schemaVersion: 1, widgets: [
      { metric: 'weight7', size: 'regular', group: 'progress' },
      { metric: 'energy', size: 'regular', group: 'nutrition', periodDays: 7 },
      { metric: 'protein', size: 'regular', group: 'nutrition', periodDays: 7 },
      { metric: 'foodLog', size: 'large', group: 'journal', periodDays: 7 }
    ] }), planner: 'local-command-parser' };
  }
  if (/^(make a |show (a |my )?)?(quick )?morning view/.test(text)) {
    return { status: 'preview' as const, view: viewSchema.parse({ schemaVersion: 1, widgets: [
      { metric: 'foodLog', size: 'large' }, { metric: 'weight7', size: 'regular' }
    ] }), planner: 'local-command-parser' };
  }
  const match = /^(?:only |just |show only |show |focus on )(protein|energy|calories|meals|weight)$/.exec(text);
  if (match) {
    const chosen = match[1] === 'calories' ? 'energy' : match[1];
    const widgets = chosen === 'weight' ? current.widgets.filter(widget => widget.metric.startsWith('weight')) : current.widgets.filter(widget => widget.metric === chosen);
    const selected = widgets.length ? widgets : defaultView.widgets.filter(widget => chosen === 'weight' ? widget.metric.startsWith('weight') : widget.metric === chosen);
    return { status: 'preview' as const, view: viewSchema.parse({ schemaVersion: 1, widgets: selected }), planner: 'local-command-parser' };
  }
  return { status: 'clarify' as const, message: 'Try “show summary”, “only protein”, “show weight” or “make it bigger”. Other requests need further capability review.', planner: 'local-command-parser' };
}
