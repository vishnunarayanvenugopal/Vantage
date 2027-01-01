/**
 * Email card deck: pure state, callback parsing and rendering for the Telegram chat.
 *
 * No network and no Telegram calls live here; index.mjs does those. Code knows shapes, never subjects:
 * a card is an inbox message with a subject, a sender, a badge and a Gmail link. Nothing here names one.
 */
import { randomUUID } from 'node:crypto';

export const DECK_TTL_MS = 2 * 60 * 60 * 1000;
export const DECK_MAX = 50;
const SUMMARY_MAX = 280;

const BADGE_LABEL = {
  important: '⭐ Important',
  starred: '⭐ Starred',
  unread: '🔵 Unread',
  read: 'Read',
  bulk: '📰 Bulk'
};

const OP_RE = /^em:([a-z0-9]{6}):([npadrsfxuz])$/i;

/** Escapes text for Telegram HTML. Every email field goes through this. */
export function escapeTgHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Only a Gmail web address may become a link button. */
export function isGmailUrl(url) {
  return typeof url === 'string' && url.startsWith('https://mail.google.com/');
}

/**
 * In-memory decks with a lifetime and a cap. A deck is kept for `ttlMs` after it was created; the oldest is
 * dropped when more than `maxDecks` are kept. Every `put` sweeps expired decks first.
 */
export function createDeckStore({ ttlMs = DECK_TTL_MS, maxDecks = DECK_MAX, now = () => Date.now() } = {}) {
  const decks = new Map();
  const isExpired = deck => now() - deck.createdAt > ttlMs;

  function sweep() {
    let removed = 0;
    for (const [id, deck] of decks) {
      if (isExpired(deck)) { decks.delete(id); removed += 1; }
    }
    return removed;
  }

  function put(deck) {
    sweep();
    decks.delete(deck.deckId);
    decks.set(deck.deckId, deck);
    while (decks.size > maxDecks) decks.delete(decks.keys().next().value);
    return deck;
  }

  function create(fields = {}) {
    let deckId;
    do {
      deckId = randomUUID().replace(/-/g, '').slice(0, 6);
    } while (decks.has(deckId));
    return put({
      deckId,
      chatId: fields.chatId ?? null,
      msgId: fields.msgId ?? null,
      cards: [...(fields.cards ?? [])],
      i: 0,
      bulkCount: fields.bulkCount ?? 0,
      bulkToken: fields.bulkToken ?? null,
      createdAt: now(),
      busy: false,
      undo: null
    });
  }

  function get(deckId) {
    const deck = decks.get(deckId);
    if (!deck) return null;
    if (isExpired(deck)) { decks.delete(deckId); return null; }
    return deck;
  }

  return {
    create,
    put,
    get,
    delete: deckId => decks.delete(deckId),
    sweep,
    size: () => decks.size
  };
}

/**
 * Looks up the deck a button belongs to. It must be in the same chat, and the button must sit on the deck's own
 * message, so an old message can never act on a different card. Unknown or expired ids report `expired`.
 */
export function resolveEmailDeck(store, { deckId, chatId, msgId }) {
  const deck = store.get(deckId);
  if (!deck) return { ok: false, reason: 'expired' };
  if (deck.chatId !== chatId || (deck.msgId !== null && deck.msgId !== msgId)) return { ok: false, reason: 'stale' };
  return { ok: true, deck };
}

/** `em:open` → open; `em:<deck>:<op>` → an operation; anything else → null. */
export function parseEmailDeckCallback(data) {
  const text = String(data ?? '');
  if (text === 'em:open') return { kind: 'open' };
  const match = OP_RE.exec(text);
  if (!match) return null;
  return { kind: 'op', deckId: match[1].toLowerCase(), op: match[2].toLowerCase() };
}

export function currentCard(deck) {
  if (!deck.cards.length) return null;
  return deck.cards[clampIndex(deck)] ?? null;
}

function clampIndex(deck) {
  return Math.min(Math.max(deck.i, 0), Math.max(deck.cards.length - 1, 0));
}

/** Moves to the previous or next card, staying in range. */
export function moveDeck(deck, step) {
  deck.i = clampIndex({ i: deck.i + step, cards: deck.cards });
  return deck;
}

/** Takes the shown card out of the deck and records it as the one undo. Returns the card, or null when none. */
export function removeCurrentCard(deck, action) {
  if (!deck.cards.length) return null;
  const index = clampIndex(deck);
  const [card] = deck.cards.splice(index, 1);
  deck.undo = { id: card.id, action, card, index };
  deck.i = clampIndex(deck);
  return card;
}

/** Puts the last removed card back at its old place and clears the undo. Never shows a card twice. */
export function restoreUndo(deck) {
  const undo = deck.undo;
  if (!undo) return null;
  deck.undo = null;
  const at = deck.cards.findIndex(card => card.id === undo.card.id);
  if (at >= 0) { deck.i = at; return undo.card; }
  const index = Math.min(Math.max(undo.index, 0), deck.cards.length);
  deck.cards.splice(index, 0, undo.card);
  deck.i = index;
  return undo.card;
}

/** The cards and bulk count a fresh list gives a deck. The caller sets `bulkToken` from the bulk card ids. */
export function deckFieldsFromCards(cards) {
  const list = Array.isArray(cards) ? cards : [];
  return { cards: list, bulkCount: list.filter(card => card.bulk).length };
}

function undoBanner(action, long) {
  const trashed = action === 'trash';
  if (long) return trashed ? '🗑️ Moved to Trash. Tap Undo to restore.' : '📥 Archived. Tap Undo to restore.';
  return trashed ? '🗑️ Moved to Trash.' : '📥 Archived.';
}

/** One layout for both renderers. `h` is the html or plain helper set. */
function compose(deck, { closed, notice }, h) {
  if (closed) return '📪 Inbox view closed.';
  const lines = [];
  if (notice) lines.push(h.text(notice));
  if (!deck.cards.length) {
    if (deck.undo) lines.push(h.text(undoBanner(deck.undo.action, true)));
    lines.push(h.bold('Inbox zero for this batch!', '🎉 '));
    return lines.join('\n');
  }
  const total = deck.cards.length;
  const index = clampIndex(deck);
  const card = deck.cards[index];
  if (deck.undo) lines.push(h.text(undoBanner(deck.undo.action, false)));
  const badge = BADGE_LABEL[card.badge] ?? BADGE_LABEL.read;
  lines.push(`📬 ${h.bold(`Card ${index + 1} of ${total}`)} · ${h.text(badge)}`);
  lines.push('');
  lines.push(h.bold(card.subject || '(no subject)'));
  lines.push(`From ${h.bold(card.sender || 'Unknown sender')} · ${h.text(card.relative || '')}${card.hasAttachment ? ' · 📎' : ''}`);
  const summary = String(card.summary ?? '').trim();
  if (summary) {
    lines.push('');
    lines.push(h.text(summary.slice(0, SUMMARY_MAX)));
  }
  return lines.join('\n');
}

const htmlHelpers = {
  text: value => escapeTgHtml(value),
  bold: (value, prefix = '') => `${prefix}<b>${escapeTgHtml(value)}</b>`
};
const plainHelpers = {
  text: value => String(value ?? ''),
  bold: (value, prefix = '') => `${prefix}${String(value ?? '')}`
};

/** Telegram HTML for the deck: one card, the inbox-zero note, or the closed note. */
export function renderEmailCardHtml(deck, { closed = false, notice = '' } = {}) {
  return compose(deck, { closed, notice }, htmlHelpers);
}

/** The same text with no tags, for when Telegram refuses the HTML. */
export function renderEmailCardPlain(deck, { closed = false, notice = '' } = {}) {
  return compose(deck, { closed, notice }, plainHelpers);
}

function button(text, callbackData) {
  return { text, callback_data: callbackData };
}

function assertCallback(data) {
  const bytes = new TextEncoder().encode(data).length;
  if (bytes > 64) throw new Error(`callback_data too long (${bytes} bytes)`);
  return data;
}

/**
 * The inline keyboard for the deck. Every callback is checked to be at most 64 bytes.
 * `leadRows` is placed above the deck's own rows (used for the reconnect link). `bulkCount` and `deck.bulkToken`
 * wire the one "archive all bulk" row, shown on the first card only.
 */
export function buildEmailCardKeyboard(deck, { bulkCount = deck.bulkCount || 0, closed = false, leadRows = [] } = {}) {
  if (closed) return { inline_keyboard: [] };
  const id = deck.deckId;
  const cb = op => assertCallback(`em:${id}:${op}`);
  if (!deck.cards.length) {
    const row = [];
    if (deck.undo) row.push(button('↩️ Undo', cb('u')));
    row.push(button('🔄 Refresh', cb('f')), button('✖️ Close', cb('x')));
    return { inline_keyboard: [...leadRows, row] };
  }
  const total = deck.cards.length;
  const index = clampIndex(deck);
  const card = deck.cards[index];
  const rows = [...leadRows];

  const nav = [];
  if (index > 0) nav.push(button('⬅️ Prev', cb('p')));
  nav.push(button(`${index + 1} / ${total}`, cb('z')));
  if (index < total - 1) nav.push(button('Next ➡️', cb('n')));
  rows.push(nav);

  const toggle = card.badge === 'unread'
    ? button('✓ Read', cb('r'))
    : card.badge === 'starred' ? button('★ Unstar', cb('s')) : button('⭐ Star', cb('s'));
  rows.push([button('📥 Archive', cb('a')), button('🗑️ Delete', cb('d')), toggle]);

  const last = [];
  if (isGmailUrl(card.gmailUrl)) last.push({ text: '🌐 Open in Gmail', url: card.gmailUrl });
  if (deck.undo) last.push(button('↩️ Undo', cb('u')));
  last.push(button('🔄 Refresh', cb('f')), button('✖️ Close', cb('x')));
  rows.push(last);

  if (index === 0 && bulkCount > 0 && deck.bulkToken) {
    rows.push([button(`📰 Archive all bulk (${bulkCount})`, assertCallback(`emailarchive:${deck.bulkToken}`))]);
  }
  return { inline_keyboard: rows };
}
