const get = id => document.getElementById(id);
const day = () => ({ localDate: get('date').value, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
let records = [], templates = [], generation = 0, historyDay = null;
const pending = new Map();
async function api(path, data) {
    const response = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const body = await response.json();
    if (!response.ok)
        throw new Error(body.error);
    return body;
}
function line(text) { const el = document.createElement('p'); el.textContent = text; return el; }
function drawRecords() {
    const filter = get('record-filter').value.toLowerCase();
    const selected = records.filter(e => e.snapshot.reference.name.toLowerCase().includes(filter));
    selected.sort((a,b)=>get('record-sort').value==='oldest'?a.occurredAt.localeCompare(b.occurredAt):b.occurredAt.localeCompare(a.occurredAt));
    const table=document.createElement('table'),head=document.createElement('tr');
    for(const title of ['Food and quantity','Logged nutrients','Revision']){const cell=document.createElement('th');cell.textContent=title;head.append(cell);}
    table.append(head);
    for(const entry of selected.slice(0,50)) {
      const row=document.createElement('tr');
      for(const value of [entry.snapshot.quantity.amount+' '+entry.snapshot.quantity.unit+' '+entry.snapshot.reference.name,entry.snapshot.nutrients.energyKcal+' kcal · '+entry.snapshot.nutrients.proteinG+' g protein',entry.revision]) {
        const cell=document.createElement('td');cell.textContent=value;row.append(cell);
      }
      table.append(row);
    }
    const energy=selected.reduce((sum,e)=>sum+e.snapshot.nutrients.energyKcal,0),protein=selected.reduce((sum,e)=>sum+e.snapshot.nutrients.proteinG,0);
    get('current-records').replaceChildren(table,line(selected.length+' matching entries on selected day · '+Number(energy.toFixed(2))+' kcal · '+Number(protein.toFixed(2))+' g protein · showing up to 50'));

}
export function clearJournal() {
    generation++;
    records = [];
    templates = [];
    pending.clear();
    for (const id of ['journal-status', 'journal-summary', 'current-records', 'entry-history-result','food-library'])
        get(id).replaceChildren();
    for (const id of ['revise-form', 'template-form', 'context-form', 'goals-form'])
        get(id).reset();
    get('revision-entry').replaceChildren();
    get('template-choice').replaceChildren();
}
export async function refreshJournal() {
    const active = ++generation, q = day();
    if (historyDay !== q.localDate) {
        get('entry-history-result').replaceChildren();
        historyDay = q.localDate;
    }
    const features = await api('/api/features');
    if (active !== generation)
        return;
    if (!features.features.some(f => f.id === 'health-journal@1' && f.enabled)) {
        clearJournal();
        return;
    }
    const [data, meals, library] = await Promise.all([api('/api/day?' + new URLSearchParams({ date: q.localDate, zone: q.timeZone })), api('/api/templates'),api('/api/food/catalog')]);
    if (active !== generation)
        return;
    get('food-library').replaceChildren(...library.map(item=>line(item.name+' · '+item.preparation+' · per '+item.amount+' '+item.unit+': '+item.nutrients.energyKcal+' kcal / '+item.nutrients.proteinG+' g protein · '+item.version+' · '+item.provenance+' · aliases '+item.aliases.join(', '))));
    records = data.meals;
    templates = meals;
    const options = records.map(e => {
        const option = document.createElement('option');
        option.value = e.id;
        option.textContent = e.snapshot.quantity.amount + ' ' + e.snapshot.quantity.unit + ' ' + e.snapshot.reference.name + ' · revision ' + e.revision;
        return option;
    });
    get('revision-entry').replaceChildren(...options);
    drawRecords();
    get('template-choice').replaceChildren(...templates.map((t, i) => { const option = document.createElement('option'); option.value = String(i); option.textContent = t.name + ' · version ' + t.version; return option; }));
    const summary = data.summary, context = summary.context;
    let status = context ? context.mode + ' · ' + context.completeness : 'Day status has not been confirmed';
    if (context?.completeness === 'confirmed-zero' && records.length)
        status = 'Day status conflicts with recorded meals. Review the day context.';
    const totals = summary.nutrition.nutrients;
    get('journal-summary').textContent = status + (summary.goals ? ' · Recorded energy ' + (totals?.energyKcal ?? 'missing') + ' / ' + summary.goals.energyKcal + ' kcal · protein ' + (totals?.proteinG ?? 'missing') + ' / ' + summary.goals.proteinG + ' g' : ' · Set your own targets if useful');
    if (context)
        for (const key of ['mode', 'completeness', 'note'])
            get('context-form').elements[key].value = context[key];
    else
        get('context-form').reset();
    if (summary.goals)
        for (const key of ['energyKcal', 'proteinG'])
            get('goals-form').elements[key].value = summary.goals[key];
    else
        get('goals-form').reset();
}
export function initJournal(reload) {
    function form(id, path, build) {
        get(id).addEventListener('submit', async (event) => {
            event.preventDefault();
            const button = event.target.querySelector('button');
            button.disabled = true;
            const active = generation;
            try {
                const body = build(new FormData(event.target)), signature = JSON.stringify(body);
                let request = pending.get(id);
                if (!request || request.signature !== signature) {
                    request = { signature, body: { ...body, idempotencyKey: crypto.randomUUID() } };
                    pending.set(id, request);
                }
                // Context and goal writes append a value revision and do not require a retry receipt.
                await api(path, ['context-form', 'goals-form'].includes(id) ? body : request.body);
                pending.delete(id);
                if (active !== generation)
                    return;
                await reload();
                if (id === 'revise-form') {
                    const history = await api('/api/food/history', { entryId: body.entryId });
                    if (generation === active + 1)
                        get('entry-history-result').replaceChildren(...history.map(e => line('Revision ' + e.revision + ' · ' + (e.deleted ? 'Deleted' : e.snapshot.quantity.amount + ' ' + e.snapshot.quantity.unit + ' ' + e.snapshot.reference.name))));
                }
                get('journal-status').textContent = 'Saved. Current totals refreshed.';
            }
            catch (error) {
                if (active === generation)
                    get('journal-status').textContent = error.message;
            }
            finally {
                button.disabled = false;
            }
        });
    }
    form('revise-form', '/api/food/revise', fields => {
        const entry = records.find(e => e.id === fields.get('entryId'));
        if (!entry)
            throw new Error('Choose a current entry.');
        return { entryId: entry.id, expectedRevision: entry.revision, action: fields.get('action'), ...(fields.get('action') === 'replace' ? { text: fields.get('text') } : {}) };
    });
    form('template-form', '/api/templates/save', fields => ({ name: fields.get('name'), items: String(fields.get('items')).split(/\r?\n/).map(t => t.trim()).filter(Boolean) }));
    form('template-log-form', '/api/templates/log', () => {
        const t = templates[Number(get('template-choice').value)];
        if (!t)
            throw new Error('Save a usual meal first.');
        return { name: t.name, version: t.version, occurredAt: new Date(day().localDate + 'T12:00:00').toISOString(), timeZone: day().timeZone };
    });
    form('context-form', '/api/context', fields => ({ ...day(), value: Object.fromEntries(fields) }));
    form('goals-form', '/api/goals', fields => ({ value: { energyKcal: Number(fields.get('energyKcal')), proteinG: Number(fields.get('proteinG')) } }));
    get('day-history').onclick = async () => {
        const active = generation;
        try {
            const history = await api('/api/food/history', day());
            if (active === generation)
                get('entry-history-result').replaceChildren(...history.map(e => line(e.snapshot.reference.name + ' · revision ' + e.revision + ' · ' + (e.deleted ? 'Deleted' : e.snapshot.quantity.amount + ' ' + e.snapshot.quantity.unit))));
        }
        catch (error) {
            if (active === generation)
                get('journal-status').textContent = error.message;
        }
    };
    get('record-filter').addEventListener('input', drawRecords);
    get('record-sort').addEventListener('change',drawRecords);
    get('entry-history').onclick = async () => {
        const active = generation;
        try {
            const history = await api('/api/food/history', { entryId: get('revision-entry').value });
            if (active === generation)
                get('entry-history-result').replaceChildren(...history.map(e => line('Revision ' + e.revision + ' · ' + (e.deleted ? 'Deleted' : e.snapshot.quantity.amount + ' ' + e.snapshot.quantity.unit + ' ' + e.snapshot.reference.name))));
        }
        catch (error) {
            if (active === generation)
                get('journal-status').textContent = error.message;
        }
    };
}
