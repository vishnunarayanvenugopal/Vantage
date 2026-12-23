import { clockText, searchText } from './legos/format.js';
import { createCardOverflowMenu, initCompose, loadActiveView, renderSpec, stopVoice } from './personal-compose.js?v=m35';
import { initDailyAudit, refreshDailyAudit } from './daily-audit-panel.js?v=m32';
import { bindVoicePicker } from './personal-speech.js';
import { createOfflineQueue } from './mobile-offline-queue.js';

const offlineQueue = createOfflineQueue({ scope: 'personal' });
offlineQueue.bindOnlineListener();
globalThis.lifeOsOfflineQueue = offlineQueue;

if ('serviceWorker' in globalThis.navigator) {
  globalThis.navigator.serviceWorker.register('/sw.js').catch(() => { /* optional offline shell */ });
}

const presetKey = 'life-os-preset';
const presetNames = ['bright', 'calm', 'dark', 'contrast'];
function applyPreset(name) {
  const preset = presetNames.includes(name) ? name : 'bright';
  document.body.dataset.chatPreset = preset;
  try { globalThis.localStorage.setItem(presetKey, preset); } catch { /* storage unavailable */ }
  for (const option of document.querySelectorAll('[data-preset]')) {
    option.setAttribute('aria-pressed', String(option.getAttribute('data-preset') === preset));
  }
  const color = globalThis.getComputedStyle(document.body).getPropertyValue('--chat-bg').trim();
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && color) meta.setAttribute('content', color);
  return preset;
}
let savedPreset = 'bright';
try { savedPreset = globalThis.localStorage.getItem(presetKey) || 'bright'; } catch { /* storage unavailable */ }
applyPreset(savedPreset);
document.addEventListener('click', event => {
  const button = event.target.closest('[data-preset]');
  if (!button) return;
  const preset = applyPreset(button.getAttribute('data-preset'));
  api('/api/v1/preset', { preset }).catch(() => { /* localStorage remains the fallback */ });
});

const get = id => document.getElementById(id);
const dayInput = get('day');
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
const pages = ['boards', 'trackers', 'dashboard', 'compose'];
let statusTimer;
const status = message => {
  const el = get('status');
  if (!el) return;
  el.textContent = message;
  globalThis.clearTimeout(statusTimer);
  if (message) {
    statusTimer = globalThis.setTimeout(() => {
      if (el.textContent === message) el.textContent = '';
    }, 4500);
  }
};
let profile;
let entryKind;
let retry;
let afterEntrySave;

async function api(path, payload) {
  const response = await fetch(path, payload === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  if (response.status === 401) globalThis.location.replace('/');
  const result = await response.json();
  if (!response.ok) throw Error(result.error ?? 'Request failed.');
  return result;
}

async function apiMethod(path, method, payload) {
  const response = await fetch(path, payload === undefined ? { method } : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  if (response.status === 401) globalThis.location.replace('/');
  const result = await response.json();
  if (!response.ok) throw Error(result.error ?? 'Request failed.');
  return result;
}

function selectPage() {
  const hash = globalThis.location.hash.slice(1);
  if (hash === 'dashboard') {
    globalThis.location.replace('#compose');
    return;
  }
  const classicCompose = hash === 'compose-classic';
  const active = classicCompose || !hash ? 'compose' : pages.includes(hash) ? hash : 'dashboard';
  get('journal').classList.toggle('conversation-canvas', active === 'compose' && !classicCompose);
  for (const page of pages) get('page-' + page).hidden = page !== active;
  if (active === 'compose') initCompose(openEntry);
  else stopVoice();
  if (active === 'dashboard') void loadActiveView();
  if (active === 'boards') void loadBoards();
  if (active === 'trackers') void loadTrackerList();
  document.querySelectorAll('[data-page]').forEach(link => {
    if (link.dataset.page === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

function form(id, save) {
  const element = get(id);
  element.addEventListener('submit', async event => {
    event.preventDefault();
    const error = element.querySelector('.form-error');
    const button = element.querySelector('button:last-child');
    button.disabled = true;
    error.textContent = '';
    try { await save(element.elements); }
    catch (failure) { error.textContent = failure.message; }
    finally { button.disabled = false; }
  });
}

function openEntry(kind, suggested, suggestedDate, afterSave) {
  entryKind = kind;
  retry = undefined;
  afterEntrySave = afterSave;
  const formElement = get('entry-form');
  formElement.reset();
  const fields = formElement.elements;
  fields.date.value = dayInput.value;
  fields.time.value = new Date().toTimeString().slice(0, 5);
  if (suggested !== undefined) {
    fields.date.value = suggestedDate ?? dateFormat.format(new Date());
    fields[kind === 'food' ? 'text' : 'weightKg'].value = suggested;
  }
  for (const [type, input] of [['food', fields.text], ['weight', fields.weightKg]]) {
    get(type + '-field').hidden = kind !== type;
    input.required = kind === type;
  }
  formElement.querySelector('.form-error').textContent = '';
  get('entry-title').textContent = kind === 'food' ? 'Log food' : 'Log weight';
  get('entry-dialog').showModal();
}

form('entry-form', async fields => {
  const instant = new Date(fields.date.value + 'T' + fields.time.value);
  const payload = {
    occurredAt: instant.toISOString(), timeZone: zone,
    ...(entryKind === 'food' ? { text: fields.text.value } : { weightKg: fields.weightKg.valueAsNumber })
  };
  const signature = JSON.stringify(payload);
  if (retry?.signature !== signature) retry = { signature, key: crypto.randomUUID() };
  const attempt = retry;
  const next = afterEntrySave;
  await api('/api/' + entryKind, { ...payload, idempotencyKey: attempt.key });
  if (retry !== attempt || !get('entry-dialog').open) {
    status('Entry saved.');
    return;
  }
  afterEntrySave = undefined;
  dayInput.value = fields.date.value;
  get('entry-dialog').close();
  status('Entry saved.');
  if (next) next();
});

const memoryKindOrder = ['style', 'preference', 'intent', 'routine', 'limit', 'fact'];
let memoryEscapeHold = false;

function memoryKindLabel(kind) {
  return kind.slice(0, 1).toUpperCase() + kind.slice(1);
}

const memoryLabels = {
  fact: 'Facts', preference: 'Preferences', intent: 'Aims',
  routine: 'Routines', limit: 'Limits', style: 'How to talk'
};

function memoryGroups(items) {
  const grouped = new Map();
  for (const item of items) {
    const rows = grouped.get(item.kind) ?? [];
    rows.push(item);
    grouped.set(item.kind, rows);
  }
  for (const rows of grouped.values()) rows.sort((left, right) => (right.strength ?? 0) - (left.strength ?? 0));
  return grouped;
}

function renderMemory(items) {
  const grouped = memoryGroups(items);
  const summary = get('memory-summary');
  if (summary) {
    const groups = [...grouped.keys()].length;
    summary.textContent = items.length
      ? `${items.length} notes kept in ${groups} ${groups === 1 ? 'group' : 'groups'}. Open About in the chat to read them.`
      : 'Nothing lasting is stored yet.';
  }
}

function closeMemoryEdit(input) {
  const body = input.memoryBody;
  if (!body || !input.isConnected) return;
  input.replaceWith(body);
}

function editMemory(body, item) {
  const open = get('memory-list').querySelector('input');
  if (open) closeMemoryEdit(open);
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 200;
  input.value = item.body;
  input.setAttribute('aria-label', 'Edit memory');
  input.memoryBody = body;
  body.replaceWith(input);
  input.focus();
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      memoryEscapeHold = true;
      event.preventDefault();
      event.stopPropagation();
      closeMemoryEdit(input);
      queueMicrotask(() => { memoryEscapeHold = false; });
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void saveMemoryEdit(input, item);
  });
}

async function saveMemoryEdit(input, item) {
  if (input.saving) return;
  const next = input.value.trim();
  if (next.length < 1 || next.length > 200) return;
  input.saving = true;
  input.disabled = true;
  try {
    await apiMethod('/api/memory/' + encodeURIComponent(item.id), 'PATCH', { body: next });
    const body = input.memoryBody;
    item.body = next;
    body.textContent = next;
    closeMemoryEdit(input);
  } catch (error) {
    input.saving = false;
    input.disabled = false;
    status(error.message);
  }
}

async function forgetMemory(item, row, group) {
  if (!globalThis.confirm('Forget this?')) return;
  try {
    await apiMethod('/api/memory/' + encodeURIComponent(item.id), 'DELETE');
    row.remove();
    if (!group.querySelector('.memory-row')) group.remove();
  } catch (error) { status(error.message); }
}

function memoryRow(item, group) {
  const row = document.createElement('div');
  row.className = 'memory-row';
  const body = document.createElement('p');
  body.className = 'memory-body';
  body.textContent = item.body;
  const why = document.createElement('p');
  why.className = 'memory-why hint';
  why.hidden = true;
  why.textContent = item.why;
  const actions = document.createElement('div');
  actions.className = 'memory-actions';
  const whyButton = document.createElement('button');
  whyButton.type = 'button';
  whyButton.className = 'quiet';
  whyButton.textContent = 'Why';
  whyButton.setAttribute('aria-expanded', 'false');
  whyButton.addEventListener('click', () => {
    why.hidden = !why.hidden;
    whyButton.setAttribute('aria-expanded', String(!why.hidden));
  });
  const editButton = document.createElement('button');
  editButton.type = 'button';
  editButton.className = 'quiet';
  editButton.textContent = 'Edit';
  editButton.addEventListener('click', () => editMemory(body, item));
  const forgetButton = document.createElement('button');
  forgetButton.type = 'button';
  forgetButton.className = 'quiet';
  forgetButton.textContent = 'Forget';
  forgetButton.addEventListener('click', () => { void forgetMemory(item, row, group); });
  actions.append(whyButton, editButton, forgetButton);
  row.append(body, why, actions);
  return row;
}

async function loadMemorySettings() {
  const data = await api('/api/memory');
  get('memory-learn').checked = data.learn === true;
  renderMemory(Array.isArray(data.items) ? data.items : []);
}

const profileValueLimit = 40;

function profileValueInput(label, attributes, value) {
  const wrap = document.createElement('label');
  const input = document.createElement('input');
  for (const [name, setting] of Object.entries(attributes)) input.setAttribute(name, setting);
  input.value = value ?? '';
  wrap.append(label, input);
  return wrap;
}

function syncProfileValueAdd() {
  get('profile-value-add').disabled = get('profile-value-list').children.length >= profileValueLimit;
}

function addProfileValueRow(item) {
  const row = document.createElement('div');
  row.className = 'profile-value-row';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'quiet';
  remove.textContent = 'Remove';
  remove.onclick = () => { row.remove(); syncProfileValueAdd(); };
  row.append(
    profileValueInput('Name', { 'data-value': 'name', maxlength: '40', required: '' }, item?.name),
    profileValueInput('Value', { 'data-value': 'value', type: 'number', step: 'any', required: '' }, item?.value),
    profileValueInput('Unit', { 'data-value': 'unit', maxlength: '20' }, item?.unit),
    remove
  );
  get('profile-value-list').append(row);
  syncProfileValueAdd();
  return row;
}

function readProfileValueRows() {
  return [...get('profile-value-list').children].map(row => {
    const field = name => row.querySelector('[data-value="' + name + '"]');
    const unit = field('unit').value.trim();
    const item = { name: field('name').value.trim(), value: field('value').valueAsNumber };
    return unit ? { ...item, unit } : item;
  });
}

get('profile-value-add').onclick = () => addProfileValueRow().querySelector('input').focus();

function openSettings() {
  stopVoice();
  const element = get('profile-form');
  element.reset();
  for (const field of ['heightCm', 'age', 'gender', 'goal', 'activity', 'style']) {
    const ctrl = element.elements.namedItem(field);
    if (ctrl) ctrl.value = profile?.[field] ?? '';
  }
  get('profile-value-list').replaceChildren();
  for (const item of Array.isArray(profile?.values) ? profile.values : []) addProfileValueRow(item);
  syncProfileValueAdd();
  element.querySelector('.form-error').textContent = '';
  get('settings-dialog').showModal();
  void loadMemorySettings().catch(error => status(error.message));
  void refreshDailyAudit({ skipBrowserNotification: true });
}

function checkProfileValues(values) {
  const fixed = ['heightcm', 'age', 'gender', 'goal', 'activity'];
  const seen = new Set();
  for (const item of values) {
    const key = item.name.toLowerCase();
    if (!key) throw Error('Give each value a name.');
    if (!Number.isFinite(item.value)) throw Error('"' + item.name + '" needs a number.');
    if (fixed.includes(key)) throw Error('"' + item.name + '" is already a profile field. Use another name.');
    if (seen.has(key)) throw Error('"' + item.name + '" is listed twice. Each name can be used once.');
    seen.add(key);
  }
  return values;
}

form('profile-form', async fields => {
  const values = checkProfileValues(readProfileValueRows());
  profile = await api('/api/profile', {
    heightCm: fields.heightCm.value ? fields.heightCm.valueAsNumber : null,
    age: fields.age.value ? fields.age.valueAsNumber : null,
    gender: fields.gender.value || null, goal: fields.goal.value.trim() || null,
    activity: fields.activity.value ? fields.activity.valueAsNumber : null,
    style: fields.style ? (fields.style.value.trim() || null) : undefined,
    values
  });
  get('settings-dialog').close();
  status('Profile saved.');
});

function setupCopyNote(text) {
  get('setup-copy-status').textContent = text;
}

get('setup-export').onclick = async () => {
  setupCopyNote('');
  try {
    const file = await api('/api/setup/export');
    const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'tables-and-dashboards.json';
    link.click();
    URL.revokeObjectURL(link.href);
    setupCopyNote('Downloaded tables, goals, and dashboards. Logged rows were not included.');
  } catch (error) { setupCopyNote(error.message); }
};

get('setup-import').onclick = () => get('setup-import-file').click();
get('setup-import-file').onchange = async () => {
  const picked = get('setup-import-file').files?.[0];
  get('setup-import-file').value = '';
  if (!picked) return;
  if (!globalThis.confirm('Load tables, goals, and dashboards from this file? Logged rows are not in the file. Goals on matching tables are replaced.')) return;
  setupCopyNote('');
  try {
    const payload = JSON.parse(await picked.text());
    const result = await api('/api/setup/import', payload);
    const parts = [];
    if (result.createdTables?.length) parts.push('added ' + result.createdTables.length + ' table(s)');
    if (result.updatedTables?.length) parts.push('updated ' + result.updatedTables.length + ' table(s)');
    if (result.settings?.length) parts.push('settings for ' + result.settings.length);
    if (result.goals?.length) parts.push('goals for ' + result.goals.length);
    if (result.layouts?.length) parts.push(result.layouts.length + ' dashboard(s)');
    if (result.values) parts.push(result.values + ' named number(s)');
    const extra = result.notes?.length ? ' Notes: ' + result.notes.join(' ') : '';
    setupCopyNote((parts.length ? 'Imported: ' + parts.join(', ') + '.' : 'Nothing to import.') + extra);
    profile = await api('/api/profile');
    await loadActiveView();
  } catch (error) { setupCopyNote(error.message); }
};

get('entry-dialog').addEventListener('close', () => {
  if (!get('entry-dialog').open) afterEntrySave = undefined;
});
get('settings-open').onclick = openSettings;
get('settings-dialog').addEventListener('cancel', event => {
  const input = get('memory-list').querySelector('input');
  if (!input && !memoryEscapeHold) return;
  event.preventDefault();
  memoryEscapeHold = false;
  if (input) closeMemoryEdit(input);
});
get('memory-learn').addEventListener('change', async () => {
  const box = get('memory-learn');
  try {
    await apiMethod('/api/memory/learn', 'PATCH', { learn: box.checked });
  } catch (error) {
    box.checked = !box.checked;
    status(error.message);
  }
});
get('memory-forget-all').onclick = async () => {
  if (!globalThis.confirm('Forget everything Vantage remembers?')) return;
  try {
    await api('/api/memory/forget-all', {});
    get('memory-list').replaceChildren();
  } catch (error) { status(error.message); }
};
bindVoicePicker(get('voice-choice'), get('voice-sample'), get('voice-choice-status'), get('voice-read-typed'), get('voice-rate'), get('voice-pitch'), get('voice-barge-in'));
async function clearLocalSessionAndSignOut(switchToAnotherAccount = false) {
  stopVoice();
  try { sessionStorage.clear(); } catch { /* ignore */ }
  await api('/api/logout', {}).catch(() => {});
  if (switchToAnotherAccount) {
    globalThis.location.replace('/?login=google&switch=1');
    return;
  }
  try {
    const cfgRes = await fetch('/api/v1/auth/config');
    if (cfgRes.ok) {
      const cfg = await cfgRes.json();
      if (cfg?.auth0Enabled && cfg.domain && cfg.clientId) {
        const logoutUrl = new URL(`https://${cfg.domain}/v2/logout`);
        logoutUrl.searchParams.set('client_id', cfg.clientId);
        logoutUrl.searchParams.set('returnTo', `${globalThis.location.origin}/`);
        globalThis.location.replace(logoutUrl.toString());
        return;
      }
    }
  } catch { /* fallback to root */ }
  globalThis.location.replace('/');
}

const switchBtn = document.getElementById('switch-account');
if (switchBtn) {
  switchBtn.onclick = () => { void clearLocalSessionAndSignOut(true); };
}
get('logout').onclick = () => { void clearLocalSessionAndSignOut(false); };
let openTracker = null;

async function deleteSavedBoard(view, refresh, onError) {
  const ok = globalThis.confirm(`Delete saved dashboard “${view.name}”?`);
  if (!ok) return;
  try {
    await api('/api/adaptive/views/delete', { name: view.name });
    await refresh();
  } catch (error) {
    onError(error.message);
  }
}

function buildPickerCardTile(labelText, onPrimaryClick, onDelete, entityLabel) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'qf-card-primary';
  button.textContent = labelText;
  button.onclick = onPrimaryClick;
  if (!onDelete) return button;
  const tile = document.createElement('div');
  tile.className = 'qf-card-tile';
  const menu = createCardOverflowMenu({
    label: `Options for ${entityLabel}`,
    items: [
      { icon: 'close', text: 'Close', ariaLabel: `Close options for ${entityLabel}` },
      { icon: 'delete', text: 'Delete', danger: true, ariaLabel: `Delete ${entityLabel}`, onSelect: onDelete }
    ]
  });
  tile.append(button, menu);
  return tile;
}

async function loadBoards() {
  const list = get('board-list');
  const note = get('board-note');
  list.replaceChildren();
  note.textContent = '';
  const refresh = () => loadBoards();
  try {
    const { views } = await apiMethod('/api/adaptive/views', 'GET');
    if (!views?.length) { note.textContent = 'No saved views yet. A view you save from chat shows up here.'; return; }
    for (const view of views) {
      const tile = buildPickerCardTile(
        `${view.name}${view.status === 'active' ? ' · open' : ''}`,
        async () => {
          note.textContent = 'Opening…';
          await openChatDashboard(view.revision);
          note.textContent = '';
        },
        () => { void deleteSavedBoard(view, refresh, msg => { note.textContent = msg; }); },
        view.name
      );
      list.append(tile);
    }
  } catch (error) { note.textContent = error.message; }
}

function filterSheetRows(grid) {
  const needles = [...grid.querySelectorAll('tr[data-sheet="filter"] input, tr[data-sheet="filter"] select')].map(el => ({
    raw: (el.value || '').trim(),
    lower: (el.value || '').trim().toLowerCase(),
    kind: el.dataset.filterType || ''
  }));
  for (const line of grid.querySelectorAll('tr[data-sheet="row"]')) {
    if (line.dataset.remove === '1') { line.hidden = true; continue; }
    const cells = [...line.querySelectorAll('td')];
    line.hidden = needles.some((needle, index) => {
      if (!needle.raw) return false;
      const control = cells[index]?.querySelector('input, select');
      if (!control) return true;
      const raw = control.type === 'checkbox'
        ? (control.checked ? 'true yes checked 1' : 'false no unchecked 0')
        : control.value;
      if (needle.kind === 'number') {
        const val = Number(raw);
        const cmp = /^(>=|<=|>|<|=)\s*(-?\d+(?:\.\d+)?)$/.exec(needle.raw);
        if (cmp && Number.isFinite(val)) {
          const target = Number(cmp[2]);
          if (cmp[1] === '>') return !(val > target);
          if (cmp[1] === '>=') return !(val >= target);
          if (cmp[1] === '<') return !(val < target);
          if (cmp[1] === '<=') return !(val <= target);
          return !(val === target);
        }
        const range = /^(-?\d+(?:\.\d+)?)\s*[-–]\s*(-?\d+(?:\.\d+)?)$/.exec(needle.raw);
        if (range && Number.isFinite(val)) {
          return !(val >= Number(range[1]) && val <= Number(range[2]));
        }
      }
      return !searchText(String(raw).toLowerCase()).includes(needle.lower);
    });
  }
}

const applySheetFilter = filterSheetRows;

function sheetControl(field, value) {
  const blank = value == null || value === '';
  const text = blank ? '' : String(value);
  if (field.type === 'boolean') {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = value === true || value === 'true';
    return box;
  }
  if (field.type === 'choice' && Array.isArray(field.choices) && field.choices.length) {
    const select = document.createElement('select');
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = '';
    select.append(empty);
    const choices = field.choices.includes(text) || blank ? field.choices : [text, ...field.choices];
    for (const choice of choices) {
      const option = document.createElement('option');
      option.value = choice;
      option.textContent = choice;
      select.append(option);
    }
    select.value = text;
    return select;
  }
  const input = document.createElement('input');
  const day = text.match(/^(\d{4}-\d{2}-\d{2})/);
  const clock = text.match(/(\d{2}:\d{2})/);
  if (field.type === 'date' && (blank || day)) { input.type = 'date'; input.value = day ? day[1] : ''; }
  else if (field.type === 'date-time' && (blank || day)) { input.type = 'datetime-local'; input.value = day ? `${day[1]}T${clock ? clock[1] : '00:00'}` : ''; }
  else if (field.type === 'time' && (blank || clock || /^\d{1,2}:\d{2}\s*[ap]m$/i.test(text))) {
    input.type = 'text';
    input.placeholder = '1:30 PM';
    input.value = blank ? '' : clockText(text);
  }
  else if (field.type === 'month' && (blank || /^\d{4}-\d{2}/.test(text))) { input.type = 'month'; input.value = text.slice(0, 7); }
  else if (field.type === 'count' || field.type === 'rating') { input.type = 'number'; input.step = '1'; input.value = text; }
  else if (field.type === 'number' || field.type === 'money' || field.type === 'percent' || field.type === 'duration') { input.type = 'number'; input.step = 'any'; input.value = text; }
  else { input.type = 'text'; input.value = text; }
  return input;
}

function sheetValue(field, raw) {
  if (raw === '' || raw == null) return null;
  if (field.type === 'number' || field.type === 'count' || field.type === 'duration' || field.type === 'money' || field.type === 'percent' || field.type === 'rating') {
    const number = Number(raw);
    return Number.isFinite(number) ? number : raw;
  }
  if (field.type === 'boolean') return raw === true || raw === 'true';
  return raw;
}

function openPlace(title) {
  const place = get('chat-place');
  place.hidden = false;
  get('compose-history').hidden = true;
  for (const button of document.querySelectorAll('.vantage-rail button[data-place]')) {
    button.setAttribute('aria-pressed', String(button.dataset.place === title));
  }
  const body = get('chat-place-body');
  body.replaceChildren();
  const bar = document.createElement('div');
  bar.className = 'chat-place-sticky-bar';
  const heading = document.createElement('p');
  heading.className = 'chat-place-label';
  heading.textContent = title;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'quiet chat-place-close-btn';
  closeBtn.textContent = '✕ Close';
  closeBtn.setAttribute('aria-label', `Close ${title}`);
  closeBtn.onclick = () => closePlace();
  bar.append(heading, closeBtn);
  body.append(bar);
  return body;
}

function closePlace() {
  get('chat-place').hidden = true;
  get('compose-history').hidden = false;
  for (const button of document.querySelectorAll('.vantage-rail button[data-place]')) button.setAttribute('aria-pressed', 'false');
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !get('chat-place')?.hidden) {
    closePlace();
  }
});

function drawSheet(table, host) {
  openTracker = table;
  const sheet = host ?? get('tracker-sheet');
  if (!host) {
    sheet.hidden = false;
    get('tracker-sheet-title').textContent = table.name;
  }
  sheet.querySelector('.sheet-note')?.remove();
  let grid = host ? null : get('tracker-grid');
  if (host) {
    const wrap = document.createElement('div');
    wrap.className = 'sheet-wrap';
    grid = document.createElement('table');
    wrap.append(grid);
    const bar = document.createElement('div');
    bar.className = 'section-head sheet-sticky-actions';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'quiet';
    add.textContent = '+ Add row';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'sheet-save-btn';
    save.textContent = 'Save changes';
    const statusNote = document.createElement('span');
    statusNote.className = 'notice sheet-note';
    bar.append(add, save, statusNote);
    host.append(bar, wrap);
    add.onclick = () => addNewRow();
    save.onclick = () => saveSheet(table, grid, host, save);
  } else {
    grid.replaceChildren();
    const note = document.createElement('p');
    note.className = 'notice sheet-note';
    sheet.append(note);
  }
  grid.classList.add('sheet-grid');
  const cols = document.createElement('colgroup');
  const colWidthFor = field => {
    if (field.type === 'boolean') return '56px';
    if (['number', 'count', 'money', 'percent', 'rating', 'duration'].includes(field.type)) return '80px';
    if (field.type === 'date') return '122px';
    if (field.type === 'time') return '92px';
    if (field.type === 'choice' || field.role === 'unit') return '96px';
    return '148px';
  };
  for (const field of table.fields) {
    const col = document.createElement('col');
    col.style.width = colWidthFor(field);
    col.dataset.field = field.name;
    cols.append(col);
  }
  const actionCol = document.createElement('col');
  actionCol.style.width = '68px';
  cols.append(actionCol);
  grid.append(cols);
  const head = document.createElement('tr');
  head.dataset.sheet = 'head';
  for (const field of table.fields) {
    const cell = document.createElement('th');
    const label = document.createElement('span');
    label.textContent = field.label || field.name;
    cell.append(label);
    const handle = document.createElement('span');
    handle.className = 'sheet-resize';
    handle.title = 'Drag to change width';
    const col = cols.querySelector(`[data-field="${CSS.escape(field.name)}"]`);
    handle.addEventListener('pointerdown', event => {
      event.preventDefault();
      const startX = event.clientX;
      const start = Number.parseFloat(col.style.width) || 160;
      const move = ev => { col.style.width = Math.max(72, start + ev.clientX - startX) + 'px'; };
      const up = () => {
        globalThis.removeEventListener('pointermove', move);
        globalThis.removeEventListener('pointerup', up);
      };
      globalThis.addEventListener('pointermove', move);
      globalThis.addEventListener('pointerup', up);
    });
    cell.append(handle);
    head.append(cell);
  }
  head.append(document.createElement('th'));
  grid.append(head);
  const filters = document.createElement('tr');
  filters.dataset.sheet = 'filter';
  const numFilterTypes = new Set(['number', 'count', 'money', 'percent', 'rating', 'duration']);
  for (const field of table.fields) {
    const cell = document.createElement('th');
    let control;
    if (field.type === 'choice' && Array.isArray(field.choices) && field.choices.length) {
      control = document.createElement('select');
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = 'All';
      control.append(allOpt);
      for (const choice of field.choices) {
        const opt = document.createElement('option');
        opt.value = choice;
        opt.textContent = choice;
        control.append(opt);
      }
      control.addEventListener('change', () => applySheetFilter(grid));
    } else if (field.type === 'date') {
      control = document.createElement('input');
      control.type = 'date';
      control.addEventListener('input', () => applySheetFilter(grid));
      control.addEventListener('change', () => applySheetFilter(grid));
    } else {
      control = document.createElement('input');
      control.type = 'search';
      if (numFilterTypes.has(field.type)) {
        control.placeholder = '>10 / 5-20';
        control.dataset.filterType = 'number';
      } else {
        control.placeholder = 'Filter';
      }
      control.addEventListener('input', () => applySheetFilter(grid));
    }
    control.setAttribute('aria-label', 'Filter ' + (field.label || field.name));
    cell.append(control);
    filters.append(cell);
  }
  filters.append(document.createElement('th'));
  grid.append(filters);
  const clockField = table.fields.find(field => field.type === 'time');
  const minutesOf = value => {
    const match = String(value ?? '').trim().match(/^(\d{1,2}):(\d{2})/);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23 || minute > 59) return null;
    return hour * 60 + minute;
  };
  const savedMinutes = row => {
    if (!row.at) return null;
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: row.timeZone || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(row.at));
    const hour = Number(parts.find(part => part.type === 'hour')?.value);
    const minute = Number(parts.find(part => part.type === 'minute')?.value);
    return Number.isFinite(hour) && Number.isFinite(minute) ? hour * 60 + minute : null;
  };
  const sheetRows = clockField
    ? table.rows.map((row, index) => ({
      row, index, minutes: minutesOf(row.values?.[clockField.name]) ?? savedMinutes(row)
    })).sort((left, right) => {
      if (left.minutes === null && right.minutes === null) return left.index - right.index;
      if (left.minutes === null) return 1;
      if (right.minutes === null) return -1;
      return left.minutes - right.minutes || left.index - right.index;
    }).map(item => item.row)
    : orderedChecklist(table);
  const paint = row => {
    const line = document.createElement('tr');
    line.dataset.sheet = 'row';
    line.dataset.id = row.id || '';
    for (const field of table.fields) {
      const cell = document.createElement('td');
      let value = row.values?.[field.name];
      if (field.type === 'time' && (value == null || value === '') && row.at) {
        const parts = new Intl.DateTimeFormat('en-GB', {
          timeZone: row.timeZone || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        }).formatToParts(new Date(row.at));
        const hour = parts.find(part => part.type === 'hour')?.value;
        const minute = parts.find(part => part.type === 'minute')?.value;
        if (hour && minute) value = `${hour}:${minute}`;
      }
      const input = sheetControl(field, value);
      input.dataset.field = field.name;
      cell.append(input);
      line.append(cell);
    }
    // Live per-unit auto-scaling when editing quantity or convertible unit on an existing row
    const numTypes = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating', 'integer', 'decimal', 'currency']);
    const keyF = table.fields.find(f => f.type === 'text' && f.name !== table.timeField);
    const unitF = table.fields.find(f => (f.type === 'text' || f.type === 'choice') && f.name !== table.timeField && f.name !== keyF?.name && (f.role === 'unit' || /\b(unit|units|measure)\b/i.test(`${f.name} ${f.label || ''}`)));
    const numFs = table.fields.filter(f => f.name !== table.timeField && numTypes.has(f.type));
    const qtyF = unitF && numFs.length > 1
      ? (numFs.find(f => /\b(amount|qty|quantity|count|serving|size|volume|weight)\b/i.test(`${f.name} ${f.label || ''}`)) || numFs[0])
      : null;
    if (row.id && qtyF && unitF) {
      const baseQty = Number(row.values?.[qtyF.name]);
      const baseUnit = String(row.values?.[unitF.name] ?? '').trim().toLowerCase();
      const unitFactors = {
        g: ['mass', 1], gm: ['mass', 1], gram: ['mass', 1], grams: ['mass', 1],
        kg: ['mass', 1000], oz: ['mass', 28.3495], lb: ['mass', 453.592], mg: ['mass', 0.001],
        ml: ['vol', 1], l: ['vol', 1000], liter: ['vol', 1000], litre: ['vol', 1000],
        tsp: ['vol', 5], tbsp: ['vol', 15], cup: ['vol', 240]
      };
      if (Number.isFinite(baseQty) && baseQty > 0) {
        const qtyInput = line.querySelector(`[data-field="${qtyF.name}"]`);
        const unitInput = line.querySelector(`[data-field="${unitF.name}"]`);
        const derivedControls = numFs
          .filter(f => f.name !== qtyF.name)
          .map(f => ({ field: f, el: line.querySelector(`[data-field="${f.name}"]`), base: Number(row.values?.[f.name]), manual: false }))
          .filter(item => item.el && Number.isFinite(item.base));
        for (const item of derivedControls) {
          item.el.addEventListener('input', () => { item.manual = true; });
        }
        const rescale = () => {
          const nextQty = Number(qtyInput?.value);
          if (!Number.isFinite(nextQty) || nextQty < 0) return;
          const nextUnit = String(unitInput?.value ?? baseUnit).trim().toLowerCase();
          let uRatio = 1;
          if (nextUnit && baseUnit && nextUnit !== baseUnit) {
            const fromU = unitFactors[baseUnit];
            const toU = unitFactors[nextUnit];
            if (!fromU || !toU || fromU[0] !== toU[0]) return;
            uRatio = toU[1] / fromU[1];
          }
          const factor = (nextQty / baseQty) * uRatio;
          if (!Number.isFinite(factor)) return;
          for (const item of derivedControls) {
            if (item.manual) continue;
            item.el.value = String(Math.round(item.base * factor * 100) / 100);
          }
        };
        qtyInput?.addEventListener('input', rescale);
        unitInput?.addEventListener('input', rescale);
        unitInput?.addEventListener('change', rescale);
      }
    }
    const remove = document.createElement('td');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quiet';
    button.textContent = 'Remove';
    button.onclick = () => { line.dataset.remove = '1'; line.hidden = true; };
    remove.append(button);
    line.append(remove);
    grid.append(line);
    return line;
  };
  const addNewRow = () => {
    const timeField = table.fields.find(field => field.name === table.timeField)
      || table.fields.find(field => field.type === 'date');
    const initialValues = (timeField && timeField.type === 'date' && dayInput?.value)
      ? { [timeField.name]: dayInput.value }
      : {};
    const added = paint({ id: '', values: initialValues });
    added.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    added.querySelector('input, select')?.focus();
    return added;
  };
  for (const row of sheetRows) paint(row);
  applySheetFilter(grid);
  if (!host) {
    get('tracker-add').onclick = () => addNewRow();
    get('tracker-save').onclick = () => saveSheet(table, grid, get('tracker-sheet'), get('tracker-save'));
  }
}

async function saveSheet(table, grid, host, saveButton) {
  if (saveButton?.disabled) return;
  if (saveButton) saveButton.disabled = true;
  const note = host.querySelector('.sheet-note') ?? get('tracker-note');
  note.textContent = 'Saving…';
  try {
    let queuedCount = 0;
    for (const line of grid.querySelectorAll('tr[data-sheet="row"]')) {
      const existingId = line.dataset.id;
      if (line.dataset.remove === '1') {
        if (existingId) {
          await api('/api/trackers/rows', { trackerId: table.id, entryId: existingId, remove: true });
        }
        continue;
      }
      const values = {};
      for (const input of line.querySelectorAll('input, select')) {
        const field = table.fields.find(item => item.name === input.dataset.field);
        if (!field) continue;
        const next = sheetValue(field, input.type === 'checkbox' ? input.checked : input.value);
        if (existingId) {
          values[field.name] = next;
        } else if (next !== null) {
          values[field.name] = next;
        }
      }
      if (existingId) {
        await api('/api/trackers/rows', { trackerId: table.id, entryId: existingId, values });
      } else if (Object.keys(values).length) {
        const retryKey = line.dataset.retryKey || (line.dataset.retryKey = crypto.randomUUID());
        const saved = await offlineQueue.sendOrQueue({
          path: '/api/trackers/rows',
          body: { trackerId: table.id, values, retryKey },
          retryKey
        });
        if (saved.queued) queuedCount += 1;
      }
    }
    if (queuedCount > 0) {
      const queuedMsg = 'Queued offline. Changes will sync automatically when online.';
      note.textContent = queuedMsg;
      const pageNote = get('tracker-note');
      if (pageNote) pageNote.textContent = queuedMsg;
      return;
    }
    await openSheet(table.id, host === get('tracker-sheet') ? undefined : host);
    const again = (host === get('tracker-sheet') ? get('tracker-sheet') : host).querySelector('.sheet-note');
    if (again) again.textContent = '✓ Saved';
    showSaveToast('✓ Changes saved');
    globalThis.dispatchEvent(new CustomEvent('vantage:data-changed'));
  } catch (error) {
    note.textContent = error.message;
    showSaveToast('Save failed: ' + error.message, true);
  }
  finally { if (saveButton) saveButton.disabled = false; }
}

function showSaveToast(message, isError = false) {
  let toast = document.getElementById('vantage-save-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'vantage-save-toast';
    toast.className = 'vantage-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    document.body.append(toast);
  }
  toast.textContent = message;
  toast.classList.toggle('is-error', Boolean(isError));
  toast.classList.add('is-visible');
  clearTimeout(showSaveToast._t);
  showSaveToast._t = setTimeout(() => toast.classList.remove('is-visible'), 2800);
}

async function openSheet(id, host) {
  const table = await api('/api/trackers/' + id + '/rows');
  if (host) host.replaceChildren();
  drawSheet(table, host);
}

function orderedChecklist(table) {
  const step = table.fields.find(field => field.type === 'count');
  const hasDone = table.fields.some(field => field.type === 'boolean');
  if (!step || !hasDone) return table.rows;
  return table.rows.map((row, index) => ({ row, index, step: Number(row.values?.[step.name]) }))
    .sort((left, right) => {
      const leftOk = Number.isFinite(left.step);
      const rightOk = Number.isFinite(right.step);
      if (leftOk && rightOk && left.step !== right.step) return left.step - right.step;
      if (leftOk !== rightOk) return leftOk ? -1 : 1;
      return String(left.row.at || '').localeCompare(String(right.row.at || '')) || left.index - right.index;
    })
    .map(item => item.row);
}

function groupTrackers(trackers) {
  const groups = new Map();
  for (const tracker of trackers) {
    const name = typeof tracker.section === 'string' && tracker.section.trim() ? tracker.section.trim() : 'Tables';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(tracker);
  }
  const keys = [...groups.keys()];
  const names = keys.length > 1 && groups.has('Tables')
    ? [...keys.filter(name => name !== 'Tables'), 'Tables']
    : keys;
  return names.map(name => ({ name, trackers: groups.get(name) }));
}

function appendTrackerGroups(list, trackers, onOpen, onDelete) {
  for (const { name, trackers: items } of groupTrackers(trackers)) {
    const group = document.createElement('section');
    group.className = 'tracker-group';
    const heading = document.createElement('h2');
    heading.className = 'tracker-section';
    heading.textContent = name;
    const cards = document.createElement('div');
    cards.className = 'tracker-cards';
    for (const tracker of items) {
      const tile = buildPickerCardTile(
        tracker.name,
        () => onOpen(tracker),
        onDelete ? () => onDelete(tracker) : null,
        tracker.name
      );
      cards.append(tile);
    }
    group.append(heading, cards);
    list.append(group);
  }
}

async function deleteTrackerWithConfirm(tracker, refresh, onError) {
  const ok = globalThis.confirm(`Move “${tracker.name}” to Trash? You can recover it anytime in the next 7 days.`);
  if (!ok) return;
  try {
    await api('/api/trackers/delete', { trackerId: tracker.id });
    await refresh();
  } catch (error) {
    onError(error.message);
  }
}

async function loadDeletedTrackers(wrap, summaryEl, listEl, refresh, onError) {
  if (!wrap || !summaryEl || !listEl) return;
  try {
    const { deleted } = await api('/api/trackers/deleted');
    const items = Array.isArray(deleted) ? deleted : [];
    listEl.replaceChildren();
    if (!items.length) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    summaryEl.textContent = `Recently deleted · ${items.length} (7-day recovery)`;
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'qf-tracker-row qf-trash-item';

      const info = document.createElement('div');
      info.className = 'qf-trash-meta';
      const title = document.createElement('span');
      title.className = 'qf-trash-name';
      title.textContent = item.name;
      const days = document.createElement('span');
      days.className = 'qf-trash-days';
      days.textContent = `${item.daysLeft}d left`;
      info.append(title, days);

      const actions = document.createElement('div');
      actions.className = 'qf-trash-actions';

      const recover = document.createElement('button');
      recover.type = 'button';
      recover.textContent = 'Recover';
      recover.onclick = async event => {
        event.stopPropagation();
        recover.disabled = true;
        try {
          await api('/api/trackers/recover', { trackerId: item.id });
          await refresh();
        } catch (error) {
          recover.disabled = false;
          onError(error.message);
        }
      };

      const purge = document.createElement('button');
      purge.type = 'button';
      purge.className = 'quiet qf-tracker-delete-btn qf-trash-purge-btn';
      purge.textContent = 'Delete forever';
      purge.onclick = async event => {
        event.stopPropagation();
        const ok = globalThis.confirm(`Permanently delete “${item.name}” and all of its rows? This cannot be undone.`);
        if (!ok) return;
        purge.disabled = true;
        try {
          await api('/api/trackers/purge', { trackerId: item.id });
          await refresh();
        } catch (error) {
          purge.disabled = false;
          onError(error.message);
        }
      };

      actions.append(recover, purge);
      row.append(info, actions);
      listEl.append(row);
    }
  } catch (error) {
    wrap.hidden = true;
    onError(error.message);
  }
}

async function loadTrackerList() {
  const list = get('tracker-list');
  const sheet = get('tracker-sheet');
  const trashWrap = get('tracker-trash-wrap');
  const trashSummary = get('tracker-trash-summary');
  const trashList = get('tracker-trash-list');
  list.hidden = false;
  sheet.hidden = true;
  list.replaceChildren();
  const refresh = () => loadTrackerList();
  try {
    const { trackers } = await api('/api/trackers');
    if (!trackers?.length) {
      list.textContent = 'No tables yet. Ask in chat to create one.';
    } else {
      appendTrackerGroups(
        list,
        trackers,
        tracker => {
          list.hidden = true;
          if (trashWrap) trashWrap.hidden = true;
          openSheet(tracker.id).catch(error => {
            list.hidden = false;
            sheet.hidden = true;
            status(error.message);
          });
        },
        tracker => { void deleteTrackerWithConfirm(tracker, refresh, status); }
      );
    }
  } catch (error) { status(error.message); }
  await loadDeletedTrackers(trashWrap, trashSummary, trashList, refresh, status);
}

async function showAbout() {
  const body = openPlace('About');
  const data = await api('/api/memory');
  const items = Array.isArray(data.items) ? data.items : [];
  const grouped = memoryGroups(items);
  if (!items.length) {
    body.textContent = 'Nothing lasting is stored yet. Notes from chat will gather here by group.';
    return;
  }
  const grid = document.createElement('div');
  grid.className = 'about-grid';
  const order = [...memoryKindOrder, ...[...grouped.keys()].filter(kind => !memoryKindOrder.includes(kind))];
  for (const kind of order) {
    const rows = grouped.get(kind);
    if (!rows?.length) continue;
    const card = document.createElement('section');
    card.className = 'about-card';
    const title = document.createElement('h3');
    title.textContent = memoryLabels[kind] || memoryKindLabel(kind);
    const list = document.createElement('ul');
    for (const item of rows.slice(0, 6)) {
      const line = document.createElement('li');
      line.textContent = item.body;
      list.append(line);
    }
    card.append(title, list);
    grid.append(card);
  }
  body.append(grid);
}

async function openChatDashboard(revision) {
  if (globalThis.location.hash !== '#compose') globalThis.location.hash = '#compose';
  if (revision != null) await api('/api/adaptive/activate', { revision });
  const { view: active } = await api('/api/adaptive/active');
  if (!active?.pageSpec) return;
  const body = openPlace('Dashboards');
  const toolbar = document.createElement('div');
  toolbar.className = 'section-head chat-place-toolbar';
  const label = body.querySelector('.chat-place-label');
  if (label) {
    label.textContent = active.name || 'Dashboards';
    label.style.margin = '0';
    toolbar.append(label);
  }
  const actions = document.createElement('div');
  actions.className = 'chat-place-actions';
  actions.style.display = 'inline-flex';
  actions.style.gap = '0.4rem';
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'quiet';
  back.textContent = '← All dashboards';
  back.onclick = () => { showBoards().catch(error => status(error.message)); };
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'quiet';
  close.textContent = 'Close';
  close.onclick = () => closePlace();
  actions.append(back, close);
  toolbar.append(actions);
  const grid = document.createElement('div');
  grid.id = 'chat-view-grid';
  grid.className = 'compose-grid dashboard-board dashboard-print-root';
  grid.dataset.revision = String(active.revision ?? '');
  body.replaceChildren(toolbar, grid);
  await renderSpec(active.pageSpec, 'chat-view-grid', { immediate: true });
}

async function showBoards() {
  const body = openPlace('Dashboards');
  const list = document.createElement('div');
  list.className = 'picker-list qf-boards-grid';
  body.append(list);
  const note = document.createElement('p');
  note.className = 'notice';
  body.append(note);
  const refresh = () => showBoards();
  try {
    const { views } = await apiMethod('/api/adaptive/views', 'GET');
    if (!views?.length) { note.textContent = 'No saved views yet.'; return; }
    for (const view of views) {
      const tile = buildPickerCardTile(
        `${view.name}${view.status === 'active' ? ' · open' : ''}`,
        async () => {
          note.textContent = 'Opening…';
          await openChatDashboard(view.revision);
          note.textContent = '';
        },
        () => { void deleteSavedBoard(view, refresh, msg => { note.textContent = msg; }); },
        view.name
      );
      list.append(tile);
    }
  } catch (error) { note.textContent = error.message; }
}

async function showTrackers() {
  const body = openPlace('Trackers');
  const list = document.createElement('div');
  list.className = 'picker-list';
  body.append(list);
  const trashWrap = document.createElement('details');
  trashWrap.className = 'qf-tracker-trash';
  trashWrap.hidden = true;
  const trashSummary = document.createElement('summary');
  trashSummary.textContent = 'Recently deleted (7-day recovery)';
  const trashList = document.createElement('div');
  trashList.className = 'picker-list';
  trashWrap.append(trashSummary, trashList);
  body.append(trashWrap);
  const note = document.createElement('p');
  note.className = 'notice';
  body.append(note);
  const setNote = msg => { note.textContent = msg; };
  const refresh = () => showTrackers();
  try {
    const { trackers } = await api('/api/trackers');
    if (!trackers?.length) {
      note.textContent = 'No tables yet. Ask in chat to create one.';
    } else {
      appendTrackerGroups(
        list,
        trackers,
        tracker => {
          const sheet = document.createElement('div');
          const label = body.querySelector('.chat-place-label');
          const back = document.createElement('button');
          back.type = 'button';
          back.className = 'quiet';
          back.textContent = 'All trackers';
          back.onclick = () => { showTrackers().catch(error => { note.textContent = error.message; }); };
          const bar = document.createElement('div');
          bar.className = 'chat-place-sticky-bar';
          const actions = document.createElement('div');
          actions.className = 'chat-place-actions';
          const closeBtn = document.createElement('button');
          closeBtn.type = 'button';
          closeBtn.className = 'quiet chat-place-close-btn';
          closeBtn.textContent = '✕ Close';
          closeBtn.onclick = () => closePlace();
          actions.append(back, closeBtn);
          bar.append(label, actions);
          body.replaceChildren(bar, sheet);
          openSheet(tracker.id, sheet).catch(error => {
            const fail = document.createElement('p');
            fail.className = 'notice';
            fail.textContent = error.message;
            sheet.replaceChildren(fail);
          });
        },
        tracker => { void deleteTrackerWithConfirm(tracker, refresh, setNote); }
      );
    }
  } catch (error) { note.textContent = error.message; }
  await loadDeletedTrackers(trashWrap, trashSummary, trashList, refresh, setNote);
}

function bindPlace(id, title, show) {
  const button = get(id);
  button.dataset.place = title;
  button.onclick = () => {
    if (button.getAttribute('aria-pressed') === 'true') { closePlace(); return; }
    show().catch(error => status(error.message));
  };
}
get('tracker-back').onclick = () => { loadTrackerList().catch(error => status(error.message)); };
bindPlace('rail-boards', 'Dashboards', showBoards);
bindPlace('rail-trackers', 'Trackers', showTrackers);
bindPlace('rail-about', 'About', showAbout);
// Settings and the weekly recap live in the account menu; the rail reuses those handlers.
for (const [railId, menuId] of [['rail-settings', 'settings-open'], ['rail-recap', 'share-weekly-recap-btn']]) {
  const railButton = get(railId);
  if (!railButton) continue;
  if (!get(menuId)) { railButton.hidden = true; continue; }
  railButton.onclick = () => get(menuId).click();
}
// Mobile auto-collapsing drawer & desktop collapse toggle for #vantage-rail
(() => {
  const rail = get('vantage-rail');
  const toggle = get('vantage-rail-toggle');
  const scrim = get('vantage-rail-scrim');
  const collapseBtn = get('rail-collapse-btn');
  if (!rail) return;
  const isMobile = () => globalThis.matchMedia('(max-width: 768px)').matches;
  const setDrawerOpen = (open) => {
    document.body.classList.toggle('rail-drawer-open', open);
    if (toggle) toggle.setAttribute('aria-expanded', String(open));
    if (scrim) scrim.hidden = !open;
  };
  if (toggle) {
    toggle.addEventListener('click', () => {
      if (isMobile()) {
        setDrawerOpen(!document.body.classList.contains('rail-drawer-open'));
      } else {
        const nextCollapsed = !document.body.classList.contains('rail-collapsed');
        document.body.classList.toggle('rail-collapsed', nextCollapsed);
        if (collapseBtn) collapseBtn.setAttribute('aria-expanded', String(!nextCollapsed));
      }
    });
  }
  if (scrim) scrim.addEventListener('click', () => setDrawerOpen(false));
  if (collapseBtn) {
    collapseBtn.addEventListener('click', () => {
      if (isMobile()) {
        setDrawerOpen(!document.body.classList.contains('rail-drawer-open'));
        return;
      }
      const nextCollapsed = !document.body.classList.contains('rail-collapsed');
      document.body.classList.toggle('rail-collapsed', nextCollapsed);
      collapseBtn.setAttribute('aria-expanded', String(!nextCollapsed));
    });
  }
  rail.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('button.vantage-rail-btn');
    if (btn && btn.id !== 'rail-collapse-btn' && isMobile()) setDrawerOpen(false);
  });
  globalThis.addEventListener('resize', () => {
    if (!isMobile()) setDrawerOpen(false);
  });
})();
get('memory-open-about').onclick = () => {
  get('settings-dialog').close();
  globalThis.location.hash = '#compose';
  showAbout().catch(error => status(error.message));
};

function printableRoots() {
  const candidates = [
    ...document.querySelectorAll('.dashboard-print-root'),
    ...document.querySelectorAll('#compose-preview:not([hidden]) #compose-grid')
  ];
  const seen = new Set();
  return candidates.filter(el => {
    if (!el || seen.has(el)) return false;
    seen.add(el);
    if (el.hidden) return false;
    const page = el.closest('.page');
    if (page?.hidden) return false;
    const place = el.closest('#chat-place');
    if (place?.hidden) return false;
    return el.children.length > 0 && el.getClientRects().length > 0;
  });
}

function syncRailPrint() {
  const button = get('dashboard-print');
  if (!button) return;
  const hide = printableRoots().length === 0;
  if (button.hidden !== hide) button.hidden = hide;
}

function printVisibleDashboard() {
  const roots = printableRoots();
  document.querySelectorAll('.dashboard-print-root, #compose-grid').forEach(el => {
    if (roots.includes(el)) {
      el.classList.add('dashboard-print-root');
      el.setAttribute('data-print-active', '');
    } else {
      el.removeAttribute('data-print-active');
    }
  });
  if (!roots.length) {
    const emptyMsg = 'Open a dashboard first, then print.';
    status(emptyMsg);
    const speechStatus = document.getElementById('compose-speech-status');
    if (speechStatus) speechStatus.textContent = emptyMsg;
    return;
  }
  document.body.classList.add('printing-dashboard');
  const done = () => {
    document.body.classList.remove('printing-dashboard');
    document.querySelectorAll('.dashboard-print-root, #compose-grid').forEach(el => el.removeAttribute('data-print-active'));
    globalThis.removeEventListener('afterprint', done);
  };
  globalThis.addEventListener('afterprint', done);
  globalThis.print();
}
get('dashboard-print').onclick = printVisibleDashboard;
get('dashboard-print-page').onclick = printVisibleDashboard;
{
  let railPrintTimer;
  const queueRailPrint = () => {
    globalThis.clearTimeout(railPrintTimer);
    railPrintTimer = globalThis.setTimeout(syncRailPrint, 60);
  };
  new MutationObserver(queueRailPrint).observe(get('journal'), { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
  globalThis.addEventListener('hashchange', queueRailPrint);
  syncRailPrint();
}

document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => get(button.dataset.close).close();
});
function refreshVisibleDataViews() {
  if (document.getElementById('chat-view-grid')) void openChatDashboard();
  if (!get('active-personal-view')?.hidden || !get('page-dashboard')?.hidden) void loadActiveView();
  if (!get('page-boards')?.hidden) void loadBoards();
  if (!get('page-trackers')?.hidden) {
    if (!get('tracker-sheet')?.hidden && openTracker?.id) void openSheet(openTracker.id);
    else void loadTrackerList();
  }
  if (!get('chat-place')?.hidden && openTracker?.id) {
    const placeHost = get('chat-place-body')?.querySelector('.sheet-wrap')?.parentElement;
    if (placeHost && placeHost !== get('tracker-sheet')) void openSheet(openTracker.id, placeHost);
  }
}

globalThis.addEventListener('hashchange', selectPage);
globalThis.addEventListener('vantage:data-changed', refreshVisibleDataViews);
globalThis.addEventListener('vantage:data-updated', refreshVisibleDataViews);
dayInput.onchange = () => {
  if (dayInput.value) {
    if (document.getElementById('chat-view-grid')) void openChatDashboard();
    if (!get('active-personal-view')?.hidden) void loadActiveView();
  }
};
dayInput.value = dateFormat.format(new Date());
try {
  const sessionInfo = await api('/api/session');
  if (sessionInfo.mode === 'personal') {
    const badge = document.getElementById('active-account-badge');
    if (badge && typeof sessionInfo.username === 'string' && sessionInfo.username) {
      const shortName = sessionInfo.username.split('@')[0];
      badge.textContent = shortName;
      badge.title = `Signed in as ${sessionInfo.username}`;
      badge.hidden = false;
    }
    try {
      const saved = await api('/api/v1/preset');
      if (presetNames.includes(saved.preset)) applyPreset(saved.preset);
    } catch { /* localStorage remains the fallback */ }
    selectPage();
    get('journal').hidden = false;
    void offlineQueue.flushQueue();
    void initDailyAudit();
    profile = await api('/api/profile');
  } else globalThis.location.replace('/');
} catch (error) {
  get('journal').hidden = false;
  status(error.message);
}
