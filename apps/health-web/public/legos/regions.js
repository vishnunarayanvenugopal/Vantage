/** Colours named shapes on a region diagram from stored rows and options. */

import { node, paint as setStyle, svgNode } from './dom.js';
import { figureMarkup } from './figure-picture.js';
import { formatValue } from './format.js';
import { chartBox, fitChartText } from './frame.js';

const BAND_WORDS = ['Untracked', 'Low', 'Moderate', 'High', 'Peak'];
const AGGREGATIONS = new Set(['sum', 'average', 'max', 'latest', 'count']);

function round1(value) {
  return Math.round(value * 10) / 10;
}

function numericOrNull(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function shiftDay(day, days) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function today() {
  const input = globalThis.document?.getElementById?.('day');
  if (input?.value) return input.value;
  return new Intl.DateTimeFormat('sv-SE').format(new Date());
}

function windowFor(kind, from, to) {
  const end = today();
  if (kind === 'today') return { from: end, to: end };
  if (kind === '7') return { from: shiftDay(end, -6), to: end };
  if (kind === '30') return { from: shiftDay(end, -29), to: end };
  if (kind === '90') return { from: shiftDay(end, -89), to: end };
  const finish = to || end;
  return { from: from || shiftDay(finish, -29), to: finish };
}

function spanDays(from, to) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 7;
  return Math.round((end - start) / 86400000) + 1;
}

function daysSince(day, end) {
  const start = Date.parse(`${day}T00:00:00Z`);
  const finish = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(finish)) return null;
  return Math.max(0, Math.round((finish - start) / 86400000));
}

function weekKey(day) {
  const date = new Date(`${day}T00:00:00Z`);
  const dayOfWeek = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - dayOfWeek + 1);
  return date.toISOString().slice(0, 10);
}

function streakEnding(days) {
  const sorted = [...days].sort();
  if (!sorted.length) return 0;
  let run = 1;
  for (let index = sorted.length - 1; index > 0; index -= 1) {
    if (shiftDay(sorted[index], -1) !== sorted[index - 1]) break;
    run += 1;
  }
  return run;
}

function halfTrend(dayTotals, from, to) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—';
  const mid = start + (end - start) / 2;
  let early = 0;
  let late = 0;
  for (const [day, value] of dayTotals) {
    const at = Date.parse(`${day}T00:00:00Z`);
    if (at <= mid) early += value;
    else late += value;
  }
  if (early === 0 && late === 0) return '—';
  if (late > early + 0.05) return 'Up';
  if (early > late + 0.05) return 'Down';
  return 'Flat';
}

function trendDisplay(trend) {
  if (trend === 'Up') return { code: 'up', text: '↑ Up' };
  if (trend === 'Down') return { code: 'down', text: '↓ Down' };
  if (trend === 'Flat') return { code: 'flat', text: '→ Flat' };
  return { code: 'none', text: '—' };
}

function heat(score, target) {
  if (score <= 0 || target <= 0) return 0;
  const ratio = score / target;
  if (ratio < 0.25) return 1;
  if (ratio < 0.5) return 2;
  if (ratio < 0.85) return 3;
  return 4;
}

function isActiveRow(row) {
  return Boolean(row && typeof row === 'object' && row.done !== false && row.done !== 'false');
}

function parseJsonOption(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return null;
}

function firstDateField(rows) {
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    for (const [key, val] of Object.entries(row)) {
      if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val.trim())) return key;
    }
  }
  return '';
}

function firstTextField(rows, regionLookup, exclude = new Set()) {
  const keys = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    for (const key of Object.keys(row)) {
      if (exclude.has(key) || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
  }
  const stringKeys = keys.filter(key => rows.some(row => {
    const val = row?.[key];
    return typeof val === 'string' && val.trim() !== '' && !/^\d{4}-\d{2}-\d{2}/.test(val.trim()) && numericOrNull(val) === null;
  }));
  if (regionLookup?.size) {
    const matched = stringKeys.find(key => rows.some(row => {
      const val = String(row?.[key] ?? '').trim().toLowerCase();
      return val && regionLookup.has(val);
    }));
    if (matched) return matched;
  }
  return stringKeys[0] ?? '';
}

function firstNumericField(rows, exclude = new Set()) {
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    for (const [key, val] of Object.entries(row)) {
      if (exclude.has(key)) continue;
      if (numericOrNull(val) !== null) return key;
    }
  }
  return '';
}

function buildCustomSvg(regionDefs, viewBox) {
  const svg = svgNode('svg', {
    viewBox: viewBox || '0 0 400 300',
    class: 'region-svg'
  });
  for (const def of regionDefs) {
    if (!def || typeof def.d !== 'string' || !def.d.trim()) continue;
    const id = String(def.id ?? def.label ?? '').trim();
    if (!id) continue;
    const attrs = { 'data-shape': id, d: def.d };
    if (def.view) attrs['data-view'] = String(def.view);
    if (def.side) attrs['data-side'] = String(def.side);
    const path = svgNode('path', attrs);
    const title = svgNode('title', {});
    title.textContent = String(def.label ?? id);
    path.append(title);
    svg.append(path);
  }
  return svg;
}

function buildRegionMetadata(svg, rawRegionsOption) {
  const parsed = parseJsonOption(rawRegionsOption);
  const customList = Array.isArray(parsed) ? parsed : [];
  const metaById = new Map();

  for (const path of svg.querySelectorAll('[data-shape]')) {
    const id = String(path.dataset.shape ?? '').trim();
    if (!id) continue;
    const entry = metaById.get(id) ?? {
      id,
      label: id,
      aliases: new Set([id.toLowerCase()]),
      views: new Set()
    };
    if (path.dataset.view) entry.views.add(path.dataset.view);
    if (path.dataset.aliases) {
      for (const alias of String(path.dataset.aliases).split(',')) {
        const clean = alias.trim().toLowerCase();
        if (clean) entry.aliases.add(clean);
      }
    }
    metaById.set(id, entry);
  }

  for (const item of customList) {
    if (!item || typeof item !== 'object') continue;
    const rawId = String(item.id ?? item.label ?? '').trim();
    if (!rawId) continue;
    const existing = [...metaById.values()].find(
      entry => entry.id.toLowerCase() === rawId.toLowerCase() || entry.label.toLowerCase() === rawId.toLowerCase()
    );
    const targetEntry = existing ?? {
      id: rawId,
      label: String(item.label ?? rawId).trim() || rawId,
      aliases: new Set([rawId.toLowerCase()]),
      views: new Set()
    };
    if (typeof item.label === 'string' && item.label.trim()) {
      targetEntry.label = item.label.trim();
      targetEntry.aliases.add(targetEntry.label.toLowerCase());
    }
    if (Array.isArray(item.aliases)) {
      for (const alias of item.aliases) {
        const clean = String(alias ?? '').trim().toLowerCase();
        if (clean) targetEntry.aliases.add(clean);
      }
    }
    if (typeof item.view === 'string' && item.view.trim()) {
      targetEntry.views.add(item.view.trim());
    }
    if (Number.isFinite(Number(item.target)) && Number(item.target) > 0) {
      targetEntry.target = Number(item.target);
    }
    metaById.set(targetEntry.id, targetEntry);
  }

  const lookup = new Map();
  const addLookup = (alias, id) => {
    const clean = String(alias ?? '').trim().toLowerCase();
    if (!clean) return;
    const list = lookup.get(clean) ?? [];
    if (!list.includes(id)) list.push(id);
    lookup.set(clean, list);
  };
  for (const entry of metaById.values()) {
    addLookup(entry.id, entry.id);
    addLookup(entry.label, entry.id);
    for (const alias of entry.aliases) addLookup(alias, entry.id);
  }
  return { metaById, lookup };
}

function resolveRegionHits(rawRegionValue, lookup) {
  if (rawRegionValue === null || rawRegionValue === undefined) return [];
  const parts = Array.isArray(rawRegionValue)
    ? rawRegionValue.map(item => String(item ?? '').trim())
    : String(rawRegionValue).split(/[;,]/).map(part => part.trim());
  const matched = [];
  const seen = new Set();
  for (const part of parts) {
    if (!part) continue;
    const canonicalList = lookup.get(part.toLowerCase());
    if (Array.isArray(canonicalList)) {
      for (const canonical of canonicalList) {
        if (canonical && !seen.has(canonical)) {
          seen.add(canonical);
          matched.push(canonical);
        }
      }
    }
  }
  return matched;
}

function normalizeItemKey(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function compactItemKey(text) {
  return normalizeItemKey(text).replace(/[^a-z0-9]+/g, '');
}

function buildItemRegionIndex(rawItemRegions) {
  const parsed = parseJsonOption(rawItemRegions);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const entries = [];
  for (const [key, val] of Object.entries(parsed)) {
    const cleanKey = normalizeItemKey(key);
    const compactKey = compactItemKey(key);
    if (!cleanKey) continue;
    entries.push({ key: cleanKey, compact: compactKey, targets: val });
  }
  entries.sort((a, b) => b.key.length - a.key.length || b.compact.length - a.compact.length);
  return entries;
}

function resolveRowRegions(row, regionField, itemField, lookup, itemRegionEntries) {
  if (itemField && itemRegionEntries.length) {
    const rawItem = normalizeItemKey(row[itemField]);
    const compactRaw = compactItemKey(row[itemField]);
    if (rawItem) {
      const exact = itemRegionEntries.find(
        entry => entry.key === rawItem || (compactRaw && entry.compact && entry.compact === compactRaw)
      );
      if (exact) {
        const hits = resolveRegionHits(exact.targets, lookup);
        if (hits.length) return hits;
      }
      // Longest (most specific) substring match wins so e.g. a narrow variant does not also inherit a broader parent key.
      for (const entry of itemRegionEntries) {
        const matched = rawItem.includes(entry.key)
          || (entry.compact.length >= 4 && compactRaw.includes(entry.compact));
        if (matched) {
          const hits = resolveRegionHits(entry.targets, lookup);
          if (hits.length) return hits;
        }
      }
    }
  }
  return regionField ? resolveRegionHits(row[regionField], lookup) : [];
}

function computeAggregate(values, count, aggregation) {
  if (!count) return 0;
  if (aggregation === 'count' || !values.length) return count;
  if (aggregation === 'latest') return round1(values[values.length - 1]);
  if (aggregation === 'max') return round1(Math.max(...values));
  const sum = values.reduce((acc, item) => acc + item, 0);
  if (aggregation === 'average') return round1(sum / values.length);
  return round1(sum);
}

function formatWithUnit(value, unitStr) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return unitStr ? `${round1(Number(value))} ${unitStr}` : String(round1(Number(value)));
}

function pickWorkingGroup(entries) {
  const byLoad = new Map();
  for (const entry of entries) {
    if (entry.load === null || entry.load <= 0) continue;
    const key = round1(entry.load);
    const list = byLoad.get(key) ?? [];
    list.push(entry);
    byLoad.set(key, list);
  }
  if (!byLoad.size) return null;
  const groups = [...byLoad.entries()].sort((a, b) => b[1].length - a[1].length || b[0] - a[0]);
  const [workingLoad, workingEntries] = groups[0];
  const counts = workingEntries.map(item => item.count).filter(val => val !== null && val > 0);
  const bestCount = counts.length ? Math.max(...counts) : null;
  return { workingLoad, workingEntries, counts, bestCount, allGroups: groups };
}

function drawDailyChart(points, unit, titleText, subMeta = '') {
  if (!points.length) return null;
  const wrap = node('div', 'region-chart-wrap');
  const caption = node('div', 'region-chart-head');
  caption.append(
    node('span', 'region-chart-title', titleText),
    node('span', 'region-chart-meta', subMeta || `${points.length} date${points.length === 1 ? '' : 's'}`)
  );

  const room = chartBox({ placement: { span: 12 } }).width;
  const width = Math.max(300, Math.min(room, 760));
  const height = Math.round(Math.min(190, Math.max(132, width * 0.27)));
  const padLeft = 40;
  const padRight = 18;
  const padTop = 20;
  const padBottom = 24;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;

  const chart = svgNode('svg', {
    class: 'region-chart-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': `${titleText} across ${points.length} date${points.length === 1 ? '' : 's'}`
  });
  fitChartText(chart, width);

  const values = points.map(item => item.value);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const spread = maxVal - minVal;
  const low = spread === 0 ? Math.max(0, minVal * 0.9) : Math.max(0, minVal - spread * 0.15);
  const high = spread === 0 ? (maxVal === 0 ? 1 : maxVal * 1.1) : maxVal + spread * 0.15;
  const yFor = value => padTop + innerH - ((value - low) / (high - low || 1)) * innerH;

  for (const ratio of [0, 0.5, 1]) {
    const y = round1(padTop + innerH * ratio);
    chart.append(svgNode('line', {
      x1: String(padLeft),
      y1: String(y),
      x2: String(width - padRight),
      y2: String(y),
      class: 'region-chart-grid'
    }));
  }

  const topLabel = svgNode('text', { x: '4', y: String(padTop + 4), class: 'region-chart-axis' });
  topLabel.textContent = String(round1(maxVal));
  const bottomLabel = svgNode('text', { x: '4', y: String(padTop + innerH), class: 'region-chart-axis' });
  bottomLabel.textContent = String(round1(minVal));
  chart.append(topLabel, bottomLabel);

  if (points.length === 1) {
    const cx = round1(padLeft + innerW / 2);
    const cy = round1(yFor(points[0].value));
    const guide = svgNode('line', {
      x1: String(padLeft + 14),
      y1: String(cy),
      x2: String(width - padRight - 14),
      y2: String(cy),
      class: 'region-chart-baseline'
    });
    const dot = svgNode('circle', { cx: String(cx), cy: String(cy), r: '5.5', class: 'region-chart-dot' });
    const title = svgNode('title', {});
    title.textContent = `${points[0].day}: ${formatValue(points[0].value, unit)}`;
    dot.append(title);
    const valText = svgNode('text', { x: String(cx), y: String(Math.max(13, cy - 10)), 'text-anchor': 'middle', class: 'region-chart-value' });
    valText.textContent = `${formatValue(points[0].value, unit)} (Day 1 benchmark)`;
    const dateText = svgNode('text', { x: String(cx), y: String(height - 5), 'text-anchor': 'middle', class: 'region-chart-axis' });
    dateText.textContent = points[0].day.slice(5);
    chart.append(guide, dot, valText, dateText);
  } else {
    const coords = points.map((point, index) => ({
      ...point,
      x: round1(padLeft + (index / (points.length - 1)) * innerW),
      y: round1(yFor(point.value))
    }));
    const linePath = coords.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x},${pt.y}`).join(' ');
    const baseY = round1(padTop + innerH);
    const areaPath = `${linePath} L${coords[coords.length - 1].x},${baseY} L${coords[0].x},${baseY} Z`;
    chart.append(
      svgNode('path', { d: areaPath, class: 'region-chart-area' }),
      svgNode('path', { d: linePath, class: 'region-chart-line' })
    );
    for (const pt of coords) {
      const dot = svgNode('circle', { cx: String(pt.x), cy: String(pt.y), r: '4', class: 'region-chart-dot' });
      const title = svgNode('title', {});
      title.textContent = `${pt.day}: ${formatValue(pt.value, unit)}`;
      dot.append(title);
      chart.append(dot);
    }
    const lastPt = coords[coords.length - 1];
    const lastVal = svgNode('text', { x: String(lastPt.x), y: String(Math.max(12, lastPt.y - 8)), 'text-anchor': 'end', class: 'region-chart-value' });
    lastVal.textContent = formatValue(lastPt.value, unit);
    const firstDate = svgNode('text', { x: String(padLeft), y: String(height - 5), 'text-anchor': 'start', class: 'region-chart-axis' });
    firstDate.textContent = coords[0].day.slice(5);
    const lastDate = svgNode('text', { x: String(width - padRight), y: String(height - 5), 'text-anchor': 'end', class: 'region-chart-axis' });
    lastDate.textContent = coords[coords.length - 1].day.slice(5);
    chart.append(lastVal, firstDate, lastDate);
  }

  wrap.append(caption, chart);
  return wrap;
}

function drawDualChart(points, loadUnit, countUnit, titleText) {
  const valid = points.filter(pt => pt.primary !== null || pt.secondary !== null);
  if (!valid.length) return null;

  const wrap = node('div', 'region-chart-wrap');
  const caption = node('div', 'region-chart-head');
  const legend = node('span', 'region-dual-legend');
  const pTag = node('span', 'region-legend-primary', `● ${loadUnit ? `Load (${loadUnit})` : 'Primary'}`);
  const sTag = node('span', 'region-legend-secondary', `◆ ${countUnit ? `Count (${countUnit})` : 'Count'}`);
  legend.append(pTag, sTag);
  caption.append(node('span', 'region-chart-title', titleText), legend);

  const room = chartBox({ placement: { span: 12 } }).width;
  const width = Math.max(300, Math.min(room, 760));
  const height = Math.round(Math.min(196, Math.max(138, width * 0.28)));
  const padLeft = 38;
  const padRight = 38;
  const padTop = 22;
  const padBottom = 24;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;

  const chart = svgNode('svg', {
    class: 'region-chart-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': `${titleText} across ${valid.length} date${valid.length === 1 ? '' : 's'}`
  });
  fitChartText(chart, width);

  const pVals = valid.map(pt => pt.primary).filter(v => v !== null);
  const sVals = valid.map(pt => pt.secondary).filter(v => v !== null);
  const scaleFor = vals => {
    if (!vals.length) return () => padTop + innerH / 2;
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const sp = maxV - minV;
    const lo = sp === 0 ? Math.max(0, minV * 0.85) : Math.max(0, minV - sp * 0.18);
    const hi = sp === 0 ? (maxV === 0 ? 1 : maxV * 1.15) : maxV + sp * 0.18;
    return val => padTop + innerH - ((val - lo) / (hi - lo || 1)) * innerH;
  };
  const yPrimary = scaleFor(pVals);
  const ySecondary = scaleFor(sVals);

  for (const ratio of [0, 0.5, 1]) {
    const y = round1(padTop + innerH * ratio);
    chart.append(svgNode('line', {
      x1: String(padLeft),
      y1: String(y),
      x2: String(width - padRight),
      y2: String(y),
      class: 'region-chart-grid'
    }));
  }

  if (pVals.length) {
    const pTop = svgNode('text', { x: '4', y: String(padTop + 4), class: 'region-chart-axis is-primary-axis' });
    pTop.textContent = formatWithUnit(Math.max(...pVals), loadUnit);
    const pBot = svgNode('text', { x: '4', y: String(padTop + innerH), class: 'region-chart-axis is-primary-axis' });
    pBot.textContent = String(round1(Math.min(...pVals)));
    chart.append(pTop, pBot);
  }
  if (sVals.length) {
    const sTop = svgNode('text', { x: String(width - 4), y: String(padTop + 4), 'text-anchor': 'end', class: 'region-chart-axis is-secondary-axis' });
    sTop.textContent = formatWithUnit(Math.max(...sVals), countUnit);
    const sBot = svgNode('text', { x: String(width - 4), y: String(padTop + innerH), 'text-anchor': 'end', class: 'region-chart-axis is-secondary-axis' });
    sBot.textContent = String(round1(Math.min(...sVals)));
    chart.append(sTop, sBot);
  }

  if (valid.length === 1) {
    const pt = valid[0];
    const cx = round1(padLeft + innerW / 2);
    if (pt.primary !== null) {
      const py = round1(yPrimary(pt.primary));
      const pDot = svgNode('circle', { cx: String(cx - 18), cy: String(py), r: '5.5', class: 'region-chart-dot is-primary-dot' });
      const pTxt = svgNode('text', { x: String(cx - 18), y: String(Math.max(13, py - 10)), 'text-anchor': 'middle', class: 'region-chart-value is-primary-axis' });
      pTxt.textContent = formatWithUnit(pt.primary, loadUnit);
      chart.append(pDot, pTxt);
    }
    if (pt.secondary !== null) {
      const sy = round1(ySecondary(pt.secondary));
      const sDot = svgNode('circle', { cx: String(cx + 18), cy: String(sy), r: '5.5', class: 'region-chart-dot is-secondary-dot' });
      const sTxt = svgNode('text', { x: String(cx + 18), y: String(Math.max(13, sy - 10)), 'text-anchor': 'middle', class: 'region-chart-value is-secondary-axis' });
      sTxt.textContent = formatWithUnit(pt.secondary, countUnit);
      chart.append(sDot, sTxt);
    }
    const dTxt = svgNode('text', { x: String(cx), y: String(height - 5), 'text-anchor': 'middle', class: 'region-chart-axis' });
    dTxt.textContent = `${pt.day.slice(5)} (Day 1)`;
    chart.append(dTxt);
  } else {
    const xFor = idx => round1(padLeft + (idx / (valid.length - 1)) * innerW);
    const pCoords = valid.map((pt, idx) => (pt.primary !== null ? { day: pt.day, val: pt.primary, x: xFor(idx), y: round1(yPrimary(pt.primary)) } : null)).filter(Boolean);
    const sCoords = valid.map((pt, idx) => (pt.secondary !== null ? { day: pt.day, val: pt.secondary, x: xFor(idx), y: round1(ySecondary(pt.secondary)) } : null)).filter(Boolean);

    if (pCoords.length >= 2) {
      const pPath = pCoords.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x},${pt.y}`).join(' ');
      chart.append(svgNode('path', { d: pPath, class: 'region-chart-line is-primary-line' }));
    }
    if (sCoords.length >= 2) {
      const sPath = sCoords.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x},${pt.y}`).join(' ');
      chart.append(svgNode('path', { d: sPath, class: 'region-chart-line is-secondary-line' }));
    }
    for (const pt of pCoords) {
      const dot = svgNode('circle', { cx: String(pt.x), cy: String(pt.y), r: '4', class: 'region-chart-dot is-primary-dot' });
      const title = svgNode('title', {});
      title.textContent = `${pt.day}: ${formatWithUnit(pt.val, loadUnit)}`;
      dot.append(title);
      chart.append(dot);
    }
    for (const pt of sCoords) {
      const dot = svgNode('circle', { cx: String(pt.x), cy: String(pt.y), r: '3.8', class: 'region-chart-dot is-secondary-dot' });
      const title = svgNode('title', {});
      title.textContent = `${pt.day}: ${formatWithUnit(pt.val, countUnit)}`;
      dot.append(title);
      chart.append(dot);
    }
    const firstDate = svgNode('text', { x: String(padLeft), y: String(height - 5), 'text-anchor': 'start', class: 'region-chart-axis' });
    firstDate.textContent = valid[0].day.slice(5);
    const lastDate = svgNode('text', { x: String(width - padRight), y: String(height - 5), 'text-anchor': 'end', class: 'region-chart-axis' });
    lastDate.textContent = valid[valid.length - 1].day.slice(5);
    chart.append(firstDate, lastDate);
  }

  wrap.append(caption, chart);
  return wrap;
}

function statTile(label, value, noteText = '') {
  const tile = node('div', 'region-stat');
  tile.append(node('span', 'region-stat-label', label), node('strong', 'region-stat-value', String(value)));
  if (noteText) tile.append(node('small', 'region-stat-note', noteText));
  return tile;
}

function capitalize(word) {
  const str = String(word ?? '');
  return str ? str[0].toUpperCase() + str.slice(1) : '';
}

export function drawRegions(component = {}, rows = []) {
  const safeRows = Array.isArray(rows) ? rows.filter(isActiveRow) : [];
  const options = component?.options && typeof component.options === 'object' ? component.options : {};
  const unit = String(options.unit ?? component?.unit ?? '').trim();

  const itemField = typeof options.itemField === 'string' ? options.itemField.trim() : '';
  const loadField = typeof options.loadField === 'string' ? options.loadField.trim() : '';
  const loadUnit = typeof options.loadUnit === 'string' ? options.loadUnit.trim() : '';
  const countField = typeof options.countField === 'string' ? options.countField.trim() : '';
  const countUnit = typeof options.countUnit === 'string' ? options.countUnit.trim() : '';
  const noteField = typeof options.noteField === 'string' ? options.noteField.trim() : '';
  const rawIntensityFactor = numericOrNull(options.intensityFactor);
  const stepTriggerCount = numericOrNull(options.stepTriggerCount);
  const stepTriggerSets = numericOrNull(options.stepTriggerSets);
  const stepIncrement = numericOrNull(options.stepIncrement);
  const hasProgressionConfig = Boolean(loadField || countField);
  const itemRegionEntries = buildItemRegionIndex(options.itemRegions);
  const suggestionsMap = parseJsonOption(options.regionSuggestions);

  const root = node('div', 'region-map');
  let kind = '7';
  let from = '';
  let to = '';
  let view = 'both';
  let selected = '';
  let userPicked = false;
  let inspectorDismissed = false;
  let chartMode = 'intensity';
  let hoveredShape = '';
  let query = '';
  let viewFilter = 'all';
  let sortKey = 'value';
  let sortDir = -1;

  const stage = node('div', 'region-stage');
  const figureWrap = node('div', 'region-figure-wrap');
  const parsedRegions = parseJsonOption(options.regions);
  const hasCustomGeometry = Array.isArray(parsedRegions) && parsedRegions.some(item => typeof item?.d === 'string' && item.d.trim());
  if (hasCustomGeometry) {
    figureWrap.append(buildCustomSvg(parsedRegions, options.viewBox));
  } else {
    figureWrap.innerHTML = figureMarkup;
  }

  const svg = figureWrap.querySelector('svg');
  if (!svg) {
    root.append(node('p', '', 'The region diagram did not load.'));
    return root;
  }
  svg.classList.add('region-svg');
  const fullFrame = svg.getAttribute('viewBox') || '';

  const { metaById, lookup } = buildRegionMetadata(svg, options.regions);
  const declaredViews = [...new Set([...svg.querySelectorAll('[data-view]')].map(el => el.dataset.view).filter(Boolean))];

  const dateField = String(options.dateField || component?.dateField || firstDateField(safeRows)).trim();
  const excludeText = new Set([dateField, itemField, noteField].filter(Boolean));
  const regionField = String(
    options.regionField || component?.xField || firstTextField(safeRows, lookup, excludeText)
  ).trim();
  const excludedForValue = new Set([dateField, regionField, itemField, noteField].filter(Boolean));
  if (typeof options.sideField === 'string' && options.sideField) excludedForValue.add(options.sideField);
  const explicitValueField = String(options.valueField || component?.yField || component?.valueField || '').trim();
  const inferredValueField = explicitValueField || (options.aggregation === 'count' ? '' : firstNumericField(safeRows, excludedForValue));
  const rawAgg = String(options.aggregation || component?.aggregation || (inferredValueField ? 'sum' : 'count')).toLowerCase();
  const aggregation = AGGREGATIONS.has(rawAgg) ? rawAgg : (inferredValueField ? 'sum' : 'count');
  const sideField = typeof options.sideField === 'string' ? options.sideField.trim() : '';

  const hover = node('p', 'region-hover', 'Tap or hover any region on the diagram to inspect');
  const heatBar = node('div', 'region-heat-bar');
  heatBar.setAttribute('aria-label', 'Intensity legend');
  for (let band = 0; band < BAND_WORDS.length; band += 1) {
    const item = node('span', 'region-heat-item');
    const swatch = node('span', 'region-swatch');
    swatch.dataset.band = String(band);
    item.append(swatch, node('span', '', BAND_WORDS[band]));
    heatBar.append(item);
  }
  stage.append(hover, figureWrap, heatBar);

  const toolbar = node('div', 'region-toolbar');
  const filters = node('div', 'region-filters');
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', 'Period');
  const custom = node('div', 'region-custom');
  custom.hidden = true;

  for (const [id, label] of [['today', 'Today'], ['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['custom', 'Custom']]) {
    const button = node('button', '', label);
    button.type = 'button';
    button.dataset.range = id;
    button.setAttribute('aria-pressed', id === kind ? 'true' : 'false');
    button.addEventListener('click', () => {
      kind = id;
      for (const item of filters.querySelectorAll('button[data-range]')) {
        item.setAttribute('aria-pressed', item === button ? 'true' : 'false');
      }
      custom.hidden = kind !== 'custom';
      redraw();
    });
    filters.append(button);
  }

  const fromInput = node('input');
  fromInput.type = 'date';
  fromInput.setAttribute('aria-label', 'Start date');
  const toInput = node('input');
  toInput.type = 'date';
  toInput.setAttribute('aria-label', 'End date');
  fromInput.addEventListener('change', () => { from = fromInput.value; redraw(); });
  toInput.addEventListener('change', () => { to = toInput.value; redraw(); });
  custom.append(fromInput, toInput);
  toolbar.append(filters);

  if (declaredViews.length > 1) {
    const views = node('div', 'region-filters');
    views.setAttribute('role', 'group');
    views.setAttribute('aria-label', 'Diagram view');
    const viewChoices = [['both', 'All views'], ...declaredViews.map(v => [v, capitalize(v)])];
    for (const [id, label] of viewChoices) {
      const button = node('button', '', label);
      button.type = 'button';
      button.dataset.view = id;
      button.setAttribute('aria-pressed', id === view ? 'true' : 'false');
      button.addEventListener('click', () => {
        view = id;
        for (const item of views.querySelectorAll('button[data-view]')) {
          item.setAttribute('aria-pressed', item === button ? 'true' : 'false');
        }
        redraw();
      });
      views.append(button);
    }
    toolbar.append(views);
  }

  let highlightMode = 'heatmap';
  stage.dataset.highlight = highlightMode;
  const modeGroup = node('div', 'region-filters');
  modeGroup.setAttribute('role', 'group');
  modeGroup.setAttribute('aria-label', 'Highlight mode');

  function setHighlightMode(nextMode) {
    highlightMode = nextMode;
    stage.dataset.highlight = highlightMode;
    for (const item of modeGroup.querySelectorAll('button[data-mode]')) {
      item.setAttribute('aria-pressed', item.dataset.mode === highlightMode ? 'true' : 'false');
    }
  }

  for (const [id, label] of [['heatmap', 'Heat map'], ['untracked', 'Untracked gaps'], ['spotlight', 'Selected']]) {
    const button = node('button', '', label);
    button.type = 'button';
    button.dataset.mode = id;
    button.setAttribute('aria-pressed', id === highlightMode ? 'true' : 'false');
    button.addEventListener('click', () => {
      setHighlightMode(id);
      redraw();
    });
    modeGroup.append(button);
  }
  toolbar.append(modeGroup);

  const overviewStrip = node('div', 'region-overview-strip');
  const cards = node('div', 'region-cards');
  const board = node('div', 'region-board');
  board.dataset.inspected = 'false';

  const inspector = node('div', 'region-inspector');
  const inspectorTop = node('div', 'region-inspector-top');
  const inspectorTitle = node('strong', 'region-inspector-kicker', 'Region progression & readiness');
  const closeInspector = node('button', 'quiet region-inspector-close', 'Hide details');
  closeInspector.type = 'button';
  closeInspector.addEventListener('click', () => {
    userPicked = false;
    inspectorDismissed = true;
    board.dataset.inspected = 'false';
  });
  inspectorTop.append(inspectorTitle, closeInspector);
  const tabBody = node('div', 'region-tab-body');
  inspector.append(inspectorTop, tabBody);
  board.append(stage, inspector);

  const distribution = node('div', 'region-distribution');
  const distHead = node('div', 'region-dist-head');
  distHead.append(node('h3', '', 'All regions breakdown'));
  const tools = node('div', 'region-tools');
  const search = node('input', 'region-search');
  search.type = 'search';
  search.placeholder = 'Search regions';
  search.setAttribute('aria-label', 'Search regions');
  search.addEventListener('input', () => { query = search.value; redraw(); });
  tools.append(search);

  if (declaredViews.length > 1) {
    const viewSelect = node('select', 'region-select');
    viewSelect.setAttribute('aria-label', 'View filter');
    for (const [val, label] of [['all', 'All views'], ...declaredViews.map(v => [v, capitalize(v)])]) {
      const opt = node('option', '', label);
      opt.value = val;
      viewSelect.append(opt);
    }
    viewSelect.addEventListener('change', () => { viewFilter = viewSelect.value; redraw(); });
    tools.append(viewSelect);
  }
  distHead.append(tools);
  const distSummary = node('p', 'region-dist-summary');
  const distTableWrap = node('div', 'region-sheet-wrap');
  distribution.append(distHead, distSummary, distTableWrap);

  const notes = node('details', 'region-notes');
  const notesSummary = node('summary', '', 'How region heat bands, combined intensity & step-up readiness work');
  const notesBody = node('div', 'region-notes-body');
  notesBody.append(
    node('p', 'region-legend', 'Heat map colours each shape against its 7-day scaled target (bands at 25%, 50%, and 85%). Switch to "Untracked gaps" in the top bar to illuminate shapes with zero entries in the current window. Touch any shape to inspect its combined intensity line, primary load & count trajectory, and next-step readiness.')
  );
  notes.append(notesSummary, notesBody);

  let latestByName = new Map();
  let latestTarget = 10;

  function regionTargetFor(shapeId, fallback, span) {
    const customTargets = parseJsonOption(options.regionTargets ?? options.targets ?? options.muscleTargets);
    const metaEntry = metaById.get(shapeId);
    const rawOwn = customTargets && typeof customTargets === 'object'
      ? Number(customTargets[shapeId] ?? (metaEntry ? customTargets[metaEntry.label] : NaN))
      : Number(metaEntry?.target);
    if (Number.isFinite(rawOwn) && rawOwn > 0) {
      return (rawOwn * span) / 7;
    }
    return fallback;
  }

  function displayLabel(shapeId) {
    return metaById.get(shapeId)?.label ?? shapeId;
  }

  function computeRowIntensity(loadVal, countVal) {
    if (loadVal !== null && loadVal > 0 && countVal !== null && countVal > 0) {
      if (rawIntensityFactor !== null && rawIntensityFactor > 0) {
        return round1(loadVal * (1 + countVal * rawIntensityFactor));
      }
      return round1(loadVal * countVal);
    }
    if (loadVal !== null && loadVal > 0) return round1(loadVal);
    if (countVal !== null && countVal > 0) return round1(countVal);
    return null;
  }

  function computeRowVolume(loadVal, countVal) {
    if (loadVal !== null && loadVal > 0 && countVal !== null && countVal > 0) {
      return round1(loadVal * countVal);
    }
    return round1(countVal ?? loadVal ?? 0);
  }

  function updateHoverBanner(shapeId, span) {
    if (highlightMode === 'untracked' && !shapeId) {
      const untrackedCount = [...metaById.keys()].filter(id => !(latestByName.get(id)?.value > 0)).length;
      hover.textContent = `Untracked discovery mode · ${untrackedCount} region${untrackedCount === 1 ? '' : 's'} glowing in cyan have 0 entries · tap any to inspect`;
      hover.dataset.band = '0';
      return;
    }
    const active = shapeId || selected;
    if (!active) {
      hover.textContent = 'No regions active in this period · tap any region on the diagram to inspect';
      delete hover.dataset.band;
      return;
    }
    const stat = latestByName.get(active);
    const value = stat?.value ?? 0;
    const ownTarget = regionTargetFor(active, latestTarget, span);
    const band = heat(value, ownTarget);
    hover.dataset.band = String(band);
    hover.textContent = `${displayLabel(active)} · ${formatValue(value, unit)} / ${formatValue(round1(ownTarget), unit)} · ${BAND_WORDS[band]} (tap any shape to inspect)`;
  }

  svg.addEventListener('pointerover', event => {
    const path = event.target?.closest?.('[data-shape]');
    hoveredShape = path?.dataset?.shape ?? '';
    for (const item of svg.querySelectorAll('[data-shape]')) {
      item.dataset.hovered = hoveredShape && item.dataset.shape === hoveredShape ? 'true' : 'false';
    }
    const win = windowFor(kind, from, to);
    updateHoverBanner(hoveredShape, spanDays(win.from, win.to));
  });
  svg.addEventListener('pointerleave', () => {
    hoveredShape = '';
    for (const item of svg.querySelectorAll('[data-shape]')) {
      item.dataset.hovered = 'false';
    }
    const win = windowFor(kind, from, to);
    updateHoverBanner('', spanDays(win.from, win.to));
  });

  function aggregateWindow(winFrom, winTo) {
    const buckets = new Map();
    const overallDayValues = new Map();
    const overallDayCounts = new Map();
    const unmatchedItems = new Map();

    const ensureBucket = key => {
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          values: [],
          count: 0,
          days: new Set(),
          dayValues: new Map(),
          dayCounts: new Map(),
          last: ''
        };
        buckets.set(key, bucket);
      }
      return bucket;
    };

    for (const row of safeRows) {
      const rawDay = dateField ? String(row[dateField] ?? '').slice(0, 10) : '';
      if (dateField) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDay)) continue;
        if (rawDay < winFrom || rawDay > winTo) continue;
      }
      const hits = resolveRowRegions(row, regionField, itemField, lookup, itemRegionEntries);
      if (!hits.length) {
        const label = String((itemField ? row[itemField] : '') || (regionField ? row[regionField] : '') || '').trim();
        if (label) unmatchedItems.set(label, (unmatchedItems.get(label) ?? 0) + 1);
        continue;
      }

      const rawVal = inferredValueField ? numericOrNull(row[inferredValueField]) : null;
      if (inferredValueField && aggregation !== 'count' && rawVal === null) continue;

      const sideRaw = sideField ? String(row[sideField] ?? '').trim().toLowerCase() : '';
      const unilateral = sideRaw === 'left' || sideRaw === 'right';

      if (rawDay) {
        overallDayCounts.set(rawDay, (overallDayCounts.get(rawDay) ?? 0) + 1);
        if (rawVal !== null) {
          const list = overallDayValues.get(rawDay) ?? [];
          list.push(rawVal);
          overallDayValues.set(rawDay, list);
        }
      }

      for (const shapeId of hits) {
        const recordInto = key => {
          const bucket = ensureBucket(key);
          bucket.count += 1;
          if (rawVal !== null) bucket.values.push(rawVal);
          if (rawDay) {
            bucket.days.add(rawDay);
            if (rawDay > bucket.last) bucket.last = rawDay;
            bucket.dayCounts.set(rawDay, (bucket.dayCounts.get(rawDay) ?? 0) + 1);
            if (rawVal !== null) {
              const dayList = bucket.dayValues.get(rawDay) ?? [];
              dayList.push(rawVal);
              bucket.dayValues.set(rawDay, dayList);
            }
          }
        };
        recordInto(shapeId);
        if (unilateral) recordInto(`${shapeId}|${sideRaw}`);
      }
    }

    const stats = [...buckets.entries()].map(([key, bucket]) => {
      const value = computeAggregate(bucket.values, bucket.count, aggregation);
      const dayTotals = new Map();
      const allDays = new Set([...bucket.dayCounts.keys(), ...bucket.dayValues.keys()]);
      for (const d of [...allDays].sort()) {
        dayTotals.set(d, computeAggregate(bucket.dayValues.get(d) ?? [], bucket.dayCounts.get(d) ?? 0, aggregation));
      }
      return {
        key,
        value,
        entries: bucket.count,
        sessions: bucket.days.size,
        days: [...bucket.days].sort(),
        last: bucket.last,
        dayTotals,
        trend: dayTotals.size ? halfTrend(dayTotals, winFrom, winTo) : '—'
      };
    });

    const overallDaily = [...new Set([...overallDayCounts.keys(), ...overallDayValues.keys()])]
      .sort()
      .map(day => ({
        day,
        value: computeAggregate(overallDayValues.get(day) ?? [], overallDayCounts.get(day) ?? 0, aggregation)
      }));

    return { stats, overallDaily, unmatchedItems };
  }

  function collectRegionProgression(targetShapeId, progFrom, progTo) {
    if (!targetShapeId || !hasProgressionConfig) {
      return { daily: [], items: [] };
    }
    const dayBuckets = new Map();
    const itemBuckets = new Map();

    for (const row of safeRows) {
      const rawDay = dateField ? String(row[dateField] ?? '').slice(0, 10) : '';
      if (dateField) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDay)) continue;
        if (rawDay < progFrom || rawDay > progTo) continue;
      }
      const hits = resolveRowRegions(row, regionField, itemField, lookup, itemRegionEntries);
      if (!hits.includes(targetShapeId)) continue;

      const loadVal = loadField ? numericOrNull(row[loadField]) : null;
      const countVal = countField ? numericOrNull(row[countField]) : null;
      if (loadVal === null && countVal === null) continue;

      const intensity = computeRowIntensity(loadVal, countVal);
      const volume = computeRowVolume(loadVal, countVal);
      const itemName = itemField ? (String(row[itemField] ?? '').trim() || displayLabel(targetShapeId)) : displayLabel(targetShapeId);
      const noteText = noteField ? String(row[noteField] ?? '').trim() : '';
      const entry = { day: rawDay || '—', load: loadVal, count: countVal, intensity, volume, note: noteText };

      if (rawDay) {
        const dList = dayBuckets.get(rawDay) ?? [];
        dList.push(entry);
        dayBuckets.set(rawDay, dList);
      }

      let itemDays = itemBuckets.get(itemName);
      if (!itemDays) {
        itemDays = new Map();
        itemBuckets.set(itemName, itemDays);
      }
      const dayKey = rawDay || 'latest';
      const iList = itemDays.get(dayKey) ?? [];
      iList.push(entry);
      itemDays.set(dayKey, iList);
    }

    const daily = [...dayBuckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, entries]) => {
        const intensities = entries.map(e => e.intensity).filter(v => v !== null);
        const peakIntensity = intensities.length ? Math.max(...intensities) : 0;
        const dayVolume = round1(entries.reduce((acc, e) => acc + e.volume, 0));
        const working = pickWorkingGroup(entries);
        const countsAll = entries.map(e => e.count).filter(v => v !== null && v > 0);
        const fallbackCount = countsAll.length ? Math.max(...countsAll) : null;
        return {
          day,
          peakIntensity,
          dayVolume,
          workingLoad: working ? working.workingLoad : null,
          workingCount: working ? working.bestCount : fallbackCount,
          entryCount: entries.length
        };
      });

    const items = [...itemBuckets.entries()]
      .map(([name, daysMap]) => {
        const sortedDays = [...daysMap.keys()].sort();
        const latestDay = sortedDays[sortedDays.length - 1];
        const latestEntries = daysMap.get(latestDay) ?? [];
        const prevDay = sortedDays.length >= 2 ? sortedDays[sortedDays.length - 2] : '';
        const prevEntries = prevDay ? (daysMap.get(prevDay) ?? []) : [];
        return { name, sortedDays, latestDay, latestEntries, prevDay, prevEntries };
      })
      .sort((a, b) => b.latestDay.localeCompare(a.latestDay) || b.latestEntries.length - a.latestEntries.length);

    return { daily, items };
  }

  function paintFigure(stats, target, span) {
    const frame = view === 'both'
      ? (svg.dataset.both || fullFrame)
      : (svg.dataset[view] || fullFrame);
    if (frame) svg.setAttribute('viewBox', frame);
    for (const path of svg.querySelectorAll('[data-view]')) {
      path.toggleAttribute('hidden', view !== 'both' && path.dataset.view !== view);
    }
    const byKey = new Map(stats.map(item => [item.key, item]));
    for (const path of svg.querySelectorAll('[data-shape]')) {
      if (view !== 'both' && path.dataset.view && path.dataset.view !== view) continue;
      const shape = path.dataset.shape;
      const sided = path.dataset.side ? byKey.get(`${shape}|${path.dataset.side}`) : undefined;
      const stat = sided ?? byKey.get(shape);
      const ownTarget = regionTargetFor(shape, target, span);
      path.dataset.band = String(heat(stat?.value ?? 0, ownTarget));
      path.dataset.selected = selected === shape ? 'true' : 'false';
      path.onclick = () => {
        selected = shape;
        userPicked = true;
        inspectorDismissed = false;
        redraw();
      };
    }
  }

  function renderUntrackedSuggestionCard(shapeId, label, ownTarget) {
    const raw = suggestionsMap && typeof suggestionsMap === 'object'
      ? (suggestionsMap[shapeId] ?? suggestionsMap[label])
      : null;
    const box = node('div', 'region-untracked-card');
    const titleRow = node('div', 'region-muscle-head');
    titleRow.append(
      node('strong', 'region-untracked-title', `${label} is untracked in this window`),
      node('span', 'region-readiness-badge is-untracked', `Target ${round1(ownTarget)}${unit ? ` ${unit}` : ''}`)
    );
    box.append(titleRow);

    const listItems = Array.isArray(raw)
      ? raw.map(item => String(item ?? '').trim()).filter(Boolean)
      : (typeof raw === 'string' && raw.trim() ? [raw.trim()] : []);

    if (listItems.length) {
      box.append(node('p', 'region-untracked-sub', 'Starter options to light up this region:'));
      const list = node('ul', 'region-suggestion-list');
      for (const entryText of listItems) {
        list.append(node('li', '', entryText));
      }
      box.append(list);
    } else {
      box.append(node('p', 'region-untracked-sub', 'Log an entry mapped to this region to begin tracking combined intensity and load progression.'));
    }
    return box;
  }

  function renderItemReadinessSection(items) {
    if (!items.length) return null;
    const wrap = node('div', 'region-progression-list');
    wrap.append(node('h4', '', 'Next-step readiness & latest sets'));

    const hasStepRules = stepTriggerCount !== null && stepTriggerCount > 0 &&
      stepTriggerSets !== null && stepTriggerSets > 0 &&
      stepIncrement !== null && stepIncrement > 0;

    for (const item of items) {
      const card = node('div', 'region-progression-card');
      const head = node('div', 'region-progression-head');
      const titleWrap = node('div', '');
      titleWrap.append(
        node('strong', 'region-progression-name', item.name),
        node('span', 'region-progression-date', ` · ${item.latestDay}`)
      );
      head.append(titleWrap);

      const working = pickWorkingGroup(item.latestEntries);
      if (working && hasStepRules) {
        const qualifying = working.counts.filter(c => c >= stepTriggerCount).length;
        const nextLoad = round1(working.workingLoad + stepIncrement);
        const ready = qualifying >= stepTriggerSets;
        const badge = node(
          'span',
          ready ? 'region-readiness-badge is-ready' : 'region-readiness-badge is-hold',
          ready
            ? `✓ Step up +${formatWithUnit(stepIncrement, loadUnit)} → ${formatWithUnit(nextLoad, loadUnit)}`
            : `Hold ${formatWithUnit(working.workingLoad, loadUnit)} · ${qualifying}/${stepTriggerSets} at ≥${stepTriggerCount}`
        );
        head.append(badge);
        card.append(head);

        const verdictText = ready
          ? `Next: ${formatWithUnit(nextLoad, loadUnit)} (${working.counts.join(', ')})`
          : `${working.counts.length ? working.counts.join(', ') : '—'}${countUnit ? ` ${countUnit}` : ''} · aim ${stepTriggerSets}×${stepTriggerCount} → ${formatWithUnit(nextLoad, loadUnit)}`;
        card.append(node('p', 'region-progression-verdict', verdictText));
      } else {
        card.append(head);
      }

      const setChips = node('div', 'region-set-chips');
      for (const [idx, entry] of item.latestEntries.entries()) {
        const parts = [];
        if (entry.load !== null && entry.load > 0 && entry.count !== null) {
          parts.push(`${formatWithUnit(entry.load, loadUnit)} × ${entry.count}`);
        } else if (entry.count !== null) {
          parts.push(formatWithUnit(entry.count, countUnit));
        } else if (entry.load !== null) {
          parts.push(formatWithUnit(entry.load, loadUnit));
        }
        const labelText = `#${idx + 1} ${parts.join(' ')}${entry.note ? ` (${entry.note})` : ''}`;
        const chip = node('span', entry.note ? 'region-set-chip has-note' : 'region-set-chip', labelText);
        setChips.append(chip);
      }
      card.append(setChips);

      wrap.append(card);
    }
    return wrap;
  }

  function renderInspectorPanel(picked, leftStat, rightStat, target, span, winFrom, winTo) {
    const panel = node('div', 'region-panel-content');
    const shapeId = selected || '';
    const label = shapeId ? displayLabel(shapeId) : 'Region';
    const value = picked?.value ?? 0;
    const ownTarget = shapeId ? regionTargetFor(shapeId, target, span) : target;
    const band = heat(value, ownTarget);
    const pct = ownTarget > 0 ? Math.round((value / ownTarget) * 100) : 0;

    const head = node('div', 'region-muscle-head');
    head.append(node('h3', '', label));
    const badge = node('span', 'region-pill', BAND_WORDS[band]);
    badge.dataset.band = String(band);
    head.append(badge);
    panel.append(head);

    if (ownTarget > 0) {
      const progressWrap = node('div', 'region-target-block');
      const progressMeta = node('div', 'region-target-meta');
      progressMeta.append(
        node('span', '', `${formatValue(value, unit)} / ${formatValue(round1(ownTarget), unit)}`),
        node('span', '', `${pct}% of ${span}d target`)
      );
      const track = node('div', 'region-progress');
      const fill = node('div', 'region-progress-fill');
      fill.dataset.band = String(band);
      setStyle(fill, { '--fill': `${Math.min(100, Math.max(0, pct))}%` });
      track.append(fill);
      progressWrap.append(progressMeta, track);
      panel.append(progressWrap);
    }

    const progFrom = (kind === 'today' || kind === '7') ? shiftDay(winTo, -59) : winFrom;
    const progression = collectRegionProgression(shapeId, progFrom, winTo);

    if (!picked || picked.entries === 0) {
      panel.append(renderUntrackedSuggestionCard(shapeId, label, ownTarget));
    }

    if (hasProgressionConfig && progression.daily.length > 0) {
      const latestDayPt = progression.daily[progression.daily.length - 1];
      const bestInt = Math.max(...progression.daily.map(d => d.peakIntensity));
      const firstInt = progression.daily[0].peakIntensity;
      const intDelta = progression.daily.length >= 2 ? round1(latestDayPt.peakIntensity - firstInt) : 0;
      const deltaNote = progression.daily.length >= 2
        ? `${intDelta >= 0 ? '+' : ''}${intDelta} vs ${progression.daily[0].day.slice(5)}`
        : `Peak ${round1(bestInt)}`;

      const pGrid = node('div', 'region-stat-grid');
      pGrid.append(
        statTile(
          'Latest',
          latestDayPt.workingLoad !== null
            ? `${formatWithUnit(latestDayPt.workingLoad, loadUnit)}${latestDayPt.workingCount !== null ? ` × ${latestDayPt.workingCount}` : ''}`
            : formatWithUnit(latestDayPt.workingCount, countUnit),
          latestDayPt.day.slice(5)
        ),
        statTile('Intensity', round1(latestDayPt.peakIntensity), deltaNote)
      );
      panel.append(pGrid);

      const chartTabs = node('div', 'region-tabs');
      chartTabs.setAttribute('role', 'tablist');
      const tabDefs = [
        ['intensity', 'Combined intensity'],
        ['dual', loadUnit || countUnit ? `Load & ${countUnit || 'count'}` : 'Load & count'],
        ['volume', 'Volume']
      ];
      for (const [modeId, modeLabel] of tabDefs) {
        const btn = node('button', 'region-tab', modeLabel);
        btn.type = 'button';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', chartMode === modeId ? 'true' : 'false');
        btn.addEventListener('click', () => {
          chartMode = modeId;
          redraw();
        });
        chartTabs.append(btn);
      }
      panel.append(chartTabs);

      if (chartMode === 'dual') {
        const dualPoints = progression.daily.map(d => ({
          day: d.day,
          primary: d.workingLoad,
          secondary: d.workingCount
        }));
        const dualEl = drawDualChart(dualPoints, loadUnit, countUnit, `${label} — load & ${countUnit || 'count'} over time`);
        if (dualEl) panel.append(dualEl);
      } else if (chartMode === 'volume') {
        const volPoints = progression.daily.map(d => ({ day: d.day, value: d.dayVolume }));
        const volEl = drawDailyChart(volPoints, '', `${label} — session volume over time`);
        if (volEl) panel.append(volEl);
      } else {
        const intPoints = progression.daily.map(d => ({ day: d.day, value: d.peakIntensity }));
        const intEl = drawDailyChart(intPoints, '', `${label} — combined intensity over time`);
        if (intEl) panel.append(intEl);
      }

      const readinessEl = renderItemReadinessSection(progression.items);
      if (readinessEl) panel.append(readinessEl);
    } else if (picked && picked.entries > 0) {
      const since = picked.last ? daysSince(picked.last, winTo) : null;
      const trendInfo = trendDisplay(picked.trend ?? '—');
      const grid = node('div', 'region-stat-grid');
      grid.append(
        statTile(capitalize(aggregation), formatValue(value, unit)),
        statTile('Entries', picked.entries),
        statTile('Active days', picked.sessions),
        statTile('Last date', picked.last || '—', since !== null ? `${since}d since` : ''),
        statTile('Trend', trendInfo.text)
      );
      panel.append(grid);

      const dailyPoints = [...picked.dayTotals.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, val]) => ({ day, value: val }));
      if (dailyPoints.length >= 1) {
        const chart = drawDailyChart(dailyPoints, unit, `Daily ${aggregation}`);
        if (chart) panel.append(chart);
      }
    }

    if (leftStat || rightStat) {
      const leftVal = leftStat?.value ?? 0;
      const rightVal = rightStat?.value ?? 0;
      const totalSide = leftVal + rightVal;
      const leftShare = totalSide > 0 ? Math.round((leftVal / totalSide) * 100) : 50;
      const sideBox = node('div', 'region-side-box');
      const sideLabels = node('div', 'region-balance-meta');
      sideLabels.append(
        node('span', '', `Left ${formatValue(leftVal, unit)}`),
        node('span', '', `Right ${formatValue(rightVal, unit)}`)
      );
      const sideBar = node('div', 'region-balance-bar');
      const sideLeft = node('div', 'region-balance-left');
      setStyle(sideLeft, { '--share': `${leftShare}%` });
      sideBar.append(sideLeft);
      sideBox.append(sideLabels, sideBar);
      panel.append(sideBox);
    }

    if (!hasProgressionConfig && picked && picked.dayTotals.size > 0) {
      const weeks = new Map();
      for (const [day, val] of picked.dayTotals) {
        const wk = weekKey(day);
        weeks.set(wk, round1((weeks.get(wk) ?? 0) + val));
      }
      if (weeks.size > 0) {
        const weekBox = node('div', 'region-week-box');
        weekBox.append(node('h4', '', 'Weekly totals'));
        const maxWeek = Math.max(...weeks.values(), 1);
        const weekList = node('div', 'region-week-bars');
        for (const [week, val] of [...weeks.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          const row = node('div', 'region-week-row');
          const barTrack = node('div', 'region-cell-bar');
          const barFill = node('div', 'region-cell-bar-fill');
          barFill.dataset.band = String(band);
          setStyle(barFill, { '--fill': `${Math.min(100, Math.round((val / maxWeek) * 100))}%` });
          barTrack.append(barFill);
          row.append(node('span', 'region-week-label', week), barTrack, node('strong', '', formatValue(val, unit)));
          weekList.append(row);
        }
        weekBox.append(weekList);
        panel.append(weekBox);
      }
    }

    return panel;
  }

  function redraw() {
    const win = windowFor(kind, from, to);
    const span = spanDays(win.from, win.to);
    const baseWeekly = Number(options.weeklyTarget ?? options.target ?? component?.target);
    const target = ((Number.isFinite(baseWeekly) && baseWeekly > 0 ? baseWeekly : 10) * span) / 7;
    latestTarget = target;

    const { stats, overallDaily, unmatchedItems } = aggregateWindow(win.from, win.to);
    const shapeIds = [...new Set([...svg.querySelectorAll('[data-shape]')].map(path => path.dataset.shape).filter(Boolean))].sort();
    const combined = stats.filter(item => !item.key.includes('|'));
    const byName = new Map(combined.map(item => [item.key, item]));
    latestByName = byName;

    const sortedActive = [...combined]
      .filter(item => item.value > 0 && shapeIds.includes(item.key))
      .sort((a, b) => b.value - a.value || displayLabel(a.key).localeCompare(displayLabel(b.key)));

    if (
      !selected ||
      (!userPicked && !(byName.get(selected)?.value > 0) && sortedActive.length > 0) ||
      (!shapeIds.includes(selected) && !byName.has(selected))
    ) {
      selected = sortedActive[0]?.key ?? '';
    }
    const autoInspect = Boolean(hasProgressionConfig && selected && !inspectorDismissed);
    board.dataset.inspected = (userPicked || autoInspect) ? 'true' : 'false';

    paintFigure(stats, target, span);
    updateHoverBanner(hoveredShape, span);

    const activeShapes = shapeIds.filter(id => (byName.get(id)?.value ?? 0) > 0);
    const inactiveShapes = shapeIds.filter(id => !activeShapes.includes(id));
    const totalEntries = combined.reduce((sum, item) => sum + item.entries, 0);
    const activeDays = new Set();
    for (const item of combined) for (const d of item.days) activeDays.add(d);
    const streak = streakEnding(activeDays);

    overviewStrip.replaceChildren();
    const summaryLine = node('div', 'region-summary-pills');
    const workedPill = node('span', 'region-summary-pill is-worked', `${activeShapes.length} tracked`);
    const untrackedPill = node(
      'button',
      highlightMode === 'untracked'
        ? 'region-summary-pill is-untracked-toggle is-active'
        : 'region-summary-pill is-untracked-toggle',
      `${inactiveShapes.length} untracked · ${highlightMode === 'untracked' ? 'showing on diagram' : 'show on diagram'}`
    );
    untrackedPill.type = 'button';
    untrackedPill.addEventListener('click', () => {
      setHighlightMode(highlightMode === 'untracked' ? 'heatmap' : 'untracked');
      redraw();
    });
    summaryLine.append(
      workedPill,
      untrackedPill,
      node('span', 'region-summary-hint', board.dataset.inspected === 'true' ? 'Tap any region to switch inspector' : 'Tap any region to inspect progression')
    );
    overviewStrip.append(summaryLine);

    if (unmatchedItems.size > 0) {
      const unmappedRow = node('div', 'region-leftout-row');
      const names = [...unmatchedItems.entries()].map(([n, c]) => `${n} (${c})`).slice(0, 6).join(', ');
      unmappedRow.append(node('span', 'region-leftout-label', `Unmapped items (${unmatchedItems.size}): ${names}`));
      overviewStrip.append(unmappedRow);
    }

    if (inactiveShapes.length > 0 && highlightMode === 'untracked') {
      const leftOutRow = node('div', 'region-leftout-row');
      leftOutRow.append(node('span', 'region-leftout-label', `Untracked (${inactiveShapes.length}):`));
      for (const shapeId of inactiveShapes) {
        const chip = node(
          'button',
          selected === shapeId ? 'region-leftout-chip is-selected' : 'region-leftout-chip',
          displayLabel(shapeId)
        );
        chip.type = 'button';
        chip.addEventListener('click', () => {
          selected = shapeId;
          userPicked = true;
          inspectorDismissed = false;
          redraw();
        });
        leftOutRow.append(chip);
      }
      overviewStrip.append(leftOutRow);
    }

    if (!hasProgressionConfig && overallDaily.length >= 2) {
      const overallChart = drawDailyChart(overallDaily, unit, `Overall daily ${aggregation}`);
      if (overallChart) overviewStrip.append(overallChart);
    }

    cards.replaceChildren(
      ...[
        ['Tracked regions', `${activeShapes.length} / ${shapeIds.length}`, `${shapeIds.length ? Math.round((activeShapes.length / shapeIds.length) * 100) : 0}% coverage`],
        ['Matched entries', String(totalEntries), `${span}d window`],
        ['Active days', String(activeDays.size), streak > 0 ? `${streak}-day streak` : 'No active streak'],
        ['Untracked regions', String(inactiveShapes.length), inactiveShapes.length === 0 ? '100% covered' : 'Tap Untracked gaps to highlight']
      ].map(([label, val, sub]) => {
        const card = node('div', 'region-card');
        card.append(node('span', 'region-card-label', label), node('strong', 'region-card-value', val), node('small', 'region-card-sub', sub));
        return card;
      })
    );

    const picked = byName.get(selected);
    const leftStat = stats.find(item => item.key === `${selected}|left`);
    const rightStat = stats.find(item => item.key === `${selected}|right`);
    tabBody.replaceChildren(renderInspectorPanel(picked, leftStat, rightStat, target, span, win.from, win.to));

    const shown = shapeIds.filter(shapeId => {
      const label = displayLabel(shapeId);
      const needle = query.trim().toLowerCase();
      if (needle && !label.toLowerCase().includes(needle) && !shapeId.toLowerCase().includes(needle)) return false;
      if (viewFilter === 'all') return true;
      const metaEntry = metaById.get(shapeId);
      return Boolean(metaEntry?.views?.has(viewFilter));
    }).map(shapeId => {
      const item = byName.get(shapeId);
      const ownTarget = regionTargetFor(shapeId, target, span);
      const val = item?.value ?? 0;
      return {
        id: shapeId,
        label: displayLabel(shapeId),
        value: val,
        target: ownTarget,
        entries: item?.entries ?? 0,
        sessions: item?.sessions ?? 0,
        last: item?.last ?? '',
        since: item?.last ? daysSince(item.last, win.to) : null,
        trend: item?.trend ?? '—',
        band: heat(val, ownTarget)
      };
    });

    shown.sort((leftItem, rightItem) => {
      const leftValue = leftItem[sortKey];
      const rightValue = rightItem[sortKey];
      const blank = v => v === null || v === undefined || v === '';
      if (blank(leftValue) && blank(rightValue)) return 0;
      if (blank(leftValue)) return 1;
      if (blank(rightValue)) return -1;
      const order = typeof leftValue === 'number' && typeof rightValue === 'number'
        ? leftValue - rightValue
        : String(leftValue).localeCompare(String(rightValue));
      return order * sortDir;
    });

    const headers = [
      ['Region', 'label'],
      ['Level', 'band'],
      [capitalize(aggregation), 'value'],
      ['Entries', 'entries'],
      ['Active days', 'sessions'],
      ['Last', 'last'],
      ['Days since', 'since'],
      ['Trend', 'trend']
    ];

    const sheet = node('table', 'region-sheet region-dist-sheet');
    const thead = node('thead');
    const headRow = node('tr');
    for (const [label, key] of headers) {
      const th = node('th');
      const indicator = sortKey === key ? (sortDir > 0 ? ' ↑' : ' ↓') : '';
      const button = node('button', '', `${label}${indicator}`);
      button.type = 'button';
      button.addEventListener('click', () => {
        sortDir = sortKey === key ? -sortDir : key === 'label' ? 1 : -1;
        sortKey = key;
        redraw();
      });
      th.append(button);
      headRow.append(th);
    }
    thead.append(headRow);

    const tbody = node('tbody');
    if (!shown.length) {
      const emptyRow = node('tr');
      const td = node('td', 'region-empty-cell', 'No regions match the current filter.');
      td.colSpan = headers.length;
      emptyRow.append(td);
      tbody.append(emptyRow);
    } else {
      for (const item of shown) {
        const isRowSelected = selected === item.id;
        const tr = node('tr', isRowSelected ? 'region-dist-row is-selected' : 'region-dist-row');
        tr.dataset.region = item.id;
        tr.dataset.muscle = item.id;
        tr.tabIndex = 0;
        tr.setAttribute('aria-selected', isRowSelected ? 'true' : 'false');
        const activate = () => {
          selected = item.id;
          userPicked = true;
          inspectorDismissed = false;
          redraw();
        };
        tr.addEventListener('click', activate);
        tr.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            activate();
          }
        });

        const levelPill = node('span', 'region-pill', BAND_WORDS[item.band]);
        levelPill.dataset.band = String(item.band);

        const valCell = node('div', 'region-set-cell');
        valCell.append(node('span', '', `${formatValue(item.value, unit)} / ${formatValue(round1(item.target), unit)}`));
        const miniBar = node('div', 'region-cell-bar');
        const miniFill = node('div', 'region-cell-bar-fill');
        miniFill.dataset.band = String(item.band);
        const pct = item.target > 0 ? Math.min(100, Math.round((item.value / item.target) * 100)) : 0;
        setStyle(miniFill, { '--fill': `${pct}%` });
        miniBar.append(miniFill);
        valCell.append(miniBar);

        const trendInfo = trendDisplay(item.trend);
        const trendPill = node('span', 'region-trend', trendInfo.text);
        trendPill.dataset.trend = trendInfo.code;

        const cells = [
          node('strong', '', item.label),
          levelPill,
          valCell,
          String(item.entries),
          String(item.sessions),
          item.last || '—',
          item.since === null ? '—' : String(item.since),
          trendPill
        ];
        for (const cell of cells) {
          const td = node('td');
          if (cell && typeof cell === 'object' && 'nodeType' in cell) td.append(cell);
          else td.textContent = String(cell);
          tr.append(td);
        }
        tbody.append(tr);
      }
    }
    sheet.append(thead, tbody);
    distTableWrap.replaceChildren(sheet);

    const quiet = shown.filter(item => item.band === 0).map(item => item.label);
    const low = shown.filter(item => item.band === 1).map(item => item.label);
    const summaryParts = [];
    summaryParts.push(quiet.length ? `Untracked (${quiet.length}): ${quiet.join(', ')}` : 'Every region in this list has at least one entry.');
    if (low.length) summaryParts.push(`Low band (${low.length}): ${low.join(', ')}`);
    distSummary.textContent = summaryParts.join(' · ');
  }

  const moreDetails = node('details', 'region-more-details');
  const moreSummary = node('summary', 'region-more-summary', 'Detailed coverage table & all regions');
  const moreBody = node('div', 'region-more-body');
  moreBody.append(cards, distribution, notes);
  moreDetails.append(moreSummary, moreBody);

  root.append(toolbar, custom, board, overviewStrip, moreDetails);
  redraw();
  return root;
}
