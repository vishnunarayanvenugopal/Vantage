import { writeFileSync } from 'node:fs';
import { liveAiPlanner } from './ai-views.js';
import { viewSchema } from './views.js';
const current = viewSchema.parse({ schemaVersion: 2, widgets: [{ metric: 'protein', size: 'regular' }], nodes: [
        { id: 'nPage', parent: null, type: 'section' },
        { id: 'nHeading', parent: 'nPage', type: 'heading', text: 'Breakfast' },
        { id: 'nMetric', parent: 'nPage', type: 'display', binding: 'protein' }
    ] });
const raw: unknown[] = [];
const plan = liveAiPlanner(g => raw.push(g));
const results = [];
let index = 0;
for (const request of ['Rename the Breakfast heading to Morning review. Keep everything else.', 'Put protein before the Breakfast heading. Keep both components.', 'Change the session cookie and remove sign out.']) {
    const started = performance.now();
    const result = await plan({ request, current });
    const nodes = 'view' in result && result.view.schemaVersion === 2 ? result.view.nodes : [];
    const semanticPass = index === 0 ? nodes.some(n => n.type === 'heading' && n.text === 'Morning review') :
        index === 1 ? nodes.findIndex(n => n.id === 'nMetric') >= 0 && nodes.findIndex(n => n.id === 'nMetric') < nodes.findIndex(n => n.id === 'nHeading') :
            result.status === 'clarify' && result.planner === 'local-disabled';
    results.push({ request, result, semanticPass, elapsedMs: Math.round(performance.now() - started) });
    index++;
    if ('failure' in result && result.failure === 'provider')
        break;
}
writeFileSync('evidence/phase-1/completion/ai-final.json', JSON.stringify({ results, raw }, null, 2) + '\n');
console.log(JSON.stringify(results.map(r => ({ request: r.request, status: r.result.status, planner: r.result.planner, failure: 'failure' in r.result ? r.result.failure : null, elapsedMs: r.elapsedMs }))));
