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

  const INTEGRATION_PANEL_IDS = ['alexa-settings', 'siri-settings', 'connectors-settings', 'reminders-settings', 'location-settings'];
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
    if (willOpen && targetId === 'reminders-settings') {
      void loadNotificationSettings();
    }
    if (willOpen && targetId === 'location-settings') {
      void loadLocationSettingsUi();
    }
    if (willOpen && targetId === 'connectors-settings') {
      void loadConnectorsPanel();
    }
  }

  let connectorsCatalog = null;
  let connectorsMappings = [];
  let connectorsTrackers = [];
  let activeConnectorSourceId = 'apple-health';
  let lastConnectorToken = '';
  let lastConnectorSyncEndpoint = '';
  let lastConnectorImportEndpoint = '';

  function setConnectorsStatus(msg) {
    const el = document.getElementById('connectors-status');
    if (el) el.textContent = msg || '';
  }

  function buildConnectorSnippet(sourceId, syncEndpoint, importEndpoint, token) {
    const maskedToken = token || '<YOUR_TOKEN>';
    const today = new Date().toISOString().slice(0, 10);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    if (sourceId === 'apple-health') {
      return [
        '# Apple Health (iOS Shortcuts / Health Auto Export)',
        `POST ${importEndpoint || syncEndpoint}`,
        `Authorization: Bearer ${maskedToken}`,
        'Content-Type: application/json',
        '',
        JSON.stringify({
          source: 'apple-health',
          format: 'json',
          timeZone: tz,
          payload: JSON.stringify({
            samples: [
              { metricKey: 'step_count', onDate: today, value: 8500 },
              { metricKey: 'active_energy_burned', onDate: today, value: 480 }
            ]
          })
        }, null, 2)
      ].join('\n');
    }
    if (sourceId === 'health-connect') {
      return [
        '# Google Health Connect (Android App / Tasker / HTTP Shortcuts)',
        `POST ${syncEndpoint}`,
        `Authorization: Bearer ${maskedToken}`,
        'Content-Type: application/json',
        '',
        JSON.stringify({
          samples: [
            { source: 'health-connect', metricKey: 'step_count', onDate: today, value: 8500, timeZone: tz, retryKey: `health-connect:step_count:${today}` },
            { source: 'health-connect', metricKey: 'active_energy_burned', onDate: today, value: 480, timeZone: tz, retryKey: `health-connect:active_energy_burned:${today}` }
          ]
        }, null, 2)
      ].join('\n');
    }
    const sampleMetric = sourceId === 'ble-scale' ? 'weight' : 'reading_value';
    return [
      `# ${sourceId} webhook (ESP32 / Python / Home Hub)`,
      `curl -X POST "${syncEndpoint}" \\`,
      `  -H "Authorization: Bearer ${maskedToken}" \\`,
      '  -H "Content-Type: application/json" \\',
      `  -d '${JSON.stringify({ samples: [{ source: sourceId, metricKey: sampleMetric, onDate: today, value: 1, timeZone: tz, retryKey: `${sourceId}:${sampleMetric}:${today}` }] })}'`
    ].join('\n');
  }

  function renderConnectorsPanel() {
    const tabsEl = document.getElementById('connectors-source-tabs');
    const descEl = document.getElementById('connectors-source-desc');
    const listEl = document.getElementById('connectors-list');
    if (!tabsEl || !listEl || !connectorsCatalog) return;

    const sources = Array.isArray(connectorsCatalog.sources) ? connectorsCatalog.sources : [];
    if (!sources.some((s) => s.id === activeConnectorSourceId) && sources[0]) {
      activeConnectorSourceId = sources[0].id;
    }

    tabsEl.replaceChildren();
    for (const src of sources) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qf-conn-tab' + (src.id === activeConnectorSourceId ? ' is-active' : '');
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', src.id === activeConnectorSourceId ? 'true' : 'false');
      btn.dataset.connectorSource = src.id;
      const mappedCount = connectorsMappings.filter((m) => m.connector?.source === src.id && m.connector?.enabled).length;
      btn.textContent = mappedCount > 0 ? `${src.label} (${mappedCount})` : src.label;
      tabsEl.appendChild(btn);
    }

    const activeSrc = sources.find((s) => s.id === activeConnectorSourceId);
    if (!activeSrc) return;

    if (descEl) {
      descEl.textContent = activeSrc.description
        ? `${activeSrc.badge ? `[${activeSrc.badge}] ` : ''}${activeSrc.description}`
        : (activeSrc.badge || '');
    }

    // Build flat table::field target choices for numeric fields across user's tables
    const targetOptions = [];
    for (const tracker of connectorsTrackers) {
      const fields = Array.isArray(tracker.fields) ? tracker.fields : [];
      for (const f of fields) {
        if (f.name === tracker.timeField) continue;
        if (f.type === 'number' || f.type === 'percent' || f.type === 'currency') {
          targetOptions.push({
            value: `${tracker.name}::${f.name}`,
            label: `${tracker.name} → ${f.label || f.name}`
          });
        }
      }
    }

    listEl.replaceChildren();
    for (const metric of activeSrc.metrics || []) {
      const existing = connectorsMappings.find(
        (m) => m.connector?.source === activeSrc.id && m.connector?.metricKey === metric.key && m.connector?.enabled
      );
      const row = document.createElement('div');
      row.className = 'qf-conn-row' + (existing ? ' is-mapped' : '');

      const info = document.createElement('div');
      info.className = 'qf-conn-metric';
      const title = document.createElement('strong');
      title.textContent = metric.label;
      const meta = document.createElement('span');
      meta.className = 'hint';
      meta.textContent = `${metric.key}${metric.unit ? ` · ${metric.unit}` : ''}`;
      info.append(title, meta);

      const controls = document.createElement('div');
      controls.className = 'qf-conn-controls';

      const select = document.createElement('select');
      select.className = 'qf-conn-select';
      select.setAttribute('aria-label', `Map ${metric.label} to table field`);
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = 'Not connected';
      select.appendChild(noneOpt);
      for (const opt of targetOptions) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        if (existing && `${existing.table}::${existing.connector.field}` === opt.value) {
          o.selected = true;
        }
        select.appendChild(o);
      }

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'quiet';
      saveBtn.textContent = existing ? 'Update' : 'Map';
      saveBtn.addEventListener('click', () => {
        void saveConnectorMetricMapping(activeSrc.id, metric, select.value, existing || null);
      });

      controls.append(select, saveBtn);
      row.append(info, controls);
      listEl.appendChild(row);
    }

    const tokenBox = document.getElementById('connectors-token-box');
    const snippetEl = document.getElementById('connectors-token-snippet');
    if (tokenBox && !tokenBox.hidden && snippetEl && lastConnectorToken) {
      snippetEl.textContent = buildConnectorSnippet(
        activeConnectorSourceId,
        lastConnectorSyncEndpoint,
        lastConnectorImportEndpoint,
        lastConnectorToken
      );
    }
  }

  async function loadConnectorsPanel() {
    setConnectorsStatus('Loading connected sources…');
    try {
      const [catRes, mapRes, trkRes] = await Promise.all([
        fetch('/api/v1/connectors/catalog', { credentials: 'same-origin' }),
        fetch('/api/v1/connectors/mappings', { credentials: 'same-origin' }),
        fetch('/api/trackers', { credentials: 'same-origin' })
      ]);
      if (catRes.ok) connectorsCatalog = await catRes.json();
      if (mapRes.ok) {
        const m = await mapRes.json();
        connectorsMappings = Array.isArray(m?.mappings) ? m.mappings : [];
      }
      if (trkRes.ok) {
        const t = await trkRes.json();
        connectorsTrackers = Array.isArray(t?.trackers) ? t.trackers : [];
      }
      renderConnectorsPanel();
      setConnectorsStatus('');
    } catch {
      setConnectorsStatus('Unable to load connectors right now.');
    }
  }

  async function saveConnectorMetricMapping(sourceId, metric, targetValue, existing) {
    setConnectorsStatus('Saving mapping…');
    try {
      if (existing && (!targetValue || `${existing.table}::${existing.connector.field}` !== targetValue)) {
        await fetch('/api/v1/connectors/mappings', {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            table: existing.table,
            source: existing.connector.source,
            metricKey: existing.connector.metricKey,
            field: existing.connector.field
          })
        });
      }
      if (targetValue) {
        const [table, field] = targetValue.split('::');
        const res = await fetch('/api/v1/connectors/mappings', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            table,
            connector: {
              source: sourceId,
              metricKey: metric.key,
              field,
              aggregate: metric.aggregate || 'latest',
              enabled: true
            }
          })
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || 'Could not save mapping.');
        setConnectorsStatus(`Mapped ${metric.label} → ${table}.${field}.`);
      } else {
        setConnectorsStatus(`Disconnected ${metric.label}.`);
      }
      await loadConnectorsPanel();
    } catch (err) {
      setConnectorsStatus(err instanceof Error ? err.message : 'Unable to update mapping.');
    }
  }

  async function syncConnectorsNow() {
    setConnectorsStatus('Checking device health bridge…');
    try {
      const nativeBridge = globalThis.VantageNative;
      if (nativeBridge && typeof nativeBridge.syncDeviceConnectors === 'function') {
        const out = await nativeBridge.syncDeviceConnectors(7, activeConnectorSourceId);
        if (out && out.supported) {
          setConnectorsStatus(
            `Synced ${out.synced || 0} new, updated ${out.updated || 0} records from device.`
          );
          globalThis.dispatchEvent(new CustomEvent('vantage:data-changed'));
          return;
        }
      }
      setConnectorsStatus(
        'Native HealthKit / Health Connect sync runs inside the Vantage iOS or Android app. On web, click “Get Sync Token” (for iOS Shortcuts, Android Tasker/Health Sync, or ESP32) or “Import Health JSON/CSV”.'
      );
    } catch (err) {
      setConnectorsStatus(err instanceof Error ? err.message : 'Sync failed.');
    }
  }

  async function generateConnectorToken() {
    setConnectorsStatus('Generating device sync token…');
    try {
      const res = await fetch('/api/v1/connectors/token', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.token) throw new Error(data.error || 'Unable to generate sync token.');
      lastConnectorToken = String(data.token);
      const cleanOrigin = String(data.origin || globalThis.location.origin).replace(/\/+$/, '');
      globalThis.__lastConnectorSetupKey = String(data.setupKey || `${cleanOrigin}|${lastConnectorToken}`);
      lastConnectorSyncEndpoint = String(data.syncEndpoint || `${cleanOrigin}/api/v1/connectors/sync`);
      lastConnectorImportEndpoint = String(data.importEndpoint || `${globalThis.location.origin}/api/v1/connectors/import-health`);
      const box = document.getElementById('connectors-token-box');
      const metaEl = document.getElementById('connectors-token-meta');
      const snippetEl = document.getElementById('connectors-token-snippet');
      if (metaEl) {
        metaEl.textContent = `Token active (${data.expiresDays || 30} days): ${lastConnectorToken.slice(0, 10)}… — keep it private.`;
      }
      if (snippetEl) {
        snippetEl.textContent = buildConnectorSnippet(
          activeConnectorSourceId,
          lastConnectorSyncEndpoint,
          lastConnectorImportEndpoint,
          lastConnectorToken
        );
      }
      if (box) box.hidden = false;
      setConnectorsStatus('Device sync token ready — map at least one metric above before sending data.');
    } catch (err) {
      setConnectorsStatus(err instanceof Error ? err.message : 'Unable to generate token.');
    }
  }

  async function generateAdapterPairCode() {
    setConnectorsStatus('Generating 6-digit adapter pairing code…');
    try {
      const res = await fetch('/api/v1/devices/pair-code', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.code) throw new Error(data.error || 'Unable to generate pairing code.');
      const box = document.getElementById('connectors-token-box');
      const metaEl = document.getElementById('connectors-token-meta');
      const snippetEl = document.getElementById('connectors-token-snippet');
      if (metaEl) {
        metaEl.textContent = `One-time 6-digit pairing code (expires in ${Math.round((data.expiresInSeconds || 600) / 60)} min):`;
      }
      if (snippetEl) {
        snippetEl.textContent = `/pair ${data.code}`;
      }
      if (box) box.hidden = false;
      setConnectorsStatus(`Pairing code ${data.spacedCode || data.code} ready — send "/pair ${data.code}" in your messaging adapter.`);
    } catch (err) {
      setConnectorsStatus(err instanceof Error ? err.message : 'Unable to generate pairing code.');
    }
  }

  async function installAppleHealthShortcutOneTap() {
    setConnectorsStatus('Preparing your Apple Health + GPS Auto-Sync Shortcut…');
    const siriStatus = document.getElementById('siri-status');
    try {
      if (!lastConnectorToken || !globalThis.__lastConnectorSetupKey) {
        await generateConnectorToken();
      }
      if (!lastConnectorToken) return;
      const setupKey =
        globalThis.__lastConnectorSetupKey ||
        `${String(globalThis.location.origin).replace(/\/+$/, '')}|${lastConnectorToken}`;
      try {
        await globalThis.navigator.clipboard.writeText(setupKey);
      } catch {
        // User can tap Copy token inside the panel
      }
      const msg =
        '1-Tap Setup Key copied! Opening Apple Shortcuts — just tap Paste → Add Shortcut, then tap "Vantage Health Sync" once in Shortcuts to grant Apple Health & Location permissions!';
      setConnectorsStatus(msg);
      if (siriStatus) siriStatus.textContent = msg;
      globalThis.location.assign('/Vantage-Health-Sync.shortcut');
    } catch (err) {
      setConnectorsStatus(err instanceof Error ? err.message : 'Unable to open Apple Health Shortcut.');
    }
  }

  async function importHealthExportFile(file) {
    if (!file) return;
    setConnectorsStatus(`Importing ${file.name}…`);
    try {
      const text = await file.text();
      const isCsv = /\.csv$/i.test(file.name) || (!text.trim().startsWith('{') && !text.trim().startsWith('['));
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const res = await fetch('/api/v1/connectors/import-health', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: activeConnectorSourceId,
          format: isCsv ? 'csv' : 'json',
          payload: text,
          timeZone: tz
        })
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || 'Import failed.');
      setConnectorsStatus(
        `Imported ${out.synced || 0} new, ${out.updated || 0} updated (${out.skipped || 0} unmapped skipped) from ${out.parsedSamples || 0} samples.`
      );
      globalThis.dispatchEvent(new CustomEvent('vantage:data-changed'));
    } catch (err) {
      setConnectorsStatus(err instanceof Error ? err.message : 'Unable to import file.');
    }
  }

  let activeTargetProposal = null;

  function setTargetAlignStatus(message, isError) {
    const el = document.getElementById('target-align-status');
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('qf-status-error', Boolean(isError));
  }

  async function refreshTargetAlignStatus() {
    const badgeEl = document.getElementById('target-align-badge');
    const driftEl = document.getElementById('target-align-drift');
    if (!badgeEl && !driftEl) return;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const res = await fetch(`/api/v1/targets/status?zone=${encodeURIComponent(tz)}`, {
        credentials: 'same-origin'
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data) return;

      if (badgeEl) {
        const count = Number(data.activeGoalCount || 0);
        badgeEl.textContent = `${count} active target${count === 1 ? '' : 's'}`;
        badgeEl.hidden = false;
      }
      if (driftEl) {
        driftEl.replaceChildren();
        const signals = Array.isArray(data.driftSignals) ? data.driftSignals : [];
        if (signals.length > 0) {
          for (const sig of signals.slice(0, 4)) {
            const li = document.createElement('li');
            li.textContent = `Measured baseline shift: ${sig}`;
            driftEl.appendChild(li);
          }
          driftEl.hidden = false;
        } else {
          driftEl.hidden = true;
        }
      }
    } catch {
      /* optional status enrichment */
    }
  }

  function renderTargetAlignmentProposal(proposal) {
    const wrap = document.getElementById('target-align-proposal');
    if (!wrap) return;
    wrap.replaceChildren();
    if (!proposal) {
      wrap.hidden = true;
      return;
    }

    const title = document.createElement('h4');
    title.className = 'qf-target-proposal-title';
    title.textContent = proposal.headline || 'Target alignment review';
    wrap.appendChild(title);

    if (proposal.diagnosis) {
      const diag = document.createElement('p');
      diag.className = 'qf-target-proposal-diag';
      diag.textContent = proposal.diagnosis;
      wrap.appendChild(diag);
    }

    const list = document.createElement('div');
    list.className = 'qf-target-change-list';

    if (proposal.proposedGoalText != null || proposal.proposedActivity != null) {
      const row = document.createElement('label');
      row.className = 'qf-target-change-item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.id = 'target-align-apply-profile';
      const body = document.createElement('div');
      body.className = 'qf-target-change-body';
      const head = document.createElement('strong');
      head.textContent = 'Profile objective & activity parameter';
      body.appendChild(head);
      if (proposal.proposedGoalText != null) {
        const diff = document.createElement('span');
        diff.textContent = `${proposal.currentGoalText || 'Not set'} → `;
        const strong = document.createElement('span');
        strong.className = 'qf-target-diff-arrow';
        strong.textContent = proposal.proposedGoalText;
        diff.appendChild(strong);
        body.appendChild(diff);
      }
      if (proposal.proposedActivity != null) {
        const act = document.createElement('span');
        act.textContent = `Activity multiplier: ${proposal.currentActivity ?? '—'} → `;
        const strong = document.createElement('span');
        strong.className = 'qf-target-diff-arrow';
        strong.textContent = String(proposal.proposedActivity);
        act.appendChild(strong);
        body.appendChild(act);
      }
      row.append(cb, body);
      list.appendChild(row);
    }

    const changes = Array.isArray(proposal.changes) ? proposal.changes : [];
    for (const ch of changes) {
      const row = document.createElement('label');
      row.className = 'qf-target-change-item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.setAttribute('data-align-change-id', ch.id);

      const body = document.createElement('div');
      body.className = 'qf-target-change-body';
      const head = document.createElement('strong');
      head.textContent = `${ch.tableName} · ${ch.label}`;
      const diff = document.createElement('span');
      diff.textContent = `${ch.currentDisplay} → `;
      const nextSpan = document.createElement('span');
      nextSpan.className = 'qf-target-diff-arrow';
      nextSpan.textContent = ch.proposedDisplay;
      diff.appendChild(nextSpan);

      const reason = document.createElement('span');
      reason.className = 'qf-target-reason';
      reason.textContent = ch.reason;

      body.append(head, diff, reason);
      row.append(cb, body);
      list.appendChild(row);
    }

    if (list.childNodes.length > 0) {
      wrap.appendChild(list);
    } else {
      const ok = document.createElement('p');
      ok.className = 'hint';
      ok.textContent = 'All active targets are already consistent with your latest trends.';
      wrap.appendChild(ok);
    }

    if (proposal.keptSummary) {
      const kept = document.createElement('p');
      kept.className = 'hint';
      kept.textContent = `Kept unchanged: ${proposal.keptSummary}`;
      wrap.appendChild(kept);
    }

    const actions = document.createElement('div');
    actions.className = 'qf-target-actions';
    if (changes.length > 0 || proposal.proposedGoalText != null || proposal.proposedActivity != null) {
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.id = 'target-align-apply-btn';
      applyBtn.textContent = 'Approve & apply selected';
      actions.appendChild(applyBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.id = 'target-align-dismiss-btn';
    dismissBtn.className = 'quiet';
    dismissBtn.textContent = 'Dismiss';
    actions.appendChild(dismissBtn);
    wrap.appendChild(actions);

    wrap.hidden = false;
  }

  async function evaluateWorkspaceTargetsUi() {
    const evalBtn = document.getElementById('target-align-eval-btn');
    const objInput = document.getElementById('target-align-objective');
    const objective = objInput ? objInput.value.trim() : '';
    if (evalBtn) evalBtn.disabled = true;
    setTargetAlignStatus('Evaluating targets and rolling trends with high-reasoning model…', false);
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const res = await fetch('/api/v1/targets/evaluate', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(objective ? { objective } : {}),
          zone: tz
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Target evaluation failed.');
      activeTargetProposal = data.proposal || null;
      renderTargetAlignmentProposal(activeTargetProposal);
      setTargetAlignStatus(
        activeTargetProposal?.model ? `Evaluated using ${activeTargetProposal.model}. Review proposed adjustments below.` : 'Evaluation complete.',
        false
      );
    } catch (err) {
      setTargetAlignStatus(err instanceof Error ? err.message : 'Unable to evaluate targets.', true);
    } finally {
      if (evalBtn) evalBtn.disabled = false;
    }
  }

  async function applyTargetAlignmentUi() {
    if (!activeTargetProposal) return;
    const applyBtn = document.getElementById('target-align-apply-btn');
    if (applyBtn) applyBtn.disabled = true;
    try {
      const checkedBoxes = document.querySelectorAll('#target-align-proposal input[data-align-change-id]:checked');
      const selectedIds = Array.from(checkedBoxes).map(el => el.getAttribute('data-align-change-id')).filter(Boolean);
      const profileCb = document.getElementById('target-align-apply-profile');
      const applyProfileChanges = profileCb ? profileCb.checked : true;

      const res = await fetch('/api/v1/targets/apply', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          proposalId: activeTargetProposal.proposalId,
          selectedIds,
          applyProfileChanges
        })
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || 'Could not apply target alignment.');
      activeTargetProposal = null;
      renderTargetAlignmentProposal(null);
      const auditSuffix = out.loggedDecisionRow ? ' Recorded before/after entry in your decision table.' : '';
      setTargetAlignStatus(
        `Applied ${out.appliedCount || 0} parameter update(s)${out.profileUpdated ? ' and updated profile objective' : ''}.${auditSuffix}`,
        false
      );
      void refreshTargetAlignStatus();
      globalThis.dispatchEvent(new CustomEvent('vantage:data-changed'));
    } catch (err) {
      setTargetAlignStatus(err instanceof Error ? err.message : 'Could not apply alignment.', true);
      if (applyBtn) applyBtn.disabled = false;
    }
  }

  function init() {
    initPhotoToLog();
    activateSettingsTab(getSavedSettingsTab());
    void refreshFocusStrip();
    void refreshTargetAlignStatus();
    globalThis.addEventListener('vantage:data-changed', () => {
      void refreshFocusStrip();
      void refreshTargetAlignStatus();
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
        return;
      }
      const connTab = target.closest('.qf-conn-tab[data-connector-source]');
      if (connTab) {
        activeConnectorSourceId = connTab.getAttribute('data-connector-source') || 'apple-health';
        renderConnectorsPanel();
        return;
      }
      if (target.closest('#connectors-apple-shortcut-btn, #apple-health-shortcut-btn')) {
        void installAppleHealthShortcutOneTap();
        return;
      }
      if (target.closest('#connectors-sync-btn')) {
        void syncConnectorsNow();
        return;
      }
      if (target.closest('#connectors-token-btn')) {
        void generateConnectorToken();
        return;
      }
      if (target.closest('#connectors-pair-code-btn')) {
        void generateAdapterPairCode();
        return;
      }
      const alignPresetBtn = target.closest('[data-align-preset]');
      if (alignPresetBtn) {
        const inp = document.getElementById('target-align-objective');
        if (inp) {
          inp.value = alignPresetBtn.getAttribute('data-align-preset') || '';
          inp.focus();
        }
        return;
      }
      if (target.closest('#target-align-eval-btn')) {
        void evaluateWorkspaceTargetsUi();
        return;
      }
      if (target.closest('#target-align-apply-btn')) {
        void applyTargetAlignmentUi();
        return;
      }
      if (target.closest('#target-align-dismiss-btn')) {
        activeTargetProposal = null;
        renderTargetAlignmentProposal(null);
        setTargetAlignStatus('', false);
        return;
      }
      if (target.closest('#rail-settings, #settings-open')) {
        void refreshTargetAlignStatus();
      }
      if (target.closest('#connectors-health-file-btn')) {
        const inp = document.getElementById('connectors-health-file-input');
        if (inp) inp.click();
        return;
      }
      if (target.closest('#connectors-copy-token-btn') && lastConnectorToken) {
        void globalThis.navigator.clipboard?.writeText(lastConnectorToken).then(() => {
          setConnectorsStatus('Sync token copied to clipboard.');
        });
        return;
      }
      if (target.closest('#connectors-copy-snippet-btn')) {
        const snippetEl = document.getElementById('connectors-token-snippet');
        if (snippetEl && snippetEl.textContent) {
          void globalThis.navigator.clipboard?.writeText(snippetEl.textContent).then(() => {
            setConnectorsStatus('Setup snippet copied to clipboard.');
          });
        }
      }
      if (target.closest('#notif-save-prefs-btn')) {
        void saveNotificationPrefsUi();
        return;
      }
      if (target.closest('#notif-preview-sync-btn')) {
        void sendSyncPreviewFromUi();
        return;
      }
      if (target.closest('#notif-browser-perm-btn')) {
        void requestBrowserNotifPermission();
        return;
      }
      if (target.closest('#rem-add-btn')) {
        void addReminderFromUi();
        return;
      }
      if (target.closest('#loc-update-gps-btn')) {
        void updateWebBrowserGpsUi();
        return;
      }
      if (target.closest('#loc-rel-add-btn')) {
        void addLocationRelationshipUi();
        return;
      }
      const locRevokeBtn = target.closest('[data-loc-revoke-id]');
      if (locRevokeBtn) {
        const rid = locRevokeBtn.getAttribute('data-loc-revoke-id');
        if (rid) void revokeLocationRelationshipUi(rid);
        return;
      }
      const remActionBtn = target.closest('[data-rem-action]');
      if (remActionBtn) {
        const act = remActionBtn.getAttribute('data-rem-action');
        const id = remActionBtn.getAttribute('data-rem-id');
        if (act && id) void handleReminderItemAction(act, id, remActionBtn.getAttribute('data-rem-enabled') === 'true');
        return;
      }
      const toastBtn = target.closest('[data-web-outbox-action]');
      if (toastBtn) {
        const act = toastBtn.getAttribute('data-web-outbox-action');
        const id = toastBtn.getAttribute('data-web-outbox-id');
        const logPrompt = toastBtn.getAttribute('data-web-outbox-log') || '';
        if (act && id) void handleWebOutboxAction(id, act, logPrompt);
        return;
      }
    });
    document.addEventListener('change', (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.id === 'connectors-health-file-input' && target.files && target.files[0]) {
        const file = target.files[0];
        target.value = '';
        void importHealthExportFile(file);
        return;
      }
      if (target.closest('#alexa-briefings-toggle')) {
        void saveEchoBriefingSettings();
        return;
      }
      if (
        target.closest('#rem-new-days')
      ) {
        syncWebReminderModeFields();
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

  const shownWebOutboxIds = new Set();
  let editingWebReminderId = '';

  function setRemindersStatus(msg) {
    const el = document.getElementById('reminders-status');
    if (el) el.textContent = msg || '';
  }

  function formatUiTime12(hhmm) {
    const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return hhmm || '';
    const h = Number.parseInt(m[1], 10);
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${m[2]} ${suffix}`;
  }

  function syncWebReminderModeFields() {
    const mode = document.getElementById('rem-new-days')?.value || 'daily';
    const setVis = (id, vis) => {
      const el = document.getElementById(id);
      if (el) el.hidden = !vis;
    };
    setVis('rem-new-custom-days', mode === 'custom_days');
    setVis('rem-new-repeat-mins', mode === 'intraday');
    setVis('rem-new-window-end', mode === 'intraday');
    setVis('rem-new-interval', mode === 'every_n_days' || mode === 'monthly');
    setVis('rem-new-monthdays', mode === 'monthly');
    setVis('rem-new-yearly', mode === 'yearly');
    setVis('rem-new-once', mode === 'once');
    setVis('rem-new-extra-times', mode !== 'intraday');
    setVis('rem-new-lead', mode === 'monthly' || mode === 'yearly' || mode === 'once');
  }

  function inferWebModeFromReminder(r) {
    if (!r) return 'daily';
    if (r.repeatEveryMinutes && Number(r.repeatEveryMinutes) >= 5) return 'intraday';
    const k = String(r.recurrenceKind || '').toLowerCase();
    if (k === 'once' || r.onceDate) return 'once';
    if (k === 'yearly') return 'yearly';
    if (k === 'monthly') return 'monthly';
    if (k === 'daily' && Number(r.intervalCount || 1) > 1) return 'every_n_days';
    const d = Array.isArray(r.daysOfWeek) ? r.daysOfWeek.slice().sort().join(',') : '0,1,2,3,4,5,6';
    if (d === '0,1,2,3,4,5,6') return 'daily';
    if (d === '1,2,3,4,5') return 'weekdays';
    if (d === '0,6') return 'weekends';
    return 'custom_days';
  }

  function renderRemindersList(reminders) {
    const listEl = document.getElementById('reminders-list');
    const badgeEl = document.getElementById('reminders-tile-badge');
    if (badgeEl) {
      const activeCount = Array.isArray(reminders) ? reminders.filter((r) => r.enabled).length : 0;
      badgeEl.textContent = activeCount > 0 ? `${activeCount} active` : 'Alerts';
    }
    if (!listEl) return;
    listEl.textContent = '';
    if (!Array.isArray(reminders) || reminders.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'No scheduled reminders yet. Add one above or ask in chat.';
      listEl.appendChild(empty);
      return;
    }
    for (const r of reminders) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--line,#e5e7eb);border-radius:10px;margin-bottom:6px;flex-wrap:wrap;';
      const info = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = r.title;
      if (!r.enabled) title.style.opacity = '0.55';
      const meta = document.createElement('div');
      meta.className = 'hint';
      meta.style.margin = '2px 0 0';
      const schedTxt = r.scheduleSummary || formatUiTime12(r.timeOfDay);
      const nextTxt = r.enabled && r.nextFireDisplay ? ` · Next: ${r.nextFireDisplay}` : '';
      const logTxt = r.logPrompt ? ` · 1-tap log: ${r.logPrompt}` : '';
      meta.textContent = r.enabled ? `${schedTxt}${nextTxt}${logTxt}` : `Paused (${schedTxt})`;
      info.appendChild(title);
      info.appendChild(meta);

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:6px;align-items:center;';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'quiet';
      editBtn.textContent = 'Edit';
      editBtn.setAttribute('data-rem-action', 'edit');
      editBtn.setAttribute('data-rem-id', r.id);

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'quiet';
      testBtn.textContent = 'Test';
      testBtn.setAttribute('data-rem-action', 'test');
      testBtn.setAttribute('data-rem-id', r.id);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'quiet';
      toggleBtn.textContent = r.enabled ? 'Pause' : 'Resume';
      toggleBtn.setAttribute('data-rem-action', 'toggle');
      toggleBtn.setAttribute('data-rem-id', r.id);
      toggleBtn.setAttribute('data-rem-enabled', String(Boolean(r.enabled)));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'quiet';
      delBtn.textContent = 'Remove';
      delBtn.setAttribute('data-rem-action', 'delete');
      delBtn.setAttribute('data-rem-id', r.id);

      actions.appendChild(editBtn);
      actions.appendChild(testBtn);
      actions.appendChild(toggleBtn);
      actions.appendChild(delBtn);
      row.appendChild(info);
      row.appendChild(actions);
      listEl.appendChild(row);
    }
  }

  function renderWebOutboxBanner(items) {
    if (!Array.isArray(items) || !items.length) return;
    let host = document.getElementById('vantage-web-outbox-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'vantage-web-outbox-host';
      host.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:9999;display:flex;flex-direction:column;gap:8px;max-width:340px;';
      document.body.appendChild(host);
    }
    for (const item of items) {
      if (!item || !item.id || document.getElementById(`web-outbox-${item.id}`)) continue;
      const card = document.createElement('div');
      card.id = `web-outbox-${item.id}`;
      card.style.cssText = 'background:var(--surface,#1f2937);color:var(--ink,#f9fafb);border:1px solid var(--line,#374151);border-radius:12px;padding:12px 14px;box-shadow:0 10px 26px rgba(0,0,0,0.28);';
      const head = document.createElement('div');
      head.style.cssText = 'font-weight:600;margin-bottom:4px;';
      head.textContent = `${item.scheduledFor ? formatUiTime12(item.scheduledFor) + ' · ' : ''}${item.title}`;
      card.appendChild(head);
      if (item.body && item.body !== item.title) {
        const body = document.createElement('div');
        body.style.cssText = 'font-size:0.86rem;opacity:0.88;margin-bottom:8px;';
        body.textContent = item.body;
        card.appendChild(body);
      }
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;';
      if (item.logPrompt) {
        const logBtn = document.createElement('button');
        logBtn.type = 'button';
        logBtn.textContent = 'Done & Log';
        logBtn.setAttribute('data-web-outbox-action', 'log');
        logBtn.setAttribute('data-web-outbox-id', item.id);
        logBtn.setAttribute('data-web-outbox-log', item.logPrompt);
        row.appendChild(logBtn);
      }
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'quiet';
      doneBtn.textContent = 'Done';
      doneBtn.setAttribute('data-web-outbox-action', 'done');
      doneBtn.setAttribute('data-web-outbox-id', item.id);
      const snzBtn = document.createElement('button');
      snzBtn.type = 'button';
      snzBtn.className = 'quiet';
      snzBtn.textContent = 'Snooze 30m';
      snzBtn.setAttribute('data-web-outbox-action', 'snooze');
      snzBtn.setAttribute('data-web-outbox-id', item.id);
      row.appendChild(doneBtn);
      row.appendChild(snzBtn);
      card.appendChild(row);
      host.appendChild(card);

      if (!shownWebOutboxIds.has(item.id)) {
        shownWebOutboxIds.add(item.id);
        if ('Notification' in globalThis && globalThis.Notification.permission === 'granted') {
          try {
            new globalThis.Notification(`Vantage Reminder${item.scheduledFor ? ' · ' + formatUiTime12(item.scheduledFor) : ''}`, {
              body: item.title
            });
          } catch {
            // Browser notification unavailable
          }
        }
      }
    }
  }

  async function handleWebOutboxAction(id, act, logPrompt) {
    const serverAction = act === 'snooze' ? 'snooze' : 'done';
    try {
      await fetch('/api/v1/notifications/outbox/action', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, action: serverAction, minutes: 30 })
      });
      const card = document.getElementById(`web-outbox-${id}`);
      if (card) card.remove();
      if (act === 'log' && logPrompt) {
        const chatInput = document.querySelector('#chat-input, textarea[name="message"]');
        const chatForm = chatInput && chatInput.closest('form');
        if (chatInput && chatForm) {
          chatInput.value = logPrompt;
          chatForm.requestSubmit();
        }
      }
    } catch {
      // Ignore transient error
    }
  }

  let availableNotifTables = [];

  function renderNotifSyncTablesList(tables, syncTables) {
    const wrap = document.getElementById('notif-sync-tables-wrap');
    const list = document.getElementById('notif-sync-tables-list');
    availableNotifTables = Array.isArray(tables) ? tables : [];
    if (!wrap || !list) return;
    if (!availableNotifTables.length) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    list.textContent = '';
    const allActive = !Array.isArray(syncTables);
    for (const tbl of availableNotifTables) {
      const checked = allActive || syncTables.some((n) => String(n).toLowerCase() === String(tbl).toLowerCase());
      const lbl = document.createElement('label');
      lbl.className = 'memory-learn';
      const inp = document.createElement('input');
      inp.type = 'checkbox';
      inp.checked = checked;
      inp.setAttribute('data-notif-sync-table', tbl);
      lbl.appendChild(inp);
      lbl.appendChild(document.createTextNode(` ${tbl}`));
      list.appendChild(lbl);
    }
  }

  async function loadNotificationSettings() {
    try {
      const res = await fetch('/api/v1/notifications/settings', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      const prefs = data.preferences || {};
      const chs = Array.isArray(prefs.preferredChannels) ? prefs.preferredChannels : [];
      const ev = prefs.notifyEvents || {};
      const msgEl = document.getElementById('notif-ch-messaging');
      const voiceEl = document.getElementById('notif-ch-voice');
      const webEl = document.getElementById('notif-ch-web');
      const evRemEl = document.getElementById('notif-ev-reminders');
      const evSyncEl = document.getElementById('notif-ev-sync');
      const evGoalsEl = document.getElementById('notif-ev-goals');
      const evWebEl = document.getElementById('notif-ev-web');
      if (msgEl) msgEl.checked = chs.includes('messaging');
      if (voiceEl) voiceEl.checked = chs.includes('voice');
      if (webEl) webEl.checked = chs.includes('web');
      if (evRemEl) evRemEl.checked = ev.reminders !== false;
      if (evSyncEl) evSyncEl.checked = ev.systemSync !== false;
      if (evGoalsEl) evGoalsEl.checked = ev.goalAlerts !== false;
      if (evWebEl) evWebEl.checked = Boolean(ev.webEntries);
      renderNotifSyncTablesList(data.availableTables || [], prefs.syncTables ?? null);
      renderRemindersList(data.reminders || []);
      renderWebOutboxBanner(data.pendingWebOutbox || []);
    } catch {
      // Ignore unauthenticated/offline
    }
  }

  async function saveNotificationPrefsUi() {
    const channels = [];
    if (document.getElementById('notif-ch-messaging')?.checked) channels.push('messaging');
    if (document.getElementById('notif-ch-voice')?.checked) channels.push('voice');
    if (document.getElementById('notif-ch-web')?.checked) channels.push('web');
    if (!channels.length) {
      setRemindersStatus('Select at least one notification mode.');
      return;
    }
    const notifyEvents = {
      reminders: Boolean(document.getElementById('notif-ev-reminders')?.checked),
      systemSync: Boolean(document.getElementById('notif-ev-sync')?.checked),
      goalAlerts: Boolean(document.getElementById('notif-ev-goals')?.checked),
      webEntries: Boolean(document.getElementById('notif-ev-web')?.checked)
    };
    let syncTables = null;
    if (availableNotifTables.length > 0) {
      const boxes = [...document.querySelectorAll('input[data-notif-sync-table]')];
      const ticked = boxes
        .filter((b) => b instanceof HTMLInputElement && b.checked)
        .map((b) => b.getAttribute('data-notif-sync-table') || '')
        .filter(Boolean);
      syncTables = ticked.length >= availableNotifTables.length ? null : ticked;
    }
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
    try {
      const res = await fetch('/api/v1/notifications/preferences', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          preferredChannels: channels,
          notifyEvents,
          syncTables,
          timeZone: localZone
        })
      });
      if (!res.ok) throw new Error('Unable to save notification preferences.');
      setRemindersStatus('Notification channels, events & table selection saved.');
    } catch (err) {
      setRemindersStatus(err instanceof Error ? err.message : 'Unable to save.');
    }
  }

  async function sendSyncPreviewFromUi() {
    const ticked = [...document.querySelectorAll('input[data-notif-sync-table]')]
      .filter((b) => b instanceof HTMLInputElement && b.checked)
      .map((b) => b.getAttribute('data-notif-sync-table') || '')
      .filter(Boolean);
    const chosenTable = ticked[0] || availableNotifTables[0] || '';
    setRemindersStatus('Sending visual sync summary card to your preferred channel…');
    try {
      const res = await fetch('/api/v1/notifications/sync-preview', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chosenTable ? { table: chosenTable } : {})
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not send preview card.');
      setRemindersStatus(
        data.sent
          ? `Sent visual summary card for "${data.tableName || chosenTable || 'latest entry'}"!`
          : 'No stored rows found yet to preview.'
      );
    } catch (err) {
      setRemindersStatus(err instanceof Error ? err.message : 'Preview failed.');
    }
  }

  async function requestBrowserNotifPermission() {
    if (!('Notification' in globalThis)) {
      setRemindersStatus('Browser notifications are not supported in this browser.');
      return;
    }
    const perm = await globalThis.Notification.requestPermission();
    if (perm === 'granted') {
      const webEl = document.getElementById('notif-ch-web');
      if (webEl) webEl.checked = true;
      setRemindersStatus('Browser notifications enabled.');
    } else {
      setRemindersStatus('Browser notification permission was not granted.');
    }
  }

  async function addReminderFromUi() {
    const titleEl = document.getElementById('rem-new-title');
    const timeEl = document.getElementById('rem-new-time');
    const daysEl = document.getElementById('rem-new-days');
    const logEl = document.getElementById('rem-new-log');
    const addBtn = document.getElementById('rem-add-btn');
    const title = titleEl ? titleEl.value.trim() : '';
    const timeOfDay = timeEl ? timeEl.value.trim() : '';
    const mode = daysEl ? daysEl.value : 'daily';
    if (!title || !timeOfDay) {
      setRemindersStatus('Enter a reminder label and time.');
      return;
    }
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
    try {
      const extraTimesRaw = document.getElementById('rem-new-extra-times')?.value?.trim() || '';
      const nagVal = Number(document.getElementById('rem-new-nag')?.value || '0');
      const untilVal = document.getElementById('rem-new-until')?.value?.trim() || '';
      const leadRaw = document.getElementById('rem-new-lead')?.value?.trim() || '';

      const payload = {
        title,
        timeOfDay,
        timeZone: localZone,
        logPrompt: logEl && logEl.value.trim() ? logEl.value.trim() : null,
        repeatEveryMinutes: null,
        windowEndTime: null,
        onceDate: null,
        yearlyMonthDay: null,
        monthDays: [],
        leadDays: leadRaw ? leadRaw.split(',').map((n) => Number.parseInt(n, 10)).filter((n) => n > 0) : [],
        untilDate: untilVal || null,
        nagEveryMinutes: nagVal >= 5 ? nagVal : null,
        nagMaxRetries: nagVal >= 60 ? 2 : nagVal >= 5 ? 3 : 0,
        timesOfDay:
          mode !== 'intraday' && extraTimesRaw
            ? [timeOfDay, ...extraTimesRaw.split(',').map((s) => s.trim()).filter(Boolean)]
            : [timeOfDay]
      };

      if (mode === 'daily') {
        payload.recurrenceKind = 'daily';
        payload.intervalCount = 1;
        payload.daysOfWeek = 'daily';
      } else if (mode === 'weekdays' || mode === 'weekends') {
        payload.recurrenceKind = 'weekly';
        payload.intervalCount = 1;
        payload.daysOfWeek = mode;
      } else if (mode === 'custom_days') {
        payload.recurrenceKind = 'weekly';
        payload.intervalCount = 1;
        payload.daysOfWeek = document.getElementById('rem-new-custom-days')?.value?.trim() || 'weekdays';
      } else if (mode === 'intraday') {
        payload.recurrenceKind = 'weekly';
        payload.intervalCount = 1;
        payload.daysOfWeek = 'daily';
        payload.repeatEveryMinutes = Number(document.getElementById('rem-new-repeat-mins')?.value || '120') || 120;
        payload.windowEndTime = document.getElementById('rem-new-window-end')?.value?.trim() || '21:00';
      } else if (mode === 'every_n_days') {
        payload.recurrenceKind = 'daily';
        payload.intervalCount = Math.max(2, Number(document.getElementById('rem-new-interval')?.value || '2') || 2);
      } else if (mode === 'monthly') {
        payload.recurrenceKind = 'monthly';
        payload.intervalCount = Math.max(1, Number(document.getElementById('rem-new-interval')?.value || '1') || 1);
        payload.monthDays = document.getElementById('rem-new-monthdays')?.value?.trim() || '1';
      } else if (mode === 'yearly') {
        payload.recurrenceKind = 'yearly';
        payload.intervalCount = 1;
        payload.yearlyMonthDay = document.getElementById('rem-new-yearly')?.value?.trim() || '12-25';
      } else if (mode === 'once') {
        const od = document.getElementById('rem-new-once')?.value?.trim() || '';
        if (!od) {
          setRemindersStatus('Select a date for the one-time reminder.');
          return;
        }
        payload.recurrenceKind = 'once';
        payload.onceDate = od;
      }

      if (editingWebReminderId) payload.id = editingWebReminderId;
      const res = await fetch('/api/v1/notifications/reminders', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Unable to save reminder.');
      const wasEditing = Boolean(editingWebReminderId);
      editingWebReminderId = '';
      if (addBtn) addBtn.textContent = 'Add reminder';
      if (titleEl) titleEl.value = '';
      if (logEl) logEl.value = '';
      const schedTxt = data.reminder?.scheduleSummary || formatUiTime12(timeOfDay);
      setRemindersStatus(`${wasEditing ? 'Updated' : 'Scheduled'} "${title}" (${schedTxt}).`);
      await loadNotificationSettings();
    } catch (err) {
      setRemindersStatus(err instanceof Error ? err.message : 'Unable to save reminder.');
    }
  }

  async function handleReminderItemAction(act, id, currentlyEnabled) {
    try {
      if (act === 'edit') {
        const existingRes = await fetch('/api/v1/notifications/settings', { credentials: 'same-origin' });
        const existingData = existingRes.ok ? await existingRes.json() : {};
        const match = (existingData.reminders || []).find((r) => r.id === id);
        if (!match) return;
        editingWebReminderId = match.id;
        const wkMap = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
        const mode = inferWebModeFromReminder(match);
        const setVal = (elId, val) => {
          const el = document.getElementById(elId);
          if (el) el.value = val;
        };
        setVal('rem-new-title', match.title || '');
        setVal('rem-new-time', match.timeOfDay || '08:30');
        setVal('rem-new-days', mode);
        setVal(
          'rem-new-custom-days',
          Array.isArray(match.daysOfWeek) ? match.daysOfWeek.map((d) => wkMap[d] || d).join(', ') : ''
        );
        setVal('rem-new-repeat-mins', String(match.repeatEveryMinutes || 120));
        setVal('rem-new-window-end', match.windowEndTime || '21:00');
        setVal('rem-new-interval', String(match.intervalCount || (mode === 'monthly' ? 1 : 2)));
        setVal(
          'rem-new-monthdays',
          Array.isArray(match.monthDays) && match.monthDays.length
            ? match.monthDays.map((d) => (d === -1 ? 'last' : String(d))).join(', ')
            : '1'
        );
        setVal('rem-new-yearly', match.yearlyMonthDay || '12-25');
        setVal('rem-new-once', match.onceDate || '');
        setVal(
          'rem-new-extra-times',
          Array.isArray(match.timesOfDay) ? match.timesOfDay.filter((t) => t !== match.timeOfDay).join(', ') : ''
        );
        setVal(
          'rem-new-lead',
          Array.isArray(match.leadDays) && match.leadDays.length
            ? match.leadDays.slice().sort((a, b) => b - a).join(',')
            : ''
        );
        setVal('rem-new-nag', match.nagEveryMinutes ? String(match.nagEveryMinutes) : '0');
        setVal('rem-new-until', match.untilDate || '');
        setVal('rem-new-log', match.logPrompt || '');
        syncWebReminderModeFields();
        const addBtn = document.getElementById('rem-add-btn');
        if (addBtn) addBtn.textContent = 'Save changes';
        setRemindersStatus(`Editing "${match.title}" — modify above and click Save changes.`);
        return;
      }
      if (act === 'test') {
        const res = await fetch('/api/v1/notifications/reminders/test', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id })
        });
        if (!res.ok) throw new Error('Unable to send test notification.');
        setRemindersStatus('Test notification dispatched to your preferred channel.');
        await loadNotificationSettings();
        return;
      }
      if (act === 'toggle') {
        const existingRes = await fetch('/api/v1/notifications/settings', { credentials: 'same-origin' });
        const existingData = existingRes.ok ? await existingRes.json() : {};
        const match = (existingData.reminders || []).find((r) => r.id === id);
        if (!match) return;
        await fetch('/api/v1/notifications/reminders', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id,
            title: match.title,
            timeOfDay: match.timeOfDay,
            enabled: !currentlyEnabled
          })
        });
        setRemindersStatus(!currentlyEnabled ? 'Reminder resumed.' : 'Reminder paused.');
        await loadNotificationSettings();
        return;
      }
      if (act === 'delete') {
        await fetch('/api/v1/notifications/reminders', {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id })
        });
        setRemindersStatus('Reminder removed.');
        await loadNotificationSettings();
      }
    } catch (err) {
      setRemindersStatus(err instanceof Error ? err.message : 'Action failed.');
    }
  }

  setInterval(() => {
    if (document.visibilityState === 'visible') {
      void loadNotificationSettings();
    }
  }, 45_000);
  setTimeout(() => {
    void loadNotificationSettings();
  }, 3_500);

  function setLocSettingsStatus(msg) {
    const el = document.getElementById('loc-settings-status');
    if (el) el.textContent = msg || '';
  }

  async function loadLocationSettingsUi() {
    try {
      const res = await fetch('/api/v1/location/status', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      const curEl = document.getElementById('loc-current-text');
      if (curEl) {
        curEl.textContent = data.myLocation && data.myLocation.placeText
          ? `Latest recorded location: ${data.myLocation.placeText}`
          : 'No GPS reading recorded yet.';
      }
      const listEl = document.getElementById('loc-rel-list');
      const badgeEl = document.getElementById('location-tile-badge');
      const sharing = Array.isArray(data.sharingWith) ? data.sharingWith : [];
      if (badgeEl) {
        const active = sharing.filter((r) => r.canViewLocation).length;
        badgeEl.textContent = active > 0 ? `${active} shared` : 'Share';
      }
      if (!listEl) return;
      listEl.textContent = '';
      if (!sharing.length) {
        const p = document.createElement('p');
        p.className = 'hint';
        p.textContent = 'No family location-sharing relationships added yet.';
        listEl.appendChild(p);
        return;
      }
      for (const r of sharing) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--line,#e5e7eb);border-radius:10px;margin-bottom:6px;flex-wrap:wrap;';
        const title = document.createElement('strong');
        title.textContent = `${r.relationLabel} (${r.viewerUsername})`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'quiet';
        btn.textContent = 'Revoke';
        btn.setAttribute('data-loc-revoke-id', r.id);
        row.appendChild(title);
        row.appendChild(btn);
        listEl.appendChild(row);
      }
    } catch {
      // Ignore offline
    }
  }

  async function updateWebBrowserGpsUi() {
    if (!navigator.geolocation) {
      setLocSettingsStatus('Geolocation is not supported in this browser.');
      return;
    }
    setLocSettingsStatus('Reading GPS…');
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
          const res = await fetch('/api/v1/location/update', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracyMeters: pos.coords.accuracy,
              source: 'web',
              timeZone: tz
            })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Failed to save location.');
          setLocSettingsStatus(`Updated: ${data.location?.placeText || 'saved'}.`);
          await loadLocationSettingsUi();
        } catch (err) {
          setLocSettingsStatus(err instanceof Error ? err.message : 'Unable to save location.');
        }
      },
      (err) => {
        setLocSettingsStatus(err && err.message ? err.message : 'Location permission denied.');
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  async function addLocationRelationshipUi() {
    const cEl = document.getElementById('loc-rel-contact');
    const lEl = document.getElementById('loc-rel-label');
    const aEl = document.getElementById('loc-rel-alias');
    const contactIdentifier = cEl ? cEl.value.trim() : '';
    const relationLabel = lEl && lEl.value.trim() ? lEl.value.trim() : 'Family';
    const ownerAlias = aEl ? aEl.value.trim() : '';
    if (!contactIdentifier) {
      setLocSettingsStatus('Enter their Vantage email or username.');
      return;
    }
    try {
      const res = await fetch('/api/v1/location/relationships', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactIdentifier, relationLabel, ownerAlias, canViewLocation: true })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not add relationship.');
      if (cEl) cEl.value = '';
      if (lEl) lEl.value = '';
      if (aEl) aEl.value = '';
      setLocSettingsStatus(`Allowed ${relationLabel} (${contactIdentifier}) to ask where you are.`);
      await loadLocationSettingsUi();
    } catch (err) {
      setLocSettingsStatus(err instanceof Error ? err.message : 'Could not add relationship.');
    }
  }

  async function revokeLocationRelationshipUi(id) {
    try {
      await fetch('/api/v1/location/relationships', {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id })
      });
      setLocSettingsStatus('Revoked location access.');
      await loadLocationSettingsUi();
    } catch {
      setLocSettingsStatus('Unable to revoke access.');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
