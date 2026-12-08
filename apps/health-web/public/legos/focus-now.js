/** One row in the spotlight at a time, with a starter countdown and a tucked queue. Nothing here names a subject. */

import { finish, node, paint } from './dom.js';
import { emptyCopy } from './format.js';

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

export function formatClock(seconds) {
  const safe = Math.max(0, Math.round(Number(seconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function starterLabel(seconds) {
  const safe = Math.max(1, Math.round(Number(seconds) || 120));
  if (safe >= 60 && safe % 60 === 0) return `▶ ${safe / 60}-min start`;
  return `▶ ${formatClock(safe)} start`;
}

export function focusQueue(rows, labelField) {
  if (!labelField || !Array.isArray(rows)) return [];
  return rows.filter(row => row && typeof row === 'object' && text(row[labelField]) !== '');
}

export function drawFocusNow(component, rows) {
  const options = component?.options ?? {};
  const animate = options.animate !== false;
  const root = node('div', 'focus-now');
  const labelField = text(component?.labelField);
  if (!labelField) {
    root.append(node('p', 'focus-now-empty', 'This spotlight needs a label field.'));
    return finish(root, 'empty', animate);
  }
  const items = focusQueue(rows, labelField);
  if (!items.length) {
    root.append(node('p', 'focus-now-empty', emptyCopy(component, 'Nothing waiting right now.')));
    return finish(root, 'empty', animate);
  }

  const groupField = text(component?.groupField);
  const durationField = text(component?.durationField);
  const statusField = text(component?.statusField);
  const noteField = text(component?.noteField);
  const rawSeconds = Number(options.starterSeconds);
  const starterTotal = Number.isFinite(rawSeconds) && rawSeconds > 0 ? Math.round(rawSeconds) : 120;

  let currentIndex = 0;
  let remaining = starterTotal;
  let timerState = 'idle';
  let timerHandle = null;
  let queueOpen = false;

  function clearTick() {
    if (timerHandle !== null) {
      globalThis.clearInterval(timerHandle);
      timerHandle = null;
    }
  }

  function formatDurationBadge(row) {
    if (!durationField) return '';
    const raw = row[durationField];
    if (raw === null || raw === undefined || raw === '') return '';
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return '';
    const unit = text(component?.unit) || 'min';
    return `${Math.round(num * 10) / 10} ${unit}`;
  }

  function render() {
    const active = items[currentIndex] ?? items[0];
    root.replaceChildren();

    const card = node('div', 'focus-now-card');
    const groupText = groupField ? text(active[groupField]) : '';
    const durationText = formatDurationBadge(active);
    const statusText = statusField ? text(active[statusField]) : '';

    if (groupText || durationText || statusText) {
      const meta = node('div', 'focus-now-meta');
      if (groupText) meta.append(node('span', 'focus-now-pill', groupText));
      if (durationText) meta.append(node('span', 'focus-now-duration', durationText));
      if (statusText) meta.append(node('span', 'focus-now-status', statusText));
      card.append(meta);
    }

    card.append(node('h4', 'focus-now-title', text(active[labelField])));

    const noteText = (noteField ? text(active[noteField]) : '') || text(options.subtitle);
    if (noteText) {
      card.append(node('p', 'focus-now-subtitle', noteText));
    }

    const progress = node('div', 'focus-now-progress');
    const progressFill = node('div', 'focus-now-progress-fill');
    progress.append(progressFill);
    card.append(progress);

    const actions = node('div', 'focus-now-actions');
    const startBtn = node('button', 'focus-now-start', starterLabel(starterTotal));
    startBtn.type = 'button';

    function syncTimerUi() {
      startBtn.dataset.timerState = timerState;
      const elapsedRatio = starterTotal > 0 ? Math.max(0, Math.min(1, (starterTotal - remaining) / starterTotal)) : 0;
      paint(progressFill, { width: `${Math.round(elapsedRatio * 100)}%` });
      progress.hidden = timerState === 'idle';
      if (timerState === 'running') {
        startBtn.textContent = `⏸ ${formatClock(remaining)}`;
        startBtn.setAttribute('aria-pressed', 'true');
      } else if (timerState === 'paused') {
        startBtn.textContent = `▶ Resume ${formatClock(remaining)}`;
        startBtn.setAttribute('aria-pressed', 'false');
      } else if (timerState === 'done') {
        startBtn.textContent = '✓ Started — keep going';
        startBtn.setAttribute('aria-pressed', 'false');
      } else {
        startBtn.textContent = starterLabel(starterTotal);
        startBtn.setAttribute('aria-pressed', 'false');
      }
    }

    startBtn.addEventListener('click', () => {
      if (timerState === 'idle' || timerState === 'paused') {
        timerState = 'running';
        syncTimerUi();
        clearTick();
        timerHandle = globalThis.setInterval(() => {
          remaining = Math.max(0, remaining - 1);
          if (remaining <= 0) {
            clearTick();
            timerState = 'done';
          }
          syncTimerUi();
        }, 1000);
      } else if (timerState === 'running') {
        clearTick();
        timerState = 'paused';
        syncTimerUi();
      } else {
        remaining = starterTotal;
        timerState = 'idle';
        syncTimerUi();
      }
    });

    syncTimerUi();
    actions.append(startBtn);

    if (items.length > 1) {
      const skipBtn = node('button', 'focus-now-skip', 'Not now →');
      skipBtn.type = 'button';
      skipBtn.addEventListener('click', () => {
        clearTick();
        currentIndex = (currentIndex + 1) % items.length;
        remaining = starterTotal;
        timerState = 'idle';
        render();
      });
      actions.append(skipBtn);
    }

    card.append(actions);

    if (items.length > 1) {
      const details = node('details', 'focus-now-queue');
      if (queueOpen) details.open = true;
      details.addEventListener('toggle', () => {
        queueOpen = Boolean(details.open);
      });
      details.append(node('summary', '', `Later in queue (${items.length - 1})`));
      const list = node('ul', 'focus-now-queue-list');
      for (let offset = 1; offset < items.length; offset += 1) {
        const idx = (currentIndex + offset) % items.length;
        const queued = items[idx];
        const li = node('li', 'focus-now-queue-item');
        const pick = node('button', 'focus-now-queue-pick', '');
        pick.type = 'button';
        pick.append(node('span', 'focus-now-queue-name', text(queued[labelField])));
        const qGroup = groupField ? text(queued[groupField]) : '';
        const qDur = formatDurationBadge(queued);
        const qMeta = [qGroup, qDur].filter(Boolean).join(' · ');
        if (qMeta) pick.append(node('span', 'focus-now-queue-meta', qMeta));
        pick.addEventListener('click', () => {
          clearTick();
          currentIndex = idx;
          remaining = starterTotal;
          timerState = 'idle';
          render();
        });
        li.append(pick);
        list.append(li);
      }
      details.append(list);
      card.append(details);
    }

    root.append(card);
  }

  render();
  return finish(root, 'ready', animate);
}
