// Trusted provider registry supplies all execution. Plans contain identifiers and bindings only.
export async function executeChain(plan, providers, { signal, budgetMs = 5000 } = {}) {
    if (!Array.isArray(plan.nodes) || !plan.nodes.length || plan.nodes.length > 12)
        throw new Error('Use 1–12 chain nodes');
    const nodes = new Map();
    for (const node of plan.nodes) {
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(node.id) || nodes.has(node.id))
            throw new Error('Invalid or duplicate node ID');
        const provider = providers[node.capability];
        if (!provider || provider.version !== node.version)
            throw new Error('Capability version unavailable');
        if (!node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs))
            throw new Error('Invalid node bindings');
        nodes.set(node.id, node);
    }
    for (const node of nodes.values()) {
        const provider = providers[node.capability];
        const ports = Object.keys(node.inputs);
        if (ports.length !== Object.keys(provider.inputTypes).length)
            throw new Error('Missing or extra input ports');
        for (const port of ports) {
            const source = nodes.get(node.inputs[port]);
            if (!source || !provider.inputTypes[port] || providers[source.capability].outputType !== provider.inputTypes[port])
                throw new Error('Incompatible chain edge');
        }
    }
    const ordered = [], remaining = [...nodes.values()];
    while (remaining.length) {
        const index = remaining.findIndex(node => Object.values(node.inputs).every(id => ordered.some(prior => prior.id === id)));
        if (index < 0)
            throw new Error('Cyclic chain');
        ordered.push(...remaining.splice(index, 1));
    }
    if (!Number.isFinite(budgetMs) || budgetMs <= 0 || budgetMs > 30000)
        throw new Error('Invalid execution budget');
    const started = performance.now(), outputs = {}, trace = [];
    function active() {
        if (signal?.aborted)
            throw new Error('Chain cancelled');
        if (performance.now() - started > budgetMs)
            throw new Error('Chain time budget exceeded');
    }
    for (const node of ordered) {
        active();
        const provider = providers[node.capability], inputs = {};
        for (const [port, source] of Object.entries(node.inputs))
            inputs[port] = outputs[source];
        const controller = new globalThis.AbortController();
        let timer, listener;
        const stopped = new Promise((_, reject) => {
            listener = () => { controller.abort(); reject(new Error('Chain cancelled')); };
            signal?.addEventListener('abort', listener, { once: true });
            timer = globalThis.setTimeout(() => { controller.abort(); reject(new Error('Chain time budget exceeded')); }, Math.max(1, budgetMs - (performance.now() - started)));
        });
        let value;
        try {
            value = await Promise.race([Promise.resolve().then(() => { active(); return provider.run(inputs, controller.signal); }), stopped]);
        }
        finally {
            globalThis.clearTimeout(timer);
            if (listener)
                signal?.removeEventListener('abort', listener);
        }
        active();
        if (!provider.validate(value))
            throw new Error('Invalid capability output');
        outputs[node.id] = value;
        trace.push({ node: node.id, capability: node.capability, version: node.version, elapsedMs: Math.round(performance.now() - started) });
    }
    return { outputs, trace };
}
