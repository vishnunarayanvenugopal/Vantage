/**
 * Paste this into a new Apps Script project bound to your spreadsheet
 * (Extensions → Apps Script), then:
 * 1. Project settings → Script properties:
 *      TOKEN = a long random string you keep private
 * 2. Deploy → New deployment → Web app
 *      Execute as: Me
 *      Who has access: Anyone
 * 3. Send the web app URL and the spreadsheet id. Do not send the token in chat;
 *    put the token in the Mac job yourself as LIFE_OS_SHEET_TOKEN.
 *
 * The sheet is one tab per tracker. The first row is the column names.
 * id is the row key. A later put with the same id replaces that row.
 */
function json(body) {
  return ContentService
    .createTextOutput(JSON.stringify(body))
    .setMimeType(ContentService.MimeType.JSON);
}

function book() {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function authorised(body) {
  const token = PropertiesService.getScriptProperties().getProperty('TOKEN');
  return Boolean(token) && body && body.token === token;
}

function tab(name) {
  const spreadsheet = book();
  let sheet = spreadsheet.getSheetByName(name);
  if (!sheet) sheet = spreadsheet.insertSheet(name);
  return sheet;
}

function headersOf(sheet) {
  const width = Math.max(sheet.getLastColumn(), 1);
  const values = sheet.getRange(1, 1, 1, width).getValues()[0];
  return values.map(value => String(value || '')).filter(Boolean);
}

function ensureHeaders(sheet, columns) {
  const current = headersOf(sheet);
  const next = current.length ? current.slice() : [];
  for (const column of columns) if (!next.includes(column)) next.push(column);
  if (!next.includes('id')) next.unshift('id');
  if (next.join('\t') !== current.join('\t')) {
    sheet.getRange(1, 1, 1, next.length).setValues([next]);
  }
  return next;
}

function cellText(value) {
  if (Object.prototype.toString.call(value) === '[object Date]') {
    const zone = Session.getScriptTimeZone();
    const clock = Utilities.formatDate(value, zone, 'HH:mm:ss');
    return clock === '00:00:00'
      ? Utilities.formatDate(value, zone, 'yyyy-MM-dd')
      : Utilities.formatDate(value, zone, 'yyyy-MM-dd HH:mm');
  }
  return value === '' || value == null ? null : value;
}

function readRows(sheet) {
  const headers = headersOf(sheet);
  if (!headers.length || sheet.getLastRow() < 2) return { columns: headers, rows: [] };
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues();
  const rows = values.filter(line => line.some(cell => cell !== '' && cell != null)).map(line => {
    const row = {};
    headers.forEach((name, index) => { row[name] = cellText(line[index]); });
    return row;
  });
  return { columns: headers, rows };
}

function writeRow(sheet, row) {
  const columns = ensureHeaders(sheet, Object.keys(row));
  const id = String(row.id || '');
  if (!id) throw new Error('Each row needs an id.');
  const found = readRows(sheet);
  const line = columns.map(name => row[name] == null ? '' : row[name]);
  const index = found.rows.findIndex(item => String(item.id) === id);
  if (index >= 0) sheet.getRange(index + 2, 1, 1, columns.length).setValues([line]);
  else sheet.appendRow(line);
}

function replaceTable(sheet, columns, rows) {
  sheet.clear();
  const headers = ensureHeaders(sheet, columns);
  if (!rows.length) return headers;
  const lines = rows.map(row => headers.map(name => row[name] == null ? '' : row[name]));
  sheet.getRange(2, 1, lines.length, headers.length).setValues(lines);
  return headers;
}

function tableNames() {
  return book().getSheets().map(sheet => sheet.getName()).filter(name => name !== 'Sheet1');
}

function apiList() {
  try { return { tables: tableNames() }; }
  catch (error) { return { error: error.message || 'The list failed.' }; }
}

function apiRows(name) {
  try { return readRows(tab(String(name || ''))); }
  catch (error) { return { error: error.message || 'The rows failed.' }; }
}

function apiPut(name, row) {
  try {
    writeRow(tab(String(name || '')), row || {});
    return { ok: true };
  } catch (error) { return { error: error.message || 'The row was not saved.' }; }
}

function apiRemove(name, id) {
  try {
    const sheet = tab(String(name || ''));
    const found = readRows(sheet);
    const index = found.rows.findIndex(item => String(item.id) === String(id || ''));
    if (index >= 0) sheet.deleteRow(index + 2);
    return { ok: true };
  } catch (error) { return { error: error.message || 'The row was not removed.' }; }
}

function doGet() {
  return HtmlService.createHtmlOutput(phonePage())
    .setTitle('Vantage')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

function phonePage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Vantage">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<title>Vantage</title>
<style>
  :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  body { margin: 0; background: #f4f6f8; color: #14202b; }
  header { position: sticky; top: 0; display: flex; gap: 8px; align-items: center; padding: calc(12px + env(safe-area-inset-top)) 16px 12px; background: #fff; border-bottom: 1px solid #e4e8ee; }
  h1 { font-size: 1.15rem; margin: 0; flex: 1; }
  button, input, select { font: inherit; }
  button { border: 0; border-radius: 12px; background: #1d4e89; color: #fff; min-height: 44px; padding: 0 14px; }
  button.quiet { background: #e8eef5; color: #1d4e89; }
  main { padding: 12px 16px calc(24px + env(safe-area-inset-bottom)); display: grid; gap: 10px; }
  .card, form { background: #fff; border: 1px solid #e4e8ee; border-radius: 16px; padding: 12px; }
  .card { display: flex; justify-content: space-between; gap: 8px; align-items: center; width: 100%; text-align: left; }
  .row { display: grid; gap: 4px; padding: 8px 0; border-top: 1px solid #eef2f6; }
  .muted { color: #607080; font-size: .85rem; }
  label { display: grid; gap: 4px; margin: 8px 0; font-size: .85rem; color: #607080; }
  input, select { min-height: 44px; border: 1px solid #d5dde6; border-radius: 10px; padding: 0 10px; background: #fff; color: inherit; }
  .err { color: #9f1239; }
</style>
</head>
<body>
<header>
  <button id="back" class="quiet" type="button" hidden>Back</button>
  <h1 id="title">Trackers</h1>
  <button id="add" type="button" hidden>Add</button>
</header>
<main id="main"><p class="muted">Opening your sheets…</p></main>
<script>
const main = document.getElementById('main');
const title = document.getElementById('title');
const back = document.getElementById('back');
const add = document.getElementById('add');
let current = '';
function call(name, a, b) {
  return new Promise(function (resolve, reject) {
    const run = google.script.run.withSuccessHandler(resolve).withFailureHandler(function (error) {
      reject(new Error(error && error.message ? error.message : 'The sheet did not answer.'));
    });
    if (name === 'apiList') run.apiList();
    else if (name === 'apiRows') run.apiRows(a);
    else if (name === 'apiPut') run.apiPut(a, b);
    else if (name === 'apiRemove') run.apiRemove(a, b);
  });
}
function text(value) { return value == null || value === '' ? '' : String(value); }
function showError(error) {
  const note = document.createElement('p');
  note.className = 'err';
  note.textContent = error.message;
  main.prepend(note);
}
async function showList() {
  current = '';
  title.textContent = 'Trackers';
  back.hidden = true;
  add.hidden = true;
  main.textContent = 'Opening your sheets…';
  const body = await call('apiList');
  if (body.error) throw new Error(body.error);
  main.replaceChildren();
  for (const name of body.tables) {
    const button = document.createElement('button');
    button.className = 'card';
    button.type = 'button';
    button.textContent = name;
    button.onclick = function () { showTable(name).catch(showError); };
    main.append(button);
  }
}
function line(row, columns) {
  const block = document.createElement('div');
  block.className = 'row';
  const shown = columns.filter(function (name) { return name !== 'id' && text(row[name]); });
  const head = document.createElement('strong');
  head.textContent = text(row.activity || row.name || row.policy || row.provider || shown[0] && row[shown[0]] || 'Row');
  block.append(head);
  const detail = document.createElement('div');
  detail.className = 'muted';
  detail.textContent = shown.filter(function (name) { return name !== 'activity' && name !== 'name'; })
    .slice(0, 4).map(function (name) { return name.replaceAll('_', ' ') + ' ' + text(row[name]); }).join(' · ');
  block.append(detail);
  const remove = document.createElement('button');
  remove.className = 'quiet';
  remove.type = 'button';
  remove.textContent = 'Remove';
  remove.onclick = async function () {
    const result = await call('apiRemove', current, row.id);
    if (result.error) throw new Error(result.error);
    await showTable(current);
  };
  block.append(remove);
  return block;
}
async function showTable(name) {
  current = name;
  title.textContent = name;
  back.hidden = false;
  add.hidden = false;
  main.textContent = 'Loading…';
  const body = await call('apiRows', name);
  if (body.error) throw new Error(body.error);
  const columns = body.columns || [];
  const rows = (body.rows || []).slice().sort(function (left, right) {
    const step = Number(left.step) - Number(right.step);
    if (left.step != null && right.step != null && step) return step;
    return text(right.on_date).localeCompare(text(left.on_date));
  });
  main.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'No rows yet.';
    main.append(empty);
  }
  for (const row of rows) main.append(line(row, columns));
  add.onclick = function () { showForm(columns); };
}
function showForm(columns) {
  title.textContent = 'Add to ' + current;
  add.hidden = true;
  const form = document.createElement('form');
  const fields = columns.filter(function (name) { return name !== 'id' && name !== 'occurred_at'; });
  for (const name of fields) {
    const label = document.createElement('label');
    label.append(name.replaceAll('_', ' '));
    const input = document.createElement('input');
    input.name = name;
    if (name === 'done') input.type = 'checkbox';
    else if (name === 'on_date' || name === 'renewal') input.type = 'date';
    else if (name === 'at_time') input.type = 'time';
    else if (name === 'expiry') input.type = 'month';
    else input.type = 'text';
    if (name === 'on_date') input.value = new Date().toISOString().slice(0, 10);
    label.append(input);
    form.append(label);
  }
  const save = document.createElement('button');
  save.type = 'submit';
  save.textContent = 'Save';
  form.append(save);
  form.onsubmit = async function (event) {
    event.preventDefault();
    const row = { id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())), occurred_at: new Date().toISOString() };
    for (const field of fields) {
      const input = form.elements[field];
      row[field] = input.type === 'checkbox' ? input.checked : input.value;
    }
    const result = await call('apiPut', current, row);
    if (result.error) throw new Error(result.error);
    await showTable(current);
  };
  main.replaceChildren(form);
}
back.onclick = function () { showList().catch(showError); };
showList().catch(showError);
</script>
</body>
</html>`;
}

function doPost(event) {
  let body;
  try { body = JSON.parse(event.postData.contents); }
  catch { return json({ error: 'The body must be JSON.' }); }
  if (!authorised(body)) return json({ error: 'That token was refused.' });
  try {
    if (body.action === 'list') {
      return json({ tables: book().getSheets().map(sheet => sheet.getName()) });
    }
    if (!body.table || typeof body.table !== 'string') return json({ error: 'Name the table.' });
    const sheet = tab(body.table);
    if (body.action === 'rows') return json(readRows(sheet));
    if (body.action === 'put') {
      writeRow(sheet, body.row || {});
      return json({ ok: true });
    }
    if (body.action === 'remove') {
      const id = String(body.id || '');
      const found = readRows(sheet);
      const index = found.rows.findIndex(item => String(item.id) === id);
      if (index >= 0) sheet.deleteRow(index + 2);
      return json({ ok: true });
    }
    if (body.action === 'replace') {
      const columns = replaceTable(sheet, Array.isArray(body.columns) ? body.columns : [], Array.isArray(body.rows) ? body.rows : []);
      return json({ ok: true, columns });
    }
    return json({ error: 'Unknown action.' });
  } catch (error) {
    return json({ error: error && error.message ? error.message : 'The sheet was not changed.' });
  }
}
