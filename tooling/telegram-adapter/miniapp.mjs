/**
 * Ultra-Light Zero-Login Telegram Mini App Server (part of isolated `tooling/telegram-adapter`).
 *
 * Authenticates users automatically via Telegram WebApp cryptographic `initData` HMAC-SHA256,
 * immediately presents a native-light Dashboard & Tracker Picker, and mounts Vantage's full
 * generic browser lego engine (`/legos/draw.js` — all 160+ interactive charts, tables, metric
 * summaries, and the interactive 3D anatomical Region/Body Diagram!) directly inside Telegram,
 * plus 1-tap zero-login handoff into Full Studio.
 *
 * Code knows shapes; data knows subjects. Zero product-core leakage.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const ephemeralPreviews = new Map(); // id -> { tgUserId, title, pageSpec, createdAt }

export function escapeTgHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildFieldDictionary(snapshot) {
  const map = new Map();
  const keyFields = new Set();
  for (const t of snapshot?.tables ?? []) {
    if (t.keyField) keyFields.add(t.keyField);
    for (const f of t.fields ?? []) {
      if (!map.has(f.name)) {
        map.set(f.name, { label: f.label || f.name, unit: f.unit || '', timeField: f.name === t.timeField });
      }
    }
  }
  return { fieldMap: map, keyFields };
}

function parsePipeCells(raw) {
  return String(raw ?? '').trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
}

function isPipeSeparatorRow(cells) {
  return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

function humanizeFieldValueTable(pipeLines, snapshot) {
  const { fieldMap, keyFields } = buildFieldDictionary(snapshot);
  const parsedRows = pipeLines.map(parsePipeCells).filter(cells => cells.some(Boolean));
  if (!parsedRows.length) return { html: '', plain: '' };

  const first = parsedRows[0];
  const isFieldValueHeader = first.length === 2 && /^field$/i.test(first[0]) && /^value$/i.test(first[1]);
  const isGeneralHeaderedTable = parsedRows.length >= 2 && isPipeSeparatorRow(parsedRows[1]) && !isFieldValueHeader;

  const records = [];
  if (isGeneralHeaderedTable) {
    const headers = first;
    for (let i = 2; i < parsedRows.length; i += 1) {
      const cells = parsedRows[i];
      if (isPipeSeparatorRow(cells)) continue;
      const rec = new Map();
      for (let col = 0; col < headers.length; col += 1) {
        const key = headers[col];
        const val = cells[col];
        if (!key || val === undefined || val === '') continue;
        rec.set(key, val);
      }
      if (rec.size > 0) records.push(rec);
    }
  } else {
    const pairs = [];
    for (const cells of parsedRows) {
      const nonEmpty = cells.filter(Boolean);
      if (nonEmpty.length < 2) continue;
      const [k, v] = nonEmpty;
      if (/^[-:]+$/.test(k) || /^field$/i.test(k)) continue;
      pairs.push([k, v]);
    }
    if (!pairs.length) return { html: '', plain: '' };

    // Group flat Field/Value stream into logical records whenever a repeated field or keyField restarts
    let current = new Map();
    for (const [k, v] of pairs) {
      const isRestart = current.has(k) || (keyFields.has(k) && current.size >= 2);
      if (isRestart && current.size > 0) {
        records.push(current);
        current = new Map();
      }
      current.set(k, v);
    }
    if (current.size > 0) records.push(current);
  }

  if (!records.length) return { html: '', plain: '' };

  // Deduplicate identical consecutive records
  const uniqueRecords = [];
  const seenSigs = new Set();
  for (const rec of records) {
    const sig = JSON.stringify([...rec.entries()]);
    if (seenSigs.has(sig)) continue;
    seenSigs.add(sig);
    uniqueRecords.push(rec);
  }

  // Only hide timeField when all records share today's localDate (preserve distinct or backdated dates)
  const localDate = snapshot?.localDate ? String(snapshot.localDate) : '';
  const timeValues = new Set();
  for (const rec of uniqueRecords) {
    for (const [k, v] of rec.entries()) {
      if (fieldMap.get(k)?.timeField && v) timeValues.add(String(v));
    }
  }
  const hideTimeField = timeValues.size <= 1 && (!localDate || [...timeValues].every(v => v === localDate));

  const htmlLines = [];
  const plainLines = [];
  for (const rec of uniqueRecords) {
    let headline = '';
    const detailsHtml = [];
    const detailsPlain = [];
    for (const [k, v] of rec.entries()) {
      const meta = fieldMap.get(k);
      if (meta?.timeField && hideTimeField) continue;
      const cleanLabel = meta?.label || k.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      const unitSuffix = meta?.unit && !String(v).toLowerCase().endsWith(meta.unit.toLowerCase()) ? ` ${meta.unit}` : '';
      if (!headline && keyFields.has(k)) {
        headline = String(v);
      } else {
        detailsHtml.push(`${escapeTgHtml(cleanLabel)}: <b>${escapeTgHtml(v + unitSuffix)}</b>`);
        detailsPlain.push(`${cleanLabel}: ${v}${unitSuffix}`);
      }
    }
    if (headline) {
      htmlLines.push(`• <b>${escapeTgHtml(headline)}</b>${detailsHtml.length ? ' — ' + detailsHtml.join(' · ') : ''}`);
      plainLines.push(`• ${headline}${detailsPlain.length ? ' — ' + detailsPlain.join(' · ') : ''}`);
    } else if (detailsHtml.length) {
      htmlLines.push(`• ${detailsHtml.join(' · ')}`);
      plainLines.push(`• ${detailsPlain.join(' · ')}`);
    }
  }
  return {
    html: htmlLines.join('\n'),
    plain: plainLines.join('\n')
  };
}

function formatMarkdownLineToTgHtml(line) {
  const trimmed = line.trim();
  if (/^#{1,4}\s+/.test(trimmed)) {
    return `\n<b>${escapeTgHtml(trimmed.replace(/^#{1,4}\s+/, ''))}</b>`;
  }
  if (/^---+$/.test(trimmed)) {
    return '';
  }
  let escaped = escapeTgHtml(line);
  escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  escaped = escaped.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<i>$2</i>');
  escaped = escaped.replace(/`([^`]+)`/g, '<code>$1</code>');
  escaped = escaped.replace(/^(\s*)[-*]\s+/, '$1• ');
  return escaped;
}

function buildCompactGoalFooter(snapshot) {
  const activeGoalTables = (snapshot?.tables ?? []).filter(
    t => Array.isArray(t.goals) && t.goals.some(g => g.period === 'day')
  );
  if (!activeGoalTables.length) return { html: '', plain: '' };
  const t = activeGoalTables[0];
  const dayGoals = t.goals.filter(g => g.period === 'day').slice(0, 5);
  const barFor = (actual, target) => {
    const ratio = target > 0 ? Math.max(0, Math.min(1, actual / target)) : 0;
    const filled = Math.round(ratio * 6);
    return '▓'.repeat(filled) + '░'.repeat(6 - filled);
  };
  const hLines = [`\n<b>📊 Live ${escapeTgHtml(t.name)} Today</b>`];
  const pLines = [`\n📊 Live ${t.name} Today`];
  for (const g of dayGoals) {
    const u = g.unit ? ` ${g.unit}` : '';
    const bar = barFor(Number(g.actual || 0), Number(g.target || 0));
    const rem = g.remaining != null
      ? (g.comparator === 'at-most'
          ? (g.remaining >= 0 ? `${Math.round(g.remaining * 10) / 10} left` : `${Math.round(Math.abs(g.remaining) * 10) / 10} over`)
          : (g.remaining > 0 ? `${Math.round(g.remaining * 10) / 10} to go` : '✓ hit'))
      : '';
    hLines.push(`<code>${bar}</code> <b>${escapeTgHtml(g.label)}:</b> ${Math.round(g.actual * 10) / 10}/${Math.round(g.target * 10) / 10}${escapeTgHtml(u)}${rem ? ` <i>(${escapeTgHtml(rem)})</i>` : ''}`);
    pLines.push(`${bar} ${g.label}: ${Math.round(g.actual * 10) / 10}/${Math.round(g.target * 10) / 10}${u}${rem ? ` (${rem})` : ''}`);
  }
  return { html: hLines.join('\n'), plain: pLines.join('\n') };
}

function buildUiPageRowsSummary(ui, snapshot) {
  if (!ui || ui.kind !== 'page' || !Array.isArray(ui.data?.queries)) return { html: '', plain: '' };
  const queriesWithRows = ui.data.queries.filter(q => Array.isArray(q?.rows) && q.rows.length > 0);
  if (!queriesWithRows.length) return { html: '', plain: '' };

  // Prefer the query with actual item/label records rather than single-number KPI queries
  const primary = [...queriesWithRows].sort((a, b) => {
    const aKeys = Object.keys(a.rows[0] || {}).length;
    const bKeys = Object.keys(b.rows[0] || {}).length;
    return (bKeys >= 3 ? 1 : 0) - (aKeys >= 3 ? 1 : 0) || b.rows.length - a.rows.length;
  })[0];
  if (!primary || !primary.rows.length) return { html: '', plain: '' };

  const { fieldMap, keyFields } = buildFieldDictionary(snapshot);
  const title = String(ui.title || ui.pageSpec?.title || 'Entries').trim();
  const rows = primary.rows.slice(0, 25);
  const hLines = [`\n<b>📋 ${escapeTgHtml(title)} (${primary.rows.length})</b>`];
  const pLines = [`\n📋 ${title} (${primary.rows.length})`];

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    let label = '';
    for (const [k, v] of Object.entries(r)) {
      if (v !== null && v !== undefined && v !== '' && keyFields.has(k)) {
        label = String(v);
        break;
      }
    }
    let clock = '';
    const detailHtml = [];
    const detailPlain = [];
    for (const [k, v] of Object.entries(r)) {
      if (k === 'id' || v === null || v === undefined || v === '') continue;
      if (keyFields.has(k) && String(v) === label) continue;
      const meta = fieldMap.get(k);
      if (meta?.timeField) continue;
      if (/^\d{2}:\d{2}$/.test(String(v))) {
        clock = String(v);
        continue;
      }
      if (!label && typeof v === 'string' && !meta?.unit) {
        label = String(v);
        continue;
      }
      const cleanLbl = meta?.label || k.replace(/_/g, ' ');
      const valStr = typeof v === 'number' ? String(Math.round(v * 100) / 100) : String(v);
      const u = meta?.unit && !valStr.toLowerCase().endsWith(meta.unit.toLowerCase()) ? ` ${meta.unit}` : '';
      detailHtml.push(`${escapeTgHtml(cleanLbl)}: <b>${escapeTgHtml(valStr + u)}</b>`);
      detailPlain.push(`${cleanLbl}: ${valStr}${u}`);
    }
    const prefixH = clock ? `<code>${escapeTgHtml(clock)}</code> ` : '';
    const prefixP = clock ? `${clock} ` : '';
    if (label) {
      hLines.push(`• ${prefixH}<b>${escapeTgHtml(label)}</b>${detailHtml.length ? ' — ' + detailHtml.slice(0, 5).join(' · ') : ''}`);
      pLines.push(`• ${prefixP}${label}${detailPlain.length ? ' — ' + detailPlain.slice(0, 5).join(' · ') : ''}`);
    } else if (detailHtml.length) {
      hLines.push(`• ${prefixH}${detailHtml.slice(0, 6).join(' · ')}`);
      pLines.push(`• ${prefixP}${detailPlain.slice(0, 6).join(' · ')}`);
    }
  }
  if (primary.rows.length > 25) {
    hLines.push(`<i>…and ${primary.rows.length - 25} more (tap Open View below)</i>`);
    pLines.push(`…and ${primary.rows.length - 25} more (tap Open View below)`);
  }
  return { html: hLines.join('\n'), plain: pLines.join('\n') };
}

export function formatTelegramTurnOutput(rawReply, snapshot, { includeGoalFooter = false, ui = null } = {}) {
  const lines = String(rawReply || 'Done.').split(/\r?\n/);
  const htmlOut = [];
  const plainOut = [];
  let pipeBuf = [];

  const flushPipes = () => {
    if (!pipeBuf.length) return;
    const rendered = humanizeFieldValueTable(pipeBuf, snapshot);
    if (rendered.html) {
      htmlOut.push(rendered.html);
      plainOut.push(rendered.plain);
    }
    pipeBuf = [];
  };

  for (const line of lines) {
    const t = line.trim();
    if (/^(?:Saved from your stored row|[a-z0-9_,\s]+ filled from [a-z0-9_-]+\. Figures from)/i.test(t)) {
      continue;
    }
    if (t.startsWith('|') && t.endsWith('|')) {
      pipeBuf.push(t);
      continue;
    }
    flushPipes();
    htmlOut.push(formatMarkdownLineToTgHtml(line));
    plainOut.push(line.replace(/\*\*([^*]+)\*\*/g, '$1'));
  }
  flushPipes();

  let html = htmlOut.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  let plain = plainOut.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  const existingBulletCount = (plain.match(/^[•\-*]\s+/gm) || []).length;
  if (ui && existingBulletCount < 2) {
    const rowsBlock = buildUiPageRowsSummary(ui, snapshot);
    if (rowsBlock.html && html.length + rowsBlock.html.length <= 3600) {
      html += '\n' + rowsBlock.html;
      plain += '\n' + rowsBlock.plain;
    }
  }

  if (includeGoalFooter && snapshot) {
    const footer = buildCompactGoalFooter(snapshot);
    if (footer.html && html.length + footer.html.length <= 3900) {
      html += '\n' + footer.html;
      plain += '\n' + footer.plain;
    }
  }
  return { html: html || 'Done.', plain: plain || 'Done.' };
}

function pruneEphemeralPreviews(now = Date.now()) {
  for (const [id, rec] of ephemeralPreviews) {
    if (now - rec.createdAt > 6 * 3600_000) ephemeralPreviews.delete(id);
  }
}

export function registerEphemeralPagePreview(tgUserId, title, pageSpec) {
  if (!pageSpec || typeof pageSpec !== 'object') return '';
  pruneEphemeralPreviews();
  const id = randomBytes(8).toString('hex');
  ephemeralPreviews.set(id, {
    tgUserId: String(tgUserId),
    title: String(title || pageSpec.title || 'Generated Dashboard').trim().slice(0, 80),
    pageSpec,
    createdAt: Date.now()
  });
  return id;
}

export async function savePageSpecForUser(vantageLocalUrl, token, rawName, pageSpec) {
  const cleanName = String(rawName || pageSpec?.title || 'Custom Dashboard').trim().slice(0, 80);
  const [replanRes, viewsRes] = await Promise.all([
    fetch(`${vantageLocalUrl}/api/adaptive/replan`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        origin: vantageLocalUrl
      },
      body: JSON.stringify({ pageSpec }),
      signal: AbortSignal.timeout(15_000)
    }),
    fetch(`${vantageLocalUrl}/api/adaptive/views`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000)
    }).catch(() => null)
  ]);
  const replan = await replanRes.json().catch(() => ({}));
  if (!replanRes.ok || !replan.planId) {
    throw new Error(replan.error || 'PageSpec validation failed');
  }
  const viewsData = viewsRes && viewsRes.ok ? await viewsRes.json().catch(() => ({})) : {};
  const existing = (viewsData.views || []).find(v => String(v.name || '').toLowerCase() === cleanName.toLowerCase());
  const expectedRevision = existing ? Number(existing.revision || 0) : 0;

  const saveRes = await fetch(`${vantageLocalUrl}/api/adaptive/save`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: vantageLocalUrl
    },
    body: JSON.stringify({
      planId: replan.planId,
      name: cleanName,
      expectedRevision
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const saved = await saveRes.json().catch(() => ({}));
  if (!saveRes.ok) {
    throw new Error(saved.error || 'Could not save dashboard');
  }
  return { name: cleanName, revision: saved.revision, pageSpec: saved.pageSpec || replan.pageSpec };
}

export function verifyTelegramWebAppInitData(rawInitData, botToken) {
  if (!rawInitData || !botToken) return null;
  const params = new URLSearchParams(rawInitData);
  const hash = params.get('hash') || '';
  if (!/^[a-f0-9]{64}$/i.test(hash)) return null;

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  const authDate = Number(params.get('auth_date') || 0);
  if (authDate > 0 && Math.abs(Date.now() / 1000 - authDate) > 86400 * 7) return null;

  try {
    const user = JSON.parse(params.get('user') || '{}');
    if (!user || !user.id) return null;
    return user;
  } catch {
    return null;
  }
}

function localDateInZone(tz) {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'UTC' }).format(new Date());
  }
}

const MINI_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>Vantage</title>
<link rel="stylesheet" href="/personal-compose.css?v=m35">
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  :root {
    --bg: #0b1120;
    --card: #141d31;
    --card-hover: #1b2742;
    --border: #263452;
    --text: #f1f5f9;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --green: #22c55e;
    --amber: #f59e0b;
    --red: #ef4444;
    /* Bridge variables for /personal-compose.css & /legos/* (including 3D Region Map) */
    --surface: #141d31;
    --ink: #f1f5f9;
    --line: #263452;
    --chat-bg: #0f172a;
    --chat-card: #141d31;
    --chat-border: #263452;
    --chat-line: #263452;
    --chat-ink: #f1f5f9;
    --chat-muted: #94a3b8;
    --chat-accent: #38bdf8;
    --chat-good: #22c55e;
    --chat-warn: #f59e0b;
    --chat-danger: #ef4444;
    color-scheme: dark;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body {
    margin: 0; padding: 12px 12px 86px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text);
    font-size: 14px; line-height: 1.4;
    overflow-x: hidden;
  }
  .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  .brand { font-size: 18px; font-weight: 700; letter-spacing: 0.2px; }
  .sub { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .pill {
    background: rgba(56,189,248,0.14); color: var(--accent);
    border: 1px solid rgba(56,189,248,0.32);
    padding: 6px 11px; border-radius: 999px; font-size: 12px; font-weight: 600;
    cursor: pointer; text-decoration: none; white-space: nowrap;
  }
  .btn {
    background: var(--accent); color: #06101f; border: 0;
    padding: 9px 14px; border-radius: 10px; font-weight: 700; font-size: 13px;
    cursor: pointer;
  }
  .btn-ghost {
    background: var(--card); color: var(--text); border: 1px solid var(--border);
    padding: 7px 11px; border-radius: 10px; font-weight: 600; font-size: 12px;
    cursor: pointer;
  }
  .date-pick {
    background: var(--card); color: var(--text); border: 1px solid var(--border);
    padding: 5px 8px; border-radius: 9px; font-size: 12px; font-family: inherit;
  }
  .sec-title {
    font-size: 11px; font-weight: 700; text-transform: uppercase;
    letter-spacing: 0.8px; color: var(--muted); margin: 16px 2px 8px;
  }
  .grid { display: grid; grid-template-columns: 1fr; gap: 9px; }
  .card {
    background: var(--card); border: 1px solid var(--border);
    border-radius: 14px; padding: 13px 14px;
  }
  .card.clickable { cursor: pointer; transition: transform 0.08s ease, background 0.12s; }
  .card.clickable:active { transform: scale(0.988); background: var(--card-hover); }
  .row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .card-title { font-size: 15px; font-weight: 700; }
  .badge {
    font-size: 11px; padding: 2px 8px; border-radius: 999px;
    background: rgba(34,197,94,0.15); color: var(--green); font-weight: 600;
  }
  .badge-blue { background: rgba(56,189,248,0.15); color: var(--accent); }
  .bar-wrap { margin-top: 10px; }
  .bar-head { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 4px; }
  .track { height: 8px; background: #1e293b; border-radius: 999px; overflow: hidden; }
  .fill { height: 100%; border-radius: 999px; transition: width 0.25s ease; }
  .entry-row {
    display: flex; justify-content: space-between; align-items: baseline;
    gap: 10px; padding: 8px 0; border-bottom: 1px solid rgba(255,255,255,0.06);
    font-size: 13px;
  }
  .entry-row:last-child { border-bottom: 0; }
  .entry-meta { color: var(--muted); font-size: 12px; text-align: right; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .chip {
    background: #1e293b; border: 1px solid var(--border); color: var(--text);
    padding: 5px 10px; border-radius: 999px; font-size: 12px; cursor: pointer;
  }
  .composer {
    position: fixed; left: 0; right: 0; bottom: 0; z-index: 40;
    background: rgba(11,17,32,0.96); backdrop-filter: blur(10px);
    border-top: 1px solid var(--border); padding: 10px 12px;
    display: flex; gap: 8px;
  }
  .composer input {
    flex: 1; background: var(--card); border: 1px solid var(--border);
    color: var(--text); border-radius: 10px; padding: 9px 12px; font-size: 14px; outline: none;
  }
  .muted { color: var(--muted); }
  .center { text-align: center; padding: 36px 16px; color: var(--muted); }

  /* Full Interactive Vantage Lego Board inside Telegram Mini App */
  .miniapp-board {
    display: grid;
    grid-template-columns: repeat(12, minmax(0, 1fr));
    gap: 10px;
    align-items: start;
  }
  .miniapp-board > .compose-card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 12px 13px;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    color: var(--text);
  }
  .miniapp-board > .compose-card.is-heading {
    background: transparent;
    border: 0;
    padding: 6px 2px 2px;
  }
  .miniapp-board > .compose-card.is-heading h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 750;
    color: var(--text);
  }
  .miniapp-board > .compose-card > h3 {
    margin: 0 0 8px;
    font-size: 13px;
    font-weight: 700;
    color: var(--muted);
    letter-spacing: 0.02em;
  }
  .miniapp-board .compose-kpi {
    margin: 2px 0 4px;
    font-size: 22px;
    font-weight: 800;
    color: var(--text);
  }
  .miniapp-board .compose-kpi-unit {
    font-size: 13px;
    font-weight: 600;
    color: var(--muted);
    margin-left: 3px;
  }
  .miniapp-board .compose-note {
    margin: 4px 0 0;
    font-size: 11.5px;
    color: var(--muted);
  }
  .miniapp-board .region-filters button,
  .miniapp-board .region-tab,
  .miniapp-board .region-inspector-close,
  .miniapp-board .region-sheet th button,
  .miniapp-board .region-summary-pill.is-untracked-toggle,
  .miniapp-board .region-leftout-chip {
    color: #e2e8f0;
  }
  .miniapp-board .region-filters {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 5px;
    margin: 0 6px 6px 0;
  }
  .miniapp-board .region-filters button {
    background: #1e293b;
    color: #e2e8f0;
    border: 1px solid #334155;
    border-radius: 999px;
    padding: 5px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .miniapp-board .region-filters button[aria-pressed="true"] {
    background: #38bdf8;
    color: #0b1220;
    border-color: #38bdf8;
    font-weight: 700;
  }
  .miniapp-board .region-tabs {
    background: #0b1220;
    border-color: #334155;
  }
  .miniapp-board .region-tab {
    background: transparent;
    color: #cbd5e1;
  }
  .miniapp-board .region-tab[aria-selected="true"] {
    background: #38bdf8;
    color: #0b1220;
    font-weight: 700;
  }
  .miniapp-board .region-inspector-close {
    background: #1e293b;
    color: #e2e8f0;
    border: 1px solid #334155;
  }
  .miniapp-board .region-summary-pill.is-worked {
    background: rgba(251, 146, 60, 0.22);
    color: #fed7aa;
    border: 1px solid rgba(251, 146, 60, 0.5);
  }
  .miniapp-board .region-summary-pill.is-untracked-toggle {
    background: #1e293b;
    color: #e2e8f0;
    border: 1px solid #334155;
  }
  .miniapp-board .region-summary-pill.is-untracked-toggle.is-active,
  .miniapp-board .region-summary-pill.is-untracked-toggle:hover {
    background: rgba(56, 189, 248, 0.24);
    color: #7dd3fc;
    border-color: rgba(56, 189, 248, 0.65);
  }
  .miniapp-board .region-leftout-chip {
    background: #1e293b;
    color: #e2e8f0;
    border: 1px solid #334155;
  }
  .miniapp-board .region-leftout-chip.is-selected {
    background: #38bdf8;
    color: #0b1220;
    border-color: #38bdf8;
  }
  .miniapp-board .region-more-summary {
    color: #cbd5e1;
  }
  .miniapp-board .region-search,
  .miniapp-board .region-select {
    background: #0f172a;
    color: #f1f5f9;
    border: 1px solid #334155;
    border-radius: 8px;
    padding: 5px 8px;
  }
  .miniapp-board .region-pill[data-band="0"] {
    background: #1e293b;
    color: #e2e8f0;
    border-color: #475569;
  }
  .miniapp-board .region-set-chip {
    background: #1e293b;
    border-color: #334155;
    color: #f1f5f9;
  }
  .miniapp-board .region-readiness-badge.is-ready { background: rgba(34, 197, 94, 0.2); color: #86efac; border-color: rgba(74, 222, 128, 0.5); }
  .miniapp-board .region-readiness-badge.is-hold { background: rgba(245, 158, 11, 0.2); color: #fde68a; border-color: rgba(251, 191, 36, 0.5); }
  .miniapp-board .region-readiness-badge.is-untracked { background: rgba(56, 189, 248, 0.2); color: #7dd3fc; border-color: rgba(56, 189, 248, 0.5); }
  .miniapp-board table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  .miniapp-board th, .miniapp-board td {
    text-align: left;
    padding: 6px 7px;
    border-bottom: 1px solid rgba(255,255,255,0.07);
  }
  @media (max-width: 720px) {
    .miniapp-board > .compose-card {
      grid-column: span var(--m-span, 12) !important;
    }
  }
</style>
</head>
<body>
  <input id="day" type="hidden" value="">
  <input id="scan-file-input" type="file" accept="image/*" capture="environment" hidden>
  <div id="app"><div class="center">Opening your Vantage workspace…</div></div>
  <form id="quick-form" class="composer" hidden>
    <input id="quick-input" type="text" placeholder="Quick log or ask Vantage…" autocomplete="off">
    <button id="quick-send" class="btn" type="submit">Log</button>
  </form>
<script type="module">
import { drawLego } from '/legos/draw.js';
import { node } from '/legos/dom.js';
import { formatValue } from '/legos/format.js';

(function() {
  const tg = window.Telegram && window.Telegram.WebApp;
  if (tg) { tg.ready(); tg.expand(); }
  const initData = (tg && tg.initData) || '';
  const appEl = document.getElementById('app');
  const dayInputEl = document.getElementById('day');
  const scanFileEl = document.getElementById('scan-file-input');
  const formEl = document.getElementById('quick-form');
  const inputEl = document.getElementById('quick-input');
  const sendBtn = document.getElementById('quick-send');

  let state = {
    home: null,
    selectedDay: '',
    viewMode: 'picker',
    trackerTab: 'charts',
    activeTracker: null,
    activeDashboard: null,
    pendingBanner: null,
    scanOverlay: null,
    alignStatus: null,
    alignLoading: false,
    alignApplying: false,
    alignObjective: '',
    alignProposal: null,
    alignSelected: {},
    alignApplyProfile: true,
    alignNotice: '',
    remLoading: false,
    remPrefs: null,
    remItems: [],
    remTables: [],
    remEditId: '',
    remTitle: '',
    remTime: '08:30',
    remDays: 'daily',
    remMode: 'daily',
    remCustomDays: [1, 2, 3, 4, 5],
    remInterval: 2,
    remRepeatMins: 120,
    remWindowEnd: '21:00',
    remMonthDays: '1',
    remYearlyMd: '12-25',
    remOnceDate: '',
    remExtraTimes: '',
    remLead: '',
    remNag: '0',
    remUntil: '',
    remLog: '',
    remNotice: '',
    locLoading: false,
    locStatus: null,
    locNotice: '',
    locSyncing: false,
    lastAutoGpsAt: 0,
    quickNotice: '',
    quickBusyId: '',
    today: null,
    todayNotice: '',
    todayBusy: false,
    srLoading: false,
    srTables: [],
    srState: null,
    srGroupIdx: 0,
    srNewGroup: '',
    srDraft: {},
    srNotice: '',
    srLogging: false,
    srTimerLeft: 0,
    srTimerTotal: 90,
    insTab: 'etas',
    insLoading: false,
    insForecasts: [],
    insCorrelations: [],
    insUpcoming: [],
    valBindings: [],
    careStatus: null,
    insNotice: '',
    initialRouted: false
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function fmt(n) {
    if (n == null || n === '') return '—';
    const f = Number(n);
    if (!Number.isFinite(f)) return esc(n);
    return Math.abs(f - Math.round(f)) < 0.01 ? Math.round(f).toLocaleString() : f.toFixed(1);
  }
  async function api(path, opts) {
    const res = await fetch('/tg-miniapp' + path, Object.assign({}, opts, {
      headers: Object.assign({ 'content-type': 'application/json', 'x-tg-init-data': initData }, (opts && opts.headers) || {})
    }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function ensureStreamDock() {
    let dock = document.getElementById('live-stream-dock');
    if (dock) return dock;
    dock = document.createElement('div');
    dock.id = 'live-stream-dock';
    dock.style.cssText = 'position:fixed;left:10px;right:10px;bottom:62px;z-index:90;background:var(--surface,#151b26);border:1px solid var(--accent,#38bdf8);border-radius:14px;padding:10px 12px;box-shadow:0 10px 28px rgba(0,0,0,.45);max-height:42vh;overflow-y:auto;display:none';
    document.body.appendChild(dock);
    return dock;
  }

  window.__closeStreamDock = function() {
    const dock = document.getElementById('live-stream-dock');
    if (dock) dock.style.display = 'none';
  };

  function paintStreamDock(opts) {
    const dock = ensureStreamDock();
    if (!opts) {
      dock.style.display = 'none';
      return;
    }
    dock.style.display = 'block';
    const toolsHtml = (opts.tools && opts.tools.length)
      ? '<div style="font-size:11px;color:var(--muted,#94a3b8);margin-bottom:4px">✓ ' + esc(opts.tools.slice(-3).join(' · ')) + '</div>'
      : '';
    const statusHtml = opts.streaming
      ? '<span style="font-size:11.5px;font-weight:700;color:var(--accent,#38bdf8)">⚡ ' + esc(opts.status || 'Streaming…') + '</span>'
      : '<span style="font-size:11.5px;font-weight:700;color:var(--green,#34d399)">✅ Vantage</span>';
    const bodyText = opts.text
      ? '<div style="font-size:13px;line-height:1.45;margin-top:6px;white-space:pre-wrap">' + esc(opts.text) + (opts.streaming ? ' ▍' : '') + '</div>'
      : '';
    dock.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">' +
        statusHtml +
        '<button class="btn-ghost" type="button" style="padding:2px 8px;font-size:11px" onclick="__closeStreamDock()">✕</button>' +
      '</div>' +
      toolsHtml +
      bodyText;
    dock.scrollTop = dock.scrollHeight;
  }

  async function apiStreamTurn(text) {
    const completedTools = [];
    let currentStatus = 'Thinking…';
    let liveText = '';
    paintStreamDock({ streaming: true, status: currentStatus, tools: completedTools, text: '' });

    const res = await fetch('/tg-miniapp/api/turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tg-init-data': initData },
      body: JSON.stringify({ text, stream: true })
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      paintStreamDock(null);
      throw new Error(errData.error || ('HTTP ' + res.status));
    }
    const ctype = String(res.headers.get('content-type') || '');
    if (!ctype.includes('text/event-stream') || !res.body) {
      const d = await res.json().catch(() => ({}));
      paintStreamDock({ streaming: false, tools: completedTools, text: d.displayReply || d.reply || 'Done.' });
      return d;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let finalTurn = null;
    while (true) {
      const ch = await reader.read();
      if (ch.done) break;
      buf += decoder.decode(ch.value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        let ev;
        try { ev = JSON.parse(raw); } catch { continue; }
        if (ev.type === 'status' && ev.label) {
          currentStatus = String(ev.label) + '…';
          paintStreamDock({ streaming: true, status: currentStatus, tools: completedTools, text: liveText });
        } else if (ev.type === 'tool' && ev.name) {
          if (ev.state === 'start') {
            currentStatus = String(ev.name) + '…';
          } else if (ev.state === 'done') {
            const msTxt = (typeof ev.ms === 'number' && ev.ms >= 100) ? (' (' + (ev.ms / 1000).toFixed(1) + 's)') : '';
            completedTools.push(ev.name + msTxt);
            currentStatus = 'Analyzing…';
          }
          paintStreamDock({ streaming: true, status: currentStatus, tools: completedTools, text: liveText });
        } else if (ev.type === 'token') {
          liveText = typeof ev.text === 'string' ? ev.text : '';
          currentStatus = 'Writing…';
          paintStreamDock({ streaming: true, status: currentStatus, tools: completedTools, text: liveText });
        } else if (ev.type === 'done' && ev.turn) {
          finalTurn = ev.turn;
        }
      }
    }
    const out = finalTurn || { reply: liveText || 'Done.', displayReply: liveText || 'Done.' };
    const finalClean = String(out.displayReply || out.reply || '');
    if (out.pending || out.previewId) {
      paintStreamDock(null);
    } else if (finalClean) {
      paintStreamDock({ streaming: false, tools: completedTools, text: finalClean });
    } else {
      paintStreamDock(null);
    }
    return out;
  }

  function goalBarHtml(g) {
    const actual = Number(g.actual || 0);
    const target = Number(g.target || 0);
    const high = g.valueHigh != null ? Number(g.valueHigh) : null;
    const comp = g.comparator || 'at-least';
    const u = g.unit ? ' ' + g.unit : '';
    const denom = (comp === 'between' && high) ? high : (target > 0 ? target : Math.max(actual, 1));
    const pct = Math.max(0, Math.min(100, Math.round((actual / denom) * 100)));
    let color = 'var(--accent)';
    let tTxt = '≥ ' + fmt(target) + u;
    if (comp === 'between' && high != null) {
      tTxt = fmt(target) + '–' + fmt(high) + u;
      color = (actual >= target && actual <= high) ? 'var(--green)' : 'var(--amber)';
    } else if (comp === 'at-most') {
      tTxt = '≤ ' + fmt(target) + u;
      color = actual <= target ? (actual >= target * 0.88 ? 'var(--green)' : 'var(--accent)') : 'var(--red)';
    } else {
      color = actual >= target * 0.98 ? 'var(--green)' : 'var(--accent)';
    }
    return '<div class="bar-wrap">' +
      '<div class="bar-head"><span><b>' + esc(g.label) + '</b></span><span class="muted">' + fmt(actual) + u + ' / ' + esc(tTxt) + '</span></div>' +
      '<div class="track"><div class="fill" style="width:' + pct + '%;background:' + color + '"></div></div>' +
    '</div>';
  }

  async function launchFullStudio(revision) {
    try {
      const q = revision ? ('?revision=' + encodeURIComponent(revision)) : '';
      const d = await api('/api/launch' + q, { method: 'POST', body: '{}' });
      if (d && d.launchUrl) {
        window.location.href = d.launchUrl;
      }
    } catch (e) {
      alert(e.message || 'Unable to launch full view');
    }
  }
  window.__launchStudio = launchFullStudio;

  window.__launchWebsitePath = async function(relPath) {
    try {
      const d = await api('/api/launch?next=' + encodeURIComponent(relPath || '/personal-dashboard'), { method: 'POST', body: '{}' });
      if (d && d.launchUrl) {
        window.location.href = d.launchUrl;
      }
    } catch (e) {
      alert(e.message || 'Unable to open website with session');
    }
  };

  window.__approveBrowserQr = async function(challengeId) {
    state.scanOverlay = { mode: 'loading', message: 'Approving browser sign-in…' };
    render();
    try {
      const r = await api('/api/qr/approve', {
        method: 'POST',
        body: JSON.stringify({ challengeId })
      });
      state.scanOverlay = {
        mode: 'qr_done',
        message: '✅ Browser signed in! Your desktop/browser window is opening ' + (r.nextPath || '/personal-dashboard') + '.'
      };
    } catch (e) {
      state.scanOverlay = { mode: 'error', message: e.message || 'QR login approval failed' };
    }
    render();
  };

  window.__saveStructuredScan = async function() {
    const item = state.scanOverlay && state.scanOverlay.item;
    if (!item || !item.table) return;
    const rows = Array.isArray(item.multiRows) && item.multiRows.length
      ? item.multiRows
      : (item.fieldValues ? [item.fieldValues] : []);
    if (!rows.length) return;
    state.scanOverlay = { mode: 'loading', message: 'Saving reading to ' + item.table + '…' };
    render();
    try {
      await api('/api/quick-structured', {
        method: 'POST',
        body: JSON.stringify({ tableName: item.table, rows })
      });
      state.scanOverlay = null;
      await refreshHome();
    } catch (e) {
      state.scanOverlay = { mode: 'error', message: e.message || 'Unable to save scanned reading' };
      render();
    }
  };

  window.__openTracker = async function(name, tab) {
    const t = (state.home.tables || []).find(x => x.name.toLowerCase() === String(name || '').toLowerCase());
    if (!t) return;
    state.viewMode = 'tracker';
    state.trackerTab = tab || 'charts';
    state.activeTracker = t;
    inputEl.placeholder = 'Log to ' + t.name + ' or ask to customize chart…';
    if (state.trackerTab === 'charts') {
      state.activeDashboard = { name: t.name, revision: 0, source: 'auto-table', loading: true, pageSpec: null, adaptiveData: null };
      render();
      try {
        const dayToUse = state.selectedDay || (state.home && state.home.localDate) || '';
        const qDay = dayToUse ? ('&date=' + encodeURIComponent(dayToUse)) : '';
        const d = await api('/api/dashboard?source=table&name=' + encodeURIComponent(t.name) + qDay);
        state.activeDashboard = {
          name: d.name || t.name,
          revision: d.revision || 0,
          source: d.source || 'auto-table',
          loading: false,
          pageSpec: d.pageSpec || null,
          adaptiveData: d.adaptiveData || null
        };
      } catch (e) {
        state.trackerTab = 'entries';
      }
    }
    render();
  };

  window.__openPreview = async function(previewId) {
    state.viewMode = 'dashboard_loading';
    state.activeDashboard = { name: 'Generated Preview', revision: 0, source: 'preview', pageSpec: null, adaptiveData: null };
    render();
    try {
      const dayToUse = state.selectedDay || (state.home && state.home.localDate) || '';
      const qDay = dayToUse ? ('&date=' + encodeURIComponent(dayToUse)) : '';
      const d = await api('/api/preview?id=' + encodeURIComponent(previewId) + qDay);
      state.viewMode = 'dashboard';
      state.activeDashboard = {
        name: d.name || (d.pageSpec && d.pageSpec.title) || 'Generated Dashboard',
        revision: 0,
        source: 'preview',
        pageSpec: d.pageSpec || null,
        adaptiveData: d.adaptiveData || null
      };
      render();
      void syncDeviceLocationNow(false);
    } catch (e) {
      state.viewMode = 'picker';
      render();
    }
  };

  window.__saveCurrentDashboard = async function() {
    const d = state.activeDashboard;
    if (!d || !d.pageSpec) return;
    const defaultName = d.name || d.pageSpec.title || 'Custom Dashboard';
    const chosen = window.prompt('Save dashboard as:', defaultName);
    if (!chosen || !chosen.trim()) return;
    try {
      const saved = await api('/api/save-page', {
        method: 'POST',
        body: JSON.stringify({ name: chosen.trim(), pageSpec: d.pageSpec })
      });
      state.home = await api('/api/home');
      await window.__openDashboard(saved.name, saved.revision, state.selectedDay);
    } catch (e) {
      alert(e.message || 'Could not save dashboard');
    }
  };

  window.__confirmPending = async function(decision) {
    state.pendingBanner = null;
    sendBtn.disabled = true;
    try {
      const r = await api('/api/turn', { method: 'POST', body: JSON.stringify({ text: decision }) });
      await handleTurnResponse(r);
    } catch (e) {
      alert(e.message || 'Action failed');
    } finally {
      sendBtn.disabled = false;
    }
  };

  window.__openDashboard = async function(name, revision, customDay) {
    const dayToUse = customDay || state.selectedDay || (state.home && state.home.localDate) || '';
    state.selectedDay = dayToUse;
    dayInputEl.value = dayToUse;
    state.viewMode = 'dashboard_loading';
    state.activeDashboard = { name, revision, pageSpec: null, adaptiveData: null };
    render();
    try {
      const qDay = dayToUse ? ('&date=' + encodeURIComponent(dayToUse)) : '';
      const d = await api('/api/dashboard?name=' + encodeURIComponent(name) + qDay);
      state.viewMode = 'dashboard';
      state.activeDashboard = {
        name: d.name || name,
        revision: d.revision != null ? d.revision : revision,
        pageSpec: d.pageSpec || null,
        adaptiveData: d.adaptiveData || null
      };
      render();
      void syncDeviceLocationNow(false);
    } catch (e) {
      await launchFullStudio(revision);
    }
  };

  window.__changeDashboardDay = function(newDay) {
    if (!newDay || !state.activeDashboard) return;
    window.__openDashboard(state.activeDashboard.name, state.activeDashboard.revision, newDay);
  };

  window.__prefill = function(txt) {
    inputEl.value = txt;
    inputEl.focus();
  };

  window.__backHome = function() {
    state.viewMode = 'picker';
    state.activeTracker = null;
    state.activeDashboard = null;
    inputEl.placeholder = 'Quick log or ask Vantage…';
    render();
  };

  function buildScaledScanCommand(item, mult) {
    const basis = Number(item.basisAmount || 1) || 1;
    const amt = Math.round((basis * mult + Number.EPSILON) * 100) / 100;
    const unit = item.basisUnit || 'serving';
    const fv = item.fieldValues || {};
    const pairs = Object.entries(fv)
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
      .map(([k, v]) => k + ' ' + (Math.round((v * mult + Number.EPSILON) * 100) / 100))
      .join(', ');
    const tbl = item.table ? (' to ' + item.table) : '';
    return 'Add ' + amt + ' ' + unit + ' ' + (item.itemName || 'item') + tbl + (pairs ? (' (' + pairs + ')') : '');
  }

  window.__closeScanOverlay = function() {
    state.scanOverlay = null;
    render();
  };

  window.__triggerPhotoScan = function() {
    if (scanFileEl) {
      scanFileEl.value = '';
      scanFileEl.click();
    }
  };

  window.__startQrScan = function() {
    const canPopup = Boolean(tg && typeof tg.showScanQrPopup === 'function' && (!tg.isVersionAtLeast || tg.isVersionAtLeast('6.4')));
    if (canPopup) {
      try {
        tg.showScanQrPopup({ text: 'Point camera at QR code or product barcode' }, function(scannedText) {
          if (!scannedText) return false;
          try { tg.closeScanQrPopup(); } catch (e) {}
          void handleDecodedQrString(String(scannedText));
          return true;
        });
        return;
      } catch (e) {
        /* fallback to camera/photo sheet below */
      }
    }
    state.scanOverlay = { mode: 'chooser' };
    render();
  };

  window.__openScanMenu = function() {
    state.scanOverlay = { mode: 'chooser' };
    render();
  };

  async function handleDecodedQrString(codeText) {
    state.scanOverlay = { mode: 'loading', message: 'Decoding "' + codeText.slice(0, 36) + '" & matching your tables…' };
    render();
    try {
      const res = await api('/api/scan-code', {
        method: 'POST',
        body: JSON.stringify({ code: codeText })
      });
      state.scanOverlay = { mode: 'result', item: res.analyzed || null, rawCode: codeText };
      render();
      void syncDeviceLocationNow(false);
    } catch (e) {
      state.scanOverlay = { mode: 'error', message: e.message || 'Could not decode QR/barcode' };
      render();
    }
  }

  if (scanFileEl) {
    scanFileEl.addEventListener('change', async function() {
      const file = scanFileEl.files && scanFileEl.files[0];
      if (!file) return;
      state.scanOverlay = { mode: 'loading', message: 'Scanning barcode, QR & product specs with Gemini Vision…' };
      render();
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('Could not read image'));
          reader.readAsDataURL(file);
        });
        const commaIdx = dataUrl.indexOf(',');
        const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        const res = await api('/api/scan-image', {
          method: 'POST',
          body: JSON.stringify({
            mimeType: file.type || 'image/jpeg',
            dataBase64: b64,
            caption: ''
          })
        });
        state.scanOverlay = { mode: 'result', item: res.analyzed || null };
        render();
      } catch (e) {
        state.scanOverlay = { mode: 'error', message: e.message || 'Image scan failed' };
        render();
      }
    });
  }

  window.__logScannedMult = async function(mult) {
    const item = state.scanOverlay && state.scanOverlay.item;
    if (!item) return;
    let chosenMult = Number(mult);
    if (mult === 'custom') {
      const basis = Number(item.basisAmount || 1) || 1;
      const u = item.basisUnit || 'serving';
      const ans = window.prompt('How many ' + u + ' of ' + (item.itemName || 'this item') + '? (1x = ' + basis + ' ' + u + ')', String(basis));
      if (!ans) return;
      const num = parseFloat(String(ans).replace(/[^0-9.]/g, ''));
      if (!Number.isFinite(num) || num <= 0) return;
      chosenMult = num / basis;
    }
    const cmd = item.itemName ? buildScaledScanCommand(item, chosenMult) : (item.naturalLogCommand || '');
    if (!cmd) return;
    state.scanOverlay = { mode: 'loading', message: 'Logging ' + (item.itemName || 'entry') + '…' };
    render();
    try {
      const r = await api('/api/turn', { method: 'POST', body: JSON.stringify({ text: cmd }) });
      state.scanOverlay = null;
      await handleTurnResponse(r);
    } catch (e) {
      state.scanOverlay = { mode: 'error', message: e.message || 'Failed to log scanned item' };
      render();
    }
  };

  window.__openAlignView = async function() {
    state.viewMode = 'align';
    state.alignNotice = '';
    render();
    try {
      state.alignStatus = await api('/api/targets/status');
      render();
      void syncDeviceLocationNow(false);
    } catch (e) {
      /* keep view interactive even if status fetch fails */
    }
  };

  window.__setAlignPreset = function(txt) {
    state.alignObjective = txt;
    const box = document.getElementById('align-obj-input');
    if (box) box.value = txt;
  };

  window.__runTargetEvaluation = async function() {
    const box = document.getElementById('align-obj-input');
    if (box) state.alignObjective = box.value.trim();
    state.alignLoading = true;
    state.alignNotice = '';
    state.alignProposal = null;
    render();
    try {
      const res = await api('/api/targets/evaluate', {
        method: 'POST',
        body: JSON.stringify({ objective: state.alignObjective })
      });
      state.alignProposal = res.proposal || null;
      const sel = {};
      for (const ch of (state.alignProposal && state.alignProposal.changes) || []) {
        sel[ch.id] = true;
      }
      state.alignSelected = sel;
      state.alignApplyProfile = true;
    } catch (e) {
      state.alignNotice = '⚠️ ' + (e.message || 'Target evaluation failed');
    } finally {
      state.alignLoading = false;
      render();
    }
  };

  window.__toggleAlignChange = function(id, checked) {
    state.alignSelected[id] = Boolean(checked);
  };

  window.__toggleAlignProfile = function(checked) {
    state.alignApplyProfile = Boolean(checked);
  };

  window.__applyAlignedTargets = async function() {
    if (!state.alignProposal) return;
    const selectedIds = Object.keys(state.alignSelected).filter(k => state.alignSelected[k]);
    state.alignApplying = true;
    render();
    try {
      const res = await api('/api/targets/apply', {
        method: 'POST',
        body: JSON.stringify({
          proposalId: state.alignProposal.proposalId,
          selectedIds,
          applyProfileChanges: state.alignApplyProfile
        })
      });
      const logMsg = res.loggedDecisionRow ? ' (Recorded in Decision log for review!)' : '';
      state.alignNotice = '✅ Applied ' + res.appliedCount + ' target adjustment(s)' + (res.profileUpdated ? ' + updated profile objective' : '') + '!' + logMsg;
      state.alignProposal = null;
      state.alignStatus = await api('/api/targets/status').catch(() => state.alignStatus);
      state.home = await api('/api/home').catch(() => state.home);
    } catch (e) {
      state.alignNotice = '⚠️ ' + (e.message || 'Could not apply changes');
    } finally {
      state.alignApplying = false;
      render();
    }
  };

  function aggregateRows(rows, field, agg) {
    if (!Array.isArray(rows) || !rows.length) return null;
    if (agg === 'count') return rows.length;
    const nums = rows.map(r => (r && field && r[field] != null && r[field] !== '' ? Number(r[field]) : NaN)).filter(n => Number.isFinite(n));
    if (!nums.length) return null;
    if (agg === 'latest') return nums[nums.length - 1];
    if (agg === 'min') return Math.min.apply(null, nums);
    if (agg === 'max') return Math.max.apply(null, nums);
    const sum = nums.reduce((a, b) => a + b, 0);
    if (agg === 'average') return sum / nums.length;
    return sum;
  }

  function renderMetricSummaryCard(card, comp, bundle) {
    const title = (bundle && bundle.title) || comp.title || 'Summary';
    card.append(node('h3', '', title));
    if (!bundle) {
      card.append(node('p', 'compose-note', 'Summary data is not available yet.'));
      card.dataset.state = 'missing';
      return;
    }
    const kpi = node('p', 'compose-kpi', bundle.primaryDisplay ?? '—');
    if (bundle.unit) kpi.append(node('span', 'compose-kpi-unit', ' ' + bundle.unit));
    card.append(kpi);

    if (bundle.rangeLow != null && bundle.rangeHigh != null) {
      card.append(node('p', 'compose-note', ('Desired ' + bundle.rangeLow + '–' + bundle.rangeHigh + ' ' + (bundle.unit || '')).trim()));
    } else if (bundle.targetDisplay && bundle.targetDisplay !== '—') {
      const pfx = bundle.targetLabel || 'Target';
      const sfx = bundle.unit && !String(bundle.targetDisplay).includes(bundle.unit) ? (' ' + bundle.unit) : '';
      card.append(node('p', 'compose-note', pfx + ' ' + bundle.targetDisplay + sfx));
    } else if (bundle.statusText || bundle.deltaText) {
      card.append(node('p', 'compose-note', bundle.statusText || bundle.deltaText));
    }

    const pctRaw = bundle.progressPct != null ? Number(bundle.progressPct) : (bundle.ratio != null ? Number(bundle.ratio) * 100 : null);
    if (pctRaw != null && Number.isFinite(pctRaw)) {
      const track = node('div', 'track');
      track.style.marginTop = '8px';
      const fill = node('div', 'fill');
      fill.style.width = Math.max(0, Math.min(100, Math.round(pctRaw))) + '%';
      fill.style.background = bundle.tone === 'danger' ? 'var(--red)' : (bundle.tone === 'warn' ? 'var(--amber)' : (bundle.tone === 'good' ? 'var(--green)' : 'var(--accent)'));
      track.append(fill);
      card.append(track);
    }
  }

  function buildFullLegoCard(comp, qRows, qMeta) {
    const card = node('article', 'compose-card');
    card.dataset.component = comp.id || '';
    card.dataset.lego = comp.lego || '';
    const span = Math.max(1, Math.min(12, Number(comp.placement && comp.placement.span) || 12));
    const mSpan = (comp.placement && Number(comp.placement.mobileSpan) === 6) ? 6 : 12;
    card.style.gridColumn = 'span ' + span;
    card.style.setProperty('--m-span', String(mSpan));

    if (comp.lego === 'ui.heading@1' || (comp.draw === 'text' && String(comp.lego || '').includes('heading'))) {
      card.classList.add('is-heading');
      card.style.gridColumn = 'span 12';
      card.style.setProperty('--m-span', '12');
      card.append(node('h2', '', comp.text || comp.title || ''));
      return card;
    }

    if (comp.lego === 'ui.metric-summary@1') {
      const bundle = qMeta && qMeta.bundles ? qMeta.bundles[comp.id] : null;
      renderMetricSummaryCard(card, comp, bundle);
      return card;
    }

    if (comp.lego === 'ui.text@1' || comp.draw === 'text') {
      if (comp.title) card.append(node('h3', '', comp.title));
      card.append(node('p', '', comp.text || ''));
      return card;
    }

    if (comp.lego === 'ui.form@1' || comp.draw === 'form') {
      if (comp.title) card.append(node('h3', '', comp.title));
      const btn = node('button', 'btn-ghost', comp.submitLabel || ('Quick log to ' + (comp.tracker || comp.title || 'tracker')));
      btn.type = 'button';
      btn.addEventListener('click', () => {
        window.__prefill((comp.tracker ? ('In ' + comp.tracker + ': ') : '') + '');
      });
      card.append(btn);
      return card;
    }

    if (comp.title) card.append(node('h3', '', comp.title));

    if (comp.lego === 'ui.goal@1' || (comp.lego === 'ui.progress@1' && comp.draw === 'goal')) {
      const actual = aggregateRows(qRows, comp.valueField, comp.aggregation || 'latest') ?? 0;
      const wrap = document.createElement('div');
      wrap.innerHTML = goalBarHtml({
        label: comp.valueField || 'Progress',
        actual,
        target: Number(comp.target || 0),
        comparator: comp.goalComparator || 'at-least',
        unit: comp.unit || ''
      });
      card.append(wrap);
      return card;
    }

    const drawn = drawLego(comp, qRows, qMeta);
    if (drawn) {
      card.append(drawn);
      return card;
    }

    if (comp.lego === 'ui.kpi@1' || comp.valueField) {
      const val = aggregateRows(qRows, comp.valueField, comp.aggregation || 'latest');
      const kpi = node('p', 'compose-kpi', val === null ? '—' : formatValue(val));
      if (comp.unit && val !== null) kpi.append(node('span', 'compose-kpi-unit', ' ' + comp.unit));
      card.append(kpi);
      return card;
    }

    card.append(node('p', 'compose-note', 'No rows recorded for this block yet.'));
    return card;
  }

  function renderPicker() {
    const h = state.home;
    const views = (h.views || []).filter(v => v.status === 'active' || v.status === 'draft');
    const seenNames = new Set();
    const uniqueViews = views.filter(v => {
      const k = String(v.name).toLowerCase();
      if (seenNames.has(k)) return false;
      seenNames.add(k);
      return true;
    });

    const activeTables = (h.tables || []).filter(t => t.todayCount > 0 || (t.goals && t.goals.length > 0));
    const otherTables = (h.tables || []).filter(t => !(t.todayCount > 0 || (t.goals && t.goals.length > 0)));

    let html = '<div class="top">' +
      '<div><div class="brand">⚡ Vantage</div><div class="sub">' + esc(h.username) + ' · ' + esc(h.localDate) + ' · Choose a dashboard</div></div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
        '<button class="pill" type="button" onclick="__openPulseView()">💭 Feelings</button>' +
        '<button class="pill" type="button" onclick="__openSolverView()">🧩 Solve Day</button>' +
        '<button class="pill" type="button" onclick="__openSprintView()">🚀 25m Sprint</button>' +
        '<button class="pill" type="button" onclick="__openWisdomView()">🧠 Wisdom</button>' +
        '<button class="pill" type="button" onclick="__openJourneysView()">🏍 Journeys</button>' +
        '<button class="pill" type="button" onclick="__openSessionView()">▶ Session</button>' +
        '<button class="pill" type="button" onclick="__openInsightsView(\\'etas\\')">🔮 ETAs & Wealth</button>' +
        '<button class="pill" type="button" onclick="__openScanMenu()">📷 Scan QR</button>' +
        '<button class="pill" type="button" onclick="__openLocationView()">📍 Location</button>' +
        '<button class="pill" type="button" onclick="__openRemindersView()">🔔 Reminders</button>' +
        '<button class="pill" type="button" onclick="__openAlignView()">🎯 Align</button>' +
        '<button class="btn-ghost" type="button" onclick="__launchStudio(0)">🖥 Studio ↗</button>' +
      '</div>' +
    '</div>';

    html += safeTodayStrip();

    if (h.quickPresets && h.quickPresets.length) {
      html += '<div class="card" style="margin-bottom:12px;border-color:rgba(34,197,94,0.35)">' +
        '<div class="row-between"><span class="card-title" style="font-size:13.5px">⚡ 1-Tap Quick Log <span class="muted" style="font-weight:400;font-size:11.5px">(0s · ₹0 tokens)</span></span>' +
        '<button class="btn-ghost" type="button" onclick="__openSessionView()">▶ Live Session</button></div>' +
        (state.quickNotice ? ('<div style="font-size:12px;color:var(--green);margin-top:5px">' + esc(state.quickNotice) + '</div>') : '') +
        '<div class="chips" style="margin-top:8px">';
      for (const qp of h.quickPresets.slice(0, 10)) {
        const busy = state.quickBusyId === qp.id;
        html += '<button class="chip" type="button" ' + (busy ? 'disabled' : '') +
          ' onclick="__execQuickPreset(' + JSON.stringify(qp.id).replace(/"/g, '&quot;') + ')" title="' + esc(qp.subtitle || qp.tableName) + '">' +
          (busy ? '⏳ ' : (qp.pinned ? '📌 ' : '⚡ ')) + esc(qp.label) + '</button>';
      }
      html += '</div></div>';
    }

    if (h.driftSignals && h.driftSignals.length) {
      html += '<div class="card clickable" style="margin-bottom:10px;border-color:rgba(56,189,248,0.45)" onclick="__openAlignView()">' +
        '<div class="row-between"><span class="card-title" style="font-size:13.5px;color:var(--accent)">🎯 Progress Shift Detected — Tap to Review Targets</span><span class="badge badge-blue">Align</span></div>' +
        '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(h.driftSignals[0]) + '</div>' +
      '</div>';
    }

    if (uniqueViews.length) {
      html += '<div class="sec-title">📊 Interactive Dashboards (Full Charts & 3D Views)</div><div class="grid">';
      for (const v of uniqueViews) {
        const badge = v.status === 'active' ? '<span class="badge">Active</span>' : '<span class="badge badge-blue">Draft</span>';
        html += '<div class="card clickable" onclick="__openDashboard(' + JSON.stringify(v.name).replace(/"/g, '&quot;') + ',' + Number(v.revision || 0) + ')">' +
          '<div class="row-between"><span class="card-title">' + esc(v.title || v.name) + '</span>' + badge + '</div>' +
          '<div class="row-between" style="margin-top:6px"><span class="muted" style="font-size:12px">Opens full charts & interactive 3D visuals right here</span>' +
          '<button class="btn-ghost" onclick="event.stopPropagation();__launchStudio(' + Number(v.revision || 0) + ')">Browser ↗</button></div>' +
        '</div>';
      }
      html += '</div>';
    }

    if (activeTables.length) {
      html += '<div class="sec-title">🔥 Active Today & Goal Trackers</div><div class="grid">';
      for (const t of activeTables) {
        html += '<div class="card clickable" onclick="__openTracker(' + JSON.stringify(t.name).replace(/"/g, '&quot;') + ')">' +
          '<div class="row-between"><span class="card-title">' + esc(t.name) + '</span>' +
          '<span class="badge badge-blue">' + Number(t.todayCount || 0) + ' today</span></div>';
        for (const g of (t.goals || []).slice(0, 3)) {
          html += goalBarHtml(g);
        }
        html += '</div>';
      }
      html += '</div>';
    }

    if (otherTables.length) {
      html += '<div class="sec-title">🗂 All Other Trackers (' + otherTables.length + ')</div><div class="chips">';
      for (const t of otherTables) {
        html += '<button class="chip" onclick="__openTracker(' + JSON.stringify(t.name).replace(/"/g, '&quot;') + ')">' + esc(t.name) + '</button>';
      }
      html += '</div>';
    }

    appEl.innerHTML = html;
  }

  function renderTrackerView() {
    const t = state.activeTracker;
    const numFields = (t.fields || []).filter(f => ['number','count','money','percent','duration'].includes(f.type) && f.name !== t.timeField);
    appEl.replaceChildren();

    const topBar = node('div', 'top');
    const backBtn = node('button', 'btn-ghost', '← All Dashboards');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => window.__backHome());

    const rightTitle = node('div', '');
    rightTitle.style.textAlign = 'right';
    rightTitle.append(
      node('div', 'brand', t.name),
      node('div', 'sub', Number(t.todayCount || 0) + ' entries today · Auto-generated charts')
    );
    topBar.append(backBtn, rightTitle);
    appEl.append(topBar);

    const tabRow = node('div', 'chips');
    tabRow.style.marginBottom = '12px';
    const chartTabBtn = node('button', state.trackerTab === 'charts' ? 'pill' : 'chip', '📊 Auto Dashboard');
    chartTabBtn.type = 'button';
    chartTabBtn.addEventListener('click', () => window.__openTracker(t.name, 'charts'));
    const entryTabBtn = node('button', state.trackerTab === 'entries' ? 'pill' : 'chip', '⚡ Quick Log & Today (' + Number(t.todayCount || 0) + ')');
    entryTabBtn.type = 'button';
    entryTabBtn.addEventListener('click', () => window.__openTracker(t.name, 'entries'));
    tabRow.append(chartTabBtn, entryTabBtn);

    if (state.activeDashboard && state.activeDashboard.pageSpec && state.trackerTab === 'charts') {
      const pinBtn = node('button', 'btn-ghost', '📌 Save Custom Dashboard');
      pinBtn.type = 'button';
      pinBtn.addEventListener('click', () => window.__saveCurrentDashboard());
      tabRow.append(pinBtn);
    }
    appEl.append(tabRow);

    if (state.trackerTab === 'charts') {
      const d = state.activeDashboard;
      if (!d || d.loading) {
        appEl.append(node('div', 'center', 'Building ' + t.name + ' auto-dashboard…'));
        return;
      }
      if (d.pageSpec) {
        mountPageSpecBoard(appEl, d.pageSpec, d.adaptiveData || {});
        return;
      }
    }

    let html = '';
    if (t.goals && t.goals.length) {
      html += '<div class="card" style="margin-bottom:10px">';
      for (const g of t.goals) html += goalBarHtml(g);
      html += '</div>';
    }

    if (t.keyField && t.recentItems && t.recentItems.length) {
      html += '<div class="sec-title">⚡ Tap to Quick-Fill</div><div class="chips" style="margin-bottom:12px">';
      for (const item of t.recentItems.slice(0, 8)) {
        const lbl = String(item[t.keyField] || '');
        if (!lbl) continue;
        const pre = 'Add to ' + t.name + ': ' + lbl + ' ';
        html += '<button class="chip" onclick="__prefill(' + JSON.stringify(pre).replace(/"/g, '&quot;') + ')">+ ' + esc(lbl) + '</button>';
      }
      html += '</div>';
    }

    html += '<div class="sec-title">Today\\'s Entries (' + (t.todayRows || []).length + ')</div><div class="card">';
    const rows = [...(t.todayRows || [])].reverse();
    if (!rows.length) {
      html += '<div class="muted">No entries today yet — use the quick bar below to log one!</div>';
    } else {
      for (const r of rows) {
        const v = r.values || {};
        const title = t.keyField && v[t.keyField] != null ? String(v[t.keyField]) : t.name;
        const qty = (t.qtyField && v[t.qtyField] != null) ? (' · ' + fmt(v[t.qtyField]) + (t.unitField && v[t.unitField] ? ' ' + v[t.unitField] : '')) : '';
        const metrics = numFields.filter(nf => nf.name !== t.qtyField && v[nf.name] != null && v[nf.name] !== '')
          .slice(0, 4).map(nf => nf.label.slice(0, 8) + ': ' + fmt(v[nf.name]) + (nf.unit || '')).join(' · ');
        html += '<div class="entry-row">' +
          '<div><b>' + esc(title) + '</b><span class="muted">' + esc(qty) + '</span>' +
          (v.notes ? '<div class="muted" style="font-size:11px">' + esc(v.notes) + '</div>' : '') + '</div>' +
          '<div class="entry-meta">' + (v.at_time ? esc(v.at_time) + '<br>' : '') + esc(metrics) + '</div>' +
        '</div>';
      }
    }
    html += '</div>';
    const wrap = document.createElement('div');
    wrap.innerHTML = html;
    appEl.append(wrap);
  }

  function mountPageSpecBoard(parentEl, spec, ad) {
    const queryList = Array.isArray(ad.queries) ? ad.queries : [];
    const rowsByQuery = new Map(queryList.map(q => [q.id, Array.isArray(q.rows) ? q.rows : []]));
    const metaByQuery = new Map(queryList.map(q => [q.id, q.meta || {}]));
    const bundles = ad.bundles || {};

    const comps = Array.isArray(spec.components) ? [...spec.components] : [];
    comps.sort((a, b) => {
      const ra = Number(a && a.placement && a.placement.row) || 999;
      const rb = Number(b && b.placement && b.placement.row) || 999;
      if (ra !== rb) return ra - rb;
      const ca = Number(a && a.placement && a.placement.column) || 1;
      const cb = Number(b && b.placement && b.placement.column) || 1;
      return ca - cb;
    });

    const board = node('div', 'miniapp-board compose-grid');
    parentEl.append(board);

    for (const comp of comps) {
      const qRows = comp.query ? (rowsByQuery.get(comp.query) || []) : [];
      const qMeta = Object.assign({}, comp.query ? (metaByQuery.get(comp.query) || {}) : {}, { bundles });
      try {
        board.append(buildFullLegoCard(comp, qRows, qMeta));
      } catch (err) {
        const fallback = node('article', 'compose-card');
        fallback.style.gridColumn = 'span 12';
        if (comp.title) fallback.append(node('h3', '', comp.title));
        fallback.append(node('p', 'compose-note', 'Unable to draw block: ' + (err && err.message ? err.message : String(err))));
        board.append(fallback);
      }
    }
  }

  function renderDashboardView() {
    const d = state.activeDashboard;
    if (state.viewMode === 'dashboard_loading') {
      appEl.innerHTML = '<div class="center">Loading full interactive ' + esc(d.name) + '…</div>';
      return;
    }

    const spec = d.pageSpec || {};
    const ad = d.adaptiveData || {};

    appEl.replaceChildren();

    const topBar = node('div', 'top');
    const backBtn = node('button', 'btn-ghost', '← Dashboards');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => window.__backHome());

    const rightControls = node('div', '');
    rightControls.style.display = 'flex';
    rightControls.style.alignItems = 'center';
    rightControls.style.gap = '6px';

    const datePicker = node('input', 'date-pick');
    datePicker.type = 'date';
    datePicker.value = state.selectedDay || (state.home && state.home.localDate) || '';
    datePicker.setAttribute('aria-label', 'Dashboard date');
    datePicker.addEventListener('change', () => {
      if (datePicker.value) window.__changeDashboardDay(datePicker.value);
    });
    rightControls.append(datePicker);

    if (d.source === 'preview' || d.source === 'auto-table' || !d.revision) {
      const saveBtn = node('button', 'pill', '📌 Save Dashboard');
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', () => window.__saveCurrentDashboard());
      rightControls.append(saveBtn);
    } else {
      const studioBtn = node('button', 'pill', '🖥 Studio ↗');
      studioBtn.type = 'button';
      studioBtn.addEventListener('click', () => window.__launchStudio(Number(d.revision || 0)));
      rightControls.append(studioBtn);
    }

    topBar.append(backBtn, rightControls);
    appEl.append(topBar);

    const headWrap = node('div', '');
    headWrap.style.marginBottom = '10px';
    headWrap.append(
      node('div', 'brand', spec.title || d.name),
      node('div', 'sub', d.source === 'preview' ? 'Chat-generated preview · tap Save Dashboard to pin permanently' : 'Interactive dashboard · tap any chart or 3D region to inspect')
    );
    appEl.append(headWrap);

    mountPageSpecBoard(appEl, spec, ad);
  }

  function prependPendingBannerIfAny() {
    if (!state.pendingBanner) return;
    const banner = document.createElement('div');
    banner.className = 'card';
    banner.style.marginBottom = '12px';
    banner.style.borderColor = 'var(--amber)';
    banner.innerHTML =
      '<div class="card-title" style="color:var(--amber)">⏳ Pending Confirmation</div>' +
      '<div style="font-size:13px;margin:6px 0 10px;white-space:pre-line">' + esc(state.pendingBanner) + '</div>' +
      '<div style="display:flex;gap:8px">' +
        '<button class="btn" type="button" onclick="__confirmPending(\\'yes\\')">✅ Confirm & Save</button>' +
        '<button class="btn-ghost" type="button" onclick="__confirmPending(\\'no\\')">❌ Cancel</button>' +
      '</div>';
    appEl.prepend(banner);
  }

  function renderAlignView() {
    const st = state.alignStatus;
    const p = state.alignProposal;
    let html = '<div class="top">' +
      '<button class="btn-ghost" type="button" onclick="__backHome()">← Dashboards</button>' +
      '<div style="text-align:right"><div class="brand">🎯 Target Alignment</div><div class="sub">Pro reasoning · Nothing changes without approval</div></div>' +
    '</div>';

    if (state.alignNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:var(--accent)">' +
        '<div style="font-size:13px;font-weight:600">' + esc(state.alignNotice) + '</div>' +
      '</div>';
    }

    if (st) {
      html += '<div class="card" style="margin-bottom:10px">' +
        '<div class="row-between"><span class="card-title" style="font-size:14px">Current Workspace Baseline</span>' +
        '<span class="badge badge-blue">' + Number(st.activeGoalCount || 0) + ' active targets</span></div>' +
        '<div class="muted" style="font-size:12px;margin-top:5px">Objective: <b>' + esc((st.profile && st.profile.goal) || 'Not set') + '</b>' +
        ((st.profile && st.profile.activity) ? (' · Activity: <b>' + esc(st.profile.activity) + '</b>') : '') + '</div>';
      if (st.driftSignals && st.driftSignals.length) {
        html += '<div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.07);font-size:12px">' +
          '<div style="color:var(--accent);font-weight:700;margin-bottom:4px">📈 Measured Shifts Since Baseline:</div>';
        for (const ds of st.driftSignals) {
          html += '<div class="muted">• ' + esc(ds) + '</div>';
        }
        html += '</div>';
      }
      html += '</div>';
    }

    html += '<div class="card" style="margin-bottom:12px">' +
      '<div class="card-title" style="font-size:14px;margin-bottom:6px">What would you like to evaluate or change?</div>' +
      '<div class="chips" style="margin-bottom:10px">' +
        '<button class="chip" type="button" onclick="__setAlignPreset(\\'Realign dependent targets to my latest measured baseline and 7-day rolling trends\\')">📈 Realign to progress</button>' +
        '<button class="chip" type="button" onclick="__setAlignPreset(\\'Switch from reduction/cut to sustainable maintenance around current baseline\\')">⚖️ Maintenance</button>' +
        '<button class="chip" type="button" onclick="__setAlignPreset(\\'Shift to balanced general health and recovery without aggressive targets\\')">🌿 Balanced health</button>' +
        '<button class="chip" type="button" onclick="__setAlignPreset(\\'Recalibrate targets for higher performance and progressive training fuel\\')">🚀 Performance</button>' +
      '</div>' +
      '<input id="align-obj-input" type="text" value="' + esc(state.alignObjective) + '" placeholder="Optional: e.g. switch to maintenance, or leave blank for full audit…" style="width:100%;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:10px;padding:9px 11px;font-size:13px;margin-bottom:10px">' +
      '<button class="btn" type="button" style="width:100%" ' + (state.alignLoading ? 'disabled' : '') + ' onclick="__runTargetEvaluation()">' +
        (state.alignLoading ? '🧠 Auditing trends & formulas with Gemini 3.1 Pro…' : '🧠 Evaluate Targets with Pro Model') +
      '</button>' +
    '</div>';

    if (p) {
      html += '<div class="card" style="border-color:rgba(56,189,248,0.5)">' +
        '<div class="row-between"><span class="card-title">' + esc(p.headline || 'Proposed Alignment') + '</span>' +
        '<span class="badge badge-blue">' + esc(p.model || 'Pro') + '</span></div>' +
        '<p style="font-size:13px;margin:8px 0 10px;color:#dbeafe">' + esc(p.diagnosis || '') + '</p>';

      if (p.proposedGoalText != null || p.proposedActivity != null) {
        html += '<label style="display:flex;gap:9px;align-items:flex-start;padding:9px 0;border-top:1px solid rgba(255,255,255,0.08);cursor:pointer">' +
          '<input type="checkbox" ' + (state.alignApplyProfile ? 'checked' : '') + ' onchange="__toggleAlignProfile(this.checked)" style="margin-top:3px">' +
          '<div style="font-size:12.5px">' +
            '<b>Profile Objective & Multiplier</b>' +
            (p.proposedGoalText != null ? ('<div>' + esc(p.currentGoalText || 'None') + ' → <b style="color:var(--green)">' + esc(p.proposedGoalText) + '</b></div>') : '') +
            (p.proposedActivity != null ? ('<div>Activity: ' + esc(p.currentActivity ?? '—') + ' → <b style="color:var(--green)">' + esc(p.proposedActivity) + '</b></div>') : '') +
          '</div>' +
        '</label>';
      }

      if (p.changes && p.changes.length) {
        for (const ch of p.changes) {
          const cid = String(ch.id);
          const isChecked = state.alignSelected[cid] !== false;
          html += '<label style="display:flex;gap:9px;align-items:flex-start;padding:9px 0;border-top:1px solid rgba(255,255,255,0.08);cursor:pointer">' +
            '<input type="checkbox" ' + (isChecked ? 'checked' : '') + ' onchange="__toggleAlignChange(' + JSON.stringify(cid).replace(/"/g, '&quot;') + ', this.checked)" style="margin-top:3px">' +
            '<div style="font-size:12.5px;flex:1">' +
              '<div><b>' + esc(ch.tableName) + ' · ' + esc(ch.label) + '</b></div>' +
              '<div style="margin:2px 0"><span class="muted">' + esc(ch.currentDisplay) + '</span> → <b style="color:var(--green)">' + esc(ch.proposedDisplay) + '</b></div>' +
              '<div class="muted" style="font-size:11.5px">' + esc(ch.reason) + '</div>' +
            '</div>' +
          '</label>';
        }
      } else if (p.proposedGoalText == null && p.proposedActivity == null) {
        html += '<div style="padding:8px 0;color:var(--green);font-weight:600">✅ All active targets are already well-calibrated!</div>';
      }

      if (p.keptSummary) {
        html += '<div class="muted" style="font-size:11.5px;margin-top:6px">Kept unchanged: ' + esc(p.keptSummary) + '</div>';
      }

      if ((p.changes && p.changes.length) || p.proposedGoalText != null || p.proposedActivity != null) {
        html += '<div style="display:flex;gap:8px;margin-top:12px">' +
          '<button class="btn" type="button" style="flex:1" ' + (state.alignApplying ? 'disabled' : '') + ' onclick="__applyAlignedTargets()">' +
            (state.alignApplying ? 'Applying…' : '✅ Approve & Apply Selected') +
          '</button>' +
        '</div>';
      }
      html += '</div>';
    }

    appEl.innerHTML = html;
  }

  function prependScanOverlayIfAny() {
    const ov = state.scanOverlay;
    if (!ov) return;
    const card = document.createElement('div');
    card.className = 'card';
    card.style.marginBottom = '12px';
    card.style.borderColor = 'var(--accent)';

    if (ov.mode === 'chooser') {
      const canLiveQr = Boolean(tg && typeof tg.showScanQrPopup === 'function');
      card.innerHTML =
        '<div class="row-between"><span class="card-title">📷 Scan QR, Barcode or Label</span>' +
        '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">✕</button></div>' +
        '<div class="muted" style="font-size:12.5px;margin:6px 0 10px">Use live camera QR/barcode scanning or snap a product nutrition/spec table photo:</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
          (canLiveQr ? '<button class="btn" type="button" onclick="__startQrScan()">📷 Live Camera QR / Barcode</button>' : '') +
          '<button class="' + (canLiveQr ? 'btn-ghost' : 'btn') + '" type="button" onclick="__triggerPhotoScan()">🖼 Snap Label / Barcode Photo</button>' +
        '</div>';
    } else if (ov.mode === 'loading') {
      card.innerHTML = '<div class="card-title">📷 Scanning…</div><div class="muted" style="margin-top:6px">' + esc(ov.message || 'Processing…') + '</div>';
    } else if (ov.mode === 'error') {
      card.innerHTML =
        '<div class="row-between"><span class="card-title" style="color:var(--red)">⚠️ Scan Issue</span>' +
        '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">✕</button></div>' +
        '<div class="muted" style="margin:6px 0 10px">' + esc(ov.message || 'Try again') + '</div>' +
        '<button class="btn-ghost" type="button" onclick="__triggerPhotoScan()">🖼 Snap Product Label Photo Instead</button>';
    } else if (ov.mode === 'qr_done') {
      card.innerHTML =
        '<div class="row-between"><span class="card-title" style="color:var(--green)">🔐 Browser Sign-In</span>' +
        '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">✕</button></div>' +
        '<div style="font-size:13px;margin-top:6px">' + esc(ov.message || 'Signed in!') + '</div>';
    } else if (ov.mode === 'result') {
      const item = ov.item;
      if (item && item.mode === 'qr_login' && item.challengeId) {
        const cid = JSON.stringify(item.challengeId).replace(/"/g, '&quot;');
        card.innerHTML =
          '<div class="row-between"><span class="card-title">🔐 Approve Browser Sign-In?</span>' +
          '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">✕</button></div>' +
          '<div class="muted" style="margin:6px 0 10px">Sign in on the scanned browser window as <b>' + esc((state.home && state.home.username) || 'your account') + '</b>?</div>' +
          '<div style="display:flex;gap:8px">' +
            '<button class="btn" type="button" onclick="__approveBrowserQr(' + cid + ')">✅ Approve Browser Sign-In</button>' +
            '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">Cancel</button>' +
          '</div>';
      } else if (item && item.mode === 'website_launch' && item.relativePath) {
        const rp = JSON.stringify(item.relativePath).replace(/"/g, '&quot;');
        card.innerHTML =
          '<div class="row-between"><span class="card-title">🌐 Vantage Website Detected</span>' +
          '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">✕</button></div>' +
          '<div class="muted" style="margin:6px 0 10px">Open <code>' + esc(item.relativePath) + '</code> signed into your active session?</div>' +
          '<button class="btn" type="button" onclick="__launchWebsitePath(' + rp + ')">🌐 Open Website Signed In ↗</button>';
      } else if (item && item.mode === 'direct_structured' && item.table) {
        const fvPairs = Object.entries(item.fieldValues || {}).map(([k, v]) => esc(k) + ': <b>' + esc(v) + '</b>').join(' · ');
        const rowCnt = Array.isArray(item.multiRows) && item.multiRows.length ? item.multiRows.length : 1;
        card.innerHTML =
          '<div class="row-between"><span class="card-title">📷 ' + esc(item.table) + (item.itemName ? (' · ' + esc(item.itemName)) : '') + '</span>' +
          '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">✕</button></div>' +
          '<div style="font-size:13px;margin:8px 0 10px">' + (fvPairs || esc(item.summaryForUser || (rowCnt + ' rows extracted'))) + '</div>' +
          '<button class="btn" type="button" style="width:100%" onclick="__saveStructuredScan()">⚡ Instant Save to ' + esc(item.table) + '</button>';
      } else if (!item || item.mode === 'unknown_code') {
        card.innerHTML =
          '<div class="row-between"><span class="card-title">📷 Code Read: ' + esc(ov.rawCode || 'Unknown') + '</span>' +
          '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">✕</button></div>' +
          '<div class="muted" style="margin:6px 0 10px">' + esc((item && item.summaryForUser) || 'This barcode is not in OpenFoodFacts yet. Snap the nutrition/spec table photo so Gemini Vision can read exact numbers:') + '</div>' +
          '<button class="btn" type="button" onclick="__triggerPhotoScan()">🖼 Snap Nutrition / Spec Label</button>';
      } else {
        const bAmt = Number(item.basisAmount || 1) || 1;
        const bUnit = item.basisUnit || 'serving';
        const fvPairs = Object.entries(item.fieldValues || {}).map(([k, v]) => esc(k) + ': <b>' + esc(v) + '</b>').join(' · ');
        card.innerHTML =
          '<div class="row-between"><span class="card-title">📷 ' + esc(item.itemName || 'Scanned Item') + '</span>' +
          '<button class="btn-ghost" type="button" onclick="__closeScanOverlay()">✕</button></div>' +
          '<div class="muted" style="font-size:12px;margin-top:4px">Basis: ' + esc(item.servingNote || (bAmt + ' ' + bUnit)) + (item.table ? (' · Table: ' + esc(item.table)) : '') + '</div>' +
          (fvPairs ? ('<div style="font-size:12.5px;margin-top:6px">' + fvPairs + '</div>') : ('<div style="font-size:12.5px;margin-top:6px">' + esc(item.summaryForUser || '') + '</div>')) +
          '<div style="font-size:12px;font-weight:700;margin:10px 0 6px">Tap portion to log:</div>' +
          '<div class="chips">' +
            '<button class="chip" type="button" onclick="__logScannedMult(0.5)">½× (' + (Math.round(bAmt * 50) / 100) + ' ' + esc(bUnit) + ')</button>' +
            '<button class="btn" type="button" onclick="__logScannedMult(1)">✅ 1× (' + bAmt + ' ' + esc(bUnit) + ')</button>' +
            '<button class="chip" type="button" onclick="__logScannedMult(1.5)">1.5× (' + (Math.round(bAmt * 150) / 100) + ' ' + esc(bUnit) + ')</button>' +
            '<button class="chip" type="button" onclick="__logScannedMult(2)">2× (' + (Math.round(bAmt * 200) / 100) + ' ' + esc(bUnit) + ')</button>' +
            '<button class="chip" type="button" onclick="__logScannedMult(\\'custom\\')">⌨️ Custom</button>' +
          '</div>';
      }
    }
    appEl.prepend(card);
  }

  function fmt12h(hhmm) {
    const m = /^(\\d{2}):(\\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return String(hhmm || '');
    const h = parseInt(m[1], 10);
    const sfx = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return h12 + ':' + m[2] + ' ' + sfx;
  }

  function daysCodeFor(daysArr) {
    if (!Array.isArray(daysArr) || daysArr.length >= 7) return 'daily';
    const s = daysArr.slice().sort().join(',');
    if (s === '1,2,3,4,5') return 'weekdays';
    if (s === '0,6') return 'weekends';
    return 'daily';
  }

  function daysBadgeFor(r) {
    if (r && r.scheduleSummary) return r.scheduleSummary;
    if (r.onceDate) return 'Once ' + r.onceDate;
    const c = daysCodeFor(r.daysOfWeek);
    if (c === 'weekdays') return 'Weekdays';
    if (c === 'weekends') return 'Weekends';
    return 'Daily';
  }

  function inferUiModeFromReminder(r) {
    if (!r) return 'daily';
    if (r.repeatEveryMinutes && Number(r.repeatEveryMinutes) >= 5) return 'intraday';
    const k = String(r.recurrenceKind || '').toLowerCase();
    if (k === 'once' || r.onceDate) return 'once';
    if (k === 'yearly') return 'yearly';
    if (k === 'monthly') return 'monthly';
    if (k === 'daily') return Number(r.intervalCount || 1) > 1 ? 'every_n_days' : 'daily';
    if (Number(r.intervalCount || 1) > 1) return 'every_n_weeks';
    const d = Array.isArray(r.daysOfWeek) ? r.daysOfWeek.slice().sort().join(',') : '0,1,2,3,4,5,6';
    if (d === '0,1,2,3,4,5,6') return 'daily';
    if (d === '1,2,3,4,5') return 'weekdays';
    if (d === '0,6') return 'weekends';
    return 'custom_days';
  }

  function syncReminderDraftFromDom() {
    const g = id => document.getElementById(id);
    if (g('ma-rem-title')) state.remTitle = g('ma-rem-title').value;
    if (g('ma-rem-time')) state.remTime = g('ma-rem-time').value;
    if (g('ma-rem-mode')) state.remMode = g('ma-rem-mode').value;
    if (g('ma-rem-interval')) state.remInterval = Math.max(1, parseInt(g('ma-rem-interval').value || '2', 10) || 2);
    if (g('ma-rem-repeat-mins')) state.remRepeatMins = parseInt(g('ma-rem-repeat-mins').value || '120', 10) || 120;
    if (g('ma-rem-window-end')) state.remWindowEnd = g('ma-rem-window-end').value || '21:00';
    if (g('ma-rem-monthdays')) state.remMonthDays = g('ma-rem-monthdays').value || '1';
    if (g('ma-rem-yearly')) state.remYearlyMd = g('ma-rem-yearly').value || '12-25';
    if (g('ma-rem-once')) state.remOnceDate = g('ma-rem-once').value || '';
    if (g('ma-rem-extra-times')) state.remExtraTimes = g('ma-rem-extra-times').value || '';
    if (g('ma-rem-lead')) state.remLead = g('ma-rem-lead').value || '';
    if (g('ma-rem-nag')) state.remNag = g('ma-rem-nag').value || '0';
    if (g('ma-rem-until')) state.remUntil = g('ma-rem-until').value || '';
    if (g('ma-rem-log')) state.remLog = g('ma-rem-log').value;
  }

  window.__changeRemMode = function(nextMode) {
    syncReminderDraftFromDom();
    state.remMode = nextMode;
    if (nextMode === 'every_n_days' && (!state.remInterval || state.remInterval < 2)) state.remInterval = 2;
    if (nextMode === 'every_n_weeks' && (!state.remInterval || state.remInterval < 2)) state.remInterval = 2;
    if (nextMode === 'monthly' && (!state.remInterval || state.remInterval < 1)) state.remInterval = 1;
    if (nextMode === 'once' && !state.remOnceDate) {
      state.remOnceDate = (state.home && state.home.localDate) || new Date().toISOString().slice(0, 10);
    }
    render();
  };

  window.__toggleRemCustomDay = function(dayIdx) {
    syncReminderDraftFromDom();
    const cur = Array.isArray(state.remCustomDays) ? state.remCustomDays.slice() : [1, 2, 3, 4, 5];
    const pos = cur.indexOf(dayIdx);
    if (pos >= 0 && cur.length > 1) cur.splice(pos, 1);
    else if (pos < 0) cur.push(dayIdx);
    cur.sort((a, b) => a - b);
    state.remCustomDays = cur;
    render();
  };

  window.__openRemindersView = async function() {
    state.viewMode = 'reminders';
    state.remLoading = true;
    state.remNotice = '';
    render();
    try {
      const d = await api('/api/reminders');
      state.remPrefs = d.preferences || { preferredChannels: ['messaging'] };
      state.remItems = Array.isArray(d.reminders) ? d.reminders : [];
      state.remTables = Array.isArray(d.availableTables) && d.availableTables.length
        ? d.availableTables
        : ((state.home && Array.isArray(state.home.tables)) ? state.home.tables.map(t => t.name) : []);
    } catch (e) {
      state.remNotice = e.message || 'Unable to load reminders';
    } finally {
      state.remLoading = false;
      render();
    }
  };

  window.__toggleRemPrefCh = async function(ch, checked) {
    const prev = (state.remPrefs && Array.isArray(state.remPrefs.preferredChannels))
      ? state.remPrefs.preferredChannels.slice()
      : ['messaging'];
    let next = checked ? (prev.includes(ch) ? prev : prev.concat([ch])) : prev.filter(x => x !== ch);
    if (!next.length) next = ['messaging'];
    state.remPrefs = Object.assign({}, state.remPrefs || {}, { preferredChannels: next });
    try {
      const r = await api('/api/reminders/preferences', {
        method: 'POST',
        body: JSON.stringify({ preferredChannels: next })
      });
      if (r.preferences) state.remPrefs = r.preferences;
      state.remNotice = 'Saved preferred notification mode.';
    } catch (e) {
      state.remNotice = e.message || 'Failed to save mode';
    }
    render();
  };

  window.__toggleNotifyEvent = async function(evKey, checked) {
    const prefs = state.remPrefs || {};
    if (evKey === 'checkinEnabled') {
      state.remPrefs = Object.assign({}, prefs, { checkinEnabled: Boolean(checked) });
      try {
        const r = await api('/api/reminders/preferences', {
          method: 'POST',
          body: JSON.stringify({ checkinEnabled: Boolean(checked) })
        });
        if (r.preferences) state.remPrefs = r.preferences;
        state.remNotice = 'Updated daily check-in notifications.';
      } catch (e) {
        state.remNotice = e.message || 'Failed to update check-ins';
      }
      render();
      return;
    }
    const prevEv = Object.assign(
      { reminders: true, systemSync: true, goalAlerts: true, webEntries: false },
      prefs.notifyEvents || {}
    );
    prevEv[evKey] = Boolean(checked);
    state.remPrefs = Object.assign({}, prefs, { notifyEvents: prevEv });
    try {
      const r = await api('/api/reminders/preferences', {
        method: 'POST',
        body: JSON.stringify({ notifyEvents: prevEv })
      });
      if (r.preferences) state.remPrefs = r.preferences;
      state.remNotice = 'Saved notification event selection.';
    } catch (e) {
      state.remNotice = e.message || 'Failed to save event selection';
    }
    render();
  };

  window.__toggleSyncTableFilter = async function(tableName) {
    const prefs = state.remPrefs || {};
    const allTables = (state.remTables && state.remTables.length)
      ? state.remTables
      : ((state.home && Array.isArray(state.home.tables)) ? state.home.tables.map(t => t.name) : []);
    let nextSyncTables = null;
    if (tableName === '__all__') {
      nextSyncTables = null;
    } else {
      const cur = Array.isArray(prefs.syncTables) ? prefs.syncTables.slice() : allTables.slice();
      const idx = cur.findIndex(n => String(n).toLowerCase() === String(tableName).toLowerCase());
      if (idx >= 0) cur.splice(idx, 1);
      else cur.push(tableName);
      nextSyncTables = (allTables.length > 0 && cur.length >= allTables.length) ? null : cur;
    }
    state.remPrefs = Object.assign({}, prefs, { syncTables: nextSyncTables });
    try {
      const r = await api('/api/reminders/preferences', {
        method: 'POST',
        body: JSON.stringify({ syncTables: nextSyncTables })
      });
      if (r.preferences) state.remPrefs = r.preferences;
      state.remNotice = nextSyncTables === null
        ? 'Auto-sync notifications enabled for all tables.'
        : (nextSyncTables.length ? ('Auto-sync notifications active for ' + nextSyncTables.length + ' table(s).') : 'Auto-sync notifications muted across tables.');
    } catch (e) {
      state.remNotice = e.message || 'Failed to save table filter';
    }
    render();
  };

  window.__sendSyncPreviewCard = async function() {
    const sel = document.getElementById('ma-sync-preview-table');
    const tbl = sel && sel.value ? sel.value : '';
    state.remNotice = 'Sending visual summary card to your preferred channel…';
    render();
    try {
      const r = await api('/api/reminders/sync-preview', {
        method: 'POST',
        body: JSON.stringify(tbl ? { table: tbl } : {})
      });
      state.remNotice = r && r.sent
        ? ('✅ Visual summary card for "' + (r.tableName || tbl || 'latest entry') + '" sent!')
        : 'No stored rows found on that table yet.';
    } catch (e) {
      state.remNotice = e.message || 'Could not send preview card';
    }
    render();
  };

  function resetReminderDraft() {
    state.remEditId = '';
    state.remTitle = '';
    state.remTime = '08:30';
    state.remMode = 'daily';
    state.remCustomDays = [1, 2, 3, 4, 5];
    state.remInterval = 2;
    state.remRepeatMins = 120;
    state.remWindowEnd = '21:00';
    state.remMonthDays = '1';
    state.remYearlyMd = '12-25';
    state.remOnceDate = '';
    state.remExtraTimes = '';
    state.remLead = '';
    state.remNag = '0';
    state.remUntil = '';
    state.remLog = '';
  }

  window.__editReminder = function(id) {
    const found = (state.remItems || []).find(x => x.id === id);
    if (!found) return;
    resetReminderDraft();
    state.remEditId = found.id;
    state.remTitle = found.title || '';
    state.remTime = found.timeOfDay || '08:30';
    state.remMode = inferUiModeFromReminder(found);
    state.remCustomDays = Array.isArray(found.daysOfWeek) && found.daysOfWeek.length ? found.daysOfWeek.slice() : [1, 2, 3, 4, 5];
    state.remInterval = Number(found.intervalCount || (state.remMode === 'monthly' ? 1 : 2));
    state.remRepeatMins = Number(found.repeatEveryMinutes || 120);
    state.remWindowEnd = found.windowEndTime || '21:00';
    state.remMonthDays = Array.isArray(found.monthDays) && found.monthDays.length
      ? found.monthDays.map(d => d === -1 ? 'last' : String(d)).join(', ')
      : '1';
    state.remYearlyMd = found.yearlyMonthDay || '12-25';
    state.remOnceDate = found.onceDate || '';
    const extraArr = Array.isArray(found.timesOfDay) ? found.timesOfDay.filter(t => t !== found.timeOfDay) : [];
    state.remExtraTimes = extraArr.join(', ');
    state.remLead = Array.isArray(found.leadDays) && found.leadDays.length ? found.leadDays.slice().sort((a, b) => b - a).join(',') : '';
    state.remNag = found.nagEveryMinutes ? String(found.nagEveryMinutes) : '0';
    state.remUntil = found.untilDate || '';
    state.remLog = found.logPrompt || '';
    state.remNotice = 'Editing "' + found.title + '" — adjust cadence below and tap Save Changes.';
    render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  window.__cancelEditReminder = function() {
    resetReminderDraft();
    state.remNotice = '';
    render();
  };

  window.__saveReminderForm = async function() {
    syncReminderDraftFromDom();
    const title = (state.remTitle || '').trim();
    const timeOfDay = (state.remTime || '').trim();
    const mode = state.remMode || 'daily';
    const logPrompt = state.remLog && state.remLog.trim() ? state.remLog.trim() : null;
    if (!title || !timeOfDay) {
      state.remNotice = 'Enter both a reminder label and start time.';
      render();
      return;
    }

    const payload = {
      title,
      timeOfDay,
      logPrompt,
      repeatEveryMinutes: null,
      windowEndTime: null,
      onceDate: null,
      yearlyMonthDay: null,
      monthDays: [],
      leadDays: state.remLead ? state.remLead.split(',').map(x => parseInt(x, 10)).filter(n => n > 0) : [],
      untilDate: state.remUntil && state.remUntil.trim() ? state.remUntil.trim() : null,
      nagEveryMinutes: Number(state.remNag) >= 5 ? Number(state.remNag) : null,
      nagMaxRetries: Number(state.remNag) >= 60 ? 2 : (Number(state.remNag) >= 5 ? 3 : 0)
    };

    if (mode !== 'intraday' && state.remExtraTimes && state.remExtraTimes.trim()) {
      payload.timesOfDay = [timeOfDay].concat(state.remExtraTimes.split(',').map(s => s.trim()).filter(Boolean));
    } else {
      payload.timesOfDay = [timeOfDay];
    }

    if (mode === 'daily') {
      payload.recurrenceKind = 'daily';
      payload.intervalCount = 1;
      payload.daysOfWeek = [0, 1, 2, 3, 4, 5, 6];
    } else if (mode === 'weekdays') {
      payload.recurrenceKind = 'weekly';
      payload.intervalCount = 1;
      payload.daysOfWeek = [1, 2, 3, 4, 5];
    } else if (mode === 'weekends') {
      payload.recurrenceKind = 'weekly';
      payload.intervalCount = 1;
      payload.daysOfWeek = [0, 6];
    } else if (mode === 'custom_days') {
      payload.recurrenceKind = 'weekly';
      payload.intervalCount = 1;
      payload.daysOfWeek = Array.isArray(state.remCustomDays) && state.remCustomDays.length ? state.remCustomDays : [1, 2, 3, 4, 5];
    } else if (mode === 'intraday') {
      payload.recurrenceKind = 'weekly';
      payload.intervalCount = 1;
      payload.daysOfWeek = Array.isArray(state.remCustomDays) && state.remCustomDays.length ? state.remCustomDays : [0, 1, 2, 3, 4, 5, 6];
      payload.repeatEveryMinutes = Math.max(5, Number(state.remRepeatMins) || 120);
      payload.windowEndTime = (state.remWindowEnd || '21:00').trim();
    } else if (mode === 'every_n_days') {
      payload.recurrenceKind = 'daily';
      payload.intervalCount = Math.max(2, Number(state.remInterval) || 2);
      payload.daysOfWeek = [0, 1, 2, 3, 4, 5, 6];
    } else if (mode === 'every_n_weeks') {
      payload.recurrenceKind = 'weekly';
      payload.intervalCount = Math.max(2, Number(state.remInterval) || 2);
      payload.daysOfWeek = Array.isArray(state.remCustomDays) && state.remCustomDays.length ? state.remCustomDays : [0];
    } else if (mode === 'monthly') {
      payload.recurrenceKind = 'monthly';
      payload.intervalCount = Math.max(1, Number(state.remInterval) || 1);
      payload.monthDays = state.remMonthDays || '1';
    } else if (mode === 'yearly') {
      payload.recurrenceKind = 'yearly';
      payload.intervalCount = 1;
      payload.yearlyMonthDay = (state.remYearlyMd || '12-25').trim();
    } else if (mode === 'once') {
      if (!state.remOnceDate) {
        state.remNotice = 'Choose a date for this one-time reminder.';
        render();
        return;
      }
      payload.recurrenceKind = 'once';
      payload.onceDate = state.remOnceDate.trim();
    }

    if (state.remEditId) payload.id = state.remEditId;

    try {
      const saved = await api('/api/reminders', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const wasEdit = Boolean(state.remEditId);
      resetReminderDraft();
      const d = await api('/api/reminders');
      state.remItems = Array.isArray(d.reminders) ? d.reminders : [];
      const summaryTxt = (saved && saved.reminder && saved.reminder.scheduleSummary) || fmt12h(timeOfDay);
      state.remNotice = (wasEdit ? 'Updated "' : 'Scheduled "') + title + '" (' + summaryTxt + ').';
    } catch (e) {
      state.remNotice = e.message || 'Could not save reminder';
    }
    render();
  };

  window.__toggleReminderEnabled = async function(id, nextEnabled) {
    const found = (state.remItems || []).find(x => x.id === id);
    if (!found) return;
    try {
      await api('/api/reminders', {
        method: 'POST',
        body: JSON.stringify({ id, title: found.title, timeOfDay: found.timeOfDay, enabled: Boolean(nextEnabled) })
      });
      const d = await api('/api/reminders');
      state.remItems = Array.isArray(d.reminders) ? d.reminders : [];
      state.remNotice = nextEnabled ? 'Reminder resumed.' : 'Reminder paused.';
    } catch (e) {
      state.remNotice = e.message || 'Update failed';
    }
    render();
  };

  window.__testReminderNow = async function(id) {
    try {
      await api('/api/reminders/test', { method: 'POST', body: JSON.stringify({ id }) });
      state.remNotice = 'Test notification sent to your preferred channel!';
    } catch (e) {
      state.remNotice = e.message || 'Test failed';
    }
    render();
  };

  window.__deleteReminderItem = async function(id) {
    try {
      await api('/api/reminders', { method: 'DELETE', body: JSON.stringify({ id }) });
      if (state.remEditId === id) state.remEditId = '';
      const d = await api('/api/reminders');
      state.remItems = Array.isArray(d.reminders) ? d.reminders : [];
      state.remNotice = 'Reminder deleted.';
    } catch (e) {
      state.remNotice = e.message || 'Delete failed';
    }
    render();
  };

  function renderRemindersView() {
    const prefs = state.remPrefs || {};
    const chs = Array.isArray(prefs.preferredChannels) ? prefs.preferredChannels : ['messaging'];
    const ev = Object.assign(
      { reminders: true, systemSync: true, goalAlerts: true, webEntries: false },
      prefs.notifyEvents || {}
    );
    const allTables = (state.remTables && state.remTables.length)
      ? state.remTables
      : ((state.home && Array.isArray(state.home.tables)) ? state.home.tables.map(t => t.name) : []);
    const syncTables = Array.isArray(prefs.syncTables) ? prefs.syncTables : null;
    const inpStyle = 'background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:10px;padding:8px 10px;font-size:13px;';

    let html = '<div class="top">' +
      '<div><div class="brand">🔔 Reminders & Alerts</div><div class="sub">Choose what notifies you & manage scheduled reminders</div></div>' +
      '<button class="btn-ghost" type="button" onclick="__backToPicker()">← Back</button>' +
    '</div>';

    if (state.remNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:rgba(56,189,248,0.5);padding:9px 12px;font-size:12.5px;color:#bae6fd">' + esc(state.remNotice) + '</div>';
    }

    html += '<div class="card" style="margin-bottom:10px">' +
      '<div class="card-title" style="font-size:13.5px;margin-bottom:6px">Preferred Notification Mode</div>' +
      '<div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12.5px">' +
        '<label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" ' + (chs.includes('messaging') ? 'checked' : '') + ' onchange="__toggleRemPrefCh(\\'messaging\\', this.checked)"> Telegram / Messaging</label>' +
        '<label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" ' + (chs.includes('voice') ? 'checked' : '') + ' onchange="__toggleRemPrefCh(\\'voice\\', this.checked)"> Alexa Voice</label>' +
        '<label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" ' + (chs.includes('web') ? 'checked' : '') + ' onchange="__toggleRemPrefCh(\\'web\\', this.checked)"> Web & Browser</label>' +
      '</div>' +
    '</div>';

    html += '<div class="card" style="margin-bottom:10px">' +
      '<div class="card-title" style="font-size:13.5px;margin-bottom:4px">What to Notify Me About</div>' +
      '<div class="muted" style="font-size:11.5px;margin-bottom:8px">Pick which events send proactive messages or visual summary cards:</div>' +
      '<div style="display:flex;flex-direction:column;gap:7px;font-size:12.5px">' +
        '<label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" ' + (ev.reminders ? 'checked' : '') + ' onchange="__toggleNotifyEvent(\\'reminders\\', this.checked)"> <span><b>Scheduled reminders</b> (with 1-tap Done & Log / Snooze)</span></label>' +
        '<label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" ' + (ev.systemSync ? 'checked' : '') + ' onchange="__toggleNotifyEvent(\\'systemSync\\', this.checked)"> <span><b>System & device sync cards</b> (visual summary card whenever external sensors/connectors record a row)</span></label>' +
        '<label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" ' + (ev.goalAlerts ? 'checked' : '') + ' onchange="__toggleNotifyEvent(\\'goalAlerts\\', this.checked)"> <span><b>Goal & limit alerts</b> (when an entry crosses a table ceiling or hits a milestone)</span></label>' +
        '<label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" ' + (ev.webEntries ? 'checked' : '') + ' onchange="__toggleNotifyEvent(\\'webEntries\\', this.checked)"> <span><b>Manual web sheet entries</b> (also send card when added via browser form)</span></label>' +
        '<label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" ' + (prefs.checkinEnabled ? 'checked' : '') + ' onchange="__toggleNotifyEvent(\\'checkinEnabled\\', this.checked)"> <span><b>Morning & evening check-ins</b></span></label>' +
      '</div>';

    if (allTables.length > 0 && (ev.systemSync || ev.webEntries)) {
      const allActive = syncTables === null;
      html += '<div style="margin-top:10px;padding-top:9px;border-top:1px solid rgba(255,255,255,0.08)">' +
        '<div style="font-size:12px;font-weight:700;margin-bottom:6px">Tables Sending Auto-Sync Visual Cards:</div>' +
        '<div class="chips">' +
          '<button type="button" class="' + (allActive ? 'pill' : 'chip') + '" onclick="__toggleSyncTableFilter(\\'__all__\\')">' + (allActive ? '✓ All Tables' : 'All Tables') + '</button>';
      for (const tbl of allTables) {
        const on = allActive || syncTables.some(n => String(n).toLowerCase() === String(tbl).toLowerCase());
        const tJson = JSON.stringify(tbl).replace(/"/g, '&quot;');
        html += '<button type="button" class="' + (on ? 'pill' : 'chip') + '" onclick="__toggleSyncTableFilter(' + tJson + ')">' + (on ? '✓ ' : '') + esc(tbl) + '</button>';
      }
      html += '</div>' +
        '<div style="display:flex;gap:8px;margin-top:10px;align-items:center">' +
          '<select id="ma-sync-preview-table" style="flex:1;' + inpStyle + '">';
      for (const tbl of allTables) {
        html += '<option value="' + esc(tbl) + '">' + esc(tbl) + '</option>';
      }
      html += '</select>' +
          '<button class="btn-ghost" type="button" onclick="__sendSyncPreviewCard()">⚡ Preview Card</button>' +
        '</div>' +
      '</div>';
    }
    html += '</div>';
    const mode = state.remMode || 'daily';
    const wkNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const customDays = Array.isArray(state.remCustomDays) ? state.remCustomDays : [1, 2, 3, 4, 5];
    const showLead = mode === 'monthly' || mode === 'yearly' || mode === 'once';

    html += '<div class="card" style="margin-bottom:12px;border-color:' + (state.remEditId ? 'var(--accent)' : 'var(--border)') + '">' +
      '<div class="row-between" style="margin-bottom:8px"><span class="card-title" style="font-size:13.5px">' +
        (state.remEditId ? '✏️ Modify Repeating Reminder' : '➕ Add Repeating or Scheduled Reminder') +
      '</span>' +
      (state.remEditId ? '<button class="btn-ghost" type="button" onclick="__cancelEditReminder()">Cancel</button>' : '') +
      '</div>' +
      '<input id="ma-rem-title" type="text" value="' + esc(state.remTitle) + '" placeholder="Reminder title…" style="width:100%;margin-bottom:8px;' + inpStyle + '">' +
      '<div style="display:flex;gap:8px;margin-bottom:8px">' +
        '<div style="flex:1"><div class="muted" style="font-size:11px;margin-bottom:3px">' + (mode === 'intraday' ? 'Window Start' : 'Time') + '</div>' +
          '<input id="ma-rem-time" type="time" value="' + esc(state.remTime || '08:30') + '" style="width:100%;' + inpStyle + '"></div>' +
        '<div style="flex:1.4"><div class="muted" style="font-size:11px;margin-bottom:3px">Repeat Cadence</div>' +
          '<select id="ma-rem-mode" onchange="__changeRemMode(this.value)" style="width:100%;' + inpStyle + '">' +
            '<option value="daily"' + (mode === 'daily' ? ' selected' : '') + '>Every Day (Daily)</option>' +
            '<option value="weekdays"' + (mode === 'weekdays' ? ' selected' : '') + '>Weekdays (Mon–Fri)</option>' +
            '<option value="weekends"' + (mode === 'weekends' ? ' selected' : '') + '>Weekends (Sat–Sun)</option>' +
            '<option value="custom_days"' + (mode === 'custom_days' ? ' selected' : '') + '>Custom Days of Week</option>' +
            '<option value="intraday"' + (mode === 'intraday' ? ' selected' : '') + '>Every X Hours / Mins (Intra-day)</option>' +
            '<option value="every_n_days"' + (mode === 'every_n_days' ? ' selected' : '') + '>Every N Days (Alternate / Interval)</option>' +
            '<option value="every_n_weeks"' + (mode === 'every_n_weeks' ? ' selected' : '') + '>Every N Weeks (Biweekly+)</option>' +
            '<option value="monthly"' + (mode === 'monthly' ? ' selected' : '') + '>Monthly / Quarterly</option>' +
            '<option value="yearly"' + (mode === 'yearly' ? ' selected' : '') + '>Yearly / Annual Date</option>' +
            '<option value="once"' + (mode === 'once' ? ' selected' : '') + '>One-Time Date</option>' +
          '</select></div>' +
      '</div>';

    if (mode === 'intraday') {
      const rm = Number(state.remRepeatMins || 120);
      html += '<div style="display:flex;gap:8px;margin-bottom:8px">' +
        '<div style="flex:1"><div class="muted" style="font-size:11px;margin-bottom:3px">Repeat Every</div>' +
          '<select id="ma-rem-repeat-mins" style="width:100%;' + inpStyle + '">' +
            '<option value="15"' + (rm === 15 ? ' selected' : '') + '>Every 15 mins</option>' +
            '<option value="30"' + (rm === 30 ? ' selected' : '') + '>Every 30 mins</option>' +
            '<option value="45"' + (rm === 45 ? ' selected' : '') + '>Every 45 mins</option>' +
            '<option value="60"' + (rm === 60 ? ' selected' : '') + '>Every 1 hour</option>' +
            '<option value="90"' + (rm === 90 ? ' selected' : '') + '>Every 90 mins</option>' +
            '<option value="120"' + (rm === 120 ? ' selected' : '') + '>Every 2 hours</option>' +
            '<option value="180"' + (rm === 180 ? ' selected' : '') + '>Every 3 hours</option>' +
            '<option value="240"' + (rm === 240 ? ' selected' : '') + '>Every 4 hours</option>' +
            '<option value="360"' + (rm === 360 ? ' selected' : '') + '>Every 6 hours</option>' +
          '</select></div>' +
        '<div style="flex:1"><div class="muted" style="font-size:11px;margin-bottom:3px">Window End</div>' +
          '<input id="ma-rem-window-end" type="time" value="' + esc(state.remWindowEnd || '21:00') + '" style="width:100%;' + inpStyle + '"></div>' +
      '</div>';
    }

    if (mode === 'custom_days' || mode === 'every_n_weeks' || mode === 'intraday') {
      html += '<div style="margin-bottom:8px"><div class="muted" style="font-size:11px;margin-bottom:4px">Active Days:</div><div class="chips">';
      for (let di = 0; di < 7; di++) {
        const on = customDays.includes(di);
        html += '<button type="button" class="' + (on ? 'pill' : 'chip') + '" onclick="__toggleRemCustomDay(' + di + ')">' + (on ? '✓ ' : '') + wkNames[di] + '</button>';
      }
      html += '</div></div>';
    }

    if (mode === 'every_n_days' || mode === 'every_n_weeks') {
      const unitLbl = mode === 'every_n_days' ? 'days' : 'weeks';
      html += '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">' +
        '<span class="muted" style="font-size:12.5px">Repeat every</span>' +
        '<input id="ma-rem-interval" type="number" min="2" max="365" value="' + esc(state.remInterval || 2) + '" style="width:76px;' + inpStyle + '">' +
        '<span class="muted" style="font-size:12.5px">' + unitLbl + '</span>' +
      '</div>';
    }

    if (mode === 'monthly') {
      const iv = Number(state.remInterval || 1);
      html += '<div style="display:flex;gap:8px;margin-bottom:8px">' +
        '<div style="flex:1"><div class="muted" style="font-size:11px;margin-bottom:3px">Day(s) of Month</div>' +
          '<input id="ma-rem-monthdays" type="text" value="' + esc(state.remMonthDays || '1') + '" placeholder="e.g. 1, 15 or last" style="width:100%;' + inpStyle + '"></div>' +
        '<div style="flex:1"><div class="muted" style="font-size:11px;margin-bottom:3px">Every</div>' +
          '<select id="ma-rem-interval" style="width:100%;' + inpStyle + '">' +
            '<option value="1"' + (iv === 1 ? ' selected' : '') + '>Every month</option>' +
            '<option value="2"' + (iv === 2 ? ' selected' : '') + '>Every 2 months</option>' +
            '<option value="3"' + (iv === 3 ? ' selected' : '') + '>Quarterly (3 mo)</option>' +
            '<option value="6"' + (iv === 6 ? ' selected' : '') + '>Every 6 months</option>' +
          '</select></div>' +
      '</div>';
    }

    if (mode === 'yearly') {
      html += '<div style="margin-bottom:8px"><div class="muted" style="font-size:11px;margin-bottom:3px">Annual Month &amp; Day (MM-DD or Month Day, e.g. 12-25 or Dec 17)</div>' +
        '<input id="ma-rem-yearly" type="text" value="' + esc(state.remYearlyMd || '12-25') + '" placeholder="MM-DD (e.g. 12-25)" style="width:100%;' + inpStyle + '"></div>';
    }

    if (mode === 'once') {
      html += '<div style="margin-bottom:8px"><div class="muted" style="font-size:11px;margin-bottom:3px">Date</div>' +
        '<input id="ma-rem-once" type="date" value="' + esc(state.remOnceDate || '') + '" style="width:100%;' + inpStyle + '"></div>';
    }

    if (mode !== 'intraday') {
      html += '<div style="margin-bottom:8px"><div class="muted" style="font-size:11px;margin-bottom:3px">Extra Daily Times (optional, comma-separated e.g. 14:00, 21:00)</div>' +
        '<input id="ma-rem-extra-times" type="text" value="' + esc(state.remExtraTimes || '') + '" placeholder="Leave blank for single time" style="width:100%;' + inpStyle + '"></div>';
    }

    if (showLead) {
      const ld = state.remLead || '';
      html += '<div style="margin-bottom:8px"><div class="muted" style="font-size:11px;margin-bottom:3px">Advance Heads-Up</div>' +
        '<select id="ma-rem-lead" style="width:100%;' + inpStyle + '">' +
          '<option value=""' + (ld === '' ? ' selected' : '') + '>On the day only</option>' +
          '<option value="1"' + (ld === '1' ? ' selected' : '') + '>+ 1 day before &amp; on the day</option>' +
          '<option value="7,1"' + (ld === '7,1' ? ' selected' : '') + '>+ 7 days, 1 day before &amp; on the day</option>' +
          '<option value="30,7,1"' + (ld === '30,7,1' ? ' selected' : '') + '>+ 30d, 7d, 1d before &amp; on the day</option>' +
        '</select></div>';
    }

    const ng = String(state.remNag || '0');
    html += '<div style="display:flex;gap:8px;margin-bottom:8px">' +
      '<div style="flex:1.2"><div class="muted" style="font-size:11px;margin-bottom:3px">Repeat Until Done</div>' +
        '<select id="ma-rem-nag" style="width:100%;' + inpStyle + '">' +
          '<option value="0"' + (ng === '0' ? ' selected' : '') + '>Off (single alert)</option>' +
          '<option value="10"' + (ng === '10' ? ' selected' : '') + '>Every 10m (×3)</option>' +
          '<option value="15"' + (ng === '15' ? ' selected' : '') + '>Every 15m (×3)</option>' +
          '<option value="30"' + (ng === '30' ? ' selected' : '') + '>Every 30m (×3)</option>' +
          '<option value="60"' + (ng === '60' ? ' selected' : '') + '>Every 1h (×2)</option>' +
        '</select></div>' +
      '<div style="flex:1"><div class="muted" style="font-size:11px;margin-bottom:3px">End Date (optional)</div>' +
        '<input id="ma-rem-until" type="date" value="' + esc(state.remUntil || '') + '" style="width:100%;' + inpStyle + '"></div>' +
    '</div>' +
      '<input id="ma-rem-log" type="text" value="' + esc(state.remLog) + '" placeholder="Optional 1-tap quick-log command (leave blank for check-off)" style="width:100%;margin-bottom:10px;' + inpStyle + '">' +
      '<button class="btn" type="button" style="width:100%" onclick="__saveReminderForm()">' +
        (state.remEditId ? '💾 Save Changes' : '➕ Create Reminder') +
      '</button>' +
    '</div>';

    html += '<div class="sec-title">⏰ Your Scheduled &amp; Repeating Reminders (' + (state.remItems ? state.remItems.length : 0) + ')</div>';
    if (state.remLoading) {
      html += '<div class="card"><span class="muted">Loading reminders…</span></div>';
    } else if (!state.remItems || !state.remItems.length) {
      html += '<div class="card"><span class="muted">No reminders scheduled yet. Create one above or tell Vantage in chat!</span></div>';
    } else {
      html += '<div class="grid">';
      for (const r of state.remItems) {
        const rid = JSON.stringify(r.id).replace(/"/g, '&quot;');
        html += '<div class="card" style="' + (!r.enabled ? 'opacity:0.65;' : '') + '">' +
          '<div class="row-between">' +
            '<span class="card-title" style="font-size:14px">' + esc(r.title) + '</span>' +
            '<span class="badge ' + (r.enabled ? '' : 'badge-blue') + '">' + (r.enabled ? 'Active' : 'Paused') + '</span>' +
          '</div>' +
          '<div style="font-size:12px;color:#bae6fd;margin-top:4px;font-weight:600">' + esc(daysBadgeFor(r)) + '</div>' +
          (r.enabled && r.nextFireDisplay ? ('<div class="muted" style="font-size:11.5px;margin-top:2px">Next: ' + esc(r.nextFireDisplay) + '</div>') : '') +
          (r.logPrompt ? ('<div class="muted" style="font-size:11.5px;margin-top:3px">1-tap log: ' + esc(r.logPrompt) + '</div>') : '') +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px">' +
            '<button class="btn-ghost" type="button" onclick="__editReminder(' + rid + ')">✏️ Edit</button>' +
            '<button class="btn-ghost" type="button" onclick="__toggleReminderEnabled(' + rid + ',' + (!r.enabled) + ')">' + (r.enabled ? '⏸ Pause' : '▶ Resume') + '</button>' +
            '<button class="btn-ghost" type="button" onclick="__testReminderNow(' + rid + ')">🔔 Test</button>' +
            '<button class="btn-ghost" type="button" style="color:#fca5a5;border-color:rgba(248,113,113,0.35)" onclick="__deleteReminderItem(' + rid + ')">🗑 Delete</button>' +
          '</div>' +
        '</div>';
      }
      html += '</div>';
    }

    appEl.innerHTML = html;
  }

  function captureDeviceGps(forcePrompt) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, coords) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(coords);
      };

      const tryWebGeo = () => {
        if (!navigator.geolocation) {
          done(new Error('GPS is not available on this device.'));
          return;
        }
        navigator.geolocation.getCurrentPosition(
          pos => {
            done(null, {
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracyMeters: pos.coords.accuracy
            });
          },
          err => {
            done(new Error(err && err.message ? err.message : 'Location permission was not granted.'));
          },
          { enableHighAccuracy: true, timeout: 11000, maximumAge: forcePrompt ? 0 : 60000 }
        );
      };

      const lm = tg && tg.LocationManager;
      if (lm && typeof lm.init === 'function' && typeof lm.getLocation === 'function') {
        const timer = setTimeout(() => {
          tryWebGeo();
        }, 5000);
        try {
          const onReady = () => {
            clearTimeout(timer);
            if (!lm.isLocationAvailable) {
              tryWebGeo();
              return;
            }
            if (lm.isAccessRequested && !lm.isAccessGranted) {
              if (forcePrompt && typeof lm.openSettings === 'function') {
                lm.openSettings();
              }
              tryWebGeo();
              return;
            }
            lm.getLocation(loc => {
              if (loc && typeof loc.latitude === 'number' && typeof loc.longitude === 'number') {
                done(null, {
                  latitude: loc.latitude,
                  longitude: loc.longitude,
                  accuracyMeters: typeof loc.horizontal_accuracy === 'number' ? loc.horizontal_accuracy : null
                });
              } else {
                tryWebGeo();
              }
            });
          };
          if (lm.isInited) onReady();
          else lm.init(onReady);
          return;
        } catch {
          clearTimeout(timer);
        }
      }
      tryWebGeo();
    });
  }

  async function syncDeviceLocationNow(forcePrompt) {
    if (state.locSyncing) return;
    if (!forcePrompt && Date.now() - state.lastAutoGpsAt < 180000) return;
    try {
      if (!state.locStatus) {
        state.locStatus = await api('/api/location').catch(() => null);
      }
      if (!forcePrompt && state.locStatus && state.locStatus.myLocation && state.locStatus.myLocation.autoShareMiniapp === false) {
        return;
      }
      state.locSyncing = true;
      if (forcePrompt) {
        state.locNotice = 'Reading GPS location…';
        render();
      }
      const coords = await captureDeviceGps(Boolean(forcePrompt));
      const clientTz = (Intl.DateTimeFormat().resolvedOptions().timeZone) || '';
      const updated = await api('/api/location/update', {
        method: 'POST',
        body: JSON.stringify({
          latitude: coords.latitude,
          longitude: coords.longitude,
          accuracyMeters: coords.accuracyMeters,
          source: 'miniapp',
          ...(clientTz ? { timeZone: clientTz } : {})
        })
      });
      state.lastAutoGpsAt = Date.now();
      state.locStatus = await api('/api/location').catch(() => state.locStatus);
      if (forcePrompt || (updated && updated.notifiedViewers > 0)) {
        const place = (updated && updated.location && updated.location.placeText) || 'Updated';
        state.locNotice = updated && updated.notifiedViewers > 0
          ? ('✅ Updated to "' + place + '" and sent live text reply!')
          : ('📍 Updated: ' + place);
      }
    } catch (e) {
      if (forcePrompt) {
        state.locNotice = (e && e.message) ? e.message : 'Allow Location permission when prompted.';
      }
    } finally {
      state.locSyncing = false;
      if (state.viewMode === 'location') render();
    }
  }

  window.__syncLocationNow = function() {
    void syncDeviceLocationNow(true);
  };

  window.__openLocationView = async function(autoPing) {
    state.viewMode = 'location';
    state.locLoading = true;
    state.locNotice = '';
    render();
    try {
      state.locStatus = await api('/api/location');
    } catch (e) {
      state.locNotice = e.message || 'Unable to load location settings';
    } finally {
      state.locLoading = false;
      render();
    }
    if (autoPing) {
      await syncDeviceLocationNow(true);
    }
  };

  window.__toggleAutoShareMiniapp = async function(checked) {
    try {
      await api('/api/location/preferences', {
        method: 'POST',
        body: JSON.stringify({ autoShareMiniapp: Boolean(checked) })
      });
      state.locStatus = await api('/api/location');
      state.locNotice = checked ? 'Auto-GPS refresh on Mini App open enabled.' : 'Auto-GPS refresh paused.';
    } catch (e) {
      state.locNotice = e.message || 'Could not update preference';
    }
    render();
  };

  window.__addLocationRelationship = async function() {
    const cEl = document.getElementById('ma-loc-contact');
    const rEl = document.getElementById('ma-loc-relation');
    const aEl = document.getElementById('ma-loc-alias');
    const contactIdentifier = cEl ? cEl.value.trim() : '';
    const relationLabel = rEl && rEl.value.trim() ? rEl.value.trim() : 'Family';
    const ownerAlias = aEl ? aEl.value.trim() : '';
    if (!contactIdentifier) {
      state.locNotice = 'Enter their Vantage email or username.';
      render();
      return;
    }
    try {
      await api('/api/location/relationships', {
        method: 'POST',
        body: JSON.stringify({ contactIdentifier, relationLabel, ownerAlias, canViewLocation: true })
      });
      state.locStatus = await api('/api/location');
      state.locNotice = '✅ Saved! ' + relationLabel + ' (' + contactIdentifier + ') can now ask Vantage where you are.';
    } catch (e) {
      state.locNotice = e.message || 'Could not add relationship';
    }
    render();
  };

  window.__toggleRelationshipAccess = async function(contactIdentifier, relationLabel, nextAllowed) {
    try {
      await api('/api/location/relationships', {
        method: 'POST',
        body: JSON.stringify({ contactIdentifier, relationLabel, canViewLocation: Boolean(nextAllowed) })
      });
      state.locStatus = await api('/api/location');
      state.locNotice = nextAllowed ? 'Location sharing resumed.' : 'Location sharing paused.';
    } catch (e) {
      state.locNotice = e.message || 'Could not update relationship';
    }
    render();
  };

  window.__revokeRelationship = async function(id) {
    try {
      await api('/api/location/relationships', {
        method: 'DELETE',
        body: JSON.stringify({ id })
      });
      state.locStatus = await api('/api/location');
      state.locNotice = 'Revoked location access.';
    } catch (e) {
      state.locNotice = e.message || 'Could not revoke relationship';
    }
    render();
  };

  window.__checkSharedPersonNow = async function(personName) {
    state.locNotice = 'Checking ' + personName + '…';
    render();
    try {
      const res = await api('/api/location/query?person=' + encodeURIComponent(personName));
      const first = res && Array.isArray(res.matches) && res.matches[0];
      if (first && first.placeText) {
        state.locNotice = '📍 ' + first.person + ': ' + first.placeText + ' (' + first.ageText + ')' + (first.pingSent ? ' · Sent refresh ping!' : '');
      } else {
        state.locNotice = (res && res.summary ? String(res.summary).split('\\n')[0] : 'Sent refresh ping.');
      }
      state.locStatus = await api('/api/location').catch(() => state.locStatus);
    } catch (e) {
      state.locNotice = e.message || 'Lookup failed';
    }
    render();
  };

  let srTimerHandle = null;
  function startSessionTimer(sec) {
    if (srTimerHandle) clearInterval(srTimerHandle);
    state.srTimerTotal = sec;
    state.srTimerLeft = sec;
    srTimerHandle = setInterval(() => {
      state.srTimerLeft = Math.max(0, state.srTimerLeft - 1);
      const bar = document.getElementById('ma-sr-timer-text');
      const fill = document.getElementById('ma-sr-timer-fill');
      if (bar) {
        const mm = Math.floor(state.srTimerLeft / 60);
        const ss = String(state.srTimerLeft % 60).padStart(2, '0');
        bar.textContent = state.srTimerLeft > 0 ? ('⏱ Rest Timer: ' + mm + ':' + ss) : '✅ Rest complete — ready for next row!';
      }
      if (fill && state.srTimerTotal > 0) {
        fill.style.width = Math.round((state.srTimerLeft / state.srTimerTotal) * 100) + '%';
      }
      if (state.srTimerLeft <= 0) {
        clearInterval(srTimerHandle);
        srTimerHandle = null;
        try {
          if (tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred) {
            tg.HapticFeedback.notificationOccurred('success');
          }
        } catch (e) {}
      }
    }, 1000);
  }
  window.__setSrTimer = function(sec) {
    if (sec <= 0) {
      if (srTimerHandle) clearInterval(srTimerHandle);
      srTimerHandle = null;
      state.srTimerLeft = 0;
      render();
      return;
    }
    startSessionTimer(sec);
    render();
  };

  // Today strip: next routine slot, watchdog count and one-tap "Repeat last" chips. Only stored text is shown.
  async function loadToday() {
    try {
      state.today = await api('/api/today');
    } catch (e) {
      state.today = null;
    }
  }
  function todayNextSlotText(t) {
    const routines = t.routines || [];
    for (const r of routines) {
      if (r.slot) return (r.name || 'Routine') + ' · ' + (r.slot.title || 'next slot');
    }
    for (const r of routines) {
      if (r.ask) return r.ask.question || 'Set your place in the routine';
    }
    return 'No routine slot stored';
  }
  function renderTodayStrip() {
    const t = state.today;
    if (!t) return '';
    const watchCount = (t.watchdog || []).length;
    let out = '<div class="card" style="margin-bottom:12px;border-color:rgba(56,189,248,0.4)">' +
      '<div class="row-between"><span class="card-title" style="font-size:13.5px">📅 Today</span>' +
      '<span class="muted" style="font-size:11.5px">' + esc(t.date || '') + '</span></div>' +
      '<div style="font-size:12.5px;margin-top:6px">🔁 ' + esc(todayNextSlotText(t)) + '</div>' +
      '<div style="font-size:12.5px;margin-top:4px">⏰ ' + (watchCount ? esc(watchCount) + ' due or overdue' : 'Nothing due soon') + '</div>';
    const chips = (t.quickRepeatChips || []).slice(0, 4);
    if (chips.length) {
      out += '<div class="chips" style="margin-top:8px">';
      chips.forEach(function (chip, i) {
        out += '<button class="chip" type="button" onclick="__todayRepeat(' + i + ')"' + (state.todayBusy ? ' disabled' : '') + '>' + esc(chip.label) + '</button>';
      });
      out += '</div>';
    }
    if (state.todayNotice) out += '<div style="font-size:12px;color:var(--green);margin-top:6px">' + esc(state.todayNotice) + '</div>';
    return out + '</div>';
  }
  function safeTodayStrip() {
    try { return renderTodayStrip(); } catch (e) { return ''; }
  }
  window.__todayRepeat = async function (i) {
    const chip = state.today && (state.today.quickRepeatChips || [])[i];
    if (!chip || state.todayBusy) return;
    state.todayBusy = true;
    state.todayNotice = '';
    render();
    try {
      await api('/api/quick-repeat', { method: 'POST', body: JSON.stringify({ trackerName: chip.trackerName, values: chip.lastValues }) });
      try { if (tg && tg.HapticFeedback) tg.HapticFeedback.impactOccurred('light'); } catch (e) {}
      state.todayNotice = 'Saved';
      state.home = await api('/api/home').catch(() => state.home);
      await loadToday();
    } catch (e) {
      state.todayNotice = e.message || 'Could not repeat';
    } finally {
      state.todayBusy = false;
      render();
    }
  };

  window.__execQuickPreset = async function(id) {
    state.quickBusyId = id;
    state.quickNotice = '';
    render();
    try {
      const clientTz = (Intl.DateTimeFormat().resolvedOptions().timeZone) || '';
      const r = await api('/api/quick-presets/execute', {
        method: 'POST',
        body: JSON.stringify({ id, ...(clientTz ? { timeZone: clientTz } : {}) })
      });
      try { if (tg && tg.HapticFeedback) tg.HapticFeedback.impactOccurred('light'); } catch (e) {}
      state.quickNotice = '✅ Logged ' + ((r.preset && r.preset.label) || 'entry') + ' (' + r.localTime + ')';
      state.home = await api('/api/home').catch(() => state.home);
    } catch (e) {
      state.quickNotice = '⚠️ ' + (e.message || 'Quick-log failed');
    } finally {
      state.quickBusyId = '';
      render();
    }
  };

  function syncSrDraftFromGroup() {
    const sr = state.srState;
    if (!sr || !sr.groups || !sr.groups.length) { state.srDraft = {}; return; }
    const g = sr.groups[state.srGroupIdx] || sr.groups[0];
    state.srDraft = Object.assign({}, g.nextDefaults || {}, g.extraTags || {});
  }

  window.__openSessionView = async function(tableName) {
    state.viewMode = 'session';
    state.srLoading = true;
    state.srNotice = '';
    render();
    try {
      const q = tableName ? ('?table=' + encodeURIComponent(tableName)) : '';
      const d = await api('/api/session-runner' + q);
      state.srTables = d.tables || [];
      state.srState = d.active || null;
      state.srGroupIdx = 0;
      syncSrDraftFromGroup();
    } catch (e) {
      state.srNotice = '⚠️ ' + (e.message || 'Could not load session runner');
    } finally {
      state.srLoading = false;
      render();
    }
  };

  window.__pickSrGroup = function(idx) {
    state.srGroupIdx = idx;
    state.srNewGroup = '';
    syncSrDraftFromGroup();
    render();
  };

  window.__startNewSrGroup = function() {
    const el = document.getElementById('ma-sr-new-group');
    const name = el ? el.value.trim() : '';
    if (!name || !state.srState) return;
    state.srState.groups.unshift({
      groupValue: name,
      extraTags: {},
      lastSessionDate: null,
      ghostRows: [],
      todayRows: [],
      nextDefaults: Object.fromEntries((state.srState.numericFields || []).map(f => [f.name, f.isSequence ? 1 : 0])),
      progressionHint: null
    });
    state.srGroupIdx = 0;
    syncSrDraftFromGroup();
    render();
  };

  window.__stepSrField = function(fieldName, delta) {
    const cur = Number(state.srDraft[fieldName] || 0);
    const next = Math.max(0, Math.round((cur + delta) * 100) / 100);
    state.srDraft[fieldName] = next;
    const inp = document.getElementById('ma-sr-f-' + fieldName);
    if (inp) inp.value = String(next);
  };

  window.__setSrField = function(fieldName, val) {
    state.srDraft[fieldName] = val;
  };

  window.__applySrProgression = function(fieldName, val) {
    state.srDraft[fieldName] = val;
    render();
  };

  window.__logSrRowNow = async function() {
    const sr = state.srState;
    if (!sr || !sr.groups || !sr.groups.length) return;
    const g = sr.groups[state.srGroupIdx] || sr.groups[0];
    state.srLogging = true;
    render();
    try {
      const clientTz = (Intl.DateTimeFormat().resolvedOptions().timeZone) || '';
      const r = await api('/api/session-runner/log', {
        method: 'POST',
        body: JSON.stringify({
          tableName: sr.tableName,
          groupValue: g.groupValue,
          values: state.srDraft,
          ...(clientTz ? { timeZone: clientTz } : {})
        })
      });
      try { if (tg && tg.HapticFeedback) tg.HapticFeedback.impactOccurred('medium'); } catch (e) {}
      if (r && r.state) {
        state.srState = r.state;
        const newIdx = (r.state.groups || []).findIndex(x => x.groupValue.toLowerCase() === g.groupValue.toLowerCase());
        state.srGroupIdx = newIdx >= 0 ? newIdx : 0;
        syncSrDraftFromGroup();
      }
      state.srNotice = '✅ Logged ' + g.groupValue + '!';
      startSessionTimer((r && r.timerSeconds) || sr.timerSeconds || 90);
    } catch (e) {
      state.srNotice = '⚠️ ' + (e.message || 'Could not log row');
    } finally {
      state.srLogging = false;
      render();
    }
  };

  // Today's planned slot of the routine linked to this table. Shows only what is stored: names, targets, cues, last values.
  function routineLastText(values) {
    return Object.keys(values || {}).map(function (k) { return k + ' ' + values[k]; }).join(' · ');
  }
  function renderRoutineSlotBanner(slot) {
    let out = '<div class="card" style="margin-bottom:10px;border-color:rgba(168,85,247,0.45)">' +
      '<div class="row-between"><span class="card-title">🔁 ' + esc(slot.title || 'Routine slot') + '</span>' +
      '<span class="badge badge-blue">' + esc(slot.routineName || 'Routine') + '</span></div>';
    if (slot.summary) out += '<div class="muted" style="font-size:12.5px;margin-top:6px">' + esc(slot.summary) + '</div>';
    const items = slot.items || [];
    if (items.length) {
      out += '<div style="margin-top:9px;display:flex;flex-direction:column;gap:7px">';
      for (const it of items) {
        out += '<div style="background:#0f172a;border:1px solid var(--border);border-radius:10px;padding:7px 10px;font-size:12.5px">' +
          '<div><b>' + esc(it.name) + '</b>' +
            (it.target ? ' · target <b>' + esc(it.target) + '</b>' : '') +
            (it.startValue ? ' · start ' + esc(it.startValue) : '') + '</div>' +
          (it.cue ? '<div class="muted" style="font-size:11.5px;margin-top:3px">' + esc(it.cue) + '</div>' : '') +
          (it.last && it.last.values ? '<div class="muted" style="font-size:11.5px;margin-top:3px">Last ' + esc(it.last.at || '') + ': ' + esc(routineLastText(it.last.values)) + '</div>' : '') +
        '</div>';
      }
      out += '</div>';
    }
    return out + '</div>';
  }

  function renderSessionView() {
    const sr = state.srState;
    let html = '<div class="top">' +
      '<button class="btn-ghost" type="button" onclick="__goPicker()">← Home</button>' +
      '<div style="text-align:right"><div class="brand" style="font-size:15px">▶ Live Session Runner</div>' +
      '<div class="sub">Zero-typing tap steppers · Ghost history · Rest timer</div></div>' +
    '</div>';

    if (state.srLoading) {
      html += '<div class="center">Loading session workspace…</div>';
      appEl.innerHTML = html;
      return;
    }
    if (!sr || !sr.eligible) {
      html += '<div class="card"><div class="muted">No grouped activity table found yet. Create any table with a text item column and numeric metrics to run live sessions.</div></div>';
      appEl.innerHTML = html;
      return;
    }

    if (state.srTables && state.srTables.length > 1) {
      html += '<div class="chips" style="margin-bottom:10px">';
      for (const tb of state.srTables) {
        const active = tb.name.toLowerCase() === sr.tableName.toLowerCase();
        html += '<button class="' + (active ? 'btn' : 'chip') + '" type="button" onclick="__openSessionView(' + JSON.stringify(tb.name).replace(/"/g, '&quot;') + ')">' + esc(tb.name) + '</button>';
      }
      html += '</div>';
    }

    if (sr.routineSlot) {
      html += renderRoutineSlotBanner(sr.routineSlot);
    }

    if (state.srTimerLeft > 0) {
      const mm = Math.floor(state.srTimerLeft / 60);
      const ss = String(state.srTimerLeft % 60).padStart(2, '0');
      const pct = state.srTimerTotal > 0 ? Math.round((state.srTimerLeft / state.srTimerTotal) * 100) : 0;
      html += '<div class="card" style="margin-bottom:10px;border-color:var(--accent)">' +
        '<div class="row-between"><b id="ma-sr-timer-text" style="color:var(--accent)">⏱ Rest Timer: ' + mm + ':' + ss + '</b>' +
        '<div style="display:flex;gap:5px">' +
          '<button class="btn-ghost" type="button" onclick="__setSrTimer(60)">60s</button>' +
          '<button class="btn-ghost" type="button" onclick="__setSrTimer(90)">90s</button>' +
          '<button class="btn-ghost" type="button" onclick="__setSrTimer(120)">2m</button>' +
          '<button class="btn-ghost" type="button" onclick="__setSrTimer(0)">Skip</button>' +
        '</div></div>' +
        '<div class="track" style="margin-top:8px"><div id="ma-sr-timer-fill" class="fill" style="width:' + pct + '%;background:var(--accent)"></div></div>' +
      '</div>';
    }

    if (state.srNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:rgba(34,197,94,0.4);font-size:13px">' + esc(state.srNotice) + '</div>';
    }

    // Group picker pills + quick add
    html += '<div class="card" style="margin-bottom:10px">' +
      '<div class="muted" style="font-size:11.5px;margin-bottom:6px">Choose ' + esc((sr.groupField && sr.groupField.label) || 'Item') + ':</div>' +
      '<div class="chips" style="max-height:118px;overflow-y:auto;margin-bottom:8px">';
    (sr.groups || []).forEach((g, idx) => {
      const sel = idx === state.srGroupIdx;
      const doneCnt = (g.todayRows && g.todayRows.length) || 0;
      html += '<button class="' + (sel ? 'btn' : 'chip') + '" type="button" onclick="__pickSrGroup(' + idx + ')">' +
        esc(g.groupValue) + (doneCnt > 0 ? (' (' + doneCnt + '✓)') : '') + '</button>';
    });
    html += '</div>' +
      '<div style="display:flex;gap:6px">' +
        '<input id="ma-sr-new-group" type="text" placeholder="+ New ' + esc((sr.groupField && sr.groupField.label) || 'item') + ' name…" style="flex:1;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:7px 10px;font-size:12.5px">' +
        '<button class="btn-ghost" type="button" onclick="__startNewSrGroup()">Add</button>' +
      '</div></div>';

    const g = (sr.groups || [])[state.srGroupIdx];
    if (g) {
      html += '<div class="card" style="margin-bottom:10px;border-color:rgba(56,189,248,0.4)">' +
        '<div class="row-between"><span class="card-title">' + esc(g.groupValue) + '</span>' +
        (g.lastSessionDate ? ('<span class="muted" style="font-size:11.5px">Last: ' + esc(g.lastSessionDate) + '</span>') : '<span class="badge badge-blue">New</span>') +
        '</div>';

      if (g.progressionHint && g.progressionHint.ready) {
        html += '<div style="margin-top:8px;padding:7px 10px;border-radius:10px;background:rgba(34,197,94,0.16);border:1px solid rgba(34,197,94,0.45);display:flex;justify-content:space-between;align-items:center;gap:8px">' +
          '<span style="font-size:12px;color:#86efac;font-weight:600">🚀 ' + esc(g.progressionHint.badge) + '</span>' +
          (g.progressionHint.suggestedField ? ('<button class="btn-ghost" type="button" onclick="__applySrProgression(' + JSON.stringify(g.progressionHint.suggestedField).replace(/"/g, '&quot;') + ',' + Number(g.progressionHint.suggestedValue) + ')">Apply</button>') : '') +
        '</div>';
      }

      if (g.ghostRows && g.ghostRows.length) {
        const ghostParts = g.ghostRows.map((gr, gi) => {
          const vals = (sr.numericFields || []).filter(f => !f.isSequence && gr[f.name] != null).map(f => gr[f.name] + (f.unit ? f.unit : '')).join(' × ');
          return '#' + (gi + 1) + ' ' + vals;
        }).join('  ·  ');
        html += '<div class="muted" style="font-size:12px;margin-top:7px">👻 Previous session: <b>' + esc(ghostParts) + '</b></div>';
      }

      // Steppers for each numeric field
      html += '<div style="margin-top:12px;display:flex;flex-direction:column;gap:10px">';
      for (const nf of (sr.numericFields || [])) {
        const curVal = state.srDraft[nf.name] != null ? state.srDraft[nf.name] : 0;
        const step = Number(nf.stepSize || 1);
        html += '<div class="row-between" style="background:#0f172a;padding:8px 11px;border-radius:11px;border:1px solid var(--border)">' +
          '<div><div style="font-weight:600;font-size:13px">' + esc(nf.label) + (nf.unit ? (' <span class="muted">(' + esc(nf.unit) + ')</span>') : '') + '</div></div>' +
          '<div style="display:flex;align-items:center;gap:7px">' +
            '<button class="pill" type="button" style="font-size:16px;padding:5px 12px" onclick="__stepSrField(' + JSON.stringify(nf.name).replace(/"/g, '&quot;') + ',' + (-step) + ')">−</button>' +
            '<input id="ma-sr-f-' + esc(nf.name) + '" type="number" step="any" value="' + esc(curVal) + '" onchange="__setSrField(' + JSON.stringify(nf.name).replace(/"/g, '&quot;') + ', Number(this.value))" style="width:68px;text-align:center;background:transparent;border:none;color:var(--text);font-size:17px;font-weight:700">' +
            '<button class="pill" type="button" style="font-size:16px;padding:5px 12px" onclick="__stepSrField(' + JSON.stringify(nf.name).replace(/"/g, '&quot;') + ',' + step + ')">+</button>' +
          '</div>' +
        '</div>';
      }
      html += '</div>';

      const nextRowNum = ((g.todayRows && g.todayRows.length) || 0) + 1;
      html += '<button class="btn" type="button" style="width:100%;margin-top:12px;padding:12px;font-size:15px" ' + (state.srLogging ? 'disabled' : '') + ' onclick="__logSrRowNow()">' +
        (state.srLogging ? 'Saving…' : ('✅ Log #' + nextRowNum + ' Now')) +
      '</button>';

      if (g.todayRows && g.todayRows.length) {
        html += '<div style="margin-top:12px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.08)">' +
          '<div class="muted" style="font-size:11.5px;margin-bottom:5px">Logged today (' + g.todayRows.length + '):</div>';
        g.todayRows.forEach((tr, ti) => {
          const summary = (sr.numericFields || []).filter(f => !f.isSequence && tr.values[f.name] != null).map(f => f.label + ': ' + tr.values[f.name] + (f.unit ? ' ' + f.unit : '')).join(' · ');
          html += '<div style="font-size:12.5px;padding:3px 0">✓ <b>#' + (ti + 1) + '</b> — ' + esc(summary) + '</div>';
        });
        html += '</div>';
      }
      html += '</div>';
    }

    appEl.innerHTML = html;
  }

  window.__openInsightsView = async function(tab) {
    state.viewMode = 'insights';
    state.insTab = tab || state.insTab || 'etas';
    state.insLoading = true;
    state.insNotice = '';
    render();
    try {
      const [ins, vals, care, sf] = await Promise.all([
        api('/api/insights').catch(() => ({})),
        api('/api/valuations').catch(() => ({ bindings: [] })),
        api('/api/family-care').catch(() => null),
        api('/api/sinking-fund').catch(() => null)
      ]);
      state.insForecasts = ins.forecasts || [];
      state.insCorrelations = ins.correlations || [];
      state.insUpcoming = ins.upcomingDates || [];
      state.valBindings = vals.bindings || [];
      state.careStatus = care;
      state.sinkingFund = sf;
    } catch (e) {
      state.insNotice = e.message || 'Unable to load insights';
    } finally {
      state.insLoading = false;
      render();
    }
  };

  window.__sendDigestNow = async function(kind) {
    state.insNotice = 'Rendering & sending visual card to Telegram…';
    render();
    try {
      await api(kind === 'weekly' ? '/api/digests/weekly' : '/api/digests/eod', { method: 'POST', body: '{}' });
      state.insNotice = '✅ Delivered visual card to your Telegram chat!';
    } catch (e) {
      state.insNotice = '⚠️ ' + (e.message || 'Failed to send digest');
    }
    render();
  };

  window.__refreshValuationsNow = async function() {
    state.insNotice = 'Fetching safe public quotes & computing accruals…';
    render();
    try {
      const r = await api('/api/valuations/refresh', { method: 'POST', body: '{}' });
      const vals = await api('/api/valuations').catch(() => ({ bindings: state.valBindings }));
      state.valBindings = vals.bindings || [];
      state.insNotice = '✅ Updated ' + (r.updated || 0) + ' holding(s) · Total: ' + fmt(r.totalPortfolioValue || 0);
    } catch (e) {
      state.insNotice = '⚠️ ' + (e.message || 'Refresh failed');
    }
    render();
  };

  window.__addValuationBinding = async function() {
    const tbl = (document.getElementById('ma-val-table') || {}).value || '';
    const lbl = (document.getElementById('ma-val-label') || {}).value || '';
    const mode = (document.getElementById('ma-val-mode') || {}).value || 'metal_gram_inr';
    const code = (document.getElementById('ma-val-code') || {}).value || '';
    const qty = Number((document.getElementById('ma-val-qty') || {}).value || 1);
    const prinRaw = (document.getElementById('ma-val-prin') || {}).value || '';
    const rateRaw = (document.getElementById('ma-val-rate') || {}).value || '';
    const startRaw = (document.getElementById('ma-val-start') || {}).value || '';
    if (!tbl.trim() || !lbl.trim()) {
      state.insNotice = 'Select a target table and enter an asset label.';
      render();
      return;
    }
    try {
      await api('/api/valuations', {
        method: 'POST',
        body: JSON.stringify({
          tableName: tbl.trim(),
          label: lbl.trim(),
          mode,
          ...(code.trim() ? { instrumentCode: code.trim() } : {}),
          quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
          ...(prinRaw ? { principal: Number(prinRaw) } : {}),
          ...(rateRaw ? { annualRatePct: Number(rateRaw) } : {}),
          ...(startRaw ? { startDate: startRaw.trim() } : {})
        })
      });
      const vals = await api('/api/valuations');
      state.valBindings = vals.bindings || [];
      state.insNotice = '✅ Saved safe valuation rule & calculated current value!';
    } catch (e) {
      state.insNotice = '⚠️ ' + (e.message || 'Could not save valuation rule');
    }
    render();
  };

  window.__deleteValuationBinding = async function(id) {
    try {
      await api('/api/valuations', { method: 'DELETE', body: JSON.stringify({ id }) });
      state.valBindings = state.valBindings.filter(b => b.id !== id);
      state.insNotice = 'Removed valuation rule.';
    } catch (e) {
      state.insNotice = '⚠️ ' + (e.message || 'Delete failed');
    }
    render();
  };

  window.__saveFamilyCareShare = async function() {
    const viewer = ((document.getElementById('ma-care-viewer') || {}).value || '').trim();
    const rel = ((document.getElementById('ma-care-rel') || {}).value || 'Family').trim();
    const checks = Array.from(document.querySelectorAll('.ma-care-tbl-chk:checked')).map(el => el.value);
    const alertBreach = Boolean((document.getElementById('ma-care-breach') || {}).checked);
    if (!viewer) {
      state.insNotice = 'Enter family member Vantage username or email.';
      render();
      return;
    }
    try {
      await api('/api/family-care', {
        method: 'POST',
        body: JSON.stringify({
          viewerUsername: viewer,
          relationLabel: rel,
          sharedTables: checks,
          alertOnGoalBreach: alertBreach
        })
      });
      state.careStatus = await api('/api/family-care');
      state.insNotice = '✅ Updated Family Care sharing with ' + viewer + '!';
    } catch (e) {
      state.insNotice = '⚠️ ' + (e.message || 'Could not save Family Care share');
    }
    render();
  };

  function renderInsightsView() {
    let html = '<div class="top">' +
      '<button class="btn-ghost" type="button" onclick="__goPicker()">← Home</button>' +
      '<div style="text-align:right"><div class="brand" style="font-size:15px">🔮 ETAs, Insights & Care</div>' +
      '<div class="sub">Pure-math forecasts · Correlations · Safe Wealth · Family</div></div>' +
    '</div>';

    html += '<div class="chips" style="margin-bottom:12px">' +
      '<button class="' + (state.insTab === 'etas' ? 'btn' : 'chip') + '" type="button" onclick="state.insTab=\\'etas\\';__openInsightsView(\\'etas\\')">🎯 ETAs & Correlations</button>' +
      '<button class="' + (state.insTab === 'runway' ? 'btn' : 'chip') + '" type="button" onclick="state.insTab=\\'runway\\';__openInsightsView(\\'runway\\')">🛡 Runway & Cashflow</button>' +
      '<button class="' + (state.insTab === 'wealth' ? 'btn' : 'chip') + '" type="button" onclick="state.insTab=\\'wealth\\';__openInsightsView(\\'wealth\\')">💰 Safe Valuations</button>' +
      '<button class="' + (state.insTab === 'care' ? 'btn' : 'chip') + '" type="button" onclick="state.insTab=\\'care\\';__openInsightsView(\\'care\\')">👨‍👩‍👦 Family Care</button>' +
    '</div>';

    if (state.insNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:var(--accent);font-size:12.5px">' + esc(state.insNotice) + '</div>';
    }
    if (state.insLoading) {
      html += '<div class="center">Analyzing workspace data…</div>';
      appEl.innerHTML = html;
      return;
    }

    if (state.insTab === 'etas') {
      html += '<div style="display:flex;gap:8px;margin-bottom:12px">' +
        '<button class="btn" type="button" style="flex:1" onclick="__sendDigestNow(\\'eod\\')">🌙 Send EOD Card</button>' +
        '<button class="btn-ghost" type="button" style="flex:1" onclick="__sendDigestNow(\\'weekly\\')">📊 Send Weekly Card</button>' +
      '</div>';

      html += '<div class="sec-title">🎯 Goal Trajectory & Projected Arrival (Exact ETA)</div>';
      if (!state.insForecasts.length) {
        html += '<div class="card"><div class="muted">Add numeric goals across multi-day tables to project exact completion dates.</div></div>';
      } else {
        for (const f of state.insForecasts.slice(0, 10)) {
          const u = f.unit ? (' ' + f.unit) : '';
          const tgt = (f.comparator === 'between' && f.targetHigh != null) ? (fmt(f.targetValue) + '–' + fmt(f.targetHigh) + u) : ((f.comparator === 'at-most' ? '≤ ' : '≥ ') + fmt(f.targetValue) + u);
          const eta = f.status === 'achieved' ? 'Achieved ✓' : (f.etaDate ? ('ETA ' + f.etaDate + ' (' + f.daysRemaining + 'd)') : (f.status === 'steady' ? 'Holding steady' : 'Adjust pace'));
          const badgeClass = (f.status === 'achieved' || f.status === 'on_track') ? 'badge' : 'badge badge-blue';
          html += '<div class="card" style="margin-bottom:8px">' +
            '<div class="row-between"><span class="card-title" style="font-size:13.5px">' + esc(f.label) + '</span><span class="' + badgeClass + '">' + esc(eta) + '</span></div>' +
            '<div class="muted" style="font-size:12.5px;margin-top:4px">Now <b>' + fmt(f.currentValue) + esc(u) + '</b> → Target <b>' + esc(tgt) + '</b> · Pace: ' + (f.velocityPerWeek > 0 ? '+' : '') + fmt(f.velocityPerWeek) + esc(u) + '/wk</div>' +
          '</div>';
        }
      }

      html += '<div class="sec-title" style="margin-top:14px">🧬 Cross-Table Root-Cause Discoveries</div>';
      if (!state.insCorrelations.length) {
        html += '<div class="card"><div class="muted">Need 7+ overlapping days across distinct tables to surface statistically significant lag correlations.</div></div>';
      } else {
        for (const c of state.insCorrelations) {
          html += '<div class="card" style="margin-bottom:8px;border-left:3px solid #a855f7">' +
            '<div style="font-size:12.5px;line-height:1.45">' + esc(c.summary) + '</div>' +
          '</div>';
        }
      }

      if (state.insUpcoming && state.insUpcoming.length) {
        html += '<div class="sec-title" style="margin-top:14px">📅 Automatic Date-Column Watchdog (Next 35d)</div>';
        for (const u of state.insUpcoming) {
          html += '<div class="card" style="margin-bottom:8px">' +
            '<div class="row-between"><b style="font-size:13px">' + esc(u.title) + '</b><span class="badge badge-blue">' + esc(u.targetDate) + ' (' + esc(u.daysAwayLabel) + ')</span></div>' +
            '<div class="muted" style="font-size:12px;margin-top:3px">' + esc(u.tableName) + ' · ' + esc(u.fieldLabel) + (u.details ? (' · ' + esc(u.details)) : '') + '</div>' +
          '</div>';
        }
      }
    } else if (state.insTab === 'runway') {
      const sf = state.sinkingFund || {};
      const inr = v => '₹' + Math.round(Number(v || 0)).toLocaleString('en-IN');
      const totalAssets = sf.consolidatedAssetTotal ?? sf.totalAssetValue ?? 0;
      const due90 = sf.dueNext90Days ?? 0;
      const due365 = sf.dueNext365Days ?? sf.totalUpcomingObligations ?? 0;
      const moRes = sf.recommendedMonthlySetAside ?? sf.monthlySinkingReserveNeeded ?? 0;
      const dayRes = sf.recommendedDailySetAside ?? sf.dailySinkingReserveNeeded ?? 0;
      html += '<div class="card" style="margin-bottom:10px;border-color:rgba(56,189,248,0.45)">' +
        '<div class="row-between"><div><div class="muted" style="font-size:11.5px">Consolidated Tracked Assets</div><div style="font-size:21px;font-weight:800">' + inr(totalAssets) + '</div></div>' +
        '<div style="text-align:right"><div class="muted" style="font-size:11.5px">Due Next 90d</div><div style="font-size:17px;font-weight:700;color:var(--accent)">' + inr(due90) + '</div></div></div>' +
        '<div style="display:flex;gap:12px;margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.08);font-size:12px">' +
          '<div>12m Obligations: <b>' + inr(due365) + '</b></div>' +
          '<div>Sinking Reserve: <b>' + inr(moRes) + '/mo</b> (' + inr(dayRes) + '/d)</div>' +
        '</div>' +
      '</div>';

      html += '<div class="card" style="margin-bottom:12px">' +
        '<div class="card-title" style="font-size:13.5px;margin-bottom:6px">⚡ Zero-Friction UPI / SMS Quick-Capture</div>' +
        '<div style="display:flex;gap:6px">' +
          '<input id="ma-upi-text" type="text" placeholder="Paste UPI/bank SMS or e.g. Paid Rs 240 to Chai Point" style="flex:1;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px;font-size:12.5px">' +
          '<button class="btn" type="button" onclick="__captureQuickTxn()">Log</button>' +
        '</div>' +
      '</div>';

      const obs = Array.isArray(sf.obligations || sf.upcomingObligations) ? (sf.obligations || sf.upcomingObligations) : [];
      html += '<div class="sec-title">📅 Upcoming Obligations & Sinking-Fund Pace (' + obs.length + ')</div>';
      if (!obs.length) {
        html += '<div class="card"><div class="muted">No upcoming renewal obligations detected in the next 12 months.</div></div>';
      } else {
        for (const o of obs) {
          const days = o.daysAway ?? o.daysRemaining ?? 0;
          const mo = o.requiredPerMonth ?? o.monthlyReserve ?? 0;
          const dy = o.requiredPerDay ?? o.dailyReserve ?? 0;
          html += '<div class="card" style="margin-bottom:8px">' +
            '<div class="row-between"><b style="font-size:13.5px">' + esc(o.title) + '</b><span class="badge badge-blue">' + esc(o.dueDate) + ' (' + Number(days) + 'd)</span></div>' +
            '<div style="font-size:12.5px;margin-top:4px">Due: <b>' + inr(o.amount) + '</b> · Set aside <b>' + inr(mo) + '/mo</b> (' + inr(dy) + '/day)</div>' +
          '</div>';
        }
      }

      const breakdowns = Array.isArray(sf.assetBreakdown) ? sf.assetBreakdown : [];
      if (breakdowns.length) {
        html += '<div class="sec-title" style="margin-top:12px">💼 Asset Table Breakdown</div>';
        for (const a of breakdowns) {
          html += '<div class="card" style="margin-bottom:7px"><div class="row-between"><span>' + esc(a.tableName) + '</span><b>' + inr(a.totalValue) + '</b></div></div>';
        }
      }
    } else if (state.insTab === 'wealth') {
      const totalVal = (state.valBindings || []).reduce((acc, b) => acc + Number(b.lastTotalValue || 0), 0);
      html += '<div class="card" style="margin-bottom:10px;border-color:rgba(34,197,94,0.4)">' +
        '<div class="row-between"><div><div class="muted" style="font-size:11.5px">Safe Read-Only Valuations Total</div><div style="font-size:22px;font-weight:800">' + fmt(totalVal) + '</div></div>' +
        '<button class="btn" type="button" onclick="__refreshValuationsNow()">🔄 Refresh Quotes</button></div>' +
        '<div class="muted" style="font-size:11.5px;margin-top:6px">🔒 Zero credentials or broker logins — uses public AMFI NAVs, spot metal rates & offline compound math.</div>' +
      '</div>';

      for (const b of (state.valBindings || [])) {
        html += '<div class="card" style="margin-bottom:8px">' +
          '<div class="row-between"><b style="font-size:13.5px">' + esc(b.label) + '</b>' +
          '<button class="btn-ghost" type="button" onclick="__deleteValuationBinding(' + JSON.stringify(b.id).replace(/"/g, '&quot;') + ')">✕</button></div>' +
          '<div style="font-size:14px;font-weight:700;margin-top:3px">' + fmt(b.lastTotalValue) + ' <span class="muted" style="font-weight:400;font-size:12px">(' + esc(b.tableName) + ' · ' + esc(b.mode) + (b.instrumentCode ? (' ' + esc(b.instrumentCode)) : '') + ')</span></div>' +
        '</div>';
      }

      const tblOpts = ((state.home && state.home.tables) || []).map(t => '<option value="' + esc(t.name) + '">' + esc(t.name) + '</option>').join('');
      html += '<div class="card" style="margin-top:10px">' +
        '<div class="card-title" style="font-size:13.5px;margin-bottom:8px">+ Add Safe Auto-Valuation Rule</div>' +
        '<select id="ma-val-table" style="width:100%;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px;margin-bottom:7px">' + tblOpts + '</select>' +
        '<input id="ma-val-label" type="text" placeholder="Label (e.g. 22K Gold Holdings, Nifty ETF, SBI FD)" style="width:100%;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px;margin-bottom:7px">' +
        '<select id="ma-val-mode" style="width:100%;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px;margin-bottom:7px">' +
          '<option value="metal_gram_inr">Gold / Silver per gram (INR — 24K / 22K / 18K / XAG)</option>' +
          '<option value="amfi_nav">Mutual Fund Public AMFI Scheme Code (5-6 digits)</option>' +
          '<option value="public_ticker">Public Stock / ETF Ticker (e.g. NIFTYBEES.NS)</option>' +
          '<option value="compound_accrual">Offline Compound Interest Accrual (FD / PF / Bond)</option>' +
        '</select>' +
        '<div style="display:flex;gap:6px;margin-bottom:7px">' +
          '<input id="ma-val-code" type="text" placeholder="Code (22K / 120503 / Ticker)" style="flex:1;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px">' +
          '<input id="ma-val-qty" type="number" step="any" value="1" placeholder="Grams / Units" style="width:110px;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px">' +
        '</div>' +
        '<div style="display:flex;gap:6px;margin-bottom:9px">' +
          '<input id="ma-val-prin" type="number" step="any" placeholder="Principal (optional / FD)" style="flex:1;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px">' +
          '<input id="ma-val-rate" type="number" step="any" placeholder="Rate % p.a." style="width:95px;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px">' +
          '<input id="ma-val-start" type="text" placeholder="YYYY-MM-DD" style="width:105px;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px">' +
        '</div>' +
        '<button class="btn" type="button" style="width:100%" onclick="__addValuationBinding()">✅ Save Safe Valuation</button>' +
      '</div>';
    } else {
      const cs = state.careStatus || { myTables: [], sharingWith: [], sharedWithMe: [] };
      html += '<div class="sec-title">👨‍👩‍👦 Family Summaries Shared With You</div>';
      if (!cs.sharedWithMe || !cs.sharedWithMe.length) {
        html += '<div class="card" style="margin-bottom:10px"><div class="muted">No family member has shared table summaries with you yet.</div></div>';
      } else {
        for (const s of cs.sharedWithMe) {
          html += '<div class="card" style="margin-bottom:10px;border-color:rgba(56,189,248,0.4)">' +
            '<div class="row-between"><span class="card-title">' + esc(s.ownerDisplayName) + '</span><span class="badge">' + esc(s.relationLabel || 'Family') + '</span></div>';
          const tbls = (s.sharedSnapshot && s.sharedSnapshot.tables) || [];
          for (const t of tbls) {
            const mStr = (t.metrics || []).slice(0, 4).map(m => esc(m.label) + ': <b>' + fmt(m.latestValue) + (m.unit ? ' ' + esc(m.unit) : '') + '</b>').join(' · ');
            html += '<div style="margin-top:7px;padding-top:7px;border-top:1px solid rgba(255,255,255,0.07);font-size:12.5px">' +
              '<div><b>' + esc(t.tableName) + '</b> <span class="muted">(' + esc(t.lastRecordedDate || '—') + ')</span></div>' +
              '<div style="margin-top:2px">' + (mStr || '<span class="muted">No numeric readings yet</span>') + '</div>' +
            '</div>';
          }
          html += '</div>';
        }
      }

      const existingOut = (cs.sharingWith && cs.sharingWith[0]) || null;
      const defaultViewer = existingOut ? existingOut.viewerUsername : ((state.locStatus && state.locStatus.sharingWith && state.locStatus.sharingWith[0] && state.locStatus.sharingWith[0].viewerUsername) || '');
      const defaultRel = existingOut ? existingOut.relationLabel : 'Mother';
      const selectedSet = new Set((existingOut && existingOut.sharedTables) || []);

      html += '<div class="card" style="margin-top:10px">' +
        '<div class="card-title" style="font-size:13.5px;margin-bottom:6px">🔒 Share Selected Read-Only Tables With Family</div>' +
        '<div class="muted" style="font-size:11.5px;margin-bottom:8px">Private tables stay 100% private unless checked below.</div>' +
        '<div style="display:flex;gap:6px;margin-bottom:8px">' +
          '<input id="ma-care-viewer" type="text" value="' + esc(defaultViewer) + '" placeholder="Family username or email" style="flex:1;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px">' +
          '<input id="ma-care-rel" type="text" value="' + esc(defaultRel) + '" placeholder="Relation" style="width:105px;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px">' +
        '</div>' +
        '<div style="max-height:150px;overflow-y:auto;padding:6px 8px;background:#0f172a;border-radius:9px;border:1px solid var(--border);margin-bottom:8px">';
      for (const tn of (cs.myTables || [])) {
        const chk = selectedSet.has(tn) ? 'checked' : '';
        html += '<label style="display:flex;gap:8px;align-items:center;padding:4px 0;font-size:12.5px;cursor:pointer">' +
          '<input class="ma-care-tbl-chk" type="checkbox" value="' + esc(tn) + '" ' + chk + '> <span>' + esc(tn) + '</span></label>';
      }
      html += '</div>' +
        '<label style="display:flex;gap:8px;align-items:center;font-size:12.5px;margin-bottom:10px;cursor:pointer">' +
          '<input id="ma-care-breach" type="checkbox" ' + (!existingOut || existingOut.alertOnGoalBreach ? 'checked' : '') + '>' +
          '<span>Send gentle care heads-up on out-of-range readings</span></label>' +
        '<button class="btn" type="button" style="width:100%" onclick="__saveFamilyCareShare()">✅ Save Family Care Sharing</button>' +
      '</div>';
    }

    appEl.innerHTML = html;
  }

  window.__captureQuickTxn = async function() {
    const el = document.getElementById('ma-upi-text');
    const txt = el ? el.value.trim() : '';
    if (!txt) return;
    state.insNotice = 'Capturing transaction…';
    render();
    try {
      const r = await api('/api/quick-capture', { method: 'POST', body: JSON.stringify({ text: txt }) });
      if (el) el.value = '';
      state.sinkingFund = await api('/api/sinking-fund').catch(() => state.sinkingFund);
      state.insNotice = '✅ Logged ₹' + r.amount + ' (' + r.counterparty + ') to ' + r.tableName + '!';
    } catch (e) {
      state.insNotice = '⚠️ ' + (e.message || 'Quick-capture failed');
    }
    render();
  };

  // --- Remaining-Target Solver View ---
  window.__openSolverView = async function(tbl) {
    state.viewMode = 'solver';
    state.solverLoading = true;
    state.solverNotice = '';
    render();
    try {
      const q = tbl ? ('?table=' + encodeURIComponent(tbl)) : '';
      state.solverData = await api('/api/solver' + q);
    } catch (e) {
      state.solverNotice = e.message || 'Unable to load solver';
    } finally {
      state.solverLoading = false;
      render();
    }
  };

  window.__execSolverOpt = async function(optionId, tableName) {
    state.solverNotice = 'Logging combination…';
    render();
    try {
      const r = await api('/api/solver/execute', {
        method: 'POST',
        body: JSON.stringify({ optionId, tableName })
      });
      state.solverData = r.updatedReport || await api('/api/solver');
      state.solverNotice = '✅ ' + (r.headline || 'Logged!');
    } catch (e) {
      state.solverNotice = '⚠️ ' + (e.message || 'Failed to log option');
    }
    render();
  };

  function renderSolverView() {
    const d = state.solverData || {};
    let html = '<div class="top">' +
      '<button class="btn-ghost" type="button" onclick="__goPicker()">← Home</button>' +
      '<div style="text-align:right"><div class="brand" style="font-size:15px">🧩 Remaining-Target Solver</div>' +
      '<div class="sub">₹0 AI cost · Pure math from your own logged staples</div></div>' +
    '</div>';
    if (state.solverNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:var(--green);font-size:12.5px">' + esc(state.solverNotice) + '</div>';
    }
    if (state.solverLoading) {
      appEl.innerHTML = html + '<div class="center">Solving exact combinations…</div>';
      return;
    }
    if (Array.isArray(d.availableGoalTables) && d.availableGoalTables.length > 1) {
      html += '<div class="chips" style="margin-bottom:10px">';
      for (const tn of d.availableGoalTables) {
        const tq = JSON.stringify(tn).replace(/"/g, '&quot;');
        html += '<button class="' + (tn === d.tableName ? 'btn' : 'chip') + '" type="button" onclick="__openSolverView(' + tq + ')">' + esc(tn) + '</button>';
      }
      html += '</div>';
    }
    if (!d.tableName) {
      appEl.innerHTML = html + '<div class="card"><div class="muted">No daily numeric goals configured yet.</div></div>';
      return;
    }
    html += '<div class="sec-title">📊 Remaining Today on ' + esc(d.tableName) + '</div><div class="grid" style="margin-bottom:12px">';
    for (const g of (d.gaps || [])) {
      const u = g.unit ? (' ' + g.unit) : '';
      const rem = g.remainingToFloor > 0
        ? ('Need +' + fmt(g.remainingToFloor) + u)
        : (g.headroomToCeiling != null ? (fmt(g.headroomToCeiling) + u + ' headroom') : 'Met ✓');
      html += '<div class="card"><div class="row-between"><b style="font-size:13px">' + esc(g.label) + '</b>' +
        '<span class="badge ' + (g.met ? '' : 'badge-blue') + '">' + esc(rem) + '</span></div>' +
        '<div class="muted" style="font-size:12px;margin-top:4px">Current: <b>' + fmt(g.actual) + esc(u) + '</b></div></div>';
    }
    html += '</div>';

    if (d.allAlreadyMet) {
      html += '<div class="card" style="border-color:rgba(34,197,94,0.45)"><b>🎉 All daily targets on ' + esc(d.tableName) + ' are met for today!</b></div>';
    } else if (Array.isArray(d.options) && d.options.length) {
      html += '<div class="sec-title">⚡ 1-Tap Exact Combinations</div>';
      for (const opt of d.options) {
        const oid = JSON.stringify(opt.optionId).replace(/"/g, '&quot;');
        const tn = JSON.stringify(d.tableName).replace(/"/g, '&quot;');
        html += '<div class="card" style="margin-bottom:9px">' +
          '<div style="font-weight:700;font-size:13.5px">' + esc(opt.title) + '</div>' +
          '<div class="muted" style="font-size:12px;margin:4px 0 8px">' + esc(opt.totalsLine || opt.fitSummary || '') + '</div>' +
          '<button class="btn" type="button" style="width:100%" onclick="__execSolverOpt(' + oid + ',' + tn + ')">✅ Log This Combination</button>' +
        '</div>';
      }
    } else {
      html += '<div class="card"><div class="muted">Log a few staple entries first so the solver has building blocks to combine.</div></div>';
    }
    appEl.innerHTML = html;
  }

  // --- 25-Minute Micro-Sprint Runner View ---
  let sprintTickTimer = null;
  function ensureSprintTicker() {
    if (sprintTickTimer) clearInterval(sprintTickTimer);
    sprintTickTimer = setInterval(() => {
      if (state.viewMode !== 'sprints') return;
      const sp = state.sprintData && (state.sprintData.activeSession || state.sprintData.activeSprint);
      if (!sp) return;
      const el = document.getElementById('ma-sprint-clock');
      if (!el) return;
      const endMs = new Date(sp.startedAt).getTime() + Number(sp.plannedMinutes || 25) * 60000;
      const remSec = Math.max(0, Math.floor((endMs - Date.now()) / 1000));
      const mm = String(Math.floor(remSec / 60)).padStart(2, '0');
      const ss = String(remSec % 60).padStart(2, '0');
      el.textContent = remSec > 0 ? (mm + ':' + ss) : '00:00 · Ready to Complete!';
    }, 1000);
  }

  window.__openSprintView = async function() {
    state.viewMode = 'sprints';
    state.sprintLoading = true;
    state.sprintNotice = '';
    render();
    try {
      state.sprintData = await api('/api/sprints');
      ensureSprintTicker();
    } catch (e) {
      state.sprintNotice = e.message || 'Unable to load sprints';
    } finally {
      state.sprintLoading = false;
      render();
    }
  };

  window.__startMicroSprint = async function(title, goalTitle, sourceTable, sourceEntryId, mins) {
    try {
      await api('/api/sprints/start', {
        method: 'POST',
        body: JSON.stringify({ sprintTitle: title, goalTitle, sourceTable, sourceEntryId, plannedMinutes: mins || 25 })
      });
      state.sprintData = await api('/api/sprints');
      state.sprintNotice = '⏱ 25-Minute Sprint live — focus on one small deliverable!';
      ensureSprintTicker();
    } catch (e) {
      state.sprintNotice = '⚠️ ' + (e.message || 'Could not start sprint');
    }
    render();
  };

  window.__startCustomSprint = function() {
    const el = document.getElementById('ma-custom-sprint');
    const title = el ? el.value.trim() : '';
    if (!title) return;
    void window.__startMicroSprint(title, '', '', null, 25);
  };

  window.__splitMicroSprint = async function(tableName, originalTitle, parentGoal) {
    try {
      await api('/api/sprints/split', {
        method: 'POST',
        body: JSON.stringify({ tableName, originalTitle, parentGoal })
      });
      state.sprintData = await api('/api/sprints');
      state.sprintNotice = '✂️ Created 10-minute starter step & started timer!';
      ensureSprintTicker();
    } catch (e) {
      state.sprintNotice = '⚠️ ' + (e.message || 'Split failed');
    }
    render();
  };

  window.__completeActiveSprint = async function(sprintId, sprintTitle) {
    try {
      await api('/api/sprints/complete', {
        method: 'POST',
        body: JSON.stringify({ sprintId, sprintTitle, markSourceDone: true })
      });
      state.sprintData = await api('/api/sprints');
      state.sprintNotice = '🎉 Completed sprint & updated action tracker!';
    } catch (e) {
      state.sprintNotice = '⚠️ ' + (e.message || 'Completion failed');
    }
    render();
  };

  function renderSprintView() {
    const d = state.sprintData || {};
    let html = '<div class="top">' +
      '<button class="btn-ghost" type="button" onclick="__goPicker()">← Home</button>' +
      '<div style="text-align:right"><div class="brand" style="font-size:15px">🚀 25m Anti-Stall Sprint</div>' +
      '<div class="sub">Weekly focus: ' + Number(d.weeklyCompletedMinutes || 0) + 'm · Streak: ' + Number(d.streakDays || 0) + 'd</div></div>' +
    '</div>';
    if (state.sprintNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:var(--accent);font-size:12.5px">' + esc(state.sprintNotice) + '</div>';
    }
    if (state.sprintLoading) {
      appEl.innerHTML = html + '<div class="center">Loading stalled goals…</div>';
      return;
    }
    const activeSp = d.activeSession || d.activeSprint;
    if (activeSp) {
      const sid = JSON.stringify(activeSp.id).replace(/"/g, '&quot;');
      const stitle = JSON.stringify(activeSp.sprintTitle).replace(/"/g, '&quot;');
      html += '<div class="card" style="margin-bottom:12px;border-color:rgba(34,197,94,0.55);text-align:center">' +
        '<div class="muted" style="font-size:11.5px;text-transform:uppercase;letter-spacing:0.06em">Active Micro-Sprint</div>' +
        '<div style="font-size:15px;font-weight:700;margin-top:4px">' + esc(activeSp.sprintTitle) + '</div>' +
        '<div id="ma-sprint-clock" style="font-size:34px;font-weight:800;margin:10px 0;font-variant-numeric:tabular-nums;color:var(--green)">25:00</div>' +
        '<button class="btn" type="button" style="width:100%" onclick="__completeActiveSprint(' + sid + ',' + stitle + ')">✅ Complete Sprint & Mark Done</button>' +
      '</div>';
    }

    html += '<div class="card" style="margin-bottom:12px">' +
      '<div style="display:flex;gap:6px">' +
        '<input id="ma-custom-sprint" type="text" placeholder="Start custom 25m sprint (e.g. Edit 60s Himalayan reel)" style="flex:1;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px;font-size:12.5px">' +
        '<button class="btn" type="button" onclick="__startCustomSprint()">▶ 25m</button>' +
      '</div>' +
    '</div>';

    const cands = Array.isArray(d.candidates || d.stalledCandidates) ? (d.candidates || d.stalledCandidates) : [];
    html += '<div class="sec-title">🎯 Stalled Goals & Open Actions (' + cands.length + ')</div>';
    for (const c of cands) {
      const t = JSON.stringify(c.title).replace(/"/g, '&quot;');
      const pg = JSON.stringify(c.parentGoal || '').replace(/"/g, '&quot;');
      const tb = JSON.stringify(c.tableName).replace(/"/g, '&quot;');
      const eid = JSON.stringify(c.entryId).replace(/"/g, '&quot;');
      html += '<div class="card" style="margin-bottom:9px">' +
        '<div class="row-between"><b style="font-size:13.5px">' + esc(c.title) + '</b><span class="badge badge-blue">' + Number(c.daysStalled) + 'd idle</span></div>' +
        '<div class="muted" style="font-size:12px;margin:3px 0 8px">' + esc(c.tableName) + (c.parentGoal ? (' · ' + esc(c.parentGoal)) : '') + '</div>' +
        '<div style="display:flex;gap:6px">' +
          '<button class="btn" type="button" style="flex:1" onclick="__startMicroSprint(' + t + ',' + pg + ',' + tb + ',' + eid + ',25)">▶ Start 25m</button>' +
          '<button class="btn-ghost" type="button" onclick="__splitMicroSprint(' + tb + ',' + t + ',' + pg + ')">✂️ 10m Starter</button>' +
        '</div>' +
      '</div>';
    }
    appEl.innerHTML = html;
  }

  // --- Himalayan 450 & Travel Journey + Google Maps + Google Photos View ---
  window.__openJourneysView = async function() {
    state.viewMode = 'journeys';
    state.jrnLoading = true;
    state.jrnNotice = '';
    render();
    try {
      state.jrnData = await api('/api/journeys');
    } catch (e) {
      state.jrnNotice = e.message || 'Unable to load journeys';
    } finally {
      state.jrnLoading = false;
      render();
    }
  };

  window.__createOrUpdateJourney = async function(existingId) {
    const title = ((document.getElementById('ma-jrn-title') || {}).value || '').trim();
    const assetName = ((document.getElementById('ma-jrn-asset') || {}).value || '').trim();
    const odoRaw = ((document.getElementById('ma-jrn-odo') || {}).value || '').trim();
    const albumUrl = ((document.getElementById('ma-jrn-album') || {}).value || '').trim();
    if (!title && !existingId) {
      state.jrnNotice = 'Enter a journey or ride title.';
      render();
      return;
    }
    state.jrnNotice = albumUrl ? 'Syncing journey & linking Google Photos shared album…' : 'Saving journey…';
    render();
    try {
      await api('/api/journeys', {
        method: 'POST',
        body: JSON.stringify({
          ...(existingId ? { id: existingId } : {}),
          title: title || 'Journey',
          ...(assetName ? { assetName } : {}),
          ...(odoRaw ? { startOdometerKm: Number(odoRaw) } : {}),
          ...(albumUrl ? { googlePhotosAlbumUrl: albumUrl } : {})
        })
      });
      state.jrnData = await api('/api/journeys');
      state.jrnNotice = '✅ Journey saved' + (albumUrl ? ' & Google Photos album linked!' : '!');
    } catch (e) {
      state.jrnNotice = '⚠️ ' + (e.message || 'Could not save journey');
    }
    render();
  };

  window.__addJourneyWaypoint = async function(journeyId) {
    const title = ((document.getElementById('ma-stop-title-' + journeyId) || {}).value || '').trim();
    const notes = ((document.getElementById('ma-stop-notes-' + journeyId) || {}).value || '').trim();
    const odoRaw = ((document.getElementById('ma-stop-odo-' + journeyId) || {}).value || '').trim();
    const photoInput = document.getElementById('ma-stop-photo-' + journeyId);
    state.jrnNotice = 'Capturing GPS / photo EXIF & pinning waypoint on Google Maps…';
    render();
    let coords = null;
    try { coords = await captureDeviceGps(false); } catch { /* fallback to EXIF or stored GPS */ }
    let photoBase64 = '';
    if (photoInput && photoInput.files && photoInput.files[0]) {
      photoBase64 = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(photoInput.files[0]);
      });
    }
    try {
      await api('/api/journeys/stop', {
        method: 'POST',
        body: JSON.stringify({
          journeyId,
          ...(title ? { title } : {}),
          ...(notes ? { notes } : {}),
          ...(odoRaw ? { odometerKm: Number(odoRaw) } : {}),
          ...(coords ? { latitude: coords.latitude, longitude: coords.longitude } : {}),
          ...(photoBase64 ? { photoBase64 } : {})
        })
      });
      state.jrnData = await api('/api/journeys');
      state.jrnNotice = '📍 Waypoint pinned to Google Maps route!';
    } catch (e) {
      state.jrnNotice = '⚠️ ' + (e.message || 'Could not add waypoint');
    }
    render();
  };

  window.__updateOdometerNow = async function(assetName) {
    const raw = prompt('Enter current odometer reading (km) for ' + assetName + ':');
    if (!raw) return;
    const km = Number(raw);
    if (!Number.isFinite(km) || km <= 0) return;
    try {
      await api('/api/journeys/odometer', {
        method: 'POST',
        body: JSON.stringify({ assetName, currentKm: km })
      });
      state.jrnData = await api('/api/journeys');
      state.jrnNotice = '🔧 Updated odometer to ' + km + ' km!';
    } catch (e) {
      state.jrnNotice = '⚠️ ' + (e.message || 'Update failed');
    }
    render();
  };

  function renderJourneysView() {
    const d = state.jrnData || { journeys: [], watchdogs: [] };
    const inp = 'background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px;font-size:12.5px;';
    let html = '<div class="top">' +
      '<button class="btn-ghost" type="button" onclick="__goPicker()">← Home</button>' +
      '<div style="text-align:right"><div class="brand" style="font-size:15px">🏍 Journey + Shoot Logbook</div>' +
      '<div class="sub">Interactive Google Maps · Google Photos Album · Odometer</div></div>' +
    '</div>';
    if (state.jrnNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:var(--accent);font-size:12.5px">' + esc(state.jrnNotice) + '</div>';
    }
    if (state.jrnLoading) {
      appEl.innerHTML = html + '<div class="center">Loading journeys & odometer watchdogs…</div>';
      return;
    }

    // Odometer Watchdogs
    if (Array.isArray(d.watchdogs) && d.watchdogs.length) {
      html += '<div class="sec-title">🔧 Odometer Maintenance Watchdogs</div>';
      for (const w of d.watchdogs) {
        const an = JSON.stringify(w.assetName).replace(/"/g, '&quot;');
        const badgeCls = w.status === 'ok' ? 'badge' : 'badge badge-blue';
        html += '<div class="card" style="margin-bottom:8px">' +
          '<div class="row-between"><b style="font-size:13px">' + esc(w.assetName) + ' · ' + esc(w.serviceLabel) + '</b>' +
          '<button class="btn-ghost" type="button" onclick="__updateOdometerNow(' + an + ')">Update km</button></div>' +
          '<div class="row-between" style="margin-top:5px;font-size:12.5px"><span>Current: <b>' + fmt(w.currentKm) + ' km</b> / Next: <b>' + fmt(w.nextDueKm) + ' km</b></span>' +
          '<span class="' + badgeCls + '">' + fmt(w.remainingKm) + ' km left</span></div>' +
        '</div>';
      }
    }

    // Start New Journey + Link Google Photos Album
    html += '<div class="card" style="margin:12px 0">' +
      '<div class="card-title" style="font-size:13.5px;margin-bottom:8px">+ Start Ride / Travel Shoot Logbook</div>' +
      '<input id="ma-jrn-title" type="text" placeholder="Title (e.g. Nandi Hills Sunrise Shoot)" style="width:100%;margin-bottom:7px;' + inp + '">' +
      '<div style="display:flex;gap:6px;margin-bottom:7px">' +
        '<input id="ma-jrn-asset" type="text" value="Royal Enfield Himalayan 450" placeholder="Vehicle / Gear" style="flex:1;' + inp + '">' +
        '<input id="ma-jrn-odo" type="number" step="any" placeholder="Start Odo (km)" style="width:120px;' + inp + '">' +
      '</div>' +
      '<input id="ma-jrn-album" type="url" placeholder="Google Photos Shared Album URL (https://photos.app.goo.gl/...)" style="width:100%;margin-bottom:8px;' + inp + '">' +
      '<button class="btn" type="button" style="width:100%" onclick="__createOrUpdateJourney()">🏍 Start Journey & Sync Google Photos</button>' +
    '</div>';

    const journeys = Array.isArray(d.journeys) ? d.journeys : [];
    for (const j of journeys) {
      const jid = esc(j.id);
      const jidJs = JSON.stringify(j.id).replace(/"/g, '&quot;');
      const stops = Array.isArray(j.stops) ? j.stops : [];
      const latestStopWithGps = stops.slice().reverse().find(s => s.googleMapsEmbedUrl);
      const media = Array.isArray(j.linkedMedia) ? j.linkedMedia : [];

      html += '<div class="card" style="margin-bottom:12px;border-color:rgba(56,189,248,0.4)">' +
        '<div class="row-between"><span class="card-title">' + esc(j.title) + '</span>' +
        '<span class="badge">' + stops.length + ' stops' + (j.distanceKm ? (' · ' + fmt(j.distanceKm) + ' km') : '') + '</span></div>' +
        (j.assetName ? ('<div class="muted" style="font-size:12px;margin-top:2px">' + esc(j.assetName) + '</div>') : '');

      // Interactive non-blind Google Maps embed + full multi-stop Google Maps Route button
      if (latestStopWithGps && latestStopWithGps.googleMapsEmbedUrl) {
        html += '<div style="margin-top:9px;border-radius:11px;overflow:hidden;border:1px solid var(--border)">' +
          '<iframe src="' + esc(latestStopWithGps.googleMapsEmbedUrl) + '" style="width:100%;height:185px;border:0" loading="lazy" referrerpolicy="no-referrer-when-downgrade"></iframe>' +
        '</div>';
      }
      html += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">' +
        (j.googleMapsRouteUrl ? ('<a class="btn" style="text-decoration:none;font-size:12px" target="_blank" rel="noopener" href="' + esc(j.googleMapsRouteUrl) + '">🗺 Open Full Route in Google Maps ↗</a>') : '') +
        (j.googlePhotosAlbumUrl ? ('<a class="btn-ghost" style="text-decoration:none;font-size:12px" target="_blank" rel="noopener" href="' + esc(j.googlePhotosAlbumUrl) + '">📸 Open Google Photos Album (' + media.length + ') ↗</a>') : '') +
      '</div>';

      // Google Photos synced visual thumbnail strip
      if (media.length > 0) {
        html += '<div style="display:flex;gap:6px;overflow-x:auto;margin-top:9px;padding-bottom:4px">';
        for (const m of media.slice(0, 12)) {
          html += '<a href="' + esc(j.googlePhotosAlbumUrl || m.url) + '" target="_blank" rel="noopener">' +
            '<img src="' + esc(m.thumbnailUrl || m.url) + '" alt="Shoot photo" style="width:72px;height:72px;object-fit:cover;border-radius:9px;border:1px solid var(--border)" loading="lazy">' +
          '</a>';
        }
        html += '</div>';
      }

      // Stops list
      for (const s of stops) {
        html += '<div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.08);font-size:12.5px">' +
          '<div class="row-between"><b>📍 ' + esc(s.title) + '</b>' +
          (s.googleMapsUrl ? ('<a href="' + esc(s.googleMapsUrl) + '" target="_blank" rel="noopener" style="color:var(--accent);font-size:11.5px">Maps Pin ↗</a>') : '') + '</div>' +
          (s.placeText ? ('<div class="muted" style="font-size:11.5px">' + esc(s.placeText) + '</div>') : '') +
          (s.notes ? ('<div style="margin-top:2px">' + esc(s.notes) + '</div>') : '') +
        '</div>';
      }

      // Add Waypoint + EXIF Photo Match
      html += '<div style="margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.1)">' +
        '<div style="display:flex;gap:6px;margin-bottom:6px">' +
          '<input id="ma-stop-title-' + jid + '" type="text" placeholder="Stop / Shot location" style="flex:1;' + inp + '">' +
          '<input id="ma-stop-odo-' + jid + '" type="number" step="any" placeholder="Odo km" style="width:92px;' + inp + '">' +
        '</div>' +
        '<input id="ma-stop-notes-' + jid + '" type="text" placeholder="Vlog / B-roll field note (e.g. Drone wide shot at ridge)" style="width:100%;margin-bottom:6px;' + inp + '">' +
        '<div style="display:flex;gap:6px;align-items:center">' +
          '<input id="ma-stop-photo-' + jid + '" type="file" accept="image/*" style="flex:1;font-size:11.5px;color:var(--muted)">' +
          '<button class="btn" type="button" onclick="__addJourneyWaypoint(' + jidJs + ')">📍 Pin Stop</button>' +
        '</div>' +
      '</div></div>';
    }
    appEl.innerHTML = html;
  }

  // --- Daily Mental Analysis & Wisdom Mentor View ---
  window.__openWisdomView = async function(refresh) {
    state.viewMode = 'wisdom';
    state.wisLoading = true;
    state.wisNotice = '';
    render();
    try {
      if (refresh) {
        const r = await api('/api/wisdom/refresh', { method: 'POST', body: '{}' });
        const full = await api('/api/wisdom');
        state.wisData = { today: r.today || full.today, history: full.history || [] };
      } else {
        state.wisData = await api('/api/wisdom');
      }
    } catch (e) {
      state.wisNotice = e.message || 'Unable to load daily wisdom';
    } finally {
      state.wisLoading = false;
      render();
    }
  };

  window.__sendWisdomFeedback = async function(id, fb) {
    const noteEl = document.getElementById('ma-wis-note');
    const userReflection = noteEl ? noteEl.value.trim() : '';
    try {
      await api('/api/wisdom/feedback', {
        method: 'POST',
        body: JSON.stringify({
          id,
          ...(fb ? { feedback: fb } : {}),
          ...(userReflection ? { userReflection } : {})
        })
      });
      state.wisData = await api('/api/wisdom');
      state.wisNotice = userReflection
        ? '🧠 Reflection saved — your mentor will build on this tomorrow.'
        : '✨ Feedback noted!';
    } catch (e) {
      state.wisNotice = '⚠️ ' + (e.message || 'Could not save reflection');
    }
    render();
  };

  function renderWisdomView() {
    const d = state.wisData || {};
    const w = d.today;
    let html = '<div class="top">' +
      '<button class="btn-ghost" type="button" onclick="__goPicker()">← Home</button>' +
      '<div style="text-align:right"><div class="brand" style="font-size:15px">🧠 Mind & Wisdom Mentor</div>' +
      '<div class="sub">Behavioural signals → Practical daily wisdom</div></div>' +
    '</div>';
    if (state.wisNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:var(--accent);font-size:12.5px">' + esc(state.wisNotice) + '</div>';
    }
    if (state.wisLoading) {
      appEl.innerHTML = html + '<div class="center">Reading behavioural patterns & reflecting…</div>';
      return;
    }
    if (!w) {
      appEl.innerHTML = html + '<div class="card"><div class="muted">No reflection generated yet.</div></div>';
      return;
    }
    const widJs = JSON.stringify(w.id).replace(/"/g, '&quot;');
    const sig = w.signals || {};
    html += '<div class="card" style="margin-bottom:12px;border-color:rgba(168,85,247,0.5)">' +
      '<div class="row-between"><span class="badge">' + esc(w.localDate) + '</span>' +
      '<button class="btn-ghost" type="button" onclick="__openWisdomView(true)">🔄 Fresh Lens</button></div>' +
      '<div style="font-size:16px;font-weight:800;margin-top:8px">' + esc(w.theme) + '</div>' +
      '<div class="muted" style="font-size:11.5px;margin-top:4px">Anchor Tables Active (7d): <b>' + Number((sig.anchorTables && sig.anchorTables.length) || 0) + '</b> · Bounce-Back Events (14d): <b>' + Number(sig.bounceBackEvents14d || 0) + '</b></div>' +
      '<div style="margin-top:11px;font-size:13px;line-height:1.5"><b>🪞 What Your Actions Show:</b><br>' + esc(w.observation) + '</div>' +
      '<div style="margin-top:10px;font-size:13px;line-height:1.5"><b>🧭 Wisdom Principle:</b><br>' + esc(w.wisdomPrinciple) + '</div>' +
      '<div style="margin-top:10px;padding:10px;border-radius:10px;background:rgba(168,85,247,0.12);font-size:13px;line-height:1.45"><b>❓ Self-Inquiry Question:</b><br><i>' + esc(w.reflectionQuestion) + '</i></div>' +
      '<div style="margin-top:10px;font-size:13px;line-height:1.45"><b>🌱 15-Minute Micro-Experiment:</b><br>' + esc(w.microExperiment) + '</div>' +
      '<textarea id="ma-wis-note" rows="3" placeholder="Write 1–3 honest lines on today’s question…" style="width:100%;margin-top:10px;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:10px;padding:9px;font-size:12.5px">' + esc(w.userReflection || '') + '</textarea>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">' +
        '<button class="btn" type="button" onclick="__sendWisdomFeedback(' + widJs + ',\\'reflected\\')">💾 Save Reflection</button>' +
        '<button class="chip" type="button" onclick="__sendWisdomFeedback(' + widJs + ',\\'resonated\\')">🎯 Resonated</button>' +
        '<button class="chip" type="button" onclick="__sendWisdomFeedback(' + widJs + ',\\'practiced\\')">🌱 Practiced</button>' +
      '</div>' +
    '</div>';

    const hist = (d.history || []).filter(h => h.id !== w.id);
    if (hist.length) {
      html += '<div class="sec-title">📜 Wisdom Arc (' + hist.length + ')</div>';
      for (const h of hist.slice(0, 6)) {
        html += '<div class="card" style="margin-bottom:8px">' +
          '<div class="row-between"><b style="font-size:13px">' + esc(h.theme) + '</b><span class="muted" style="font-size:11.5px">' + esc(h.localDate) + '</span></div>' +
          '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(h.wisdomPrinciple) + '</div>' +
          (h.userReflection ? ('<div style="font-size:12px;margin-top:5px;color:#d8b4fe">✍️ "' + esc(h.userReflection) + '"</div>') : '') +
        '</div>';
      }
    }
    appEl.innerHTML = html;
  }

  // --- 3-6x/Day Qualitative Feelings Check-In & Activity Correlation Picture View ---
  window.__openPulseView = async function() {
    state.viewMode = 'pulse';
    state.plsLoading = true;
    state.plsNotice = '';
    render();
    try {
      state.plsData = await api('/api/pulse');
    } catch (e) {
      state.plsNotice = e.message || 'Unable to load feelings & activity picture';
    } finally {
      state.plsLoading = false;
      render();
    }
  };

  window.__setPulseFrequency = async function(cnt, enabled) {
    state.plsNotice = 'Updating daily check-in schedule…';
    render();
    try {
      await api('/api/pulse/schedule', {
        method: 'POST',
        body: JSON.stringify({ timesPerDay: cnt, enabled: enabled !== false })
      });
      state.plsData = await api('/api/pulse');
      state.plsNotice = enabled === false
        ? '⏸ Daily pulse check-ins paused.'
        : ('✅ Check-ins active ' + cnt + 'x/day (' + ((state.plsData.schedule && state.plsData.schedule.timesOfDay) || []).join(', ') + ')!');
    } catch (e) {
      state.plsNotice = '⚠️ ' + (e.message || 'Could not update schedule');
    }
    render();
  };

  window.__logQuickPulse = async function(stateLabel, intensity) {
    const ctxEl = document.getElementById('ma-pls-ctx');
    const contextText = ctxEl ? ctxEl.value.trim() : '';
    try {
      const r = await api('/api/pulse/log', {
        method: 'POST',
        body: JSON.stringify({
          stateLabel,
          intensity,
          ...(contextText ? { contextText } : {})
        })
      });
      if (ctxEl) ctxEl.value = '';
      state.plsData = await api('/api/pulse');
      state.plsNotice = '✅ Logged "' + stateLabel + '" (' + intensity + '/10)' +
        (r.autoLinkedActivities && r.autoLinkedActivities.length ? (' · Linked: ' + r.autoLinkedActivities.join(', ')) : '');
    } catch (e) {
      state.plsNotice = '⚠️ ' + (e.message || 'Failed to log state');
    }
    render();
  };

  function renderPulseView() {
    const d = state.plsData || {};
    const sched = d.schedule || { enabled: false, timesPerDay: 4, timesOfDay: [] };
    const sum = d.summary || {};
    let html = '<div class="top">' +
      '<button class="btn-ghost" type="button" onclick="__goPicker()">← Home</button>' +
      '<div style="text-align:right"><div class="brand" style="font-size:15px">💭 ' + esc(d.tableName || 'Feelings') + ' & Activity Picture</div>' +
      '<div class="sub">' + Number(sum.totalEntries || 0) + ' check-ins · ' + (sum.overallAvgIntensity != null ? ('Avg ' + sum.overallAvgIntensity + '/10') : 'Building baseline') + '</div></div>' +
    '</div>';

    if (state.plsNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:var(--accent);font-size:12.5px">' + esc(state.plsNotice) + '</div>';
    }
    if (state.plsLoading) {
      appEl.innerHTML = html + '<div class="center">Correlating feelings with activities…</div>';
      return;
    }

    // 1-Tap Check-In Box
    html += '<div class="card" style="margin-bottom:12px;border-color:rgba(168,85,247,0.45)">' +
      '<div class="card-title" style="font-size:13.5px;margin-bottom:6px">⚡ How are you feeling right now?</div>' +
      '<input id="ma-pls-ctx" type="text" placeholder="Optional trigger / context (e.g. post gym, deep work, traffic)…" style="width:100%;margin-bottom:8px;background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:9px;padding:8px;font-size:12.5px">' +
      '<div class="chips">' +
        '<button class="chip" type="button" onclick="__logQuickPulse(\\'Energized & sharp\\',8)">⚡ Energized · 8</button>' +
        '<button class="chip" type="button" onclick="__logQuickPulse(\\'Calm & focused\\',7)">😌 Calm & Focused · 7</button>' +
        '<button class="chip" type="button" onclick="__logQuickPulse(\\'Good & steady\\',7)">🙂 Good · 7</button>' +
        '<button class="chip" type="button" onclick="__logQuickPulse(\\'Neutral\\',5)">😐 Neutral · 5</button>' +
        '<button class="chip" type="button" onclick="__logQuickPulse(\\'Tired & drained\\',4)">😮‍💨 Tired · 4</button>' +
        '<button class="chip" type="button" onclick="__logQuickPulse(\\'Stressed / tense\\',7)">😤 Stressed · 7</button>' +
        '<button class="chip" type="button" onclick="__logQuickPulse(\\'Low / a little sad\\',4)">😔 Low · 4</button>' +
      '</div>' +
    '</div>';

    // 3-6x/Day Check-In Cadence Control
    html += '<div class="card" style="margin-bottom:12px">' +
      '<div class="row-between"><b style="font-size:13px">⏰ Daily Check-In Prompts (3–6x/day)</b>' +
      '<span class="badge ' + (sched.enabled ? '' : 'badge-blue') + '">' + (sched.enabled ? (sched.timesPerDay + 'x/day Active') : 'Paused') + '</span></div>' +
      '<div class="muted" style="font-size:11.5px;margin:4px 0 8px">Slots: ' + esc((sched.timesOfDay || []).join(' · ') || '09:30 · 13:45 · 17:45 · 21:30') + '</div>' +
      '<div class="chips">' +
        [3, 4, 5, 6].map(n =>
          '<button class="' + (sched.enabled && sched.timesPerDay === n ? 'btn' : 'chip') + '" type="button" onclick="__setPulseFrequency(' + n + ',true)">' + n + 'x / day</button>'
        ).join('') +
        (sched.enabled ? '<button class="btn-ghost" type="button" onclick="__setPulseFrequency(' + (sched.timesPerDay || 4) + ',false)">⏸ Pause</button>' : '') +
      '</div>' +
    '</div>';

    // The Picture So Far
    if (Array.isArray(d.pictureNarrative) && d.pictureNarrative.length) {
      html += '<div class="sec-title">🖼 The Picture So Far</div><div class="card" style="margin-bottom:12px;border-left:3px solid #a855f7">';
      for (const line of d.pictureNarrative) {
        html += '<div style="font-size:12.5px;line-height:1.45;margin-bottom:6px">• ' + esc(line) + '</div>';
      }
      html += '</div>';
    }

    // Intra-Day Rhythm
    html += '<div class="sec-title">🌤 Intra-Day Rhythm</div><div class="grid" style="margin-bottom:12px">';
    for (const w of (d.timeWindows || [])) {
      html += '<div class="card">' +
        '<div class="row-between"><b style="font-size:13px">' + esc(w.label) + '</b><span class="badge badge-blue">' + (w.avgIntensity != null ? (w.avgIntensity + '/10') : '—') + '</span></div>' +
        '<div style="font-size:12.5px;margin-top:4px">' + esc(w.dominantState || 'No check-ins yet') + '</div>' +
        (w.topLinkedActivity ? ('<div class="muted" style="font-size:11.5px;margin-top:2px">↳ ' + esc(w.topLinkedActivity) + '</div>') : '') +
      '</div>';
    }
    html += '</div>';

    // Cross-Activity Correlations
    const corrs = Array.isArray(d.activityCorrelations) ? d.activityCorrelations : [];
    html += '<div class="sec-title">🧬 Activity ↔ Feeling Correlations</div>';
    if (!corrs.length) {
      html += '<div class="card" style="margin-bottom:12px"><div class="muted">As 3+ days of 3–6x check-ins accumulate alongside your workouts, nutrition & sprints, exact lift/drop deltas appear here automatically.</div></div>';
    } else {
      for (const c of corrs) {
        const sign = c.delta >= 0 ? '+' : '';
        html += '<div class="card" style="margin-bottom:8px">' +
          '<div class="row-between"><b style="font-size:13px">' + esc(c.metricLabel) + '</b><span class="badge">' + sign + c.delta + ' / 10</span></div>' +
          '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(c.summary) + '</div>' +
        '</div>';
      }
    }

    // Recent Enriched Timeline
    const tl = Array.isArray(d.recentTimeline) ? d.recentTimeline : [];
    if (tl.length) {
      html += '<div class="sec-title" style="margin-top:12px">🕒 Recent Check-Ins & Coinciding Activities</div>';
      for (const item of tl.slice(0, 8)) {
        html += '<div class="card" style="margin-bottom:7px">' +
          '<div class="row-between"><b style="font-size:13px">' + esc(item.state) + (item.intensity != null ? (' · ' + item.intensity + '/10') : '') + '</b>' +
          '<span class="muted" style="font-size:11.5px">' + esc(item.onDate) + (item.atTime ? (' ' + esc(item.atTime)) : '') + '</span></div>' +
          (item.context ? ('<div style="font-size:12px;margin-top:3px">' + esc(item.context) + '</div>') : '') +
          (item.linkedActivities && item.linkedActivities.length ? ('<div class="muted" style="font-size:11.5px;margin-top:3px">🔗 Same window: ' + esc(item.linkedActivities.join(' · ')) + '</div>') : '') +
        '</div>';
      }
    }

    appEl.innerHTML = html;
  }

  function renderLocationView() {
    const st = state.locStatus || {};
    const myLoc = st.myLocation || null;
    const autoOn = !myLoc || myLoc.autoShareMiniapp !== false;
    const sharingWith = Array.isArray(st.sharingWith) ? st.sharingWith : [];
    const sharedWithMe = Array.isArray(st.sharedWithMe) ? st.sharedWithMe : [];
    const inpStyle = 'background:#0f172a;border:1px solid var(--border);color:var(--text);border-radius:10px;padding:8px 10px;font-size:13px;';

    let html = '<div class="top">' +
      '<div><div class="brand">📍 Family & Location</div><div class="sub">Auto-sync GPS & let trusted family ask where you are</div></div>' +
      '<button class="btn-ghost" type="button" onclick="__backToPicker()">← Back</button>' +
    '</div>';

    if (state.locNotice) {
      html += '<div class="card" style="margin-bottom:10px;border-color:rgba(56,189,248,0.55);padding:9px 12px;font-size:12.5px;color:#bae6fd">' + esc(state.locNotice) + '</div>';
    }

    html += '<div class="card" style="margin-bottom:12px">' +
      '<div class="row-between"><span class="card-title" style="font-size:14px">My Current Location</span>' +
      '<button class="btn" type="button" ' + (state.locSyncing ? 'disabled' : '') + ' onclick="__syncLocationNow()">' +
        (state.locSyncing ? 'Updating…' : '📍 Update GPS Now') +
      '</button></div>' +
      '<div style="font-size:13px;margin-top:8px;color:#e2e8f0">' +
        (myLoc && myLoc.placeText
          ? ('<b>' + esc(myLoc.placeText) + '</b><div class="muted" style="font-size:11.5px;margin-top:3px">Updated: ' + esc(myLoc.locationUpdatedAt ? new Date(myLoc.locationUpdatedAt).toLocaleString() : 'recently') + '</div>')
          : '<span class="muted">Not captured yet — tap <b>Update GPS Now</b> once to allow Location permission.</span>') +
      '</div>' +
      '<label style="display:flex;align-items:center;gap:8px;font-size:12.5px;margin-top:10px;padding-top:9px;border-top:1px solid rgba(255,255,255,0.08);cursor:pointer">' +
        '<input type="checkbox" ' + (autoOn ? 'checked' : '') + ' onchange="__toggleAutoShareMiniapp(this.checked)">' +
        '<span>Auto-update my location whenever I open this Mini App</span>' +
      '</label>' +
    '</div>';

    html += '<div class="card" style="margin-bottom:12px">' +
      '<div class="card-title" style="font-size:13.5px;margin-bottom:4px">👨‍👩‍👦 Allow Family / Trusted Contact to Ask Where I Am</div>' +
      '<div class="muted" style="font-size:12px;margin-bottom:8px">Once added, they can message Vantage e.g. "where is …?" and get your location in plain text.</div>' +
      '<input id="ma-loc-contact" type="text" placeholder="Their Vantage email or username" style="width:100%;margin-bottom:8px;' + inpStyle + '">' +
      '<div style="display:flex;gap:8px;margin-bottom:10px">' +
        '<input id="ma-loc-relation" type="text" placeholder="Relation (e.g. Mother)" style="flex:1;' + inpStyle + '">' +
        '<input id="ma-loc-alias" type="text" placeholder="They call me (e.g. Son / Name)" style="flex:1;' + inpStyle + '">' +
      '</div>' +
      '<button class="btn" type="button" style="width:100%" onclick="__addLocationRelationship()">✅ Allow Location Access</button>' +
    '</div>';

    html += '<div class="sec-title">🔒 People Who Can Ask Where I Am (' + sharingWith.length + ')</div>';
    if (!sharingWith.length) {
      html += '<div class="card" style="margin-bottom:12px"><span class="muted">Nobody has access yet. Add a family member above or tell Vantage in chat.</span></div>';
    } else {
      html += '<div class="grid" style="margin-bottom:12px">';
      for (const r of sharingWith) {
        const cid = JSON.stringify(r.viewerUsername).replace(/"/g, '&quot;');
        const rlbl = JSON.stringify(r.relationLabel).replace(/"/g, '&quot;');
        const rid = JSON.stringify(r.id).replace(/"/g, '&quot;');
        html += '<div class="card">' +
          '<div class="row-between"><span class="card-title" style="font-size:13.5px">' + esc(r.relationLabel) + ' · ' + esc(r.viewerUsername) + '</span>' +
          '<span class="badge ' + (r.canViewLocation ? '' : 'badge-blue') + '">' + (r.canViewLocation ? 'Allowed' : 'Paused') + '</span></div>' +
          (r.ownerAlias ? ('<div class="muted" style="font-size:11.5px;margin-top:3px">Knows you as: ' + esc(r.ownerDisplayName) + ' / ' + esc(r.ownerAlias) + '</div>') : '') +
          '<div style="display:flex;gap:6px;margin-top:8px">' +
            '<button class="btn-ghost" type="button" onclick="__toggleRelationshipAccess(' + cid + ',' + rlbl + ',' + (!r.canViewLocation) + ')">' + (r.canViewLocation ? '⏸ Pause' : '▶ Resume') + '</button>' +
            '<button class="btn-ghost" type="button" style="color:#fca5a5;border-color:rgba(248,113,113,0.35)" onclick="__revokeRelationship(' + rid + ')">🗑 Revoke</button>' +
          '</div>' +
        '</div>';
      }
      html += '</div>';
    }

    if (sharedWithMe.length) {
      html += '<div class="sec-title">📍 Family Sharing Location With You (' + sharedWithMe.length + ')</div><div class="grid">';
      for (const r of sharedWithMe) {
        const pname = JSON.stringify(r.ownerDisplayName || r.ownerUsername).replace(/"/g, '&quot;');
        html += '<div class="card">' +
          '<div class="row-between"><span class="card-title" style="font-size:13.5px">' + esc(r.ownerDisplayName || r.ownerUsername) + '</span>' +
          '<button class="btn-ghost" type="button" onclick="__checkSharedPersonNow(' + pname + ')">📍 Check Now</button></div>' +
          '<div style="font-size:12.5px;margin-top:6px">' + (r.latestPlaceText ? esc(r.latestPlaceText) : '<span class="muted">Waiting for first GPS update</span>') + '</div>' +
        '</div>';
      }
      html += '</div>';
    }

    appEl.innerHTML = html;
  }

  function render() {
    if (!state.home) return;
    formEl.hidden = ['align', 'reminders', 'location', 'solver', 'sprints', 'journeys', 'wisdom', 'pulse'].includes(state.viewMode);
    if (state.viewMode === 'align') renderAlignView();
    else if (state.viewMode === 'reminders') renderRemindersView();
    else if (state.viewMode === 'location') renderLocationView();
    else if (state.viewMode === 'pulse') renderPulseView();
    else if (state.viewMode === 'solver') renderSolverView();
    else if (state.viewMode === 'sprints') renderSprintView();
    else if (state.viewMode === 'journeys') renderJourneysView();
    else if (state.viewMode === 'wisdom') renderWisdomView();
    else if (state.viewMode === 'session') renderSessionView();
    else if (state.viewMode === 'insights') renderInsightsView();
    else if (state.viewMode === 'tracker') renderTrackerView();
    else if (state.viewMode === 'dashboard' || state.viewMode === 'dashboard_loading') renderDashboardView();
    else renderPicker();
    prependPendingBannerIfAny();
    prependScanOverlayIfAny();
  }

  async function handleTurnResponse(r, opts) {
    const skipPopup = Boolean(opts && opts.skipPopup);
    const cleanText = (r && (r.displayReply || r.reply)) ? String(r.displayReply || r.reply) : '';
    if (r && r.pending) {
      state.pendingBanner = cleanText || r.pending.summary || 'Confirm proposed change?';
    } else {
      state.pendingBanner = null;
    }
    if (r && r.previewId) {
      state.home = await api('/api/home');
      await window.__openPreview(r.previewId);
      return;
    }
    if (!skipPopup && tg && tg.showPopup && cleanText && !r.pending) {
      tg.showPopup({ title: 'Vantage', message: cleanText.slice(0, 240) });
    }
    await refreshHome();
  }

  async function refreshHome() {
    try {
      state.home = await api('/api/home');
      await loadToday();
      if (!state.selectedDay && state.home.localDate) {
        state.selectedDay = state.home.localDate;
      }
      dayInputEl.value = state.selectedDay || state.home.localDate || '';

      if (!state.initialRouted) {
        state.initialRouted = true;
        const qs = new URLSearchParams(window.location.search || '');
        const vMode = qs.get('view');
        const pId = qs.get('preview');
        const dName = qs.get('dashboard');
        const tName = qs.get('tracker');
        if (vMode === 'align') {
          await window.__openAlignView();
          return;
        }
        if (vMode === 'reminders') {
          await window.__openRemindersView();
          return;
        }
        if (vMode === 'location') {
          await window.__openLocationView(qs.get('autoping') === '1');
          return;
        }
        if (vMode === 'session') {
          await window.__openSessionView(tName || '');
          return;
        }
        if (vMode === 'insights') {
          await window.__openInsightsView(qs.get('tab') || 'etas');
          return;
        }
        if (vMode === 'solver') {
          await window.__openSolverView(tName || '');
          return;
        }
        if (vMode === 'sprints') {
          await window.__openSprintView();
          return;
        }
        if (vMode === 'journeys') {
          await window.__openJourneysView();
          return;
        }
        if (vMode === 'wisdom') {
          await window.__openWisdomView(false);
          return;
        }
        if (vMode === 'pulse' || vMode === 'feelings') {
          await window.__openPulseView();
          return;
        }
        if (vMode === 'scan') {
          state.scanOverlay = { mode: 'chooser' };
        }
        if (pId) {
          await window.__openPreview(pId);
          return;
        }
        if (dName) {
          const mv = (state.home.views || []).find(v => v.name.toLowerCase() === dName.toLowerCase());
          await window.__openDashboard(dName, mv ? mv.revision : 0, state.selectedDay);
          return;
        }
        if (tName) {
          await window.__openTracker(tName, 'charts');
          return;
        }
      }

      if (state.activeTracker) {
        state.activeTracker = (state.home.tables || []).find(x => x.name === state.activeTracker.name) || state.activeTracker;
        if (state.viewMode === 'tracker' && state.trackerTab === 'charts') {
          await window.__openTracker(state.activeTracker.name, 'charts');
          return;
        }
      }
      if (state.viewMode === 'dashboard' && state.activeDashboard && state.activeDashboard.source !== 'preview') {
        await window.__openDashboard(state.activeDashboard.name, state.activeDashboard.revision, state.selectedDay);
        return;
      }
      render();
      void syncDeviceLocationNow(false);
    } catch (e) {
      appEl.innerHTML = '<div class="center"><b>Account not linked yet</b><p class="muted">' + esc(e.message) + '</p></div>';
    }
  }

  formEl.addEventListener('submit', async function(ev) {
    ev.preventDefault();
    const txt = inputEl.value.trim();
    if (!txt) return;
    sendBtn.disabled = true;
    sendBtn.textContent = '…';
    try {
      const isDesignOrSystem = /\\b(create|design|build|compose|dashboard|chart|tracker|reminder|reminders|remind|where|location|relationship|undo|yes|no)\\b/i.test(txt);
      const prefix = (state.viewMode === 'tracker' && state.activeTracker && !isDesignOrSystem && !txt.toLowerCase().includes(state.activeTracker.name.toLowerCase()))
        ? ('In ' + state.activeTracker.name + ': ' + txt)
        : txt;
      inputEl.value = '';
      const r = await apiStreamTurn(prefix);
      await handleTurnResponse(r, { skipPopup: true });
    } catch (e) {
      alert(e.message || 'Failed to log');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Log';
    }
  });

  refreshHome();
})();
</script>
</body>
</html>`;

export function startTelegramMiniAppServer({
  port = 4181,
  botToken,
  vantageLocalUrl,
  vantagePublicUrl,
  getLinkedUser,
  defaultTz = 'Asia/Kolkata',
  analyzePhotoFn = null,
  analyzeCodeFn = null
}) {
  async function readJsonBody(req, maxBytes = 32_768) {
    const chunks = [];
    let len = 0;
    for await (const c of req) {
      len += c.length;
      if (len > maxBytes) throw new Error('Payload too large');
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? JSON.parse(raw) : {};
  }

  const server = createServer(async (req, res) => {
    const sendJson = (code, obj) => {
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      });
      res.end(JSON.stringify(obj));
    };

    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '' || url.pathname === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      });
      res.end(req.method === 'HEAD' ? undefined : MINI_APP_HTML);
      return;
    }

    // Verify Telegram WebApp initData HMAC-SHA256 on every API request
    const rawInitData = String(req.headers['x-tg-init-data'] || '');
    const tgUser = verifyTelegramWebAppInitData(rawInitData, botToken);
    if (!tgUser) {
      return sendJson(401, { error: 'Open this Mini App from inside Telegram (@Vantage360bot) for automatic zero-login sign-in.' });
    }
    const linked = getLinkedUser(tgUser.id);
    if (!linked || !linked.token) {
      return sendJson(403, { error: 'Pair your Telegram account first by sending /pair <6-digit-code> in the bot chat.' });
    }

    const tz = linked.timeZone || defaultTz;

    if (req.method === 'GET' && url.pathname === '/api/home') {
      const [snapRes, viewsRes, statusRes, presetsRes] = await Promise.all([
        fetch(`${vantageLocalUrl}/api/v1/devices/snapshot?zone=${encodeURIComponent(tz)}`, {
          headers: { authorization: `Bearer ${linked.token}` },
          signal: AbortSignal.timeout(15_000)
        }),
        fetch(`${vantageLocalUrl}/api/adaptive/views`, {
          headers: { authorization: `Bearer ${linked.token}` },
          signal: AbortSignal.timeout(15_000)
        }).catch(() => null),
        fetch(`${vantageLocalUrl}/api/v1/targets/status?zone=${encodeURIComponent(tz)}`, {
          headers: { authorization: `Bearer ${linked.token}` },
          signal: AbortSignal.timeout(10_000)
        }).catch(() => null),
        fetch(`${vantageLocalUrl}/api/v1/quick-presets`, {
          headers: { authorization: `Bearer ${linked.token}` },
          signal: AbortSignal.timeout(8_000)
        }).catch(() => null)
      ]);
      const snap = snapRes.ok ? await snapRes.json().catch(() => ({})) : {};
      const viewsData = viewsRes && viewsRes.ok ? await viewsRes.json().catch(() => ({})) : {};
      const statusData = statusRes && statusRes.ok ? await statusRes.json().catch(() => ({})) : {};
      const presetsData = presetsRes && presetsRes.ok ? await presetsRes.json().catch(() => ({})) : {};
      return sendJson(200, {
        username: linked.username,
        workspace: linked.workspace,
        localDate: snap.localDate || localDateInZone(tz),
        tables: snap.tables || [],
        views: viewsData.views || [],
        driftSignals: statusData.driftSignals || [],
        quickPresets: presetsData.presets || []
      });
    }

    if (url.pathname === '/api/quick-presets') {
      const method = req.method || 'GET';
      const bodyObj = method === 'GET' ? null : await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/quick-presets${url.search}`, {
        method,
        headers: {
          authorization: `Bearer ${linked.token}`,
          ...(bodyObj ? { 'content-type': 'application/json' } : {}),
          origin: vantageLocalUrl
        },
        ...(bodyObj ? { body: JSON.stringify(bodyObj) } : {}),
        signal: AbortSignal.timeout(10_000)
      });
      const d = await r.json().catch(() => ({}));
      return sendJson(r.status, d);
    }

    if (req.method === 'POST' && url.pathname === '/api/quick-presets/execute') {
      const bodyObj = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/quick-presets/execute`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ timeZone: tz, ...bodyObj }),
        signal: AbortSignal.timeout(10_000)
      });
      const d = await r.json().catch(() => ({}));
      return sendJson(r.status, d);
    }

    if (req.method === 'GET' && url.pathname === '/api/session-runner') {
      const tbl = url.searchParams.get('table') || '';
      const r = await fetch(
        `${vantageLocalUrl}/api/v1/session-runner?zone=${encodeURIComponent(tz)}${tbl ? '&table=' + encodeURIComponent(tbl) : ''}`,
        { headers: { authorization: `Bearer ${linked.token}` }, signal: AbortSignal.timeout(10_000) }
      );
      const d = await r.json().catch(() => ({}));
      return sendJson(r.status, d);
    }

    if (req.method === 'POST' && url.pathname === '/api/session-runner/log') {
      const bodyObj = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/session-runner/log`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ timeZone: tz, ...bodyObj }),
        signal: AbortSignal.timeout(10_000)
      });
      const d = await r.json().catch(() => ({}));
      return sendJson(r.status, d);
    }

    if (req.method === 'GET' && url.pathname === '/api/insights') {
      const [fcR, crR, upR] = await Promise.all([
        fetch(`${vantageLocalUrl}/api/v1/forecasts?zone=${encodeURIComponent(tz)}`, {
          headers: { authorization: `Bearer ${linked.token}` },
          signal: AbortSignal.timeout(12_000)
        }).catch(() => null),
        fetch(`${vantageLocalUrl}/api/v1/insights/correlations?limit=6`, {
          headers: { authorization: `Bearer ${linked.token}` },
          signal: AbortSignal.timeout(12_000)
        }).catch(() => null),
        fetch(`${vantageLocalUrl}/api/v1/insights/upcoming-dates?days=35&zone=${encodeURIComponent(tz)}`, {
          headers: { authorization: `Bearer ${linked.token}` },
          signal: AbortSignal.timeout(10_000)
        }).catch(() => null)
      ]);
      const fc = fcR && fcR.ok ? await fcR.json().catch(() => ({})) : {};
      const cr = crR && crR.ok ? await crR.json().catch(() => ({})) : {};
      const up = upR && upR.ok ? await upR.json().catch(() => ({})) : {};
      return sendJson(200, {
        forecasts: fc.forecasts || [],
        dailyGoals: fc.dailyGoals || [],
        correlations: cr.correlations || [],
        upcomingDates: up.items || []
      });
    }

    if (req.method === 'POST' && (url.pathname === '/api/digests/eod' || url.pathname === '/api/digests/weekly')) {
      const ep = url.pathname === '/api/digests/weekly' ? '/api/v1/digests/weekly' : '/api/v1/digests/eod';
      const r = await fetch(`${vantageLocalUrl}${ep}?zone=${encodeURIComponent(tz)}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${linked.token}`, origin: vantageLocalUrl },
        signal: AbortSignal.timeout(15_000)
      });
      const d = await r.json().catch(() => ({}));
      return sendJson(r.status, d);
    }

    if (url.pathname === '/api/valuations' || url.pathname === '/api/valuations/refresh') {
      const method = req.method || 'GET';
      const bodyObj = method === 'GET' ? null : await readJsonBody(req).catch(() => ({}));
      const targetEp = url.pathname === '/api/valuations/refresh'
        ? `/api/v1/valuations/refresh?zone=${encodeURIComponent(tz)}`
        : '/api/v1/valuations';
      const r = await fetch(`${vantageLocalUrl}${targetEp}`, {
        method,
        headers: {
          authorization: `Bearer ${linked.token}`,
          ...(bodyObj ? { 'content-type': 'application/json' } : {}),
          origin: vantageLocalUrl
        },
        ...(bodyObj ? { body: JSON.stringify(bodyObj) } : {}),
        signal: AbortSignal.timeout(12_000)
      });
      const d = await r.json().catch(() => ({}));
      return sendJson(r.status, d);
    }

    if (url.pathname === '/api/family-care') {
      const method = req.method || 'GET';
      const bodyObj = method === 'GET' ? null : await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/family-care`, {
        method,
        headers: {
          authorization: `Bearer ${linked.token}`,
          ...(bodyObj ? { 'content-type': 'application/json' } : {}),
          origin: vantageLocalUrl
        },
        ...(bodyObj ? { body: JSON.stringify(bodyObj) } : {}),
        signal: AbortSignal.timeout(10_000)
      });
      const d = await r.json().catch(() => ({}));
      return sendJson(r.status, d);
    }

    if (req.method === 'GET' && url.pathname === '/api/today') {
      const r = await fetch(`${vantageLocalUrl}/api/v1/personal/today?timeZone=${encodeURIComponent(tz)}`, {
        headers: { authorization: `Bearer ${linked.token}` },
        signal: AbortSignal.timeout(15_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'POST' && url.pathname === '/api/quick-repeat') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/personal/quick-repeat`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({
          trackerName: String(body.trackerName || '').slice(0, 120),
          values: body.values && typeof body.values === 'object' && !Array.isArray(body.values) ? body.values : {},
          timeZone: tz
        }),
        signal: AbortSignal.timeout(15_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'GET' && url.pathname === '/api/targets/status') {
      const r = await fetch(`${vantageLocalUrl}/api/v1/targets/status?zone=${encodeURIComponent(tz)}`, {
        headers: { authorization: `Bearer ${linked.token}` },
        signal: AbortSignal.timeout(15_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'POST' && url.pathname === '/api/targets/evaluate') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/targets/evaluate`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({
          ...(body.objective ? { objective: String(body.objective).slice(0, 380) } : {}),
          ...(body.scopeTable ? { scopeTable: String(body.scopeTable).slice(0, 80) } : {}),
          zone: tz
        }),
        signal: AbortSignal.timeout(95_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'POST' && url.pathname === '/api/targets/apply') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/targets/apply`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({
          proposalId: body.proposalId,
          ...(Array.isArray(body.selectedIds) ? { selectedIds: body.selectedIds } : {}),
          ...(typeof body.applyProfileChanges === 'boolean' ? { applyProfileChanges: body.applyProfileChanges } : {})
        }),
        signal: AbortSignal.timeout(30_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (url.pathname === '/api/reminders') {
      if (req.method === 'GET') {
        const r = await fetch(`${vantageLocalUrl}/api/v1/notifications/settings`, {
          headers: { authorization: `Bearer ${linked.token}`, origin: vantageLocalUrl },
          signal: AbortSignal.timeout(12_000)
        });
        const data = await r.json().catch(() => ({}));
        return sendJson(r.status, data);
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const r = await fetch(`${vantageLocalUrl}/api/v1/notifications/reminders`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${linked.token}`,
            'content-type': 'application/json',
            origin: vantageLocalUrl
          },
          body: JSON.stringify({ ...body, timeZone: body.timeZone || tz }),
          signal: AbortSignal.timeout(12_000)
        });
        const data = await r.json().catch(() => ({}));
        return sendJson(r.status, data);
      }
      if (req.method === 'DELETE') {
        const body = await readJsonBody(req).catch(() => ({}));
        const r = await fetch(`${vantageLocalUrl}/api/v1/notifications/reminders`, {
          method: 'DELETE',
          headers: {
            authorization: `Bearer ${linked.token}`,
            'content-type': 'application/json',
            origin: vantageLocalUrl
          },
          body: JSON.stringify({ id: body.id }),
          signal: AbortSignal.timeout(12_000)
        });
        const data = await r.json().catch(() => ({}));
        return sendJson(r.status, data);
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/reminders/preferences') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/notifications/preferences`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ ...body, timeZone: body.timeZone || tz }),
        signal: AbortSignal.timeout(12_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'POST' && url.pathname === '/api/reminders/test') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/notifications/reminders/test`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ id: body.id }),
        signal: AbortSignal.timeout(12_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'POST' && url.pathname === '/api/reminders/sync-preview') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/notifications/sync-preview`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify(body.table ? { table: String(body.table) } : {}),
        signal: AbortSignal.timeout(15_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'GET' && url.pathname === '/api/location') {
      const r = await fetch(`${vantageLocalUrl}/api/v1/location/status`, {
        headers: { authorization: `Bearer ${linked.token}`, origin: vantageLocalUrl },
        signal: AbortSignal.timeout(12_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'POST' && url.pathname === '/api/location/update') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/location/update`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({
          latitude: Number(body.latitude),
          longitude: Number(body.longitude),
          ...(body.accuracyMeters != null ? { accuracyMeters: Number(body.accuracyMeters) } : {}),
          source: String(body.source || 'miniapp'),
          timeZone: String(body.timeZone || tz)
        }),
        signal: AbortSignal.timeout(15_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'POST' && url.pathname === '/api/location/preferences') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/location/preferences`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ autoShareMiniapp: Boolean(body.autoShareMiniapp) }),
        signal: AbortSignal.timeout(10_000)
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (url.pathname === '/api/location/relationships') {
      if (req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const r = await fetch(`${vantageLocalUrl}/api/v1/location/relationships`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${linked.token}`,
            'content-type': 'application/json',
            origin: vantageLocalUrl
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(12_000)
        });
        const data = await r.json().catch(() => ({}));
        return sendJson(r.status, data);
      }
      if (req.method === 'DELETE') {
        const body = await readJsonBody(req).catch(() => ({}));
        const r = await fetch(`${vantageLocalUrl}/api/v1/location/relationships`, {
          method: 'DELETE',
          headers: {
            authorization: `Bearer ${linked.token}`,
            'content-type': 'application/json',
            origin: vantageLocalUrl
          },
          body: JSON.stringify({ id: body.id }),
          signal: AbortSignal.timeout(12_000)
        });
        const data = await r.json().catch(() => ({}));
        return sendJson(r.status, data);
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/location/query') {
      const person = (url.searchParams.get('person') || '').trim();
      const r = await fetch(
        `${vantageLocalUrl}/api/v1/location/query${person ? `?person=${encodeURIComponent(person)}` : ''}`,
        {
          headers: { authorization: `Bearer ${linked.token}`, origin: vantageLocalUrl },
          signal: AbortSignal.timeout(15_000)
        }
      );
      const data = await r.json().catch(() => ({}));
      return sendJson(r.status, data);
    }

    if (req.method === 'POST' && url.pathname === '/api/scan-code') {
      if (!analyzeCodeFn) return sendJson(503, { error: 'Scanner unavailable' });
      const body = await readJsonBody(req).catch(() => ({}));
      const code = String(body.code || '').trim();
      if (!code) return sendJson(400, { error: 'Missing code' });
      const snapRes = await fetch(`${vantageLocalUrl}/api/v1/devices/snapshot?zone=${encodeURIComponent(tz)}`, {
        headers: { authorization: `Bearer ${linked.token}` },
        signal: AbortSignal.timeout(12_000)
      }).catch(() => null);
      const snap = snapRes && snapRes.ok ? await snapRes.json().catch(() => null) : null;
      const analyzed = await analyzeCodeFn(code, snap);
      return sendJson(200, { analyzed });
    }

    if (req.method === 'POST' && url.pathname === '/api/scan-image') {
      if (!analyzePhotoFn) return sendJson(503, { error: 'Vision scanner unavailable' });
      const body = await readJsonBody(req, 8 * 1024 * 1024).catch(() => ({}));
      const b64 = String(body.dataBase64 || '').trim();
      if (!b64) return sendJson(400, { error: 'Missing image data' });
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length || buf.length > 6 * 1024 * 1024) {
        return sendJson(400, { error: 'Image too large (max 6 MB)' });
      }
      const snapRes = await fetch(`${vantageLocalUrl}/api/v1/devices/snapshot?zone=${encodeURIComponent(tz)}`, {
        headers: { authorization: `Bearer ${linked.token}` },
        signal: AbortSignal.timeout(12_000)
      }).catch(() => null);
      const snap = snapRes && snapRes.ok ? await snapRes.json().catch(() => null) : null;
      const analyzed = await analyzePhotoFn(buf, String(body.caption || ''), snap, String(body.mimeType || 'image/jpeg'));
      return sendJson(200, { analyzed });
    }

    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      const name = (url.searchParams.get('name') || '').trim();
      const forceTable = url.searchParams.get('source') === 'table';
      if (!name) return sendJson(400, { error: 'Missing dashboard name' });
      const requestedDate = (url.searchParams.get('date') || '').trim();
      const localDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : localDateInZone(tz);

      let targetSpec = null;
      let resolvedName = name;
      let revision = 0;
      let status = 'auto';
      let source = 'auto-table';

      if (!forceTable) {
        const viewsRes = await fetch(
          `${vantageLocalUrl}/api/adaptive/views?detail=pageSpec`,
          {
            headers: { authorization: `Bearer ${linked.token}` },
            signal: AbortSignal.timeout(15_000)
          }
        );
        const vd = viewsRes.ok ? await viewsRes.json().catch(() => ({})) : {};
        const found = (vd.views || []).find(v => String(v.name || '').toLowerCase() === name.toLowerCase());
        if (found && found.pageSpec) {
          targetSpec = found.pageSpec;
          resolvedName = found.name;
          revision = found.revision;
          status = found.status;
          source = 'saved-view';
        }
      }

      if (!targetSpec) {
        const tblRes = await fetch(
          `${vantageLocalUrl}/api/v1/devices/table-page?name=${encodeURIComponent(name)}&date=${encodeURIComponent(localDate)}&zone=${encodeURIComponent(tz)}`,
          {
            headers: { authorization: `Bearer ${linked.token}` },
            signal: AbortSignal.timeout(15_000)
          }
        );
        const tblData = tblRes.ok ? await tblRes.json().catch(() => ({})) : {};
        if (tblRes.ok && tblData.pageSpec) {
          targetSpec = tblData.pageSpec;
          resolvedName = tblData.name || name;
          source = 'auto-table';
        }
      }

      if (!targetSpec) {
        return sendJson(404, { error: `Dashboard or tracker "${name}" not found` });
      }

      const dataRes = await fetch(`${vantageLocalUrl}/api/adaptive/data`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({
          pageSpec: targetSpec,
          day: { localDate, timeZone: tz }
        }),
        signal: AbortSignal.timeout(25_000)
      });
      const adaptiveData = await dataRes.json().catch(() => ({}));
      if (!dataRes.ok) {
        return sendJson(dataRes.status, { error: adaptiveData.error || 'Unable to execute dashboard queries' });
      }

      return sendJson(200, {
        name: resolvedName,
        revision,
        status,
        source,
        localDate,
        pageSpec: targetSpec,
        adaptiveData
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/preview') {
      const pid = (url.searchParams.get('id') || '').trim();
      pruneEphemeralPreviews();
      const rec = ephemeralPreviews.get(pid);
      if (!rec || rec.tgUserId !== String(tgUser.id)) {
        return sendJson(404, { error: 'Preview expired — ask Vantage in chat to draw it again.' });
      }
      const requestedDate = (url.searchParams.get('date') || '').trim();
      const localDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : localDateInZone(tz);
      const dataRes = await fetch(`${vantageLocalUrl}/api/adaptive/data`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({
          pageSpec: rec.pageSpec,
          day: { localDate, timeZone: tz }
        }),
        signal: AbortSignal.timeout(25_000)
      });
      const adaptiveData = await dataRes.json().catch(() => ({}));
      if (!dataRes.ok) {
        return sendJson(dataRes.status, { error: adaptiveData.error || 'Unable to execute preview queries' });
      }
      return sendJson(200, {
        name: rec.title,
        revision: 0,
        status: 'preview',
        source: 'preview',
        localDate,
        pageSpec: rec.pageSpec,
        adaptiveData
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/save-page') {
      const body = await readJsonBody(req).catch(() => ({}));
      if (!body.pageSpec) return sendJson(400, { error: 'Missing pageSpec' });
      try {
        const saved = await savePageSpecForUser(vantageLocalUrl, linked.token, body.name, body.pageSpec);
        return sendJson(200, saved);
      } catch (err) {
        return sendJson(400, { error: err instanceof Error ? err.message : 'Save failed' });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/launch') {
      const revRaw = url.searchParams.get('revision');
      const nextRaw = (url.searchParams.get('next') || '').trim();
      const rev = revRaw != null && revRaw !== '' ? Number(revRaw) : undefined;
      const r = await fetch(`${vantageLocalUrl}/api/v1/devices/launch-ticket`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify(Number.isInteger(rev) && rev >= 0 ? { revision: rev } : {}),
        signal: AbortSignal.timeout(10_000)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ticket) return sendJson(400, { error: data.error || 'Could not create launch ticket' });
      const nextQs = nextRaw && nextRaw.startsWith('/') ? `&next=${encodeURIComponent(nextRaw)}` : '';
      return sendJson(200, {
        launchUrl: `${vantagePublicUrl}/api/v1/devices/launch?ticket=${encodeURIComponent(data.ticket)}${nextQs}`
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/qr/approve') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/auth/qr/approve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (req.method === 'POST' && url.pathname === '/api/quick-structured') {
      const body = await readJsonBody(req, 256_000).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/connectors/quick-structured`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ ...body, timeZone: tz }),
        signal: AbortSignal.timeout(12_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (req.method === 'GET' && url.pathname === '/api/solver') {
      const tbl = (url.searchParams.get('table') || '').trim();
      const qs = `?zone=${encodeURIComponent(tz)}${tbl ? `&table=${encodeURIComponent(tbl)}` : ''}`;
      const r = await fetch(`${vantageLocalUrl}/api/v1/solver${qs}`, {
        headers: { authorization: `Bearer ${linked.token}`, origin: vantageLocalUrl },
        signal: AbortSignal.timeout(12_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (req.method === 'POST' && url.pathname === '/api/solver/execute') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/solver/execute`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ ...body, timeZone: tz }),
        signal: AbortSignal.timeout(12_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (url.pathname.startsWith('/api/sprints')) {
      const sub = url.pathname.slice('/api/sprints'.length);
      const r = await fetch(`${vantageLocalUrl}/api/v1/sprints${sub}?zone=${encodeURIComponent(tz)}`, {
        method: req.method,
        headers: {
          authorization: `Bearer ${linked.token}`,
          ...(req.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          origin: vantageLocalUrl
        },
        ...(req.method === 'POST' ? { body: JSON.stringify(await readJsonBody(req).catch(() => ({}))) } : {}),
        signal: AbortSignal.timeout(12_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (req.method === 'GET' && url.pathname === '/api/sinking-fund') {
      const r = await fetch(`${vantageLocalUrl}/api/v1/sinking-fund?zone=${encodeURIComponent(tz)}`, {
        headers: { authorization: `Bearer ${linked.token}`, origin: vantageLocalUrl },
        signal: AbortSignal.timeout(12_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (req.method === 'POST' && url.pathname === '/api/quick-capture') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await fetch(`${vantageLocalUrl}/api/v1/connectors/quick-capture`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ ...body, timeZone: tz }),
        signal: AbortSignal.timeout(12_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (url.pathname.startsWith('/api/journeys')) {
      const sub = url.pathname.slice('/api/journeys'.length);
      const maxB = sub === '/stop' ? 6 * 1024 * 1024 : 32_768;
      const r = await fetch(`${vantageLocalUrl}/api/v1/journeys${sub}`, {
        method: req.method,
        headers: {
          authorization: `Bearer ${linked.token}`,
          ...(req.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          origin: vantageLocalUrl
        },
        ...(req.method === 'POST' ? { body: JSON.stringify(await readJsonBody(req, maxB).catch(() => ({}))) } : {}),
        signal: AbortSignal.timeout(20_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (url.pathname.startsWith('/api/pulse')) {
      const sub = url.pathname.slice('/api/pulse'.length);
      const r = await fetch(`${vantageLocalUrl}/api/v1/pulse${sub}?zone=${encodeURIComponent(tz)}`, {
        method: req.method,
        headers: {
          authorization: `Bearer ${linked.token}`,
          ...(req.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          origin: vantageLocalUrl
        },
        ...(req.method === 'POST' ? { body: JSON.stringify(await readJsonBody(req).catch(() => ({}))) } : {}),
        signal: AbortSignal.timeout(15_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (url.pathname.startsWith('/api/wisdom')) {
      const sub = url.pathname.slice('/api/wisdom'.length);
      const r = await fetch(`${vantageLocalUrl}/api/v1/wisdom${sub}?zone=${encodeURIComponent(tz)}`, {
        method: req.method,
        headers: {
          authorization: `Bearer ${linked.token}`,
          ...(req.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          origin: vantageLocalUrl
        },
        ...(req.method === 'POST' ? { body: JSON.stringify(await readJsonBody(req).catch(() => ({}))) } : {}),
        signal: AbortSignal.timeout(25_000)
      });
      return sendJson(r.status, await r.json().catch(() => ({})));
    }

    if (req.method === 'POST' && url.pathname === '/api/turn') {
      const body = await readJsonBody(req).catch(() => ({}));
      const text = String(body.text || '').trim();
      if (!text) return sendJson(400, { error: 'Empty message' });

      if (body.stream) {
        const upstream = await fetch(`${vantageLocalUrl}/api/chat`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${linked.token}`,
            'content-type': 'application/json',
            origin: vantageLocalUrl
          },
          body: JSON.stringify({ message: text.slice(0, 3900), zone: tz, voice: false, stream: true }),
          signal: AbortSignal.timeout(110_000)
        });
        if (!upstream.ok || !upstream.body) {
          const errData = await upstream.json().catch(() => ({}));
          return sendJson(upstream.status, { error: errData.error || 'Turn failed' });
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no'
        });
        res.flushHeaders?.();
        const decoder = new TextDecoder();
        let buf = '';
        try {
          for await (const chunk of upstream.body) {
            buf += decoder.decode(chunk, { stream: true });
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line.startsWith('data:')) continue;
              const rawJson = line.slice(5).trim();
              if (!rawJson) continue;
              let ev;
              try { ev = JSON.parse(rawJson); } catch { continue; }
              if (ev.type === 'done' && ev.turn) {
                const data = ev.turn;
                const rawText = String(data.reply || data.spoken || '');
                let snap = null;
                if (/\|/.test(rawText)) {
                  const snapRes = await fetch(`${vantageLocalUrl}/api/v1/devices/snapshot?zone=${encodeURIComponent(tz)}`, {
                    headers: { authorization: `Bearer ${linked.token}` },
                    signal: AbortSignal.timeout(8_000)
                  }).catch(() => null);
                  if (snapRes?.ok) snap = await snapRes.json().catch(() => null);
                }
                const formatted = formatTelegramTurnOutput(rawText, snap, { includeGoalFooter: false });
                let previewId = '';
                if (data?.ui?.kind === 'page' && data?.ui?.pageSpec) {
                  previewId = registerEphemeralPagePreview(tgUser.id, data.ui.title || data.ui.pageSpec.title, data.ui.pageSpec);
                }
                const enrichedTurn = Object.assign({}, data, { displayReply: formatted.plain }, previewId ? { previewId } : {});
                res.write(`data: ${JSON.stringify({ type: 'done', turn: enrichedTurn })}\n\n`);
              } else {
                res.write(`data: ${JSON.stringify(ev)}\n\n`);
              }
            }
          }
        } finally {
          if (!res.writableEnded && !res.destroyed) res.end();
        }
        return;
      }

      const r = await fetch(`${vantageLocalUrl}/api/chat`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: vantageLocalUrl
        },
        body: JSON.stringify({ message: text.slice(0, 3900), zone: tz, voice: false }),
        signal: AbortSignal.timeout(90_000)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return sendJson(r.status, { error: data.error || 'Turn failed' });
      const rawText = String(data.reply || data.spoken || '');
      let snap = null;
      if (/\|/.test(rawText)) {
        const snapRes = await fetch(`${vantageLocalUrl}/api/v1/devices/snapshot?zone=${encodeURIComponent(tz)}`, {
          headers: { authorization: `Bearer ${linked.token}` },
          signal: AbortSignal.timeout(8_000)
        }).catch(() => null);
        if (snapRes?.ok) snap = await snapRes.json().catch(() => null);
      }
      const formatted = formatTelegramTurnOutput(rawText, snap, { includeGoalFooter: false });
      let previewId = '';
      if (data?.ui?.kind === 'page' && data?.ui?.pageSpec) {
        previewId = registerEphemeralPagePreview(tgUser.id, data.ui.title || data.ui.pageSpec.title, data.ui.pageSpec);
      }
      return sendJson(200, Object.assign({}, data, { displayReply: formatted.plain }, previewId ? { previewId } : {}));
    }

    sendJson(404, { error: 'Not found' });
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[vantage-telegram] Lightweight Zero-Login Mini App listening on http://127.0.0.1:${port}`);
  });
  return server;
}

// ---------------------------------------------------------------------------
// Daily brief delivery in Telegram. Pure: no network, and the ledger is passed in.
// Every name shown is stored data; this section knows buttons and keys, not subjects.
// ---------------------------------------------------------------------------

/** Telegram rejects any callback_data longer than this many bytes. */
export const BRIEF_CALLBACK_MAX_BYTES = 64;

/** Briefs already sent in this process are kept this long. A day is enough; two days is a margin. */
export const SENT_BRIEF_TTL_MS = 2 * 24 * 3600_000;

/** One key per chat, kind and local day. Several linked owners may share one chat. */
export function briefSendKey(chatId, kind, date) {
  return `${chatId}|${kind}|${date}`;
}

/** A ledger of briefs sent in this process. `sweep` drops keys older than the TTL, and runs on every delivery pass. */
export function createSentBriefLedger({ ttlMs = SENT_BRIEF_TTL_MS } = {}) {
  const sent = new Map(); // key -> sent at (ms)
  return {
    has: key => sent.has(key),
    mark: (key, now = Date.now()) => { sent.set(key, now); },
    sweep: (now = Date.now()) => {
      for (const [key, at] of sent) if (now - at > ttlMs) sent.delete(key);
    },
    get size() { return sent.size; }
  };
}

/**
 * Sends one brief to one chat, at most once per chat, kind and day.
 * A duplicate is not sent, but the owner's own record is still marked sent, so their schedule moves on.
 * Returns 'sent', 'duplicate' or 'failed'.
 */
export async function deliverBriefOnce({ ledger, chatId, kind, date, send, recordSent }) {
  const key = briefSendKey(chatId, kind, date);
  if (ledger.has(key)) {
    await recordSent();
    return 'duplicate';
  }
  const result = await send();
  if (result?.ok) {
    ledger.mark(key);
    await recordSent();
    return 'sent';
  }
  return 'failed';
}

/**
 * The buttons under a brief, built from the brief's own actions. The server says what it offers; this says how it looks.
 * The quiet buttons always follow: Mute today (when offered), Skip Tomorrow, Pause Briefs.
 * A button whose callback_data is too long is left out rather than breaking the message.
 */
export function briefKeyboard(actions) {
  const list = Array.isArray(actions) ? actions : [];
  const has = kind => list.some(a => a && typeof a === 'object' && a.kind === kind);
  const actionRow = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    if (a.kind === 'review_email') {
      const n = Number(a.count);
      actionRow.push({ text: `📬 Review emails${n > 0 ? ` (${n})` : ''}`, callback_data: 'em:open' });
    } else if (a.kind === 'next_routine') {
      actionRow.push({ text: '🔁 Next routine', callback_data: 'briefnext:routine' });
    } else if (a.kind === 'full_card') {
      actionRow.push({ text: '📊 Full card', callback_data: 'ui:eod_card' });
    }
  }
  const quietRow = [];
  if (has('mute_today')) quietRow.push({ text: '🔕 Mute today', callback_data: 'briefquiet:today' });
  quietRow.push({ text: '⏭ Skip Tomorrow', callback_data: 'briefquiet:skip' }, { text: '🔕 Pause Briefs', callback_data: 'briefquiet:off' });
  const rows = [actionRow, quietRow]
    .map(row => row.filter(btn => Buffer.byteLength(btn.callback_data, 'utf8') <= BRIEF_CALLBACK_MAX_BYTES))
    .filter(row => row.length);
  return { inline_keyboard: rows };
}
