const get = id => document.getElementById(id);
let identity = 0;
let epoch = 0, timer = null, pending = null, busy = false;
async function api(path, data) {
    const response = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const body = await response.json();
    if (!response.ok)
        throw new Error(body.error);
    return body;
}
function text(tag, content) {
    const node = document.createElement(tag);
    node.textContent = content;
    return node;
}
export function clearEvolution() {
    identity++;
    epoch++;
    globalThis.clearTimeout(timer);
    pending = null;
    get('evolution-panel').hidden = true;
    get('evolution-jobs').replaceChildren();
    get('evolution-status').textContent = '';
    get('evolution-form').reset();
    get('feature-plan-form').reset();
    get('feature-plan-result').replaceChildren();
    get('feature-plan-status').textContent='';
}
export async function refreshEvolution() {
    const generation = ++epoch;
    globalThis.clearTimeout(timer);
    try {
        const flags = await api('/api/features');
        if (generation !== epoch)
            return;
        const enabled = flags.features.some(feature => feature.id === 'feature-lab@1' && feature.enabled);
        get('evolution-panel').hidden = !enabled;
        if (!enabled)
            return;
        const jobs = await api('/api/evolution');
        if (generation !== epoch)
            return;
        const cards = jobs.map(job => {
            const card = document.createElement('article');
            card.className = 'feature-job';
            card.append(text('h3', job.request), text('p', job.status.replaceAll('_', ' ')), text('p', job.message));
            if (job.result?.artifactDigest)
                card.append(text('small', 'Artifact ' + job.result.artifactDigest));
            if (job.result?.verifiedAt)
                card.append(text('small', 'Verified ' + new Date(job.result.verifiedAt).toLocaleString() + ' · Fresh verification is required at release.'));
            const preview = job.result?.preview;
            if (preview)
                card.append(text('p', 'Verified synthetic preview · ' + preview.snapshot.quantity.amount + ' ' + preview.snapshot.quantity.unit + ' · ' + preview.snapshot.nutrients.energyKcal + ' kcal · ' + preview.snapshot.nutrients.proteinG + ' g protein'));
            if (!job.acknowledged && !['QUEUED', 'BUILDING', 'VERIFYING'].includes(job.status)) {
                const button = text('button', 'Mark notification read');
                button.type = 'button';
                button.className = 'quiet';
                button.onclick = async () => {
                    button.disabled = true;
                    try {
                        await api('/api/evolution/' + job.id + '/ack', {});
                        if (generation === epoch)
                            await refreshEvolution();
                    }
                    catch (error) {
                        if (generation === epoch)
                            get('evolution-status').textContent = error.message;
                    }
                };
                card.append(button);
            }
            return card;
        });
        get('evolution-jobs').replaceChildren(...cards);
        if (!jobs.length)
            get('evolution-jobs').append(text('p', 'Your feature requests will appear here.'));
        if (jobs.some(job => ['QUEUED', 'BUILDING', 'VERIFYING'].includes(job.status)))
            timer = globalThis.setTimeout(() => void refreshEvolution(), 1000);
    }
    catch (error) {
        if (generation === epoch)
            get('evolution-status').textContent = error.message;
    }
}
get('evolution-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy)
        return;
    const owner = identity, request = new FormData(event.target).get('request');
    if (!pending || pending.request !== request)
        pending = { request, idempotencyKey: crypto.randomUUID() };
    busy = true;
    const button = event.target.querySelector('button');
    button.disabled = true;
    get('evolution-status').textContent = 'Recording your request…';
    try {
        await api('/api/evolution', pending);
        if (owner !== identity)
            return;
        pending = null;
        event.target.reset();
        get('evolution-status').textContent = 'Request recorded. You can leave this page and return to its status.';
        await refreshEvolution();
    }
    catch (error) {
        if (owner === identity)
            get('evolution-status').textContent = error.message;
    }
    finally {
        busy = false;
        button.disabled = false;
    }
});
get('evolution-refresh').onclick = () => void refreshEvolution();

get('feature-plan-form').addEventListener('submit',async event=>{
  event.preventDefault();
  const owner=identity,button=event.target.querySelector('button');button.disabled=true;
  get('feature-plan-status').textContent='Discovering and validating the feature graph…';
  try {
    const result=await api('/api/evolution/plan',{request:new FormData(event.target).get('request')});
    if(owner!==identity)return;
    get('feature-plan-status').textContent=result.source+' · '+result.message;
    const root=get('feature-plan-result');root.replaceChildren();
    if(!result.feature)return;
    const {plan,gaps,requiredGrants,readiness}=result.feature;
    root.append(text('h3',plan.name),text('p',plan.outcome),text('p',readiness.replaceAll('_',' ')));
    const list=document.createElement('ol');
    for(const node of plan.nodes)list.append(text('li',node.id+' · '+node.action+' '+node.capability+'@'+node.version+' · inputs '+(Object.entries(node.inputs).map(([port,from])=>port+' ← '+from).join(', ')||'none')));
    root.append(list,text('p','Existing capability scope · '+(requiredGrants.join(', ')||'No stored-data scope in registered nodes')));
    if(gaps.length)root.append(text('p','Build/review gaps · '+gaps.join(' · ')));
    for(const acceptance of plan.acceptance)root.append(text('p','Check · '+acceptance));
  }catch(error){if(owner===identity)get('feature-plan-status').textContent=error.message;}
  finally{button.disabled=false;}
});
