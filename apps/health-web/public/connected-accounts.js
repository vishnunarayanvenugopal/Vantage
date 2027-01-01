// Connected Accounts panel: shows and manages the person's own Google connections.
// It only reads status from the server; it knows shapes (connected / not connected), not subjects.
const get = id => document.getElementById(id);

async function call(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  });
  if (response.status === 401) { globalThis.location.replace('/'); return {}; }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(result.error ?? 'Request failed.');
  return result;
}

function say(text) { get('connected-accounts-status').textContent = text; }

function button(label, onClick, quiet = true) {
  const element = document.createElement('button');
  element.type = 'button';
  if (quiet) element.className = 'quiet';
  element.textContent = label;
  element.onclick = async () => {
    element.disabled = true;
    try { await onClick(); } catch (error) { say(error.message); } finally { element.disabled = false; }
  };
  return element;
}

function row(title, detail, actions, extra) {
  const wrap = document.createElement('div');
  wrap.className = 'ca-row';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const text = document.createElement('p');
  text.className = 'hint';
  text.textContent = detail;
  const bar = document.createElement('div');
  bar.className = 'setup-copy-actions';
  bar.append(...actions);
  wrap.append(heading, text, ...(extra ? [extra] : []), bar);
  return wrap;
}

const go = path => () => { globalThis.location.assign(path); };
const connection = state => state?.googleEmail ? `Connected (${state.googleEmail})` : state?.enabled ? 'Connected' : 'Not connected';

async function disconnect(path) {
  await call(path, 'POST');
  say('Disconnected.');
  await load();
}

function driveRow(drive) {
  const linked = drive.mode === 'oauth' && drive.enabled === true;
  let detail = connection(linked ? drive : {});
  if (drive.lastBackupAt || drive.lastBackupDate) {
    const when = new Date(drive.lastBackupAt ?? drive.lastBackupDate);
    const label = Number.isNaN(when.getTime()) ? (drive.lastBackupDate ?? drive.lastBackupAt) : when.toLocaleString();
    detail += ` · Last backup: ${label}${typeof drive.lastBackupRowCount === 'number' ? ` (${drive.lastBackupRowCount} rows)` : ''}`;
  }
  const result = document.createElement('p');
  result.className = 'hint';
  result.setAttribute('role', 'status');
  const actions = [button(linked ? 'Reconnect Google Drive' : 'Connect Google Drive', go('/api/v1/drive-vault/oauth/start?redirect=1'), linked)];
  if (linked) {
    actions.push(button('Backup Now', async () => {
      result.textContent = 'Backing up…';
      const done = await call('/api/v1/drive-vault/backup-now', 'POST');
      const rows = Object.values(done.tableCounts ?? {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
      result.textContent = `Backup complete: ${rows} rows. `;
      if (typeof done.webViewLink === 'string' && /^https:\/\//.test(done.webViewLink)) {
        const link = document.createElement('a');
        link.href = done.webViewLink; link.target = '_blank'; link.rel = 'noopener'; link.textContent = 'Open in Drive';
        result.append(link);
      }
    }, false));
    actions.push(button('Disconnect', () => disconnect('/api/v1/drive-vault/disconnect')));
  }
  if (drive.oauthConfigured === false) detail += ' · Google sign-in is not configured on this server';
  return row('Google Drive', detail, actions, result);
}

function gmailRow(mail) {
  const linked = mail.enabled === true;
  const actions = [button(linked ? 'Reconnect Gmail' : 'Connect Gmail', go('/api/v1/email-sync/oauth/start?redirect=1'), linked)];
  if (linked) actions.push(button('Disconnect', () => disconnect('/api/v1/email-sync/disconnect')));
  return row('Gmail', connection(mail), actions);
}

function calendarRow(data) {
  const google = (data.sources ?? []).filter(source => source.type === 'google_oauth');
  const detail = google.length
    ? `${google.length} connected: ${google.map(source => source.googleEmail ? `${source.label} (${source.googleEmail})` : source.label).join(', ')}`
    : 'Not connected';
  return row('Google Calendar', detail, [
    button('Connect Personal Calendar', go('/api/v1/calendar/oauth/start?label=Personal&redirect=1')),
    button('Connect Work Calendar', go('/api/v1/calendar/oauth/start?label=Work&redirect=1'))
  ]);
}

async function load() {
  const list = get('connected-accounts-list');
  const [drive, mail, calendar] = await Promise.allSettled([
    call('/api/v1/drive-vault'), call('/api/v1/email-sync'), call('/api/v1/calendar/sources')
  ]);
  const failed = (name, outcome) => row(name, `Unavailable: ${outcome.reason?.message ?? 'could not load'}`, []);
  list.replaceChildren(
    drive.status === 'fulfilled' ? driveRow(drive.value) : failed('Google Drive', drive),
    mail.status === 'fulfilled' ? gmailRow(mail.value) : failed('Gmail', mail),
    calendar.status === 'fulfilled' ? calendarRow(calendar.value) : failed('Google Calendar', calendar)
  );
  clearMcpSnippet();
  await Promise.allSettled([loadToday(), loadRhythm(), loadWatchdog(), loadRoutines(), loadMcp()]);
}

// ---------------------------------------------------------------------------
// Daily Rhythm, Watchdog & Routines. Shapes only: every title, table name and routine name shown is stored text.
// ---------------------------------------------------------------------------

const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The browser's own zone. Used only when no zone is entered. */
function browserTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; }
}

/** The brief sections, by the names the server accepts (DAILY_SECTIONS in daily-rhythm.ts). The labels are the copy shown to the person. */
const RHYTHM_SECTIONS = [
  ['calendar', 'Calendar events'],
  ['watchdog', 'Watchdog: due items'],
  ['inbox', 'Inbox'],
  ['routines', 'Routines'],
  ['goals', 'Goals'],
  ['stale', 'Stale tables'],
  ['reminders', 'Reminders still open (evening)'],
  ['tomorrow', 'Tomorrow preview (evening)']
];

/** The stored zone the server dates the skip by. Set from each saved config. */
let rhythmZone = '';

function buildRhythmSections() {
  const box = get('rhythm-sections');
  if (!box) return;
  box.replaceChildren(...RHYTHM_SECTIONS.map(([key, label]) => {
    const wrap = document.createElement('label');
    wrap.className = 'memory-learn';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.rhythmSection = key;
    input.addEventListener('change', () => { void saveSections(); });
    wrap.append(input, document.createTextNode(` ${label}`));
    return wrap;
  }));
}

/** The day after today in a zone, as YYYY-MM-DD. Falls back to the browser's zone when the zone is not valid. */
function tomorrowIn(zone) {
  const options = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let parts;
  try { parts = new Intl.DateTimeFormat('en-US', { ...options, timeZone: zone || undefined }).formatToParts(new Date()); }
  catch { parts = new Intl.DateTimeFormat('en-US', options).formatToParts(new Date()); }
  const part = type => Number(parts.find(item => item.type === type).value);
  return new Date(Date.UTC(part('year'), part('month') - 1, part('day') + 1)).toISOString().slice(0, 10);
}

function fillRhythm(config) {
  get('rhythm-enabled').checked = config.enabled === true;
  get('rhythm-morning').value = config.morningTime ?? '';
  get('rhythm-evening').value = config.eveningTime ?? '';
  get('rhythm-timezone').value = config.timeZone || browserTimeZone();
  rhythmZone = config.timeZone || '';
  const muted = Array.isArray(config.mutedSections) ? config.mutedSections : [];
  for (const input of document.querySelectorAll('[data-rhythm-section]')) {
    input.checked = !muted.includes(input.dataset.rhythmSection);
  }
  const skip = typeof config.skipDate === 'string' ? config.skipDate : '';
  const indicator = get('rhythm-skip-indicator');
  indicator.hidden = !skip;
  indicator.textContent = skip ? `Brief skipped on ${skip}` : '';
  get('rhythm-skip-clear').hidden = !skip;
}

async function saveSections() {
  const status = get('rhythm-status');
  const muted = [...document.querySelectorAll('[data-rhythm-section]')]
    .filter(input => !input.checked)
    .map(input => input.dataset.rhythmSection);
  status.textContent = 'Saving…';
  try {
    fillRhythm(await call('/api/v1/personal/daily-rhythm', 'POST', { mutedSections: muted }));
    status.textContent = 'Saved';
  } catch (error) {
    status.textContent = error.message;
  }
}

/** Sets or clears the skip day. `null` clears it. */
async function setSkip(skipDate) {
  const status = get('rhythm-status');
  status.textContent = 'Saving…';
  try {
    fillRhythm(await call('/api/v1/personal/daily-rhythm', 'POST', { skipDate }));
    status.textContent = 'Saved';
  } catch (error) {
    status.textContent = error.message;
  }
}

async function loadRhythm() {
  const status = get('rhythm-status');
  try {
    fillRhythm(await call('/api/v1/personal/daily-rhythm'));
    status.textContent = '';
  } catch (error) {
    status.textContent = `Daily Rhythm unavailable: ${error.message}`;
  }
}

async function saveRhythm() {
  const status = get('rhythm-status');
  const morningTime = get('rhythm-morning').value;
  const eveningTime = get('rhythm-evening').value;
  if (!TIME_OF_DAY.test(morningTime) || !TIME_OF_DAY.test(eveningTime)) {
    status.textContent = 'Enter the morning and evening times as HH:MM.';
    return;
  }
  const timeZone = get('rhythm-timezone').value.trim() || browserTimeZone();
  status.textContent = 'Saving…';
  try {
    const saved = await call('/api/v1/personal/daily-rhythm', 'POST', {
      enabled: get('rhythm-enabled').checked,
      morningTime,
      eveningTime,
      timeZone
    });
    fillRhythm(saved);
    status.textContent = 'Saved.';
  } catch (error) {
    status.textContent = error.message;
  }
}

function listItem(text) {
  const item = document.createElement('li');
  item.textContent = text;
  return item;
}

function daysPhrase(daysAway) {
  if (daysAway < 0) return `${-daysAway}d ago`;
  return daysAway === 0 ? 'today' : `in ${daysAway}d`;
}

async function loadWatchdog() {
  const list = get('watchdog-list');
  try {
    const data = await call('/api/v1/watchdog/upcoming');
    const items = Array.isArray(data.items) ? data.items : [];
    list.replaceChildren(...(items.length
      ? items.map(item => listItem(`${item.title} — ${item.date} (${daysPhrase(item.daysAway)})${item.tableName ? ` [${item.tableName}]` : ''}`))
      : [listItem('Nothing due in the next 30 days.')]));
  } catch (error) {
    list.replaceChildren(listItem(`Unavailable: ${error.message}`));
  }
}

async function loadRoutines() {
  const list = get('routines-list');
  try {
    const data = await call('/api/v1/personal/routines');
    const routines = Array.isArray(data.routines) ? data.routines : [];
    list.replaceChildren(...(routines.length
      ? routines.map(routine => listItem(`${routine.name} — cycle length ${routine.cycleLength} · linked table: ${routine.linkedTrackerName}`))
      : [listItem('No routines stored yet.')]));
  } catch (error) {
    list.replaceChildren(listItem(`Unavailable: ${error.message}`));
  }
}

// ---------------------------------------------------------------------------
// Today: one quiet card with the next routine slot, watchdog, goals and stale tables, and one-tap repeats.
// A tap on a repeat writes one row: that tap is the person's yes. Every line is stored text.
// ---------------------------------------------------------------------------

function todayLines(today) {
  const lines = [];
  const routines = Array.isArray(today.routines) ? today.routines : [];
  const next = routines.find(item => item.slot);
  if (next) {
    lines.push(`Next routine slot: ${next.name} — ${next.slot.title}`);
  } else {
    const asked = routines.find(item => item.ask);
    lines.push(asked ? `Routine position: ${asked.ask.question}` : 'Next routine slot: none stored');
  }
  const watch = Array.isArray(today.watchdog) ? today.watchdog : [];
  lines.push(watch.length ? `Watchdog: ${watch.length} due or overdue, starting with ${watch[0].title}` : 'Watchdog: nothing due soon');
  const goals = Array.isArray(today.goals) ? today.goals : [];
  if (goals.length) {
    for (const goal of goals.slice(0, 3)) lines.push(`Goal: ${goal.tableName}: ${goal.label} — ${goal.target}`);
  } else {
    lines.push('Goals: none active');
  }
  const stale = Array.isArray(today.staleTrackers) ? today.staleTrackers : [];
  for (const tracker of stale.slice(0, 3)) lines.push(`Stale table: ${tracker.trackerName}, last ${tracker.lastDay} (${tracker.daysAgo} days ago)`);
  return lines;
}

function chipButton(chip) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'quiet';
  element.textContent = chip.label;
  element.addEventListener('click', () => { void repeatChip(chip, element); });
  return element;
}

async function repeatChip(chip, element) {
  const status = get('today-status');
  element.disabled = true;
  status.textContent = 'Saving…';
  try {
    await call('/api/v1/personal/quick-repeat', 'POST', { trackerName: chip.trackerName, values: chip.lastValues });
    status.textContent = 'Saved';
    await loadToday();
  } catch (error) {
    status.textContent = error.message;
    element.disabled = false;
  }
}

async function loadToday() {
  const list = get('today-list');
  if (!list) return;
  try {
    const today = await call('/api/v1/personal/today');
    list.replaceChildren(...todayLines(today).map(listItem));
    const chips = Array.isArray(today.quickRepeatChips) ? today.quickRepeatChips : [];
    get('today-chips').replaceChildren(...chips.slice(0, 6).map(chipButton));
  } catch (error) {
    list.replaceChildren(listItem(`Unavailable: ${error.message}`));
  }
}

const rhythmSave = get('rhythm-save');
if (rhythmSave) rhythmSave.addEventListener('click', () => { void saveRhythm(); });
const skipTomorrow = get('rhythm-skip-tomorrow');
if (skipTomorrow) skipTomorrow.addEventListener('click', () => { void setSkip(tomorrowIn(rhythmZone)); });
const skipClear = get('rhythm-skip-clear');
if (skipClear) skipClear.addEventListener('click', () => { void setSkip(null); });
buildRhythmSections();

// ---------------------------------------------------------------------------
// Connected AI (MCP): one token per AI app, with only the permissions ticked. The token is shown once.
// Every line is built with textContent. The token is never logged and never sent anywhere but the config the person copies.
// ---------------------------------------------------------------------------

/** How long a new connection works before it must be made again. */
const MCP_EXPIRY_DAYS = 90;

function mcpStatus() { return get('connected-ai-status'); }

function mcpScopeBoxes() { return [...document.querySelectorAll('[data-mcp-scope]')]; }

function mcpChosenScopes() { return mcpScopeBoxes().filter(box => box.checked).map(box => box.dataset.mcpScope); }

/** Warns, without blocking, when a document can be read and a row written in the same connection. */
function mcpWarn() {
  const scopes = mcpChosenScopes();
  const warning = get('connected-ai-warning');
  const both = scopes.includes('read:docs') && scopes.includes('write:entries');
  warning.textContent = both
    ? 'Reading documents and adding rows together lets text inside a document try to steer a write. Allow both only if you trust every document stored.'
    : '';
  warning.hidden = !both;
}

function shortDate(value) {
  const when = new Date(value);
  return Number.isNaN(when.getTime()) ? '' : when.toLocaleDateString();
}

function mcpState(device) {
  if (device.revokedAt) return 'Revoked';
  if (device.expiresAt && Date.parse(device.expiresAt) <= Date.now()) return 'Expired';
  return 'Active';
}

function mcpRow(device) {
  const state = mcpState(device);
  const detail = [
    `Permissions: ${(device.scopes ?? []).join(', ')}`,
    `Created ${shortDate(device.createdAt)}`,
    device.expiresAt ? `Expires ${shortDate(device.expiresAt)}` : '',
    device.lastSeenAt ? `Last used ${shortDate(device.lastSeenAt)}` : 'Not used yet',
    state
  ].filter(Boolean).join(' · ');
  const actions = state === 'Active' ? [button('Revoke', () => revokeMcp(device.id, device.label), false)] : [];
  return row(device.label, detail, actions);
}

async function revokeMcp(id, label) {
  await call(`/api/core/v1/devices?id=${encodeURIComponent(id)}`, 'DELETE');
  mcpStatus().textContent = `Revoked ${label}. It stops working at once.`;
  await loadMcp();
}

async function loadMcp() {
  const list = get('connected-ai-list');
  if (!list) return;
  try {
    const data = await call('/api/core/v1/devices');
    const connections = (Array.isArray(data.devices) ? data.devices : []).filter(device => device.kind === 'mcp');
    if (!connections.length) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'No AI connections yet.';
      list.replaceChildren(empty);
      return;
    }
    list.replaceChildren(...connections.map(mcpRow));
  } catch (error) {
    const failed = document.createElement('p');
    failed.className = 'hint';
    failed.textContent = `Unavailable: ${error.message}`;
    list.replaceChildren(failed);
  }
}

/** The config an AI app reads. Every common MCP client takes this shape: a URL and a bearer header. */
function showMcpSnippet(token) {
  const url = new URL('/mcp', globalThis.location.origin).href;
  const config = { mcpServers: { vantage: { url, headers: { Authorization: `Bearer ${token}` } } } };
  get('connected-ai-snippet').textContent = JSON.stringify(config, null, 2);
  get('connected-ai-result').hidden = false;
}

/** Removes the token from the page. Called when the settings panel opens again. */
function clearMcpSnippet() {
  const snippet = get('connected-ai-snippet');
  if (snippet) snippet.textContent = '';
  const result = get('connected-ai-result');
  if (result) result.hidden = true;
}

async function createMcp(event) {
  event.preventDefault();
  const label = get('connected-ai-label').value.trim();
  const scopes = mcpChosenScopes();
  const status = mcpStatus();
  if (!label) { status.textContent = 'Give the connection a name.'; return; }
  if (!scopes.length) { status.textContent = 'Tick at least one permission.'; return; }
  status.textContent = 'Creating…';
  try {
    const expiresAt = new Date(Date.now() + MCP_EXPIRY_DAYS * 86_400_000).toISOString();
    const created = await call('/api/core/v1/devices', 'POST', { label, scopes, kind: 'mcp', expiresAt });
    showMcpSnippet(created.token);
    get('connected-ai-label').value = '';
    status.textContent = `Created ${label}. Copy its config now; the token is not shown again.`;
    await loadMcp();
  } catch (error) {
    status.textContent = error.message;
  }
}

const mcpForm = get('connected-ai-form');
if (mcpForm) {
  mcpForm.addEventListener('submit', event => { void createMcp(event); });
  for (const box of mcpScopeBoxes()) box.addEventListener('change', mcpWarn);
  mcpWarn();
}
const mcpCopy = get('connected-ai-copy');
if (mcpCopy) {
  mcpCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(get('connected-ai-snippet').textContent);
      mcpStatus().textContent = 'Config copied.';
    } catch {
      mcpStatus().textContent = 'Could not copy. Select the config text and copy it.';
    }
  });
}

const dialog = get('settings-dialog');
if (dialog) {
  new MutationObserver(() => {
    if (dialog.open) { say(''); get('today-status').textContent = ''; void load(); }
  }).observe(dialog, { attributes: true, attributeFilter: ['open'] });
}
