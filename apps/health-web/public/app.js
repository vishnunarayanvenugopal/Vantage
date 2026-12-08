import {refreshAppearance,clearAppearance} from './appearance.js';
import {refreshEvolution,clearEvolution} from './evolution.js';
import {initJournal,refreshJournal,clearJournal} from './journal.js';
import { loadView, refreshView, clearView } from './views.js';
const get = id => document.getElementById(id);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
let refresh = 0;
let loggedIn = false;
let accountEpoch = 0;
const pending = new Map();
function today() {
  const parts = new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = type => parts.find(p => p.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}
get('date').value = today();

function message(content = '', error = false) {
  const status = get('status');
  status.hidden = !content;
  status.textContent = content;
  status.classList.toggle('error', error);
}
function screen(active) {
  loggedIn = active;
  accountEpoch++;
  refresh++;
  get('login').hidden = active;
  get('dashboard').hidden = !active;
  // Optional feature controls remain part of the governed implementation, but
  // are not shown in the personal daily workspace after authentication.
  const featureSettings = get('feature-settings');
  if (featureSettings) featureSettings.hidden = active;
  get('logout').hidden = !active;
  if (!active) {
    pending.clear();
    clearAppearance();
    clearView();
    clearEvolution();
    clearJournal();
    get('meals').replaceChildren();
    get('food-form').reset();
    get('weight-form').reset();

  }
}
async function api(path, data) {
  const identity = accountEpoch;
  const response = await fetch(path, data === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && loggedIn && identity === accountEpoch) screen(false);
    throw new Error(result.error);
  }
  return result;
}
async function loadDay() {
  const active = ++refresh;
  const date = get('date').value;
  const query = new URLSearchParams({ date, zone });
  if (active !== refresh) return;
  get('export').href = '/api/export?' + query;
  get('day-title').textContent = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(date + 'T00:00:00Z'));
  await refreshAppearance();
  if(active!==refresh)return;
  await refreshView();
  if(active===refresh)await refreshJournal();
  if(active===refresh)await refreshEvolution();
}
function form(id, submit) {
  const element = get(id);
  document.addEventListener('submit', async event => {
    if (event.target !== element && event.target.dataset.commandForm !== id) return;
    const submitted = event.target;
    event.preventDefault();
    const identity = accountEpoch;
    const button = submitted.querySelector('button');
    button.disabled = true;
    message();
    try { await submit(new FormData(submitted), submitted); }
    catch (error) { if(identity === accountEpoch) message(error.message, true); }
    finally { button.disabled = false; }
  });
}
initJournal(loadDay);
form('login-form', async (values, element) => {
  const session = await api('/api/login', Object.fromEntries(values));
  if (session.mode === 'personal') { globalThis.location.href = '/personal-dashboard#compose'; return; }
  element.reset();
  screen(true);
  await loadView();
  await loadDay();
});
function logForm(id, path, values, success) {
  form(id, async (fields, element) => {
    const identity = accountEpoch;
    const date = get('date').value;
    const details = values(fields);
    const signature = JSON.stringify({ date, ...details });
    let prior = pending.get(id);
    if (prior?.signature !== signature) {
      const timestamp = date === today() ? new Date() : new Date(date + 'T12:00:00');
      prior = { signature, data: { ...details, occurredAt: timestamp.toISOString(), timeZone: zone, idempotencyKey: crypto.randomUUID() } };
      pending.set(id, prior);
    }
    await api(path, prior.data);
    if(identity !== accountEpoch) return;
    pending.delete(id);
    element.reset();
    await loadDay();
    message(success);
  });
}
logForm('food-form', '/api/food', fields => ({ text: fields.get('text') }), 'Meal saved');
logForm('weight-form', '/api/weight', fields => ({ weightKg: Number(fields.get('weight')) }), 'Weight saved');
get('date').addEventListener('change', () => { if (get('date').value) void loadDay().catch(error => message(error.message, true)); });
get('logout').addEventListener('click', async () => {
  try { await api('/api/logout', {}); pending.clear(); screen(false); message(); get('login-form').elements.username.focus(); }
  catch (error) { message(error.message, true); }
});
try {
  const session = await api('/api/session');
  if (session.mode === 'personal') globalThis.location.replace('/personal-dashboard#compose');
  else {
  screen(true);
  await loadView();
  await loadDay();
  }
} catch (error) {
  if (!loggedIn) screen(false);
  if (error.message !== 'Sign in to continue') message(error.message, true);
}
