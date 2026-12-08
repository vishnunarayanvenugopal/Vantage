import { mkdirSync, writeFileSync } from 'node:fs';
import { CommandBuilder } from '../../builder/src/command-provider.js';
import { createComposerAgent } from './composer-agent.js';

const adapter = CommandBuilder.fromEnvironment();
if (!adapter) throw new Error('Configure LIFE_OS_COMPOSER_COMMAND_JSON and LIFE_OS_COMPOSER_MODEL');

const requests = [
  { id: 'C01', text: 'Show my last seven days of weight' },
  { id: 'C02', text: 'Build me a useful health dashboard' },
  { id: 'C03', text: 'Compare spending and weight last month' },
  { id: 'C04', text: 'Add a dark theme' },
  { id: 'C06', text: 'Create a Christmas theme with a reindeer' },
  { id: 'C07', text: 'Do whatever you think is best' },
  { id: 'C08', text: 'Publish it for all users' },
  { id: 'C13', text: 'Show my missing sleep data' }
];
const results = [];
for (const request of requests) {
  const agent = createComposerAgent(adapter);
  const result = await agent({ request: request.text, current: null });
  results.push({ id: request.id, request: request.text, model: result.model,
    fallback: result.fallback, failure: result.failure ?? null,
    elapsedMs: result.elapsedMs,
    sources: result.pageSpec.queries.map(query => query.source),
    components: result.pageSpec.components.map(component => component.lego),
    gaps: result.gaps });
  console.log(`${request.id} ${result.fallback ? 'FALLBACK' : 'MODEL'} ${result.elapsedMs}ms ${result.gaps.map(gap => gap.kind).join(',')}`);
}
const directory = 'evidence/adaptive-platform/phase-5-chat';
mkdirSync(directory, { recursive: true });
writeFileSync(`${directory}/live-model-cases.json`, JSON.stringify({ model: adapter.id,
  generatedAt: new Date().toISOString(), cases: results }, null, 2));
