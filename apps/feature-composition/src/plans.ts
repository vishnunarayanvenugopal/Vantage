import { z } from 'zod';
const identifier = z.string().regex(/^[a-z][a-z0-9.-]{0,60}$/);
export const planSchema = z.strictObject({
    name: z.string().trim().min(1).max(80),
    outcome: z.string().trim().min(1).max(240),
    nodes: z.array(z.strictObject({
        id: identifier, capability: identifier, version: z.string().regex(/^\d+\.\d+\.\d+$/),
        action: z.enum(['reuse', 'configure', 'extend', 'new', 'platform-review']),
        inputs: z.record(identifier, identifier),
        unit: z.string().trim().min(1).max(20).optional(),
        bounds: z.enum(['day', 'month', 'none']).optional(),
        label: z.string().trim().min(1).max(80).optional(),
        portUnits: z.record(identifier, z.string().trim().min(1).max(20)).optional()
    })).min(1).max(12),
    acceptance: z.array(z.string().trim().min(1).max(200)).min(2).max(10)
});
export type FeaturePlan = z.infer<typeof planSchema>;
export const capabilities = [
    { id: 'appearance.get', version: '1.0.0', layer: 'backend', inputTypes: {}, inputUnits: {}, outputType: 'appearance.mode', unit: 'appearance', bounds: 'none', grants: ['appearance.preferences.own'], effect: 'read' },
    { id: 'appearance.set', version: '1.0.0', layer: 'backend', inputTypes: { mode: 'appearance.mode' }, inputUnits: { mode: 'appearance' }, outputType: 'appearance.mode', unit: 'appearance', bounds: 'none', grants: ['appearance.preferences.own'], effect: 'personal-write' },
    { id: 'appearance.read', version: '1.0.0', layer: 'frontend', inputTypes: {}, inputUnits: {}, outputType: 'appearance.mode', unit: 'appearance', bounds: 'none', grants: [], effect: 'read' },
    { id: 'appearance.selector', version: '1.0.0', layer: 'frontend', inputTypes: {}, inputUnits: {}, outputType: 'appearance.mode', unit: 'appearance', bounds: 'none', grants: [], effect: 'user-input' },
    { id: 'theme.resolve', version: '1.0.0', layer: 'frontend', inputTypes: { preference: 'appearance.mode' }, inputUnits: { preference: 'appearance' }, outputType: 'theme.id', unit: 'theme', bounds: 'none', grants: [], effect: 'pure' },
    { id: 'theme.apply', version: '1.0.0', layer: 'frontend', inputTypes: { theme: 'theme.id' }, inputUnits: { theme: 'theme' }, outputType: 'theme.applied', unit: 'applied', bounds: 'none', grants: [], effect: 'presentation' },
    { id: 'day.context', version: '1.0.0', layer: 'frontend', inputTypes: {}, inputUnits: {}, outputType: 'health.day', unit: 'day', bounds: 'day', grants: [], effect: 'read' },
    { id: 'dashboard.current-summary', version: '1.0.0', layer: 'backend', inputTypes: { day: 'health.day' }, inputUnits: { day: 'day' }, outputType: 'health.summary', unit: 'summary', bounds: 'day', grants: ['health.workspace.read'], effect: 'read' },
    { id: 'layouts.list', version: '1.0.0', layer: 'backend', inputTypes: {}, inputUnits: {}, outputType: 'layouts.catalog', unit: 'catalog', bounds: 'none', grants: ['layouts.own'], effect: 'read' },
    { id: 'evolution.request', version: '1.0.0', layer: 'backend', inputTypes: { intent: 'feature.intent' }, inputUnits: { intent: 'intent' }, outputType: 'feature.request', unit: 'request', bounds: 'none', grants: ['evolution.requests.own'], effect: 'personal-write' },
    { id: 'finance.transactions.read', version: '1.0.0', layer: 'backend', inputTypes: {}, inputUnits: {}, outputType: 'finance.transactions', unit: 'currency', bounds: 'month', grants: ['finance.transactions.own'], effect: 'read' },
    { id: 'finance.spend.by-month', version: '1.0.0', layer: 'backend', inputTypes: { transactions: 'finance.transactions' }, inputUnits: { transactions: 'currency' }, outputType: 'finance.monthly-spend', unit: 'currency', bounds: 'month', grants: [], effect: 'pure' },
    { id: 'finance.spend.by-category', version: '1.0.0', layer: 'backend', inputTypes: { transactions: 'finance.transactions' }, inputUnits: { transactions: 'currency' }, outputType: 'finance.category-spend', unit: 'currency', bounds: 'month', grants: [], effect: 'pure' },
    { id: 'finance.spend.compare', version: '1.0.0', layer: 'backend', inputTypes: { current: 'finance.monthly-spend', previous: 'finance.monthly-spend' }, inputUnits: { current: 'currency', previous: 'currency' }, outputType: 'finance.comparison', unit: 'currency', bounds: 'month', grants: [], effect: 'pure' },
    { id: 'finance.spend.view', version: '1.0.0', layer: 'frontend', inputTypes: { monthly: 'finance.monthly-spend', categories: 'finance.category-spend', comparison: 'finance.comparison' }, inputUnits: { monthly: 'currency', categories: 'currency', comparison: 'currency' }, outputType: 'finance.view', unit: 'view', bounds: 'month', grants: [], effect: 'presentation' },
    { id: 'weight.monthly-average', version: '1.0.0', layer: 'backend', inputTypes: {}, inputUnits: {}, outputType: 'weight.monthly-average', unit: 'kg', bounds: 'month', grants: ['weight.measurements.own'], effect: 'read' },
    { id: 'combined.spend-weight.compare', version: '1.0.0', layer: 'backend', inputTypes: { spend: 'finance.monthly-spend', weight: 'weight.monthly-average' }, inputUnits: { spend: 'currency', weight: 'kg' }, outputType: 'combined.spend-weight.comparison', unit: 'combined', bounds: 'month', grants: [], effect: 'pure' },
    { id: 'combined.spend-weight.view', version: '1.0.0', layer: 'frontend', inputTypes: { comparison: 'combined.spend-weight.comparison' }, inputUnits: { comparison: 'combined' }, outputType: 'combined.spend-weight.view', unit: 'view', bounds: 'month', grants: [], effect: 'presentation' }
] as const;
export function validatePlan(input: unknown) {
    const plan = planSchema.parse(input), nodes = new Map(plan.nodes.map(node => [node.id, node]));
    if (nodes.size !== plan.nodes.length)
        throw new Error('Duplicate plan node');
    const gaps: string[] = [], grants = new Set<string>();
    const metadata = new Map(capabilities.map(capability => [capability.id, capability]));
    for (const node of plan.nodes) {
        const capability = metadata.get(node.capability as typeof capabilities[number]['id']);
        if (!capability && ['reuse', 'configure'].includes(node.action))
            throw new Error('Unregistered reusable capability; mark a missing piece as new or platform-review');
        if (!capability || node.version !== capability.version || ['new', 'extend', 'platform-review'].includes(node.action)) {
            gaps.push(node.id + ': ' + node.action + ' ' + node.capability + '@' + node.version);
        }
        else {
            capability.grants.forEach(grant => grants.add(grant));
            const expectedPorts = Object.keys(capability.inputTypes);
            if (Object.keys(node.inputs).length !== expectedPorts.length ||
                expectedPorts.some(port => !Object.hasOwn(node.inputs, port)))
                throw new Error('Missing or extra plan ports');
        }
        if (capability) {
            if (node.unit && node.unit !== capability.unit)
                throw new Error('Mismatched plan unit');
            const bounds = node.bounds ?? capability.bounds;
            if (node.label && /monthly/i.test(node.label) && bounds !== 'month')
                throw new Error('Day-sized bounds labelled monthly');
            if (node.bounds && node.bounds !== capability.bounds)
                throw new Error('Mismatched plan bounds');
        }
        for (const [port, sourceId] of Object.entries(node.inputs)) {
            const source = nodes.get(sourceId);
            if (!source)
                throw new Error('Missing plan dependency');
            const sourceCapability = metadata.get(source.capability as typeof capabilities[number]['id']);
            if (capability && sourceCapability && !['new', 'extend', 'platform-review'].includes(node.action) && !['new', 'extend', 'platform-review'].includes(source.action)) {
                if ((capability.inputTypes as Record<string, string>)[port] !== sourceCapability.outputType)
                    throw new Error('Incompatible plan edge');
                const expectedUnit = node.portUnits?.[port] ?? (capability.inputUnits as Record<string, string>)[port];
                const sourceUnit = source.unit ?? sourceCapability.unit;
                if (expectedUnit && sourceUnit && expectedUnit !== sourceUnit)
                    throw new Error('Mismatched unit port');
            }
        }
    }
    const pending = [...plan.nodes], ordered: string[] = [];
    while (pending.length) {
        const index = pending.findIndex(node => Object.values(node.inputs).every(source => ordered.includes(source)));
        if (index < 0)
            throw new Error('Cyclic feature plan');
        ordered.push(pending.splice(index, 1)[0]!.id);
    }
    return { plan, order: ordered, gaps, requiredGrants: [...grants].sort(), readiness: gaps.length ? 'BUILD_REQUIRED' as const : 'REGISTERED_PIECES' as const };
}
export type PlannedFeature = ReturnType<typeof validatePlan>;
export const plannedFeatureSchema = z.strictObject({
    plan: planSchema, order: z.array(z.string()), gaps: z.array(z.string()), requiredGrants: z.array(z.string()),
    readiness: z.enum(['BUILD_REQUIRED', 'REGISTERED_PIECES'])
});
export const planResultSchema = z.strictObject({
    source: z.enum(['local/disabled', 'catalog-template', 'clarify']),
    message: z.string(), feature: plannedFeatureSchema.nullable()
});
export type PlanResult = z.infer<typeof planResultSchema>;
export type FeaturePlanner = (request: string) => Promise<PlanResult>;
export const darkPlan: FeaturePlan = {
    name: 'Personal appearance', outcome: 'Choose light, dark or device appearance independently for each account.',
    nodes: [
        { id: 'read', capability: 'appearance.read', version: '1.0.0', action: 'reuse', inputs: {} },
        { id: 'resolve', capability: 'theme.resolve', version: '1.0.0', action: 'reuse', inputs: { preference: 'read' } },
        { id: 'apply', capability: 'theme.apply', version: '1.0.0', action: 'reuse', inputs: { theme: 'resolve' } },
        { id: 'selector', capability: 'appearance.selector', version: '1.0.0', action: 'reuse', inputs: {} },
        { id: 'save', capability: 'appearance.set', version: '1.0.0', action: 'reuse', inputs: { mode: 'selector' } }
    ],
    acceptance: ['A chooses dark while B stays light.', 'Reload preserves the choice; disabling returns to light.', 'Forms, charts and errors remain readable.']
};
export const chatPlan: FeaturePlan = {
    name: 'Web chatbot', outcome: 'Ask supported questions and request features through a private conversation.',
    nodes: [
        { id: 'chat', capability: 'chat.surface', version: '1.0.0', action: 'new', inputs: {} },
        { id: 'history', capability: 'chat.history', version: '1.0.0', action: 'new', inputs: { message: 'chat' } },
        { id: 'resolve', capability: 'chat.resolve', version: '1.0.0', action: 'new', inputs: { conversation: 'history' } },
        { id: 'day', capability: 'day.context', version: '1.0.0', action: 'reuse', inputs: {} },
        { id: 'health', capability: 'dashboard.current-summary', version: '1.0.0', action: 'reuse', inputs: { day: 'day' } },
        { id: 'answer', capability: 'chat.answer', version: '1.0.0', action: 'new', inputs: { intent: 'resolve', facts: 'health' } },
        { id: 'requests', capability: 'evolution.request', version: '1.0.0', action: 'reuse', inputs: { intent: 'resolve' } }
    ],
    acceptance: ['B cannot read A’s conversation.', 'Authorized reads supply actual Health values and time context.', 'Model failures and ambiguity remain recoverable.', 'Model egress and write confirmation are reviewed before enabling.']
};
export const financePlan: FeaturePlan = {
    name: 'Monthly spending comparison',
    outcome: 'Show net recorded spend by month with category breakdown, comparison and drilldown from an owner-scoped synthetic ledger.',
    nodes: [
        { id: 'read', capability: 'finance.transactions.read', version: '1.0.0', action: 'reuse', inputs: {} },
        { id: 'current', capability: 'finance.spend.by-month', version: '1.0.0', action: 'reuse', inputs: { transactions: 'read' } },
        { id: 'previous', capability: 'finance.spend.by-month', version: '1.0.0', action: 'reuse', inputs: { transactions: 'read' } },
        { id: 'categories', capability: 'finance.spend.by-category', version: '1.0.0', action: 'reuse', inputs: { transactions: 'read' } },
        { id: 'compare', capability: 'finance.spend.compare', version: '1.0.0', action: 'reuse', inputs: { current: 'current', previous: 'previous' } },
        { id: 'view', capability: 'finance.spend.view', version: '1.0.0', action: 'reuse', inputs: { monthly: 'current', categories: 'categories', comparison: 'compare' } }
    ],
    acceptance: [
        'November net spend is ₹500 with Food ₹250, Travel ₹200 and Uncategorized ₹50.',
        'October and September reconcile from the same owner-scoped snapshot.',
        'Changing the month or time zone recomputes without mixing currencies or periods.'
    ]
};
export const combinedPlan: FeaturePlan = {
    name: 'Monthly spending beside observed weight',
    outcome: 'Show net recorded spend and observed weight by month as separate labelled measures without adding them.',
    nodes: [
        { id: 'transactions', capability: 'finance.transactions.read', version: '1.0.0', action: 'reuse', inputs: {} },
        { id: 'spend', capability: 'finance.spend.by-month', version: '1.0.0', action: 'reuse', inputs: { transactions: 'transactions' }, unit: 'currency', bounds: 'month', label: 'Monthly spending' },
        { id: 'weight', capability: 'weight.monthly-average', version: '1.0.0', action: 'reuse', inputs: {}, unit: 'kg', bounds: 'month', label: 'Monthly observed weight' },
        { id: 'compare', capability: 'combined.spend-weight.compare', version: '1.0.0', action: 'reuse', inputs: { spend: 'spend', weight: 'weight' }, unit: 'combined', bounds: 'month', label: 'Separate measures' },
        { id: 'view', capability: 'combined.spend-weight.view', version: '1.0.0', action: 'reuse', inputs: { comparison: 'compare' }, unit: 'view', bounds: 'month', label: 'Monthly comparison' }
    ],
    acceptance: [
        'Finance and Weight stay in separate units and are never added into one scalar.',
        'September, October and November align on the same calendar months.',
        'Missing Weight observations remain unknown, not zero.'
    ]
};
export const installedBundles = [{ id: 'dark-mode@1', aliases: ['dark mode', 'add dark mode', 'enable dark mode'], plan: darkPlan }] as const;
export function resolveInstalledBundle(request: string) {
    const normalized = request.trim().toLowerCase().replace(/[.!]$/, '');
    return installedBundles.find(bundle => (bundle.aliases as readonly string[]).includes(normalized));
}
export const catalogPlanner: FeaturePlanner = async (request) => {
    const plan = /dark|theme|appearance/i.test(request) ? darkPlan : /chatbot|chat bot|chat assistant/i.test(request) ? chatPlan : /spend|spending|finance|monthly spending/i.test(request) ? (/weight|combined|body/i.test(request) ? combinedPlan : financePlan) : null;
    return { source: plan ? 'catalog-template' : 'clarify', message: plan ? 'Catalog reference plan. Missing nodes require engineering and permission review.' : 'Describe a feature outcome; a live planner can propose a graph against the registered catalog.', feature: plan ? validatePlan(plan) : null };
};
