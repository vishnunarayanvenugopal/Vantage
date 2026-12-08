/**
 * Client-side Photo-to-Log extractor and Shareable Weekly Recap Card generator.
 * Strictly obeys CSP (style-src 'self', img-src 'self', zero inline styles)
 * and remains 100% generic over stored table shapes.
 */
(function () {
  const MAX_PHOTO_DIM = 1024;
  const JPEG_QUALITY = 0.8;
  const RECAP_WIDTH = 1080;
  const RECAP_HEIGHT = 1350;
  const RECAP_DAYS = 7;

  let statusClearTimer = null;

  function setComposeStatus(message, isError) {
    const statusEl = document.getElementById('compose-speech-status');
    if (!statusEl) return;
    if (statusClearTimer !== null) {
      globalThis.clearTimeout(statusClearTimer);
      statusClearTimer = null;
    }
    statusEl.textContent = message;
    statusEl.classList.toggle('qf-status-error', Boolean(isError));
    if (message && !message.endsWith('…')) {
      statusClearTimer = globalThis.setTimeout(() => {
        if (statusEl.textContent === message) {
          statusEl.textContent = '';
          statusEl.classList.remove('qf-status-error');
        }
        statusClearTimer = null;
      }, 5000);
    }
  }

  function setRecapStatus(message, isError) {
    const target =
      document.getElementById('weekly-recap-status') ||
      (document.getElementById('settings-dialog')?.open ? document.getElementById('setup-copy-status') : null) ||
      document.getElementById('compose-speech-status') ||
      document.getElementById('status');
    if (!target) return;
    target.textContent = message;
    target.classList.toggle('qf-recap-status-error', Boolean(isError));
    target.classList.toggle('qf-status-error', Boolean(isError));
  }

  async function downscalePhotoToJpegBase64(file) {
    if (typeof globalThis.createImageBitmap !== 'function') {
      throw new Error('Photo decoding is not supported in this browser.');
    }
    const bitmap = await globalThis.createImageBitmap(file);
    try {
      const longest = Math.max(bitmap.width, bitmap.height);
      const scale = longest > MAX_PHOTO_DIM ? MAX_PHOTO_DIM / longest : 1;
      const targetWidth = Math.max(1, Math.round(bitmap.width * scale));
      const targetHeight = Math.max(1, Math.round(bitmap.height * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context is unavailable.');

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetWidth, targetHeight);
      ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

      const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
      const comma = dataUrl.indexOf(',');
      return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    } finally {
      bitmap.close();
    }
  }

  function createCameraIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');

    const body = document.createElementNS(ns, 'path');
    body.setAttribute('d', 'M4 7.5A2.5 2.5 0 0 1 6.5 5h2l1.3-1.8a1 1 0 0 1 .8-.4h2.8a1 1 0 0 1 .8.4L15.5 5h2A2.5 2.5 0 0 1 20 7.5v10a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5z');

    const lens = document.createElementNS(ns, 'circle');
    lens.setAttribute('cx', '12');
    lens.setAttribute('cy', '12.5');
    lens.setAttribute('r', '3.5');

    svg.appendChild(body);
    svg.appendChild(lens);
    return svg;
  }

  function initPhotoToLog() {
    const form = document.getElementById('compose-form');
    const requestInput = document.getElementById('compose-request');
    if (!form || !requestInput) return;
    if (document.getElementById('compose-photo-btn')) return;

    const fileInput = document.createElement('input');
    fileInput.id = 'compose-photo-input';
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.setAttribute('capture', 'environment');
    fileInput.className = 'qf-hidden-input';
    fileInput.hidden = true;
    fileInput.tabIndex = -1;
    fileInput.setAttribute('aria-hidden', 'true');

    const photoBtn = document.createElement('button');
    photoBtn.id = 'compose-photo-btn';
    photoBtn.type = 'button';
    photoBtn.className = 'quiet compose-icon-button qf-photo-btn';
    photoBtn.setAttribute('aria-label', 'Log from photo');
    photoBtn.title = 'Log from photo';
    photoBtn.appendChild(createCameraIcon());

    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) {
      form.insertBefore(fileInput, submitBtn);
      form.insertBefore(photoBtn, submitBtn);
    } else {
      form.appendChild(fileInput);
      form.appendChild(photoBtn);
    }

    photoBtn.addEventListener('click', () => {
      fileInput.value = '';
      fileInput.click();
    });

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;

      photoBtn.disabled = true;
      photoBtn.setAttribute('aria-busy', 'true');
      photoBtn.classList.add('is-loading');
      setComposeStatus('Reading photo…', false);

      try {
        const imageBase64 = await downscalePhotoToJpegBase64(file);
        const res = await fetch('/api/v1/extract-photo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ imageBase64, mimeType: 'image/jpeg' })
        });
        if (res.status === 401) {
          globalThis.location.replace('/');
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(typeof data?.error === 'string' ? data.error : 'Could not read photo.');
        }
        const summary = typeof data?.summary === 'string' ? data.summary.trim() : '';
        if (!summary) {
          throw new Error('No loggable details found in this photo.');
        }

        const existing = requestInput.value.trim();
        requestInput.value = existing ? `${existing}\n${summary}` : summary;
        requestInput.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        requestInput.focus();
        const matchedTable = typeof data?.matchedTable === 'string' && data.matchedTable.trim()
          ? data.matchedTable.trim()
          : '';
        setComposeStatus(
          matchedTable ? `Matched ${matchedTable} — review or tap Send.` : 'Photo text added — review and send.',
          false
        );
        const statusEl = document.getElementById('compose-speech-status');
        if (statusEl && matchedTable) {
          const sendPill = document.createElement('button');
          sendPill.type = 'button';
          sendPill.className = 'qf-photo-send-pill';
          sendPill.textContent = `Send to ${matchedTable} →`;
          sendPill.addEventListener('click', () => {
            form.requestSubmit();
            statusEl.textContent = '';
          });
          statusEl.appendChild(sendPill);
        }
      } catch (err) {
        setComposeStatus(err instanceof Error ? err.message : 'Photo extraction failed.', true);
      } finally {
        photoBtn.disabled = false;
        photoBtn.removeAttribute('aria-busy');
        photoBtn.classList.remove('is-loading');
        fileInput.value = '';
      }
    });
  }

  function formatDayKey(date, timeZone) {
    try {
      return new Intl.DateTimeFormat('sv-SE', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(date);
    } catch {
      return new Intl.DateTimeFormat('sv-SE', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(date);
    }
  }

  function buildLastSevenDays(localZone) {
    const todayKey = formatDayKey(new Date(), localZone);
    const parts = todayKey.split('-').map(Number);
    const year = parts[0] || 2026;
    const month = parts[1] || 1;
    const day = parts[2] || 1;

    const weekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', timeZone: 'UTC' });
    const monthDayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const fullDateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

    const days = [];
    for (let offset = RECAP_DAYS - 1; offset >= 0; offset -= 1) {
      const utcNoon = new Date(Date.UTC(year, month - 1, day - offset, 12, 0, 0));
      const key = utcNoon.toISOString().slice(0, 10);
      days.push({
        key,
        weekday: weekdayFmt.format(utcNoon),
        shortLabel: monthDayFmt.format(utcNoon),
        fullLabel: fullDateFmt.format(utcNoon)
      });
    }
    return days;
  }

  function resolveRowDayKey(row, timeField, localZone) {
    if (row && typeof row.at === 'string' && row.at) {
      const parsed = new Date(row.at);
      if (Number.isFinite(parsed.getTime())) {
        return formatDayKey(parsed, row.timeZone || localZone);
      }
    }
    const rawField = row?.values && timeField ? row.values[timeField] : undefined;
    if (typeof rawField === 'string') {
      const match = /^(\d{4}-\d{2}-\d{2})/.exec(rawField.trim());
      if (match) return match[1];
    }
    return null;
  }

  async function fetchWeeklyRecapData() {
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const days = buildLastSevenDays(localZone);
    const daySet = new Set(days.map(d => d.key));
    const perDayCounts = new Map(days.map(d => [d.key, 0]));

    const [setupRes, trackersRes] = await Promise.all([
      fetch('/api/setup/export'),
      fetch('/api/trackers')
    ]);
    if (setupRes.status === 401 || trackersRes.status === 401) {
      globalThis.location.replace('/');
      return null;
    }
    if (!setupRes.ok || !trackersRes.ok) {
      throw new Error('Could not load workspace data for the weekly recap.');
    }

    const [setup, trackersPayload] = await Promise.all([
      setupRes.json(),
      trackersRes.json()
    ]);

    const trackers = Array.isArray(trackersPayload?.trackers) ? trackersPayload.trackers : [];
    const activeDaySet = new Set();
    const tableCounts = [];
    let totalEntries = 0;

    const batchSize = 4;
    for (let i = 0; i < trackers.length; i += batchSize) {
      const batch = trackers.slice(i, i + batchSize);
      const responses = await Promise.all(
        batch.map(tracker => fetch(`/api/trackers/${encodeURIComponent(tracker.id)}/rows`))
      );
      for (let j = 0; j < responses.length; j += 1) {
        const res = responses[j];
        const tracker = batch[j];
        if (!res) continue;
        if (res.status === 401) {
          globalThis.location.replace('/');
          return null;
        }
        if (!res.ok) continue;
        const payload = await res.json().catch(() => ({}));
        const rows = Array.isArray(payload?.rows) ? payload.rows : [];
        let countForTable = 0;
        for (const row of rows) {
          const dayKey = resolveRowDayKey(row, tracker.timeField, localZone);
          if (!dayKey || !daySet.has(dayKey)) continue;
          countForTable += 1;
          totalEntries += 1;
          activeDaySet.add(dayKey);
          perDayCounts.set(dayKey, (perDayCounts.get(dayKey) || 0) + 1);
        }
        if (countForTable > 0) {
          tableCounts.push({ name: String(tracker.name || 'Table'), count: countForTable });
        }
      }
    }

    tableCounts.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    const configuredTables = Array.isArray(setup?.trackers) && setup.trackers.length
      ? setup.trackers.map(t => String(t?.name || '')).filter(Boolean)
      : trackers.map(t => String(t?.name || '')).filter(Boolean);

    return {
      days: days.map(d => ({ ...d, count: perDayCounts.get(d.key) || 0 })),
      todayKey: days[days.length - 1].key,
      rangeLabel: `${days[0].shortLabel} – ${days[days.length - 1].fullLabel}`,
      activeDays: activeDaySet.size,
      totalEntries,
      topTables: tableCounts.slice(0, 5),
      activeTablesCount: tableCounts.length,
      configuredTables,
      goalCount: Array.isArray(setup?.goals) ? setup.goals.length : 0
    };
  }

  function roundRectPath(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
  }

  function fitText(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
      out = out.slice(0, -1);
    }
    return `${out}…`;
  }

  function drawWeeklyRecapCanvas(summary) {
    const canvas = document.createElement('canvas');
    canvas.width = RECAP_WIDTH;
    canvas.height = RECAP_HEIGHT;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context is unavailable.');

    const fontSans = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

    // Dark-mode backdrop
    const bgGrad = ctx.createLinearGradient(0, 0, RECAP_WIDTH, RECAP_HEIGHT);
    bgGrad.addColorStop(0, '#0b1020');
    bgGrad.addColorStop(0.55, '#0f162c');
    bgGrad.addColorStop(1, '#090d1a');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, RECAP_WIDTH, RECAP_HEIGHT);

    // Atmospheric radial accents
    const topGlow = ctx.createRadialGradient(180, 140, 20, 180, 140, 560);
    topGlow.addColorStop(0, 'rgba(129, 140, 248, 0.24)');
    topGlow.addColorStop(1, 'rgba(129, 140, 248, 0)');
    ctx.fillStyle = topGlow;
    ctx.fillRect(0, 0, RECAP_WIDTH, RECAP_HEIGHT);

    const bottomGlow = ctx.createRadialGradient(920, 1180, 20, 920, 1180, 540);
    bottomGlow.addColorStop(0, 'rgba(52, 211, 153, 0.16)');
    bottomGlow.addColorStop(1, 'rgba(52, 211, 153, 0)');
    ctx.fillStyle = bottomGlow;
    ctx.fillRect(0, 0, RECAP_WIDTH, RECAP_HEIGHT);

    const padX = 72;
    const contentW = RECAP_WIDTH - padX * 2;

    // Header badges
    roundRectPath(ctx, padX, 72, 196, 44, 22);
    ctx.fillStyle = 'rgba(129, 140, 248, 0.16)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(129, 140, 248, 0.38)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.font = `700 20px ${fontSans}`;
    ctx.fillStyle = '#c7d2fe';
    ctx.textBaseline = 'middle';
    ctx.fillText('◈  VANTAGE', padX + 24, 95);

    ctx.font = `600 21px ${fontSans}`;
    ctx.fillStyle = '#9aa6bf';
    ctx.textAlign = 'right';
    ctx.fillText(summary.rangeLabel, RECAP_WIDTH - padX, 95);
    ctx.textAlign = 'left';

    // Title & subtitle
    ctx.font = `800 58px ${fontSans}`;
    ctx.fillStyle = '#e8ecf6';
    ctx.textBaseline = 'top';
    ctx.fillText('My Week on Vantage', padX, 146);

    const tablesCountLabel = `${summary.configuredTables.length} ${summary.configuredTables.length === 1 ? 'table' : 'tables'}`;
    const goalsCountLabel = `${summary.goalCount} ${summary.goalCount === 1 ? 'goal' : 'goals'}`;
    ctx.font = `500 24px ${fontSans}`;
    ctx.fillStyle = '#9aa6bf';
    ctx.fillText(`Last 7 days · ${tablesCountLabel} · ${goalsCountLabel}`, padX, 224);

    // Two KPI Hero Cards
    const kpiTop = 290;
    const kpiGap = 24;
    const kpiW = (contentW - kpiGap) / 2;
    const kpiH = 222;

    // Card 1: Active Days
    roundRectPath(ctx, padX, kpiTop, kpiW, kpiH, 28);
    ctx.fillStyle = '#141b2e';
    ctx.fill();
    ctx.strokeStyle = '#27314a';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.font = `700 20px ${fontSans}`;
    ctx.fillStyle = '#9aa6bf';
    ctx.fillText('ACTIVE DAYS', padX + 34, kpiTop + 34);

    ctx.font = `800 78px ${fontSans}`;
    ctx.fillStyle = '#e8ecf6';
    const activeNumText = String(summary.activeDays);
    ctx.fillText(activeNumText, padX + 34, kpiTop + 74);
    const activeNumW = ctx.measureText(activeNumText).width;

    ctx.font = `700 34px ${fontSans}`;
    ctx.fillStyle = '#818cf8';
    ctx.fillText(` / ${RECAP_DAYS}`, padX + 34 + activeNumW + 6, kpiTop + 110);

    // Active days progress bar
    const barTrackX = padX + 34;
    const barTrackY = kpiTop + 174;
    const barTrackW = kpiW - 68;
    roundRectPath(ctx, barTrackX, barTrackY, barTrackW, 14, 7);
    ctx.fillStyle = '#222b44';
    ctx.fill();
    if (summary.activeDays > 0) {
      const fillW = Math.max(18, Math.round((barTrackW * summary.activeDays) / RECAP_DAYS));
      roundRectPath(ctx, barTrackX, barTrackY, fillW, 14, 7);
      const pGrad = ctx.createLinearGradient(barTrackX, 0, barTrackX + barTrackW, 0);
      pGrad.addColorStop(0, '#818cf8');
      pGrad.addColorStop(1, '#34d399');
      ctx.fillStyle = pGrad;
      ctx.fill();
    }

    // Card 2: Total Entries Logged
    const card2X = padX + kpiW + kpiGap;
    roundRectPath(ctx, card2X, kpiTop, kpiW, kpiH, 28);
    ctx.fillStyle = '#141b2e';
    ctx.fill();
    ctx.strokeStyle = '#27314a';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.font = `700 20px ${fontSans}`;
    ctx.fillStyle = '#9aa6bf';
    ctx.fillText('ENTRIES LOGGED', card2X + 34, kpiTop + 34);

    ctx.font = `800 78px ${fontSans}`;
    ctx.fillStyle = '#e8ecf6';
    ctx.fillText(String(summary.totalEntries), card2X + 34, kpiTop + 74);

    ctx.font = `500 22px ${fontSans}`;
    ctx.fillStyle = '#9aa6bf';
    const activeTblText = summary.activeTablesCount > 0
      ? `Across ${summary.activeTablesCount} active ${summary.activeTablesCount === 1 ? 'table' : 'tables'}`
      : 'Ready for your next entry';
    ctx.fillText(fitText(ctx, activeTblText, kpiW - 68), card2X + 34, kpiTop + 168);

    // 7-Day Cadence Strip
    const cadenceTop = 540;
    const cadenceH = 236;
    roundRectPath(ctx, padX, cadenceTop, contentW, cadenceH, 28);
    ctx.fillStyle = '#141b2e';
    ctx.fill();
    ctx.strokeStyle = '#27314a';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.font = `700 20px ${fontSans}`;
    ctx.fillStyle = '#9aa6bf';
    ctx.fillText('7-DAY CADENCE', padX + 34, cadenceTop + 30);

    const maxDayCount = Math.max(1, ...summary.days.map(d => d.count));
    const colAreaX = padX + 46;
    const colAreaW = contentW - 92;
    const colW = colAreaW / RECAP_DAYS;
    const barMaxH = 92;
    const barBaseY = cadenceTop + 178;

    summary.days.forEach((day, idx) => {
      const cx = colAreaX + colW * idx + colW / 2;
      const barW = 46;
      const barX = cx - barW / 2;

      if (day.count > 0) {
        const barH = Math.max(20, Math.round((barMaxH * day.count) / maxDayCount));
        const barY = barBaseY - barH;
        roundRectPath(ctx, barX, barY, barW, barH, 12);
        const colGrad = ctx.createLinearGradient(0, barY, 0, barBaseY);
        colGrad.addColorStop(0, '#818cf8');
        colGrad.addColorStop(1, '#34d399');
        ctx.fillStyle = colGrad;
        ctx.fill();

        ctx.font = `700 18px ${fontSans}`;
        ctx.fillStyle = '#e8ecf6';
        ctx.textAlign = 'center';
        ctx.fillText(String(day.count), cx, barY - 26);
      } else {
        roundRectPath(ctx, barX, barBaseY - 10, barW, 10, 5);
        ctx.fillStyle = '#222b44';
        ctx.fill();
      }

      ctx.font = `600 19px ${fontSans}`;
      ctx.fillStyle = idx === summary.days.length - 1 ? '#c7d2fe' : '#9aa6bf';
      ctx.textAlign = 'center';
      ctx.fillText(day.weekday, cx, barBaseY + 14);
    });
    ctx.textAlign = 'left';

    // Top Active Tables Card
    const tablesTop = 804;
    const tablesH = 428;
    roundRectPath(ctx, padX, tablesTop, contentW, tablesH, 28);
    ctx.fillStyle = '#141b2e';
    ctx.fill();
    ctx.strokeStyle = '#27314a';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.font = `700 20px ${fontSans}`;
    ctx.fillStyle = '#9aa6bf';
    ctx.fillText('TOP ACTIVE TABLES', padX + 34, tablesTop + 32);

    if (summary.topTables.length === 0) {
      ctx.font = `600 28px ${fontSans}`;
      ctx.fillStyle = '#e8ecf6';
      ctx.fillText('No entries logged in the last 7 days yet', padX + 34, tablesTop + 140);

      ctx.font = `500 22px ${fontSans}`;
      ctx.fillStyle = '#9aa6bf';
      const configuredList = summary.configuredTables.length
        ? `Tables ready: ${summary.configuredTables.slice(0, 4).join(' · ')}`
        : 'Create any table in Vantage chat to begin tracking.';
      ctx.fillText(fitText(ctx, configuredList, contentW - 68), padX + 34, tablesTop + 190);
    } else {
      const topMax = Math.max(1, summary.topTables[0].count);
      const rowStartY = tablesTop + 82;
      const rowStep = 66;
      const palette = ['#818cf8', '#a78bfa', '#34d399', '#60a5fa', '#c7d2fe'];

      summary.topTables.forEach((item, idx) => {
        const ry = rowStartY + idx * rowStep;
        const accent = palette[idx % palette.length];

        // Rank dot
        ctx.beginPath();
        ctx.arc(padX + 44, ry + 14, 7, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();

        // Table name
        ctx.font = `700 26px ${fontSans}`;
        ctx.fillStyle = '#e8ecf6';
        ctx.fillText(fitText(ctx, item.name, contentW - 260), padX + 68, ry);

        // Count label
        const countLabel = `${item.count} ${item.count === 1 ? 'entry' : 'entries'}`;
        ctx.font = `600 22px ${fontSans}`;
        ctx.fillStyle = '#c7d2fe';
        ctx.textAlign = 'right';
        ctx.fillText(countLabel, padX + contentW - 34, ry + 3);
        ctx.textAlign = 'left';

        // Progress bar
        const trackX = padX + 68;
        const trackY = ry + 38;
        const trackW = contentW - 102;
        roundRectPath(ctx, trackX, trackY, trackW, 10, 5);
        ctx.fillStyle = '#222b44';
        ctx.fill();

        const barW = Math.max(18, Math.round((trackW * item.count) / topMax));
        roundRectPath(ctx, trackX, trackY, barW, 10, 5);
        ctx.fillStyle = accent;
        ctx.fill();
      });
    }

    // Footer
    ctx.strokeStyle = '#27314a';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(padX, 1266);
    ctx.lineTo(RECAP_WIDTH - padX, 1266);
    ctx.stroke();

    ctx.font = `600 20px ${fontSans}`;
    ctx.fillStyle = '#9aa6bf';
    ctx.fillText('◈ Vantage · Personal data, your way', padX, 1290);

    ctx.textAlign = 'right';
    ctx.fillText(summary.todayKey, RECAP_WIDTH - padX, 1290);
    ctx.textAlign = 'left';

    return canvas;
  }

  function downloadBlob(blob, filename) {
    const objectUrl = globalThis.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    globalThis.setTimeout(() => globalThis.URL.revokeObjectURL(objectUrl), 2500);
  }

  async function shareOrDownloadRecap(canvas, summary) {
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result) resolve(result);
        else reject(new Error('Could not encode weekly recap PNG.'));
      }, 'image/png');
    });

    const filename = `vantage-weekly-recap-${summary.todayKey}.png`;
    const nav = globalThis.navigator;
    if (nav && typeof nav.share === 'function' && typeof globalThis.File === 'function') {
      const file = new globalThis.File([blob], filename, { type: 'image/png' });
      const shareData = {
        title: 'My Week on Vantage',
        text: `My Week on Vantage: ${summary.activeDays}/7 active days and ${summary.totalEntries} entries logged.`,
        files: [file]
      };
      const canShareFiles = typeof nav.canShare !== 'function' || nav.canShare({ files: [file] });
      if (canShareFiles) {
        try {
          await nav.share(shareData);
          return 'shared';
        } catch (err) {
          if (err && err.name === 'AbortError') return 'cancelled';
          // Fall through to PNG download if native share failed.
        }
      }
    }

    downloadBlob(blob, filename);
    return 'downloaded';
  }

  async function handleShareWeeklyRecap(btn) {
    if (btn.disabled || btn.getAttribute('aria-busy') === 'true') return;

    const labelEl = btn.querySelector('span');
    const originalText = labelEl ? labelEl.textContent : btn.textContent;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.classList.add('is-loading');
    if (labelEl) labelEl.textContent = 'Building recap…';
    else btn.textContent = 'Building recap…';
    setRecapStatus('Building your 7-day recap…', false);

    try {
      const summary = await fetchWeeklyRecapData();
      if (!summary) return;
      const canvas = drawWeeklyRecapCanvas(summary);
      const outcome = await shareOrDownloadRecap(canvas, summary);
      if (outcome === 'shared') {
        setRecapStatus('Weekly recap shared.', false);
      } else if (outcome === 'downloaded') {
        setRecapStatus('Weekly recap PNG downloaded.', false);
      } else {
        setRecapStatus('', false);
      }
    } catch (err) {
      setRecapStatus(err instanceof Error ? err.message : 'Could not create weekly recap.', true);
    } finally {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      btn.classList.remove('is-loading');
      if (labelEl) labelEl.textContent = originalText;
      else btn.textContent = originalText;
    }
  }

  async function loadPrivacySettings() {
    const telemetryToggle = document.getElementById('privacy-telemetry-toggle');
    const byoToggle = document.getElementById('privacy-byo-drive-toggle');
    const byoFolder = document.getElementById('privacy-byo-drive-folder');
    if (!telemetryToggle || !byoToggle || !byoFolder) return;
    try {
      const response = await fetch('/api/v1/privacy', { credentials: 'same-origin' });
      if (!response.ok) return;
      const data = await response.json();
      telemetryToggle.checked = Boolean(data.telemetryOptIn);
      byoToggle.checked = Boolean(data.byoDriveEnabled);
      byoFolder.value = typeof data.byoDriveFolder === 'string' ? data.byoDriveFolder : 'Vantage-Backups';
    } catch {
      // Ignore when unauthenticated or offline.
    }
  }

  async function savePrivacySettings() {
    const telemetryToggle = document.getElementById('privacy-telemetry-toggle');
    const byoToggle = document.getElementById('privacy-byo-drive-toggle');
    const byoFolder = document.getElementById('privacy-byo-drive-folder');
    const statusEl = document.getElementById('privacy-status');
    const saveBtn = document.getElementById('privacy-save-btn');
    if (!telemetryToggle || !byoToggle || !byoFolder) return;
    if (saveBtn) saveBtn.disabled = true;
    if (statusEl) statusEl.textContent = 'Saving privacy settings…';
    try {
      const response = await fetch('/api/v1/privacy', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          telemetryOptIn: Boolean(telemetryToggle.checked),
          byoDriveEnabled: Boolean(byoToggle.checked),
          byoDriveFolder: byoFolder.value.trim() || 'Vantage-Backups'
        })
      });
      if (!response.ok) throw new Error('Unable to save privacy preferences.');
      if (statusEl) statusEl.textContent = 'Privacy preferences saved.';
    } catch (err) {
      if (statusEl) statusEl.textContent = err instanceof Error ? err.message : 'Unable to save privacy preferences.';
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  function populateAlexaDeviceSelect(devices, selectedDevice) {
    const selectEl = document.getElementById('alexa-device-select');
    if (!selectEl) return;
    const chosen = typeof selectedDevice === 'string' ? selectedDevice : selectEl.value;
    selectEl.replaceChildren();
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = 'Default online Echo speaker';
    selectEl.append(defaultOpt);

    const seen = new Set();
    if (Array.isArray(devices)) {
      for (const item of devices) {
        if (!item || typeof item.name !== 'string' || !item.name || seen.has(item.name)) continue;
        seen.add(item.name);
        const opt = document.createElement('option');
        opt.value = item.name;
        opt.textContent = `${item.name} (${item.online ? 'online' : 'offline'})`;
        selectEl.append(opt);
      }
    }
    if (chosen && !seen.has(chosen)) {
      const savedOpt = document.createElement('option');
      savedOpt.value = chosen;
      savedOpt.textContent = chosen;
      selectEl.append(savedOpt);
    }
    selectEl.value = chosen || '';
  }

  async function refreshAlexaSpeakers(selectedOverride) {
    const outStatus = document.getElementById('alexa-outbound-status');
    const loadBtn = document.getElementById('alexa-load-devices-btn');
    if (loadBtn) loadBtn.disabled = true;
    try {
      const response = await fetch('/api/v1/alexa/outbound/devices', { credentials: 'same-origin' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Unable to load Echo speakers.');
      populateAlexaDeviceSelect(data.devices || [], selectedOverride);
      if (outStatus) {
        const onlineCount = Array.isArray(data.devices) ? data.devices.filter((d) => d && d.online).length : 0;
        outStatus.textContent = `Loaded ${(data.devices || []).length} Echo speaker(s) (${onlineCount} online).`;
      }
    } catch (err) {
      if (outStatus) outStatus.textContent = err instanceof Error ? err.message : 'Unable to load Echo speakers.';
    } finally {
      if (loadBtn) loadBtn.disabled = false;
    }
  }

  function syncAlexaTileBadge(isConnected) {
    const tileBadge = document.getElementById('alexa-tile-badge');
    if (!tileBadge) return;
    tileBadge.textContent = isConnected ? 'Connected' : 'Voice';
    tileBadge.classList.toggle('is-connected', Boolean(isConnected));
  }

  async function loadAlexaStatus() {
    const statusEl = document.getElementById('alexa-status');
    const unlinkBtn = document.getElementById('alexa-unlink-btn');
    const bridgeUrlEl = document.getElementById('alexa-bridge-url');
    const bridgeKeyEl = document.getElementById('alexa-bridge-key');
    const limitsToggle = document.getElementById('alexa-announce-limits-toggle');
    const chimeToggle = document.getElementById('alexa-announce-chime-toggle');
    const outStatus = document.getElementById('alexa-outbound-status');
    if (!statusEl) return;
    try {
      const response = await fetch('/api/v1/alexa/status', { credentials: 'same-origin' });
      if (!response.ok) return;
      const data = await response.json();
      syncAlexaTileBadge(Boolean(data.connected || data.outbound?.configured));
      if (data.connected) {
        statusEl.textContent = `Inbound skill connected (${data.deviceCount} Echo ${data.deviceCount === 1 ? 'device' : 'devices'} linked).`;
        if (unlinkBtn) unlinkBtn.hidden = false;
      } else {
        statusEl.textContent = 'Inbound voice skill not paired yet.';
        if (unlinkBtn) unlinkBtn.hidden = true;
      }

      if (data.outbound) {
        if (bridgeUrlEl) bridgeUrlEl.value = data.outbound.bridgeUrl || '';
        if (bridgeKeyEl) {
          bridgeKeyEl.value = '';
          bridgeKeyEl.placeholder = data.outbound.hasApiKey
            ? 'API key saved (leave blank to keep)'
            : 'Bridge API key';
        }
        if (limitsToggle) limitsToggle.checked = Boolean(data.outbound.announceLimits);
        if (chimeToggle) chimeToggle.checked = Boolean(data.outbound.announceChime);
        populateAlexaDeviceSelect([], data.outbound.device || '');
        if (data.outbound.configured) {
          if (unlinkBtn) unlinkBtn.hidden = false;
          if (outStatus) {
            outStatus.textContent = data.outbound.device
              ? `Echo speaker ready: ${data.outbound.device}`
              : 'Echo speaker connected and ready.';
          }
          void refreshAlexaSpeakers(data.outbound.device || '');
        } else if (outStatus) {
          outStatus.textContent = 'Speaker bridge not configured (expand options below if needed).';
        }
      }
    } catch {
      // Ignore offline/unauthenticated
    }
  }

  async function saveAlexaOutbound(reloadDevicesAfter) {
    const bridgeUrlEl = document.getElementById('alexa-bridge-url');
    const bridgeKeyEl = document.getElementById('alexa-bridge-key');
    const selectEl = document.getElementById('alexa-device-select');
    const limitsToggle = document.getElementById('alexa-announce-limits-toggle');
    const chimeToggle = document.getElementById('alexa-announce-chime-toggle');
    const saveBtn = document.getElementById('alexa-outbound-save-btn');
    const outStatus = document.getElementById('alexa-outbound-status');
    if (!bridgeUrlEl) return;
    if (saveBtn) saveBtn.disabled = true;
    if (outStatus) outStatus.textContent = 'Saving Echo speaker settings…';
    try {
      const payload = {
        bridgeUrl: bridgeUrlEl.value.trim(),
        device: selectEl ? selectEl.value : '',
        announceLimits: Boolean(limitsToggle && limitsToggle.checked),
        announceChime: Boolean(chimeToggle && chimeToggle.checked)
      };
      if (bridgeKeyEl && bridgeKeyEl.value.trim()) {
        payload.apiKey = bridgeKeyEl.value.trim();
      }
      const response = await fetch('/api/v1/alexa/outbound', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Unable to save Echo settings.');
      if (bridgeKeyEl) {
        bridgeKeyEl.value = '';
        if (data.outbound && data.outbound.hasApiKey) {
          bridgeKeyEl.placeholder = 'API key saved (leave blank to keep)';
        }
      }
      if (outStatus) outStatus.textContent = 'Echo speaker settings saved.';
      if (data.outbound && data.outbound.configured) {
        syncAlexaTileBadge(true);
      }
      if (reloadDevicesAfter && data.outbound && data.outbound.configured) {
        await refreshAlexaSpeakers(data.outbound.device || '');
      }
    } catch (err) {
      if (outStatus) outStatus.textContent = err instanceof Error ? err.message : 'Unable to save Echo settings.';
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function testAlexaSpeak() {
    const textEl = document.getElementById('alexa-test-text');
    const selectEl = document.getElementById('alexa-device-select');
    const chimeToggle = document.getElementById('alexa-announce-chime-toggle');
    const btn = document.getElementById('alexa-test-speak-btn');
    const outStatus = document.getElementById('alexa-outbound-status');
    const message = (textEl && textEl.value.trim()) || 'Hello from Vantage! Your Echo speaker is connected.';
    if (btn) btn.disabled = true;
    if (outStatus) outStatus.textContent = 'Sending speech to Echo…';
    try {
      const response = await fetch('/api/v1/alexa/outbound/speak', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: message,
          device: selectEl && selectEl.value ? selectEl.value : undefined,
          announce: Boolean(chimeToggle && chimeToggle.checked)
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Unable to speak on Echo.');
      if (outStatus) outStatus.textContent = `Spoke on "${data.device || 'Echo'}".`;
    } catch (err) {
      if (outStatus) outStatus.textContent = err instanceof Error ? err.message : 'Unable to speak on Echo.';
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function generateAlexaCode() {
    const btn = document.getElementById('alexa-pair-btn');
    const box = document.getElementById('alexa-code-box');
    const codeEl = document.getElementById('alexa-code-value');
    const instEl = document.getElementById('alexa-code-instruction');
    const statusEl = document.getElementById('alexa-status');
    if (!box || !codeEl || !instEl) return;
    if (btn) btn.disabled = true;
    try {
      const response = await fetch('/api/v1/alexa/pair-code', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      if (!response.ok) throw new Error('Unable to generate Alexa pairing code.');
      const data = await response.json();
      codeEl.textContent = data.spacedCode || data.code;
      instEl.textContent = `Say to your Echo: “Alexa, open my vantage” — then say “link ${data.spacedCode || data.code}” (valid for 10 minutes).`;
      box.hidden = false;
      if (statusEl) statusEl.textContent = 'Waiting for you to speak the 6-digit code on your Echo…';
    } catch (err) {
      if (statusEl) statusEl.textContent = err instanceof Error ? err.message : 'Unable to generate code.';
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function unlinkAlexa() {
    const unlinkBtn = document.getElementById('alexa-unlink-btn');
    const box = document.getElementById('alexa-code-box');
    const statusEl = document.getElementById('alexa-status');
    if (unlinkBtn) unlinkBtn.disabled = true;
    try {
      const response = await fetch('/api/v1/alexa/link', {
        method: 'DELETE',
        credentials: 'same-origin'
      });
      if (!response.ok) throw new Error('Unable to disconnect Alexa.');
      if (box) box.hidden = true;
      if (unlinkBtn) unlinkBtn.hidden = true;
      if (statusEl) statusEl.textContent = 'Alexa disconnected.';
      void loadAlexaStatus();
    } catch (err) {
      if (statusEl) statusEl.textContent = err instanceof Error ? err.message : 'Unable to disconnect Alexa.';
    } finally {
      if (unlinkBtn) unlinkBtn.disabled = false;
    }
  }

  async function loadEchoBriefingStatus() {
    const toggle = document.getElementById('alexa-briefings-toggle');
    if (!toggle) return;
    try {
      const res = await fetch('/api/v1/alexa/briefing', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      toggle.checked = Boolean(data.enabled);
    } catch {
      // Ignore offline/unauthenticated
    }
  }

  async function saveEchoBriefingSettings() {
    const toggle = document.getElementById('alexa-briefings-toggle');
    const outStatus = document.getElementById('alexa-outbound-status');
    if (!toggle) return;
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
    try {
      const res = await fetch('/api/v1/alexa/briefing', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: Boolean(toggle.checked),
          timeZone: localZone
        })
      });
      if (!res.ok) throw new Error('Unable to save daily briefing preference.');
      if (outStatus) {
        outStatus.textContent = toggle.checked
          ? 'Daily 8 AM & 9 PM Echo briefings enabled.'
          : 'Daily Echo briefings turned off.';
      }
    } catch (err) {
      if (outStatus) outStatus.textContent = err instanceof Error ? err.message : 'Unable to save briefing setting.';
    }
  }

  async function testEchoBriefing() {
    const btn = document.getElementById('alexa-test-briefing-btn');
    const outStatus = document.getElementById('alexa-outbound-status');
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
    const hour = new Date().getHours();
    const kind = hour >= 17 ? 'evening' : 'morning';
    if (btn) btn.disabled = true;
    if (outStatus) outStatus.textContent = `Sending ${kind} briefing to Echo…`;
    try {
      const res = await fetch('/api/v1/alexa/briefing/test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, timeZone: localZone })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Unable to speak briefing on Echo.');
      if (outStatus) outStatus.textContent = `Spoke ${kind} briefing on "${data.device || 'Echo'}".`;
    } catch (err) {
      if (outStatus) outStatus.textContent = err instanceof Error ? err.message : 'Unable to speak briefing on Echo.';
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function formatCompactNumber(val) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return '0';
    return Number.isInteger(val) ? String(val) : String(Number(val.toFixed(1)));
  }

  function focusToneFor(item, ratio) {
    if (item.comparator === 'at-most') {
      if (!item.satisfied) return 'danger';
      if (ratio >= 0.85) return 'warn';
      return 'good';
    }
    if (item.satisfied) return 'good';
    if (ratio >= 0.6) return 'warn';
    return 'neutral';
  }

  function focusRemainingHint(item, unitSuffix) {
    const rem = Number(item.remaining);
    const hasRem = Number.isFinite(rem);
    if (item.comparator === 'at-most') {
      if (!item.satisfied) {
        return hasRem ? `${formatCompactNumber(Math.abs(rem))}${unitSuffix} over` : 'Over limit';
      }
      return hasRem ? `${formatCompactNumber(Math.max(0, rem))}${unitSuffix} left` : 'On track';
    }
    if (item.comparator === 'between') {
      if (item.satisfied) return 'On track';
      if (hasRem && rem > 0) return `${formatCompactNumber(rem)}${unitSuffix} to go`;
      if (hasRem && rem < 0) return `${formatCompactNumber(Math.abs(rem))}${unitSuffix} over`;
      return 'Out of range';
    }
    if (item.satisfied) return 'Target met';
    return hasRem ? `${formatCompactNumber(Math.max(0, rem))}${unitSuffix} to go` : 'In progress';
  }

  function createProgressRingSvg(ratio) {
    const ns = 'http://www.w3.org/2000/svg';
    const r = 11;
    const circumference = 2 * Math.PI * r;
    const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
    const offset = circumference * (1 - clamped);

    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 28 28');
    svg.setAttribute('width', '28');
    svg.setAttribute('height', '28');
    svg.setAttribute('class', 'qf-focus-ring-svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');

    const track = document.createElementNS(ns, 'circle');
    track.setAttribute('class', 'qf-ring-track');
    track.setAttribute('cx', '14');
    track.setAttribute('cy', '14');
    track.setAttribute('r', String(r));

    const arc = document.createElementNS(ns, 'circle');
    arc.setAttribute('class', 'qf-ring-arc');
    arc.setAttribute('cx', '14');
    arc.setAttribute('cy', '14');
    arc.setAttribute('r', String(r));
    arc.setAttribute('stroke-dasharray', circumference.toFixed(2));
    arc.setAttribute('stroke-dashoffset', offset.toFixed(2));

    svg.appendChild(track);
    svg.appendChild(arc);
    return svg;
  }

  function submitChatPrompt(promptText) {
    const reqInput = document.getElementById('compose-request');
    const form = document.getElementById('compose-form');
    if (!reqInput) return;
    reqInput.value = promptText;
    reqInput.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
    if (form && !form.hidden && typeof form.requestSubmit === 'function') {
      try {
        form.requestSubmit();
        return;
      } catch {
        // Fall through to focus
      }
    }
    reqInput.focus();
  }

  async function refreshFocusStrip() {
    const stripEl = document.getElementById('today-focus-strip');
    if (!stripEl) return;
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
    try {
      const res = await fetch(`/api/v1/focus-strip?zone=${encodeURIComponent(localZone)}`, {
        credentials: 'same-origin'
      });
      if (!res.ok) {
        stripEl.hidden = true;
        return;
      }
      const data = await res.json().catch(() => ({}));
      const items = Array.isArray(data?.items) ? data.items : [];
      if (!items.length) {
        stripEl.replaceChildren();
        stripEl.hidden = true;
        return;
      }
      stripEl.replaceChildren();
      const kicker = document.createElement('span');
      kicker.className = 'qf-focus-kicker';
      kicker.textContent = 'Today';
      stripEl.appendChild(kicker);

      for (const item of items) {
        const actualVal = Number(item.actual) || 0;
        const targetVal = Number(item.target) > 0 ? Number(item.target) : 0;
        const ratio = targetVal > 0 ? Math.max(0, Math.min(1, actualVal / targetVal)) : (item.satisfied ? 1 : 0);
        const tone = focusToneFor(item, ratio);
        const unitSuffix = item.unit ? ` ${item.unit}` : '';
        const remainingText = focusRemainingHint(item, unitSuffix);

        const card = document.createElement('div');
        card.className = `qf-focus-card is-${tone}${item.satisfied ? ' is-met' : ''}`;
        card.dataset.tone = tone;

        const mainBtn = document.createElement('button');
        mainBtn.type = 'button';
        mainBtn.className = 'qf-focus-ring-btn';
        mainBtn.title = `Show ${item.table} today`;
        mainBtn.setAttribute(
          'aria-label',
          `${item.label} (${item.table}): ${formatCompactNumber(actualVal)} of ${formatCompactNumber(targetVal)}${unitSuffix}, ${remainingText}. Show ${item.table} today`
        );

        const meta = document.createElement('span');
        meta.className = 'qf-focus-meta';

        const labelEl = document.createElement('span');
        labelEl.className = 'qf-focus-label';
        labelEl.textContent = item.label || item.table;

        const valuesEl = document.createElement('span');
        valuesEl.className = 'qf-focus-values';
        valuesEl.textContent = `${formatCompactNumber(actualVal)} / ${formatCompactNumber(targetVal)}${unitSuffix}`;

        const hintEl = document.createElement('span');
        hintEl.className = 'qf-focus-hint';
        hintEl.textContent = remainingText;

        meta.append(labelEl, valuesEl, hintEl);
        mainBtn.append(createProgressRingSvg(ratio), meta);
        mainBtn.addEventListener('click', () => {
          submitChatPrompt(`Show ${item.table} today`);
        });

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'qf-focus-add-btn';
        addBtn.textContent = '+';
        addBtn.title = `Quick log in ${item.table}`;
        addBtn.setAttribute('aria-label', `Quick log in ${item.table}`);
        addBtn.addEventListener('click', () => {
          const reqInput = document.getElementById('compose-request');
          if (!reqInput) return;
          reqInput.value = `Log in ${item.table}: `;
          reqInput.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
          reqInput.focus();
        });

        card.append(mainBtn, addBtn);
        stripEl.appendChild(card);
      }
      stripEl.hidden = false;
    } catch {
      stripEl.hidden = true;
    }
  }

  let lastSiriToken = '';
  let lastShortcutUrl = '/Vantage.shortcut';

  async function generateSiriToken() {
    const btn = document.getElementById('siri-token-btn');
    const copyBtn = document.getElementById('siri-copy-token-btn');
    const box = document.getElementById('siri-token-box');
    const valEl = document.getElementById('siri-token-value');
    const stepsEl = document.getElementById('siri-setup-steps');
    const statusEl = document.getElementById('siri-status');
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = 'Preparing your personal Shortcut…';
    try {
      const res = await fetch('/api/v1/siri/token', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.token) throw new Error(data.error || 'Unable to generate Siri token.');
      lastSiriToken = String(data.token);
      if (typeof data.shortcutUrl === 'string' && data.shortcutUrl) {
        lastShortcutUrl = data.shortcutUrl;
      }
      if (valEl) valEl.textContent = `Token copied to clipboard: ${lastSiriToken.slice(0, 10)}…`;
      if (stepsEl) {
        stepsEl.textContent =
          'When Apple Shortcuts opens, press Paste (Cmd+V on Mac / Paste on iPhone) → Add Shortcut (or Replace if upgrading). Then click Vantage or say "Hey Siri, Vantage" for a live voice conversation!';
      }
      if (box) box.hidden = false;
      if (copyBtn) copyBtn.hidden = false;
      if (btn) btn.hidden = false;
    } catch (err) {
      if (statusEl) statusEl.textContent = err instanceof Error ? err.message : 'Unable to generate Siri token.';
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function installSiriShortcutOneTap() {
    const installBtn = document.getElementById('siri-install-shortcut-btn');
    const statusEl = document.getElementById('siri-status');
    if (installBtn) installBtn.disabled = true;
    try {
      if (!lastSiriToken) {
        await generateSiriToken();
      }
      if (!lastSiriToken) return;
      try {
        await globalThis.navigator.clipboard.writeText(lastSiriToken);
      } catch {
        // Fallback: user can tap Copy token again
      }
      if (statusEl) {
        statusEl.textContent =
          'Token copied! Opening Apple Shortcuts — Paste → Add Shortcut (choose Replace if you had the older silent Shortcut).';
      }
      globalThis.location.assign(lastShortcutUrl || '/Vantage.shortcut');
    } finally {
      if (installBtn) installBtn.disabled = false;
    }
  }

  async function copySiriToken() {
    const statusEl = document.getElementById('siri-status');
    if (!lastSiriToken) return;
    try {
      await globalThis.navigator.clipboard.writeText(lastSiriToken);
      if (statusEl) statusEl.textContent = 'Siri token copied to clipboard.';
    } catch {
      if (statusEl) statusEl.textContent = 'Select and copy the token shown above.';
    }
  }

  const INTEGRATION_PANEL_IDS = ['alexa-settings', 'siri-settings', 'connectors-settings'];
  const SETTINGS_TAB_STORAGE_KEY = 'vantage_settings_active_tab_v1';
  const SETTINGS_TABS = ['profile', 'voice', 'privacy'];

  function getSavedSettingsTab() {
    try {
      const saved = globalThis.sessionStorage.getItem(SETTINGS_TAB_STORAGE_KEY);
      if (saved && SETTINGS_TABS.includes(saved)) return saved;
    } catch {
      // sessionStorage unavailable
    }
    return 'profile';
  }

  function activateSettingsTab(tabName, options = {}) {
    const dialog = document.getElementById('settings-dialog');
    if (!dialog) return;
    const nextTab = SETTINGS_TABS.includes(tabName) ? tabName : 'profile';
    const tabButtons = dialog.querySelectorAll('[data-settings-tab]');
    const tabPanels = dialog.querySelectorAll('[data-settings-panel]');
    if (!tabButtons.length || !tabPanels.length) return;

    tabButtons.forEach((btn) => {
      const isActive = btn.getAttribute('data-settings-tab') === nextTab;
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      btn.tabIndex = isActive ? 0 : -1;
      if (isActive && options.focus) btn.focus();
    });

    tabPanels.forEach((panel) => {
      const isActive = panel.getAttribute('data-settings-panel') === nextTab;
      panel.hidden = !isActive;
    });

    try {
      globalThis.sessionStorage.setItem(SETTINGS_TAB_STORAGE_KEY, nextTab);
    } catch {
      // sessionStorage unavailable
    }
  }

  function closeAccountMenu() {
    const menu = document.getElementById('account-menu');
    if (menu && menu.open) {
      menu.open = false;
    }
  }

  function toggleIntegrationTile(tile) {
    const targetId = tile.getAttribute('data-integration-target');
    if (!targetId) return;
    const targetPanel = document.getElementById(targetId);
    if (!targetPanel) return;

    const willOpen = targetPanel.hidden;
    const tiles = document.querySelectorAll('.qf-integration-tile[data-integration-target]');
    tiles.forEach((btn) => {
      const panelId = btn.getAttribute('data-integration-target');
      btn.setAttribute('aria-expanded', panelId === targetId && willOpen ? 'true' : 'false');
    });

    for (const panelId of INTEGRATION_PANEL_IDS) {
      const panel = document.getElementById(panelId);
      if (panel) {
        panel.hidden = !(panelId === targetId && willOpen);
      }
    }

    if (willOpen && targetId === 'alexa-settings') {
      void loadAlexaStatus();
      void loadEchoBriefingStatus();
    }
  }

  function init() {
    initPhotoToLog();
    activateSettingsTab(getSavedSettingsTab());
    void refreshFocusStrip();
    globalThis.addEventListener('vantage:data-changed', () => {
      void refreshFocusStrip();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        closeAccountMenu();
        return;
      }
      const tabBtn = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('[data-settings-tab]')
        : null;
      if (tabBtn && (event.key === 'ArrowRight' || event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End')) {
        event.preventDefault();
        const current = tabBtn.getAttribute('data-settings-tab') || 'profile';
        const idx = SETTINGS_TABS.indexOf(current);
        let nextIdx = idx >= 0 ? idx : 0;
        if (event.key === 'ArrowRight') nextIdx = (nextIdx + 1) % SETTINGS_TABS.length;
        else if (event.key === 'ArrowLeft') nextIdx = (nextIdx - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
        else if (event.key === 'Home') nextIdx = 0;
        else if (event.key === 'End') nextIdx = SETTINGS_TABS.length - 1;
        activateSettingsTab(SETTINGS_TABS[nextIdx], { focus: true });
      }
    });
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;

      const settingsTab = target.closest('[data-settings-tab]');
      if (settingsTab) {
        activateSettingsTab(settingsTab.getAttribute('data-settings-tab'));
        return;
      }

      const menu = document.getElementById('account-menu');
      if (menu && menu.open) {
        if (
          !target.closest('#account-menu') ||
          (target.closest('.qf-account-popover') &&
            target.closest('#settings-open, #share-weekly-recap-btn, #switch-account, #logout'))
        ) {
          menu.open = false;
        }
      }

      const integrationTile = target.closest('.qf-integration-tile[data-integration-target]');
      if (integrationTile) {
        toggleIntegrationTile(integrationTile);
        return;
      }

      const recapBtn = target.closest('#share-weekly-recap-btn');
      if (recapBtn) {
        void handleShareWeeklyRecap(recapBtn);
        return;
      }
      if (target.closest('#settings-open, #rail-settings')) {
        activateSettingsTab(getSavedSettingsTab());
        void loadPrivacySettings();
        void loadAlexaStatus();
        void loadEchoBriefingStatus();
        return;
      }
      if (target.closest('#privacy-save-btn')) {
        void savePrivacySettings();
        return;
      }
      if (target.closest('#alexa-pair-btn')) {
        void generateAlexaCode();
        return;
      }
      if (target.closest('#alexa-unlink-btn')) {
        void unlinkAlexa();
        return;
      }
      if (target.closest('#alexa-load-devices-btn')) {
        void saveAlexaOutbound(true);
        return;
      }
      if (target.closest('#alexa-outbound-save-btn')) {
        void saveAlexaOutbound(false);
        return;
      }
      if (target.closest('#alexa-test-speak-btn')) {
        void testAlexaSpeak();
        return;
      }
      if (target.closest('#alexa-test-briefing-btn')) {
        void testEchoBriefing();
        return;
      }
      if (target.closest('#siri-install-shortcut-btn')) {
        void installSiriShortcutOneTap();
        return;
      }
      if (target.closest('#siri-token-btn')) {
        void generateSiriToken();
        return;
      }
      if (target.closest('#siri-copy-token-btn')) {
        void copySiriToken();
      }
    });
    document.addEventListener('change', (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('#alexa-briefings-toggle')) {
        void saveEchoBriefingSettings();
        return;
      }
      if (
        target.closest('#alexa-announce-limits-toggle') ||
        target.closest('#alexa-announce-chime-toggle') ||
        target.closest('#alexa-device-select')
      ) {
        const bridgeUrlEl = document.getElementById('alexa-bridge-url');
        if (bridgeUrlEl && bridgeUrlEl.value.trim()) {
          void saveAlexaOutbound(false);
        }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
