import {refreshAppearance} from './appearance.js';
import {refreshEvolution} from './evolution.js';
import {refreshJournal} from './journal.js';
import { initDesigner, renderPage, layoutIssue } from './designer.js';
const get = id => document.getElementById(id);
const initial = () => ({ schemaVersion: 1, widgets: ['energy', 'protein', 'meals', 'weight7', 'weight28', 'foodLog', 'weightLog'].map(metric => ({ metric, size: 'regular' })) });
let view = initial(), history = [], epoch = 0, busy = false;
let viewIdentity = 0;
let rendered = new Map(), loadedRevision = null;
const formWidgets = { foodLog: get('food-widget'), weightLog: get('weight-widget') };
const status = message => { get('view-status').textContent = message; };
const designer = initDesigner(() => view, async next => changeView(next, 'Page design validated'), () => enabledFeatures);
let editorSource;
let enabledFeatures = [];
const formatMoney = (minor, currency) => new Intl.NumberFormat('en-IN', { style: 'currency', currency, currencyDisplay: 'symbol', minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(minor / 100);
const monthLabel = month => new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(month + '-01T00:00:00Z'));
const formatWeight = value => value === null || value === undefined ? 'Unknown' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value) + ' kg';
function monthlyTable(headers, rows, caption) {
  const table = document.createElement('table');
  table.className = 'finance-table';
  const head = document.createElement('tr');
  for (const label of headers) { const th = document.createElement('th'); th.textContent = label; head.append(th); }
  const thead = document.createElement('thead'); thead.append(head); table.append(thead);
  const body = document.createElement('tbody');
  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const cell of row) { const td = document.createElement('td'); td.textContent = cell; tr.append(td); }
    body.append(tr);
  }
  table.append(body);
  if (caption) { const cap = document.createElement('caption'); cap.className = 'finance-note'; cap.textContent = caption; table.append(cap); }
  return table;
}
function combinedPanel(combined) {
  const panel = document.createElement('div'); panel.className = 'finance-panel combined-panel';
  const section = document.createElement('section'); section.className = 'finance-section';
  const heading = document.createElement('h3'); heading.textContent = 'Monthly spending beside observed weight'; section.append(heading);
  const spendByMonth = new Map(combined.spend.months.map(row => [row.month, row]));
  const weightByMonth = new Map(combined.weight.months.map(row => [row.month, row]));
  const months = combined.spend.months.map(row => row.month);
  const rows = months.map(month => {
    const spend = spendByMonth.get(month);
    const weight = weightByMonth.get(month);
    return [
      monthLabel(month),
      spend?.minorUnits === null || spend?.minorUnits === undefined ? 'Unknown' : formatMoney(spend.minorUnits, spend.currency),
      formatWeight(weight?.averageKg),
      weight ? String(weight.observedDays) + ' day(s)' : 'Unknown'
    ];
  });
  section.append(monthlyTable(['Month', 'Net spend', 'Observed weight', 'Weight coverage'], rows, 'Separate units: spending in INR and weight in kg. They are not added.'));
  const note = document.createElement('p'); note.className = 'finance-note';
  note.textContent = 'Weight is the mean of observed daily means. Missing days remain unknown. No causal link between spending and weight is claimed.';
  section.append(note);
  const trace = document.createElement('details'); trace.className = 'finance-trace';
  const summary = document.createElement('summary'); summary.textContent = 'How this comparison was built'; trace.append(summary);
  const list = document.createElement('ol');
  for (const step of combined.trace) { const item = document.createElement('li'); item.textContent = step.capability + ' · ' + step.destination + ' · ' + step.policy; list.append(item); }
  trace.append(list); section.append(trace);
  panel.append(section); return panel;
}
function weightPanel(weight) {
  const panel = document.createElement('div'); panel.className = 'finance-panel weight-panel';
  const section = document.createElement('section'); section.className = 'finance-section';
  const heading = document.createElement('h3'); heading.textContent = 'Monthly observed weight'; section.append(heading);
  const rows = weight.months.map(month => [monthLabel(month.month), formatWeight(month.averageKg), String(month.observedDays) + ' day(s)', month.coverage === 'observed' ? 'Observed' : 'Unknown']);
  section.append(monthlyTable(['Month', 'Observed average', 'Observed days', 'Coverage'], rows, 'Mean of observed daily means. Missing days are unknown, not zero.'));
  const note = document.createElement('p'); note.className = 'finance-note';
  note.textContent = 'Weight readings are not additive. Each observed day is averaged first, then those daily means are averaged.';
  section.append(note); panel.append(section); return panel;
}
async function api(path, data) {
  const response = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}
export function clearView() {
  viewIdentity++;
  setBusy(false);
  epoch++;
  enabledFeatures = [];
  get('feature-choices').replaceChildren();
  get('feature-status').textContent = '';
  view = initial();
  history = [];
  rendered.clear();
  Object.values(formWidgets).forEach(node => get('widget-library').append(node));
  get('widget-library').append(get('health-tools-widget'));
  get('view-widgets').replaceChildren();
  get('layout-name').value = 'Primary';
  get('layout-default').checked = false;
  get('saved-layouts').replaceChildren();
  loadedRevision = null;
  get('view-form').reset();
  get('page-designer').open = false;
  designer.reset();
  status('');
}

function financeCell(text) { const td = document.createElement('td'); td.textContent = text; return td; }
function financeHeader(labels) { const tr = document.createElement('tr'); for (const label of labels) { const th = document.createElement('th'); th.textContent = label; tr.append(th); } return tr; }
function financeNote(text) { const p = document.createElement('p'); p.className = 'finance-note'; p.textContent = text; return p; }
function financeComparison(finance) {
  const comparison = finance.comparisons.find(item => item.currency === finance.primaryCurrency) ?? finance.comparisons[0];
  if (!comparison) return financeNote('No comparable month is available.');
  const section = document.createElement('section'); section.className = 'finance-section';
  const heading = document.createElement('h3'); heading.textContent = 'Monthly comparison'; section.append(heading);
  const max = Math.max(1, ...comparison.rows.map(row => row.minorUnits ?? 0));
  const chart = document.createElement('div'); chart.className = 'finance-chart';
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', 'Monthly net spend: ' + comparison.rows.map(row => monthLabel(row.month) + ' ' + (row.minorUnits === null ? 'unavailable' : formatMoney(row.minorUnits, comparison.currency))).join(', '));
  for (const row of comparison.rows) {
    const line = document.createElement('div'); line.className = 'finance-row';
    const label = document.createElement('span'); label.textContent = monthLabel(row.month);
    const bar = document.createElement('div'); bar.className = 'finance-bar';
    const fill = document.createElement('span'); fill.style.width = row.minorUnits === null ? '0%' : Math.max(0, row.minorUnits / max * 100) + '%'; bar.append(fill);
    const amount = document.createElement('span'); amount.textContent = row.minorUnits === null ? 'Unavailable' : formatMoney(row.minorUnits, comparison.currency);
    line.append(label, bar, amount); chart.append(line);
  }
  section.append(chart);
  if (comparison.previousMinorUnits === null) section.append(financeNote('Comparison incomplete: ' + (comparison.previousMonth ? monthLabel(comparison.previousMonth) : 'the previous month') + ' is unavailable.'));
  else if (comparison.percentChange === null) section.append(financeNote(monthLabel(comparison.currentMonth) + ' vs ' + monthLabel(comparison.previousMonth) + ': ' + formatMoney(comparison.absoluteChangeMinorUnits ?? 0, comparison.currency) + ' absolute change; percentage undefined because the base is zero.'));
  else section.append(financeNote(monthLabel(comparison.currentMonth) + ' vs ' + monthLabel(comparison.previousMonth) + ': ' + formatMoney(comparison.absoluteChangeMinorUnits ?? 0, comparison.currency) + ' / ' + comparison.percentChange + '%'));
  const table = document.createElement('table'); table.className = 'finance-table';
  table.append(financeHeader(['Month', 'Net spend', 'Coverage', 'Note']));
  const body = document.createElement('tbody');
  for (const row of comparison.rows) {
    const tr = document.createElement('tr');
    tr.append(financeCell(monthLabel(row.month)), financeCell(row.minorUnits === null ? 'Unavailable' : formatMoney(row.minorUnits, comparison.currency)), financeCell(row.coverage), financeCell(row.note ?? ''));
    body.append(tr);
  }
  table.append(body); section.append(table);
  return section;
}
function financeCategories(finance) {
  const group = finance.categoriesByCurrency.find(item => item.currency === finance.primaryCurrency) ?? finance.categoriesByCurrency[0];
  if (!group || !group.categories.length) return financeNote('No category rows for this month.');
  const section = document.createElement('section'); section.className = 'finance-section';
  const heading = document.createElement('h3'); heading.textContent = 'Where the money went'; section.append(heading);
  const table = document.createElement('table'); table.className = 'finance-table';
  table.append(financeHeader(['Category', 'Net spend', 'Share']));
  const body = document.createElement('tbody');
  for (const category of group.categories) {
    const tr = document.createElement('tr');
    tr.append(financeCell(category.category), financeCell(formatMoney(category.minorUnits, category.currency)));
    const shareCell = document.createElement('td');
    const bar = document.createElement('div'); bar.className = 'finance-share';
    const fill = document.createElement('span'); fill.style.width = Math.max(0, Math.min(100, category.share)) + '%'; bar.append(fill);
    shareCell.append(bar, document.createTextNode(' ' + category.share + '%')); tr.append(shareCell); body.append(tr);
  }
  table.append(body); section.append(table);
  section.append(financeNote('Shares total ' + group.shareTotal + '% of ' + formatMoney(group.totalMinorUnits, group.currency) + '.'));
  return section;
}
function financeDrilldown(finance) {
  const details = document.createElement('details'); details.className = 'finance-drilldown';
  const summary = document.createElement('summary'); summary.textContent = 'Drilldown · ' + finance.drilldown.entries.length + ' entries'; details.append(summary);
  const list = document.createElement('ul');
  for (const entry of finance.drilldown.entries) {
    const item = document.createElement('li'); item.textContent = entry.sourceId + ' · ' + entry.localDate + ' · ' + entry.kind + ' · ' + (entry.category ?? 'Uncategorized') + ' · ' + formatMoney(entry.spendMinorUnits, entry.currency); list.append(item);
  }
  details.append(list);
  if (finance.drilldown.duplicatesSuppressed) details.append(financeNote(finance.drilldown.duplicatesSuppressed + ' duplicate source row(s) counted once.'));
  if (finance.drilldown.excluded.length) details.append(financeNote('Excluded from spend: ' + finance.drilldown.excluded.map(entry => entry.kind + ' ' + formatMoney(entry.minorUnits, entry.currency)).join(', ') + '.'));
  return details;
}
function financeObservations(finance) {
  if (!finance.observations.length) return financeNote('No category or refund observation for this month.');
  const section = document.createElement('section'); section.className = 'finance-section';
  const heading = document.createElement('h3'); heading.textContent = 'Observations'; section.append(heading);
  const list = document.createElement('ul');
  for (const observation of finance.observations) {
    const item = document.createElement('li'); item.textContent = formatMoney(observation.minorUnits, observation.currency) + ' ' + observation.label.toLowerCase() + ' (' + observation.sourceIds.join(', ') + ')'; list.append(item);
  }
  section.append(list, financeNote('No budget is set, so no overspending claim is made. These are record observations, not rules.'));
  return section;
}
function financePortfolio(finance) {
  const section = document.createElement('section'); section.className = 'finance-section';
  const heading = document.createElement('h3'); heading.textContent = 'Synthetic investments'; section.append(heading);
  if (!finance.portfolio) { section.append(financeNote('No synthetic portfolio rows for this owner.')); return section; }
  const table = document.createElement('table'); table.className = 'finance-table';
  table.append(financeHeader(['Fund', 'Valuation', 'Allocation', 'Target', 'Gap']));
  const body = document.createElement('tbody');
  for (const fund of finance.portfolio.funds) {
    const tr = document.createElement('tr');
    tr.append(financeCell(fund.fund), financeCell(formatMoney(fund.valuationINR * 100, 'INR')), financeCell(fund.allocationPercent + '%'), financeCell(fund.targetPercent + '%'), financeCell((fund.allocationGapPercentagePoints > 0 ? '+' : '') + fund.allocationGapPercentagePoints + ' pp'));
    body.append(tr);
  }
  table.append(body); section.append(table);
  section.append(financeNote('As of ' + finance.portfolio.asOf + '. Returns, risk suitability and future performance cannot be inferred from one snapshot. No buy/sell instruction.'));
  return section;
}
function financeTrace(finance) {
  const details = document.createElement('details'); details.className = 'finance-trace';
  const summary = document.createElement('summary'); summary.textContent = 'LEGO execution trace · ' + finance.trace.length + ' calls'; details.append(summary);
  const list = document.createElement('ol');
  for (const entry of finance.trace) { const item = document.createElement('li'); item.textContent = entry.node + ' · ' + entry.capability + '@' + entry.version + ' · ' + entry.elapsedMs + ' ms'; list.append(item); }
  details.append(list);
  details.append(financeNote('Source ' + finance.sourceRevision + ' · ' + (finance.cacheHit ? 'cache hit' : 'cache miss') + '.'));
  return details;
}
function financePanel(finance, widget) {
  const panel = document.createElement('div'); panel.className = 'finance-panel';
  if (!finance) { panel.append(financeNote('Finance data is unavailable for this card.')); return panel; }
  const filter = widget.financeFilter ?? 'spend';
  if (filter === 'excluded') {
    const section = document.createElement('section'); section.className = 'finance-section';
    const heading = document.createElement('h3'); heading.textContent = 'Investments, transfers and income'; section.append(heading);
    section.append(financeNote('These rows are excluded from consumption. Net recorded spend remains ' + formatMoney(finance.totalsByCurrency.find(total => total.currency === finance.primaryCurrency)?.minorUnits ?? 0, finance.primaryCurrency) + '.'));
    const table = document.createElement('table'); table.className = 'finance-table';
    table.append(financeHeader(['Kind', 'Category', 'Amount']));
    const body = document.createElement('tbody');
    for (const entry of finance.drilldown.excluded) { const tr = document.createElement('tr'); tr.append(financeCell(entry.kind), financeCell(entry.category ?? 'Uncategorized'), financeCell(formatMoney(entry.minorUnits, entry.currency))); body.append(tr); }
    table.append(body); section.append(table); panel.append(section); panel.append(financeTrace(finance)); return panel;
  }
  if (filter === 'portfolio') { panel.append(financePortfolio(finance)); panel.append(financeTrace(finance)); return panel; }
  const kpis = document.createElement('div'); kpis.className = 'finance-kpis';
  for (const total of finance.totalsByCurrency) {
    const kpi = document.createElement('div'); kpi.className = 'finance-kpi';
    const strong = document.createElement('strong'); strong.textContent = formatMoney(total.minorUnits, total.currency);
    const span = document.createElement('span'); span.textContent = total.currency + ' net recorded spend';
    kpi.append(strong, span); kpis.append(kpi);
  }
  panel.append(kpis);
  if (finance.totalsByCurrency.length > 1) panel.append(financeNote('Currencies are shown separately. No conversion basis or FX rate has been applied.'));
  panel.append(financeComparison(finance));
  panel.append(financeCategories(finance));
  if (finance.observations.length) panel.append(financeObservations(finance));
  panel.append(financeDrilldown(finance));
  panel.append(financeTrace(finance));
  return panel;
}

export async function refreshView(next = view) {
  const generation = ++epoch;
  const data = await api('/api/view/data', { view: next, day: { localDate: get('date').value, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } });
  if (generation !== epoch) return;
  view = next;
  if (editorSource !== view) { designer.reset(); editorSource = view; }
  get('widget-library').append(get('health-tools-widget'));
  const designed = view.schemaVersion === 2;
  document.querySelector('.canvas-tools').hidden = designed;
  const canvas = get('view-widgets');
  canvas.classList.toggle('designed-page', designed);
  if (designed) {
    const drafts = new Map();
    for (const [binding, fragment] of Object.entries(formWidgets)) {
      const previous = canvas.querySelector('[data-command-form="' + fragment.querySelector('form').id + '"] input');
      drafts.set(binding, previous?.value ?? fragment.querySelector('input').value);
      get('widget-library').append(fragment);
    }
    canvas.replaceChildren(renderPage(view,data.widgets,mealItems,drafts,data.disabledFeatures,financePanel));
    return;
  }
  const cards = data.widgets.map(widget => {
    const card = document.createElement('article');
    const changed = rendered.get(widget.metric) !== JSON.stringify(widget);
    card.className = 'panel metric metric-' + widget.metric + (widget.size === 'regular' ? '' : ' ' + widget.size) + (changed ? ' changed' : '');
    card.dataset.metric = widget.metric;
    const head = document.createElement('div'), actions = document.createElement('div');
    head.className = 'metric-head';
    actions.className = 'card-actions';
    const label = document.createElement('span'), value = document.createElement('p'), detail = document.createElement('small');
    label.className = 'metric-title';
    label.textContent = widget.label;
    for (const [symbol, description, action] of [
      ['↑', 'Move ' + widget.label + ' earlier', () => moveCard(widget.metric, -1)],
      ['↓', 'Move ' + widget.label + ' later', () => moveCard(widget.metric, 1)],
      ['↗', 'Enlarge ' + widget.label, () => resizeCard(widget.metric)],
      ['×', 'Remove ' + widget.label, () => removeCard(widget.metric)]
    ]) {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'card-action';
      control.textContent = symbol;
      control.setAttribute('aria-label', description);
      control.title = description;
      control.disabled = busy;
      control.addEventListener('click', action);
      actions.append(control);
    }
    const settings = document.createElement('div');
    settings.className = 'widget-settings';
    function choice(title, values, selected, change) {
      const field = document.createElement('label'), select = document.createElement('select');
      field.textContent = title;
      select.setAttribute('aria-label', title + ' for ' + widget.label);
      for (const [value, text] of values) {
        const option = document.createElement('option'); option.value = value; option.textContent = text; select.append(option);
      }
      select.value = String(selected);
      select.disabled = busy;
      select.addEventListener('change', () => change(select.value));
      field.append(select); settings.append(field);
    }
    if (widget.metric === 'spend') {
      const finance = widget.finance;
      const months = finance?.comparisons?.[0]?.rows?.map(row => row.month) ?? ['2026-09','2026-10','2026-11'];
      choice('Month', months.map(month => [month, monthLabel(month)]), widget.month ?? finance?.window.month ?? '2026-11', month => updateSettings('spend', { month }));
      choice('Time zone', [['Asia/Kolkata','Asia/Kolkata'],['UTC','UTC']], widget.timeZone ?? finance?.window.timeZone ?? 'Asia/Kolkata', timeZone => updateSettings('spend', { timeZone }));
      choice('View', [['spend','Spending'],['excluded','Investments & transfers'],['portfolio','Portfolio']], widget.financeFilter ?? 'spend', financeFilter => updateSettings('spend', { financeFilter }));
    } else if (widget.metric === 'combined') {
      const months = widget.combined?.spend?.months?.map(row => row.month) ?? [];
      if (months.length) choice('Month', months.map(month => [month, monthLabel(month)]), widget.month, month => updateSettings('combined', { month }));
    } else if (widget.metric === 'weightMonthly') {
      const months = widget.weight?.months?.map(row => row.month) ?? [];
      if (months.length) choice('Month', months.map(month => [month, monthLabel(month)]), widget.month, month => updateSettings('weightMonthly', { month }));
    } else {
      choice('Group', [['none','Ungrouped'],['nutrition','Nutrition'],['progress','Progress'],['journal','Journal']], widget.group ?? 'none', group => updateSettings(widget.metric, { group }));
      if (!['weight7','weight28','weightLog'].includes(widget.metric)) {
        choice('Period', [['1','Selected day'],['7','Last 7 days']], widget.periodDays ?? 1, period => updateSettings(widget.metric, { periodDays: Number(period) }));
      }
    }
    const dates = document.createElement('small');
    dates.className = 'widget-period';
    if (widget.metric === 'spend' && widget.finance) {
      dates.textContent = monthLabel(widget.finance.window.month) + ' · ' + widget.finance.window.timeZone + ' · ' + widget.finance.window.startDate + ' → ' + widget.finance.window.endDateExclusive + ' (exclusive)';
    } else {
      const fmt = date => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(date + 'T00:00:00Z'));
      dates.textContent = fmt(widget.period.startDate) + (widget.period.startDate === widget.period.endDate ? '' : ' – ' + fmt(widget.period.endDate)) + ' · ' + widget.period.timeZone;
    }
    head.append(label, actions);
    if (formWidgets[widget.metric]) {
      card.classList.add('form-widget');
      card.append(head, dates, settings, formWidgets[widget.metric]);
      if (widget.metric === 'foodLog') formWidgets.foodLog.querySelector('#meals').replaceChildren(...mealItems(widget.entries, widget.period.timeZone));
      const note = document.createElement('small');
      note.textContent = 'New entries use the selected page date.';
      card.append(note);
      return card;
    }
    if (widget.metric === 'spend') {
      card.classList.add('finance-card');
      card.append(head, dates, settings, financePanel(widget.finance, widget));
      return card;
    }
    if (widget.metric === 'combined' && widget.combined) {
      card.classList.add('combined-card');
      card.append(head, dates, settings, combinedPanel(widget.combined));
      return card;
    }
    if (widget.metric === 'weightMonthly' && widget.weight) {
      card.classList.add('weight-card');
      card.append(head, dates, settings, weightPanel(widget.weight));
      return card;
    }
    value.textContent = widget.value === null ? 'No records' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(widget.value);
    detail.textContent = widget.unit + ' · ' + (widget.coverage === 'partial' ? 'Logged intake' : widget.coverage === 'missing' ? 'No records' : widget.coverage);
    card.append(head, dates, value, detail, settings);
    return card;
  });
  Object.entries(formWidgets).forEach(([metric, node]) => {
    if (!data.widgets.some(widget => widget.metric === metric)) get('widget-library').append(node);
  });
  const grouped = new Map();
  data.widgets.forEach((widget, index) => {
    const group = widget.group ?? 'none';
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group).push(cards[index]);
  });
  const content = [];
  for (const [group, groupCards] of grouped) {
    const section = document.createElement('section');
    section.className = 'widget-group';
    if (group !== 'none') {
      const heading = document.createElement('h3');
      heading.className = 'widget-group-title';
      heading.textContent = { nutrition: 'Nutrition', progress: 'Progress', journal: 'Journal' }[group];
      section.append(heading);
    }
    const grid = document.createElement('div');
    grid.className = 'group-cards';
    grid.append(...groupCards);
    section.append(grid);
    content.push(section);
  }
  get('view-widgets').replaceChildren(...content);
  rendered = new Map(data.widgets.map(widget => [widget.metric, JSON.stringify(widget)]));
}
export async function loadView() {
  const generation = epoch;
  await refreshFeatures();
  const saved = await api('/api/view');
  if (generation !== epoch) return;
  view = saved.view ?? initial();
  history = [];
  const layouts = await refreshLayouts();
  if (generation !== epoch) return;
  get('layout-name').value = layouts.defaultName;
  get('layout-default').checked = true;
  const selected = layouts.layouts.find(layout => layout.name === layouts.defaultName);
  loadedRevision = selected?.revision ?? null;
  status(saved.view ? 'Saved view loaded with current data' : '');
}
get('view-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const identity = viewIdentity;
  const generation = epoch, start = performance.now();
  setBusy(true);
  status('Preparing and validating your view…');
  try {
    const request = new FormData(event.target).get('request');
    const proposed = await api('/api/view/plan', { request, current: designer.plannerInput(request) });
    if (generation !== epoch) return;
    if (proposed.status !== 'preview') { status((proposed.notice ? proposed.notice + ' ' : '') + proposed.message); return; }
    const previous = view;
    try {
      await refreshView(proposed.view);
      if (identity !== viewIdentity || view !== proposed.view) return;
      const issue = view.schemaVersion === 2 && layoutIssue(get('view-widgets'));
      if (issue) throw new Error(issue);
    } catch (error) {
      if (identity === viewIdentity && view === proposed.view) {
        view = previous;
        await refreshView();
      }
      throw error;
    }
    history.push(previous);
    status((proposed.notice ? proposed.notice + ' ' : '') + 'Preview ready · ' + Math.round(performance.now() - start) + ' ms · Local planner · Save to keep it');
  } catch (error) { if(identity === viewIdentity)status(error.message); }
  finally { if(identity === viewIdentity)setBusy(false); }
});
get('save-view').addEventListener('click', async () => {
  if (busy) return;
  const identity = viewIdentity;
  const generation = epoch;
  setBusy(true);
  status('Saving layout…');
  try {
    const issue = view.schemaVersion === 2 && layoutIssue(get('view-widgets'));
    if (issue) throw new Error(issue);
    const name = get('layout-name').value.trim();
    if (!name) throw new Error('Give this layout a name');
    const saved = await api('/api/layouts', { name, view, makeDefault: get('layout-default').checked });
    if (generation === epoch) {
      loadedRevision = saved.revision;
      await refreshLayouts();
      if(identity !== viewIdentity)return;
      status('Layout saved');
    }
  }
  catch (error) { if(identity === viewIdentity)status(error.message); }
  finally { if(identity === viewIdentity)setBusy(false); }
});
get('undo-view').addEventListener('click', async () => {
  if (busy) return;
  const identity = viewIdentity;
  if (!history.length) { status('No earlier preview in this session'); return; }
  view = history.pop();
  try { await refreshView(); if(identity !== viewIdentity)return; status('Previous preview restored · Save to keep it'); }
  catch (error) { if(identity === viewIdentity)status(error.message); }
});

function setBusy(value) {
  busy = value;
  document.querySelector('.view-composer').setAttribute('aria-busy', String(value));
  document.querySelectorAll('.view-composer button, .view-composer select').forEach(control => { control.disabled = value; });
}
async function changeView(next, message) {
  if (busy) return;
  const identity = viewIdentity;
  const previous = view;
  history.push(previous);
  view = next;
  setBusy(true);
  try {
    await refreshView();
    if(identity !== viewIdentity)return '';
    const issue = next.schemaVersion === 2 && layoutIssue(get('view-widgets'));
    if (issue) { view = previous; await refreshView(); throw new Error(issue); }
    const tips = [];
    if (next.schemaVersion === 2) {
      if (!next.widgets.length) tips.push('This page contains only static content. Add a display or form for Health data.');
      if (next.nodes.some(n => n.type === 'row' && next.nodes.filter(child => child.parent === n.id).length > 4)) tips.push('A row has more than four items. Consider splitting it into sections for easier scanning.');
      const headings = next.nodes.filter(n => n.type === 'heading').map(n => n.text.trim().toLowerCase());
      if (new Set(headings).size !== headings.length) tips.push('Repeated headings may make sections hard to distinguish.');
    }
    const advice = tips.length ? ' · '+tips.join(' ') : '';
    status(message + advice + ' · Save to keep it'); return message + advice;
  }
  catch (error) { if(identity !== viewIdentity)return ''; view = previous; history.pop(); status(error.message); return error.message; }
  finally { if(identity === viewIdentity)setBusy(false); }
}
function resizeCard(metric) {
  const levels = ['regular', 'large', 'extra-large', 'maximum'];
  const current = view.widgets.find(widget => widget.metric === metric);
  if (current.size === 'maximum') { status('This card is already at its largest size.'); return; }
  void changeView({ ...view, widgets: view.widgets.map(widget => widget.metric === metric ? { ...widget, size: levels[levels.indexOf(widget.size) + 1] } : widget) }, 'Card enlarged');
}
function removeCard(metric) {
  if (view.widgets.length === 1) { status('Keep at least one card in your overview. Add another card first.'); return; }
  void changeView({ ...view, widgets: view.widgets.filter(widget => widget.metric !== metric) }, 'Card removed');
}
get('add-widget').addEventListener('click', () => {
  const metric = get('add-metric').value;
  if (view.widgets.some(widget => widget.metric === metric)) { status('That card is already in your overview.'); return; }
  void changeView({ ...view, widgets: [...view.widgets, { metric, size: 'regular' }] }, 'Card added');
});

function moveCard(metric, offset) {
  const widgets = [...view.widgets], index = widgets.findIndex(widget => widget.metric === metric), destination = index + offset;
  if (destination < 0 || destination >= widgets.length) { status('This widget is already at the edge.'); return; }
  [widgets[index], widgets[destination]] = [widgets[destination], widgets[index]];
  void changeView({ ...view, widgets }, 'Widget moved');
}
async function refreshLayouts() {
  const generation = epoch;
  const data = await api('/api/layouts');
  if (generation !== epoch) return data;
  const selected = get('saved-layouts').value;
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Choose a layout';
  const options = data.layouts.map(layout => {
    const option = document.createElement('option');
    option.value = layout.name;
    option.textContent = layout.name + (layout.name === data.defaultName ? ' · default' : '');
    return option;
  });
  get('saved-layouts').replaceChildren(placeholder, ...options);
  get('saved-layouts').value = selected;
  return data;
}
get('load-layout').addEventListener('click', async () => {
  if (busy) return;
  const identity = viewIdentity;
  const name = get('saved-layouts').value;
  if (!name) { status('Choose a saved layout first'); return; }
  setBusy(true);
  const generation = epoch;
  status('Opening layout…');
  try {
    const data = await api('/api/layouts?name=' + encodeURIComponent(name));
    if (generation !== epoch) return;
    if (!data.layouts.length) throw new Error('Layout is unavailable');
    history.push(view);
    view = data.layouts[0].view;
    loadedRevision = data.layouts[0].revision;
    get('layout-name').value = name;
    get('layout-default').checked = data.defaultName === name;
    await refreshView();
    if(identity !== viewIdentity)return;
    status('Layout opened with fresh data');
  } catch (error) { if(identity === viewIdentity)status(error.message); }
  finally { if(identity === viewIdentity)setBusy(false); }
});
get('restore-layout').addEventListener('click', async () => {
  if (busy) return;
  const identity = viewIdentity;
  setBusy(true);
  const generation = epoch;
  try {
    const data = await api('/api/layouts?name=' + encodeURIComponent(get('layout-name').value.trim()));
    if (generation !== epoch) return;
    const index = data.layouts.findIndex(layout => layout.revision === loadedRevision);
    const earlier = index >= 0 ? data.layouts[index + 1] : undefined;
    if (!earlier) { status('No earlier saved version for this layout'); return; }
    history.push(view);
    view = earlier.view;
    loadedRevision = earlier.revision;
    await refreshView();
    if(identity !== viewIdentity)return;
    status('Earlier version previewed · Save to keep it');
  } catch (error) { if(identity === viewIdentity)status(error.message); }
  finally { if(identity === viewIdentity)setBusy(false); }
});

function updateSettings(metric, changes) {
  void changeView({ ...view, widgets: view.widgets.map(widget => widget.metric === metric ? { ...widget, ...changes } : widget) }, 'Widget settings updated');
}
function mealItems(entries, timeZone) {
  const format = new Intl.DateTimeFormat(undefined, { timeZone, month: 'short', day: 'numeric' });
  const items = [...entries].sort((a,b) => b.occurredAt.localeCompare(a.occurredAt)).map(entry => {
    const item = document.createElement('li'), title = document.createElement('strong'), detail = document.createElement('small');
    const { reference, quantity, nutrients } = entry.snapshot;
    title.textContent = quantity.amount + ' ' + quantity.unit + ' · ' + reference.name;
    detail.textContent = format.format(new Date(entry.occurredAt)) + ' · ' + nutrients.energyKcal + ' kcal · ' + nutrients.proteinG + ' g protein';
    item.append(title, detail);
    return item;
  });
  if (!items.length) {
    const empty = document.createElement('li'); empty.className = 'muted'; empty.textContent = 'No meals logged in this period.'; items.push(empty);
  }
  return items;
}

async function refreshFeatures() {
  const generation = epoch;
  const data = await api('/api/features');
  if (generation !== epoch) return;
  enabledFeatures = data.features.filter(f => f.enabled).map(f => f.id);
  get('feature-choices').replaceChildren(...data.features.map(feature => {
    const label = document.createElement('label'), input = document.createElement('input'), detail = document.createElement('small');
    input.type = 'checkbox'; input.checked = feature.enabled;
    label.className = 'feature-choice';
    label.append(input, document.createTextNode(feature.name));
    detail.textContent = feature.description;
    input.addEventListener('change',async () => {
      input.disabled = true;
      get('feature-status').textContent = 'Saving preference…';
      const generation = epoch;
      try {
        await api('/api/features',{id:feature.id,enabled:input.checked});
        if (generation !== epoch) return;
        await refreshFeatures();
        await refreshAppearance();
        await refreshView();
        await refreshJournal();
        await refreshEvolution();
        get('feature-status').textContent = 'Preference saved for your account. Your saved page is preserved.';
      } catch(error) {
        if (generation !== epoch) return;
        input.checked = feature.enabled;
        get('feature-status').textContent = error.message;
      } finally { input.disabled = false; }
    });
    const item = document.createElement('div'); item.append(label,detail); return item;
  }));
}
