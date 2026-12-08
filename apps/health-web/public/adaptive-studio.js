const byId = id => document.getElementById(id);
const demoDay = '2026-11-21', demoZone = 'Asia/Kolkata';
let clarificationRequest = null;
let current = null, saved = null, revision = 0, history = [], epoch = 0, dirty = false, pending = null, pendingBuild = null, activeProposal = null;
const seenBuildStates = new Map(), seenNotifications = new Set();
document.querySelector('.chat-card').append(document.querySelector('.preview-shell'), byId('build-panel'));
const node = (tag, className = '', text) => { const result = document.createElement(tag); result.className = className; if (text !== undefined) result.textContent = text; return result; };
function showError(message = '') { byId('global-error').hidden = !message; byId('global-error').textContent = message; }
async function api(path, data) { const options = data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }; if (path === '/api/adaptive/plan') options.signal = globalThis.AbortSignal.timeout(120000); const response = await fetch(path, options); const result = await response.json(); if (!response.ok) { const error = new Error(result.error ?? `Request failed (${response.status})`); error.status = response.status; error.body = result; throw error; } return result; }
function screen(signedIn, username = '') { byId('login').hidden = signedIn; byId('studio').hidden = !signedIn; byId('logout').hidden = !signedIn; byId('account').textContent = username; if (!signedIn) { current = saved = pending = pendingBuild = activeProposal = clarificationRequest = null; history = []; dirty = false; revision = 0; lastBuildSignature = null; seenBuildStates.clear(); seenNotifications.clear(); byId('plan-review').hidden = true; byId('build-review').hidden = true; byId('build-list').replaceChildren(); byId('notification-list').replaceChildren(); byId('view-list').replaceChildren(); const log = byId('chat-log'); for (const message of [...log.querySelectorAll('.chat-message')]) message.remove(); log.append(node('p', 'chat-message assistant', 'Tell me what you want to see or change. I’ll show the proposed dashboard before applying it.')); byId('status').textContent = 'Ready for a request.'; byId('timing').textContent = ''; byId('draft-state').textContent = 'Unsaved'; renderEmpty(); } }
function chat(role, message) { const item = node('p', `chat-message ${role}`, message); byId('chat-log').append(item); item.scrollIntoView({ block: 'nearest' }); }
function offerBuild(requestText) {
  const item = node('div', 'chat-message assistant');
  item.append(node('p', '', 'A bounded missing LEGO recipe is available. The current dashboard remains usable while it is verified.'));
  const button = node('button', 'secondary', 'Review separate LEGO build');
  button.type = 'button';
  button.addEventListener('click', async () => { try { await prepareBuild(requestText); } catch (error) { showError(error.message); } });
  item.append(button);
  byId('chat-log').append(item);
  item.scrollIntoView({ block: 'nearest' });
}
function renderEmpty() { const box = node('div', 'empty'), content = node('div'); content.append(node('h2', '', 'Your composed page will appear here.'), node('p', '', 'The composer chooses trusted LEGOs; the server validates every join before data is fetched.')); box.append(content); byId('dashboard').replaceChildren(box); byId('save').disabled = true; }
function aggregate(rows, field, kind) { const values = rows.map(row => row[field]).filter(value => typeof value === 'number'); if (!values.length) return null; if (kind === 'sum') return values.reduce((a, b) => a + b, 0); if (kind === 'average') return values.reduce((a, b) => a + b, 0) / values.length; return values.at(-1); }
function formatValue(value, format, row) { if (value === null || value === undefined) return '—'; if (format === 'currency') return new Intl.NumberFormat('en-IN', { style: 'currency', currency: row.currency ?? 'INR', maximumFractionDigits: 0 }).format(value / 100); if (format === 'number') return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 }).format(value); return String(value); }
function shell(component) { const card = node('article', `lego component-${component.lego.split('.')[1].split('@')[0]}`); card.dataset.component = component.id; card.style.gridColumn = `${component.placement.column} / span ${component.placement.span}`; card.style.gridRow = String(component.placement.row); card.style.setProperty('--mobile-span', component.placement.mobileSpan); return card; }
function lineChart(component, rows) { const card = shell(component); card.append(node('h3', '', component.title)); const numeric = rows.map(row => row[component.yField]).filter(value => typeof value === 'number'); if (!numeric.length) { card.append(node('p', 'coverage', 'No observed values in this period.')); return card; } const min = Math.min(...numeric), max = Math.max(...numeric), width = 600, height = 210, pad = 24; const points = rows.map((row, index) => { const value = row[component.yField]; if (typeof value !== 'number') return null; const x = pad + index * ((width - pad * 2) / Math.max(1, rows.length - 1)); const y = height - pad - ((value - min) / Math.max(.1, max - min)) * (height - pad * 2); return `${x},${y}`; }).filter(Boolean); const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', `0 0 ${width} ${height}`); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', rows.map(row => `${row[component.xField]} ${row[component.yField] ?? 'unobserved'}`).join(', ')); const line = document.createElementNS(svg.namespaceURI, 'polyline'); line.setAttribute('points', points.join(' ')); line.setAttribute('class', 'line'); svg.append(line); for (const point of points) { const [cx, cy] = point.split(','), dot = document.createElementNS(svg.namespaceURI, 'circle'); dot.setAttribute('cx', cx); dot.setAttribute('cy', cy); dot.setAttribute('r', '5'); svg.append(dot); } card.append(svg, node('p', 'coverage', `${rows.length} calendar points · ${component.unit}`)); return card; }
function barChart(component, rows) { const card = shell(component); card.append(node('h3', '', component.title)); const max = Math.max(1, ...rows.map(row => Math.abs(Number(row[component.yField]) || 0))); for (const row of rows) { const wrap = node('div', 'category'); wrap.append(node('span', '', String(row[component.xField]))); const track = node('span', 'bar'), fill = node('i'); fill.style.width = `${Math.max(2, Math.abs(Number(row[component.yField]) || 0) / max * 100)}%`; track.append(fill); wrap.append(track, node('span', '', formatValue(row[component.yField], component.unit.includes('minor') ? 'currency' : 'number', row))); card.append(wrap); } if (!rows.length) card.append(node('p', 'coverage', 'No rows are available.')); return card; }
function table(component, rows) { const card = shell(component); card.append(node('h3', '', component.title)); const scroll = node('div', 'table-scroll'), tableNode = node('table'), head = node('thead'), heading = node('tr'); for (const column of component.columns) heading.append(node('th', '', column.label)); head.append(heading); const body = node('tbody'); for (const row of rows) { const record = node('tr'); for (const column of component.columns) record.append(node('td', '', formatValue(row[column.field], column.format, row))); body.append(record); } tableNode.append(head, body); scroll.append(tableNode); card.append(scroll); return card; }
function form(component, readOnly = false) { const card = shell(component); card.append(node('h3', '', component.title)); const formNode = node('form', 'lego-form'), isWeight = component.action === 'health.weight.add@1', input = node('input'); input.name = isWeight ? 'weightKg' : 'text'; input.type = isWeight ? 'number' : 'text'; if (isWeight) input.step = '0.1'; input.placeholder = isWeight ? '82.5 kg' : '150g chicken and 1 cup rice'; input.required = true; input.disabled = true; const button = node('button', '', component.submitLabel); button.disabled = true; formNode.append(input, button); if (readOnly) { formNode.append(node('p', 'read-only-note', 'Read-only demonstration. No Food or Weight row is written from a preview.')); } else { const log = node('button', 'secondary', 'Log an entry'); log.type = 'button'; log.addEventListener('click', () => { input.disabled = false; button.disabled = false; log.remove(); input.focus(); }); formNode.append(log); } formNode.addEventListener('submit', async event => { event.preventDefault(); if (readOnly) return; button.disabled = true; try { const value = new FormData(formNode).get(input.name), common = { occurredAt: `${demoDay}T12:00:00+05:30`, timeZone: demoZone, idempotencyKey: `adaptive-${component.id}-${crypto.randomUUID()}` }; await api(isWeight ? '/api/weight' : '/api/food', isWeight ? { ...common, weightKg: Number(value) } : { ...common, text: value }); byId('status').textContent = 'Entry saved through its owner-scoped action LEGO.'; await render(current); formNode.reset(); } catch (error) { showError(error.message); } finally { button.disabled = false; } }); card.append(formNode); return card; }
function rawWeightChart(component, rows) {
  const box = shell(component);
  box.append(node('h3', '', component.title));
  const observed = rows.filter(row => row.observed && typeof row.weightKg === 'number');
  const missing = rows.filter(row => !row.observed || row.weightKg === null);
  const summary = node('p', 'coverage', `${observed.length} observed · ${missing.length} missing · ${component.unit}`);
  if (observed.length === 0) { box.append(summary, node('p', '', 'No raw weigh-ins in this window.')); return box; }
  const width = 360, height = 140, pad = 16;
  const values = observed.map(row => row.weightKg);
  const min = Math.min(...values), max = Math.max(...values);
  const span = max - min || 1;
  const x = index => pad + (index / Math.max(rows.length - 1, 1)) * (width - pad * 2);
  const y = value => height - pad - ((value - min) / span) * (height - pad * 2);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${component.title}: ${observed.length} raw weigh-ins, ${missing.length} missing days, from ${min} to ${max} ${component.unit}`);
  const points = rows.map((row, index) => row.observed && typeof row.weightKg === 'number' ? `${x(index)},${y(row.weightKg)}` : null).filter(Boolean);
  if (points.length > 1) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    line.setAttribute('points', points.join(' '));
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-width', '2');
    svg.append(line);
  }
  rows.forEach((row, index) => {
    if (row.observed && typeof row.weightKg === 'number') {
      const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.setAttribute('cx', String(x(index))); dot.setAttribute('cy', String(y(row.weightKg)));
      dot.setAttribute('r', '3'); dot.setAttribute('fill', 'currentColor');
      svg.append(dot);
    } else {
      const gap = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      gap.setAttribute('x', String(x(index))); gap.setAttribute('y', String(height - 4));
      gap.setAttribute('font-size', '9'); gap.setAttribute('text-anchor', 'middle');
      gap.setAttribute('fill', 'currentColor'); gap.setAttribute('opacity', '0.45');
      gap.textContent = '·';
      svg.append(gap);
    }
  });
  box.append(svg, summary);
  const table = node('table', 'raw-weight-table');
  const head = node('tr');
  for (const heading of ['Date', 'Weight', 'Observed']) head.append(node('th', '', heading));
  table.append(head);
  for (const row of rows) {
    const tr = node('tr');
    tr.append(node('td', '', row.localDate), node('td', '', row.weightKg === null ? 'missing' : `${row.weightKg} ${component.unit}`), node('td', '', row.observed ? 'yes' : 'no'));
    table.append(tr);
  }
  box.append(table);
  return box;
}
async function render(spec, target = null, readOnly = target !== null || dirty) { const result = await api('/api/adaptive/data', { pageSpec: spec, day: { localDate: demoDay, timeZone: demoZone } }), data = new Map(result.queries.map(query => [query.id, query])), items = []; for (const component of [...spec.components].sort((a, b) => a.placement.row - b.placement.row || a.placement.column - b.placement.column)) { if (component.lego === 'ui.heading@1' || component.lego === 'ui.text@1') { const item = shell(component); item.append(node(component.lego === 'ui.heading@1' ? 'h2' : 'p', '', component.text)); items.push(item); continue; } if (component.lego === 'ui.form@1') { items.push(form(component, readOnly || target !== null)); continue; } const rows = data.get(component.query)?.rows ?? []; if (component.lego === 'ui.kpi@1') { const item = shell(component); item.append(node('p', 'eyebrow', component.title), node('p', 'big-number', `${formatValue(aggregate(rows, component.valueField, component.aggregation), 'number', {})} ${component.unit}`)); items.push(item); } if (component.lego === 'ui.line-chart@1') items.push(lineChart(component, rows)); if (component.lego === 'ui.raw-weight-line-chart@1') items.push(rawWeightChart(component, rows)); if (component.lego === 'ui.bar-chart@1') items.push(barChart(component, rows)); if (component.lego === 'ui.table@1') items.push(table(component, rows)); } if (target) target.replaceChildren(...items); else { byId('preview-title').textContent = spec.title; byId('dashboard').replaceChildren(...items); byId('save').disabled = !dirty || !activeProposal; byId('undo').disabled = history.length === 0; } return result; }
function renderEvidence(plan, data) { const dl = node('dl'), rows = [['Planner', plan.planner], ['Model response', plan.model ?? 'none'], ['Mode', plan.fallback ? `Fallback · ${plan.failure}` : 'Model-backed'], ['Total compose time', `${plan.elapsedMs} ms`], ['Agent steps', plan.trace.map(step => `${step.kind}:${step.name} (${step.durationMs} ms)`).join(' → ')], ['Data capabilities', data.queries.map(query => query.source).join(', ')], ['Data sent to model', 'No — schemas and synthetic examples only']]; for (const [term, value] of rows) dl.append(node('dt', '', term), node('dd', '', value)); byId('evidence').replaceChildren(dl); }
function renderGaps(gaps) { byId('gap-panel').hidden = gaps.length === 0; byId('gaps').replaceChildren(...gaps.map(gap => { const item = node('div', 'gap-item'); item.append(node('strong', '', gap.kind.replaceAll('-', ' ')), node('span', '', gap.description)); return item; })); }
async function compose(request) { if (!clarificationRequest && !/\b(show|build|add|make|change|create|enhance|move|remove|display|visualize|chart|table|dashboard|view)\b/i.test(String(request))) { chat('user', String(request)); try { const answer = await api('/api/adaptive/chat', { request: String(request) }); chat('assistant', answer.reply); byId('status').textContent = `Conversation answered by ${answer.model ?? 'configured assistant'}.`; } catch (error) { showError(error.message); } return; } if (clarificationRequest) { request = `${clarificationRequest}. User clarified: ${request}`; clarificationRequest = null; } const requestId = ++epoch; pending = null; byId('plan-review').hidden = true; byId('compose').disabled = true; showError(); chat('user', request); byId('status').textContent = 'Reviewing available data and LEGOs…'; try { const plan = await api('/api/adaptive/plan', { request, current }); if (requestId !== epoch) return; if (plan.status === 'clarify') { clarificationRequest = plan.planner === 'clarification-policy' ? request : null; chat('assistant', plan.question); byId('status').textContent = 'Answer the question to continue.'; return; } pending = { plan, requestId, base: current, request }; const sources = plan.pageSpec.queries.map(query => query.source); const legos = plan.pageSpec.components.map(component => component.lego); byId('plan-summary').textContent = `I understood: ${request}. I propose ${plan.pageSpec.components.length} components using ${[...new Set(legos)].join(', ')}.`; byId('plan-sources').textContent = `Data sources: ${[...new Set(sources)].join(', ')}. ${plan.fallback ? 'Deterministic composer used.' : `Model ${plan.model} used.`}`; byId('plan-gaps').textContent = plan.gaps.length ? `Missing support: ${plan.gaps.map(gap => gap.description).join(' ')}` : 'All requested pieces are available in this preview.'; byId('chat-log').append(byId('plan-review')); byId('plan-review').hidden = false; byId('confirm-plan').disabled = false; byId('confirm-plan').textContent = plan.gaps.length ? 'Preview available dashboard' : 'Confirm and preview'; renderGaps(plan.gaps); chat('assistant', `${byId('plan-summary').textContent}\n${byId('plan-gaps').textContent}\n${plan.gaps.length ? 'I can show the supported part now. The missing part needs a reviewed LEGO/data capability; your saved page stays unchanged until you save.' : 'Confirm to render the private preview.'}`); byId('status').textContent = plan.gaps.length ? 'Preview the supported part; the missing part remains pending.' : 'Review the proposed change, then confirm or revise.'; byId('plan-review').scrollIntoView({ block: 'nearest' }); } catch (error) { showError(error.message); byId('status').textContent = 'The previous usable page is unchanged.'; } finally { if (requestId === epoch) byId('compose').disabled = false; } }
byId('confirm-plan').addEventListener('click', async () => { const choice = pending; if (!choice || choice.requestId !== epoch || choice.base !== current) return; byId('confirm-plan').disabled = true; try { const confirmed = await api('/api/adaptive/confirm', { challenge: choice.plan.challenge, name: byId('layout-name').value.trim(), request: choice.request }); if (choice.requestId !== epoch) return; pending = null; activeProposal = confirmed.proposalId ? { id: confirmed.proposalId, digest: confirmed.proposalDigest, expiresAt: confirmed.expiresAt, baseRevision: confirmed.baseRevision } : null; byId('plan-review').hidden = true; history.push(current); current = confirmed.pageSpec; dirty = true; const data = await render(current); renderEvidence(choice.plan, data); renderGaps(choice.plan.gaps); byId('timing').textContent = `${choice.plan.elapsedMs} ms planning`; byId('draft-state').textContent = choice.plan.fallback ? 'Validated fallback preview' : `Model preview · ${choice.plan.model}`; byId('status').textContent = choice.plan.gaps.length ? 'Partial preview ready. Missing capabilities are still pending.' : 'Private preview ready. Save this layout to keep it.'; byId('dashboard').scrollIntoView({ block: 'start', behavior: 'smooth' }); chat('assistant', `Preview ready: ${current.title}. You can ask for another change, save the layout, or undo.`); if (choice.plan.gaps.some(gap => gap.buildRecipeId)) offerBuild(choice.request); } catch (error) { if (pending === null && history.length) { current = history.pop(); dirty = true; } showError(error.message); } finally { byId('confirm-plan').disabled = false; } });
byId('revise-plan').addEventListener('click', () => { pending = null; byId('plan-review').hidden = true; byId('request').focus(); chat('assistant', 'What would you like to change in the proposal?'); });
async function refreshSaved({ preserveDraft = false } = {}) { const result = await api(`/api/adaptive/pages?name=${encodeURIComponent(byId('layout-name').value.trim())}`); saved = result.pageSpec; revision = result.revision; if (result.recovery) { byId("status").textContent = result.recovery; chat("assistant", result.recovery); } if (preserveDraft && dirty) { byId('save').disabled = false; byId('draft-state').textContent = revision ? `Unsaved preview · target has revision ${revision}` : 'Unsaved preview · new layout'; return; } current = saved; dirty = false; history = []; if (current) { await render(current); byId('draft-state').textContent = `Saved revision ${revision}`; } else renderEmpty(); }
byId('login-form').addEventListener('submit', async event => { event.preventDefault(); const button = event.currentTarget.querySelector('button'); button.disabled = true; try { const result = await api('/api/login', Object.fromEntries(new FormData(event.currentTarget))); screen(true, result.username); const catalog = await api('/api/adaptive/catalog'); byId('catalog-summary').textContent = `${Object.keys(catalog.data).length} data · ${Object.keys(catalog.components).length} UI · ${Object.keys(catalog.actions).length} action LEGOs`; await refreshSaved(); await loadBuilds(); await loadNotifications(); await loadViews(); } catch (error) { showError(error.message); } finally { button.disabled = false; } });
byId('request-form').addEventListener('submit', event => { event.preventDefault(); void compose(new FormData(event.currentTarget).get('request')); });
for (const button of document.querySelectorAll('[data-request]')) button.addEventListener('click', () => { byId('request').value = button.dataset.request; void compose(button.dataset.request); });
byId('undo').addEventListener('click', async () => { current = history.pop(); dirty = true; if (current) await render(current); else renderEmpty(); byId('draft-state').textContent = 'Unsaved preview'; });
byId('discard').addEventListener('click', async () => { epoch++; current = saved; history = []; dirty = false; activeProposal = null; if (current) await render(current); else renderEmpty(); byId('draft-state').textContent = saved ? `Saved revision ${revision}` : 'Unsaved'; });
async function loadViews() {
  try {
    const result = await api('/api/adaptive/views');
    const list = byId('view-list');
    list.replaceChildren();
    if (!result.views.length) { list.append(node('p', 'build-empty', 'No saved views yet.')); return; }
    for (const view of result.views) {
      const open = node('button', 'secondary', `${view.name} · revision ${view.revision}`);
      open.type = 'button';
      open.addEventListener('click', async () => {
        try {
          byId('layout-name').value = view.name;
          await refreshSaved();
          byId('status').textContent = `Opened ${view.name} · revision ${revision}.`;
        } catch (error) { showError(error.message); }
      });
      list.append(open);
    }
  } catch (error) { showError(error.message); }
}
byId('dismiss').addEventListener('click', async () => {
  if (!activeProposal) { showError('No proposal to dismiss.'); return; }
  try {
    await api('/api/adaptive/views/dismiss', { proposalId: activeProposal.id });
    activeProposal = null; dirty = false; current = saved; history = [];
    if (current) await render(current); else renderEmpty();
    byId('draft-state').textContent = saved ? `Saved revision ${revision}` : 'Unsaved';
    byId('status').textContent = 'Proposal dismissed. Your saved view is unchanged.';
    chat('assistant', 'Dismissed the proposal. Your saved view is unchanged.');
  } catch (error) { showError(error.message); }
});
byId('adjust').addEventListener('click', async () => {
  if (activeProposal) {
    try { await api('/api/adaptive/views/dismiss', { proposalId: activeProposal.id }); } catch { /* superseded by the next proposal */ }
    activeProposal = null;
  }
  dirty = false; current = saved; history = [];
  if (current) await render(current); else renderEmpty();
  byId('request').focus();
  chat('assistant', 'What would you like to change? A new proposal will replace the previous one.');
});
byId('save').addEventListener('click', async event => { const button = event.currentTarget; if (!activeProposal) { showError('Review the proposal before saving it as your view.'); return; } button.disabled = true; try { const name = byId('layout-name').value.trim(); const result = await api('/api/adaptive/views/save', { proposalId: activeProposal.id, name, expectedRevision: revision }); revision = result.revision; saved = globalThis.structuredClone(result.pageSpec); current = saved; dirty = false; activeProposal = null; history = []; byId('draft-state').textContent = `Saved revision ${revision}`; byId('status').textContent = result.repeated ? 'This proposal was already saved; the same revision was returned.' : 'Saved as your view. Reload or reopen it from My views.'; chat('assistant', `Saved as ${name} · revision ${revision}.`); await loadViews(); } catch (error) { if (error.status === 409 && error.body?.pageSpec) { showError('Another tab saved a newer revision. The newer view is shown so you can compare.'); byId('status').textContent = 'Recoverable conflict: reloading the newer saved revision.'; await refreshSaved(); } else showError(error.message); } finally { button.disabled = !dirty; } });
byId('logout').addEventListener('click', async () => { epoch++; await api('/api/logout', {}); screen(false); }); byId('layout-name').addEventListener('change', () => void refreshSaved({ preserveDraft: dirty }).catch(error => showError(error.message)));
let lastBuildSignature = null;
async function loadBuilds() {
  try {
    const result = await api('/api/adaptive/builds');
    const signature = JSON.stringify(result.requests.map(request => [request.id, request.status, request.review_packet_digest]));
    if (signature === lastBuildSignature) return;
    lastBuildSignature = signature;
    const scrollY = globalThis.scrollY;
    const list = byId('build-list');
    const expanded = new Set([...list.querySelectorAll('.build-item')]
      .filter(item => item.querySelector('details.review-packet')?.open).map(item => item.dataset.buildId));
    list.replaceChildren();
    if (!result.requests.length) { list.append(node('p', 'build-empty', 'No build requests yet.')); globalThis.scrollTo({ top: scrollY }); return; }
    for (const request of result.requests) {
      const previous = seenBuildStates.get(request.id);
      if (previous && previous !== request.status) chat('assistant', `Build ${request.id} changed to ${request.status}.${request.status === 'REVIEW_READY' ? ' Its signed review packet is below. It has not been released or enabled.' : request.status === 'FAILED' ? ` Reason: ${request.failure_reason ?? 'verification did not complete'}. Your saved view is available.` : ''}`);
      seenBuildStates.set(request.id, request.status);
      const row = node('div', 'build-item');
      row.dataset.buildId = request.id;
      row.append(node('strong', '', `${request.status} · revision ${request.page_revision}`), node('span', '', request.request_text));
      if (request.status === 'FAILED') row.append(node('small', '', `Reason: ${request.failure_reason ?? 'verification did not complete'}. Your saved view is available.`));
      if (request.review_packet) {
        const packet = reviewPacket(request.review_packet);
        packet.open = expanded.has(request.id);
        row.append(packet);
        if (request.review_packet_digest) row.append(node('small', '', `Sealed review digest: ${request.review_packet_digest}`));
      }
      if (['REQUESTED', 'JOB_CREATED', 'VERIFYING'].includes(request.status)) {
        const cancel = node('button', 'secondary', 'Cancel');
        cancel.type = 'button';
        cancel.addEventListener('click', async () => {
          cancel.disabled = true;
          try { await api('/api/adaptive/build/cancel', { id: request.id }); await loadBuilds(); byId('status').textContent = 'Build request cancelled at a safe boundary.'; }
          catch (error) { showError(error.message); }
          finally { cancel.disabled = false; }
        });
        row.append(cancel);
      }
      list.append(row);
    }
    globalThis.scrollTo({ top: scrollY });
  } catch (error) { showError(error.message); }
}

function reviewPacket(packet) {
  const details = node('details', 'review-packet');
  details.append(node('summary', '', 'Review packet · both candidates'));
  const body = node('div', 'review-packet-body');
  const gate = packet.approval
    ? `Approved by ${packet.approval.reviewerId} (${packet.approval.synthetic ? 'synthetic' : 'reviewer'})`
    : 'Approval gate: awaiting independent reviewer decision';
  body.append(node('p', 'review-gate', gate));
  if (packet.request) body.append(node('p', '', `Request ${packet.request.pageName} · revision ${packet.request.pageRevision} · owner ${packet.request.owner}`));
  for (const candidate of packet.candidates ?? []) {
    const item = node('div', 'review-candidate');
    item.append(
      node('strong', '', `${candidate.role} · ${candidate.legoId ?? candidate.kind}`),
      node('span', '', `${candidate.status} · artifact ${candidate.artifactDigest ? candidate.artifactDigest.slice(0, 22) : 'missing'} · manifest ${candidate.manifestDigest ? candidate.manifestDigest.slice(0, 22) : 'missing'}`)
    );
    body.append(item);
  }
  if (packet.verifier) body.append(node('p', '', `Pinned verifier: ${packet.verifier.keyId}`));
  if (packet.registry?.length) body.append(node('p', '', `Registry: ${packet.registry.map(item => `${item.legoId} ${item.lifecycleState}`).join(' · ')}`));
  if (packet.negativeResults?.length) {
    const passed = packet.negativeResults.filter(item => item.passed).length;
    body.append(node('p', '', `Negative checks: ${passed}/${packet.negativeResults.length} passed`));
  }
  details.append(body);
  return details;
}
async function loadNotifications() {
  try {
    const result = await api('/api/adaptive/notifications');
    const list = byId('notification-list');
    list.replaceChildren();
    if (!result.notifications.length) { list.append(node('p', 'build-empty', 'No preview-ready notifications for this account.')); return; }
    for (const notification of result.notifications) {
      if (!seenNotifications.has(notification.id)) {
        seenNotifications.add(notification.id);
        chat('assistant', `A private enhanced dashboard preview is ready: ${notification.title}. Compare it below before choosing whether to opt in.`);
      }
      const card = node('div', 'notification-card');
      card.append(node('strong', '', notification.title), node('p', '', notification.body));
      const comparison = node('div', 'comparison');
      const compareButton = node('button', 'secondary', 'Compare current and enhanced dashboards'); compareButton.type = 'button';
      compareButton.addEventListener('click', async () => {
        compareButton.disabled = true;
        try {
          const oldPane = node('div', 'comparison-pane'), newPane = node('div', 'comparison-pane');
          oldPane.append(node('h4', '', `Current · revision ${notification.old_page_revision}`));
          newPane.append(node('h4', '', 'Enhanced preview · registered LEGOs'));
          const oldGrid = node('div', 'dashboard-grid'), newGrid = node('div', 'dashboard-grid');
          oldPane.append(oldGrid); newPane.append(newGrid); comparison.replaceChildren(oldPane, newPane);
          if (notification.old_page_spec) await render(notification.old_page_spec, oldGrid); else oldGrid.append(node('p', '', 'No saved dashboard at the requested revision.'));
          await render(notification.new_page_spec, newGrid);
        } catch (error) { showError(error.message); } finally { compareButton.disabled = false; }
      });
      card.append(compareButton, comparison);
      const optIn = node('button', '', 'Opt in to this registered LEGO');
      optIn.type = 'button';
      optIn.addEventListener('click', async () => {
        optIn.disabled = true;
        try {
          await api('/api/adaptive/registered/select', { registryId: notification.registry_id });
          await api('/api/adaptive/optin', { registryId: notification.registry_id, enabled: true });
          byId('status').textContent = 'Enabled for your account. Other accounts remain unchanged.';
          await loadNotifications();
        } catch (error) { showError(error.message); }
        finally { optIn.disabled = false; }
      });
      card.append(optIn);
      list.append(card);
    }
  } catch (error) { showError(error.message); }
}
async function prepareBuild(requestText) {
  const command = { pageName: byId('layout-name').value.trim() || 'Adaptive review', pageRevision: revision, requestText: String(requestText) };
  const planned = await api('/api/adaptive/build/plan', command);
  pendingBuild = { ...command, challenge: planned.challenge };
  byId('build-summary').textContent = `${planned.plan.summary} Candidate jobs: ${planned.plan.jobs.map(job => job.role).join(' + ')}. Current page revision: ${revision}.`;
  byId('build-review').hidden = false;
  byId('build-review').scrollIntoView({ block: 'nearest' });
  chat('assistant', `I can verify ${planned.plan.requestedCapability} in the synthetic builder. Review the separate build confirmation; your saved page will stay unchanged.`);
}
byId('build-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    const requestText = new FormData(event.currentTarget).get('buildRequest');
    await prepareBuild(requestText);
  } catch (error) { showError(error.message); }
  finally { button.disabled = false; }
});
byId('confirm-build').addEventListener('click', async () => {
  if (!pendingBuild) return;
  const command = pendingBuild;
  pendingBuild = null;
  byId('confirm-build').disabled = true;
  try {
    const result = await api('/api/adaptive/build', command);
    byId('build-review').hidden = true;
    byId('status').textContent = 'Build requested for this account. Verification and human review are separate steps.';
    chat('assistant', `Build ${result.id} is ${result.status}. I will show its verified status here; nothing has been released.`);
    await loadBuilds();
    await loadNotifications();
  } catch (error) { showError(error.message); }
  finally { byId('confirm-build').disabled = false; }
});
byId('cancel-build').addEventListener('click', () => { pendingBuild = null; byId('build-review').hidden = true; chat('assistant', 'Keeping your current page. No missing-LEGO build was submitted.'); });
byId('refresh-builds').addEventListener('click', () => { void loadBuilds(); void loadNotifications(); });
try { const session = await api('/api/session'); screen(true, session.username); const catalog = await api('/api/adaptive/catalog'); byId('catalog-summary').textContent = `${Object.keys(catalog.data).length} data · ${Object.keys(catalog.components).length} UI · ${Object.keys(catalog.actions).length} action LEGOs`; await refreshSaved(); await loadBuilds(); await loadNotifications(); await loadViews(); } catch (error) { screen(false); if (error.message !== 'Sign in to continue') showError(error.message); }
globalThis.setInterval(() => { if (!byId('studio').hidden && document.visibilityState === 'visible') { void loadBuilds(); void loadNotifications(); } }, 2500);
