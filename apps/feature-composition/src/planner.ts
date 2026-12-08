import { LocalBuilder } from '../../builder/src/provider.js';
import type { BuilderAdapter, Generation, Message } from '../../builder/src/contracts.js';
import { capabilities, validatePlan, catalogPlanner, resolveInstalledBundle, type FeaturePlanner } from './plans.js';
export function createFeaturePlanner(adapter: BuilderAdapter): FeaturePlanner {
    let busy = false;
    return async (request) => {
        const installed = resolveInstalledBundle(request);
        if (installed)
            return { source: 'catalog-template', message: 'The registered ' + installed.id + ' bundle already provides this feature. Enable it in Optional features.', feature: validatePlan(installed.plan) };
        if (busy)
            return { source: 'clarify', message: 'Another feature is being planned. Try shortly.', feature: null };
        busy = true;
        const messages: Message[] = [
            { role: 'system', content: 'Propose a feature graph as JSON only: name,outcome,nodes,acceptance. Each node has id,capability,version,action,inputs. IDs/capabilities use lowercase letters, digits, dots and hyphens. version is semver. action is reuse/configure/extend/new/platform-review. inputs maps each exact input port to the supplying NODE ID. Never refer to a capability name when it differs from the supplying node ID. Every referenced ID must appear in nodes. Known capabilities have exact inputTypes/outputType; respect them. Reuse registered pieces. Missing pieces must use new or platform-review and remain gaps. Maximum 10 nodes. acceptance MUST be 2 to 6 plain strings, each at most 200 characters; never objects. name max 80 characters, outcome max 240. Plans cannot grant permissions or execute code. Cover integration, personal isolation and failure behavior. Catalog: ' + JSON.stringify(capabilities) },
            { role: 'user', content: request }
        ];
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                let generation: Generation;
                try {
                    generation = await adapter.generate(messages, 29);
                }
                catch {
                    break;
                }
                try {
                    return { source: 'local/disabled', message: 'Local proposal validated against registered versions and typed edges. Grants remain subject to authorization.', feature: validatePlan(JSON.parse(generation.text)) };
                }
                catch (error) {
                    messages.push({ role: 'assistant', content: generation.text.slice(0, 8000) }, { role: 'user', content: 'Public graph validation rejected the proposal. Correct it and return the complete JSON object. ' + (error instanceof Error ? error.message.slice(0, 600) : 'Invalid graph.') });
                }
            }
            const fallback = await catalogPlanner(request);
            return { ...fallback, message: 'AI planning was unavailable or failed validation. ' + fallback.message };
        }
        finally {
            busy = false;
        }
    };
}
export function liveFeaturePlanner(observe?: (generation: Generation) => void): FeaturePlanner {
    const adapter = new LocalBuilder();
    return createFeaturePlanner({ id: adapter.id, async generate(messages, seed) { const generation = await adapter.generate(messages, seed); observe?.(generation); return generation; } });
}
