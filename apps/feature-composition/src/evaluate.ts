import { mkdirSync, writeFileSync } from 'node:fs';
import { liveFeaturePlanner } from './planner.js';
const generations: unknown[] = [];
const planner = liveFeaturePlanner(generation => generations.push(generation));
const results = [];
for (const request of [
    'Add dark mode. Reuse registered appearance pieces and show personal preference persistence plus theme application.',
    'Add a private web chatbot that can answer authorized Health questions and link to feature requests. Identify missing conversation and chat UI pieces.',
    'Add a keyboard shortcut palette for existing saved layouts. Propose reusable pieces and explicit build gaps.'
]) {
    const started = performance.now();
    const result = await planner(request);
    results.push({ request, result, elapsedMs: Math.round(performance.now() - started) });
}
mkdirSync('evidence/phase-3-4', { recursive: true });
writeFileSync('evidence/phase-3-4/planner-final.json', JSON.stringify({ results, generations }, null, 2) + '\n');
console.log(JSON.stringify(results.map(r => ({ request: r.request, source: r.result.source, readiness: r.result.feature?.readiness, gaps: r.result.feature?.gaps, elapsedMs: r.elapsedMs }))));
