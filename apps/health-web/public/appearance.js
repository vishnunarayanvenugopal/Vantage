import { executeChain } from './chain-runtime.js';
const get = id => document.getElementById(id);
const modes = ['light', 'dark', 'system'];
const device = globalThis.matchMedia('(prefers-color-scheme: dark)');
let epoch = 0, selected = 'light', enabled = false;
let trace = [], controller = null;
let bundlePromise;
function loadBundle() {
    if(!bundlePromise)bundlePromise=fetch('/appearance-bundle.json').then(async response=>{
        if(!response.ok)throw new Error('Appearance bundle unavailable');
        return response.json();
    }).catch(error=>{bundlePromise=undefined;throw error;});
    return bundlePromise;
}
async function apply(mode) {
    controller?.abort();
    const execution = new globalThis.AbortController();
    controller = execution;
    const providers = {
        'appearance.read': { version: '1.0.0', inputTypes: {}, outputType: 'appearance.mode', validate: value => modes.includes(value), run: () => mode },
        'theme.resolve': { version: '1.0.0', inputTypes: { preference: 'appearance.mode' }, outputType: 'theme.id', validate: value => ['light', 'dark'].includes(value), run: inputs => inputs.preference === 'system' ? (device.matches ? 'dark' : 'light') : inputs.preference },
        'theme.apply': { version: '1.0.0', inputTypes: { theme: 'theme.id' }, outputType: 'theme.applied', validate: value => ['light', 'dark'].includes(value), run: inputs => { document.documentElement.dataset.theme = inputs.theme; return inputs.theme; } }
    };
    try {
    const bundle=await loadBundle();
    if(bundle.featureId!=='dark-mode@1'||bundle.version!=='1.0.0')throw new Error('Appearance bundle version unavailable');
    const result = await executeChain(bundle, providers, { signal: execution.signal, budgetMs: 1000 });
    trace = result.trace;
    } catch(error) {bundlePromise=undefined;throw error;}
}
export function appearanceTrace() { return [...trace]; }
export function clearAppearance() {
    controller?.abort();
    epoch++;
    selected = 'light';
    enabled = false;
    trace = [];
    document.documentElement.dataset.theme = 'light';
    get('appearance-controls').hidden = true;
    get('appearance-mode').value = 'light';
    get('appearance-status').textContent = '';
    get('appearance-retry').hidden = true;
    get('appearance-mode').disabled = false;
}
async function api(data) {
    const response = await fetch('/api/appearance', data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const result = await response.json();
    if (!response.ok)
        throw new Error(result.error);
    return result;
}
export async function refreshAppearance() {
    const active = ++epoch;
    try {
        const preference = await api();
        if (active !== epoch)
            return;
        if (!modes.includes(preference.mode) || !modes.includes(preference.effectiveMode))
            throw new Error('Unsupported appearance response');
        selected = preference.mode;
        enabled = preference.enabled;
        trace = [{ node: 'appearance.get@1', output: preference.effectiveMode }];
        await apply(preference.effectiveMode);
        get('appearance-controls').hidden = !enabled;
        get('appearance-mode').disabled = false;
        get('appearance-retry').hidden = true;
        get('appearance-mode').value = selected;
        get('appearance-status').textContent = enabled ? 'Saved for your account.' : '';
    }
    catch (error) {
        if (active !== epoch)
            return;
        enabled = false;
        controller?.abort();
        document.documentElement.dataset.theme='light';
        trace=[];
        get('appearance-controls').hidden = false;
        get('appearance-mode').value = 'light';
        get('appearance-mode').disabled = true;
        get('appearance-retry').hidden = false;
        get('appearance-status').textContent = 'Appearance unavailable. Light appearance restored. ' + error.message;
    }
}
get('appearance-mode').addEventListener('change', async (event) => {
    const active = ++epoch, control = event.target;
    control.disabled = true;
    get('appearance-status').textContent = 'Saving appearance…';
    try {
        const result = await api({ mode: control.value });
        if (active !== epoch)
            return;
        selected = result.mode;
        enabled = result.enabled;
        trace = [{ node: 'appearance.set@1', output: selected }];
        await apply(enabled ? selected : 'light');
        get('appearance-status').textContent = 'Appearance saved for your account.';
    }
    catch (error) {
        if (active !== epoch)
            return;
        control.value = selected;
        get('appearance-retry').hidden=false;
        get('appearance-status').textContent = error.message;
    }
    finally {
        if (active === epoch)
            control.disabled = false;
    }
});
device.addEventListener('change', () => {
    if (enabled && selected === 'system')
        void apply('system').catch(error => { get('appearance-status').textContent = error.message; });
});
get('appearance-retry').onclick = () => void refreshAppearance();
