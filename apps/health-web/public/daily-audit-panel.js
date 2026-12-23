/**
 * Dedicated Daily AI Data Check notification banner, header pill, settings, and review panel.
 * Strictly obeys CSP (style-src 'self', CSS classes and [hidden] only, safe DOM nodes)
 * and knows only generic shapes (tables, fields, types, units, diffs).
 */

const DEFAULT_BANNER_MESSAGE =
  'We analysed your recent entries and found inaccurate data — we have prepared corrections for you. Approve these changes?';
const NOTIFIED_STORAGE_KEY = 'vantage_audit_notified_id';
const DISMISSED_SESSION_KEY = 'vantage_audit_dismissed_id';
const NUMERIC_TYPES = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating']);
const INTEGER_TYPES = new Set(['count', 'rating']);
const VISIBILITY_REFRESH_MS = 10 * 60 * 1000;

let bound = false;
let currentAudit = null;
let lastFetchedAt = 0;
let toastTimer = null;
let dialogStatusTimer = null;

function byId(id) {
  return document.getElementById(id);
}

function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function readLocal(key) {
  try {
    return globalThis.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeLocal(key, value) {
  try {
    globalThis.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

function readSession(key) {
  try {
    return globalThis.sessionStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeSession(key, value) {
  try {
    globalThis.sessionStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

function normalizeAuditPayload(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const rawItems = Array.isArray(source.items) ? source.items : [];
  const items = rawItems.filter(item => !item?.status || item.status === 'pending');
  const pendingCount = Number.isFinite(Number(source.pendingCount))
    ? Math.max(0, Number(source.pendingCount))
    : items.length;
  const rawResolved = Array.isArray(source.recentResolved) ? source.recentResolved : [];
  const extraResolved = rawItems.filter(item => item?.status && item.status !== 'pending');
  const seenResolved = new Set();
  const recentResolved = [...rawResolved, ...extraResolved].filter(item => {
    const id = String(item?.id || '');
    if (!id || seenResolved.has(id)) return false;
    seenResolved.add(id);
    return true;
  });
  const config = source.config && typeof source.config === 'object' ? source.config : null;
  const trust = source.trust && typeof source.trust === 'object' ? source.trust : null;
  const notification =
    pendingCount > 0 && source.notification && typeof source.notification === 'object'
      ? source.notification
      : null;
  return { config, pendingCount, notification, items, recentResolved, trust };
}

async function requestJson(path, method, payload, interactive) {
  const options = {
    method,
    credentials: 'same-origin'
  };
  if (payload !== undefined) {
    options.headers = { 'content-type': 'application/json' };
    options.body = JSON.stringify(payload);
  }
  const res = await fetch(path, options);
  if (res.status === 401) {
    if (interactive) globalThis.location.replace('/');
    return null;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (!interactive) return null;
    throw new Error(typeof data?.error === 'string' && data.error ? data.error : 'Request failed.');
  }
  return data;
}

function showAuditToast(message, isError = false) {
  const dialogToast = byId('daily-audit-toast');
  if (dialogToast) {
    dialogToast.textContent = message;
    dialogToast.classList.toggle('is-error', Boolean(isError));
    dialogToast.hidden = !message;
  }
  let pageToast = byId('vantage-save-toast');
  if (!pageToast && message) {
    pageToast = document.createElement('div');
    pageToast.id = 'vantage-save-toast';
    pageToast.className = 'vantage-toast';
    pageToast.setAttribute('role', 'status');
    pageToast.setAttribute('aria-live', 'polite');
    document.body.append(pageToast);
  }
  if (pageToast && message) {
    pageToast.textContent = message;
    pageToast.classList.toggle('is-error', Boolean(isError));
    pageToast.classList.add('is-visible');
  }
  if (toastTimer !== null) {
    globalThis.clearTimeout(toastTimer);
  }
  toastTimer = globalThis.setTimeout(() => {
    if (dialogToast && dialogToast.textContent === message) {
      dialogToast.hidden = true;
      dialogToast.textContent = '';
    }
    if (pageToast && pageToast.textContent === message) {
      pageToast.classList.remove('is-visible');
    }
    toastTimer = null;
  }, 3000);
}

function setDialogStatus(message, isError = false, autoClear = true) {
  const el = byId('daily-audit-dialog-status');
  if (!el) return;
  if (dialogStatusTimer !== null) {
    globalThis.clearTimeout(dialogStatusTimer);
    dialogStatusTimer = null;
  }
  el.textContent = message || '';
  el.classList.toggle('is-error', Boolean(isError));
  el.hidden = !message;
  if (message && autoClear && !isError) {
    dialogStatusTimer = globalThis.setTimeout(() => {
      if (el.textContent === message) {
        el.hidden = true;
        el.textContent = '';
      }
      dialogStatusTimer = null;
    }, 4500);
  }
}

function setSettingsStatus(message) {
  const el = byId('daily-audit-settings-status');
  if (el) el.textContent = message || '';
}

function syncAlertPermissionButtons() {
  const canPrompt =
    'Notification' in globalThis &&
    globalThis.Notification &&
    globalThis.Notification.permission === 'default';
  const dialogBtn = byId('daily-audit-enable-alerts-btn');
  if (dialogBtn) dialogBtn.hidden = !canPrompt;
  const settingsBtn = byId('daily-audit-settings-alerts-btn');
  if (settingsBtn) settingsBtn.hidden = !canPrompt;
}

async function requestBrowserAlerts() {
  if (!('Notification' in globalThis) || !globalThis.Notification) {
    setDialogStatus('Browser alerts are not supported in this browser.', true);
    setSettingsStatus('Browser alerts are not supported in this browser.');
    return;
  }
  try {
    const result = await globalThis.Notification.requestPermission();
    syncAlertPermissionButtons();
    if (result === 'granted') {
      const note = 'Browser alerts enabled for prepared data checks.';
      setDialogStatus(note, false);
      setSettingsStatus(note);
    } else if (result === 'denied') {
      const note = 'Browser alerts are blocked in browser permissions.';
      setDialogStatus(note, false);
      setSettingsStatus(note);
    }
  } catch {
    syncAlertPermissionButtons();
  }
}

function maybeFireBrowserNotification(audit) {
  if (!audit || audit.pendingCount <= 0 || !audit.notification) return;
  if (!('Notification' in globalThis) || !globalThis.Notification) return;
  if (globalThis.Notification.permission !== 'granted') return;
  const notifId = typeof audit.notification.id === 'string' ? audit.notification.id.trim() : '';
  if (!notifId) return;
  if (readLocal(NOTIFIED_STORAGE_KEY) === notifId) return;
  writeLocal(NOTIFIED_STORAGE_KEY, notifId);
  const body =
    typeof audit.notification.message === 'string' && audit.notification.message.trim()
      ? audit.notification.message.trim()
      : DEFAULT_BANNER_MESSAGE;
  try {
    const notif = new globalThis.Notification('Vantage Data Check', { body });
    notif.onclick = () => {
      try {
        globalThis.focus();
      } catch {
        /* ignore */
      }
      openDailyAuditPanel();
      if (typeof notif.close === 'function') notif.close();
    };
  } catch {
    /* mobile browsers without serviceWorker notification constructor */
  }
}

function formatHourLabel(hour) {
  const h = ((Number(hour) % 24) + 24) % 24;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return `${twelve}:00 ${suffix}`;
}

function syncSettingsControls(config) {
  if (!config) return;
  const toggle = byId('daily-audit-enabled-toggle');
  if (toggle && typeof config.enabled === 'boolean') {
    toggle.checked = config.enabled;
  }
  const hourSelect = byId('daily-audit-hour-select');
  if (hourSelect && Number.isFinite(Number(config.hour))) {
    const hourVal = String(Math.max(0, Math.min(23, Math.trunc(Number(config.hour)))));
    let existing = Array.from(hourSelect.options).find(opt => opt.value === hourVal);
    if (!existing) {
      existing = document.createElement('option');
      existing.value = hourVal;
      existing.textContent = formatHourLabel(Number(hourVal));
      hourSelect.append(existing);
    }
    hourSelect.value = hourVal;
  }
}

function currentBatchSessionKey(audit) {
  if (audit?.notification?.id) return String(audit.notification.id);
  return `pending-${audit?.pendingCount || 0}`;
}

function syncBannerAndHeader(audit) {
  const headerBtn = byId('daily-audit-header-btn');
  const headerLabel = byId('daily-audit-header-label');
  const banner = byId('daily-audit-banner');
  const bannerMsg = byId('daily-audit-banner-message');
  const bannerReviewBtn = byId('daily-audit-banner-review');

  const count = audit ? audit.pendingCount : 0;
  if (count <= 0) {
    if (headerBtn) headerBtn.hidden = true;
    if (banner) banner.hidden = true;
    return;
  }

  if (headerBtn) {
    headerBtn.hidden = false;
    headerBtn.setAttribute(
      'aria-label',
      `Review and approve ${count} prepared data ${count === 1 ? 'change' : 'changes'}`
    );
  }
  if (headerLabel) {
    headerLabel.textContent = `Review · ${count}`;
  }

  if (bannerMsg) {
    const message =
      typeof audit?.notification?.message === 'string' && audit.notification.message.trim()
        ? audit.notification.message.trim()
        : DEFAULT_BANNER_MESSAGE;
    bannerMsg.textContent = message;
  }
  if (bannerReviewBtn) {
    bannerReviewBtn.textContent = `Review & approve (${count})`;
  }

  if (banner) {
    const dismissedId = readSession(DISMISSED_SESSION_KEY);
    const activeId = currentBatchSessionKey(audit);
    banner.hidden = dismissedId === activeId;
  }
}

function kindLabelAndClass(kind) {
  if (kind === 'create_entry') {
    return { label: 'Missing entry', cls: 'da-kind-create' };
  }
  if (kind === 'delete_entry') {
    return { label: 'Duplicate row', cls: 'da-kind-delete' };
  }
  return { label: 'Prepared correction', cls: 'da-kind-update' };
}

function formatBeforeDisplay(value, unit) {
  if (value === null || value === undefined || value === '') return '—';
  const text = String(value);
  return unit ? `${text} ${unit}` : text;
}

function normalizeItemDiffs(item) {
  if (Array.isArray(item?.diffs) && item.diffs.length > 0) {
    return item.diffs;
  }
  const beforeMap = item?.beforeValues && typeof item.beforeValues === 'object' ? item.beforeValues : {};
  const afterMap = item?.proposedValues && typeof item.proposedValues === 'object' ? item.proposedValues : {};
  const keys = Array.from(new Set([...Object.keys(afterMap), ...Object.keys(beforeMap)]));
  return keys.map(field => {
    const afterVal = afterMap[field];
    const beforeVal = beforeMap[field];
    const inferredType = typeof afterVal === 'number' || typeof beforeVal === 'number' ? 'number' : 'text';
    return {
      field,
      label: field,
      unit: '',
      type: inferredType,
      before: beforeVal,
      after: afterVal
    };
  });
}

function parseControlValue(input) {
  const fieldType = input.dataset.fieldType || 'text';
  const raw = input.value;
  if (NUMERIC_TYPES.has(fieldType)) {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : raw;
  }
  return raw;
}

function buildDeleteSummary(item) {
  const box = document.createElement('div');
  box.className = 'da-delete-summary';

  const head = document.createElement('div');
  head.className = 'da-delete-head';
  const badge = document.createElement('span');
  badge.className = 'da-remove-badge';
  badge.textContent = 'Will be removed';
  head.append(badge);
  box.append(head);

  const list = document.createElement('div');
  list.className = 'da-delete-kv-list';
  const diffs = normalizeItemDiffs(item);
  const beforeObj = item?.beforeValues && typeof item.beforeValues === 'object' ? item.beforeValues : {};

  let renderedCount = 0;
  for (const diff of diffs) {
    const val = diff.before !== undefined ? diff.before : beforeObj[diff.field];
    if (val === null || val === undefined || val === '') continue;
    const chip = document.createElement('span');
    chip.className = 'da-delete-kv';
    const keySpan = document.createElement('span');
    keySpan.className = 'da-delete-kv-key';
    keySpan.textContent = `${diff.label || diff.field}:`;
    const valSpan = document.createElement('span');
    valSpan.className = 'da-delete-kv-val';
    valSpan.textContent = diff.unit ? `${val} ${diff.unit}` : String(val);
    chip.append(keySpan, valSpan);
    list.append(chip);
    renderedCount += 1;
  }

  if (renderedCount === 0) {
    for (const [key, val] of Object.entries(beforeObj)) {
      if (val === null || val === undefined || val === '') continue;
      const chip = document.createElement('span');
      chip.className = 'da-delete-kv';
      const keySpan = document.createElement('span');
      keySpan.className = 'da-delete-kv-key';
      keySpan.textContent = `${key}:`;
      const valSpan = document.createElement('span');
      valSpan.className = 'da-delete-kv-val';
      valSpan.textContent = String(val);
      chip.append(keySpan, valSpan);
      list.append(chip);
    }
  }

  if (list.children.length > 0) {
    box.append(list);
  }
  return box;
}

function buildEditableDiffGrid(item) {
  const grid = document.createElement('div');
  grid.className = 'da-diff-grid';
  const diffs = normalizeItemDiffs(item);

  for (const diff of diffs) {
    const row = document.createElement('div');
    row.className = 'da-diff-row';

    const labelEl = document.createElement('span');
    labelEl.className = 'da-diff-label';
    labelEl.textContent = diff.label || diff.field;

    const beforeEl = document.createElement('span');
    beforeEl.className = 'da-diff-before';
    beforeEl.textContent =
      item.kind === 'create_entry' ? '—' : formatBeforeDisplay(diff.before, diff.unit);

    const arrowEl = document.createElement('span');
    arrowEl.className = 'da-diff-arrow';
    arrowEl.setAttribute('aria-hidden', 'true');
    arrowEl.textContent = '→';

    const inputWrap = document.createElement('div');
    inputWrap.className = 'da-diff-input-wrap';

    const input = document.createElement('input');
    input.className = 'da-diff-input';
    const fieldType = diff.type || (typeof diff.after === 'number' ? 'number' : 'text');
    if (NUMERIC_TYPES.has(fieldType)) {
      input.type = 'number';
      input.step = INTEGER_TYPES.has(fieldType) ? '1' : 'any';
    } else {
      input.type = 'text';
    }
    const initialStr = diff.after === null || diff.after === undefined ? '' : String(diff.after);
    input.value = initialStr;
    input.dataset.field = diff.field;
    input.dataset.fieldType = fieldType;
    input.dataset.initialValue = initialStr;
    input.setAttribute('aria-label', `Prepared value for ${diff.label || diff.field}`);

    inputWrap.append(input);
    if (diff.unit) {
      const unitEl = document.createElement('span');
      unitEl.className = 'da-diff-unit';
      unitEl.textContent = String(diff.unit);
      inputWrap.append(unitEl);
    }

    row.append(labelEl, beforeEl, arrowEl, inputWrap);
    grid.append(row);
  }
  return grid;
}

function collectCardOverrideValues(card, item) {
  if (item.kind === 'delete_entry') return undefined;
  const inputs = Array.from(card.querySelectorAll('input.da-diff-input'));
  if (!inputs.length) return undefined;
  let edited = false;
  for (const input of inputs) {
    if (input.value !== (input.dataset.initialValue ?? '')) {
      edited = true;
      break;
    }
  }
  if (!edited) return undefined;

  const base =
    item?.proposedValues && typeof item.proposedValues === 'object'
      ? { ...item.proposedValues }
      : {};
  for (const input of inputs) {
    const fieldName = input.dataset.field;
    if (!fieldName) continue;
    base[fieldName] = parseControlValue(input);
  }
  return base;
}

function setCardBusy(card, busy) {
  card.classList.toggle('is-resolving', busy);
  for (const control of card.querySelectorAll('button, input')) {
    control.disabled = busy;
  }
}

async function decideItem(card, item, action) {
  if (!item?.id) return;
  const payload = { action, itemId: item.id };
  if (action === 'approve') {
    const overrides = collectCardOverrideValues(card, item);
    if (overrides !== undefined) {
      payload.overrideValues = overrides;
    }
  }
  setCardBusy(card, true);
  try {
    const res = await requestJson('/api/v1/personal/daily-audit/decide', 'POST', payload, true);
    if (!res) return;
    if (res.audit) {
      applyAuditState(res.audit, { skipBrowserNotification: true });
    } else {
      await refreshDailyAudit({ skipBrowserNotification: true });
    }
    if (action === 'approve') {
      showAuditToast('Change applied ✓', false);
      globalThis.dispatchEvent(new CustomEvent('vantage:data-updated'));
    } else {
      showAuditToast('Kept as is', false);
    }
  } catch (err) {
    setCardBusy(card, false);
    const msg = err instanceof Error ? err.message : 'Could not update item.';
    setDialogStatus(msg, true);
    showAuditToast(msg, true);
  }
}

function buildItemCard(item) {
  const card = document.createElement('article');
  card.className = 'da-item-card';
  card.dataset.auditId = String(item.id || '');
  card.dataset.auditKind = String(item.kind || 'update_entry');

  const meta = document.createElement('div');
  meta.className = 'da-card-meta';

  const { label: kindText, cls: kindCls } = kindLabelAndClass(item.kind);
  const kindBadge = document.createElement('span');
  kindBadge.className = `da-kind-badge ${kindCls}`;
  kindBadge.textContent = kindText;
  meta.append(kindBadge);

  const tablePill = document.createElement('span');
  tablePill.className = 'da-table-pill';
  tablePill.textContent = String(item.tableName || 'Table');
  meta.append(tablePill);

  if (item.localDate) {
    const dateTag = document.createElement('span');
    dateTag.className = 'da-date-tag';
    dateTag.textContent = String(item.localDate);
    meta.append(dateTag);
  }

  const sourceParts = [];
  if (item.source) sourceParts.push(String(item.source));
  if (item.model) sourceParts.push(String(item.model));
  if (sourceParts.length) {
    const sourceTag = document.createElement('span');
    sourceTag.className = 'da-source-tag';
    sourceTag.textContent = sourceParts.join(' · ');
    meta.append(sourceTag);
  }
  card.append(meta);

  const reasonBlock = document.createElement('div');
  reasonBlock.className = 'da-reason-block';
  const reasonText = document.createElement('p');
  reasonText.className = 'da-reason-text';
  reasonText.textContent = String(item.reason || 'Prepared update ready for review.');
  reasonBlock.append(reasonText);

  if (typeof item.evidenceQuote === 'string' && item.evidenceQuote.trim()) {
    const quote = document.createElement('blockquote');
    quote.className = 'da-evidence-quote';
    quote.textContent = `From chat: “${item.evidenceQuote.trim()}”`;
    reasonBlock.append(quote);
  }
  card.append(reasonBlock);

  if (item.kind === 'delete_entry') {
    card.append(buildDeleteSummary(item));
  } else {
    card.append(buildEditableDiffGrid(item));
  }

  const footer = document.createElement('div');
  footer.className = 'da-card-footer';

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'quiet da-btn-quiet da-dismiss-btn';
  dismissBtn.textContent = 'Keep as is';
  dismissBtn.addEventListener('click', () => {
    void decideItem(card, item, 'dismiss');
  });

  const approveBtn = document.createElement('button');
  approveBtn.type = 'button';
  approveBtn.className = 'da-btn-primary da-approve-btn';
  approveBtn.textContent = 'Approve change';
  approveBtn.addEventListener('click', () => {
    void decideItem(card, item, 'approve');
  });

  footer.append(dismissBtn, approveBtn);
  card.append(footer);
  return card;
}

function renderResolvedSection(recentResolved) {
  const details = byId('daily-audit-resolved-section');
  const summary = byId('daily-audit-resolved-summary');
  const list = byId('daily-audit-resolved-list');
  if (!details || !summary || !list) return;

  if (!Array.isArray(recentResolved) || recentResolved.length === 0) {
    details.hidden = true;
    list.replaceChildren();
    return;
  }

  details.hidden = false;
  summary.textContent = `Recently reviewed (${recentResolved.length})`;
  list.replaceChildren();

  for (const item of recentResolved) {
    const row = document.createElement('div');
    row.className = 'da-resolved-row';

    const badge = document.createElement('span');
    badge.className = 'da-resolved-badge';
    badge.textContent = item.status === 'dismissed' ? 'Kept as is' : 'Approved';

    const table = document.createElement('strong');
    table.textContent = String(item.tableName || 'Table');

    const date = document.createElement('span');
    date.textContent = String(item.localDate || '');

    const reason = document.createElement('span');
    reason.textContent = String(item.reason || '');

    row.append(badge, table);
    if (date.textContent) row.append(date);
    if (reason.textContent) row.append(reason);
    list.append(row);
  }
}

function renderDialog(audit) {
  const subtitle = byId('daily-audit-dialog-subtitle');
  const approveAllBtn = byId('daily-audit-approve-all-btn');
  const list = byId('daily-audit-items-list');

  const count = audit ? audit.pendingCount : 0;
  const checkedDate = audit?.config?.lastCheckedDate
    ? `Last checked ${audit.config.lastCheckedDate}`
    : 'Automated daily verification';
  const trustSuffix =
    audit?.trust && typeof audit.trust.approvedCount === 'number'
      ? ` · Verified track record: ${audit.trust.approvedCount} approved${audit.trust.precision14dPct !== null ? ` (${audit.trust.precision14dPct}% 14d precision)` : ''}`
      : '';

  if (subtitle) {
    subtitle.textContent =
      count > 0
        ? `${count} prepared ${count === 1 ? 'change' : 'changes'} awaiting your approval · ${checkedDate}${trustSuffix}`
        : `All checked entries look accurate · ${checkedDate}${trustSuffix}`;
  }

  if (approveAllBtn) {
    approveAllBtn.hidden = count <= 0;
    approveAllBtn.textContent = `Approve all (${count})`;
  }

  syncAlertPermissionButtons();

  if (list) {
    list.replaceChildren();
    const items = Array.isArray(audit?.items) ? audit.items : [];
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'da-empty-state';
      const title = document.createElement('p');
      title.className = 'da-empty-title';
      title.textContent = 'Everything looks accurate';
      const copy = document.createElement('p');
      copy.className = 'da-empty-copy';
      copy.textContent =
        'No discrepancies are waiting for review. Daily checks remain silent whenever your tables match your chats.';
      empty.append(title, copy);
      list.append(empty);
    } else {
      for (const item of items) {
        list.append(buildItemCard(item));
      }
    }
  }

  renderResolvedSection(audit?.recentResolved || []);
}

function applyAuditState(raw, options = {}) {
  const audit = normalizeAuditPayload(raw);
  currentAudit = audit;
  lastFetchedAt = Date.now();
  syncSettingsControls(audit.config);
  syncBannerAndHeader(audit);
  renderDialog(audit);
  if (!options.skipBrowserNotification) {
    maybeFireBrowserNotification(audit);
  }
  return audit;
}

export async function refreshDailyAudit(options = {}) {
  try {
    const raw = await requestJson('/api/v1/personal/daily-audit', 'GET', undefined, false);
    if (!raw) return null;
    return applyAuditState(raw, options);
  } catch {
    return null;
  }
}

export function openDailyAuditPanel() {
  const settingsDialog = byId('settings-dialog');
  if (settingsDialog && settingsDialog.open) {
    settingsDialog.close();
  }
  const dialog = byId('daily-audit-dialog');
  if (!dialog) return;
  if (currentAudit) {
    renderDialog(currentAudit);
  }
  syncAlertPermissionButtons();
  if (!dialog.open) {
    dialog.showModal();
  }
  void refreshDailyAudit({ skipBrowserNotification: true });
}

async function approveAllPending() {
  const btn = byId('daily-audit-approve-all-btn');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    const res = await requestJson(
      '/api/v1/personal/daily-audit/decide',
      'POST',
      { action: 'approve_all' },
      true
    );
    if (!res) return;
    if (res.audit) {
      applyAuditState(res.audit, { skipBrowserNotification: true });
    } else {
      await refreshDailyAudit({ skipBrowserNotification: true });
    }
    showAuditToast('Change applied ✓', false);
    globalThis.dispatchEvent(new CustomEvent('vantage:data-updated'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Could not approve changes.';
    setDialogStatus(msg, true);
    showAuditToast(msg, true);
  } finally {
    btn.disabled = false;
  }
}

async function runAuditNow(originSource) {
  const dialogRunBtn = byId('daily-audit-dialog-run-btn');
  const settingsRunBtn = byId('daily-audit-run-now-btn');
  if (dialogRunBtn) dialogRunBtn.disabled = true;
  if (settingsRunBtn) settingsRunBtn.disabled = true;

  if (originSource === 'settings') {
    setSettingsStatus('Running data check…');
  } else {
    setDialogStatus('Running data check…', false, false);
  }

  try {
    const res = await requestJson('/api/v1/personal/daily-audit/run', 'POST', {}, true);
    if (!res) return;
    const audit = res.audit
      ? applyAuditState(res.audit, { skipBrowserNotification: true })
      : await refreshDailyAudit({ skipBrowserNotification: true });
    const count = Number.isFinite(Number(res.pendingCount))
      ? Number(res.pendingCount)
      : audit?.pendingCount || 0;
    const summary =
      count > 0
        ? `Found ${count} prepared ${count === 1 ? 'change' : 'changes'} ready for review.`
        : 'Check complete — all entries look accurate ✓';
    if (originSource === 'settings') {
      setSettingsStatus(summary);
      if (count > 0) {
        openDailyAuditPanel();
      }
    } else {
      setDialogStatus(summary, false, true);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Could not run data check.';
    if (originSource === 'settings') {
      setSettingsStatus(msg);
    } else {
      setDialogStatus(msg, true);
    }
  } finally {
    if (dialogRunBtn) dialogRunBtn.disabled = false;
    if (settingsRunBtn) settingsRunBtn.disabled = false;
  }
}

async function saveAuditSettings() {
  const toggle = byId('daily-audit-enabled-toggle');
  const hourSelect = byId('daily-audit-hour-select');
  const saveBtn = byId('daily-audit-save-btn');
  if (!toggle || !hourSelect) return;

  if (saveBtn) saveBtn.disabled = true;
  setSettingsStatus('Saving schedule…');
  try {
    const hour = Math.max(0, Math.min(23, Math.trunc(Number(hourSelect.value) || 21)));
    const payload = {
      enabled: Boolean(toggle.checked),
      hour,
      timeZone: localTimeZone()
    };
    const res = await requestJson('/api/v1/personal/daily-audit/settings', 'PATCH', payload, true);
    if (res?.config) {
      if (currentAudit) currentAudit.config = res.config;
      syncSettingsControls(res.config);
    }
    setSettingsStatus(
      payload.enabled
        ? `Saved · Checks daily at ${formatHourLabel(hour)} (${payload.timeZone}).`
        : 'Saved · Automatic daily check paused.'
    );
  } catch (err) {
    setSettingsStatus(err instanceof Error ? err.message : 'Could not save schedule.');
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

function dismissBannerForSession() {
  if (currentAudit) {
    writeSession(DISMISSED_SESSION_KEY, currentBatchSessionKey(currentAudit));
  }
  const banner = byId('daily-audit-banner');
  if (banner) banner.hidden = true;
}

function bindEventsOnce() {
  if (bound) return;
  bound = true;

  document.addEventListener('click', event => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;

    if (target.closest('#daily-audit-header-btn, #daily-audit-banner-review, #daily-audit-open-panel-btn')) {
      openDailyAuditPanel();
      return;
    }
    if (target.closest('#daily-audit-banner-later')) {
      dismissBannerForSession();
      return;
    }
    if (target.closest('#daily-audit-approve-all-btn')) {
      void approveAllPending();
      return;
    }
    if (target.closest('#daily-audit-dialog-run-btn')) {
      void runAuditNow('dialog');
      return;
    }
    if (target.closest('#daily-audit-run-now-btn')) {
      void runAuditNow('settings');
      return;
    }
    if (target.closest('#daily-audit-save-btn')) {
      void saveAuditSettings();
      return;
    }
    if (target.closest('#daily-audit-enable-alerts-btn, #daily-audit-settings-alerts-btn')) {
      void requestBrowserAlerts();
      return;
    }
    if (target.closest('#daily-audit-close-btn')) {
      byId('daily-audit-dialog')?.close();
    }
  });

  const dialog = byId('daily-audit-dialog');
  if (dialog) {
    dialog.addEventListener('click', event => {
      if (event.target === dialog) {
        dialog.close();
      }
    });
  }

  const enabledToggle = byId('daily-audit-enabled-toggle');
  if (enabledToggle) {
    enabledToggle.addEventListener('change', () => {
      void saveAuditSettings();
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastFetchedAt > VISIBILITY_REFRESH_MS) {
      const journal = byId('journal');
      if (journal && !journal.hidden) {
        void refreshDailyAudit();
      }
    }
  });

  syncAlertPermissionButtons();
}

export async function initDailyAudit() {
  bindEventsOnce();
  return refreshDailyAudit();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bindEventsOnce, { once: true });
} else {
  bindEventsOnce();
}
