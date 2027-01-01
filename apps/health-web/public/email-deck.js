// Email card deck for the personal dashboard: one inbox card at a time.
// It knows shapes (a card, a badge, an action) and never a subject. Every node is built with createElement and
// textContent; nothing is parsed from HTML strings.

const RECONNECT_HREF = '/api/v1/email-sync/oauth/start?redirect=1';
const UNDO_MS = 6000;
const TOAST_MS = 4000;
const BADGE = {
  important: '⭐ Important',
  starred: '⭐ Starred',
  unread: '🔵 Unread',
  read: 'Read',
  bulk: '📰 Bulk'
};

const state = { cards: [], i: 0, undo: null, busy: false, notice: null };
let section = null;
let body = null;
let toast = null;
let toastTimer = null;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'onClick') node.addEventListener('click', value);
    else if (typeof value === 'boolean') node[key] = value;
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

function button(label, onClick, { disabled = false, variant = '' } = {}) {
  return el('button', { type: 'button', class: `ed-btn ${variant}`.trim(), disabled, onClick }, label);
}

/** A JSON call to the server. Never throws: a network failure is a status 0 result. */
async function api(path, method = 'GET', body) {
  try {
    const response = await fetch(path, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: {} };
  }
}

function isMissingPermission(result) {
  return result.status === 403 && result.data?.code === 'insufficient_scope';
}

function clampIndex() {
  state.i = Math.min(Math.max(state.i, 0), Math.max(state.cards.length - 1, 0));
}

function current() {
  return state.cards[state.i] ?? null;
}

function setBusy(value) {
  state.busy = value;
  render();
}

function showToast(text, { withUndo = false } = {}) {
  clearTimeout(toastTimer);
  toast.replaceChildren();
  toast.append(el('span', {}, text));
  if (withUndo && state.undo) toast.append(button('Undo', undoLast, { variant: 'ed-undo' }));
  toast.hidden = false;
  toastTimer = setTimeout(() => {
    toast.hidden = true;
    toast.replaceChildren();
    if (withUndo && state.undo) {
      state.undo = null;
      render();
    }
  }, withUndo ? UNDO_MS : TOAST_MS);
}

function reportFailure(result, fallback) {
  if (isMissingPermission(result)) {
    state.notice = 'Gmail needs one more permission for that. Reconnect Gmail to allow archive, read, star and Trash.';
    showToast('Gmail needs one more permission.');
    render();
    return;
  }
  showToast(fallback);
}

async function refresh() {
  if (state.busy) return;
  setBusy(true);
  const result = await api('/api/v1/email-sync/cards', 'POST', {});
  setBusy(false);
  if (!result.ok) {
    reportFailure(result, 'Could not refresh your inbox.');
    return;
  }
  state.notice = null;
  state.cards = Array.isArray(result.data.cards) ? result.data.cards : [];
  clampIndex();
  render();
}

/** Archive or Trash the shown card. The card leaves at once; it comes back if Gmail refuses. */
async function removeCurrent(action) {
  const card = current();
  if (!card || state.busy) return;
  const index = state.i;
  state.cards.splice(index, 1);
  clampIndex();
  setBusy(true);
  const result = await api('/api/v1/email-sync/message-action', 'POST', { id: card.id, action });
  setBusy(false);
  if (!result.ok) {
    state.cards.splice(Math.min(index, state.cards.length), 0, card);
    state.i = index;
    reportFailure(result, action === 'archive' ? "Couldn't archive that. The card is back." : "Couldn't move that to Trash. The card is back.");
    render();
    return;
  }
  state.undo = { card, index, action };
  showToast(action === 'archive' ? '📥 Archived.' : '🗑️ Moved to Trash.', { withUndo: true });
  render();
}

/** Puts the last removed card back where it was, in Gmail and on the screen. */
async function undoLast() {
  if (state.busy || !state.undo) return;
  const { card, index, action } = state.undo;
  state.undo = null;
  const at = Math.min(index, state.cards.length);
  state.cards.splice(at, 0, card);
  state.i = at;
  setBusy(true);
  const result = await api('/api/v1/email-sync/message-action', 'POST', { id: card.id, action: action === 'trash' ? 'undo_trash' : 'undo_archive' });
  setBusy(false);
  if (!result.ok) {
    const at2 = state.cards.indexOf(card);
    if (at2 >= 0) state.cards.splice(at2, 1);
    clampIndex();
    state.undo = { card, index, action };
    reportFailure(result, "Couldn't restore that. Try Undo again.");
    render();
    return;
  }
  showToast('Restored.');
  render();
}

/** Mark read/unread, or star/unstar, on the shown card. The badge changes at once and is put back if Gmail refuses. */
async function toggleCurrent(kind) {
  const card = current();
  if (!card || state.busy) return;
  const previous = card.badge;
  let action;
  if (kind === 'read') {
    action = card.badge === 'unread' ? 'read' : 'unread';
    card.badge = action === 'read' ? 'read' : 'unread';
  } else {
    action = card.badge === 'starred' ? 'unstar' : 'star';
    card.badge = action === 'star' ? 'starred' : 'read';
  }
  setBusy(true);
  const result = await api('/api/v1/email-sync/message-action', 'POST', { id: card.id, action });
  setBusy(false);
  if (!result.ok) {
    card.badge = previous;
    reportFailure(result, "Couldn't change that. Try again.");
    render();
    return;
  }
  showToast(action === 'read' ? 'Marked read.' : action === 'unread' ? 'Marked unread.' : action === 'star' ? 'Starred.' : 'Unstarred.');
  render();
}

function move(step) {
  if (!state.cards.length) return;
  state.i += step;
  clampIndex();
  render();
}

function reconnectNotice() {
  return el('p', { class: 'ed-notice', role: 'note' },
    state.notice,
    ' ',
    el('a', { href: RECONNECT_HREF, class: 'ed-link' }, 'Reconnect Gmail'));
}

function render() {
  if (!body) return;
  body.replaceChildren();
  if (state.notice) body.append(reconnectNotice());
  const card = current();
  if (!card) {
    body.append(
      el('p', { class: 'ed-empty' }, '🎉 Inbox zero for this batch!'),
      el('div', { class: 'ed-nav' }, button('🔄 Refresh', refresh, { disabled: state.busy }))
    );
    return;
  }
  const total = state.cards.length;
  const position = state.i + 1;
  const article = el('article', { class: 'ed-card', 'aria-label': 'Inbox card' },
    el('span', { class: 'ed-badge' }, BADGE[card.badge] ?? BADGE.read),
    el('h4', { class: 'ed-subject' }, card.subject || '(no subject)'),
    el('p', { class: 'ed-meta' }, `${card.sender || 'Unknown sender'} · ${card.relative || ''}${card.hasAttachment ? ' · 📎' : ''}`),
    card.summary ? el('p', { class: 'ed-summary' }, card.summary) : null
  );
  const nav = el('div', { class: 'ed-nav' },
    button('⬅️ Prev', () => move(-1), { disabled: position <= 1 || state.busy }),
    el('span', { class: 'ed-pill', 'aria-live': 'polite' }, `${position} / ${total}`),
    button('Next ➡️', () => move(1), { disabled: position >= total || state.busy })
  );
  const actions = el('div', { class: 'ed-actions' },
    button('📥 Archive', () => removeCurrent('archive'), { disabled: state.busy }),
    button('🗑️ Delete', () => removeCurrent('trash'), { disabled: state.busy, variant: 'ed-btn-danger' }),
    button(card.badge === 'unread' ? '✓ Mark read' : 'Mark unread', () => toggleCurrent('read'), { disabled: state.busy }),
    button(card.badge === 'starred' ? '★ Unstar' : '⭐ Star', () => toggleCurrent('star'), { disabled: state.busy })
  );
  const footer = el('div', { class: 'ed-nav' },
    card.gmailUrl && card.gmailUrl.startsWith('https://mail.google.com/')
      ? el('a', { class: 'ed-link', href: card.gmailUrl, target: '_blank', rel: 'noopener' }, 'Open in Gmail')
      : null,
    state.undo ? button('↩️ Undo', undoLast, { disabled: state.busy }) : null,
    button('🔄 Refresh', refresh, { disabled: state.busy })
  );
  body.append(article, nav, actions, footer);
}

function buildShell() {
  section.replaceChildren();
  section.append(
    el('h3', {}, 'Inbox cards'),
    el('p', { class: 'ed-hint' }, 'Keys: ← → move · e archive · # delete · u undo'),
  );
  body = el('div', { class: 'ed-body' });
  toast = el('div', { class: 'ed-toast', role: 'status', 'aria-live': 'polite', hidden: true });
  section.append(body, toast);
}

function onKeydown(event) {
  if (section.hidden || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (key === 'ArrowLeft') move(-1);
  else if (key === 'ArrowRight') move(1);
  else if (key === 'e') removeCurrent('archive');
  else if (key === '#') removeCurrent('trash');
  else if (key === 'u') undoLast();
  else return;
  event.preventDefault();
}

async function init() {
  section = document.getElementById('email-deck');
  if (!section) return;
  const status = await api('/api/v1/email-sync');
  if (!status.ok || status.data?.enabled !== true) return;
  buildShell();
  section.hidden = false;
  document.addEventListener('keydown', onKeydown);
  await refresh();
}

init();
