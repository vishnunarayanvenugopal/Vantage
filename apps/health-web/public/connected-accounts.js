// Connected Accounts panel: shows and manages the person's own Google connections.
// It only reads status from the server; it knows shapes (connected / not connected), not subjects.
const get = id => document.getElementById(id);

async function call(path, method = 'GET') {
  const response = await fetch(path, { method });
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
}

const dialog = get('settings-dialog');
if (dialog) {
  new MutationObserver(() => { if (dialog.open) { say(''); void load(); } }).observe(dialog, { attributes: true, attributeFilter: ['open'] });
}
