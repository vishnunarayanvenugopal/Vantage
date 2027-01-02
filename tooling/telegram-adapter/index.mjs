#!/usr/bin/env node
/**
 * Vantage Isolated Telegram Channel Adapter.
 *
 * Strictly decoupled from Vantage product core (`apps/health-web`):
 * communicates solely via Vantage's generic HTTP APIs (`/api/v1/devices/*`, `/api/v1/targets/*`, `/api/chat`)
 * and the cost-locked Vertex AI zero-training transport (`tooling/vertex-zero-training-adapter.mjs`).
 *
 * Code knows shapes; data knows subjects. Zero domain or table names are hardcoded here.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseDocFetchIntent, pickFetchTarget } from './doc-fetch-intent.mjs';
import {
  buildEmailCardKeyboard,
  createDeckStore,
  currentCard,
  deckFieldsFromCards,
  moveDeck,
  parseEmailDeckCallback,
  removeCurrentCard,
  renderEmailCardHtml,
  renderEmailCardPlain,
  resolveEmailDeck,
  restoreUndo
} from './email-deck.mjs';
import {
  briefKeyboard,
  createSentBriefLedger,
  deliverBriefOnce,
  escapeTgHtml,
  formatTelegramTurnOutput,
  registerEphemeralPagePreview,
  savePageSpecForUser,
  startTelegramMiniAppServer
} from './miniapp.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const VERTEX_ADAPTER_PATH = join(__dirname, '..', 'vertex-zero-training-adapter.mjs');
const CARD_RENDERER_PATH = join(__dirname, 'card-renderer.py');

const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
const DEFAULT_PORT = Number(process.env.LIFE_OS_WEB_PORT ?? 4173) || 4173;
const VANTAGE_LOCAL_URL = (process.env.VANTAGE_LOCAL_URL ?? `http://127.0.0.1:${DEFAULT_PORT}`).replace(/\/+$/, '');
const VANTAGE_PUBLIC_URL = (process.env.VANTAGE_PUBLIC_URL ?? VANTAGE_LOCAL_URL).replace(/\/+$/, '');
const LINKS_FILE = (process.env.VANTAGE_TELEGRAM_LINKS_FILE ?? '/var/lib/vantage/telegram-links.json').trim();
// Opt-in. Unset (the default) means no message is forwarded anywhere, and nothing else changes.
const VOYAGE_INBOUND_URL = (process.env.VOYAGE_INBOUND_URL || '').trim();

const DEBOUNCE_MS = Math.max(1_500, Number(process.env.VANTAGE_TELEGRAM_DEBOUNCE_MS ?? 3_200));
const MAX_BATCH_WINDOW_MS = Math.max(6_000, Number(process.env.VANTAGE_TELEGRAM_MAX_WINDOW_MS ?? 14_000));
const STATUS_EDIT_THROTTLE_MS = 950;
const DEFAULT_TZ = (process.env.VANTAGE_DEFAULT_TZ ?? 'Asia/Kolkata').trim();

// ---------------------------------------------------------------------------
// Persistent Multi-User Account Link Store (telegram_user_id -> Vantage token)
// ---------------------------------------------------------------------------
function loadLinks() {
  try {
    if (!existsSync(LINKS_FILE)) return { users: {} };
    const parsed = JSON.parse(readFileSync(LINKS_FILE, 'utf8'));
    return parsed && typeof parsed.users === 'object' ? parsed : { users: {} };
  } catch {
    return { users: {} };
  }
}

function saveLinks(store) {
  mkdirSync(dirname(LINKS_FILE), { recursive: true });
  writeFileSync(LINKS_FILE, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
}

function getLinkedUser(tgUserId) {
  const store = loadLinks();
  return store.users[String(tgUserId)] ?? null;
}

function setLinkedUser(tgUserId, record) {
  const store = loadLinks();
  store.users[String(tgUserId)] = {
    ...record,
    linkedAt: new Date().toISOString()
  };
  saveLinks(store);
}

function removeLinkedUser(tgUserId) {
  const store = loadLinks();
  const existed = Boolean(store.users[String(tgUserId)]);
  delete store.users[String(tgUserId)];
  saveLinks(store);
  return existed;
}

// ---------------------------------------------------------------------------
// Telegram Bot API Helpers (Resilient IPv4 Keep-Alive Agent + Retry + In-Place Edit)
// ---------------------------------------------------------------------------
const tgHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10_000,
  maxSockets: 16,
  maxFreeSockets: 4,
  timeout: 40_000,
  family: 4
});

function tgHttpsPostJson(urlStr, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const parsedUrl = new URL(urlStr);
    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'POST',
        agent: tgHttpsAgent,
        family: 4,
        headers: {
          'content-type': 'application/json',
          'content-length': payload.byteLength
        }
      },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve({ ok: false, description: `HTTP ${res.statusCode ?? 0}` });
          }
        });
      }
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`Telegram ${parsedUrl.pathname.split('/').pop() || 'call'} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));
    req.write(payload);
    req.end();
  });
}

function tgHttpsGetBuffer(urlStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        agent: tgHttpsAgent,
        family: 4
      },
      res => {
        if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
          res.resume();
          reject(new Error(`Telegram file download HTTP ${res.statusCode ?? 0}`));
          return;
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`Telegram file download timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}

/**
 * One log line per turn event, for journalctl. Never logs message text, chat ids, callback payloads or tokens.
 * Example: [vantage-telegram] turn in update_id=12 type=callback_query cb=em data_len=22
 */
function logTurn(stage, fields) {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${String(typeof v === 'boolean' ? Number(v) : v).replace(/[^\w.:/@-]+/g, '_').slice(0, 120)}`);
  console.log(`[vantage-telegram] turn ${stage} ${parts.join(' ')}`.trimEnd());
}

/** A callback's kind: the word before the first colon. Anything that is not a plain lowercase word is "opaque", so tokens never reach the log. */
function callbackKind(data) {
  const s = String(data ?? '');
  const head = s.includes(':') ? s.split(':')[0] : s;
  return /^[a-z_]{1,12}$/.test(head) ? head : 'opaque';
}

/** A command's name only, without its arguments (a command can carry a pairing code or a secret). */
function commandWord(text) {
  const word = text.split(/\s+/)[0].toLowerCase().split('@')[0];
  return /^\/[a-z_]{1,24}$/.test(word) ? word : 'other';
}

const MEDIA_KEYS = ['photo', 'document', 'voice', 'audio', 'video', 'location', 'contact', 'sticker'];

function logIncomingUpdate(upd) {
  const id = upd.update_id;
  if (upd.callback_query) {
    const data = String(upd.callback_query.data ?? '');
    return logTurn('in', { update_id: id, type: 'callback_query', cb: callbackKind(data), data_len: data.length });
  }
  if (upd.message) {
    const msg = upd.message;
    if (typeof msg.text === 'string') {
      const text = msg.text.trim();
      const isCommand = text.startsWith('/');
      return logTurn('in', {
        update_id: id,
        type: 'message',
        input: isCommand ? 'command' : 'text',
        cmd: isCommand ? commandWord(text) : undefined,
        text_len: text.length,
        undo: /^\/?undo$/i.test(text) || undefined
      });
    }
    return logTurn('in', { update_id: id, type: 'message', input: MEDIA_KEYS.find(k => msg[k]) ?? 'other' });
  }
  if (upd.edited_message?.location) return logTurn('in', { update_id: id, type: 'edited_location' });
  const kind = Object.keys(upd).find(k => k !== 'update_id') ?? 'empty';
  return logTurn('in', { update_id: id, type: kind, handled: false });
}

function logOutbound(method, res, err) {
  if (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return logTurn('out', { method, ok: false, error: msg });
  }
  if (res?.ok) return logTurn('out', { method, ok: true });
  // Telegram's error_code carries the HTTP status of the call.
  return logTurn('out', { method, ok: false, code: res?.error_code, desc: String(res?.description ?? '').slice(0, 120) });
}

async function tgCall(method, bodyObj = {}, timeoutMs = 35_000) {
  const urlStr = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
  const maxAttempts = method === 'getUpdates' ? 2 : 3;
  const logged = method !== 'getUpdates';
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const res = await tgHttpsPostJson(urlStr, bodyObj, timeoutMs);
      if (logged) logOutbound(method, res);
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt + 1 < maxAttempts) {
        await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
      }
    }
  }
  if (logged) logOutbound(method, null, lastErr || new Error('failed'));
  throw lastErr || new Error(`Telegram ${method} failed`);
}

async function tgSendRichMessage(chatId, htmlText, plainFallback, replyMarkup = undefined) {
  const res = await tgCall('sendMessage', {
    chat_id: chatId,
    text: htmlText.slice(0, 4050),
    parse_mode: 'HTML',
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  });
  if (res?.ok) return res;
  return tgCall('sendMessage', {
    chat_id: chatId,
    text: (plainFallback || htmlText).slice(0, 4000),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  });
}

async function tgEditRichMessage(chatId, messageId, htmlText, plainFallback = '', replyMarkup = undefined) {
  if (!messageId) {
    return tgSendRichMessage(chatId, htmlText, plainFallback || htmlText, replyMarkup);
  }
  const res = await tgCall('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: htmlText.slice(0, 4050),
    parse_mode: 'HTML',
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  }).catch(() => ({ ok: false }));
  if (res?.ok || String(res?.description || '').includes('message is not modified')) {
    return res;
  }
  if (plainFallback) {
    const plainRes = await tgCall('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: plainFallback.slice(0, 4000),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    }).catch(() => ({ ok: false }));
    if (plainRes?.ok || String(plainRes?.description || '').includes('message is not modified')) {
      return plainRes;
    }
  }
  return tgSendRichMessage(chatId, htmlText, plainFallback || htmlText, replyMarkup);
}

async function tgDeleteMessage(chatId, messageId) {
  if (!messageId) return;
  await tgCall('deleteMessage', { chat_id: chatId, message_id: messageId }, 6_000).catch(() => null);
}

async function tgSendPhoto(chatId, pngPath, captionHtml = '', captionPlain = '', replyMarkup = undefined) {
  const sendAttempt = async (useHtml) => {
    const buf = readFileSync(pngPath);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('photo', new Blob([buf], { type: 'image/png' }), 'vantage-summary.png');
    const cap = useHtml ? captionHtml : captionPlain;
    if (cap) form.append('caption', cap.slice(0, 1020));
    if (useHtml && cap) form.append('parse_mode', 'HTML');
    if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));

    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000)
    });
    return res.json().catch(() => ({ ok: false }));
  };
  const first = await sendAttempt(true);
  if (first?.ok) return first;
  return sendAttempt(false);
}

async function tgDownloadFile(fileId) {
  const info = await tgCall('getFile', { file_id: fileId }, 15_000);
  const filePath = info?.result?.file_path;
  if (!info?.ok || !filePath) throw new Error('Unable to resolve Telegram file path');
  const urlStr = `https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const buffer = await tgHttpsGetBuffer(urlStr, 25_000);
      return { buffer, filePath };
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise(r => setTimeout(r, 400));
    }
  }
  throw lastErr || new Error('Telegram file download failed');
}

async function reactSeen(chatId, messageId) {
  await tgCall(
    'setMessageReaction',
    {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: '👀' }]
    },
    5_000
  ).catch(() => null);
}

async function sendTyping(chatId) {
  await tgCall('sendChatAction', { chat_id: chatId, action: 'typing' }, 5_000).catch(() => null);
}

// ---------------------------------------------------------------------------
// Vantage Generic HTTP Client (Streaming SSE Progress + Target Evaluation)
// ---------------------------------------------------------------------------
async function claimPairCode(code) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/devices/pair-claim`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify({ code }),
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

async function vantagePullOutbox(token) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/devices/notifications`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      origin: VANTAGE_LOCAL_URL
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data?.items) ? data.items : [];
}

async function vantageAckOutbox(token, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  await fetch(`${VANTAGE_LOCAL_URL}/api/v1/devices/notifications/ack`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify({ ids }),
    signal: AbortSignal.timeout(10_000)
  }).catch(() => null);
}

async function vantageActOutbox(token, id, action, minutes = 30) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/devices/notifications/action`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify({ id, action, minutes }),
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) return { ok: false };
  return res.json().catch(() => ({ ok: false }));
}

async function vantageGetReminders(token) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/devices/reminders`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      origin: VANTAGE_LOCAL_URL
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

async function vantageToggleReminder(token, payload) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/devices/reminders/toggle`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) return { ok: false };
  return res.json().catch(() => ({ ok: false }));
}

async function vantageUpsertReminder(token, payload) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/notifications/reminders`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

async function vantageDeleteReminder(token, id) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/notifications/reminders`, {
    method: 'DELETE',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify({ id }),
    signal: AbortSignal.timeout(10_000)
  });
  return res.ok;
}

async function vantageUpdateLocation(token, payload) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/location/update`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12_000)
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

async function vantageLocationStatus(token) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/location/status`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      origin: VANTAGE_LOCAL_URL
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

async function vantageDriveCall(token, path, method = 'GET') {
  const res = await fetch(`${VANTAGE_LOCAL_URL}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(60_000)
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

function formatDriveBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i ? 1 : 0)} ${units[i]}`;
}

function formatDriveCleanup(r) {
  const list = (items, fmt, max = 5) => [...items.slice(0, max).map(fmt), ...(items.length > max ? [`  …and ${items.length - max} more`] : [])];
  const lines = [`🧹 Drive cleanup review — ${r.totalScanned} files checked, ${r.totalSuggestions} suggestions`, `Estimated reclaimable: ${formatDriveBytes(r.reclaimableBytes)}`, ''];
  lines.push(`📑 Duplicates (${r.duplicates.length} groups)`);
  lines.push(...(r.duplicates.length ? list(r.duplicates, g => `  • keep "${g.keep.name}" · ${g.candidates.length} older copy/copies: ${g.candidates.map(c => c.name).slice(0, 3).join(', ')}`) : ['  none']));
  lines.push('', `🗒 Empty / Untitled (${r.emptyOrInvalid.length})`);
  lines.push(...(r.emptyOrInvalid.length ? list(r.emptyOrInvalid, f => `  • ${f.name}${f.size === 0 ? ' (0 bytes)' : ''}`) : ['  none']));
  lines.push('', `⏳ Expired / Stale (${r.expiredOrStale.length}) — review only`);
  lines.push(...(r.expiredOrStale.length ? list(r.expiredOrStale, f => `  • ${f.name} (${f.why})`) : ['  none']));
  lines.push('', `📦 Large Files >25 MB (${r.largeFiles.length})`);
  lines.push(...(r.largeFiles.length ? list(r.largeFiles, f => `  • ${f.name} — ${formatDriveBytes(f.size)}`) : ['  none']));
  lines.push('', 'Nothing is deleted automatically. Review these in Google Drive yourself.');
  return lines.join('\n');
}

async function handleDriveCommand(chatId, linked, arg) {
  const sub = String(arg || 'connect').trim().toLowerCase().split(/\s+/)[0];
  if (sub === 'status') {
    const st = await vantageDriveCall(linked.token, '/api/v1/drive-vault');
    if (!st) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not read Drive status right now.' }); return; }
    const on = st.enabled === true;
    const lines = [
      on ? `✅ Google Drive: connected${st.mode ? ` (${st.mode})` : ''}` : '⚪ Google Drive: not connected',
      ...(st.googleEmail ? [`Account: ${st.googleEmail}`] : []),
      `Folder: My Drive/${st.rootFolder || 'AppData/Vantage'}`,
      ...(st.connectedAt ? [`Connected: ${st.connectedAt}`] : []),
      ...(st.lastBackupDate ? [`Last backup: ${st.lastBackupDate} (${st.lastBackupRowCount ?? 0} rows)`] : []),
      ...(!on ? ['Send /drive connect to link your Google Drive.'] : [])
    ];
    await tgCall('sendMessage', { chat_id: chatId, text: lines.join('\n') });
    return;
  }
  if (sub === 'backup') {
    const out = await vantageDriveCall(linked.token, '/api/v1/drive-vault/backup-now', 'POST');
    if (!out || typeof out.totalRows !== 'number') {
      await tgCall('sendMessage', { chat_id: chatId, text: 'Could not back up to Drive right now. Check /drive status and connect Drive first.' });
      return;
    }
    const tableCount = Object.keys(out.tableCounts || {}).length;
    const kb = Math.max(1, Math.round((out.bytes || 0) / 1024));
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: `💾 Backup saved to Drive\n${out.totalRows} rows across ${tableCount} tables\nSize: ${kb} KB\nSHA-256: ${String(out.sha256 || '').slice(0, 12)}…\nFile: ${out.folderPath}/${out.fileName}${out.webViewLink ? `\n${out.webViewLink}` : ''}`,
      ...(out.webViewLink ? { reply_markup: { inline_keyboard: [[{ text: '📂 Open backup in Drive', url: out.webViewLink }]] } } : {})
    });
    return;
  }
  if (sub === 'index') {
    const out = await vantageDriveCall(linked.token, '/api/v1/drive-vault/auto-index', 'POST');
    await tgCall('sendMessage', { chat_id: chatId, text: out && typeof out.scannedCount === 'number'
      ? `📚 Scanned ${out.scannedCount} Drive files and newly indexed ${out.newlyIndexedCount} into your searchable vault (${out.totalIndexedCount} indexed in total).`
      : 'Could not index Drive right now. Check /drive status and connect Drive first.' });
    return;
  }
  if (sub === 'cleanup') {
    const out = await vantageDriveCall(linked.token, '/api/v1/drive-vault/cleanup-suggestions?live=1');
    await tgCall('sendMessage', { chat_id: chatId, text: out && typeof out.totalScanned === 'number' ? formatDriveCleanup(out) : 'Could not review Drive right now. Check /drive status and connect Drive first.' });
    return;
  }
  if (sub === 'disconnect') {
    const out = await vantageDriveCall(linked.token, '/api/v1/drive-vault/disconnect', 'POST');
    await tgCall('sendMessage', { chat_id: chatId, text: out ? 'Google Drive disconnected. New files will stay in private local storage.' : 'Could not disconnect Drive right now.' });
    return;
  }
  if (sub !== 'connect') {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Use /drive connect, /drive status, /drive backup, /drive index, /drive cleanup or /drive disconnect.' });
    return;
  }
  const start = await vantageDriveCall(linked.token, '/api/v1/drive-vault/oauth/start');
  if (!start) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not start Google Drive sign-in right now.' }); return; }
  if (!start.configured || !start.authUrl) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Google Drive sign-in is not set up on this server yet. The server owner needs to set the Google Drive client id and secret.' });
    return;
  }
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: `Tap to sign in with Google. Vantage will store backups in My Drive/${start.rootFolder || 'AppData/Vantage'}. The link expires in 15 minutes.`,
    reply_markup: { inline_keyboard: [[{ text: '🔗 Connect Google Drive', url: start.authUrl }]] }
  });
}

const emailArchiveCache = new Map();

function putEmailArchive(ids) {
  const now = Date.now();
  for (const [k, v] of emailArchiveCache) if (now - v.createdAt > 3600_000) emailArchiveCache.delete(k);
  const token = randomUUID().slice(0, 8);
  emailArchiveCache.set(token, { createdAt: now, ids: ids.slice(0, 50) });
  return token;
}

async function handleEmailArchiveCallback(chatId, linked, token, msgId) {
  const done = async text => {
    if (msgId) await tgEditRichMessage(chatId, msgId, escapeTgHtml(text), text, { inline_keyboard: [] });
    else await tgCall('sendMessage', { chat_id: chatId, text });
  };
  if (token === 'cancel') { await done('Okay, your Inbox is unchanged.'); return; }
  const entry = emailArchiveCache.get(token);
  if (!entry) { await done('This list expired. Run /email digest again.'); return; }
  emailArchiveCache.delete(token);
  const res = await vantagePostJson(linked, '/api/v1/email-sync/archive', { messageIds: entry.ids }, 60_000);
  if (res.status === 403) { await done('Archiving needs one more Gmail permission. Run /email connect once to grant it, then try again.'); return; }
  if (!res.ok || !res.data) { await done(res.data?.error || 'Could not archive right now.'); return; }
  await done(`✅ Archived ${res.data.archivedCount} email${res.data.archivedCount === 1 ? '' : 's'} out of your Inbox.`);
}

async function vantageVaultCall(linked, method, body) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/personal/documents/vault`, {
    method,
    headers: { authorization: `Bearer ${linked.token}`, 'content-type': 'application/json', origin: VANTAGE_LOCAL_URL },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000)
  }).catch(() => null);
  if (!res) return { ok: false, data: null };
  return { ok: res.ok, data: await res.json().catch(() => null) };
}

async function handleVaultCommand(chatId, linked, arg, messageId) {
  const text = String(arg || '').trim();
  const m = /^(\S+)\s*([\s\S]*)$/.exec(text);
  const sub = (m?.[1] || 'list').toLowerCase();
  const rest = (m?.[2] || '').trim();
  if (sub === 'add') {
    // Remove the user's message first so the password never stays in chat history.
    await tgDeleteMessage(chatId, messageId);
    const parts = rest.split('|').map(p => p.trim());
    const [label, matchPattern, secret] = parts.length >= 3 ? [parts[0], parts[1], parts.slice(2).join('|')] : [parts[0], '', parts[1]];
    if (!label || !secret) {
      await tgCall('sendMessage', { chat_id: chatId, text: 'Use /vault add <label> | <pattern> | <password> (or /vault add <label> | <password>).' });
      return;
    }
    const out = await vantageVaultCall(linked, 'POST', { label, ...(matchPattern ? { matchPattern } : {}), secret });
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: out.ok ? `Saved ${label} to your encrypted vault (your message was deleted for security).` : (out.data?.error || 'Could not save that to your vault right now.')
    });
    return;
  }
  if (sub === 'delete' || sub === 'remove') {
    if (!rest) { await tgCall('sendMessage', { chat_id: chatId, text: 'Use /vault delete <id>. See ids with /vault list.' }); return; }
    const out = await vantageVaultCall(linked, 'DELETE', { id: rest });
    await tgCall('sendMessage', { chat_id: chatId, text: out.ok ? 'Removed from your vault.' : (out.data?.error || 'Could not remove that right now.') });
    return;
  }
  if (sub !== 'list') {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Use /vault list, /vault add <label> | <pattern> | <password> or /vault delete <id>.' });
    return;
  }
  const out = await vantageVaultCall(linked, 'GET');
  if (!out.ok || !out.data) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not read your vault right now.' }); return; }
  const rules = out.data.rules || [];
  const lines = [
    rules.length ? `🔐 Your vault (${rules.length}):` : '🔐 Your vault is empty.',
    ...rules.map(r => `• ${r.label}${r.matchPattern ? ` — filename contains "${r.matchPattern}"` : ''}\n  id: ${r.id}`),
    '',
    'Add: /vault add <label> | <pattern> | <password> (your message is auto-deleted)',
    'Remove: /vault delete <id>'
  ];
  await tgCall('sendMessage', { chat_id: chatId, text: lines.join('\n') });
}

async function vantageJsonCall(linked, method, path, body) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}${path}`, {
    method,
    headers: { authorization: `Bearer ${linked.token}`, 'content-type': 'application/json', origin: VANTAGE_LOCAL_URL },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000)
  }).catch(() => null);
  if (!res) return { ok: false, status: 0, data: null };
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => null) };
}

function calTime(iso, timeZone) {
  try { return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone }); } catch { return String(iso).slice(11, 16); }
}

async function handleCalendarCommand(chatId, linked, arg, messageId) {
  const text = String(arg || '').trim();
  const m = /^(\S+)\s*([\s\S]*)$/.exec(text);
  const sub = (m?.[1] || 'today').toLowerCase();
  const rest = (m?.[2] || '').trim();
  if (sub === 'add-ics') {
    // Remove the message first so the private feed address never stays in chat history.
    await tgDeleteMessage(chatId, messageId);
    const bar = rest.indexOf('|');
    const label = bar > 0 ? rest.slice(0, bar).trim() : '';
    const url = bar > 0 ? rest.slice(bar + 1).trim() : '';
    if (!label || !url) { await tgCall('sendMessage', { chat_id: chatId, text: 'Use /cal add-ics <label> | <url> (your message is auto-deleted).' }); return; }
    const out = await vantageJsonCall(linked, 'POST', '/api/v1/calendar/ics', { label, url });
    await tgCall('sendMessage', { chat_id: chatId, text: out.ok ? `✅ Added calendar "${label}" (your message was deleted for security).` : (out.data?.error || 'Could not save that calendar right now.') });
    return;
  }
  if (sub === 'sources') {
    const out = await vantageJsonCall(linked, 'GET', '/api/v1/calendar/sources');
    if (!out.ok || !out.data) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not read your calendars right now.' }); return; }
    const list = out.data.sources || [];
    await tgCall('sendMessage', { chat_id: chatId, text: [
      list.length ? `📅 Your calendars (${list.length}):` : '📅 No calendars connected yet.',
      ...list.map(s => `• ${s.label} — ${s.type === 'google_oauth' ? `Google${s.googleEmail ? ` (${s.googleEmail})` : ''}` : 'ICS link'}${s.enabled ? '' : ' (off)'}\n  id: ${s.id}`),
      '', 'Add: /cal connect <label> or /cal add-ics <label> | <url>'
    ].join('\n') });
    return;
  }
  if (sub === 'connect') {
    const label = rest || 'Personal';
    const start = await vantageJsonCall(linked, 'GET', `/api/v1/calendar/oauth/start?label=${encodeURIComponent(label)}`);
    if (!start.ok || !start.data) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not start calendar sign-in right now.' }); return; }
    if (!start.data.configured || !start.data.authUrl) { await tgCall('sendMessage', { chat_id: chatId, text: 'Google sign-in is not set up on this server yet. If your work account blocks it, use /cal add-ics <label> | <url>.' }); return; }
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'Tap to sign in with Google. Vantage only reads your calendar and can never change it. The link expires in 15 minutes.',
      reply_markup: { inline_keyboard: [[{ text: `📅 Connect Google Calendar (${label})`.slice(0, 60), url: start.data.authUrl }]] }
    });
    return;
  }
  if (sub !== 'today') { await tgCall('sendMessage', { chat_id: chatId, text: 'Use /cal, /cal connect [label], /cal add-ics <label> | <url> or /cal sources.' }); return; }
  const out = await vantageJsonCall(linked, 'GET', '/api/v1/calendar/today');
  if (!out.ok || !out.data) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not read your calendars right now.' }); return; }
  const d = out.data;
  if (!(d.sources || []).length) { await tgCall('sendMessage', { chat_id: chatId, text: 'No calendars connected. Use /cal connect <label> or /cal add-ics <label> | <url>.' }); return; }
  const lines = [`📅 ${d.day}`];
  if (!d.events.length) lines.push('Nothing scheduled.');
  for (const e of d.events) {
    lines.push(`${e.allDay ? 'All day' : `${calTime(e.start, d.timeZone)}–${calTime(e.end, d.timeZone)}`}  ${e.title} [${e.source}]${e.location ? ` @ ${e.location}` : ''}`);
  }
  if (d.freeSlots.length) {
    lines.push('', '🟢 Free:');
    for (const f of d.freeSlots) lines.push(`${calTime(f.start, d.timeZone)}–${calTime(f.end, d.timeZone)} (${f.minutes} min)`);
  }
  for (const s of d.sources.filter(x => !x.ok)) lines.push('', `⚠️ ${s.label}: could not be read.`);
  await tgCall('sendMessage', { chat_id: chatId, text: lines.join('\n').slice(0, 4000) });
}

async function handleWatchdogCommand(chatId, linked) {
  const out = await vantageJsonCall(linked, 'GET', '/api/v1/watchdog/upcoming');
  if (!out.ok || !out.data) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not run the watchdog right now.' }); return; }
  const items = out.data.items || [];
  if (!items.length) { await tgCall('sendMessage', { chat_id: chatId, text: '✅ Nothing is due or expiring in the next 30 days.' }); return; }
  const groups = [['overdue', '🔴 Overdue'], ['due_1d', '🟠 Within 1 day'], ['due_7d', '🟡 Within 7 days'], ['due_30d', '🟢 Within 30 days']];
  const lines = [`⏰ ${out.data.totalUpcoming} upcoming`];
  const buttons = [];
  for (const [key, title] of groups) {
    const rows = items.filter(i => i.urgency === key);
    if (!rows.length) continue;
    lines.push('', title);
    for (const i of rows) {
      lines.push(`• ${i.title} — ${i.date} (${i.daysAway < 0 ? `${-i.daysAway}d ago` : i.daysAway === 0 ? 'today' : `in ${i.daysAway}d`})${i.tableName ? ` [${i.tableName}]` : ''}`);
      if (i.document?.webViewLink && /^https?:/.test(i.document.webViewLink) && buttons.length < 8) buttons.push([{ text: `📄 ${i.document.name}`.slice(0, 40), url: i.document.webViewLink }]);
    }
  }
  await tgCall('sendMessage', { chat_id: chatId, text: lines.join('\n').slice(0, 4000), ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}) });
}

async function handleEmailCommand(chatId, linked, arg) {
  // An empty sub-command means "the inbox" when Gmail is connected, and "connect" when it is not.
  const sub = String(arg ?? '').trim().toLowerCase().split(/\s+/)[0] || '';
  if (sub === 'status') {
    const st = await vantageDriveCall(linked.token, '/api/v1/email-sync');
    if (!st) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not read email sync status right now.' }); return; }
    const rules = (st.rules || []).filter(r => r.enabled);
    const lines = [
      st.enabled ? '✅ Gmail: connected' : '⚪ Gmail: not connected',
      ...(st.googleEmail ? [`Account: ${st.googleEmail}`] : []),
      ...(st.lastSyncedAt ? [`Last sync: ${st.lastSyncedAt}`] : []),
      ...(rules.length ? ['Active rules:', ...rules.map(r => `• ${r.label} (${r.action})`)] : []),
      ...(!st.enabled ? ['Send /email connect to link Gmail.'] : [])
    ];
    await tgCall('sendMessage', { chat_id: chatId, text: lines.join('\n') });
    return;
  }
  if (sub === 'disconnect') {
    const out = await vantageDriveCall(linked.token, '/api/v1/email-sync/disconnect', 'POST');
    await tgCall('sendMessage', { chat_id: chatId, text: out ? 'Gmail disconnected. Vantage no longer has access to your mail.' : 'Could not disconnect Gmail right now.' });
    return;
  }
  if (sub === 'sync') {
    await tgCall('sendMessage', { chat_id: chatId, text: '📧 Checking your mail…' });
    const res = await vantagePostJson(linked, '/api/v1/email-sync/run', {}, 240_000);
    if (!res.ok || !res.data) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not run the email sync right now.' }); return; }
    const d = res.data;
    const lines = [
      `📧 Checked ${d.syncedCount} new message${d.syncedCount === 1 ? '' : 's'}.`,
      ...((d.archivedFiles || []).length ? [`📁 Archived: ${d.archivedFiles.join(', ')}`] : []),
      ...((d.lockedFiles || []).slice(0, 10).map(f => `🔒 ${f.fileName} needs a password. Add it with /vault add <label> | <pattern> | <password> (your message will be auto-deleted), then run /email sync again.`)),
      ...((d.errors || []).slice(0, 3).map(e => `⚠️ ${e}`))
    ];
    await tgCall('sendMessage', { chat_id: chatId, text: lines.join('\n') });
    for (const p of (d.queuedPreviews || [])) {
      const saveAid = putAction('doc_commit', { previewId: p.previewId, fileName: p.fileName });
      const cancelAid = putAction('doc_cancel', {});
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `📄 ${p.fileName}: ${p.newRowCount} new row${p.newRowCount === 1 ? '' : 's'} for ${p.targetTable}.`,
        reply_markup: { inline_keyboard: [
          ...(p.newRowCount > 0 ? [[{ text: 'Save All Rows', callback_data: `act:${saveAid}` }]] : []),
          [{ text: 'Cancel', callback_data: `act:${cancelAid}` }]
        ] }
      });
    }
    return;
  }
  if (['', 'digest', 'summary', 'cards', 'inbox'].includes(sub)) {
    const st = await vantageDriveCall(linked.token, '/api/v1/email-sync');
    if (!st) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not read email sync status right now.' }); return; }
    if (st.enabled) { await openEmailDeck(chatId, linked); return; }
    if (sub !== '') { await tgCall('sendMessage', { chat_id: chatId, text: 'Gmail is not connected. Send /email connect to link it.' }); return; }
    // No sub-command and no Gmail yet: fall through to connect.
  }
  if (sub !== '' && sub !== 'connect') {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Use /email to open your inbox cards, /email connect, /email status, /email sync or /email disconnect.' });
    return;
  }
  const start = await vantageDriveCall(linked.token, '/api/v1/email-sync/oauth/start');
  if (!start) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not start Gmail sign-in right now.' }); return; }
  if (!start.configured || !start.authUrl) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Gmail sign-in is not set up on this server yet. The server owner needs to set the Google client id and secret.' });
    return;
  }
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: 'Tap to sign in with Google. Vantage can read your mail. Only when you tap, it can archive, mark read, star, or move a message to Trash (recoverable in Gmail). It never sends mail and never permanently deletes anything. The link expires in 15 minutes.',
    reply_markup: { inline_keyboard: [[{ text: '📧 Connect Gmail', url: start.authUrl }]] }
  });
}

// ---------------------------------------------------------------------------
// Email card deck: one message, edited in place. State and rendering live in email-deck.mjs.
// ---------------------------------------------------------------------------
const emailDecks = createDeckStore();
const EMAIL_RECONNECT_NOTICE = 'Gmail needs one more permission for that. Tap Reconnect Gmail, approve, then try again.';

async function emailReconnectRows(linked) {
  const start = await vantageDriveCall(linked.token, '/api/v1/email-sync/oauth/start').catch(() => null);
  if (!start?.authUrl || !/^https:\/\//.test(start.authUrl)) return [];
  return [[{ text: '📧 Reconnect Gmail', url: start.authUrl }]];
}

function fetchEmailCards(linked) {
  return vantagePostJson(linked, '/api/v1/email-sync/cards', {}, 60_000);
}

function emailDeckFields(data) {
  const fields = deckFieldsFromCards(data?.cards);
  const bulkIds = fields.cards.filter(card => card.bulk && card.id).map(card => card.id);
  return { ...fields, bulkCount: bulkIds.length, bulkToken: bulkIds.length ? putEmailArchive(bulkIds) : null };
}

async function openEmailDeck(chatId, linked) {
  const res = await fetchEmailCards(linked);
  if (res.status === 403) {
    const rows = await emailReconnectRows(linked);
    await tgCall('sendMessage', { chat_id: chatId, text: EMAIL_RECONNECT_NOTICE, ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) });
    return;
  }
  if (!res.ok || !res.data) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Could not load your inbox right now. Check /email status.' });
    return;
  }
  const deck = emailDecks.create({ chatId, msgId: null, ...emailDeckFields(res.data) });
  const sent = await tgSendRichMessage(chatId, renderEmailCardHtml(deck), renderEmailCardPlain(deck), buildEmailCardKeyboard(deck));
  deck.msgId = sent?.result?.message_id ?? null;
  if (!deck.msgId) emailDecks.delete(deck.deckId);
}

async function paintEmailDeck(chatId, deck, { notice = '', leadRows = [] } = {}) {
  await tgEditRichMessage(
    chatId,
    deck.msgId,
    renderEmailCardHtml(deck, { notice }),
    renderEmailCardPlain(deck, { notice }),
    buildEmailCardKeyboard(deck, { leadRows })
  );
}

async function paintEmailDeckClosed(chatId, deck) {
  await tgEditRichMessage(
    chatId,
    deck.msgId,
    renderEmailCardHtml(deck, { closed: true }),
    renderEmailCardPlain(deck, { closed: true }),
    { inline_keyboard: [] }
  );
}

/** A Gmail change. Returns the HTTP status and body; `ok` is true only when Gmail made the change. */
function runEmailAction(linked, id, action) {
  return vantagePostJson(linked, '/api/v1/email-sync/message-action', { id, action }, 30_000);
}

async function applyEmailDeckOp(chatId, linked, deck, op, toast) {
  const card = currentCard(deck);
  // A Gmail failure keeps the card as it was. A missing permission also shows the reconnect link.
  const gmailFailed = async res => {
    if (res.status === 403 && res.data?.code === 'insufficient_scope') {
      await paintEmailDeck(chatId, deck, { notice: EMAIL_RECONNECT_NOTICE, leadRows: await emailReconnectRows(linked) });
      await toast('Gmail needs one more permission');
      return;
    }
    await toast("Couldn't do that — try again.");
  };
  switch (op) {
    case 'z':
      await toast('Card position');
      return;
    case 'n':
      moveDeck(deck, 1);
      await toast('Next');
      break;
    case 'p':
      moveDeck(deck, -1);
      await toast('Previous');
      break;
    case 'x':
      emailDecks.delete(deck.deckId);
      await toast('Closed');
      await paintEmailDeckClosed(chatId, deck);
      return;
    case 'f': {
      const res = await fetchEmailCards(linked);
      if (!res.ok || !res.data) { await gmailFailed(res); return; }
      Object.assign(deck, emailDeckFields(res.data));
      moveDeck(deck, 0);
      await toast('Refreshed');
      break;
    }
    case 'a':
    case 'd': {
      if (!card) { await toast('Nothing to act on'); return; }
      const action = op === 'a' ? 'archive' : 'trash';
      const res = await runEmailAction(linked, card.id, action);
      if (!res.ok) { await gmailFailed(res); return; }
      removeCurrentCard(deck, action);
      await toast(action === 'archive' ? 'Archived' : 'Moved to Trash');
      break;
    }
    case 'r': {
      if (!card) { await toast('Nothing to act on'); return; }
      const action = card.badge === 'unread' ? 'read' : 'unread';
      const res = await runEmailAction(linked, card.id, action);
      if (!res.ok) { await gmailFailed(res); return; }
      card.badge = action === 'read' ? 'read' : 'unread';
      await toast(action === 'read' ? 'Marked read' : 'Marked unread');
      break;
    }
    case 's': {
      if (!card) { await toast('Nothing to act on'); return; }
      const action = card.badge === 'starred' ? 'unstar' : 'star';
      const res = await runEmailAction(linked, card.id, action);
      if (!res.ok) { await gmailFailed(res); return; }
      card.badge = action === 'star' ? 'starred' : 'read';
      await toast(action === 'star' ? 'Starred' : 'Unstarred');
      break;
    }
    case 'u': {
      if (!deck.undo) { await toast('Nothing to undo'); return; }
      const undo = deck.undo;
      const res = await runEmailAction(linked, undo.card.id, undo.action === 'trash' ? 'undo_trash' : 'undo_archive');
      if (!res.ok) { await gmailFailed(res); return; }
      restoreUndo(deck);
      await toast('Restored');
      break;
    }
    default:
      await toast('Expired');
      return;
  }
  await paintEmailDeck(chatId, deck);
}

async function handleEmailDeckCallback(cb) {
  const chatId = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;
  const tgUser = cb.from;
  // Telegram takes one answer per tap, so every path here answers with a short toast.
  const toast = text => tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: String(text).slice(0, 190) }, 5_000).catch(() => null);
  try {
    if (!chatId || !tgUser) { await toast('Expired'); return; }
    const linked = getLinkedUser(tgUser.id);
    if (!linked) {
      await toast('Link your account first');
      await handlePairingCommand(chatId, tgUser, '');
      return;
    }
    const parsed = parseEmailDeckCallback(cb.data);
    if (!parsed) { await toast('Expired'); return; }
    if (parsed.kind === 'open') {
      await toast('Opening your inbox');
      await openEmailDeck(chatId, linked);
      return;
    }
    const found = resolveEmailDeck(emailDecks, { deckId: parsed.deckId, chatId, msgId });
    if (!found.ok) {
      if (found.reason === 'expired' && msgId) {
        const text = 'This inbox view expired. Send /email to open it again.';
        await tgEditRichMessage(chatId, msgId, escapeTgHtml(text), text, { inline_keyboard: [] });
      }
      await toast(found.reason === 'expired' ? 'Expired' : 'That card is out of date');
      return;
    }
    const deck = found.deck;
    if (deck.busy) { await toast('Working…'); return; }
    deck.busy = true;
    try {
      await applyEmailDeckOp(chatId, linked, deck, parsed.op, toast);
    } finally {
      deck.busy = false;
    }
  } catch {
    await toast("Couldn't do that — try again.");
  }
}

async function showLocationMenu(chatId, linked) {
  const st = await vantageLocationStatus(linked.token);
  const myLoc = st?.myLocation;
  const sharing = Array.isArray(st?.sharingWith) ? st.sharingWith.filter(r => r.canViewLocation) : [];
  const withMe = Array.isArray(st?.sharedWithMe) ? st.sharedWithMe : [];

  const lines = [
    `📍 <b>Family &amp; Location Sharing</b>`,
    myLoc && myLoc.placeText
      ? `Your latest location: <b>${escapeTgHtml(myLoc.placeText)}</b>`
      : `Your location: <i>Not recorded yet — open Location UI below once to allow GPS.</i>`,
    sharing.length
      ? `Allowed to ask where you are: <b>${escapeTgHtml(sharing.map(r => `${r.relationLabel} (${r.viewerUsername})`).join(', '))}</b>`
      : `Allowed to ask where you are: <i>none yet</i>`
  ];
  if (withMe.length) {
    lines.push(
      `Sharing with you: <b>${escapeTgHtml(withMe.map(r => r.ownerDisplayName || r.ownerUsername).join(', '))}</b>`
    );
  }

  await tgSendRichMessage(
    chatId,
    lines.join('\n'),
    lines.map(l => l.replace(/<[^>]+>/g, '')).join('\n'),
    {
      inline_keyboard: [
        [
          {
            text: '📍 Open Family & Location UI',
            web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=location` }
          }
        ]
      ]
    }
  );
}

function formatTime12hTg(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return String(hhmm || '');
  const h = Number.parseInt(m[1], 10);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${suffix}`;
}

async function showRemindersMenu(chatId, linked, editMessageId = undefined) {
  const data = await vantageGetReminders(linked.token);
  const reminders = Array.isArray(data?.reminders) ? data.reminders : [];
  const prefs = data?.preferences || {};
  const channels = Array.isArray(prefs.preferredChannels) && prefs.preferredChannels.length
    ? prefs.preferredChannels.join(' + ')
    : 'messaging';

  const lines = [
    `🔔 <b>Scheduled Reminders &amp; Alerts</b>`,
    `Preferred delivery: <code>${escapeTgHtml(channels)}</code>`,
    ''
  ];

  const rows = [
    [
      {
        text: '📱 Open Reminders UI (Add / Edit / Delete)',
        web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=reminders` }
      }
    ]
  ];
  if (reminders.length === 0) {
    lines.push('<i>No reminders scheduled yet. Tap + New Reminder, open Reminders UI, or message me in chat e.g. "remind me every 2 hours from 9am to 9pm…" or "remind me every Dec 25…"</i>');
  } else {
    for (const r of reminders) {
      const icon = r.enabled ? '🟢' : '⏸';
      const timeStr = formatTime12hTg(r.timeOfDay);
      const schedStr = r.scheduleSummary || `${timeStr}`;
      const nextStr = r.enabled && r.nextFireDisplay ? ` · <i>next: ${escapeTgHtml(r.nextFireDisplay)}</i>` : '';
      lines.push(`${icon} <b>${escapeTgHtml(r.title)}</b>\n   <code>${escapeTgHtml(schedStr)}</code>${nextStr}`);
      rows.push([
        {
          text: `✏️ Edit`,
          callback_data: `rm:e:${r.id}`
        },
        {
          text: `${r.enabled ? '⏸' : '▶'} ${r.title.slice(0, 12)}`,
          callback_data: `rm:${r.enabled ? 'p' : 'r'}:${r.id}`
        },
        {
          text: '🔔 Test',
          callback_data: `rm:t:${r.id}`
        },
        {
          text: '🗑',
          callback_data: `rm:d:${r.id}`
        }
      ]);
    }
  }

  rows.push([{ text: '➕ New Reminder in Chat', callback_data: 'ui:new_reminder' }]);
  const html = lines.join('\n');
  const plain = lines.map(l => l.replace(/<[^>]+>/g, '')).join('\n');
  const markup = { inline_keyboard: rows.slice(0, 14) };

  if (editMessageId) {
    await tgEditRichMessage(chatId, editMessageId, html, plain, markup);
  } else {
    await tgSendRichMessage(chatId, html, plain, markup);
  }
}

let outboxPollBusy = false;
async function deliverPendingOutboxOnce() {
  if (outboxPollBusy) return;
  outboxPollBusy = true;
  try {
    const store = loadLinks();
    const entries = Object.entries(store.users || {});
    for (const [tgUserId, linked] of entries) {
      if (!linked || !linked.token) continue;
      const chatId = linked.chatId || Number(tgUserId);
      if (!chatId || !Number.isFinite(Number(chatId))) continue;
      const items = await vantagePullOutbox(linked.token).catch(() => []);
      if (!items.length) continue;

      const deliveredIds = [];
      for (const item of items) {
        const timeBadge = item.scheduledFor ? ` · <code>${escapeTgHtml(formatTime12hTg(item.scheduledFor))}</code>` : '';
        let html = '';
        let plain = '';
        let replyMarkup = undefined;

        if (item.kind === 'eod_summary' || item.kind === 'weekly_digest') {
          const vp = item.payload && typeof item.payload === 'object' ? item.payload : {};
          const icon = item.kind === 'weekly_digest' ? '📊' : '🌙';
          const hLines = [
            `${icon} <b>${escapeTgHtml(item.title || 'Vantage Summary')}</b>`,
            vp.subtitle ? `<i>${escapeTgHtml(String(vp.subtitle))}</i>` : ''
          ].filter(Boolean);
          const pLines = [
            `${icon} ${item.title || 'Vantage Summary'}`,
            vp.subtitle ? String(vp.subtitle) : ''
          ].filter(Boolean);

          const fcs = Array.isArray(vp.forecasts) ? vp.forecasts : [];
          if (fcs.length > 0) {
            hLines.push('');
            pLines.push('');
            for (const f of fcs.slice(0, 5)) {
              hLines.push(`• <b>${escapeTgHtml(f.label)}</b>: ${escapeTgHtml(f.currentDisplay)} → ${escapeTgHtml(f.targetDisplay)} · <code>${escapeTgHtml(f.etaDisplay)}</code>`);
              pLines.push(`• ${f.label}: ${f.currentDisplay} -> ${f.targetDisplay} (${f.etaDisplay})`);
            }
          }
          const corrs = Array.isArray(vp.correlations) ? vp.correlations : [];
          if (corrs.length > 0) {
            hLines.push('', '<b>🔮 Top Cross-Table Discovery:</b>', `• ${escapeTgHtml(corrs[0].summary)}`);
            pLines.push('', `Top Discovery: ${corrs[0].summary}`);
          }

          html = hLines.join('\n').slice(0, 960);
          plain = pLines.join('\n').slice(0, 960);
          replyMarkup = {
            inline_keyboard: [
              [
                {
                  text: '🔮 Open ETAs & Insights',
                  web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=insights` }
                },
                {
                  text: '▶ Live Session',
                  web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=session` }
                }
              ]
            ]
          };

          let pngPath = '';
          try {
            pngPath = await renderDigestPng(vp, linked.username, item.kind);
            const photoSent = await tgSendPhoto(chatId, pngPath, html, plain, replyMarkup).catch(() => null);
            if (photoSent?.ok) {
              deliveredIds.push(item.id);
              continue;
            }
          } catch (err) {
            console.error('[vantage-telegram] digest card fallback:', err instanceof Error ? err.message : String(err));
          } finally {
            if (pngPath) {
              try { unlinkSync(pngPath); } catch { /* ignore */ }
            }
          }

          const sentFallback = await tgSendRichMessage(chatId, html, plain, replyMarkup).catch(() => null);
          if (sentFallback?.ok) deliveredIds.push(item.id);
          continue;
        }

        if (item.kind === 'care_alert' || item.kind === 'date_alert') {
          const badge = item.kind === 'care_alert' ? '👨‍👩‍👦' : '📅';
          html = `${badge} <b>${escapeTgHtml(item.title)}</b>\n\n${escapeTgHtml(item.body || '')}`;
          plain = `${badge} ${item.title}\n\n${item.body || ''}`;
          replyMarkup = {
            inline_keyboard: [
              [
                {
                  text: item.kind === 'care_alert' ? '👨‍👩‍👦 Family Care' : '🔮 Upcoming Dates',
                  web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=insights` }
                }
              ]
            ]
          };
          const sentAlert = await tgSendRichMessage(chatId, html, plain, replyMarkup).catch(() => null);
          if (sentAlert?.ok) deliveredIds.push(item.id);
          continue;
        }

        if (item.kind === 'entry_sync') {
          const vp = item.payload && typeof item.payload === 'object' ? item.payload : {};
          const tblName = String(vp.tableName || item.title || 'Table').replace(/\s+Recorded$/i, '').trim() || 'Table';
          const recDate = String(vp.recordedDate || '').trim();
          const recTime = String(vp.recordedTime || '').trim();
          const srcLbl = String(vp.sourceLabel || 'Auto-Synced').trim();
          const metrics = Array.isArray(vp.metrics) ? vp.metrics : [];
          const labels = Array.isArray(vp.labels) ? vp.labels : [];

          const hLines = [
            `⚡ <b>${escapeTgHtml(tblName)} Recorded</b> · <i>${escapeTgHtml(srcLbl)}</i>`,
            recDate ? `<code>${escapeTgHtml(recDate)}${recTime ? ' ' + escapeTgHtml(recTime) : ''}</code>` : ''
          ].filter(Boolean);
          const pLines = [
            `⚡ ${tblName} Recorded (${srcLbl})`,
            recDate ? `${recDate}${recTime ? ' ' + recTime : ''}` : ''
          ].filter(Boolean);

          for (const lb of labels.slice(0, 3)) {
            hLines.push(`• ${escapeTgHtml(lb.label)}: <b>${escapeTgHtml(lb.value)}</b>`);
            pLines.push(`• ${lb.label}: ${lb.value}`);
          }
          if (metrics.length > 0) {
            hLines.push('');
            pLines.push('');
            for (const m of metrics.slice(0, 10)) {
              const dTxt = m.deltaDisplay ? ` <code>${escapeTgHtml(m.deltaDisplay)}</code>` : '';
              const avgTxt = m.avg7Display ? ` <i>(7d: ${escapeTgHtml(m.avg7Display)})</i>` : '';
              hLines.push(`• ${escapeTgHtml(m.label)}: <b>${escapeTgHtml(m.valueDisplay)}</b>${dTxt}${avgTxt}`);
              pLines.push(`• ${m.label}: ${m.valueDisplay}${m.deltaDisplay ? ' (' + m.deltaDisplay + ')' : ''}${m.avg7Display ? ' [7d: ' + m.avg7Display + ']' : ''}`);
            }
            if (metrics.length > 10) {
              hLines.push(`<i>+${metrics.length - 10} more metrics on visual card</i>`);
            }
          } else if (item.body) {
            hLines.push('', escapeTgHtml(item.body));
            pLines.push('', item.body);
          }

          html = hLines.join('\n').slice(0, 960);
          plain = pLines.join('\n').slice(0, 960);
          replyMarkup = {
            inline_keyboard: [
              [
                {
                  text: `📊 Open ${tblName.slice(0, 18)}`,
                  web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?tracker=${encodeURIComponent(tblName)}` }
                },
                {
                  text: '🔔 Alert Settings',
                  web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=reminders` }
                }
              ]
            ]
          };

          if (metrics.length > 0) {
            let pngPath = '';
            try {
              pngPath = await renderEntrySyncPng(vp, linked.username);
              const photoSent = await tgSendPhoto(chatId, pngPath, html, plain, replyMarkup).catch(() => null);
              if (photoSent?.ok) {
                deliveredIds.push(item.id);
                continue;
              }
            } catch (err) {
              console.error('[vantage-telegram] entry_sync card fallback:', err instanceof Error ? err.message : String(err));
            } finally {
              if (pngPath) {
                try { unlinkSync(pngPath); } catch { /* ignore */ }
              }
            }
          }

          const sentFallback = await tgSendRichMessage(chatId, html, plain, replyMarkup).catch(() => null);
          if (sentFallback?.ok) {
            deliveredIds.push(item.id);
          }
          continue;
        }

        if (item.kind === 'location_ping') {
          html = `📍 <b>${escapeTgHtml(item.title)}</b>\n\n${escapeTgHtml(item.body || 'Tap below to refresh and send your plain-text location.')}`;
          plain = `📍 ${item.title}\n\n${item.body || ''}`;
          replyMarkup = {
            inline_keyboard: [
              [
                {
                  text: '📍 Refresh & Send Location Now',
                  web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=location&autoping=1` }
                }
              ]
            ]
          };
        } else if (item.kind === 'notice') {
          html = `📍 <b>${escapeTgHtml(item.title)}</b>\n\n${escapeTgHtml(item.body || item.title)}`;
          plain = `📍 ${item.title}\n\n${item.body || item.title}`;
        } else if (item.kind === 'checkin') {
          html = `✨ <b>${escapeTgHtml(item.title)}</b>${timeBadge}\n\n${escapeTgHtml(item.body || item.title)}`;
          plain = `${item.title}\n\n${item.body || item.title}`;
          replyMarkup = {
            inline_keyboard: [
              [
                { text: '📊 Today Status Card', callback_data: 'ui:card' },
                { text: '📱 Dashboards', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/` } }
              ]
            ]
          };
        } else if (item.kind === 'unresolved_followup') {
          const vp = item.payload && typeof item.payload === 'object' ? item.payload : {};
          const fid = String(vp.followupId || '');
          const isPendingConfirm = vp.followupKind === 'pending_confirm';
          html = `💬 <b>${escapeTgHtml(item.title)}</b>${timeBadge}\n\n${escapeTgHtml(item.body || item.title)}`;
          plain = `💬 ${item.title}\n\n${item.body || item.title}`;
          replyMarkup = isPendingConfirm
            ? {
                inline_keyboard: [
                  [
                    { text: '✅ Confirm & Save', callback_data: 'cmd:yes' },
                    { text: '❌ Discard', callback_data: 'cmd:no' }
                  ],
                  ...(fid ? [[{ text: '⏭ Dismiss Follow-Up', callback_data: `fu:d:${fid}` }]] : [])
                ]
              }
            : {
                inline_keyboard: [
                  [
                    ...(fid ? [{ text: '✍️ Reply Answer', callback_data: `fu:r:${fid}` }] : [{ text: '✍️ Reply Answer', callback_data: 'ui:quick_reply' }]),
                    ...(fid ? [{ text: '⏭ Dismiss', callback_data: `fu:d:${fid}` }] : [])
                  ]
                ]
              };
        } else if (item.kind === 'wisdom_reflection') {
          const vp = item.payload && typeof item.payload === 'object' ? item.payload : {};
          const wid = String(vp.wisdomId || '');
          html = `🧠 <b>${escapeTgHtml(item.title)}</b>\n\n${escapeTgHtml(item.body || item.title)}`;
          plain = `🧠 ${item.title}\n\n${item.body || item.title}`;
          replyMarkup = {
            inline_keyboard: [
              ...(wid
                ? [
                    [
                      { text: '🎯 Resonated', callback_data: `ws:f:${wid}:resonated` },
                      { text: '🌱 Will Practice', callback_data: `ws:f:${wid}:practiced` },
                      { text: '✍️ Reflect', callback_data: `ws:r:${wid}` }
                    ]
                  ]
                : []),
              [
                { text: '🧠 Open Wisdom Mentor', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=wisdom` } }
              ]
            ]
          };
        } else if (item.kind === 'odometer_alert') {
          html = `🏍 <b>${escapeTgHtml(item.title)}</b>\n\n${escapeTgHtml(item.body || item.title)}`;
          plain = `🏍 ${item.title}\n\n${item.body || item.title}`;
          replyMarkup = {
            inline_keyboard: [
              [
                { text: '🏍 Open Journeys & Odometer', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=journeys` } }
              ]
            ]
          };
        } else if (String(item.logPrompt || '').toLowerCase().startsWith('pulse_checkin:')) {
          const targetTbl = String(item.logPrompt).slice('pulse_checkin:'.length).trim() || 'Feelings';
          html = [
            `💭 <b>Quick Pulse Check-In</b>${timeBadge}`,
            '',
            `<b>How are you feeling right now?</b>`,
            `<i>Tap 1 chip below — Vantage automatically correlates your state with your workouts, meals, sleep &amp; sprints:</i>`
          ].join('\n');
          plain = `💭 How are you feeling right now? (${formatTime12hTg(item.scheduledFor)})`;
          const mkPulseBtn = (label, stateVal, score) => {
            const aid = putAction('pulse_quick_log', {
              outboxId: item.id,
              tableName: targetTbl,
              stateLabel: stateVal,
              intensity: score
            });
            return { text: label, callback_data: `act:${aid}` };
          };
          const custAid = putAction('pulse_custom_prompt', { outboxId: item.id, tableName: targetTbl });
          replyMarkup = {
            inline_keyboard: [
              [
                mkPulseBtn('⚡ Energized · 8', 'Energized & sharp', 8),
                mkPulseBtn('😌 Calm & Focused · 7', 'Calm & focused', 7)
              ],
              [
                mkPulseBtn('🙂 Good & Steady · 7', 'Good & steady', 7),
                mkPulseBtn('😐 Neutral · 5', 'Neutral', 5)
              ],
              [
                mkPulseBtn('😮‍💨 Tired / Drained · 4', 'Tired & drained', 4),
                mkPulseBtn('😤 Stressed / Tense · 7', 'Stressed / tense', 7)
              ],
              [
                mkPulseBtn('😔 Low / Heavy · 4', 'Low / a little sad', 4),
                { text: '✍️ Custom + Context', callback_data: `act:${custAid}` }
              ],
              [
                { text: '📊 Feelings Picture', callback_data: 'ui:pulse_card' },
                { text: '⏭ Skip', callback_data: `ro:x:${item.id}` }
              ]
            ]
          };
        } else {
          const vp = item.payload && typeof item.payload === 'object' ? item.payload : {};
          const followBadge =
            vp.followUpCount && vp.followUpMax
              ? ` · <i>Follow-up ${Number(vp.followUpCount)}/${Number(vp.followUpMax)}</i>`
              : '';
          const schedLine = vp.scheduleSummary ? `\n<code>${escapeTgHtml(String(vp.scheduleSummary))}</code>` : '';
          html = `🔔 <b>Vantage Reminder</b>${timeBadge}${followBadge}\n\n<b>${escapeTgHtml(item.title)}</b>${schedLine}${
            item.logPrompt ? `\n<i>Tap Done &amp; Log to record it automatically.</i>` : ''
          }`;
          plain = `🔔 Vantage Reminder (${formatTime12hTg(item.scheduledFor)})\n${item.title}`;
          const topRow = item.logPrompt
            ? [
                { text: '✅ Done & Log', callback_data: `ro:l:${item.id}` },
                { text: '✓ Done', callback_data: `ro:d:${item.id}` },
                { text: '⏭ Skip', callback_data: `ro:x:${item.id}` }
              ]
            : [
                { text: '✅ Done', callback_data: `ro:d:${item.id}` },
                { text: '⏭ Skip', callback_data: `ro:x:${item.id}` }
              ];
          replyMarkup = {
            inline_keyboard: [
              topRow,
              [
                { text: '⏰ 15m', callback_data: `ro:s:${item.id}:15` },
                { text: '⏰ 30m', callback_data: `ro:s:${item.id}:30` },
                { text: '⏰ 1h', callback_data: `ro:s:${item.id}:60` },
                { text: '⏰ 3h', callback_data: `ro:s:${item.id}:180` }
              ]
            ]
          };
        }

        const sent = await tgSendRichMessage(chatId, html, plain, replyMarkup).catch(() => null);
        if (sent?.ok) {
          deliveredIds.push(item.id);
        }
      }
      if (deliveredIds.length > 0) {
        await vantageAckOutbox(linked.token, deliveredIds);
      }
    }
  } finally {
    outboxPollBusy = false;
  }
}

function startOutboxDeliveryLoop() {
  setTimeout(() => {
    void deliverPendingOutboxOnce().catch(() => null);
  }, 3_000);
  const timer = setInterval(() => {
    void deliverPendingOutboxOnce().catch(() => null);
  }, 15_000);
  if (typeof timer.unref === 'function') timer.unref();
}


// ---------------------------------------------------------------------------
// Proactive daily rhythm: morning brief and evening close-the-loop. No model calls.
// ---------------------------------------------------------------------------
/** Sends the brief as Telegram HTML, with the plain text as the fallback. A brief without HTML is escaped here. */
async function sendBriefMessage(chatId, linked, brief) {
  const text = String(brief.text || '');
  const html = typeof brief.html === 'string' && brief.html.trim() ? brief.html : escapeTgHtml(text);
  return tgSendRichMessage(chatId, html, text, briefKeyboard(brief.actions));
}

// ---------------------------------------------------------------------------
// Today in Telegram, one-tap repeats and quiet buttons. Plain text only; every name shown is stored data.
// ---------------------------------------------------------------------------

const QUICK_REPEAT_CACHE_MS = 12 * 3600_000;
const MAX_TODAY_REPEATS = 4;
const quickRepeatCache = new Map(); // token -> { createdAt, trackerName, values }

function putQuickRepeat(trackerName, values) {
  const now = Date.now();
  for (const [k, v] of quickRepeatCache) if (now - v.createdAt > QUICK_REPEAT_CACHE_MS) quickRepeatCache.delete(k);
  const token = randomUUID().slice(0, 8);
  quickRepeatCache.set(token, { createdAt: now, trackerName, values });
  return token;
}

/** The calendar day (YYYY-MM-DD) of a moment in a time zone, or null when the zone is not valid. */
function localDayIn(zone, when = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(when);
    const part = type => parts.find(p => p.type === type)?.value ?? '';
    return `${part('year')}-${part('month')}-${part('day')}`;
  } catch { return null; }
}

/** The day after a YYYY-MM-DD day. Calendar arithmetic only, so no time zone or daylight-saving shift. */
function nextDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

function isDayText(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value);
}

function todayRepeatLabel(chip) {
  const summary = String(chip.label || '').replace(/^Repeat last:\s*/, '');
  return `⚡ Repeat: ${chip.trackerName} — ${summary}`.slice(0, 64);
}

async function handleTodayCommand(chatId, linked) {
  const [today, rhythm] = await Promise.all([
    vantageJsonCall(linked, 'GET', '/api/v1/personal/today'),
    vantageJsonCall(linked, 'GET', '/api/v1/personal/daily-rhythm')
  ]);
  if (!today.ok || !today.data) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not load Today right now.' }); return; }
  const d = today.data;
  const zone = rhythm.data?.timeZone || linked.timeZone || DEFAULT_TZ;
  const lines = [`🗓 Today · ${d.date}`];

  lines.push('', '📅 Calendar');
  if (!d.calendar?.enabled) lines.push('Not connected. Use /cal connect <label>.');
  else if (!d.calendar.events?.length) lines.push('Nothing scheduled.');
  else for (const e of d.calendar.events.slice(0, 8)) {
    lines.push(`${e.allDay ? 'All day' : `${calTime(e.start, zone)}–${calTime(e.end, zone)}`}  ${e.title}`);
  }

  lines.push('', '⏰ Watchdog');
  if (!d.watchdog?.length) lines.push('Nothing overdue or due in the next 7 days.');
  else for (const w of d.watchdog.slice(0, 6)) {
    lines.push(`• ${w.title} — ${w.date} (${w.daysAway < 0 ? `${-w.daysAway}d ago` : w.daysAway === 0 ? 'today' : `in ${w.daysAway}d`})${w.tableName ? ` [${w.tableName}]` : ''}`);
  }

  lines.push('', '🔁 Next Routine Slot');
  if (!d.routines?.length) lines.push('No routine stored yet.');
  for (const r of d.routines.slice(0, 2)) {
    if (r.slot) lines.push(`${r.name}: ${r.slot.title}${r.slot.summary ? ` — ${r.slot.summary}` : ''}`);
    else if (r.ask) lines.push(`${r.name}: ${r.ask.question}`);
  }

  lines.push('', '🎯 Active Goals');
  if (!d.goals?.length) lines.push('No goals set.');
  for (const g of d.goals.slice(0, 5)) {
    lines.push(`• ${g.label} — ${g.target}${g.actual !== null && g.actual !== undefined ? ` · now ${g.actual}${g.unit ? ` ${g.unit}` : ''}` : ''}`);
  }

  lines.push('', '🧭 Stale Trackers');
  if (!d.staleTrackers?.length) lines.push('All tables are up to date.');
  for (const t of d.staleTrackers.slice(0, 3)) {
    lines.push(`• ${t.trackerName} — last logged ${t.lastDay} (${t.daysAgo} days ago)`);
  }

  const keyboard = (d.quickRepeatChips || []).slice(0, MAX_TODAY_REPEATS).map(chip => [{
    text: todayRepeatLabel(chip),
    callback_data: `quickrepeat:${putQuickRepeat(chip.trackerName, chip.lastValues)}`
  }]);
  keyboard.push([{ text: '📊 Visual Card', callback_data: 'ui:card' }]);
  await tgCall('sendMessage', { chat_id: chatId, text: lines.join('\n').slice(0, 4000), reply_markup: { inline_keyboard: keyboard } });
}

async function handleQuickRepeatCallback(chatId, linked, token) {
  const entry = quickRepeatCache.get(token);
  quickRepeatCache.delete(token); // one tap, one row: a second tap on the same button does nothing
  if (!entry || Date.now() - entry.createdAt > QUICK_REPEAT_CACHE_MS) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'That repeat has expired. Send /today for fresh buttons.' });
    return;
  }
  const res = await vantagePostJson(linked, '/api/v1/personal/quick-repeat', { trackerName: entry.trackerName, values: entry.values });
  if (!res.ok || !res.data?.entryId) {
    await tgCall('sendMessage', { chat_id: chatId, text: `Could not repeat that row: ${res.data?.error || 'please try again.'}` });
    return;
  }
  const saved = Object.entries(res.data.values || {})
    .filter(([, value]) => value !== null && value !== '' && !isDayText(value))
    .map(([name, value]) => `${name} ${value}`)
    .join(' · ');
  await tgCall('sendMessage', { chat_id: chatId, text: `✅ Saved today to ${res.data.trackerName}: ${saved || 'row added'}` });
}

async function handleBriefQuietCallback(chatId, linked, action) {
  const cfg = await vantageJsonCall(linked, 'GET', '/api/v1/personal/daily-rhythm');
  if (!cfg.ok || !cfg.data) { await tgCall('sendMessage', { chat_id: chatId, text: 'Could not change your briefs right now.' }); return; }
  let res;
  let done;
  if (action === 'skip') {
    const tomorrow = nextDay(localDayIn(cfg.data.timeZone || DEFAULT_TZ) || localDayIn('UTC'));
    res = await vantageJsonCall(linked, 'POST', '/api/v1/personal/daily-rhythm', { skipDate: tomorrow });
    done = `⏭ No briefs tomorrow (${tomorrow}). They resume the day after.`;
  } else if (action === 'today') {
    // Mute today: no morning or evening brief for the rest of the local day.
    const today = localDayIn(cfg.data.timeZone || DEFAULT_TZ) || localDayIn('UTC');
    res = await vantageJsonCall(linked, 'POST', '/api/v1/personal/daily-rhythm', { skipDate: today });
    done = '🔕 No briefs for the rest of today. They resume tomorrow.';
  } else if (action.startsWith('sec:')) {
    // Mute one section. The name must be one the server lists as a brief section.
    const name = action.slice('sec:'.length);
    const known = Array.isArray(cfg.data.sections) ? cfg.data.sections : [];
    if (!known.includes(name)) { await tgCall('sendMessage', { chat_id: chatId, text: 'That is not a section of your briefs.' }); return; }
    const muted = Array.isArray(cfg.data.mutedSections) ? cfg.data.mutedSections : [];
    res = await vantageJsonCall(linked, 'POST', '/api/v1/personal/daily-rhythm', { mutedSections: [...new Set([...muted, name])] });
    done = '🔕 That part is muted in your briefs. Untick it on the web to bring it back.';
  } else if (action === 'off') {
    res = await vantageJsonCall(linked, 'POST', '/api/v1/personal/daily-rhythm', { enabled: false });
    done = '🔕 Briefs are paused. Send /brief on to turn them back on.';
  } else {
    return;
  }
  await tgCall('sendMessage', { chat_id: chatId, text: res.ok ? done : (res.data?.error || 'Could not change your briefs right now.') });
}

async function handleBriefCommand(chatId, linked, arg) {
  const sub = String(arg || '').trim().toLowerCase();
  if (sub === 'on' || sub === 'off') {
    const res = await vantageJsonCall(linked, 'POST', '/api/v1/personal/daily-rhythm', { enabled: sub === 'on' });
    await tgCall('sendMessage', { chat_id: chatId, text: res.ok ? (sub === 'on' ? '✅ Daily briefs are on.' : '🔕 Daily briefs are off.') : (res.data?.error || 'Could not change this right now.') });
    return;
  }
  let kind = sub === 'morning' || sub === 'evening' ? sub : '';
  if (!kind) {
    const cfg = await vantageJsonCall(linked, 'GET', '/api/v1/personal/daily-rhythm');
    const zone = cfg.data?.timeZone || DEFAULT_TZ;
    let hour = 0;
    try { hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(new Date())); } catch { /* keep 0 */ }
    kind = hour < 15 ? 'morning' : 'evening';
  }
  const res = await vantageJsonCall(linked, 'GET', `/api/v1/personal/daily-rhythm/brief?kind=${kind}`);
  if (!res.ok || !res.data?.text) { await tgCall('sendMessage', { chat_id: chatId, text: res.data?.error || 'Could not build your brief right now.' }); return; }
  await sendBriefMessage(chatId, linked, res.data);
}

// Briefs already sent in this process. Several linked owners may share one chat: the first owner's brief goes out, the rest are marked sent.
const sentBriefLedger = createSentBriefLedger();

let dailyRhythmBusy = false;
async function runDailyRhythmOnce() {
  if (dailyRhythmBusy) return;
  dailyRhythmBusy = true;
  try {
    sentBriefLedger.sweep();
    const store = loadLinks();
    for (const [tgUserId, linked] of Object.entries(store.users || {})) {
      try {
        if (!linked || !linked.token) continue;
        const chatId = linked.chatId || Number(tgUserId);
        if (!chatId || !Number.isFinite(Number(chatId))) continue;
        const cfg = await vantageJsonCall(linked, 'GET', '/api/v1/personal/daily-rhythm');
        const kind = cfg.ok ? cfg.data?.due : null;
        if (kind !== 'morning' && kind !== 'evening') continue;
        const brief = await vantageJsonCall(linked, 'GET', `/api/v1/personal/daily-rhythm/brief?kind=${kind}`);
        if (!brief.ok || !brief.data?.text) continue;
        const date = String(brief.data.date || '');
        await deliverBriefOnce({
          ledger: sentBriefLedger,
          chatId,
          kind,
          date,
          send: () => sendBriefMessage(chatId, linked, brief.data).catch(() => null),
          recordSent: () => vantageJsonCall(linked, 'POST', '/api/v1/personal/daily-rhythm', { markSentKind: kind, markSentDate: date })
        });
      } catch (err) {
        console.error('[vantage-telegram] daily rhythm error:', err instanceof Error ? err.message : String(err));
      }
    }
  } finally {
    dailyRhythmBusy = false;
  }
}

function startDailyRhythmLoop() {
  setTimeout(() => { void runDailyRhythmOnce().catch(() => null); }, 20_000);
  const timer = setInterval(() => { void runDailyRhythmOnce().catch(() => null); }, 15 * 60_000);
  if (typeof timer.unref === 'function') timer.unref();
}

async function vantageTurnStream(token, text, timeZone = DEFAULT_TZ, onProgress = undefined) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/chat`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify({
      message: String(text ?? '').slice(0, 3900),
      zone: timeZone,
      voice: false,
      stream: true
    }),
    signal: AbortSignal.timeout(115_000)
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.error || `Vantage HTTP ${res.status}`);
  }

  const contentType = String(res.headers.get('content-type') || '');
  if (!contentType.includes('text/event-stream') || !res.body) {
    const data = await res.json().catch(() => ({}));
    return {
      ...data,
      saved: Boolean(data.undo || data.saved),
      hasPending: Boolean(data.pending || data.hasPending)
    };
  }

  const decoder = new TextDecoder();
  let buf = '';
  let finalTurn = null;
  let streamedReply = '';

  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nlIdx;
    while ((nlIdx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nlIdx).trim();
      buf = buf.slice(nlIdx + 1);
      if (!line.startsWith('data:')) continue;
      const rawJson = line.slice(5).trim();
      if (!rawJson) continue;
      let ev;
      try {
        ev = JSON.parse(rawJson);
      } catch {
        continue;
      }
      if (ev.type === 'reply' && typeof ev.text === 'string') {
        streamedReply = ev.text;
      } else if (ev.type === 'done' && ev.turn) {
        finalTurn = ev.turn;
      }
      if (onProgress && ev.type !== 'done') {
        try {
          await onProgress(ev);
        } catch {
          /* ignore status callback errors */
        }
      }
    }
  }

  const data = finalTurn || { reply: streamedReply || 'Done.' };
  return {
    ...data,
    saved: Boolean(data.undo || data.saved),
    hasPending: Boolean(data.pending || data.hasPending)
  };
}

async function vantageEvaluateTargets(token, objective = '', timeZone = DEFAULT_TZ) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/targets/evaluate`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify({
      ...(objective ? { objective: objective.slice(0, 380) } : {}),
      zone: timeZone
    }),
    signal: AbortSignal.timeout(95_000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Target evaluation HTTP ${res.status}`);
  return data.proposal;
}

async function vantageApplyTargets(token, proposalId, selectedIds = undefined) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/targets/apply`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify({
      proposalId,
      ...(Array.isArray(selectedIds) ? { selectedIds } : {})
    }),
    signal: AbortSignal.timeout(30_000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Apply HTTP ${res.status}`);
  return data;
}

async function vantageSignal(token, exchangeId, kind, note = '') {
  if (!exchangeId) return false;
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/chat/signal`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify({
      exchangeId,
      kind,
      ...(note ? { note: note.slice(0, 480) } : {})
    }),
    signal: AbortSignal.timeout(10_000)
  }).catch(() => null);
  return Boolean(res?.ok);
}

async function vantageSnapshot(token, timeZone = DEFAULT_TZ) {
  const res = await fetch(
    `${VANTAGE_LOCAL_URL}/api/v1/devices/snapshot?zone=${encodeURIComponent(timeZone)}`,
    {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000)
    }
  );
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

// ---------------------------------------------------------------------------
// Multimodal Vertex Helper (QR / Barcode / Product Label Vision / Voice Notes)
// ---------------------------------------------------------------------------
function spawnVertexJson(payloadObj) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'node',
      [VERTEX_ADAPTER_PATH],
      { maxBuffer: 8 * 1024 * 1024, timeout: 45_000, env: process.env },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const parsed = JSON.parse(String(stdout).trim());
          if (parsed && parsed.ok === false) {
            return reject(new Error(parsed.errorType || `Vertex stage ${parsed.stage || 'error'}`));
          }
          const content =
            parsed?.response?.choices?.[0]?.message?.content ??
            parsed?.choices?.[0]?.message?.content ??
            parsed?.content ??
            '';
          const model = parsed?.response?.model ?? parsed?.model ?? null;
          resolve({ ...parsed, content, model });
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
    child.stdin?.write(JSON.stringify(payloadObj));
    child.stdin?.end();
  });
}

async function decodeBarcodesWithZbar(imagePath) {
  try {
    const { stdout } = await execFileAsync('zbarimg', ['--quiet', imagePath], { timeout: 6_000 });
    const lines = String(stdout)
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    return lines.map(line => {
      const idx = line.indexOf(':');
      return idx > 0 ? { symbology: line.slice(0, idx), value: line.slice(idx + 1) } : { symbology: 'CODE', value: line };
    });
  } catch {
    return [];
  }
}

async function lookupOpenFoodFacts(barcode) {
  const digits = String(barcode || '').trim().match(/\b(\d{8,14})\b/)?.[1] || '';
  if (!digits) return null;
  try {
    const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(digits)}.json`, {
      headers: { 'User-Agent': 'VantageChannelAdapter/1.0' },
      signal: AbortSignal.timeout(7_000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.status !== 1 || !data?.product) return null;
    const p = data.product;
    const n = p.nutriments || {};
    return {
      barcode: digits,
      name: [p.brands, p.product_name].filter(Boolean).join(' ').trim() || p.product_name || digits,
      servingSize: p.serving_size || '100 g',
      per100g: {
        energy: n['energy-kcal_100g'] ?? null,
        protein: n.proteins_100g ?? null,
        carbs: n.carbohydrates_100g ?? null,
        fat: n.fat_100g ?? null,
        fiber: n.fiber_100g ?? null
      },
      perServing: {
        energy: n['energy-kcal_serving'] ?? null,
        protein: n.proteins_serving ?? null,
        carbs: n.carbohydrates_serving ?? null,
        fat: n.fat_serving ?? null,
        fiber: n.fiber_serving ?? null
      }
    };
  } catch {
    return null;
  }
}

function summarizeTablesForScanner(snapshot) {
  return (snapshot?.tables ?? []).map(t => ({
    table: t.name,
    keyField: t.keyField,
    qtyField: t.qtyField,
    unitField: t.unitField,
    fields: (t.fields ?? []).map(f => `${f.name}(${f.label}${f.unit ? ',' + f.unit : ''})`)
  }));
}

async function transcribeTelegramAudio(buffer, mimeType = 'audio/ogg') {
  const resp = await spawnVertexJson({
    model: 'gemini-3-flash-preview',
    temperature: 0.1,
    max_tokens: 600,
    messages: [
      {
        role: 'system',
        content: 'Transcribe this voice message verbatim into clean plain text (numbers as digits, units preserved). Return ONLY the transcript text.'
      },
      {
        role: 'user',
        content: 'Transcribe audio:',
        inlineParts: [{ mimeType, data: buffer.toString('base64') }]
      }
    ]
  });
  return String(resp?.content ?? '').trim();
}

function extractQrChallengeFromRaw(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return null;
  const m = /(?:[?&]start=qrl_|[?&]qrl=|^qrl_|vantage-qr-login:)([0-9a-f]{16,64})\b/i.exec(s);
  return m && m[1] ? m[1].toLowerCase() : null;
}

function extractVantageRelPathFromRawUrl(rawText) {
  const s = String(rawText || '').trim();
  if (!/^https?:\/\//i.test(s) || /\s/.test(s)) return null;
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return null;
  }
  for (const base of [VANTAGE_PUBLIC_URL, VANTAGE_LOCAL_URL]) {
    if (!base) continue;
    try {
      const b = new URL(base);
      if (b.host.toLowerCase() === parsed.host.toLowerCase()) {
        if (parsed.pathname.startsWith('/api/v1/devices/launch')) return '/personal-dashboard';
        return `${parsed.pathname || '/personal-dashboard'}${parsed.search || ''}${parsed.hash || ''}`;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function analyzeTelegramPhoto(buffer, caption, snapshot, mimeType = 'image/jpeg') {
  const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
  const tmpImg = join(tmpdir(), `vantage-tg-img-${randomUUID()}.${ext}`);
  writeFileSync(tmpImg, buffer, { mode: 0o600 });
  let codes = [];
  let barcodeProduct = null;
  try {
    codes = await decodeBarcodesWithZbar(tmpImg);
    for (const c of codes) {
      const qrl = extractQrChallengeFromRaw(c.value);
      if (qrl) {
        return { mode: 'qr_login', challengeId: qrl, summaryForUser: 'Vantage Browser Sign-In QR detected.' };
      }
      const relPath = extractVantageRelPathFromRawUrl(c.value);
      if (relPath) {
        return { mode: 'website_launch', relativePath: relPath, targetUrl: c.value, summaryForUser: `Vantage page detected (${relPath}).` };
      }
      barcodeProduct = await lookupOpenFoodFacts(c.value);
      if (barcodeProduct) break;
    }
  } finally {
    try { unlinkSync(tmpImg); } catch { /* ignore */ }
  }

  const visionRes = await spawnVertexJson({
    model: 'gemini-3.1-pro-preview',
    temperature: 0.1,
    max_tokens: 1024,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: [
          'You inspect an image sent by a user to their personal data-tracking assistant.',
          'The image may be: (A) a digital 7-segment LCD monitor (such as an Omron blood pressure cuff showing stacked SYS, DIA, PULSE integers) or a multi-row diagnostic/lab sheet, (B) a packaged product nutrition/specification label, (C) a QR code or barcode, or (D) a direct photo of items or notes.',
          'Match extracted field values strictly to the user workspace table schemas provided.',
          'If the image is a digital meter display (e.g. stacked SYS/DIA/PULSE readings) or tabular report matching a table directly without portion scaling, set mode="direct_structured" and populate "fieldValues" (or "multiRows" if multiple rows) with exact field names from that table.',
          'Return JSON ONLY with shape:',
          '{"mode":"direct_structured"|"structured_label"|"direct_turn","table":"matching table name or empty","itemName":"reading or item title","basisAmount":number,"basisUnit":"g|ml|serving|scoop|piece|count|reading","servingNote":"optional note","fieldValues":{"<tableFieldName>":number|string},"multiRows":[{"<tableFieldName>":number|string}],"portionStatedInCaption":boolean,"naturalLogCommand":"complete plain-English command to log this reading with exact field numbers","summaryForUser":"concise 2-line summary of what was read"}'
        ].join('\n')
      },
      {
        role: 'user',
        content: JSON.stringify({
          userCaption: caption || '',
          decodedCodes: codes,
          barcodeDatabaseMatch: barcodeProduct,
          userTables: summarizeTablesForScanner(snapshot)
        }),
        inlineParts: [{ mimeType: mimeType || 'image/jpeg', data: buffer.toString('base64') }]
      }
    ]
  });

  try {
    const raw = String(visionRes?.content ?? '').trim();
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    return JSON.parse(s >= 0 && e > s ? raw.slice(s, e + 1) : raw);
  } catch {
    return null;
  }
}

async function analyzeScannedCode(rawCode, snapshot) {
  const cleanCode = String(rawCode ?? '').trim();
  if (!cleanCode) return null;
  const qrl = extractQrChallengeFromRaw(cleanCode);
  if (qrl) {
    return { mode: 'qr_login', challengeId: qrl, scannedCode: cleanCode, summaryForUser: 'Approve sign-in on browser?' };
  }
  const relPath = extractVantageRelPathFromRawUrl(cleanCode);
  if (relPath) {
    return { mode: 'website_launch', relativePath: relPath, scannedCode: cleanCode, summaryForUser: `Open ${relPath} signed in` };
  }
  const barcodeProduct = await lookupOpenFoodFacts(cleanCode);

  const codeRes = await spawnVertexJson({
    model: barcodeProduct ? 'gemini-3-flash-preview' : 'gemini-3.1-pro-preview',
    temperature: 0.1,
    max_tokens: 900,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: [
          'You interpret a live camera QR code or product barcode scanned inside a personal data-tracking app.',
          'Using any matched barcode database product record or structured text/URL inside the QR payload, map values strictly to the user workspace table schemas.',
          'If the barcode/QR is an unknown numeric product code with no database match, set mode="unknown_code" and ask the user to snap the product nutrition/spec label photo.',
          'Return JSON ONLY with shape:',
          '{"mode":"structured_label"|"direct_turn"|"unknown_code","table":"matching table name or empty","itemName":"product or item name","basisAmount":number,"basisUnit":"g|ml|serving|scoop|piece|count","servingNote":"e.g. 1 serving (30g) or per 100g","fieldValues":{"<tableFieldName>":number},"naturalLogCommand":"complete plain-English command to log 1x basis of this item","summaryForUser":"concise 2-line summary of what was decoded"}'
        ].join('\n')
      },
      {
        role: 'user',
        content: JSON.stringify({
          scannedCode: cleanCode,
          barcodeDatabaseMatch: barcodeProduct,
          userTables: summarizeTablesForScanner(snapshot)
        })
      }
    ]
  });

  try {
    const raw = String(codeRes?.content ?? '').trim();
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    const parsed = JSON.parse(s >= 0 && e > s ? raw.slice(s, e + 1) : raw);
    return { ...parsed, scannedCode: cleanCode, matchedDatabase: Boolean(barcodeProduct) };
  } catch {
    return null;
  }
}

async function renderSnapshotPng(snapshot, headline) {
  const outPng = join(tmpdir(), `vantage-card-${randomUUID()}.png`);
  await new Promise((resolve, reject) => {
    const child = execFile('python3', [CARD_RENDERER_PATH, outPng], { timeout: 10_000 }, err => {
      if (err) return reject(err);
      resolve(null);
    });
    child.stdin?.write(JSON.stringify({ ...snapshot, headline }));
    child.stdin?.end();
  });
  return outPng;
}

async function renderEntrySyncPng(visualPayload, username = '') {
  const outPng = join(tmpdir(), `vantage-sync-card-${randomUUID()}.png`);
  await new Promise((resolve, reject) => {
    const child = execFile('python3', [CARD_RENDERER_PATH, outPng], { timeout: 10_000 }, err => {
      if (err) return reject(err);
      resolve(null);
    });
    child.stdin?.write(JSON.stringify({ mode: 'entry_sync', username, ...visualPayload }));
    child.stdin?.end();
  });
  return outPng;
}

async function renderPulsePicturePng(picturePayload, username = '') {
  const outPng = join(tmpdir(), `vantage-pulse-card-${randomUUID()}.png`);
  await new Promise((resolve, reject) => {
    const child = execFile('python3', [CARD_RENDERER_PATH, outPng], { timeout: 10_000 }, err => {
      if (err) return reject(err);
      resolve(null);
    });
    child.stdin?.write(JSON.stringify({ mode: 'pulse_picture', username, ...picturePayload }));
    child.stdin?.end();
  });
  return outPng;
}

async function renderDigestPng(visualPayload, username = '', mode = 'eod_summary') {
  const outPng = join(tmpdir(), `vantage-digest-card-${randomUUID()}.png`);
  await new Promise((resolve, reject) => {
    const child = execFile('python3', [CARD_RENDERER_PATH, outPng], { timeout: 12_000 }, err => {
      if (err) return reject(err);
      resolve(null);
    });
    child.stdin?.write(JSON.stringify({ ...visualPayload, mode, username }));
    child.stdin?.end();
  });
  return outPng;
}

async function showQuickPresetsMenu(chatId, linked) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/quick-presets`, {
    headers: { authorization: `Bearer ${linked.token}` },
    signal: AbortSignal.timeout(8_000)
  }).catch(() => null);
  const data = res && res.ok ? await res.json().catch(() => ({})) : {};
  const presets = Array.isArray(data.presets) ? data.presets : [];

  const rows = [];
  for (let i = 0; i < Math.min(10, presets.length); i += 2) {
    const pair = presets.slice(i, i + 2).map(p => ({
      text: `⚡ ${String(p.label).slice(0, 26)}`,
      callback_data: `ql:${p.id}`
    }));
    rows.push(pair);
  }
  rows.push([
    { text: '▶ Live Session Runner', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=session` } },
    { text: '🔮 ETAs & Insights', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=insights` } }
  ]);

  const intro = presets.length
    ? `⚡ <b>1-Tap Quick Log</b> <i>(0s latency · ₹0 AI tokens)</i>\nTap any preset below to log immediately for today (${escapeTgHtml(tz)}):`
    : '⚡ <b>Quick Log &amp; Live Session</b>\nAs you log items across days, your top recurring staples appear here automatically as 1-tap buttons — or pin any preset inside the Mini App!';

  await tgSendRichMessage(chatId, intro, '1-Tap Quick Log: tap any preset below to log immediately.', {
    inline_keyboard: rows
  });
}

async function showInsightsAndForecastsMessage(chatId, linked) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const [fcRes, corrRes, upRes, careRes] = await Promise.all([
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/forecasts?zone=${encodeURIComponent(tz)}`, {
      headers: { authorization: `Bearer ${linked.token}` },
      signal: AbortSignal.timeout(10_000)
    }).catch(() => null),
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/insights/correlations?limit=4`, {
      headers: { authorization: `Bearer ${linked.token}` },
      signal: AbortSignal.timeout(10_000)
    }).catch(() => null),
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/insights/upcoming-dates?days=35&zone=${encodeURIComponent(tz)}`, {
      headers: { authorization: `Bearer ${linked.token}` },
      signal: AbortSignal.timeout(10_000)
    }).catch(() => null),
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/family-care`, {
      headers: { authorization: `Bearer ${linked.token}` },
      signal: AbortSignal.timeout(8_000)
    }).catch(() => null)
  ]);

  const fcData = fcRes && fcRes.ok ? await fcRes.json().catch(() => ({})) : {};
  const corrData = corrRes && corrRes.ok ? await corrRes.json().catch(() => ({})) : {};
  const upData = upRes && upRes.ok ? await upRes.json().catch(() => ({})) : {};
  const careData = careRes && careRes.ok ? await careRes.json().catch(() => ({})) : {};

  const hLines = [`🔮 <b>Vantage Intelligence &amp; Exact ETAs</b>`];
  const pLines = [`🔮 Vantage Intelligence & Exact ETAs`];

  const forecasts = Array.isArray(fcData.forecasts) ? fcData.forecasts.slice(0, 6) : [];
  if (forecasts.length) {
    hLines.push('', '<b>🎯 Goal Trajectory &amp; Arrival Dates:</b>');
    pLines.push('', '🎯 Goal Trajectory & Arrival Dates:');
    for (const f of forecasts) {
      const u = f.unit ? ` ${f.unit}` : '';
      const tgt = f.comparator === 'between' && f.targetHigh != null
        ? `${f.targetValue}–${f.targetHigh}${u}`
        : `${f.comparator === 'at-most' ? '≤' : '≥'} ${f.targetValue}${u}`;
      const eta = f.status === 'achieved'
        ? 'Achieved ✓'
        : f.etaDate
          ? `ETA ${f.etaDate} (${f.daysRemaining}d)`
          : f.status === 'steady' ? 'Steady' : 'Adjust pace';
      const pace = `${f.velocityPerWeek > 0 ? '+' : ''}${f.velocityPerWeek}${u}/wk`;
      hLines.push(`• <b>${escapeTgHtml(f.label)}</b>: ${escapeTgHtml(String(f.currentValue) + u)} → ${escapeTgHtml(tgt)} · <code>${escapeTgHtml(eta)}</code> <i>(${escapeTgHtml(pace)})</i>`);
      pLines.push(`• ${f.label}: ${f.currentValue}${u} -> ${tgt} | ${eta} (${pace})`);
    }
  }

  const corrs = Array.isArray(corrData.correlations) ? corrData.correlations.slice(0, 3) : [];
  if (corrs.length) {
    hLines.push('', '<b>🧬 Cross-Table Root-Cause Discoveries:</b>');
    pLines.push('', '🧬 Cross-Table Root-Cause Discoveries:');
    for (const c of corrs) {
      hLines.push(`• ${escapeTgHtml(c.summary)}`);
      pLines.push(`• ${c.summary}`);
    }
  }

  const upcoming = Array.isArray(upData.items) ? upData.items.slice(0, 4) : [];
  if (upcoming.length) {
    hLines.push('', '<b>📅 Upcoming Deadlines &amp; Reviews:</b>');
    pLines.push('', '📅 Upcoming Deadlines & Reviews:');
    for (const u of upcoming) {
      hLines.push(`• <b>${escapeTgHtml(u.title)}</b> (${escapeTgHtml(u.tableName)}) — <code>${escapeTgHtml(u.targetDate)}</code> (${escapeTgHtml(u.daysAwayLabel)})`);
      pLines.push(`• ${u.title} (${u.tableName}) — ${u.targetDate} (${u.daysAwayLabel})`);
    }
  }

  const sharedWithMe = Array.isArray(careData.sharedWithMe) ? careData.sharedWithMe : [];
  if (sharedWithMe.length) {
    hLines.push('', '<b>👨‍👩‍👦 Family Care Circle:</b>');
    pLines.push('', '👨‍👩‍👦 Family Care Circle:');
    for (const s of sharedWithMe) {
      const tbls = (s.sharedSnapshot && Array.isArray(s.sharedSnapshot.tables)) ? s.sharedSnapshot.tables : [];
      const summary = tbls.map(t => {
        const m0 = t.metrics && t.metrics[0];
        return m0 ? `${t.tableName}: ${m0.latestValue}${m0.unit ? ' ' + m0.unit : ''}` : t.tableName;
      }).join(' · ');
      hLines.push(`• <b>${escapeTgHtml(s.ownerDisplayName)}</b> (${escapeTgHtml(s.relationLabel)}): ${escapeTgHtml(summary || 'Active')}`);
      pLines.push(`• ${s.ownerDisplayName} (${s.relationLabel}): ${summary || 'Active'}`);
    }
  }

  await tgSendRichMessage(chatId, hLines.join('\n').slice(0, 3800), pLines.join('\n').slice(0, 3800), {
    inline_keyboard: [
      [
        { text: '🌙 Send EOD Card', callback_data: 'ui:eod_card' },
        { text: '📊 Weekly Executive Card', callback_data: 'ui:weekly_card' }
      ],
      [
        { text: '🔮 Open Insights, Valuations & Family Care', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=insights` } }
      ]
    ]
  });
}

// ---------------------------------------------------------------------------
// Capability Awareness Detector & Rich Capability Guide
// ---------------------------------------------------------------------------
function isPureCapabilityInquiry(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 260) return false;
  // Never intercept actual logging commands with quantities or action verbs
  if (/\b(\d+\s*(?:g|gm|grams?|kg|ml|scoop|scoops|egg|eggs|chapati|bread|kcal|reps?|sets?)|add\s+\d|log\s+\d|ate\s+|had\s+|update\s+my)\b/i.test(t)) {
    return false;
  }
  const asksAboutChannelFeature =
    /\b(can\s+(?:you|i|this\s+bot|vantage)|do\s+you\s+(?:support|have|read|scan|accept)|are\s+you\s+able|have\s+capabilit|capabilit(?:y|ies)|what\s+(?:all\s+)?can\s+(?:you|this\s+bot)\s+do|how\s+(?:do\s+i|to)\s+scan)\b/i.test(t) &&
    /\b(scan|qr|barcode|bar\s+code|photo|photos|image|images|picture|pictures|camera|label|voice|audio|mini\s*app|capabilit|feature|support|do)\b/i.test(t);

  const asksDontHaveScanner =
    /\b(don'?t|do\s+not|doesn'?t|no)\s+have\s+(?:the\s+)?capabilit/i.test(t) ||
    /\b(?:scan|read)\s+(?:qr|barcode|bar\s+code|photos?|images?)\b.*\?$/i.test(t);

  return asksAboutChannelFeature || asksDontHaveScanner;
}

async function sendCapabilitiesGuide(chatId, linked, statusMsgId = null) {
  const html = [
    `⚡ <b>Vantage Multimodal & Mini App Capabilities</b>`,
    linked ? `<i>Connected to ${escapeTgHtml(linked.username)}</i>` : '',
    '',
    `<b>1. 📷 Photo, Barcode & QR Scanning in Chat</b>`,
    `Send any photo (or uncompressed image file) right here — product <b>barcodes</b>, <b>QR codes</b>, <b>nutrition/spec tables</b>, or direct item photos. Vantage decodes barcodes via <code>zbar</code> + OpenFoodFacts and reads labels with Gemini Vision, giving you 1-tap <b>½× · 1× · 1.5× · 2× · Custom</b> buttons.`,
    '',
    `<b>2. 📱 Live Camera QR Scanner in Mini App</b>`,
    `Tap <b>📱 Open Dashboards</b> below and tap <b>📷 Scan QR</b> at the top for live camera QR/barcode scanning + instant logging.`,
    '',
    `<b>3. 🎯 Target Evaluation & Goal Realignment</b>`,
    `Send <code>/align</code> (or tap <b>🎯 Align Targets</b>) anytime your baseline shifts or your goal changes (e.g. <i>progress recalibration</i>, <i>maintenance</i>, <i>balanced health</i>). Pro reasoning audits every target and waits for your 1-tap approval.`,
    '',
    `<b>4. 🎙 Voice Notes & Rapid Multi-Message Batching</b>`,
    `Send voice notes hands-free or fire multiple text messages back-to-back — Vantage groups them automatically and edits a live status indicator as it works.`,
    '',
    `<b>5. 📊 Full Interactive Charts & 3D Body/Region Map</b>`,
    `Open any saved or auto-generated tracker dashboard inside Telegram with zero login.`
  ].filter(Boolean).join('\n');

  const kb = {
    inline_keyboard: [
      [
        { text: '📱 Open Dashboards & 📷 Scan QR', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/` } }
      ],
      [
        { text: '🎯 Align Targets', callback_data: 'ui:align' },
        { text: '⚡ Quick Log', callback_data: 'ui:tables' }
      ],
      [
        { text: '📲 iPhone Auto-Sync (/ios)', callback_data: 'ui:ios_setup' },
        { text: '📊 Visual Card', callback_data: 'ui:card' }
      ]
    ]
  };

  if (statusMsgId) {
    await tgEditRichMessage(chatId, statusMsgId, html, '', kb);
  } else {
    await tgSendRichMessage(chatId, html, html.replace(/<[^>]+>/g, ''), kb);
  }
}

// ---------------------------------------------------------------------------
// Interactive Short-Lived Callback Action Cache (for 1-Tap Buttons & ForceReply)
// ---------------------------------------------------------------------------
const actionCache = new Map(); // id -> { createdAt, kind, payload }
const pendingPrompts = new Map(); // chatId -> { expiresAt, buildCommand: (userInput) => string }

function putAction(kind, payload) {
  const now = Date.now();
  for (const [k, v] of actionCache) {
    if (now - v.createdAt > 12 * 3600_000) actionCache.delete(k);
  }
  const id = randomUUID().slice(0, 8);
  actionCache.set(id, { createdAt: now, kind, payload });
  return id;
}

function defaultActionKeyboard({
  saved = false,
  hasPending = false,
  needsAnswer = false,
  clarifyOptions = [],
  exchangeId = '',
  previewId = '',
  previewTitle = '',
  savePreviewAid = ''
}) {
  const extraClarifyRows = [];
  if (Array.isArray(clarifyOptions) && clarifyOptions.length > 0) {
    const cleanOpts = clarifyOptions.map(o => String(o ?? '').trim()).filter(Boolean).slice(0, 6);
    for (let i = 0; i < cleanOpts.length; i += 2) {
      extraClarifyRows.push(
        cleanOpts.slice(i, i + 2).map(opt => {
          const aid = putAction('run_cmd', { cmd: opt });
          return { text: `👉 ${opt.slice(0, 26)}`, callback_data: `act:${aid}` };
        })
      );
    }
  } else if (needsAnswer && !hasPending && !saved) {
    extraClarifyRows.push([{ text: '✍️ Tap to Reply & Complete Entry', callback_data: 'ui:quick_reply' }]);
  }

  const previewRows = [];
  if (previewId) {
    const shortLbl = previewTitle ? previewTitle.slice(0, 18) : 'Generated View';
    const row = [
      {
        text: `📊 Open ${shortLbl}`,
        web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?preview=${encodeURIComponent(previewId)}` }
      }
    ];
    if (savePreviewAid) {
      row.push({ text: '📌 Save Dashboard', callback_data: `act:${savePreviewAid}` });
    }
    previewRows.push(row);
  }

  if (hasPending) {
    return {
      inline_keyboard: [
        ...extraClarifyRows,
        ...previewRows,
        [
          { text: '✅ Confirm & Save', callback_data: 'cmd:yes' },
          { text: '❌ Cancel', callback_data: 'cmd:no' }
        ],
        [{ text: '📊 Visual Card', callback_data: 'ui:card' }]
      ]
    };
  }
  const row1 = [];
  if (saved) row1.push({ text: '↩️ Undo', callback_data: 'cmd:undo' });
  row1.push({ text: '📊 Visual Card', callback_data: 'ui:card' });
  row1.push({ text: '⚡ Quick Log', callback_data: 'ui:tables' });

  const bottomRow = [
    {
      text: '📱 Dashboards & 📷 QR',
      web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/` }
    },
    {
      text: '🎯 Align',
      callback_data: 'ui:align'
    }
  ];
  if (exchangeId) {
    const sigDown = putAction('chat_signal', { exchangeId, kind: 'thumb-down' });
    bottomRow.push({ text: '🛠 Flag', callback_data: `act:${sigDown}` });
  }

  return {
    inline_keyboard: [
      ...extraClarifyRows,
      ...previewRows,
      row1,
      bottomRow
    ]
  };
}

function smartStepForField(field, currentVal) {
  const u = String(field.unit || '').toLowerCase();
  if (u === 'kg' || u === 'lb' || u === 'lbs') return 2.5;
  if (u === 'g' || u === 'ml') return currentVal >= 100 ? 50 : 10;
  if (field.type === 'count' || currentVal <= 25) return 1;
  return 5;
}

function formatScaledLogCommand(itemData, multiplier) {
  const amt = Math.round((Number(itemData.basisAmount || 1) * multiplier + Number.EPSILON) * 100) / 100;
  const unit = itemData.basisUnit || 'serving';
  const fv = itemData.fieldValues || {};
  const pairs = Object.entries(fv)
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .map(([k, v]) => `${k} ${Math.round((v * multiplier + Number.EPSILON) * 100) / 100}`)
    .join(', ');
  const tbl = itemData.table ? ` to ${itemData.table}` : '';
  return `Add ${amt} ${unit} ${itemData.itemName}${tbl}${pairs ? ` (${pairs})` : ''}`;
}

// ---------------------------------------------------------------------------
// Per-Chat Multi-Message Coalescer + Active-Turn Queue + Live Editing Status Bubble
// ---------------------------------------------------------------------------
// chatId -> {
//   tgUserId,
//   batchParts: string[],
//   firstAt: number,
//   timer: NodeJS.Timeout | null,
//   batchStatusMsgId: number | null,
//   batchStatusPending: Promise<number | null> | null,
//   running: boolean,
//   activeStatusUpdater: (() => void) | null,
//   queuedParts: string[]
// }
const chatPipelines = new Map();

function getChatPipeline(chatId, tgUserId) {
  let state = chatPipelines.get(chatId);
  if (!state) {
    state = {
      tgUserId,
      batchParts: [],
      firstAt: 0,
      timer: null,
      batchStatusMsgId: null,
      batchStatusPending: null,
      running: false,
      activeStatusUpdater: null,
      queuedParts: []
    };
    chatPipelines.set(chatId, state);
  }
  state.tgUserId = tgUserId;
  return state;
}

function ensureBatchStatusBubble(chatId, state, htmlText) {
  if (state.batchStatusMsgId) {
    void tgEditRichMessage(chatId, state.batchStatusMsgId, htmlText);
    return;
  }
  if (!state.batchStatusPending) {
    state.batchStatusPending = tgSendRichMessage(chatId, htmlText, htmlText.replace(/<[^>]+>/g, ''))
      .then(res => {
        const mid = res?.result?.message_id ?? null;
        state.batchStatusMsgId = mid;
        return mid;
      })
      .catch(() => null);
  } else {
    state.batchStatusPending.then(mid => {
      if (mid && !state.running) {
        void tgEditRichMessage(chatId, mid, htmlText);
      }
    });
  }
}

function isStandaloneDecisionToken(text) {
  return /^(yes|y|yep|yeah|ok|okay|confirm|approve|save|no|nope|cancel|discard)$/i.test(String(text || '').trim());
}

function takeNextCoalescedSlice(queue) {
  if (!queue.length) return [];
  if (isStandaloneDecisionToken(queue[0])) {
    return [queue.shift()];
  }
  const out = [];
  while (queue.length > 0 && !isStandaloneDecisionToken(queue[0])) {
    out.push(queue.shift());
  }
  return out;
}

function enqueueCoalescedTurn(chatId, tgUserId, textSegment, { immediate = false } = {}) {
  const trimmed = String(textSegment ?? '').trim();
  if (!trimmed) return;
  const state = getChatPipeline(chatId, tgUserId);
  const isDecision = isStandaloneDecisionToken(trimmed);

  // If a turn is ALREADY running for this chat, queue follow-up messages cleanly for the next batch!
  if (state.running) {
    state.queuedParts.push(trimmed);
    if (state.activeStatusUpdater) {
      state.activeStatusUpdater();
    }
    return;
  }

  // Never concatenate a standalone yes/no confirmation onto a separate non-confirmation message!
  if (isDecision) {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.batchParts.length > 0) {
      const priorParts = state.batchParts.splice(0);
      state.queuedParts.push(trimmed);
      const inheritedMsgIdPromise = state.batchStatusPending || Promise.resolve(state.batchStatusMsgId);
      state.batchStatusMsgId = null;
      state.batchStatusPending = null;
      void runPipelineTurn(chatId, tgUserId, priorParts, inheritedMsgIdPromise);
      return;
    }
    void runPipelineTurn(chatId, tgUserId, [trimmed], Promise.resolve(null));
    return;
  }

  const now = Date.now();
  if (state.batchParts.length === 0) {
    state.firstAt = now;
  }
  state.batchParts.push(trimmed);
  if (state.timer) clearTimeout(state.timer);

  if (immediate) {
    const parts = state.batchParts.splice(0);
    const inheritedMsgIdPromise = state.batchStatusPending || Promise.resolve(state.batchStatusMsgId);
    state.batchStatusMsgId = null;
    state.batchStatusPending = null;
    void runPipelineTurn(chatId, tgUserId, parts, inheritedMsgIdPromise);
    return;
  }

  const count = state.batchParts.length;
  const bubbleHtml = count === 1
    ? `⏳ <b>Got your message</b> — <i>waiting briefly in case you're sending more…</i>`
    : `📥 <b>Grouped ${count} messages together</b> — <i>waiting briefly in case you're still typing…</i>`;
  ensureBatchStatusBubble(chatId, state, bubbleHtml);

  const elapsed = now - state.firstAt;
  const waitMs = Math.max(450, Math.min(DEBOUNCE_MS, MAX_BATCH_WINDOW_MS - elapsed));
  state.timer = setTimeout(() => {
    state.timer = null;
    const parts = state.batchParts.splice(0);
    const inheritedMsgIdPromise = state.batchStatusPending || Promise.resolve(state.batchStatusMsgId);
    state.batchStatusMsgId = null;
    state.batchStatusPending = null;
    if (parts.length > 0) {
      void runPipelineTurn(chatId, tgUserId, parts, inheritedMsgIdPromise);
    }
  }, waitMs);
}

function buildLiveProgressHtml(partCount, completedSteps, currentStep, queuedFollowUps, liveStreamText = '') {
  const trimmedLive = String(liveStreamText || '').trim();
  if (trimmedLive) {
    const stepSummary = completedSteps.length > 0
      ? ` · <i>✓ ${escapeTgHtml(completedSteps.slice(-2).join(' · '))}</i>`
      : '';
    const header = `⚡ <b>Vantage Live</b>${stepSummary}`;
    const preview = escapeTgHtml(trimmedLive.slice(0, 3400));
    const lines = [header, '', `${preview} ▍`];
    if (queuedFollowUps > 0) {
      lines.push(`\n📥 <i>+${queuedFollowUps} follow-up message${queuedFollowUps > 1 ? 's' : ''} queued next</i>`);
    }
    return lines.join('\n');
  }
  const header = partCount > 1
    ? `⚡ <b>Vantage Live</b> · <i>Processing ${partCount} grouped messages</i>`
    : `⚡ <b>Vantage Live</b>`;
  const lines = [header];
  for (const done of completedSteps.slice(-3)) {
    lines.push(`✓ <i>${escapeTgHtml(done)}</i>`);
  }
  lines.push(currentStep);
  if (queuedFollowUps > 0) {
    lines.push(`\n📥 <i>+${queuedFollowUps} follow-up message${queuedFollowUps > 1 ? 's' : ''} queued next</i>`);
  }
  return lines.join('\n');
}

async function runPipelineTurn(chatId, tgUserId, parts, inheritedMsgIdPromise = Promise.resolve(null)) {
  const state = getChatPipeline(chatId, tgUserId);
  state.running = true;

  let statusMsgId = await inheritedMsgIdPromise;
  const combinedMessage = parts.join('\n');
  const partCount = parts.length;

  try {
    const linked = getLinkedUser(tgUserId);
    if (!linked) return;

    // Instant capability response if the user is asking what the Telegram bot can scan/support
    if (partCount === 1 && isPureCapabilityInquiry(combinedMessage)) {
      await sendCapabilitiesGuide(chatId, linked, statusMsgId);
      return;
    }

    const completedSteps = [];
    let currentStep = `🧠 <b>Understanding ${partCount > 1 ? `your ${partCount} messages` : 'your request'}…</b>`;
    let liveStreamText = '';
    let lastSentStatusHtml = '';
    let lastEditAt = 0;
    let pendingTimer = null;
    let turnFinished = false;
    let sawStreamingTokens = false;

    const flushStatusEdit = async (force = false) => {
      if (turnFinished) return;
      const now = Date.now();
      if (!force && now - lastEditAt < STATUS_EDIT_THROTTLE_MS) {
        if (!pendingTimer) {
          pendingTimer = setTimeout(() => {
            pendingTimer = null;
            void flushStatusEdit(false);
          }, STATUS_EDIT_THROTTLE_MS - (now - lastEditAt));
        }
        return;
      }
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      const html = buildLiveProgressHtml(partCount, completedSteps, currentStep, state.queuedParts.length, liveStreamText);
      if (statusMsgId && html === lastSentStatusHtml) return;
      lastEditAt = now;
      lastSentStatusHtml = html;
      if (!statusMsgId) {
        const sent = await tgSendRichMessage(chatId, html, html.replace(/<[^>]+>/g, '')).catch(() => null);
        statusMsgId = sent?.result?.message_id ?? null;
      } else {
        await tgEditRichMessage(chatId, statusMsgId, html);
      }
    };

    state.activeStatusUpdater = () => {
      void flushStatusEdit(false);
    };

    await flushStatusEdit(true);
    void sendTyping(chatId);
    const typingInterval = setInterval(() => void sendTyping(chatId), 4_500);

    try {
      const tz = linked.timeZone || DEFAULT_TZ;
      const turn = await vantageTurnStream(linked.token, combinedMessage, tz, async ev => {
        if (ev.type === 'status' && ev.label) {
          currentStep = `🔄 <b>${escapeTgHtml(String(ev.label))}…</b>`;
          await flushStatusEdit(false);
        } else if (ev.type === 'tool' && ev.name) {
          if (ev.state === 'start') {
            currentStep = `🔍 <b>${escapeTgHtml(String(ev.name))}…</b>`;
            await flushStatusEdit(false);
          } else if (ev.state === 'done') {
            const msTxt = typeof ev.ms === 'number' && ev.ms >= 100 ? ` (${(ev.ms / 1000).toFixed(1)}s)` : '';
            const stepLabel = `${ev.name}${msTxt}`;
            if (completedSteps[completedSteps.length - 1] !== stepLabel) {
              completedSteps.push(stepLabel);
            }
            currentStep = `🧠 <b>Analyzing results…</b>`;
            await flushStatusEdit(false);
          }
        } else if (ev.type === 'token') {
          const tokText = typeof ev.text === 'string' ? ev.text : '';
          if (!tokText) {
            if (sawStreamingTokens) {
              liveStreamText = '';
              currentStep = `🔄 <b>Refining response…</b>`;
              await flushStatusEdit(false);
            }
          } else {
            sawStreamingTokens = true;
            liveStreamText = tokText;
            currentStep = `✍️ <b>Writing your response…</b>`;
            await flushStatusEdit(false);
          }
        }
      });

      turnFinished = true;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }

      const snap = await vantageSnapshot(linked.token, tz);
      const rawReply = String(turn.reply || turn.spoken || 'Done.').trim();
      const clarifyOptions = Array.isArray(turn.clarify?.options) ? turn.clarify.options : [];
      let previewId = '';
      let previewTitle = '';
      let savePreviewAid = '';
      if (turn.ui?.kind === 'page' && turn.ui?.pageSpec) {
        previewTitle = String(turn.ui.title || turn.ui.pageSpec.title || 'Generated View').trim();
        previewId = registerEphemeralPagePreview(tgUserId, previewTitle, turn.ui.pageSpec);
        if (previewId) {
          savePreviewAid = putAction('save_generated_page', {
            title: previewTitle,
            pageSpec: turn.ui.pageSpec
          });
        }
      }

      const kb = defaultActionKeyboard({
        saved: Boolean(turn.saved),
        hasPending: Boolean(turn.hasPending),
        needsAnswer: !turn.saved && !turn.hasPending && /\?\s*$/.test(rawReply),
        clarifyOptions,
        exchangeId: turn.exchangeId || '',
        previewId,
        previewTitle,
        savePreviewAid
      });

      const formatted = formatTelegramTurnOutput(rawReply, snap, {
        includeGoalFooter: !turn.saved && !turn.hasPending,
        ui: turn.ui || null
      });

      if (turn.saved && snap) {
        let pngPath = '';
        try {
          pngPath = await renderSnapshotPng(snap, 'Updated Live Progress');
          if (formatted.html.length <= 960 && formatted.plain.length <= 960) {
            const photoSent = await tgSendPhoto(chatId, pngPath, formatted.html, formatted.plain, kb);
            if (photoSent?.ok && statusMsgId) {
              await tgDeleteMessage(chatId, statusMsgId);
            } else if (!photoSent?.ok) {
              await tgEditRichMessage(chatId, statusMsgId, formatted.html, formatted.plain, kb);
            }
            return;
          }
          await tgSendPhoto(
            chatId,
            pngPath,
            `<b>${escapeTgHtml(linked.username)}</b> · Updated Workspace Summary`,
            `${linked.username} · Updated Workspace Summary`
          );
        } catch (cardErr) {
          console.error('[telegram-card]', cardErr instanceof Error ? cardErr.message : String(cardErr));
        } finally {
          if (pngPath) {
            try { unlinkSync(pngPath); } catch { /* ignore */ }
          }
        }
      }

      await tgEditRichMessage(chatId, statusMsgId, formatted.html, formatted.plain, kb);
    } catch (err) {
      turnFinished = true;
      if (pendingTimer) clearTimeout(pendingTimer);
      const errTxt = `Could not complete request: ${err instanceof Error ? err.message : 'Please try again in a moment.'}`;
      await tgEditRichMessage(chatId, statusMsgId, `⚠️ ${escapeTgHtml(errTxt)}`, errTxt);
    } finally {
      clearInterval(typingInterval);
    }
  } finally {
    state.activeStatusUpdater = null;
    state.running = false;
    // Drain any follow-up messages that arrived while this turn was running (keeping yes/no confirmations isolated)!
    if (state.queuedParts.length > 0) {
      const nextParts = takeNextCoalescedSlice(state.queuedParts);
      if (nextParts.length > 0) {
        const nextStatusPromise = tgSendRichMessage(
          chatId,
          `⚡ <b>Vantage Live</b> · <i>Starting ${nextParts.length} queued follow-up message${nextParts.length > 1 ? 's' : ''}…</i>`,
          `Starting ${nextParts.length} queued follow-up message(s)…`
        )
          .then(r => r?.result?.message_id ?? null)
          .catch(() => null);
        void runPipelineTurn(chatId, tgUserId, nextParts, nextStatusPromise);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Target Evaluation & Realignment Bot Flow (/align & ui:align)
// ---------------------------------------------------------------------------
async function runTelegramTargetAlignment(chatId, linked, objective = '') {
  const initHtml = [
    `🎯 <b>Evaluating Targets & Rolling Trends…</b>`,
    objective ? `<i>Objective: ${escapeTgHtml(objective)}</i>` : `<i>Checking measured drift, formula consistency & goal bounds</i>`,
    `🧠 <i>Escalated to Gemini 3.1 Pro reasoning…</i>`
  ].join('\n');

  const statusSent = await tgSendRichMessage(chatId, initHtml, 'Evaluating targets with Pro reasoning…');
  const statusMsgId = statusSent?.result?.message_id ?? null;

  try {
    const tz = linked.timeZone || DEFAULT_TZ;
    const proposal = await vantageEvaluateTargets(linked.token, objective, tz);
    const lines = [
      `🎯 <b>${escapeTgHtml(proposal.headline || 'Target Evaluation')}</b>`,
      '',
      escapeTgHtml(proposal.diagnosis || '')
    ];

    if (proposal.driftSignals?.length) {
      lines.push('', `<b>📈 Detected Baseline Shifts:</b>`);
      for (const ds of proposal.driftSignals.slice(0, 4)) {
        lines.push(`• <i>${escapeTgHtml(ds)}</i>`);
      }
    }

    if (proposal.proposedGoalText) {
      lines.push(
        '',
        `<b>🧭 Profile Objective:</b>`,
        `${escapeTgHtml(proposal.currentGoalText || 'None')} → <b>${escapeTgHtml(proposal.proposedGoalText)}</b>`
      );
    }
    if (proposal.proposedActivity != null) {
      lines.push(
        `<b>⚡ Activity Multiplier:</b> ${escapeTgHtml(String(proposal.currentActivity ?? '—'))} → <b>${escapeTgHtml(String(proposal.proposedActivity))}</b>`
      );
    }

    if (Array.isArray(proposal.changes) && proposal.changes.length > 0) {
      lines.push('', `<b>🔧 Proposed Parameter Adjustments (${proposal.changes.length}):</b>`);
      for (const ch of proposal.changes.slice(0, 12)) {
        lines.push(
          `• <b>${escapeTgHtml(ch.tableName)} · ${escapeTgHtml(ch.label)}:</b> ${escapeTgHtml(ch.currentDisplay)} → <b>${escapeTgHtml(ch.proposedDisplay)}</b>\n  <i>${escapeTgHtml(ch.reason)}</i>`
        );
      }
    } else {
      lines.push('', `✅ <b>All active targets are well-aligned right now!</b>`);
    }

    if (proposal.keptSummary) {
      lines.push('', `<i>Kept unchanged: ${escapeTgHtml(proposal.keptSummary)}</i>`);
    }

    const kbRows = [];
    const hasMutations =
      (proposal.changes && proposal.changes.length > 0) ||
      proposal.proposedGoalText != null ||
      proposal.proposedActivity != null;

    if (hasMutations) {
      const applyAid = putAction('apply_target_proposal', {
        proposalId: proposal.proposalId,
        headline: proposal.headline
      });
      kbRows.push([
        { text: `✅ Approve & Apply All`, callback_data: `act:${applyAid}` }
      ]);
    }
    kbRows.push([
      {
        text: '📱 Customize / Change Goal in Mini App',
        web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=align` }
      }
    ]);

    const fullHtml = lines.join('\n');
    await tgEditRichMessage(chatId, statusMsgId, fullHtml, fullHtml.replace(/<[^>]+>/g, ''), {
      inline_keyboard: kbRows
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to evaluate targets right now.';
    await tgEditRichMessage(chatId, statusMsgId, `⚠️ <b>Target evaluation failed:</b> ${escapeTgHtml(msg)}`, msg);
  }
}

async function showAlignmentMenu(chatId) {
  const presets = [
    { label: '📈 Realign to My Latest Progress', obj: 'Realign dependent targets to my latest measured baseline and 7-day rolling trends' },
    { label: '⚖️ Switch to Maintenance', obj: 'Transition from active deficit/reduction to sustainable maintenance while preserving gains' },
    { label: '🌿 Balanced Healthy Lifestyle', obj: 'Shift from strict body-composition or aggressive targets to sustainable general health and recovery' },
    { label: '🚀 Step Up Performance', obj: 'Recalibrate targets to prioritize performance, training fuel, and progressive overload' }
  ];
  const rows = presets.map(p => {
    const aid = putAction('run_target_eval', { objective: p.obj });
    return [{ text: p.label, callback_data: `act:${aid}` }];
  });
  rows.push([{ text: '⌨️ Type Custom Objective Shift…', callback_data: 'ui:align_custom' }]);
  rows.push([
    {
      text: '📱 Open Full Target Aligner in Mini App',
      web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=align` }
    }
  ]);

  await tgSendRichMessage(
    chatId,
    [
      `🎯 <b>Target Evaluation & Goal Realignment</b>`,
      `Choose how you want Vantage Pro reasoning to audit and align your tracker goals & parameters (nothing changes until you approve):`
    ].join('\n'),
    'Choose how you want Vantage to audit and align your targets:',
    { inline_keyboard: rows }
  );
}

// ---------------------------------------------------------------------------
// Guided Quick-Log UI Flows (Tables -> Recent Items -> +Step / Repeat / Custom)
// ---------------------------------------------------------------------------
async function showTablesMenu(chatId, linked) {
  const snap = await vantageSnapshot(linked.token, linked.timeZone || DEFAULT_TZ);
  if (!snap || !Array.isArray(snap.tables) || snap.tables.length === 0) {
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'No tables yet — tell me what you want to track (e.g. "Create a Reading tracker with book, pages, and minutes")!'
    });
    return;
  }
  const rows = [];
  for (let i = 0; i < snap.tables.length; i += 2) {
    const pair = snap.tables.slice(i, i + 2).map(t => {
      const aid = putAction('pick_table', { tableName: t.name });
      return { text: `🗂 ${t.name} (${t.todayCount})`, callback_data: `act:${aid}` };
    });
    rows.push(pair);
  }
  rows.push([{ text: '➕ Create New Tracker', callback_data: 'ui:new_tracker' }]);
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: 'Pick a table for 1-tap guided logging:',
    reply_markup: { inline_keyboard: rows }
  });
}

async function showTableQuickItems(chatId, linked, tableName) {
  const snap = await vantageSnapshot(linked.token, linked.timeZone || DEFAULT_TZ);
  const table = snap?.tables?.find(t => t.name.toLowerCase() === tableName.toLowerCase());
  if (!table) return;

  const buttons = [];
  if (table.keyField && Array.isArray(table.recentItems) && table.recentItems.length > 0) {
    const items = table.recentItems.slice(0, 8);
    for (let i = 0; i < items.length; i += 2) {
      const pair = items.slice(i, i + 2).map(item => {
        const label = String(item[table.keyField] ?? 'Entry');
        const aid = putAction('pick_item', { table, item });
        return { text: `⚡ ${label.slice(0, 22)}`, callback_data: `act:${aid}` };
      });
      buttons.push(pair);
    }
  }
  const newAid = putAction('prompt_new_row', { table });
  buttons.push([{ text: `⌨️ Type New ${table.name} Entry`, callback_data: `act:${newAid}` }]);

  await tgCall('sendMessage', {
    chat_id: chatId,
    text: `${table.name} — tap a recent item to repeat or progress, or enter a new one:`,
    reply_markup: { inline_keyboard: buttons }
  });
}

async function showItemProgressionButtons(chatId, table, item) {
  const keyField = table.keyField;
  const itemLabel = keyField ? String(item[keyField] ?? table.name) : table.name;
  const numFields = (table.fields || []).filter(
    f => ['number', 'count', 'duration', 'money', 'percent'].includes(f.type) && f.name !== table.timeField
  );

  const summaryParts = [];
  const baseValues = {};
  for (const f of numFields) {
    if (item[f.name] !== undefined && item[f.name] !== null && item[f.name] !== '') {
      const n = Number(item[f.name]);
      if (Number.isFinite(n)) {
        baseValues[f.name] = n;
        summaryParts.push(`${f.label}: ${n}${f.unit ? ' ' + f.unit : ''}`);
      }
    }
  }
  if (table.unitField && item[table.unitField]) {
    baseValues[table.unitField] = item[table.unitField];
  }

  const buildCmd = vals => {
    const kv = Object.entries(vals)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    return `Add to ${table.name}: ${keyField ? `${itemLabel} ` : ''}(${kv})`;
  };

  const rows = [];
  const repeatAid = putAction('run_cmd', { cmd: buildCmd(baseValues) });
  rows.push([{ text: `⚡ Repeat Last (${summaryParts.slice(0, 3).join(' · ') || itemLabel})`, callback_data: `act:${repeatAid}` }]);

  const progButtons = [];
  for (const f of numFields.slice(0, 3)) {
    const cur = baseValues[f.name];
    if (typeof cur !== 'number') continue;
    const step = smartStepForField(f, cur);
    const nextVal = Math.round((cur + step + Number.EPSILON) * 100) / 100;
    const nextMap = { ...baseValues, [f.name]: nextVal };
    const aid = putAction('run_cmd', { cmd: buildCmd(nextMap) });
    progButtons.push({
      text: `🔼 +${step}${f.unit || ''} ${f.label.slice(0, 10)} (${nextVal})`,
      callback_data: `act:${aid}`
    });
  }
  if (progButtons.length > 0) rows.push(progButtons.slice(0, 2));
  if (progButtons.length > 2) rows.push(progButtons.slice(2));

  const customAid = putAction('prompt_custom_item', { table, itemLabel });
  rows.push([{ text: `⌨️ Custom Numbers for ${itemLabel.slice(0, 18)}`, callback_data: `act:${customAid}` }]);

  await tgCall('sendMessage', {
    chat_id: chatId,
    text: `${table.name} → ${itemLabel}\nLast logged: ${summaryParts.join(' · ') || 'stored row'}\nTap 1 button to log immediately:`,
    reply_markup: { inline_keyboard: rows }
  });
}

// ---------------------------------------------------------------------------
// Shared Image Scan Handler (Compressed Photos + Uncompressed Image Documents)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PDF / scan upload: preview extracted rows, save them, archive the original to the user's own Drive.
// ---------------------------------------------------------------------------
const SCAN_CAPTION_PATTERN = /\b(scan|scans|ct|mri|ultrasound|x-?ray|archive)\b/i;
const DOC_PARSE_MAX_BYTES = 5 * 1024 * 1024;
const MEDIA_ARCHIVE_MAX_BYTES = 15 * 1024 * 1024;

async function vantagePostJson(linked, path, body, timeoutMs = 30_000) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${linked.token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  }).catch(() => null);
  if (!res) return { ok: false, status: 0, data: null };
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

function safeUploadName(name, fallback) {
  const base = String(name || '').split(/[\\/]/).pop() || fallback;
  return base.replace(/[^A-Za-z0-9 ._()-]/g, '_').slice(0, 120) || fallback;
}

function previewRowLine(row) {
  const entries = Object.entries(row).filter(([k, v]) => v !== '' && v !== null && v !== undefined && k !== 'file_url');
  const flag = typeof row.flag === 'string' ? row.flag.trim().toLowerCase() : '';
  const marker = flag === 'high' ? ' ▲ <b>HIGH</b>' : flag === 'low' ? ' ▼ <b>LOW</b>' : '';
  if ('parameter' in row && 'value' in row) {
    const range = row.ref_low != null || row.ref_high != null ? ` <i>(ref ${escapeTgHtml(String(row.ref_low ?? '…'))}–${escapeTgHtml(String(row.ref_high ?? '…'))})</i>` : '';
    return `• ${escapeTgHtml(String(row.parameter))}: <b>${escapeTgHtml(String(row.value))}</b>${row.unit ? ' ' + escapeTgHtml(String(row.unit)) : ''}${range}${marker}`;
  }
  return '• ' + entries.slice(0, 4).map(([k, v]) => `${escapeTgHtml(k)}: <b>${escapeTgHtml(String(v))}</b>`).join(' · ') + marker;
}

async function offerScanArchive(chatId, fileId, fileName, mimeType) {
  const aid = putAction('media_archive', { fileId, fileName, mimeType });
  await tgSendRichMessage(
    chatId,
    '🗂️ <b>Scan or imaging file?</b>\n<i>Keep the original in your own Drive under Scans-and-Imaging.</i>',
    'Scan or imaging file? Keep the original in your own Drive.',
    { inline_keyboard: [[{ text: 'Save Original to Drive Scans', callback_data: `act:${aid}` }]] }
  );
}

async function handleIncomingPdf(chatId, tgUser, linked, doc, caption) {
  const fileName = safeUploadName(doc.file_name, 'document.pdf');
  if (Number(doc.file_size || 0) > DOC_PARSE_MAX_BYTES) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'That PDF is over 5 MB. Please send a smaller file or split it by page range.' });
    return;
  }
  const status = await tgSendRichMessage(
    chatId,
    '📄 <b>Reading your PDF…</b>\n<i>Extracting rows page by page.</i>',
    'Reading your PDF…'
  );
  const statusId = status?.result?.message_id ?? null;
  const fail = async text => {
    if (statusId) await tgEditRichMessage(chatId, statusId, `⚠️ ${escapeTgHtml(text)}`, text);
    else await tgCall('sendMessage', { chat_id: chatId, text });
  };
  try {
    const { buffer } = await tgDownloadFile(doc.file_id);
    if (buffer.length > DOC_PARSE_MAX_BYTES) return await fail('That PDF is over 5 MB. Please send a smaller file.');
    const parsed = await vantagePostJson(linked, '/api/v1/personal/documents/parse', {
      fileName,
      mimeType: 'application/pdf',
      base64: buffer.toString('base64'),
      autoProposeTable: true,
      timeZone: linked.timeZone || DEFAULT_TZ
    }, 180_000);
    if (!parsed.ok || !parsed.data?.previewId) {
      return await fail(parsed.data?.error || 'Could not read that PDF. If it is locked, save its password in the app first.');
    }
    const r = parsed.data;
    const lines = (r.sampleRows || []).slice(0, 8).map(previewRowLine);
    const notes = [];
    if (r.flaggedCount > 0) notes.push(`⚠️ <b>${r.flaggedCount}</b> out of range`);
    if (r.duplicateCount > 0) notes.push(`${r.duplicateCount} already saved`);
    if (r.skippedInvalid > 0) notes.push(`${r.skippedInvalid} skipped`);
    const html = [
      `📄 <b>${escapeTgHtml(fileName)}</b>`,
      `Found <b>${r.newRowCount}</b> new row${r.newRowCount === 1 ? '' : 's'} · ${r.pageCount} page${r.pageCount === 1 ? '' : 's'}${r.chunkCount > 1 ? ` · ${r.chunkCount} parts` : ''}`,
      `Table: <b>${escapeTgHtml(r.targetTable)}</b>${r.proposedTable ? ' <i>(new, created on save)</i>' : ''}`,
      notes.length ? notes.join(' · ') : '',
      r.truncated ? '<i>Only the first part of a very long file was read.</i>' : '',
      '',
      ...(lines.length ? lines : ['<i>No rows could be read.</i>']),
      r.newRowCount > lines.length ? `<i>+${r.newRowCount - lines.length} more</i>` : ''
    ].filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== '')).join('\n');
    const plain = `${fileName}: ${r.newRowCount} new rows into ${r.targetTable}.`;
    const keyboard = [];
    if (r.newRowCount > 0) {
      const saveAid = putAction('doc_commit', { previewId: r.previewId, fileName });
      keyboard.push([{ text: 'Save All Rows & Archive to Drive', callback_data: `act:${saveAid}` }]);
    }
    const cancelAid = putAction('doc_cancel', {});
    keyboard.push([{ text: 'Cancel', callback_data: `act:${cancelAid}` }]);
    if (SCAN_CAPTION_PATTERN.test(caption)) {
      const archAid = putAction('media_archive', { fileId: doc.file_id, fileName, mimeType: 'application/pdf' });
      keyboard.push([{ text: 'Save Original to Drive Scans', callback_data: `act:${archAid}` }]);
    }
    const markup = { inline_keyboard: keyboard };
    if (statusId) await tgEditRichMessage(chatId, statusId, html, plain, markup);
    else await tgSendRichMessage(chatId, html, plain, markup);
  } catch (err) {
    await fail(`PDF import failed: ${err instanceof Error ? err.message : 'please try again'}`);
  }
}

async function handleDocActionCallback(chatId, cb, linked, rec) {
  const msgId = cb.message?.message_id;
  if (rec.kind === 'doc_cancel') {
    if (msgId) await tgEditRichMessage(chatId, msgId, '❎ Import cancelled. Nothing was saved.', 'Import cancelled.', { inline_keyboard: [] });
    return true;
  }
  if (rec.kind === 'doc_commit') {
    const res = await vantagePostJson(linked, '/api/v1/personal/documents/commit', { previewId: rec.payload.previewId }, 120_000);
    if (!res.ok || !res.data?.ok) {
      await tgCall('sendMessage', { chat_id: chatId, text: res.data?.error || 'Could not save those rows. Please send the file again.' });
      return true;
    }
    const d = res.data;
    const where = d.fileUrl
      ? d.archiveProvider === 'gdrive'
        ? `\n📁 Original archived to your Drive: ${escapeTgHtml(d.fileUrl)}`
        : '\n📁 Original kept in your private archive. Connect Drive in settings to sync it.'
      : '';
    const html = `✅ Saved <b>${d.imported}</b> row${d.imported === 1 ? '' : 's'} to <b>${escapeTgHtml(d.tableName)}</b>${d.createdTable ? ' <i>(new table)</i>' : ''}${d.skippedDuplicates ? ` · ${d.skippedDuplicates} duplicates skipped` : ''}${where}`;
    const plain = `Saved ${d.imported} rows to ${d.tableName}.`;
    if (msgId) await tgEditRichMessage(chatId, msgId, html, plain, { inline_keyboard: [] });
    else await tgSendRichMessage(chatId, html, plain);
    return true;
  }
  if (rec.kind === 'media_archive') {
    try {
      const { buffer } = await tgDownloadFile(rec.payload.fileId);
      if (buffer.length > MEDIA_ARCHIVE_MAX_BYTES) {
        await tgCall('sendMessage', { chat_id: chatId, text: 'That file is over 15 MB, too large to archive from chat.' });
        return true;
      }
      const res = await vantagePostJson(linked, '/api/v1/personal/media/archive', {
        fileName: rec.payload.fileName,
        mimeType: rec.payload.mimeType,
        base64: buffer.toString('base64'),
        kind: 'scan',
        timeZone: linked.timeZone || DEFAULT_TZ
      }, 120_000);
      if (!res.ok || !res.data?.ok) {
        await tgCall('sendMessage', { chat_id: chatId, text: res.data?.error || 'Could not archive that file.' });
        return true;
      }
      const note = res.data.provider === 'gdrive'
        ? `🗂️ Saved to your Drive: <code>${escapeTgHtml(res.data.remotePath)}</code>`
        : `🗂️ Kept in your private archive at <code>${escapeTgHtml(res.data.remotePath)}</code>. Connect Drive in settings to sync it.`;
      await tgSendRichMessage(chatId, note, `Archived ${res.data.remotePath}`);
    } catch (err) {
      await tgCall('sendMessage', { chat_id: chatId, text: `Archive failed: ${err instanceof Error ? err.message : 'please retry'}` });
    }
    return true;
  }
  return false;
}

async function handleIncomingImageScan(chatId, tgUser, linked, fileId, mimeType, caption) {
  const scanMsg = await tgSendRichMessage(
    chatId,
    `📷 <b>Scanning image…</b>\n<i>Checking QR/barcodes (zbar + OpenFoodFacts) & product specs with Gemini Vision…</i>`,
    'Scanning image for QR/barcodes and product specs…'
  );
  const scanMsgId = scanMsg?.result?.message_id ?? null;

  try {
    const [{ buffer }, snap] = await Promise.all([
      tgDownloadFile(fileId),
      vantageSnapshot(linked.token, linked.timeZone || DEFAULT_TZ)
    ]);
    const analyzed = await analyzeTelegramPhoto(buffer, caption, snap, mimeType);
    if (!analyzed) {
      if (caption) {
        if (scanMsgId) await tgDeleteMessage(chatId, scanMsgId);
        enqueueCoalescedTurn(chatId, tgUser.id, caption);
      } else {
        await tgEditRichMessage(
          chatId,
          scanMsgId,
          `⚠️ Could not read that image clearly — try a closer photo or add a short caption.`,
          'Could not read that image clearly — try a closer photo or add a short caption.'
        );
      }
      return;
    }

    if (analyzed.mode === 'qr_login' && analyzed.challengeId) {
      await promptQrLoginApproval(chatId, linked, analyzed.challengeId, scanMsgId);
      return;
    }

    if (analyzed.mode === 'website_launch' && analyzed.relativePath) {
      await sendWebsiteSessionLaunchButton(chatId, linked, analyzed.relativePath, scanMsgId);
      return;
    }

    if (analyzed.mode === 'direct_structured' && analyzed.table && (analyzed.fieldValues || analyzed.multiRows)) {
      const rowsBatch = Array.isArray(analyzed.multiRows) && analyzed.multiRows.length > 0
        ? analyzed.multiRows
        : analyzed.fieldValues && Object.keys(analyzed.fieldValues).length > 0
          ? [analyzed.fieldValues]
          : [];
      if (rowsBatch.length > 0) {
        const saveAid = putAction('save_structured_scan', {
          tableName: analyzed.table,
          rows: rowsBatch,
          title: analyzed.itemName || analyzed.table
        });
        const previewLines = rowsBatch.slice(0, 6).map((r, idx) => {
          const kv = Object.entries(r)
            .map(([k, v]) => `${escapeTgHtml(k)}: <b>${escapeTgHtml(String(v))}</b>`)
            .join(' · ');
          return rowsBatch.length > 1 ? `${idx + 1}. ${kv}` : kv;
        });
        const htmlDirect = [
          `📷 <b>Extracted for ${escapeTgHtml(analyzed.table)}</b>${analyzed.itemName ? ` · <i>${escapeTgHtml(analyzed.itemName)}</i>` : ''}`,
          ...previewLines,
          rowsBatch.length > 6 ? `<i>+${rowsBatch.length - 6} more rows ready</i>` : '',
          '',
          `Tap below to log ${rowsBatch.length > 1 ? `all ${rowsBatch.length} rows` : 'this reading'} in 1 tap:`
        ].filter(Boolean).join('\n');
        await tgEditRichMessage(chatId, scanMsgId, htmlDirect, htmlDirect.replace(/<[^>]+>/g, ''), {
          inline_keyboard: [
            [{ text: `⚡ Instant Save to ${analyzed.table}`, callback_data: `act:${saveAid}` }],
            [{ text: '❌ Cancel', callback_data: 'ui:dismiss_msg' }]
          ]
        });
        return;
      }
    }

    if (analyzed.mode === 'structured_label' && !analyzed.portionStatedInCaption && analyzed.itemName) {
      const bAmt = analyzed.basisAmount || 1;
      const bUnit = analyzed.basisUnit || 'serving';
      const mHalf = putAction('log_scanned_mult', { itemData: analyzed, mult: 0.5 });
      const mOne = putAction('log_scanned_mult', { itemData: analyzed, mult: 1 });
      const mOneHalf = putAction('log_scanned_mult', { itemData: analyzed, mult: 1.5 });
      const mTwo = putAction('log_scanned_mult', { itemData: analyzed, mult: 2 });
      const mCust = putAction('prompt_scanned_custom', { itemData: analyzed });

      const fvText = Object.entries(analyzed.fieldValues || {})
        .map(([k, v]) => `${escapeTgHtml(k)}: <b>${escapeTgHtml(String(v))}</b>`)
        .join(' · ');

      const htmlOut = [
        `📷 <b>Scanned: ${escapeTgHtml(analyzed.itemName)}</b>`,
        analyzed.servingNote
          ? `Basis: <i>${escapeTgHtml(analyzed.servingNote)} (${bAmt} ${escapeTgHtml(bUnit)})</i>`
          : `Basis: <i>${bAmt} ${escapeTgHtml(bUnit)}</i>`,
        fvText ? `Values: ${fvText}` : escapeTgHtml(analyzed.summaryForUser || ''),
        '',
        '<b>How much should I log?</b>'
      ]
        .filter(Boolean)
        .join('\n');

      await tgEditRichMessage(chatId, scanMsgId, htmlOut, htmlOut.replace(/<[^>]+>/g, ''), {
        inline_keyboard: [
          [
            { text: `½× (${Math.round(bAmt * 50) / 100} ${bUnit})`, callback_data: `act:${mHalf}` },
            { text: `✅ 1× (${bAmt} ${bUnit})`, callback_data: `act:${mOne}` }
          ],
          [
            { text: `1.5× (${Math.round(bAmt * 150) / 100} ${bUnit})`, callback_data: `act:${mOneHalf}` },
            { text: `2× (${Math.round(bAmt * 200) / 100} ${bUnit})`, callback_data: `act:${mTwo}` }
          ],
          [{ text: '⌨️ Enter Custom Amount', callback_data: `act:${mCust}` }]
        ]
      });
      return;
    }

    const cmdToLog = analyzed.naturalLogCommand || caption || analyzed.summaryForUser;
    if (scanMsgId) await tgDeleteMessage(chatId, scanMsgId);
    if (cmdToLog) {
      enqueueCoalescedTurn(chatId, tgUser.id, cmdToLog, { immediate: true });
    }
  } catch (err) {
    const errText = `Image scan error: ${err instanceof Error ? err.message : 'Please try again.'}`;
    await tgEditRichMessage(chatId, scanMsgId, `⚠️ ${escapeTgHtml(errText)}`, errText);
  }
}

// ---------------------------------------------------------------------------
// QR Scan-to-Login, Website Launch, Remaining-Target Solver, Micro-Sprint,
// Sinking-Fund Runway, Journey Logbook & Daily Wisdom Mentor Flows
// ---------------------------------------------------------------------------
async function promptQrLoginApproval(chatId, linked, challengeId, editMsgId = null) {
  const html = [
    `🔐 <b>Approve Browser Sign-In?</b>`,
    '',
    `Sign in to Vantage on the browser as <b>${escapeTgHtml(linked.username)}</b>?`,
    `<i>Only approve if you just opened this QR code on your computer or browser.</i>`
  ].join('\n');
  const plain = `🔐 Approve Browser Sign-In as ${linked.username}?`;
  const kb = {
    inline_keyboard: [
      [
        { text: `✅ Approve Sign-In (${linked.username})`, callback_data: `qrl:a:${challengeId}` },
        { text: '❌ Deny', callback_data: `qrl:d:${challengeId}` }
      ]
    ]
  };
  if (editMsgId) {
    await tgEditRichMessage(chatId, editMsgId, html, plain, kb);
  } else {
    await tgSendRichMessage(chatId, html, plain, kb);
  }
}

async function sendWebsiteSessionLaunchButton(chatId, linked, relativePath = '/personal-dashboard', editMsgId = null) {
  const cleanRel = String(relativePath || '/personal-dashboard').startsWith('/') ? String(relativePath) : '/personal-dashboard';
  const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/devices/launch-ticket`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${linked.token}`,
      'content-type': 'application/json',
      origin: VANTAGE_LOCAL_URL
    },
    body: '{}',
    signal: AbortSignal.timeout(10_000)
  }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => ({})) : {};
  if (!d?.ticket) {
    const errTxt = 'Could not mint website session link right now.';
    if (editMsgId) await tgEditRichMessage(chatId, editMsgId, `⚠️ ${errTxt}`, errTxt);
    else await tgCall('sendMessage', { chat_id: chatId, text: errTxt });
    return;
  }
  const launchUrl = `${VANTAGE_PUBLIC_URL}/api/v1/devices/launch?ticket=${encodeURIComponent(d.ticket)}&next=${encodeURIComponent(cleanRel)}`;
  const html = [
    `🌐 <b>Ready to Open Signed In</b>`,
    `Account: <b>${escapeTgHtml(linked.username)}</b>`,
    `Destination: <code>${escapeTgHtml(cleanRel)}</code>`,
    '',
    `<i>Single-use session link (valid for 10 minutes):</i>`
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [{ text: `🌐 Open Website Signed In`, url: launchUrl }]
    ]
  };
  if (editMsgId) {
    await tgEditRichMessage(chatId, editMsgId, html, `Open ${cleanRel} signed in`, kb);
  } else {
    await tgSendRichMessage(chatId, html, `Open ${cleanRel} signed in`, kb);
  }
}

async function showRemainingSolverMessage(chatId, linked) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/solver?zone=${encodeURIComponent(tz)}`, {
    headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(10_000)
  }).catch(() => null);
  const data = r && r.ok ? await r.json().catch(() => null) : null;
  if (!data || !data.tableName) {
    await tgSendRichMessage(
      chatId,
      `🧩 <b>Remaining-Target Solver</b>\n\nNo daily numeric goals found yet — set daily goals on a table or open the Mini App.`,
      'No daily numeric goals found yet.',
      { inline_keyboard: [[{ text: '🧩 Open Solver in Mini App', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=solver` } }]] }
    );
    return;
  }
  const hLines = [
    `🧩 <b>Remaining Today Solver · ${escapeTgHtml(data.tableName)}</b> <i>(${escapeTgHtml(data.localDate)} · ₹0 AI cost)</i>`
  ];
  for (const g of (data.gaps || []).slice(0, 6)) {
    const u = g.unit ? ` ${g.unit}` : '';
    const statusIcon = g.met ? '✅' : g.overCeiling > 0 ? '⚠️' : '🎯';
    const remTxt = g.remainingToFloor > 0
      ? `need +${g.remainingToFloor}${u}`
      : g.headroomToCeiling != null
        ? `${g.headroomToCeiling}${u} headroom left`
        : 'on track';
    hLines.push(`${statusIcon} <b>${escapeTgHtml(g.label)}:</b> ${g.actual}${u} <i>(${escapeTgHtml(remTxt)})</i>`);
  }
  const kbRows = [];
  if (data.allAlreadyMet) {
    hLines.push('', '🎉 <b>All daily targets on this table are locked in for today!</b>');
  } else if (Array.isArray(data.options) && data.options.length > 0) {
    hLines.push('', '<b>⚡ Exact Combinations From Your Own Staples:</b>');
    data.options.slice(0, 3).forEach((opt, idx) => {
      hLines.push(`\n<b>#${idx + 1}. ${escapeTgHtml(opt.title)}</b>\n<code>${escapeTgHtml(opt.totalsLine || opt.fitSummary || '')}</code>`);
      const aid = putAction('exec_solver_opt', { optionId: opt.optionId, tableName: data.tableName, title: opt.title });
      kbRows.push([{ text: `✅ Log #${idx + 1}: ${opt.title.slice(0, 34)}`, callback_data: `act:${aid}` }]);
    });
  } else {
    hLines.push('', '<i>Log a few staple items first so the solver can build personalized 1-tap combinations.</i>');
  }
  kbRows.push([{ text: '🧩 Open Interactive Solver in Mini App', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=solver` } }]);
  await tgSendRichMessage(chatId, hLines.join('\n').slice(0, 3800), hLines.join('\n').replace(/<[^>]+>/g, '').slice(0, 3800), {
    inline_keyboard: kbRows
  });
}

async function showMicroSprintMessage(chatId, linked) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/sprints?zone=${encodeURIComponent(tz)}`, {
    headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(10_000)
  }).catch(() => null);
  const data = r && r.ok ? await r.json().catch(() => ({})) : {};
  const hLines = [
    `🚀 <b>25-Minute Anti-Stall Micro-Sprint</b>`,
    `<i>Weekly focused minutes: ${Number(data.weeklyCompletedMinutes || 0)}m · Streak: ${Number(data.streakDays || 0)}d</i>`
  ];
  const kbRows = [];
  const activeSp = data.activeSession || data.activeSprint;
  if (activeSp) {
    hLines.push('', `⏱ <b>Active Sprint (${activeSp.plannedMinutes}m):</b> ${escapeTgHtml(activeSp.sprintTitle)}`);
    const doneAid = putAction('complete_sprint', { sprintId: activeSp.id, sprintTitle: activeSp.sprintTitle });
    kbRows.push([{ text: '✅ Complete Sprint & Log Progress', callback_data: `act:${doneAid}` }]);
  }
  const cands = Array.isArray(data.candidates || data.stalledCandidates) ? (data.candidates || data.stalledCandidates).slice(0, 4) : [];
  if (cands.length > 0) {
    hLines.push('', '<b>🎯 Ready to Unstick Today:</b>');
    cands.forEach((c, idx) => {
      const parentTxt = c.parentGoal ? ` (${c.parentGoal})` : '';
      hLines.push(`${idx + 1}. <b>${escapeTgHtml(c.title)}</b><i>${escapeTgHtml(parentTxt)} · ${c.daysStalled}d idle</i>`);
      const startAid = putAction('start_sprint', {
        sprintTitle: c.title,
        goalTitle: c.parentGoal || '',
        sourceTable: c.tableName,
        sourceEntryId: c.entryId,
        plannedMinutes: 25
      });
      const splitAid = putAction('split_sprint', {
        tableName: c.tableName,
        originalTitle: c.title,
        parentGoal: c.parentGoal || ''
      });
      kbRows.push([
        { text: `▶ 25m: ${c.title.slice(0, 18)}`, callback_data: `act:${startAid}` },
        { text: `✂️ 10m Starter`, callback_data: `act:${splitAid}` }
      ]);
    });
  } else if (!activeSp) {
    hLines.push('', '<i>No stalled action items detected — start any custom 25m sprint in the Mini App!</i>');
  }
  kbRows.push([{ text: '🚀 Open Live 25m Sprint Timer', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=sprints` } }]);
  await tgSendRichMessage(chatId, hLines.join('\n').slice(0, 3800), hLines.join('\n').replace(/<[^>]+>/g, '').slice(0, 3800), {
    inline_keyboard: kbRows
  });
}

async function showSinkingFundMessage(chatId, linked) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/sinking-fund?zone=${encodeURIComponent(tz)}`, {
    headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(10_000)
  }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => null) : null;
  if (!d) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Unable to load sinking-fund report right now.' });
    return;
  }
  const fmtInr = n => `₹${Math.round(Number(n || 0)).toLocaleString('en-IN')}`;
  const totalAssets = d.consolidatedAssetTotal ?? d.totalAssetValue ?? 0;
  const due90 = d.dueNext90Days ?? 0;
  const due365 = d.dueNext365Days ?? d.totalUpcomingObligations ?? 0;
  const moSetAside = d.recommendedMonthlySetAside ?? d.monthlySinkingReserveNeeded ?? 0;
  const daySetAside = d.recommendedDailySetAside ?? d.dailySinkingReserveNeeded ?? 0;
  const hLines = [
    `🛡 <b>Wealth, Net Worth &amp; Obligation Sinking Fund</b>`,
    `• <b>Consolidated Tracked Assets:</b> ${fmtInr(totalAssets)}`,
    `• <b>Due Next 90 Days:</b> ${fmtInr(due90)}`,
    `• <b>Due Next 12 Months:</b> ${fmtInr(due365)}`,
    `• <b>Recommended Sinking Reserve:</b> <code>${fmtInr(moSetAside)}/mo</code> (${fmtInr(daySetAside)}/day)`
  ];
  const obs = Array.isArray(d.obligations || d.upcomingObligations) ? (d.obligations || d.upcomingObligations).slice(0, 6) : [];
  if (obs.length > 0) {
    hLines.push('', '<b>📅 Upcoming Renewals &amp; Required Pace:</b>');
    for (const o of obs) {
      const days = o.daysAway ?? o.daysRemaining ?? 0;
      const mo = o.requiredPerMonth ?? o.monthlyReserve ?? 0;
      hLines.push(`• <b>${escapeTgHtml(o.title)}</b>: ${fmtInr(o.amount)} due <code>${escapeTgHtml(o.dueDate)}</code> (${days}d) → <b>${fmtInr(mo)}/mo</b>`);
    }
  }
  const breakdowns = Array.isArray(d.assetBreakdown) ? d.assetBreakdown : [];
  if (breakdowns.length > 0) {
    hLines.push('', '<b>💼 Consolidated Asset Tables:</b>');
    for (const a of breakdowns) {
      hLines.push(`• ${escapeTgHtml(a.tableName)}: <b>${fmtInr(a.totalValue)}</b>`);
    }
  }
  await tgSendRichMessage(chatId, hLines.join('\n').slice(0, 3800), hLines.join('\n').replace(/<[^>]+>/g, '').slice(0, 3800), {
    inline_keyboard: [
      [{ text: '🛡 Open Wealth, Valuations & Runway', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=insights&tab=runway` } }]
    ]
  });
}

async function showJourneysMessage(chatId, linked) {
  const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/journeys`, {
    headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(10_000)
  }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => ({})) : {};
  const journeys = Array.isArray(d.journeys) ? d.journeys : [];
  const watchdogs = Array.isArray(d.watchdogs) ? d.watchdogs : [];
  const hLines = [`🏍 <b>Journey + Shoot Logbook (Google Maps &amp; Google Photos)</b>`];
  const kbRows = [];
  if (journeys.length > 0) {
    for (const j of journeys.slice(0, 3)) {
      const dist = j.distanceKm != null ? ` · ${j.distanceKm} km` : '';
      const mediaCnt = Array.isArray(j.linkedMedia) ? j.linkedMedia.length : 0;
      hLines.push(
        '',
        `• <b>${escapeTgHtml(j.title)}</b> <i>(${escapeTgHtml(j.status)}${escapeTgHtml(dist)} · ${(j.stops || []).length} stops · ${mediaCnt} Google Photos items)</i>`
      );
      if (j.googleMapsRouteUrl) {
        kbRows.push([{ text: `🗺 Google Maps Route: ${j.title.slice(0, 22)}`, url: j.googleMapsRouteUrl }]);
      }
      if (j.googlePhotosAlbumUrl) {
        kbRows.push([{ text: `📸 Google Photos Album: ${j.title.slice(0, 22)}`, url: j.googlePhotosAlbumUrl }]);
      }
    }
  } else {
    hLines.push('', '<i>No journeys started yet — start a Himalayan 450 ride or travel shoot logbook in the Mini App!</i>');
  }
  if (watchdogs.length > 0) {
    hLines.push('', '<b>🔧 Odometer Maintenance Watchdogs:</b>');
    for (const w of watchdogs.slice(0, 4)) {
      const icon = w.status === 'overdue' ? '🚨' : w.status === 'due_soon' ? '⚠️' : '✅';
      hLines.push(`${icon} <b>${escapeTgHtml(w.assetName)} · ${escapeTgHtml(w.serviceLabel)}:</b> ${w.currentKm} / ${w.nextDueKm} km <i>(${w.remainingKm} km left)</i>`);
    }
  }
  kbRows.push([{ text: '🏍 Open Journeys, Maps & Google Photos', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=journeys` } }]);
  await tgSendRichMessage(chatId, hLines.join('\n').slice(0, 3800), hLines.join('\n').replace(/<[^>]+>/g, '').slice(0, 3800), {
    inline_keyboard: kbRows
  });
}

async function showDailyWisdomMessage(chatId, linked, forceRefresh = false) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const endpoint = forceRefresh
    ? `${VANTAGE_LOCAL_URL}/api/v1/wisdom/refresh?zone=${encodeURIComponent(tz)}`
    : `${VANTAGE_LOCAL_URL}/api/v1/wisdom?zone=${encodeURIComponent(tz)}`;
  const r = await fetch(endpoint, {
    method: forceRefresh ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(25_000)
  }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => ({})) : {};
  const w = d.today;
  if (!w) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Could not generate daily wisdom reflection right now.' });
    return;
  }
  const hLines = [
    `🧠 <b>Daily Wisdom &amp; Mental Reflection · ${escapeTgHtml(w.theme)}</b>`,
    '',
    `🪞 <b>What Your Actions Show:</b>\n${escapeTgHtml(w.observation)}`,
    '',
    `🧭 <b>Wisdom Principle:</b>\n${escapeTgHtml(w.wisdomPrinciple)}`,
    '',
    `❓ <b>Question to Sit With Today:</b>\n<i>${escapeTgHtml(w.reflectionQuestion)}</i>`,
    '',
    `🌱 <b>Today's Micro-Experiment:</b>\n${escapeTgHtml(w.microExperiment)}`
  ];
  await tgSendRichMessage(chatId, hLines.join('\n').slice(0, 3800), hLines.join('\n').replace(/<[^>]+>/g, '').slice(0, 3800), {
    inline_keyboard: [
      [
        { text: '🎯 Resonated', callback_data: `ws:f:${w.id}:resonated` },
        { text: '🌱 Practiced', callback_data: `ws:f:${w.id}:practiced` },
        { text: '✍️ Reflect', callback_data: `ws:r:${w.id}` }
      ],
      [
        { text: '🔄 Fresh Lens', callback_data: 'ui:wisdom_refresh' },
        { text: '🧠 Open Wisdom Journal', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=wisdom` } }
      ]
    ]
  });
}

async function showRouteTimelineMessage(chatId, linked) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const headers = { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL };
  const [rr, pr] = await Promise.all([
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/location/route?zone=${encodeURIComponent(tz)}`, {
      headers,
      signal: AbortSignal.timeout(12_000)
    }).catch(() => null),
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/pulse?zone=${encodeURIComponent(tz)}`, {
      headers,
      signal: AbortSignal.timeout(12_000)
    }).catch(() => null)
  ]);
  const route = rr && rr.ok ? await rr.json().catch(() => null) : null;
  const pic = pr && pr.ok ? await pr.json().catch(() => null) : null;
  if (!route) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Unable to load your route timeline right now.' });
    return;
  }
  const fmtTime = iso => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz });
  const fmtDwell = m => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);
  const lines = [`📍 <b>Route Timeline — ${escapeTgHtml(route.localDate || '')}</b>`];
  if (!route.stopCount) {
    lines.push('', 'No location breadcrumbs recorded today yet. Share your location from the iOS Shortcut or Mini App to start the timeline.');
  } else {
    lines.push(`🚶 <b>${route.totalDistanceKm} km</b> traveled · ${route.stopCount} stop${route.stopCount === 1 ? '' : 's'}`, '');
    for (const s of route.stops.slice(0, 15)) {
      const label = s.areaText || s.placeText || 'Unknown place';
      lines.push(`• <b>${escapeTgHtml(label)}</b> — ${fmtTime(s.arrivedAt)}–${fmtTime(s.departedAt)} (${fmtDwell(s.dwellMinutes)})`);
    }
    if (route.mapsRouteUrl) lines.push('', `🗺 <a href="${escapeTgHtml(route.mapsRouteUrl)}">Open route in Google Maps</a>`);
  }
  const insights = Array.isArray(pic?.placeInsights) ? pic.placeInsights.slice(0, 4) : [];
  if (insights.length) {
    lines.push('', '💭 <b>Place → State</b>');
    for (const p of insights) {
      const d = p.deltaFromBaseline;
      lines.push(`• ${escapeTgHtml(p.place)}: avg ${p.avgIntensity}/10 (${d >= 0 ? '+' : ''}${d} vs baseline, ${p.count} check-ins)`);
    }
  }
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  });
}

async function showPulsePictureMessage(chatId, linked) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/pulse?zone=${encodeURIComponent(tz)}`, {
    headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(12_000)
  }).catch(() => null);
  const pic = r && r.ok ? await r.json().catch(() => null) : null;
  if (!pic) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'Unable to build feelings & activity picture right now.' });
    return;
  }

  const sched = pic.schedule || {};
  const freqLine = sched.enabled
    ? `⏰ Check-ins active: <b>${sched.timesPerDay}x/day</b> (${(sched.timesOfDay || []).map(formatTime12hTg).join(', ')})`
    : `⏰ Check-in schedule ready (${sched.timesPerDay || 4}x/day — tap a frequency button below to activate)`;

  const hLines = [
    `💭 <b>${escapeTgHtml(pic.tableName || 'Feelings')} &amp; Activity Correlation Picture</b>`,
    freqLine,
    ''
  ];
  for (const b of (pic.pictureNarrative || []).slice(0, 4)) {
    hLines.push(`• ${escapeTgHtml(b)}`);
  }

  const kb = {
    inline_keyboard: [
      [{ text: '💭 Log How I Feel Right Now', callback_data: 'ui:pulse_now' }],
      [
        { text: `${sched.timesPerDay === 3 && sched.enabled ? '✅ ' : ''}3x/day`, callback_data: 'pls_freq:3' },
        { text: `${sched.timesPerDay === 4 && sched.enabled ? '✅ ' : ''}4x/day`, callback_data: 'pls_freq:4' },
        { text: `${sched.timesPerDay === 5 && sched.enabled ? '✅ ' : ''}5x/day`, callback_data: 'pls_freq:5' },
        { text: `${sched.timesPerDay === 6 && sched.enabled ? '✅ ' : ''}6x/day`, callback_data: 'pls_freq:6' }
      ],
      [{ text: '📊 Open Interactive Feelings View', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=pulse` } }]
    ]
  };

  let pngPath = '';
  try {
    pngPath = await renderPulsePicturePng(pic, linked.username);
    const captionHtml = hLines.join('\n').slice(0, 960);
    await tgSendPhoto(chatId, pngPath, captionHtml, captionHtml.replace(/<[^>]+>/g, ''), kb);
  } catch {
    await tgSendRichMessage(chatId, hLines.join('\n').slice(0, 3800), hLines.join('\n').replace(/<[^>]+>/g, ''), kb);
  } finally {
    if (pngPath) {
      try { unlinkSync(pngPath); } catch { /* ignore */ }
    }
  }
}

async function sendQuickPulseCheckinNow(chatId, linked) {
  const mkBtn = (label, stateVal, score) => {
    const aid = putAction('pulse_quick_log', {
      outboxId: null,
      tableName: undefined,
      stateLabel: stateVal,
      intensity: score
    });
    return { text: label, callback_data: `act:${aid}` };
  };
  const custAid = putAction('pulse_custom_prompt', { outboxId: null, tableName: undefined });
  await tgSendRichMessage(
    chatId,
    `💭 <b>How are you feeling right now?</b>\n<i>Tap 1 chip — Vantage automatically links your recent workouts, nutrition, sleep &amp; sprints:</i>`,
    'How are you feeling right now?',
    {
      inline_keyboard: [
        [mkBtn('⚡ Energized · 8', 'Energized & sharp', 8), mkBtn('😌 Calm & Focused · 7', 'Calm & focused', 7)],
        [mkBtn('🙂 Good & Steady · 7', 'Good & steady', 7), mkBtn('😐 Neutral · 5', 'Neutral', 5)],
        [mkBtn('😮‍💨 Tired / Drained · 4', 'Tired & drained', 4), mkBtn('😤 Stressed / Tense · 7', 'Stressed / tense', 7)],
        [mkBtn('😔 Low / Heavy · 4', 'Low / a little sad', 4), { text: '✍️ Custom + Context', callback_data: `act:${custAid}` }]
      ]
    }
  );
}

async function showIosShortcutSetupMessage(chatId, linked) {
  const [tokRes, locRes] = await Promise.all([
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/connectors/token`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${linked.token}`,
        'content-type': 'application/json',
        origin: VANTAGE_LOCAL_URL
      },
      body: '{}',
      signal: AbortSignal.timeout(10_000)
    }).catch(() => null),
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/location`, {
      headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
      signal: AbortSignal.timeout(8_000)
    }).catch(() => null)
  ]);

  const tokData = tokRes && tokRes.ok ? await tokRes.json().catch(() => ({})) : {};
  const locData = locRes && locRes.ok ? await locRes.json().catch(() => ({})) : {};
  const syncToken = tokData.token || linked.token;
  const serverUrl = String(VANTAGE_PUBLIC_URL || '').replace(/\/+$/, '');
  const setupKey = `${serverUrl}|${syncToken}`;
  const healthShortcutUrl = `${serverUrl}/Vantage-Health-Sync.shortcut`;
  const captureShortcutUrl = `${serverUrl}/Vantage-Quick-Capture.shortcut`;
  const voiceShortcutUrl = `${serverUrl}/Vantage.shortcut`;

  const myLoc = locData?.myLocation;
  const lastLocLine =
    myLoc && myLoc.placeText
      ? `📍 <b>Latest GPS on file:</b> ${escapeTgHtml(myLoc.placeText)} <i>(via ${escapeTgHtml(myLoc.source || 'phone')})</i>`
      : `📍 <i>No iPhone GPS sync yet — run Step 3 once to activate live family text location.</i>`;

  const hLines = [
    `📲 <b>iPhone Auto-Sync Setup · Option A (₹0 · Remote · Never Expires)</b>`,
    `Account: <b>${escapeTgHtml(linked.username)}</b>`,
    lastLocLine,
    '',
    `<b>1️⃣ Tap Once to Copy Your 1-Paste Setup Key:</b>`,
    `<code>${escapeTgHtml(setupKey)}</code>`,
    '',
    `<b>⚡ 30-Second Install &amp; Test on iPhone:</b>`,
    `1. Tap the <code>Setup Key</code> box above once to copy it.`,
    `2. Tap <b>📲 1. Install Health + GPS + Reminder Shortcut</b> below (if Telegram opens a preview, tap the Safari compass icon in bottom-right) → tap <b>Paste → Add Shortcut</b>.`,
    `3. Tap <b>Vantage Health Sync</b> once inside the Shortcuts app → tap <b>Turn On All → Allow</b> for Apple Health, and <b>Allow</b> for Location + Notifications.`,
    `4. You will immediately see a native iPhone banner (<b>Readiness Score + Location + Due Reminders</b>) AND get your visual sync card right here!`,
    '',
    `<b>🤖 Zero-Tap iPhone Personal Automations (Shortcuts → Automation → +):</b>`,
    `• <b>Wake-Up Alarm / Time of Day (7:30 AM):</b> <i>Run Immediately</i> → syncs Watch sleep/HRV/burn, Readiness Score &amp; morning location.`,
    `• <b>Arrive / Leave Location (Gym / Home / Office):</b> <i>Run Immediately</i> → silently updates plain-text location for family queries.`,
    `• <b>Bluetooth (Bike Helmet / Car):</b> <i>Run Immediately</i> → auto-logs ride start location.`,
    `• <b>Message (contains "debited" / "UPI" / "Rs."):</b> <i>Run Immediately</i> → run <b>Vantage Quick Capture</b> to auto-log expenses!`
  ];

  await tgSendRichMessage(chatId, hLines.join('\n').slice(0, 3900), hLines.join('\n').replace(/<[^>]+>/g, '').slice(0, 3900), {
    inline_keyboard: [
      [{ text: '📲 1. Install Health + GPS + Reminder Shortcut', url: healthShortcutUrl }],
      [{ text: '⚡ 2. Optional: UPI / SMS Quick-Capture Shortcut', url: captureShortcutUrl }],
      [{ text: '🎙 3. Optional: Hands-Free Siri Voice Shortcut', url: voiceShortcutUrl }],
      [
        { text: '🧪 Test Cloud Sync Endpoint', callback_data: 'ui:ios_test_ping' },
        { text: '📍 Family Location Menu', callback_data: 'ui:location_menu' }
      ]
    ]
  });
}

async function runIosTestPingMessage(chatId, linked) {
  const tz = linked.timeZone || DEFAULT_TZ;
  const [pingRes, mapRes, locRes] = await Promise.all([
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/connectors/apple-health/shortcut`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${linked.token}`,
        'content-type': 'application/json',
        origin: VANTAGE_LOCAL_URL
      },
      body: JSON.stringify({
        timeZone: tz,
        triggerContext: 'telegram_test_ping',
        metrics: {}
      }),
      signal: AbortSignal.timeout(10_000)
    }).catch(() => null),
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/connectors/mappings`, {
      headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
      signal: AbortSignal.timeout(8_000)
    }).catch(() => null),
    fetch(`${VANTAGE_LOCAL_URL}/api/v1/location`, {
      headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
      signal: AbortSignal.timeout(8_000)
    }).catch(() => null)
  ]);

  const ping = pingRes && pingRes.ok ? await pingRes.json().catch(() => null) : null;
  const mapData = mapRes && mapRes.ok ? await mapRes.json().catch(() => ({})) : {};
  const locData = locRes && locRes.ok ? await locRes.json().catch(() => ({})) : {};
  if (!ping?.ok) {
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: '⚠️ Cloud sync ping did not succeed — run /ios to mint a fresh sync token.'
    });
    return;
  }

  const mappingsCount = Array.isArray(mapData.mappings) ? mapData.mappings.length : 0;
  const myLoc = locData?.myLocation;
  const locSummary =
    myLoc && myLoc.placeText
      ? `${myLoc.placeText} (${myLoc.source || 'synced'})`
      : 'Waiting for first iPhone GPS run';

  const hLines = [
    `✅ <b>iPhone Cloud Sync Endpoint Verified!</b>`,
    `Account: <b>${escapeTgHtml(linked.username)}</b>`,
    `Configured metric bindings: <b>${mappingsCount}</b> <i>(auto-provisions on first HealthKit run if 0)</i>`,
    `Latest location on file: <b>${escapeTgHtml(locSummary)}</b>`,
    '',
    `<b>📱 Sample iPhone Banner Payload Returned:</b>`,
    `• Title: <code>${escapeTgHtml(ping.notificationTitle || 'Vantage Connected')}</code>`,
    `• Body: <code>${escapeTgHtml(ping.notificationBody || 'Cloud sync & token verified.')}</code>`,
    ...(ping.dueReminderTitle ? [`• Active Reminder Cue: <b>${escapeTgHtml(ping.dueReminderTitle)}</b>`] : []),
    ...(ping.activeSprintTitle ? [`• Active Sprint Cue: <b>${escapeTgHtml(ping.activeSprintTitle)}</b>`] : []),
    '',
    `<i>Now tap <b>Vantage Health Sync</b> once in your iPhone Shortcuts app to push live HealthKit + GPS data!</i>`
  ];
  await tgSendRichMessage(chatId, hLines.join('\n'), hLines.join('\n').replace(/<[^>]+>/g, ''));
}

// ---------------------------------------------------------------------------
// Update Router (Messages + Callback Buttons)
// ---------------------------------------------------------------------------
async function handlePairingCommand(chatId, tgUser, rawArg) {
  const digits = String(rawArg ?? '').replace(/\D+/g, '');
  if (!/^\d{6}$/.test(digits)) {
    const linked = getLinkedUser(tgUser.id);
    if (linked) {
      await sendCapabilitiesGuide(chatId, linked);
      return;
    }
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: [
        'Welcome to Vantage!',
        '',
        'Link your personal Vantage account in 10 seconds:',
        `1. Open ${VANTAGE_PUBLIC_URL}/personal-dashboard`,
        '2. Go to Settings → Devices & Connectors → click "Get 6-Digit Adapter Code"',
        '3. Send: /pair <6-digit-code>'
      ].join('\n')
    });
    return;
  }

  const claimed = await claimPairCode(digits);
  if (!claimed || !claimed.token) {
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'That 6-digit pairing code was invalid or expired (codes last 10 minutes). Generate a fresh code in Vantage Settings → Devices & Connectors and send /pair <code>.'
    });
    return;
  }

  setLinkedUser(tgUser.id, {
    token: claimed.token,
    username: claimed.username,
    workspace: claimed.workspace,
    tgFirstName: tgUser.first_name || '',
    timeZone: DEFAULT_TZ
  });

  await tgCall('sendMessage', {
    chat_id: chatId,
    text: `Linked! Your Telegram is now connected to Vantage account "${claimed.username}".\n\nSend multiple messages back-to-back, drop a product nutrition label or QR/barcode photo, open the Mini App for live camera QR scanning & 3D dashboards, or tap /align anytime to realign goals:`,
    reply_markup: defaultActionKeyboard({ saved: false, hasPending: false })
  });
}

async function handleCallbackQuery(cb) {
  const cbId = cb.id;
  const chatId = cb.message?.chat?.id;
  const tgUser = cb.from;
  const data = String(cb.data ?? '');
  // Email deck taps answer themselves, with a toast, so they run before the generic empty answer.
  if (data === 'em:open' || data.startsWith('em:')) {
    await handleEmailDeckCallback(cb);
    return;
  }
  await tgCall('answerCallbackQuery', { callback_query_id: cbId }, 5_000).catch(() => null);
  if (!chatId || !tgUser) return;

  const linked = getLinkedUser(tgUser.id);
  if (!linked) {
    await handlePairingCommand(chatId, tgUser, '');
    return;
  }

  if (data.startsWith('emailarchive:')) {
    await handleEmailArchiveCallback(chatId, linked, data.slice('emailarchive:'.length), cb.message?.message_id).catch(() => null);
    return;
  }

  if (data.startsWith('quickrepeat:')) {
    await handleQuickRepeatCallback(chatId, linked, data.slice('quickrepeat:'.length).trim()).catch(() => null);
    return;
  }

  if (data.startsWith('briefquiet:')) {
    await handleBriefQuietCallback(chatId, linked, data.slice('briefquiet:'.length).trim()).catch(() => null);
    return;
  }

  // "Next routine" under a brief: the Today card already shows the routine's next slot with its items.
  if (data === 'briefnext:routine') {
    await handleTodayCommand(chatId, linked).catch(() => null);
    return;
  }

  if (data.startsWith('docfetch:')) {
    await handleDocFetchCallback(chatId, linked, data.slice('docfetch:'.length)).catch(() => null);
    return;
  }

  if (data.startsWith('cmd:')) {
    const word = data.slice(4);
    enqueueCoalescedTurn(chatId, tgUser.id, word, { immediate: true });
    return;
  }

  if (data.startsWith('ql:')) {
    const presetId = data.slice(3).trim();
    const tz = linked.timeZone || DEFAULT_TZ;
    const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/quick-presets/execute`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${linked.token}`,
        'content-type': 'application/json',
        origin: VANTAGE_LOCAL_URL
      },
      body: JSON.stringify({ id: presetId, timeZone: tz }),
      signal: AbortSignal.timeout(8_000)
    }).catch(() => null);
    const res = r && r.ok ? await r.json().catch(() => null) : null;
    if (!res?.ok) {
      await tgCall('sendMessage', { chat_id: chatId, text: 'Could not quick-log that preset — run /quick to refresh.' });
      return;
    }
    const goalLinesH = (res.goals || []).slice(0, 4).map(g => {
      const u = g.unit ? ` ${g.unit}` : '';
      const tgt = g.comparator === 'between' && g.valueHigh != null
        ? `${g.target}–${g.valueHigh}${u}`
        : `${g.comparator === 'at-most' ? '≤' : '≥'} ${g.target}${u}`;
      return `• ${escapeTgHtml(g.label)}: <b>${escapeTgHtml(String(g.actual) + u)}</b> / ${escapeTgHtml(tgt)}`;
    });
    const htmlMsg = [
      `⚡ <b>Logged in 1 tap:</b> ${escapeTgHtml(res.preset.label)} <i>(${escapeTgHtml(res.preset.tableName)} · ${escapeTgHtml(res.localTime)})</i>`,
      res.preset.subtitle ? `<code>${escapeTgHtml(res.preset.subtitle)}</code>` : '',
      ...(goalLinesH.length ? ['', '<b>📊 Updated Today:</b>', ...goalLinesH] : [])
    ].filter(Boolean).join('\n');
    await tgSendRichMessage(chatId, htmlMsg, `⚡ Logged: ${res.preset.label} (${res.preset.tableName} ${res.localTime})`);
    return;
  }

  if (data === 'ui:eod_card' || data === 'ui:weekly_card') {
    await sendTyping(chatId);
    const endpoint = data === 'ui:weekly_card' ? '/api/v1/digests/weekly' : '/api/v1/digests/eod';
    const tz = linked.timeZone || DEFAULT_TZ;
    await fetch(`${VANTAGE_LOCAL_URL}${endpoint}?zone=${encodeURIComponent(tz)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
      signal: AbortSignal.timeout(15_000)
    }).catch(() => null);
    await pollPendingNotificationsOnce().catch(() => null);
    return;
  }

  if (data === 'ui:card') {
    await sendTyping(chatId);
    const snap = await vantageSnapshot(linked.token, linked.timeZone || DEFAULT_TZ);
    if (snap) {
      let pngPath = '';
      try {
        pngPath = await renderSnapshotPng(snap, 'Live Workspace Snapshot');
        const cap = `${linked.username} · ${snap.localDate}`;
        await tgSendPhoto(chatId, pngPath, `<b>${escapeTgHtml(linked.username)}</b> · ${escapeTgHtml(snap.localDate)}`, cap, defaultActionKeyboard({ saved: false }));
      } finally {
        if (pngPath) {
          try { unlinkSync(pngPath); } catch { /* ignore */ }
        }
      }
    }
    return;
  }

  if (data === 'ui:tables') {
    await showTablesMenu(chatId, linked);
    return;
  }

  if (data === 'ui:reminders') {
    await showRemindersMenu(chatId, linked);
    return;
  }

  if (data === 'ui:new_reminder') {
    pendingPrompts.set(chatId, {
      expiresAt: Date.now() + 10 * 60_000,
      buildCommand: txt => `Set a reminder: ${txt}`
    });
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'What should I remind you about, and at what time? (e.g., "Drink amla juice at 1:30 pm daily")',
      reply_markup: { force_reply: true, selective: true }
    });
    return;
  }

  if (data.startsWith('ro:')) {
    const parts = data.split(':');
    const code = parts[1];
    const outboxId = parts[2];
    const msgId = cb.message?.message_id;
    const origPlain = String(cb.message?.text || cb.message?.caption || '').split('\n').filter(Boolean);
    const fallbackTitle = origPlain.length > 1 ? origPlain[1] : 'Reminder';
    if (!outboxId) return;

    if (code === 's') {
      const mins = Number.parseInt(parts[3] || '30', 10) || 30;
      const acted = await vantageActOutbox(linked.token, outboxId, 'snooze', mins);
      const cleanTitle = acted?.title || fallbackTitle;
      const label = `<b>${escapeTgHtml(cleanTitle)}</b>`;
      await tgEditRichMessage(
        chatId,
        msgId,
        `⏰ Snoozed ${label} for <b>${mins} min</b>.`,
        `Snoozed ${cleanTitle} for ${mins} min.`,
        { inline_keyboard: [] }
      );
      return;
    }

    if (code === 'x') {
      const acted = await vantageActOutbox(linked.token, outboxId, 'dismiss', 30);
      const cleanTitle = acted?.title || fallbackTitle;
      const label = `<b>${escapeTgHtml(cleanTitle)}</b>`;
      await tgEditRichMessage(
        chatId,
        msgId,
        `⏭ Skipped this occurrence: ${label}`,
        `Skipped this occurrence: ${cleanTitle}`,
        { inline_keyboard: [] }
      );
      return;
    }

    const acted = await vantageActOutbox(linked.token, outboxId, 'done', 30);
    const cleanTitle = acted?.title || fallbackTitle;
    const label = `<b>${escapeTgHtml(cleanTitle)}</b>`;
    if (code === 'l' && acted?.logPrompt) {
      await tgEditRichMessage(
        chatId,
        msgId,
        `✅ Marked ${label} done &amp; logging to Vantage…`,
        `Marked ${cleanTitle} done & logging to Vantage…`,
        { inline_keyboard: [] }
      );
      enqueueCoalescedTurn(chatId, tgUser.id, acted.logPrompt, { immediate: true });
      return;
    }

    await tgEditRichMessage(
      chatId,
      msgId,
      `✅ Completed: ${label}`,
      `Completed: ${cleanTitle}`,
      { inline_keyboard: [] }
    );
    return;
  }

  if (data.startsWith('rm:')) {
    const parts = data.split(':');
    const code = parts[1];
    const remId = parts[2];
    const msgId = cb.message?.message_id;
    if (!remId) return;
    if (code === 't') {
      await vantageToggleReminder(linked.token, { id: remId, test: true });
      await deliverPendingOutboxOnce();
      return;
    }
    if (code === 'p' || code === 'r') {
      await vantageToggleReminder(linked.token, { id: remId, enabled: code === 'r' });
      await showRemindersMenu(chatId, linked, msgId);
      return;
    }
    if (code === 'd') {
      await vantageDeleteReminder(linked.token, remId);
      await showRemindersMenu(chatId, linked, msgId);
      return;
    }
    if (code === 'e') {
      const data = await vantageGetReminders(linked.token);
      const found = (data?.reminders || []).find(r => r.id === remId);
      if (!found) return;
      pendingPrompts.set(chatId, {
        expiresAt: Date.now() + 10 * 60_000,
        kind: 'edit_reminder_direct',
        reminder: found
      });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Editing "${found.title}" (currently ${formatTime12hTg(found.timeOfDay)}).\nReply with the new time (e.g. "7:30 pm") or "New title @ 7:30 pm":`,
        reply_markup: { force_reply: true, selective: true }
      });
      return;
    }
  }

  if (data === 'ui:align') {
    await showAlignmentMenu(chatId);
    return;
  }

  if (data === 'ui:align_custom') {
    pendingPrompts.set(chatId, {
      expiresAt: Date.now() + 10 * 60_000,
      kind: 'target_align_objective'
    });
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'Describe your new goal or what changed (for example: "Switch to maintenance around current baseline" or "Focus on balanced health without strict muscle-gain push"):',
      reply_markup: { force_reply: true, selective: true }
    });
    return;
  }

  if (data === 'ui:new_tracker') {
    pendingPrompts.set(chatId, {
      expiresAt: Date.now() + 10 * 60_000,
      buildCommand: text => `Create a new tracker: ${text}`
    });
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'Reply with what you want to track and its columns:',
      reply_markup: { force_reply: true, selective: true }
    });
    return;
  }

  if (data === 'ui:dismiss_msg') {
    if (cb.message?.message_id) {
      await tgDeleteMessage(chatId, cb.message.message_id).catch(() => null);
    }
    return;
  }

  if (data === 'ui:quick_reply') {
    pendingPrompts.set(chatId, {
      expiresAt: Date.now() + 15 * 60_000,
      buildCommand: txt => txt
    });
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'Type your reply below to finish logging your entry:',
      reply_markup: { force_reply: true, selective: true }
    });
    return;
  }

  if (data === 'ui:wisdom_refresh') {
    await sendTyping(chatId);
    await showDailyWisdomMessage(chatId, linked, true);
    return;
  }

  if (data === 'ui:pulse_card') {
    await sendTyping(chatId);
    await showPulsePictureMessage(chatId, linked);
    return;
  }

  if (data === 'ui:pulse_now') {
    await sendQuickPulseCheckinNow(chatId, linked);
    return;
  }

  if (data === 'ui:ios_setup') {
    await sendTyping(chatId);
    await showIosShortcutSetupMessage(chatId, linked);
    return;
  }

  if (data === 'ui:ios_test_ping') {
    await sendTyping(chatId);
    await runIosTestPingMessage(chatId, linked);
    return;
  }

  if (data === 'ui:location_menu') {
    await showLocationMenu(chatId, linked);
    return;
  }

  if (data.startsWith('pls_freq:')) {
    const cnt = Number.parseInt(data.split(':')[1] || '4', 10) || 4;
    const tz = linked.timeZone || DEFAULT_TZ;
    const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/pulse/schedule`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${linked.token}`,
        'content-type': 'application/json',
        origin: VANTAGE_LOCAL_URL
      },
      body: JSON.stringify({ timesPerDay: cnt, enabled: true, timeZone: tz }),
      signal: AbortSignal.timeout(10_000)
    }).catch(() => null);
    const res = r && r.ok ? await r.json().catch(() => null) : null;
    const slotsTxt = (res?.schedule?.timesOfDay || []).map(formatTime12hTg).join(', ');
    await tgSendRichMessage(
      chatId,
      `✅ <b>Feelings check-ins set to ${cnt}x/day!</b>\nSchedule: <code>${escapeTgHtml(slotsTxt || `${cnt}x daily`)}</code>`,
      `Feelings check-ins set to ${cnt}x/day (${slotsTxt})`
    );
    return;
  }

  if (data.startsWith('qrl:')) {
    const [, action, challengeId] = data.split(':');
    const msgId = cb.message?.message_id;
    if (!challengeId) return;
    if (action === 'd') {
      await fetch(`${VANTAGE_LOCAL_URL}/api/v1/auth/qr/deny`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify({ challengeId }),
        signal: AbortSignal.timeout(8_000)
      }).catch(() => null);
      if (msgId) {
        await tgEditRichMessage(chatId, msgId, '❌ <b>Declined browser sign-in request.</b>', 'Declined browser sign-in.', { inline_keyboard: [] });
      }
      return;
    }
    const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/auth/qr/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${linked.token}`,
        'content-type': 'application/json',
        origin: VANTAGE_LOCAL_URL
      },
      body: JSON.stringify({ challengeId }),
      signal: AbortSignal.timeout(8_000)
    }).catch(() => null);
    const res = r ? await r.json().catch(() => ({})) : {};
    if (r?.ok && res.ok) {
      const okHtml = `✅ <b>Browser signed in as ${escapeTgHtml(linked.username)}!</b>\n<i>Your browser window is opening ${escapeTgHtml(res.nextPath || '/personal-dashboard')} automatically.</i>`;
      if (msgId) await tgEditRichMessage(chatId, msgId, okHtml, `Browser signed in as ${linked.username}!`, { inline_keyboard: [] });
      else await tgSendRichMessage(chatId, okHtml, `Browser signed in as ${linked.username}!`);
    } else {
      const errMsg = res.error || 'QR code expired — click Refresh QR on the browser.';
      if (msgId) await tgEditRichMessage(chatId, msgId, `⚠️ ${escapeTgHtml(errMsg)}`, errMsg, { inline_keyboard: [] });
      else await tgCall('sendMessage', { chat_id: chatId, text: errMsg });
    }
    return;
  }

  if (data.startsWith('fu:')) {
    const [, action, fid] = data.split(':');
    const msgId = cb.message?.message_id;
    if (!fid) return;
    if (action === 'd') {
      await fetch(`${VANTAGE_LOCAL_URL}/api/v1/followups/resolve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify({ id: fid, action: 'dismissed' }),
        signal: AbortSignal.timeout(8_000)
      }).catch(() => null);
      if (msgId) {
        await tgEditRichMessage(chatId, msgId, '⏭ <i>Follow-up dismissed.</i>', 'Follow-up dismissed.', { inline_keyboard: [] });
      }
      return;
    }
    if (action === 'r') {
      pendingPrompts.set(chatId, {
        expiresAt: Date.now() + 15 * 60_000,
        buildCommand: txt => txt
      });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: 'Reply with the missing detail below and Vantage will complete your entry:',
        reply_markup: { force_reply: true, selective: true }
      });
      return;
    }
  }

  if (data.startsWith('ws:')) {
    const parts = data.split(':');
    const mode = parts[1];
    const wid = parts[2];
    if (!wid) return;
    if (mode === 'f') {
      const fb = parts[3] || 'resonated';
      await fetch(`${VANTAGE_LOCAL_URL}/api/v1/wisdom/feedback`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify({ id: wid, feedback: fb }),
        signal: AbortSignal.timeout(8_000)
      }).catch(() => null);
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: fb === 'practiced'
          ? '🌱 Logged as practiced! Your Wisdom Mentor will build on this tomorrow.'
          : '🎯 Noted that this insight resonated — shaping future daily reflections around it.'
      });
      return;
    }
    if (mode === 'r') {
      pendingPrompts.set(chatId, {
        expiresAt: Date.now() + 20 * 60_000,
        kind: 'wisdom_reflection_reply',
        wisdomId: wid
      });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: 'Write 1–3 honest lines on today’s reflection question:',
        reply_markup: { force_reply: true, selective: true }
      });
      return;
    }
  }

  if (data.startsWith('act:')) {
    const rec = actionCache.get(data.slice(4));
    if (!rec) {
      await tgCall('sendMessage', { chat_id: chatId, text: 'That button expired — tap Quick Log or Align for fresh options.' });
      return;
    }
    if (rec.kind === 'doc_commit' || rec.kind === 'doc_cancel' || rec.kind === 'media_archive') {
      await handleDocActionCallback(chatId, cb, linked, rec);
      return;
    }
    if (rec.kind === 'pulse_quick_log') {
      const tz = linked.timeZone || DEFAULT_TZ;
      if (rec.payload.outboxId) {
        await vantageActOutbox(linked.token, rec.payload.outboxId, 'done', 30).catch(() => null);
      }
      const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/pulse/log`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify({
          ...(rec.payload.tableName ? { tableName: rec.payload.tableName } : {}),
          stateLabel: rec.payload.stateLabel,
          intensity: rec.payload.intensity,
          timeZone: tz
        }),
        signal: AbortSignal.timeout(10_000)
      }).catch(() => null);
      const res = r && r.ok ? await r.json().catch(() => null) : null;
      const msgId = cb.message?.message_id;
      if (res?.ok) {
        const ctxAid = putAction('pulse_add_context', { entryId: res.entryId, tableName: res.tableName });
        const linkedNote = res.autoLinkedActivities?.length
          ? `\n🔗 <i>Auto-linked with: ${escapeTgHtml(res.autoLinkedActivities.join(' · '))}</i>`
          : '';
        const okHtml = `✅ <b>Logged in ${escapeTgHtml(res.tableName)}:</b> ${escapeTgHtml(rec.payload.stateLabel)} <code>(${rec.payload.intensity}/10 · ${escapeTgHtml(res.atTime)})</code>${linkedNote}`;
        const kb = {
          inline_keyboard: [
            [
              { text: '➕ Add What Triggered This', callback_data: `act:${ctxAid}` },
              { text: '📊 Feelings Picture', callback_data: 'ui:pulse_card' }
            ]
          ]
        };
        if (msgId) await tgEditRichMessage(chatId, msgId, okHtml, `Logged: ${rec.payload.stateLabel}`, kb);
        else await tgSendRichMessage(chatId, okHtml, `Logged: ${rec.payload.stateLabel}`, kb);
      }
      return;
    }
    if (rec.kind === 'pulse_custom_prompt') {
      if (rec.payload.outboxId) {
        await vantageActOutbox(linked.token, rec.payload.outboxId, 'done', 30).catch(() => null);
      }
      const tbl = rec.payload.tableName || 'Feelings';
      pendingPrompts.set(chatId, {
        expiresAt: Date.now() + 15 * 60_000,
        buildCommand: txt => `Log in ${tbl}: ${txt}`
      });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: 'How are you feeling right now, intensity (1–10), and what triggered it? (e.g. "Focused and calm 8/10 after gym session")',
        reply_markup: { force_reply: true, selective: true }
      });
      return;
    }
    if (rec.kind === 'pulse_add_context') {
      pendingPrompts.set(chatId, {
        expiresAt: Date.now() + 15 * 60_000,
        kind: 'pulse_context_reply',
        entryId: rec.payload.entryId,
        tableName: rec.payload.tableName
      });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: 'In a few words, what were you doing or what triggered this feeling?',
        reply_markup: { force_reply: true, selective: true }
      });
      return;
    }
    if (rec.kind === 'save_structured_scan') {
      const tz = linked.timeZone || DEFAULT_TZ;
      const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/connectors/quick-structured`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify({
          tableName: rec.payload.tableName,
          rows: rec.payload.rows,
          timeZone: tz
        }),
        signal: AbortSignal.timeout(10_000)
      }).catch(() => null);
      const res = r && r.ok ? await r.json().catch(() => null) : null;
      const msgId = cb.message?.message_id;
      if (res?.ok) {
        const txt = `✅ <b>Saved ${res.insertedCount} reading${res.insertedCount === 1 ? '' : 's'} to ${escapeTgHtml(res.tableName)}!</b>`;
        if (msgId) await tgEditRichMessage(chatId, msgId, txt, `Saved to ${res.tableName}!`, defaultActionKeyboard({ saved: true }));
        else await tgSendRichMessage(chatId, txt, `Saved to ${res.tableName}!`, defaultActionKeyboard({ saved: true }));
      } else {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Could not instant-save — forwarding through chat assistant…' });
        enqueueCoalescedTurn(chatId, tgUser.id, `Log in ${rec.payload.tableName}: ${JSON.stringify(rec.payload.rows)}`, { immediate: true });
      }
      return;
    }
    if (rec.kind === 'exec_solver_opt') {
      const tz = linked.timeZone || DEFAULT_TZ;
      const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/solver/execute`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify({
          optionId: rec.payload.optionId,
          tableName: rec.payload.tableName,
          timeZone: tz
        }),
        signal: AbortSignal.timeout(10_000)
      }).catch(() => null);
      const res = r && r.ok ? await r.json().catch(() => null) : null;
      if (res?.ok) {
        await tgSendRichMessage(
          chatId,
          `✅ <b>${escapeTgHtml(res.headline)}</b>`,
          res.headline,
          defaultActionKeyboard({ saved: true })
        );
      } else {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Could not log that solver option — run /solve for fresh options.' });
      }
      return;
    }
    if (rec.kind === 'start_sprint') {
      const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/sprints/start`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify(rec.payload),
        signal: AbortSignal.timeout(8_000)
      }).catch(() => null);
      const res = r && r.ok ? await r.json().catch(() => null) : null;
      if (res?.sprint) {
        const doneAid = putAction('complete_sprint', { sprintId: res.sprint.id, sprintTitle: res.sprint.sprintTitle });
        await tgSendRichMessage(
          chatId,
          `⏱ <b>25-Minute Sprint Started:</b> ${escapeTgHtml(res.sprint.sprintTitle)}\n<i>Zero perfectionism — just 25 focused minutes, then tap Complete below!</i>`,
          `25m Sprint started: ${res.sprint.sprintTitle}`,
          {
            inline_keyboard: [
              [{ text: '✅ Complete Sprint', callback_data: `act:${doneAid}` }],
              [{ text: '🚀 Open Live Countdown Timer', web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?view=sprints` } }]
            ]
          }
        );
      }
      return;
    }
    if (rec.kind === 'split_sprint') {
      const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/sprints/split`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify({ ...rec.payload, timeZone: linked.timeZone || DEFAULT_TZ }),
        signal: AbortSignal.timeout(8_000)
      }).catch(() => null);
      const res = r && r.ok ? await r.json().catch(() => null) : null;
      if (res?.sprint) {
        const doneAid = putAction('complete_sprint', { sprintId: res.sprint.id, sprintTitle: res.sprint.sprintTitle });
        await tgSendRichMessage(
          chatId,
          `✂️ <b>10-Minute Starter Sprint Live:</b> ${escapeTgHtml(res.sprint.sprintTitle)}`,
          `10m Starter Sprint: ${res.sprint.sprintTitle}`,
          { inline_keyboard: [[{ text: '✅ Mark 10m Starter Done', callback_data: `act:${doneAid}` }]] }
        );
      }
      return;
    }
    if (rec.kind === 'complete_sprint') {
      const r = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/sprints/complete`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${linked.token}`,
          'content-type': 'application/json',
          origin: VANTAGE_LOCAL_URL
        },
        body: JSON.stringify({ sprintId: rec.payload.sprintId, sprintTitle: rec.payload.sprintTitle, markSourceDone: true }),
        signal: AbortSignal.timeout(8_000)
      }).catch(() => null);
      const res = r && r.ok ? await r.json().catch(() => null) : null;
      if (res?.ok) {
        await tgSendRichMessage(
          chatId,
          `🎉 <b>Sprint Completed:</b> ${escapeTgHtml(rec.payload.sprintTitle || 'Focused Sprint')}${res.updatedSourceRow ? '\n✅ <i>Source action marked Done!</i>' : ''}`,
          `Sprint completed: ${rec.payload.sprintTitle || 'Focused Sprint'}`
        );
      }
      return;
    }
    if (rec.kind === 'run_target_eval') {
      await runTelegramTargetAlignment(chatId, linked, rec.payload.objective || '');
      return;
    }
    if (rec.kind === 'apply_target_proposal') {
      try {
        const applied = await vantageApplyTargets(linked.token, rec.payload.proposalId);
        const auditNote = applied.loggedDecisionRow
          ? '\n📋 <i>Recorded before/after entry in your Decision log for 3-week review.</i>'
          : '';
        await tgSendRichMessage(
          chatId,
          `✅ <b>Applied ${applied.appliedCount} target adjustment${applied.appliedCount === 1 ? '' : 's'}</b>${applied.profileUpdated ? ' + updated profile objective' : ''}!${auditNote}`,
          `Applied ${applied.appliedCount} target adjustment(s)!`,
          defaultActionKeyboard({ saved: false })
        );
      } catch (err) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `Could not apply proposal: ${err instanceof Error ? err.message : 'Run /align again.'}`
        });
      }
      return;
    }
    if (rec.kind === 'save_generated_page') {
      try {
        const saved = await savePageSpecForUser(
          VANTAGE_LOCAL_URL,
          linked.token,
          rec.payload.title,
          rec.payload.pageSpec
        );
        await tgSendRichMessage(
          chatId,
          `📌 Saved <b>${escapeTgHtml(saved.name)}</b> (revision ${saved.revision}) to your Dashboards!`,
          `📌 Saved "${saved.name}" (revision ${saved.revision}) to your Dashboards!`,
          {
            inline_keyboard: [
              [
                {
                  text: `📱 Open ${saved.name.slice(0, 22)}`,
                  web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/?dashboard=${encodeURIComponent(saved.name)}` }
                }
              ]
            ]
          }
        );
      } catch (err) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `Could not save dashboard: ${err instanceof Error ? err.message : 'Please try again.'}`
        });
      }
      return;
    }
    if (rec.kind === 'chat_signal') {
      await vantageSignal(linked.token, rec.payload.exchangeId, rec.payload.kind, 'Flagged from Telegram for quality review');
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: '🛠 Flagged for the 6-hour quality monitor — we will review and improve this reply pattern.'
      });
      return;
    }
    if (rec.kind === 'pick_table') {
      await showTableQuickItems(chatId, linked, rec.payload.tableName);
      return;
    }
    if (rec.kind === 'pick_item') {
      await showItemProgressionButtons(chatId, rec.payload.table, rec.payload.item);
      return;
    }
    if (rec.kind === 'run_cmd') {
      enqueueCoalescedTurn(chatId, tgUser.id, rec.payload.cmd, { immediate: true });
      return;
    }
    if (rec.kind === 'log_scanned_mult') {
      const cmd = formatScaledLogCommand(rec.payload.itemData, rec.payload.mult);
      enqueueCoalescedTurn(chatId, tgUser.id, cmd, { immediate: true });
      return;
    }
    if (rec.kind === 'prompt_scanned_custom') {
      const itemData = rec.payload.itemData;
      pendingPrompts.set(chatId, {
        expiresAt: Date.now() + 10 * 60_000,
        buildCommand: userAmt => {
          const num = parseFloat(String(userAmt).replace(/[^0-9.]/g, ''));
          const basis = Number(itemData.basisAmount || 1) || 1;
          if (Number.isFinite(num) && num > 0) {
            return formatScaledLogCommand(itemData, num / basis);
          }
          return `${itemData.naturalLogCommand || itemData.itemName} (${userAmt})`;
        }
      });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `How many ${itemData.basisUnit || 'servings'} of ${itemData.itemName} did you have? (Basis: ${itemData.basisAmount || 1} ${itemData.basisUnit || 'serving'})`,
        reply_markup: { force_reply: true, selective: true }
      });
      return;
    }
    if (rec.kind === 'prompt_new_row') {
      const t = rec.payload.table;
      const fNames = (t.fields || [])
        .filter(f => f.name !== t.timeField && f.name !== 'at_time')
        .map(f => `${f.label}${f.unit ? ' (' + f.unit + ')' : ''}`)
        .slice(0, 6)
        .join(', ');
      pendingPrompts.set(chatId, {
        expiresAt: Date.now() + 10 * 60_000,
        buildCommand: txt => `Add to ${t.name}: ${txt}`
      });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Enter your ${t.name} entry (${fNames}):`,
        reply_markup: { force_reply: true, selective: true }
      });
      return;
    }
    if (rec.kind === 'prompt_custom_item') {
      const { table: t, itemLabel } = rec.payload;
      const fNames = (t.fields || [])
        .filter(f => f.name !== t.timeField && f.name !== t.keyField && f.name !== 'at_time')
        .map(f => `${f.label}${f.unit ? ' (' + f.unit + ')' : ''}`)
        .slice(0, 5)
        .join(', ');
      pendingPrompts.set(chatId, {
        expiresAt: Date.now() + 10 * 60_000,
        buildCommand: txt => `Add to ${t.name}: ${itemLabel} ${txt}`
      });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Enter values for ${itemLabel} (${fNames}):`,
        reply_markup: { force_reply: true, selective: true }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Document fetch-back: search the person's indexed files and send one back.
// Generic verbs only. What a file is about comes from the person's own stored metadata.
// ---------------------------------------------------------------------------
async function vantageGetJson(linked, path, timeoutMs = 20_000) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}${path}`, {
    headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(timeoutMs)
  }).catch(() => null);
  if (!res) return { ok: false, status: 0, data: null };
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => null) };
}

function docCaption(doc) {
  const parts = [`<b>${escapeTgHtml(doc.name)}</b>`];
  if (doc.documentDate) parts.push(escapeTgHtml(doc.documentDate));
  if (Array.isArray(doc.tags) && doc.tags.length) parts.push(doc.tags.slice(0, 6).map(t => `#${escapeTgHtml(String(t).replace(/\s+/g, '_'))}`).join(' '));
  if (doc.webViewLink) parts.push(`<a href="${escapeTgHtml(doc.webViewLink)}">Open in Drive</a>`);
  return parts.join('\n');
}

async function tgSendDocumentBytes(chatId, buffer, fileName, captionHtml) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('document', new Blob([buffer]), fileName);
  if (captionHtml) {
    form.append('caption', captionHtml.slice(0, 1000));
    form.append('parse_mode', 'HTML');
  }
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(60_000)
  }).catch(() => null);
  const out = res ? await res.json().catch(() => ({ ok: false })) : { ok: false };
  return Boolean(out?.ok);
}

/** Downloads one indexed file and sends it; falls back to the Drive link when bytes are not available. */
async function sendIndexedDocument(chatId, linked, doc) {
  const res = await fetch(`${VANTAGE_LOCAL_URL}/api/v1/personal/documents/${encodeURIComponent(doc.archiveId)}/download`, {
    headers: { authorization: `Bearer ${linked.token}`, origin: VANTAGE_LOCAL_URL },
    signal: AbortSignal.timeout(120_000)
  }).catch(() => null);
  if (res?.ok) {
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > 0 && await tgSendDocumentBytes(chatId, bytes, safeUploadName(doc.name, 'file'), docCaption(doc))) return;
  }
  if (doc.webViewLink) {
    await tgCall('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `${docCaption(doc)}\n\n(The file itself could not be sent, so here is the link.)` });
    return;
  }
  await tgCall('sendMessage', { chat_id: chatId, text: `Found "${doc.name}" but its file is not available to send.` });
}

/** Handles one fetch-back request. Returns true when it replied, false when nothing matched and the chat may answer. */
async function handleDocFetch(chatId, linked, query, { announceEmpty = false, intent = null } = {}) {
  const fetchIntent = intent ?? { query, latest: false, kind: '', explicitFile: announceEmpty };
  const found = await vantageGetJson(linked, `/api/v1/personal/documents/search?limit=50&q=${encodeURIComponent(fetchIntent.query)}`);
  const matches = Array.isArray(found.data?.matches) ? found.data.matches : [];
  const pick = found.ok ? pickFetchTarget(matches, fetchIntent) : { mode: 'none' };
  if (pick.mode === 'none') {
    if (announceEmpty || fetchIntent.explicitFile) {
      const what = fetchIntent.query ? ` matches "${fetchIntent.query}"` : '';
      await tgCall('sendMessage', { chat_id: chatId, text: found.ok ? `No indexed file${what || ' yet'}.` : 'I could not reach your files just now. Try again in a moment.' });
      return true;
    }
    return false;
  }
  if (pick.mode === 'send') {
    await sendIndexedDocument(chatId, linked, pick.doc);
    return true;
  }
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: fetchIntent.query ? `Found ${matches.length} files for "${fetchIntent.query}". Tap one to get it:` : 'Recent files. Tap one to get it:',
    reply_markup: {
      inline_keyboard: pick.docs.map(d => [{
        text: `${d.name}${d.documentDate ? ` · ${d.documentDate}` : ''}`.slice(0, 60),
        callback_data: `docfetch:${d.archiveId}`.slice(0, 64)
      }])
    }
  });
  return true;
}

async function handleDocsList(chatId, linked) {
  const found = await vantageGetJson(linked, '/api/v1/personal/documents/search?limit=6');
  const matches = Array.isArray(found.data?.matches) ? found.data.matches : [];
  if (matches.length === 0) {
    await tgCall('sendMessage', { chat_id: chatId, text: 'No indexed files yet.' });
    return;
  }
  await tgCall('sendMessage', {
    chat_id: chatId,
    text: 'Recent files. Tap one to get it:',
    reply_markup: {
      inline_keyboard: matches.map(d => [{
        text: `${d.name}${d.documentDate ? ` · ${d.documentDate}` : ''}`.slice(0, 60),
        callback_data: `docfetch:${d.archiveId}`.slice(0, 64)
      }])
    }
  });
}

async function handleDocFetchCallback(chatId, linked, archiveId) {
  const found = await vantageGetJson(linked, '/api/v1/personal/documents/search?limit=50');
  const all = Array.isArray(found.data?.matches) ? found.data.matches : [];
  const doc = all.find(d => d.archiveId === archiveId) ?? { archiveId, name: 'file', tags: [], webViewLink: '', documentDate: '' };
  await sendIndexedDocument(chatId, linked, doc);
}

/**
 * Copies one plain message to the Voyage channel inbound endpoint. Only called when VOYAGE_INBOUND_URL is set.
 * Failures are swallowed: the Telegram reply path never waits on, or fails because of, this copy.
 */
async function forwardToVoyageChannel(userId, text) {
  try {
    const res = await fetch(VOYAGE_INBOUND_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId, text }),
      signal: AbortSignal.timeout(5_000)
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function handleMessage(msg) {
  const chatId = msg.chat?.id;
  const tgUser = msg.from;
  if (!chatId || !tgUser) return;

  const text = String(msg.text ?? '').trim();
  // Commands are not forwarded: a command can carry a pairing code.
  if (VOYAGE_INBOUND_URL && text && !text.startsWith('/')) void forwardToVoyageChannel(String(tgUser.id), text);

  // Commands (/start, /pair, /whoami, /unlink, /status, /card, /log, /align, /help, /capabilities)
  if (text.startsWith('/')) {
    const [rawCmd, ...rest] = text.split(/\s+/);
    const cmd = rawCmd.toLowerCase().split('@')[0];
    const arg = rest.join(' ').trim();

    if (cmd === '/start' || cmd === '/pair') {
      const qrlId = extractQrChallengeFromRaw(arg);
      if (qrlId) {
        const linkedForQr = getLinkedUser(tgUser.id);
        if (!linkedForQr) {
          await tgCall('sendMessage', {
            chat_id: chatId,
            text: 'Link your Telegram account to Vantage first (/pair <6-digit-code>), then scan the browser QR code again to sign in.'
          });
          return;
        }
        await promptQrLoginApproval(chatId, linkedForQr, qrlId);
        return;
      }
      const cleanArg = arg.replace(/^link[_-]?/i, '');
      await handlePairingCommand(chatId, tgUser, cleanArg);
      return;
    }
    if (cmd === '/unlink') {
      const removed = removeLinkedUser(tgUser.id);
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: removed ? 'Unlinked your Telegram from Vantage.' : 'No Vantage account was linked.'
      });
      return;
    }
    if (cmd === '/whoami') {
      const linked = getLinkedUser(tgUser.id);
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: linked
          ? `Linked to Vantage account "${linked.username}" (${linked.workspace}).`
          : 'Not linked yet. Generate a 6-digit code in Vantage Settings → Devices & Connectors and send /pair <code>.'
      });
      return;
    }

    const linked = getLinkedUser(tgUser.id);
    if (!linked) {
      await handlePairingCommand(chatId, tgUser, '');
      return;
    }
    if (!linked.chatId || linked.chatId !== chatId) {
      setLinkedUser(tgUser.id, { ...linked, chatId });
    }
    if (cmd === '/doc' || cmd === '/docs') {
      if (cmd === '/docs' || !arg) {
        await handleDocsList(chatId, linked);
      } else {
        await handleDocFetch(chatId, linked, arg, { announceEmpty: true });
      }
      return;
    }
    if (cmd === '/reminders' || cmd === '/reminder' || cmd === '/alerts') {
      await reactSeen(chatId, msg.message_id);
      if (arg) {
        enqueueCoalescedTurn(chatId, tgUser.id, `Set reminder: ${arg}`, { immediate: true });
      } else {
        await showRemindersMenu(chatId, linked);
      }
      return;
    }
    if (cmd === '/location' || cmd === '/family' || cmd === '/where') {
      await reactSeen(chatId, msg.message_id);
      if (arg) {
        enqueueCoalescedTurn(chatId, tgUser.id, `Where is ${arg}?`, { immediate: true });
      } else {
        await showLocationMenu(chatId, linked);
      }
      return;
    }
    if (cmd === '/route' || cmd === '/places' || cmd === '/timeline') {
      await reactSeen(chatId, msg.message_id);
      await showRouteTimelineMessage(chatId, linked);
      return;
    }
    if (cmd === '/email') {
      await reactSeen(chatId, msg.message_id);
      await handleEmailCommand(chatId, linked, arg);
      return;
    }
    if (cmd === '/cal' || cmd === '/calendar') {
      await handleCalendarCommand(chatId, linked, text.replace(/^\S+\s*/, ''), msg.message_id);
      return;
    }
    if (cmd === '/brief') {
      await reactSeen(chatId, msg.message_id);
      await handleBriefCommand(chatId, linked, arg);
      return;
    }
    if (cmd === '/watchdog') {
      await reactSeen(chatId, msg.message_id);
      await handleWatchdogCommand(chatId, linked);
      return;
    }
    if (cmd === '/vault') {
      await handleVaultCommand(chatId, linked, text.replace(/^\S+\s*/, ''), msg.message_id);
      return;
    }
    if (cmd === '/drive') {
      await reactSeen(chatId, msg.message_id);
      await handleDriveCommand(chatId, linked, arg);
      return;
    }
    if (cmd === '/help' || cmd === '/capabilities') {
      await reactSeen(chatId, msg.message_id);
      await sendCapabilitiesGuide(chatId, linked);
      return;
    }
    if (cmd === '/align' || cmd === '/targets') {
      await reactSeen(chatId, msg.message_id);
      if (arg) await runTelegramTargetAlignment(chatId, linked, arg);
      else await showAlignmentMenu(chatId);
      return;
    }
    if (cmd === '/today') {
      await reactSeen(chatId, msg.message_id);
      await handleTodayCommand(chatId, linked);
      return;
    }
    if (cmd === '/status' || cmd === '/card') {
      await handleCallbackQuery({ id: '0', from: tgUser, message: { chat: { id: chatId } }, data: 'ui:card' });
      return;
    }
    if (cmd === '/quick') {
      await reactSeen(chatId, msg.message_id);
      await showQuickPresetsMenu(chatId, linked);
      return;
    }
    if (cmd === '/log') {
      await showTablesMenu(chatId, linked);
      return;
    }
    if (cmd === '/eod') {
      await reactSeen(chatId, msg.message_id);
      await handleCallbackQuery({ id: '0', from: tgUser, message: { chat: { id: chatId } }, data: 'ui:eod_card' });
      return;
    }
    if (cmd === '/weekly') {
      await reactSeen(chatId, msg.message_id);
      await handleCallbackQuery({ id: '0', from: tgUser, message: { chat: { id: chatId } }, data: 'ui:weekly_card' });
      return;
    }
    if (cmd === '/insights' || cmd === '/eta' || cmd === '/forecast' || cmd === '/care') {
      await reactSeen(chatId, msg.message_id);
      await showInsightsAndForecastsMessage(chatId, linked);
      return;
    }
    if (cmd === '/solve' || cmd === '/solver') {
      await reactSeen(chatId, msg.message_id);
      await showRemainingSolverMessage(chatId, linked);
      return;
    }
    if (cmd === '/sprint' || cmd === '/sprints') {
      await reactSeen(chatId, msg.message_id);
      await showMicroSprintMessage(chatId, linked);
      return;
    }
    if (cmd === '/runway' || cmd === '/wealth' || cmd === '/sinking') {
      await reactSeen(chatId, msg.message_id);
      await showSinkingFundMessage(chatId, linked);
      return;
    }
    if (cmd === '/journey' || cmd === '/journeys' || cmd === '/ride') {
      await reactSeen(chatId, msg.message_id);
      await showJourneysMessage(chatId, linked);
      return;
    }
    if (cmd === '/wisdom' || cmd === '/mind' || cmd === '/reflect') {
      await reactSeen(chatId, msg.message_id);
      await showDailyWisdomMessage(chatId, linked, false);
      return;
    }
    if (cmd === '/feelings' || cmd === '/feeling' || cmd === '/mood' || cmd === '/pulse') {
      await reactSeen(chatId, msg.message_id);
      await showPulsePictureMessage(chatId, linked);
      return;
    }
    if (cmd === '/ios' || cmd === '/iphone' || cmd === '/healthsync' || cmd === '/shortcut' || cmd === '/shortcuts') {
      await reactSeen(chatId, msg.message_id);
      await showIosShortcutSetupMessage(chatId, linked);
      return;
    }
    if (cmd === '/web' || cmd === '/browser' || cmd === '/login') {
      await reactSeen(chatId, msg.message_id);
      const rel = extractVantageRelPathFromRawUrl(arg) || (arg.startsWith('/') ? arg : '/personal-dashboard');
      await sendWebsiteSessionLaunchButton(chatId, linked, rel);
      return;
    }
    if (cmd === '/undo') {
      await reactSeen(chatId, msg.message_id);
      enqueueCoalescedTurn(chatId, tgUser.id, 'undo', { immediate: true });
      return;
    }
  }

  // Allow bare 6-digit code right after opening bot
  const linked = getLinkedUser(tgUser.id);
  if (!linked) {
    if (/^\d{3}\s?\d{3}$/.test(text)) {
      await handlePairingCommand(chatId, tgUser, text);
      return;
    }
    await handlePairingCommand(chatId, tgUser, '');
    return;
  }
  if (!linked.chatId || linked.chatId !== chatId) {
    setLinkedUser(tgUser.id, { ...linked, chatId });
  }

  // Acknowledge receipt immediately (WhatsApp-style seen reaction)
  if (!msg._isEditedLiveLocation) {
    await reactSeen(chatId, msg.message_id);
  }

  // Generic fetch-back: "send my <query>" and similar. Falls through to normal chat when no file matches.
  if (text && !msg.photo && !msg.document) {
    const docIntent = parseDocFetchIntent(text);
    if (docIntent && await handleDocFetch(chatId, linked, docIntent.query, { intent: docIntent }).catch(() => false)) return;
  }

  // Native Telegram Location Pin or Live Location Stream
  if (msg.location && typeof msg.location.latitude === 'number' && typeof msg.location.longitude === 'number') {
    const updated = await vantageUpdateLocation(linked.token, {
      latitude: msg.location.latitude,
      longitude: msg.location.longitude,
      ...(typeof msg.location.horizontal_accuracy === 'number'
        ? { accuracyMeters: msg.location.horizontal_accuracy }
        : {}),
      source: msg.location.live_period ? 'telegram_live' : 'telegram_pin',
      timeZone: linked.timeZone || DEFAULT_TZ
    });
    if (!msg._isEditedLiveLocation) {
      const place = updated?.location?.placeText || `${msg.location.latitude.toFixed(4)}, ${msg.location.longitude.toFixed(4)}`;
      const extra = updated?.notifiedViewers > 0 ? '\n✅ Sent live text update to your family contact!' : '';
      await tgSendRichMessage(
        chatId,
        `📍 <b>Location updated:</b> ${escapeTgHtml(place)}${msg.location.live_period ? '\n<i>Live Location active — Vantage will keep your text location fresh automatically while active.</i>' : ''}${escapeTgHtml(extra)}`,
        `📍 Location updated: ${place}${extra}`
      );
    }
    return;
  }

  // Check if user is answering a ForceReply prompt
  const promptState = pendingPrompts.get(chatId);
  if (promptState && text) {
    pendingPrompts.delete(chatId);
    if (Date.now() < promptState.expiresAt) {
      if (promptState.kind === 'pulse_context_reply' && promptState.entryId) {
        await fetch(`${VANTAGE_LOCAL_URL}/api/v1/pulse/context`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${linked.token}`,
            'content-type': 'application/json',
            origin: VANTAGE_LOCAL_URL
          },
          body: JSON.stringify({
            entryId: promptState.entryId,
            ...(promptState.tableName ? { tableName: promptState.tableName } : {}),
            contextText: text
          }),
          signal: AbortSignal.timeout(8_000)
        }).catch(() => null);
        await tgSendRichMessage(
          chatId,
          `💭 <b>Context saved:</b> <i>"${escapeTgHtml(text)}"</i>`,
          `Context saved: "${text}"`,
          { inline_keyboard: [[{ text: '📊 View Updated Feelings Picture', callback_data: 'ui:pulse_card' }]] }
        );
        return;
      }
      if (promptState.kind === 'wisdom_reflection_reply' && promptState.wisdomId) {
        await fetch(`${VANTAGE_LOCAL_URL}/api/v1/wisdom/feedback`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${linked.token}`,
            'content-type': 'application/json',
            origin: VANTAGE_LOCAL_URL
          },
          body: JSON.stringify({ id: promptState.wisdomId, feedback: 'reflected', userReflection: text }),
          signal: AbortSignal.timeout(8_000)
        }).catch(() => null);
        await tgSendRichMessage(
          chatId,
          `🧠 <b>Saved to your Wisdom Journal.</b>\n<i>Your reflection will help tailor tomorrow's guidance.</i>`,
          'Saved to your Wisdom Journal.'
        );
        return;
      }
      if (promptState.kind === 'target_align_objective') {
        await runTelegramTargetAlignment(chatId, linked, text);
        return;
      }
      if (promptState.kind === 'edit_reminder_direct' && promptState.reminder) {
        const rem = promptState.reminder;
        const atSplit = text.includes('@') ? text.split('@') : null;
        const candidateTime = (atSplit ? atSplit[atSplit.length - 1] : text).trim();
        const candidateTitle = atSplit ? atSplit.slice(0, -1).join('@').trim() : rem.title;
        if (/^\d{1,2}(?:[:.]\d{1,2})?\s*(?:a\.?m\.?|p\.?m\.?)?$/i.test(candidateTime)) {
          const updated = await vantageUpsertReminder(linked.token, {
            id: rem.id,
            title: candidateTitle || rem.title,
            timeOfDay: candidateTime,
            enabled: true
          });
          if (updated?.reminder) {
            await tgSendRichMessage(
              chatId,
              `✅ Updated <b>${escapeTgHtml(updated.reminder.title)}</b> → <code>${escapeTgHtml(formatTime12hTg(updated.reminder.timeOfDay))}</code>`,
              `Updated ${updated.reminder.title} -> ${formatTime12hTg(updated.reminder.timeOfDay)}`
            );
            await showRemindersMenu(chatId, linked);
            return;
          }
        }
        enqueueCoalescedTurn(chatId, tgUser.id, `Update reminder "${rem.title}": ${text}`, { immediate: true });
        return;
      }
      if (promptState.buildCommand) {
        enqueueCoalescedTurn(chatId, tgUser.id, promptState.buildCommand(text), { immediate: true });
        return;
      }
    }
  }

  // Voice notes / audio clips
  const audioObj = msg.voice || msg.audio;
  if (audioObj?.file_id) {
    try {
      const { buffer } = await tgDownloadFile(audioObj.file_id);
      const mime = audioObj.mime_type || 'audio/ogg';
      const transcript = await transcribeTelegramAudio(buffer, mime);
      if (transcript) {
        enqueueCoalescedTurn(chatId, tgUser.id, transcript);
      } else {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Could not hear words clearly in that audio clip — please try again.' });
      }
    } catch (err) {
      await tgCall('sendMessage', { chat_id: chatId, text: `Voice transcription error: ${err instanceof Error ? err.message : 'retry'}` });
    }
    return;
  }

  // Photos (compressed Telegram photo) OR uncompressed image documents (QR codes, barcodes, product labels)
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    const caption = String(msg.caption ?? '').trim();
    if (SCAN_CAPTION_PATTERN.test(caption)) {
      await offerScanArchive(chatId, largest.file_id, `photo-${Date.now()}.jpg`, 'image/jpeg');
    }
    await handleIncomingImageScan(chatId, tgUser, linked, largest.file_id, 'image/jpeg', caption);
    return;
  }

  if (
    msg.document?.file_id &&
    (String(msg.document.mime_type || '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(String(msg.document.file_name || '')))
  ) {
    await handleIncomingPdf(chatId, tgUser, linked, msg.document, String(msg.caption ?? '').trim());
    return;
  }

  if (msg.document?.file_id && String(msg.document.mime_type || '').toLowerCase().startsWith('image/')) {
    const caption = String(msg.caption ?? '').trim();
    if (SCAN_CAPTION_PATTERN.test(caption)) {
      await offerScanArchive(chatId, msg.document.file_id, safeUploadName(msg.document.file_name, `scan-${Date.now()}.jpg`), msg.document.mime_type);
    }
    await handleIncomingImageScan(chatId, tgUser, linked, msg.document.file_id, msg.document.mime_type, caption);
    return;
  }

  // Instant response for QR login string, pasted Vantage website URL, single-message capability inquiry, or rapid-fire coalescing
  if (text) {
    const pastedQrl = extractQrChallengeFromRaw(text);
    if (pastedQrl) {
      await promptQrLoginApproval(chatId, linked, pastedQrl);
      return;
    }
    const pastedSitePath = extractVantageRelPathFromRawUrl(text);
    if (pastedSitePath) {
      await sendWebsiteSessionLaunchButton(chatId, linked, pastedSitePath);
      return;
    }
    const isShortInstant = /^(yes|no|cancel|undo)$/i.test(text) || isPureCapabilityInquiry(text);
    enqueueCoalescedTurn(chatId, tgUser.id, text, { immediate: isShortInstant });
  }
}

// ---------------------------------------------------------------------------
// Long-Polling Daemon Loop
// ---------------------------------------------------------------------------
async function startPollingLoop() {
  if (!BOT_TOKEN) {
    console.error('[vantage-telegram] TELEGRAM_BOT_TOKEN is not set yet. Waiting / exiting cleanly.');
    process.exit(0);
  }

  const me = await tgCall('getMe', {}, 10_000);
  if (!me?.ok) {
    console.error('[vantage-telegram] Invalid TELEGRAM_BOT_TOKEN:', me?.description || 'getMe failed');
    process.exit(1);
  }
  console.log(`[vantage-telegram] Adapter active as @${me.result.username} (debounce=${DEBOUNCE_MS}ms)`);

  startTelegramMiniAppServer({
    port: Number(process.env.VANTAGE_TG_MINIAPP_PORT ?? 4181) || 4181,
    botToken: BOT_TOKEN,
    vantageLocalUrl: VANTAGE_LOCAL_URL,
    vantagePublicUrl: VANTAGE_PUBLIC_URL,
    getLinkedUser,
    defaultTz: DEFAULT_TZ,
    analyzePhotoFn: analyzeTelegramPhoto,
    analyzeCodeFn: analyzeScannedCode
  });

  await tgCall('deleteWebhook', { drop_pending_updates: false }, 10_000).catch(() => null);
  await tgCall(
    'setChatMenuButton',
    {
      menu_button: {
        type: 'web_app',
        text: 'Dashboards',
        web_app: { url: `${VANTAGE_PUBLIC_URL}/tg-miniapp/` }
      }
    },
    10_000
  ).catch(() => null);
  await tgCall(
    'setMyCommands',
    {
      commands: [
        { command: 'status', description: 'Visual progress card for today' },
        { command: 'ios', description: '1-tap iPhone Health + GPS + Reminder Shortcut setup & test' },
        { command: 'feelings', description: 'Feelings & activity correlation picture + 3-6x check-ins' },
        { command: 'solve', description: '1-tap Remaining-Target Solver (₹0 AI cost)' },
        { command: 'sprint', description: '25-minute anti-stall Micro-Sprint for goals' },
        { command: 'wisdom', description: 'Daily behavioural analysis & Wisdom Mentor' },
        { command: 'journey', description: 'Journey + Shoot Logbook (Google Maps & Photos)' },
        { command: 'runway', description: 'Net worth, liquid cash & obligation sinking fund' },
        { command: 'web', description: 'Open Vantage website signed into your session' },
        { command: 'log', description: '1-tap guided logging & progression buttons' },
        { command: 'reminders', description: 'View, test, pause or add repeating reminders' },
        { command: 'route', description: "Today's places, dwell times, km traveled & place-to-state insights" },
        { command: 'location', description: 'Family location sharing & live GPS status' },
        { command: 'align', description: 'Evaluate & realign targets or change objective' },
        { command: 'help', description: 'QR/barcode scan, photo, voice & Mini App guide' },
        { command: 'brief', description: 'Morning or evening brief (on/off)' },
        { command: 'undo', description: 'Undo last saved entry' }
      ]
    },
    10_000
  ).catch(() => null);

  startOutboxDeliveryLoop();
  startDailyRhythmLoop();

  let offset = 0;
  while (true) {
    try {
      const updates = await tgCall(
        'getUpdates',
        {
          offset,
          timeout: 15,
          allowed_updates: ['message', 'edited_message', 'callback_query']
        },
        25_000
      );
      if (updates?.ok && Array.isArray(updates.result)) {
        for (const upd of updates.result) {
          offset = Math.max(offset, Number(upd.update_id) + 1);
          logIncomingUpdate(upd);
          if (upd.callback_query) {
            void handleCallbackQuery(upd.callback_query).catch(err =>
              console.error('[vantage-telegram] callback error:', err)
            );
          } else if (upd.message) {
            void handleMessage(upd.message).catch(err =>
              console.error('[vantage-telegram] message error:', err)
            );
          } else if (upd.edited_message?.location) {
            void handleMessage({ ...upd.edited_message, _isEditedLiveLocation: true }).catch(err =>
              console.error('[vantage-telegram] live location error:', err)
            );
          }
        }
      } else {
        await new Promise(r => setTimeout(r, 2_500));
      }
    } catch (err) {
      console.error('[vantage-telegram] poll retry:', err instanceof Error ? err.message : String(err));
      await new Promise(r => setTimeout(r, 3_000));
    }
  }
}

startPollingLoop();
