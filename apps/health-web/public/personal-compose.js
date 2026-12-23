/**
 * Personal adaptive compose page.
 *
 * This is the signed-in personal dashboard's chat-to-draft journey. It asks the
 * personal adaptive composer for a page, renders the preview from the owner's own
 * records, and saves the result as a draft revision in `personal_layouts`. It
 * never touches the release-pinned active dashboard and it never writes domain
 * rows from a preview.
 */

import { drawLego } from './legos/draw.js';
import { mountA2uiSurface } from './a2ui-render.js';
import { mountChart } from './personal-chat-chart.js';
import { localSpeech, playVoiceCue, preferredStudioVoice, speakLocally, speaksTypedReplies, stopSpeaking } from './personal-speech.js';
import { bargeInEnabled, isBargeInCandidate, isBackchannel, isBargeInPhrase, isLikelyEcho, isStopIntent, rangeControlVisible, splitSpokenReply, voiceSettings } from './personal-voice.js';

const byId = id => document.getElementById(id);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function dateFor(when) {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  if (when !== 'yesterday') return today;
  const date = new Date(today + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

const node = (tag, className = '', text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};

async function api(path, data, options = {}) {
  const request = data === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data)
  };
  if (options.signal) request.signal = options.signal;
  else if (path === '/api/adaptive/plan' || path === '/api/adaptive/chat' || path === '/api/chat') {
    request.signal = globalThis.AbortSignal.timeout(120000);
  }
  const response = await fetch(path, request);
  if (response.status === 401) stopVoice(false);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.body = result;
    throw error;
  }
  return result;
}

function day() {
  const value = byId('day')?.value;
  return { localDate: value || dateFor('today'), timeZone: zone };
}

function selectedModel() {
  return byId('compose-model')?.value || 'auto';
}

function formatValue(value, unit = '', format = '', options = {}) {
  if (value === null || value === undefined || value === '') return '—';
  const clock = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim());
  if (clock) {
    const hour = Number(clock[1]);
    const minute = Number(clock[2]);
    if (hour <= 23 && minute <= 59) {
      const suffix = hour >= 12 ? 'PM' : 'AM';
      return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${suffix}`;
    }
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    const unitStr = String(unit ?? '').trim();
    const isMinorUnit = unitStr === 'minorUnits'
      || /minor|paise|cents/i.test(unitStr)
      || (!unitStr && format === 'currency' && options?.minorUnits === true);
    const scaled = isMinorUnit ? numeric / 100 : numeric;
    if (/^[A-Z]{3}$/.test(unitStr)) {
      try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency: unitStr, maximumFractionDigits: 2 }).format(scaled);
      } catch {
        // Not an ISO 4217 currency code; format as standard unit below
      }
    }
    if (/^[₹$€£¥₩₪₫₱₦₴฿]$/.test(unitStr)) {
      const absText = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(Math.abs(scaled));
      return scaled < 0 ? `−${unitStr}${absText}` : `${unitStr}${absText}`;
    }
    if (isMinorUnit) {
      const currency = /cents/i.test(unitStr)
        ? 'USD'
        : (typeof options?.currency === 'string' && /^[A-Z]{3}$/.test(options.currency) ? options.currency : 'INR');
      try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(scaled);
      } catch {
        return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(scaled);
      }
    }
    if (format === 'currency') {
      if (typeof options?.currency === 'string' && /^[A-Z]{3}$/.test(options.currency)) {
        try {
          return new Intl.NumberFormat(undefined, { style: 'currency', currency: options.currency, maximumFractionDigits: 2 }).format(scaled);
        } catch {
          // Fallback below
        }
      }
      return new Intl.NumberFormat(undefined, {
        minimumFractionDigits: Number.isInteger(scaled) ? 0 : 2,
        maximumFractionDigits: 2
      }).format(scaled);
    }
    const text = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(numeric);
    return unitStr ? `${text} ${unitStr}` : text;
  }
  return String(value);
}

function aggregate(rows, field, kind) {
  const values = rows.map(row => numericValue(row[field])).filter(value => value !== null);
  if (!values.length) return null;
  if (kind === 'latest') return values.at(-1);
  if (kind === 'average') return values.reduce((sum, value) => sum + value, 0) / values.length;
  return values.reduce((sum, value) => sum + value, 0);
}

function numericValue(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function svgNode(tag, attributes) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function shortPeriod(value) {
  const text = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(text));
}

function prefersReducedMotion() {
  return globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function markDrawn(element) {
  if (!prefersReducedMotion()) element.classList.add('compose-draw');
  return element;
}

function localImageSrc(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || /[\s\\]/.test(text) || text.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(text)) return '';
  if (text.startsWith('/') || text.startsWith('./') || text.startsWith('../') || text.includes('/') || /\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test(text)) return text;
  return '';
}

function remoteImageUrl(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return text.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(text);
}

function drawBar(component, rows) {
  if (typeof component.valueField === 'string' && !component.yField) {
    const value = aggregate(rows, component.valueField, component.aggregation || 'latest');
    const target = Number(component.target);
    const ratio = value !== null && target > 0 ? Math.max(0, Math.min(1, value / target)) : 0;
    const wrap = node('div', 'compose-bars');
    const bar = node('div', 'compose-bar-track');
    const fill = node('div', 'compose-bar-fill');
    fill.style.width = `${ratio * 100}%`;
    bar.append(fill);
    wrap.append(node('p', 'compose-kpi', value === null ? '—' : formatValue(value, component.unit)), bar);
    return wrap;
  }
  return barChart(component, rows);
}

function drawLine(component, rows) {
  return lineChart(component, rows);
}

function drawArea(component, rows) {
  const wrap = node('div', 'compose-trend');
  const values = rows.map(row => numericValue(row[component.yField])).filter(value => value !== null);
  if (!values.length) {
    wrap.append(node('p', 'compose-empty-state', 'No observations in this period.'));
    return wrap;
  }
  const width = 540;
  const height = 120;
  const pad = 12;
  const low = Math.min(...values);
  const high = Math.max(...values);
  const span = high === low ? 1 : high - low;
  const points = values.map((value, index) => {
    const x = values.length === 1 ? width / 2 : pad + index / (values.length - 1) * (width - pad * 2);
    const y = height - pad - (value - low) / span * (height - pad * 2);
    return [x, y];
  });
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Area' });
  const surface = `${points[0][0]},${height - pad} ${points.map(point => point.join(',')).join(' ')} ${points.at(-1)[0]},${height - pad}`;
  svg.append(svgNode('polygon', { points: surface, fill: 'var(--plot)', 'fill-opacity': '0.35' }));
  wrap.append(svg);
  return wrap;
}

function drawArc(component, rows) {
  const field = component.valueField || component.yField;
  const value = field ? aggregate(rows, field, 'latest') : null;
  const target = Number(component.target);
  const ratio = value === null ? 0 : target > 0 ? Math.max(0, Math.min(1, value / target)) : Math.max(0, Math.min(1, Number(value) / 100));
  const label = value === null ? '—' : target > 0 ? `${Math.round(ratio * 100)}%` : formatValue(value);
  const ring = node('div', 'compose-ring', label);
  ring.style.setProperty('--ratio', String(Number.isFinite(ratio) ? ratio : 0));
  return ring;
}

function drawDot(component, rows) {
  const numeric = rows.some(row => numericValue(row[component.xField]) !== null && numericValue(row[component.yField]) !== null);
  if (numeric) return pointPlot(component, rows);
  const wrap = node('div', 'compose-dots');
  for (const row of rows.slice(0, 31)) {
    const dot = node('span', 'compose-dot', String(row[component.xField] ?? ''));
    dot.title = formatValue(row[component.yField], component.unit);
    wrap.append(dot);
  }
  if (!wrap.childElementCount) wrap.append(node('p', 'compose-empty-state', 'No points in this period.'));
  return wrap;
}

function drawText(component, rows) {
  if (component.valueField && component.target != null) {
    const target = Number(component.target);
    const word = component.draw === 'goal' ? 'Goal' : 'Target';
    return node('p', 'compose-note', target > 0 ? `${word} ${formatValue(target, component.unit)}` : `Set a ${word.toLowerCase()}`);
  }
  const note = rows.slice(0, 3).map(row => `${row[component.xField] ?? ''}: ${formatValue(row[component.yField])}`).join(' · ') || 'No rows.';
  return node('p', 'compose-note', note);
}

function drawCell(component, rows) {
  const grid = node('div', 'compose-calendar');
  for (const row of rows.slice(0, 31)) grid.append(node('div', 'compose-calendar-day', `${row[component.xField] ?? ''}\n${formatValue(row[component.yField])}`));
  if (!grid.childElementCount) grid.append(node('p', 'compose-empty-state', 'No days in this period.'));
  return grid;
}

function drawAxis(component) {
  const wrap = node('div', 'compose-trend');
  const svg = svgNode('svg', { viewBox: '0 0 540 160', class: 'compose-chart', role: 'img', 'aria-label': 'Axis' });
  svg.append(svgNode('line', { x1: 36, y1: 16, x2: 36, y2: 132, stroke: 'var(--axis)', 'stroke-width': '1.5' }));
  svg.append(svgNode('line', { x1: 36, y1: 132, x2: 520, y2: 132, stroke: 'var(--axis)', 'stroke-width': '1.5' }));
  const yName = svgNode('text', { x: 8, y: 78, class: 'compose-axis-label' });
  yName.textContent = component.yField || 'y';
  const xName = svgNode('text', { x: 460, y: 152, class: 'compose-axis-label' });
  xName.textContent = component.xField || 'x';
  svg.append(yName, xName);
  wrap.append(svg);
  return wrap;
}

function drawImage(component, rows) {
  const grid = node('div', 'compose-photos');
  const yField = component.yField;
  const columnField = component.columns?.[0]?.field;
  for (const row of rows.slice(0, 12)) {
    const seen = new Set();
    for (const value of [row.image, yField ? row[yField] : undefined, columnField ? row[columnField] : undefined]) {
      if (remoteImageUrl(value)) continue;
      const src = localImageSrc(value);
      if (!src || seen.has(src)) continue;
      seen.add(src);
      const img = document.createElement('img');
      img.className = 'compose-photo';
      img.alt = typeof component.title === 'string' ? component.title : '';
      img.src = src;
      grid.append(img);
    }
  }
  if (!grid.childElementCount) grid.append(node('p', 'compose-empty-state', 'No pictures in these rows.'));
  return grid;
}

function drawMap(component, rows) {
  return pointPlot(component, rows);
}

function cameraPicker(grid) {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/*';
  picker.capture = 'environment';
  picker.addEventListener('change', () => {
    const file = picker.files?.[0];
    if (!file) return;
    picker.value = '';
    grid.prepend(node('p', 'compose-note', 'This photo was not saved.'));
  });
  return picker;
}

function cardSize(component) {
  const named = component?.placement?.size || component?.size;
  if (named === 'full' || named === 'two-thirds' || named === 'half' || named === 'third' || named === 'quarter') return named;
  const span = Number(component?.placement?.span);
  if (span === 8) return 'two-thirds';
  if (span === 6) return 'half';
  if (span === 4) return 'third';
  if (span === 3) return 'quarter';
  return 'full';
}

function applyCardTone(card, component) {
  const tone = component?.options?.tone;
  if (tone === 'good' || tone === 'danger' || tone === 'warn') card.dataset.tone = tone;
}

function relationForGoal(value, target, comparator, targetHigh) {
  if (comparator === 'between') {
    return value >= target && value <= (targetHigh ?? target) ? 'inside' : 'outside';
  }
  if (value === target) return 'met';
  return value > target ? 'over' : 'under';
}

function goalSatisfied(relation, comparator) {
  if (comparator === 'between') return relation === 'inside';
  if (comparator === 'at-least') return relation === 'met' || relation === 'over';
  return relation === 'met' || relation === 'under';
}

function targetFromText(text) {
  if (typeof text !== 'string') return undefined;
  const match = / of ([\d,.]+)(?:[–-]([\d,.]+))?\s*$/.exec(text.trim());
  if (!match) return undefined;
  const value = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(value) ? value : undefined;
}

function metricGoalTone(metric, component) {
  if (component?.options?.tone) return component.options.tone;
  const comparator = component?.goalComparator;
  if (!comparator) return undefined;
  const value = Number(String(metric.value).replace(/,/g, ''));
  const target = component?.target ?? targetFromText(component?.text);
  if (!Number.isFinite(value) || target === undefined) return undefined;
  const high = component?.targetHigh;
  const relation = relationForGoal(value, target, comparator, high);
  return goalSatisfied(relation, comparator) ? 'good' : 'danger';
}

function orderComponentsByPlacement(components) {
  return (Array.isArray(components) ? components : [])
    .map((component, index) => {
      const rawRow = Number(component?.placement?.row);
      const hasRow = Number.isFinite(rawRow) && rawRow > 0;
      const rawCol = Number(component?.placement?.column);
      const col = Number.isFinite(rawCol) && rawCol > 0 ? rawCol : 1;
      return {
        component,
        index,
        row: hasRow ? rawRow : Number.MAX_SAFE_INTEGER,
        col
      };
    })
    .sort((left, right) => left.row - right.row || left.col - right.col || left.index - right.index)
    .map(entry => entry.component);
}

function applyComponentPlacement(card, component) {
  if (!card || !component) return;
  const size = cardSize(component);
  card.dataset.size = size;
  const span = Math.min(12, Math.max(1, Number(component.placement?.span) || 12));
  const column = Math.min(12, Math.max(1, Number(component.placement?.column) || 1));
  const rawRow = Number(component.placement?.row);
  const hasRow = Number.isFinite(rawRow) && rawRow > 0;
  const mobileSpan = Number(component.placement?.mobileSpan) === 6 ? 6 : 12;

  card.dataset.span = String(span);
  card.dataset.column = String(column);
  if (hasRow) card.dataset.row = String(rawRow);
  else delete card.dataset.row;

  card.style.boxSizing = 'border-box';
  card.style.flex = '';
  card.style.width = '';
  card.style.maxWidth = '';
  card.style.left = '';
  card.style.top = '';
  card.style.height = '';
  card.style.position = '';

  card.style.setProperty('--grid-col', String(column));
  card.style.setProperty('--column', String(column));
  card.style.setProperty('--grid-span', String(span));
  card.style.setProperty('--span', String(span));
  card.style.setProperty('--mobile-span', String(mobileSpan));
  if (hasRow) {
    card.style.setProperty('--grid-row', String(rawRow));
    card.style.setProperty('--row', String(rawRow));
    card.style.gridRow = String(rawRow);
  } else {
    card.style.removeProperty('--grid-row');
    card.style.removeProperty('--row');
    card.style.gridRow = '';
  }
  card.style.gridColumn = `${column} / span ${span}`;

  const lego = String(component.lego || '');
  if (!lego.includes('metric-summary')) {
    card.dataset.fit = lego.includes('heading') ? 'banner'
      : lego.includes('table') ? 'sheet'
      : lego.includes('chart') || lego.includes('area') ? 'chart'
      : 'metric';
  }
}

function applyCardSize(card, component) {
  applyComponentPlacement(card, component);
}

function sizeGrid(grid) {
  if (!grid) return;
  grid.style.display = '';
  grid.style.flexWrap = '';
  grid.style.alignItems = '';
  grid.style.gap = '';
}

const shapesFromDrawName = {
  goal: ['bar', 'text'],
  ring: ['arc', 'text'],
  calendar: ['cell'],
  dots: ['dot'],
  scatter: ['dot'],
  area: ['area']
};

function shapesFromDraw(component) {
  if (component.draw === 'recipe') return Array.isArray(component.recipe) ? component.recipe : [];
  const named = shapesFromDrawName[component.draw];
  if (!named) return null;
  return Array.isArray(component.recipe) && component.recipe.length ? component.recipe : named;
}

const recipeDraw = {
  bar: drawBar,
  line: drawLine,
  area: drawArea,
  arc: drawArc,
  ring: drawArc,
  dot: drawDot,
  text: drawText,
  cell: drawCell,
  axis: drawAxis,
  image: drawImage
};

function drawRecipe(component, rows) {
  const wrap = node('div', 'compose-recipe');
  const shapes = Array.isArray(component?.recipe) ? component.recipe : [];
  const safeRows = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  const xField = typeof component?.xField === 'string' ? component.xField : '';
  const yField = typeof component?.yField === 'string' ? component.yField : '';
  const chart = component && typeof component === 'object' ? { ...component, xField, yField } : { xField, yField };
  for (const shape of shapes) {
    const draw = recipeDraw[shape];
    if (!draw) continue;
    try {
      wrap.append(markDrawn(draw(chart, safeRows)));
    } catch {
      wrap.append(markDrawn(node('p', 'compose-note', 'This shape is missing a field.')));
    }
  }
  return wrap;
}

function pointPlot(component, rows) {
  const wrap = node('div', 'compose-trend');
  const points = rows.map(row => ({ x: numericValue(row[component.xField]), y: numericValue(row[component.yField]) })).filter(point => point.x !== null && point.y !== null);
  if (!points.length) {
    wrap.append(node('p', 'compose-empty-state', 'No points in this period.'));
    return wrap;
  }
  const width = 540, height = 188, pad = 24;
  const xs = points.map(point => point.x), ys = points.map(point => point.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const span = (min, max) => max === min ? 1 : max - min;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'group', 'aria-label': component.title });
  if (component.draw === 'places') {
    for (let index = 1; index <= 3; index += 1) {
      const at = pad + (width - pad * 2) * index / 4;
      svg.append(svgNode('line', { x1: at, y1: pad, x2: at, y2: height - pad, class: 'compose-chart-guide' }));
      svg.append(svgNode('line', { x1: pad, y1: pad + (height - pad * 2) * index / 4, x2: width - pad, y2: pad + (height - pad * 2) * index / 4, class: 'compose-chart-guide' }));
    }
    const longitude = svgNode('text', { x: width / 2, y: height - 6, 'text-anchor': 'middle', class: 'compose-axis-label' });
    longitude.textContent = 'longitude';
    const latitude = svgNode('text', { x: 11, y: height / 2, 'text-anchor': 'middle', transform: `rotate(-90 11 ${height / 2})`, class: 'compose-axis-label' });
    latitude.textContent = 'latitude';
    svg.append(longitude, latitude);
  }
  for (const point of points) {
    const cx = pad + (point.x - minX) / span(minX, maxX) * (width - pad * 2);
    const cy = height - pad - (point.y - minY) / span(minY, maxY) * (height - pad * 2);
    const marker = svgNode('circle', { cx, cy, r: 5, class: 'compose-trend-point' });
    const title = svgNode('title', {});
    title.textContent = `${point.x}, ${point.y}`;
    marker.append(title);
    svg.append(marker);
  }
  wrap.append(svg);
  return wrap;
}

function lineChart(component, rows, raw = false) {
  const wrap = node('div', 'compose-trend');
  const sample = rows.find(row => row && typeof row === 'object') || {};
  const xField = component.xField || (raw ? (Object.keys(sample).find(k => /^\d{4}-\d{2}-\d{2}/.test(String(sample[k] ?? ''))) || 'localDate') : '');
  const yField = component.yField || (raw ? (Object.keys(sample).find(k => k !== xField && k !== 'observed' && typeof sample[k] === 'number') || 'value') : '');
  const values = rows.map(row => raw && row.observed === false ? null : numericValue(row[yField]));
  const observed = values.filter(value => value !== null);
  if (!observed.length) {
    wrap.append(node('p', 'compose-empty-state', 'No observations in this period.'));
    return wrap;
  }
  const width = 540, height = 188, left = 42, right = 14, top = 15, bottom = 25;
  const min = Math.min(...observed), max = Math.max(...observed);
  const padding = max === min ? Math.max(Math.abs(max) * .01, .1) : (max - min) * .12;
  const zeroBase = component.options?.zeroBaseline === true || component.options?.yStart === 'zero';
  const low = zeroBase ? Math.min(0, min) : min - padding, high = max + padding;
  const y = value => height - bottom - (value - low) / (high - low) * (height - top - bottom);
  const x = index => rows.length === 1 ? (width + left - right) / 2
    : left + index / (rows.length - 1) * (width - left - right);
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'group', 'aria-label': component.title });
  const gradientId = `trend-${globalThis.crypto.randomUUID()}`;
  const defs = svgNode('defs', {});
  const gradient = svgNode('linearGradient', { id: gradientId, x2: '0%', y2: '100%' });
  gradient.append(svgNode('stop', { offset: '0%', class: 'compose-area-top' }), svgNode('stop', { offset: '100%', class: 'compose-area-bottom' }));
  defs.append(gradient);
  svg.append(defs);
  for (let index = 0; index < 3; index += 1) {
    const value = low + (high - low) * index / 2;
    const axisY = y(value);
    svg.append(svgNode('line', { x1: left, y1: axisY, x2: width - right, y2: axisY, class: 'compose-chart-guide' }));
    const label = svgNode('text', { x: left - 7, y: axisY + 4, 'text-anchor': 'end', class: 'compose-axis-label' });
    label.textContent = formatValue(value);
    svg.append(label);
  }
  const runs = [];
  let run = [];
  const points = [];
  values.forEach((value, index) => {
    if (value === null) {
      if (run.length) runs.push(run);
      run = [];
      return;
    }
    const point = { value, x: x(index), y: y(value), date: shortPeriod(rows[index][xField]) };
    run.push(point);
    points.push(point);
  });
  if (run.length) runs.push(run);
  for (const segment of runs) {
    if (segment.length < 2) continue;
    const path = segment.map(point => `${point.x},${point.y}`).join(' ');
    const base = height - bottom;
    svg.append(svgNode('polygon', { points: `${segment[0].x},${base} ${path} ${segment.at(-1).x},${base}`, fill: `url(#${gradientId})` }));
    svg.append(svgNode('polyline', { points: path, class: 'compose-trend-line' }));
  }
  const summary = node('div', 'compose-trend-summary');
  summary.setAttribute('role', 'status');
  summary.setAttribute('aria-live', 'polite');
  const readout = node('span', 'compose-trend-value');
  const date = node('span', 'compose-trend-date');
  summary.append(readout, date);
  const inspect = point => {
    readout.textContent = formatValue(point.value, component.unit);
    date.textContent = point.date;
  };
  const latest = points.at(-1);
  const markers = [];
  for (const point of points) {
    const label = `${point.date}: ${formatValue(point.value, component.unit)}`;
    const marker = svgNode('circle', { cx: point.x, cy: point.y, r: point === latest ? 5 : 4, tabindex: 0, role: 'img', 'aria-label': label, class: 'compose-trend-point' });
    const title = svgNode('title', {});
    title.textContent = label;
    marker.append(title);
    marker.addEventListener('focus', () => inspect(point));
    marker.addEventListener('pointerenter', () => inspect(point));
    marker.addEventListener('pointerdown', () => inspect(point));
    svg.append(marker);
    markers.push(marker);
  }
  markers.forEach((marker, index) => marker.addEventListener('keydown', event => {
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? index + 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? index - 1
        : event.key === 'Home' ? 0 : event.key === 'End' ? markers.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    markers[Math.max(0, Math.min(markers.length - 1, next))].focus();
  }));
  const firstDate = shortPeriod(rows[0][xField]), lastDate = shortPeriod(rows.at(-1)[xField]);
  const range = node('div', 'compose-trend-range');
  range.append(node('span', '', firstDate), node('span', '', firstDate === lastDate ? '' : lastDate));
  inspect(latest);
  const missing = rows.length - observed.length;
  wrap.append(summary, svg, range, node('p', 'compose-note', `${observed.length} observation${observed.length === 1 ? '' : 's'}${missing ? ` · ${missing} missing` : ''}`));
  return wrap;
}
function barChart(component, rows) {
  const wrap = node('div', 'compose-bars');
  const plotted = rows.filter(row => numericValue(row[component.yField]) !== null).slice(0, 12);
  const values = plotted.map(row => Math.abs(numericValue(row[component.yField])));
  const max = Math.max(...values, 1);
  for (const row of plotted) {
    const value = Number(row[component.yField]);
    const bar = node('div', 'compose-bar');
    bar.append(node('span', '', String(row[component.xField] ?? '')));
    const track = node('div', 'compose-bar-track');
    const fill = node('div', 'compose-bar-fill');
    fill.style.width = `${Math.max(0, Math.min(100, (Math.abs(value) / max) * 100))}%`;
    track.append(fill);
    bar.append(track);
    const display = formatValue(value, component.unit || '', component.format || '', {
      currency: row?.currency,
      minorUnits: component.options?.minorUnits === true
    });
    bar.append(node('span', '', display));
    wrap.append(bar);
  }
  if (!plotted.length) wrap.append(node('p', 'compose-empty-state', 'No recorded rows in this period. No data is not the same as zero.'));
  return wrap;
}

function dataTable(component, rows) {
  const wrap = node('div', 'compose-table-wrap');
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', component.title);
  const table = node('table', 'compose-table');
  const thead = node('thead');
  const headRow = node('tr');
  for (const column of component.columns) headRow.append(node('th', '', column.label));
  thead.append(headRow);
  const tbody = node('tbody');
  for (const row of rows.slice(0, 50)) {
    const tr = node('tr');
    for (const column of component.columns) {
      tr.append(node('td', '', formatValue(row[column.field], column.unit || '', column.format || '', {
        currency: row?.currency,
        minorUnits: component.options?.minorUnits === true || column.minorUnits === true
      })));
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  if (!rows.length) wrap.append(node('p', 'compose-empty-state', 'No recorded rows in this period. No data is not the same as zero.'));
  return wrap;
}

function formPlaceholder(component) {
  if (!component?.tracker) return 'Add a value';
  const fields = Array.isArray(component.fields) ? component.fields : [];
  const dated = new Set(['date', 'date-time', 'month', 'time']);
  const labeled = fields.find(field => field && typeof field.label === 'string' && field.label.trim() && !dated.has(String(field.type || '')));
  return labeled ? labeled.label.trim() : String(component.tracker);
}

const formulaView = { spec: null, targetId: 'compose-grid' };
let formulaTarget = null;

const SERIES_CHARTS = new Set(['ui.line-chart@1', 'ui.bar-chart@1', 'ui.area@1']);

function seriesCalculation(component) {
  if (!SERIES_CHARTS.has(component?.lego)) return null;
  const query = formulaView.spec?.queries?.find(item => item.id === component.query);
  if (!query || query.source !== 'tables.series@1') return null;
  const table = query.params?.name;
  if (typeof table !== 'string' || !table) return null;
  let request = query.params?.request;
  if (typeof request === 'string') {
    try { request = JSON.parse(request); } catch { return null; }
  }
  const name = request?.name;
  if (typeof name !== 'string' || !name) return null;
  return { table, name };
}

function formulaTargetFrom(component) {
  const series = seriesCalculation(component);
  if (series) return series;
  const name = component?.calculation;
  const table = component?.table;
  if (typeof name === 'string' && name && typeof table === 'string' && table) return { table, name };
  return null;
}

const FORMULA_ICON = '∑';

function formulaIconButton(series) {
  const button = node('button', 'card-formula', FORMULA_ICON);
  button.type = 'button';
  button.title = 'Edit formula';
  button.setAttribute('aria-label', `Edit formula for ${series.name}`);
  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    void openFormula(series);
  });
  return button;
}

function bindFormulaDialog() {
  const dialog = byId('formula-dialog');
  const form = byId('formula-form');
  if (!dialog || !form || dialog.dataset.bound === 'true') return;
  dialog.dataset.bound = 'true';
  byId('formula-cancel')?.addEventListener('click', () => dialog.close());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const error = byId('formula-error');
    if (error) error.textContent = '';
    const target = formulaTarget;
    const view = { spec: formulaView.spec, targetId: formulaView.targetId };
    if (!target) return;
    try {
      await api('/api/adaptive/calculations', {
        table: target.table,
        name: target.name,
        expression: byId('formula-expression')?.value ?? ''
      });
      dialog.close();
      if (view.spec) await renderSpec(view.spec, view.targetId, view.targetId === 'compose-grid' ? { keepShown: true } : {});
    } catch (err) {
      if (error) error.textContent = err?.message || 'Could not save the formula.';
    }
  });
}

async function openFormula(series) {
  bindFormulaDialog();
  formulaTarget = series;
  const title = byId('formula-title');
  if (title) title.textContent = series.name;
  const box = byId('formula-expression');
  const list = byId('formula-input-list');
  const chips = byId('formula-input-chips');
  const hint = byId('formula-hint');
  if (box) box.value = '';
  if (list) list.replaceChildren();
  if (chips) chips.replaceChildren();
  if (hint) hint.textContent = 'Loading…';
  const error = byId('formula-error');
  if (error) error.textContent = '';
  byId('formula-dialog')?.showModal();
  try {
    const params = new URLSearchParams({ table: series.table, name: series.name });
    const response = await fetch(`/api/adaptive/calculations?${params}`);
    const detail = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(detail.error || 'Could not load the formula.');
    if (box) box.value = detail.expression ?? '';
    const names = Array.isArray(detail.inputNames) ? detail.inputNames : [];
    if (list) {
      for (const name of names) {
        const option = document.createElement('option');
        option.value = name;
        list.append(option);
      }
    }
    if (chips) {
      for (const name of names) {
        const chip = node('button', 'formula-chip', name);
        chip.type = 'button';
        chip.addEventListener('click', () => {
          if (!box) return;
          const start = box.selectionStart ?? box.value.length;
          const end = box.selectionEnd ?? start;
          const next = `${box.value.slice(0, start)}${name}${box.value.slice(end)}`;
          box.value = next;
          const caret = start + name.length;
          box.focus();
          box.setSelectionRange(caret, caret);
        });
        chips.append(chip);
      }
    }
    if (hint) {
      const unit = detail.unit ? ` (${detail.unit})` : '';
      hint.textContent = names.length
        ? `Inputs${unit}: ${names.join(', ')}. Names must match exactly.`
        : `No inputs on this formula${unit}.`;
    }
  } catch (err) {
    if (hint) hint.textContent = 'Use the inputs this formula already has. A missing input stays blank.';
    if (error) error.textContent = err?.message || 'Could not load the formula.';
  }
}

function appendSeriesFormula(card, component) {
  const series = formulaTargetFrom(component);
  if (!series) return;
  const tools = card.querySelector('.card-tools');
  const button = formulaIconButton(series);
  if (tools) tools.append(button);
  else card.append(button);
}

function metricSentence(text) {
  if (typeof text !== 'string') return null;
  const missing = /^(.*?)\s+needs:\s+.+$/.exec(text.trim());
  if (missing) return { label: missing[1], value: '—', note: 'Missing', missing: true };
  const ready = /^(.*?):\s+(-?\d[\d,]*(?:\.\d+)?)(?:\s+(.+))?$/.exec(text.trim());
  if (!ready) return null;
  const rest = ready[3] ?? '';
  const of = rest.match(/^(.*?)\s+of\s+(.+)$/);
  return {
    label: ready[1],
    value: ready[2],
    unit: (of ? of[1] : rest).trim(),
    note: of ? `Target ${of[2]}` : ''
  };
}

const SUMMARY_VIEW_PREFIX = 'summary-view:';

function shiftIsoDate(dayStr, offset) {
  if (!dayStr || !/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) return '';
  const date = new Date(`${dayStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

const shiftDayClient = shiftIsoDate;

const PAGE_VIEW_KEY = 'dashboard-page-view';

function pageView() {
  try {
    const stored = JSON.parse(sessionStorage.getItem(PAGE_VIEW_KEY) || '');
    if (stored && typeof stored === 'object' && typeof stored.viewPeriod === 'string') return stored;
  } catch { /* ignore */ }
  return { viewPeriod: 'default' };
}

function chartDays(view) {
  if (!view || typeof view !== 'object') return 1;
  if (view.viewPeriod === 'day') return 1;
  if (view.viewPeriod === 'rolling-7') return 7;
  if (view.viewPeriod === '14d' || view.viewPeriod === 'rolling-14') return 14;
  if (view.viewPeriod === 'rolling-30') return 30;
  if (view.viewPeriod === 'range' && view.rangeFrom && view.rangeTo) {
    const from = Date.parse(`${view.rangeFrom}T00:00:00Z`);
    const to = Date.parse(`${view.rangeTo}T00:00:00Z`);
    if (Number.isFinite(from) && Number.isFinite(to) && to >= from) return Math.min(366, Math.round((to - from) / 86400000) + 1);
  }
  if (view.from && view.to && view.from === view.to) return view.days || 1;
  return view.days || 1;
}

function summaryView(anchorDay) {
  const raw = pageView();
  const anchor = anchorDay || byId('day')?.value || dateFor('today');
  const viewPeriod = typeof raw.viewPeriod === 'string' && raw.viewPeriod ? raw.viewPeriod : 'default';
  if (viewPeriod === 'rolling-7') {
    return { viewPeriod, days: 7, from: shiftIsoDate(anchor, -6), to: anchor, rangeFrom: raw.rangeFrom, rangeTo: raw.rangeTo };
  }
  if (viewPeriod === '14d' || viewPeriod === 'rolling-14') {
    return { viewPeriod: '14d', days: 14, from: shiftIsoDate(anchor, -13), to: anchor, rangeFrom: raw.rangeFrom, rangeTo: raw.rangeTo };
  }
  if (viewPeriod === 'rolling-30') {
    return { viewPeriod, days: 30, from: shiftIsoDate(anchor, -29), to: anchor, rangeFrom: raw.rangeFrom, rangeTo: raw.rangeTo };
  }
  if (viewPeriod === 'range' && raw.rangeFrom && raw.rangeTo && raw.rangeFrom <= raw.rangeTo) {
    const days = chartDays(raw);
    return { viewPeriod, days, from: raw.rangeFrom, to: raw.rangeTo, rangeFrom: raw.rangeFrom, rangeTo: raw.rangeTo };
  }
  return { viewPeriod, days: 1, from: anchor, to: anchor, rangeFrom: raw.rangeFrom, rangeTo: raw.rangeTo };
}

function summaryOptions(component, view = summaryView()) {
  const base = component.options && typeof component.options === 'object' ? { ...component.options } : {};
  if (view.viewPeriod === 'default') return base;
  if (view.viewPeriod === '14d') {
    return { ...base, viewPeriod: 'range', rangeFrom: view.from, rangeTo: view.to };
  }
  return {
    ...base,
    viewPeriod: view.viewPeriod,
    ...(view.viewPeriod === 'range' ? { rangeFrom: view.from, rangeTo: view.to } : {})
  };
}

function applySummaryViews(spec) {
  if (!spec?.components) return spec;
  const journalDay = byId('day')?.value || dateFor('today');
  const view = summaryView(journalDay);
  const days = chartDays(view);
  const explicitRange = Boolean(view.viewPeriod && view.viewPeriod !== 'default');
  const daysSources = new Set([
    'tables.series@1',
    'health.tracker.series@1',
    'health.tracker.entries@1',
    'health.trackers.daily@1'
  ]);
  return {
    ...spec,
    queries: (spec.queries ?? []).map(query => {
      const source = String(query.source || '');
      if (explicitRange && (daysSources.has(source) || source.includes('series') || typeof query.params?.days === 'number') && source !== 'tables.query@1') {
        return { ...query, params: { ...query.params, days } };
      }
      if (source !== 'tables.query@1' || !query.params?.request) return query;
      let request;
      try { request = JSON.parse(query.params.request); } catch { return query; }
      if (!request || typeof request !== 'object' || request.timeless === true) return query;
      const hasBounds = Boolean(request.from || request.to);
      if (!hasBounds && !explicitRange) return query;
      const expandedLimit = view.days > 1
        ? 500
        : Math.min(500, Math.max(Number(request.limit) || 0, 200));
      const nextParams = { ...query.params, request: JSON.stringify({ ...request, from: view.from, to: view.to, limit: expandedLimit }) };
      if (explicitRange && typeof nextParams.days === 'number') nextParams.days = days;
      return { ...query, params: nextParams };
    }),
    components: spec.components.map(component => (
      component.lego === 'ui.metric-summary@1'
        ? { ...component, options: summaryOptions(component, view) }
        : component
    ))
  };
}

function persistPageView(patch) {
  const next = { ...pageView(), ...patch };
  sessionStorage.setItem(PAGE_VIEW_KEY, JSON.stringify({
    viewPeriod: next.viewPeriod,
    ...(next.rangeFrom ? { rangeFrom: next.rangeFrom } : {}),
    ...(next.rangeTo ? { rangeTo: next.rangeTo } : {})
  }));
}

function mountWarnings(grid, warnings) {
  const parent = grid.parentElement;
  if (!parent) return;
  let box = parent.querySelector(':scope > .dashboard-warnings');
  if (!warnings?.length) {
    box?.remove();
    return;
  }
  if (!box || box.tagName !== 'DETAILS') {
    box?.remove();
    box = document.createElement('details');
    box.className = 'dashboard-warnings';
    grid.before(box);
  }
  const summary = document.createElement('summary');
  summary.textContent = warnings.length === 1 ? '1 repeated-entry note' : `${warnings.length} repeated-entry notes`;
  box.replaceChildren(summary, ...warnings.map(text => node('p', '', text)));
}

function mountPageRange(grid, spec) {
  const parent = grid.parentElement;
  if (!parent) return;
  let bar = parent.querySelector(':scope > .dashboard-range');
  if (!bar) {
    bar = node('div', 'dashboard-range');
    grid.before(bar);
  }
  bar.replaceChildren();
  const rangeOptions = [
    { id: 'day', label: 'Today' },
    { id: 'rolling-7', label: '7d' },
    { id: '14d', label: '14d' },
    { id: 'rolling-30', label: '30d' },
    { id: 'range', label: 'Range' }
  ];
  const view = pageView();
  let activeId = view.viewPeriod === 'rolling-14'
    ? '14d'
    : (view.viewPeriod && view.viewPeriod !== 'default' ? String(view.viewPeriod) : 'day');
  if (!rangeOptions.some(item => item.id === activeId)) activeId = 'day';

  const pills = node('div', 'dashboard-range-pills');
  pills.setAttribute('role', 'group');
  pills.setAttribute('aria-label', 'Dashboard date range');

  const rangeRow = node('div', 'metric-summary-range');
  rangeRow.hidden = activeId !== 'range';
  const fromInput = document.createElement('input');
  fromInput.type = 'date';
  fromInput.setAttribute('aria-label', 'Range start');
  const toInput = document.createElement('input');
  toInput.type = 'date';
  toInput.setAttribute('aria-label', 'Range end');
  const journalDay = byId('day')?.value || dateFor('today');
  fromInput.value = String(view.rangeFrom ?? shiftIsoDate(journalDay, -6));
  toInput.value = String(view.rangeTo ?? journalDay);

  const activeSpec = spec || formulaView.spec;
  const targetId = grid.id || formulaView.targetId;
  const commit = (nextPeriod) => {
    activeId = nextPeriod;
    rangeRow.hidden = activeId !== 'range';
    for (const btn of pills.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.period === activeId));
    }
    persistPageView({
      viewPeriod: activeId,
      ...(activeId === 'range' ? { rangeFrom: fromInput.value, rangeTo: toInput.value } : {})
    });
    if (activeSpec && targetId) void renderSpec(activeSpec, targetId, { immediate: true });
  };

  for (const item of rangeOptions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dashboard-range-pill';
    btn.dataset.period = item.id;
    btn.textContent = item.label;
    btn.setAttribute('aria-pressed', String(item.id === activeId));
    btn.addEventListener('click', () => commit(item.id));
    pills.append(btn);
  }
  fromInput.addEventListener('change', () => commit('range'));
  toInput.addEventListener('change', () => commit('range'));
  rangeRow.append(fromInput, toInput);
  bar.append(pills, rangeRow);
}

function summaryMeta(component) {
  try { return JSON.parse(component.summarySpec); } catch { return {}; }
}

function resolveSummaryShape(meta, bundle) {
  const role = typeof meta?.role === 'string' ? meta.role : '';
  let size = 'hero';
  if (meta?.size === 'stat' || role === 'stat') size = 'stat';
  else if (meta?.size === 'compact' || role === 'compact' || role === 'macro') size = 'compact';
  else if (meta?.size === 'hero' || meta?.size === 'lead') size = 'hero';

  let direction = typeof meta?.direction === 'string' ? meta.direction : '';
  if (!direction) {
    if (bundle?.rangeLow != null && bundle?.rangeHigh != null) direction = 'range';
    else if (role === 'deficit') direction = 'range';
    else if (role === 'calorie') direction = 'cap';
  }
  return { role: role || 'metric', size, direction };
}

function progressState(bundle, direction, accent) {
  const pct = bundle.percent;
  if (direction === 'range') {
    if (bundle.tone === 'good') return 'good';
    if (bundle.tone === 'warn') return 'warn';
    if (bundle.tone === 'danger') return 'over';
    return 'neutral';
  }
  if (typeof pct !== 'number') return 'neutral';
  if (direction === 'cap') return pct > 100 ? 'over' : accent ? 'neutral' : 'good';
  if (direction === 'fill') return pct >= 100 ? 'good' : 'neutral';
  return pct > 100 ? 'over' : 'neutral';
}

function actionCue(bundle, direction, rangePast) {
  if (!bundle) return null;
  if (typeof bundle.actionCue === 'string' && bundle.actionCue.trim()) {
    const fallbackCue = bundle.tone === 'danger' ? 'less' : 'ok';
    return { cue: fallbackCue, text: bundle.actionCue.trim() };
  }
  if (bundle.actionCue && typeof bundle.actionCue === 'object' && typeof bundle.actionCue.text === 'string' && bundle.actionCue.text.trim()) {
    return { cue: bundle.actionCue.cue || 'ok', text: bundle.actionCue.text.trim() };
  }
  if (direction === 'range' || (bundle.rangeLow != null && bundle.rangeHigh != null)) {
    const value = bundle.primaryValue;
    const low = bundle.rangeLow;
    const high = bundle.rangeHigh;
    if (value == null || low == null || high == null) return null;
    if (value > high) {
      if (rangePast === 'good') return { cue: 'ok', text: 'Above target range' };
      const aboveTop = Math.round((value - high) * 10) / 10;
      const unit = bundle.unit ? ` ${bundle.unit}` : '';
      return { cue: 'more', text: `${aboveTop}${unit} above target` };
    }
    if (value < low) {
      const belowFloor = Math.round((low - value) * 10) / 10;
      const unit = bundle.unit ? ` ${bundle.unit}` : '';
      return { cue: 'less', text: `${belowFloor}${unit} below target` };
    }
    return { cue: 'ok', text: 'In target zone' };
  }
  const actual = bundle.primaryValue;
  const target = bundle.targetValue;
  if (bundle.progressBaseline != null && actual != null && target != null && Number.isFinite(actual) && Number.isFinite(target)) {
    const left = Math.round(Math.abs(target - actual) * 10) / 10;
    const suffix = bundle.unit ? ` ${bundle.unit}` : '';
    const reached = (bundle.progressBaseline > target && actual <= target) || (bundle.progressBaseline < target && actual >= target);
    return reached
      ? { cue: 'ok', text: 'Target reached' }
      : { cue: 'ok', text: `${left}${suffix} left to target` };
  }
  if (actual != null && target != null && Number.isFinite(actual) && Number.isFinite(target) && (direction === 'fill' || direction === 'cap')) {
    const diff = target - actual;
    const mag = Math.abs(Math.round(diff * 10) / 10);
    const suffix = bundle.unit ? ` ${bundle.unit}` : '';
    if (direction === 'fill') {
      if (diff > 0) return { cue: 'more', text: `+${mag}${suffix} still to go` };
      if (diff < 0) return { cue: 'ok', text: `${mag}${suffix} past target` };
      return { cue: 'ok', text: 'Target met' };
    }
    if (diff > 0) return { cue: 'more', text: `+${mag}${suffix} under target` };
    if (diff < 0) return { cue: 'less', text: `${mag}${suffix} over target` };
    return { cue: 'ok', text: 'On target' };
  }
  return null;
}

function appendCue(card, bundle, direction, rangePast) {
  const cue = actionCue(bundle, direction, rangePast);
  if (!cue) return false;
  const line = node('p', 'metric-cue', cue.text);
  line.dataset.cue = cue.cue;
  card.append(line);
  return true;
}

function formatZoneBound(value, whole = false) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '';
  if (whole) return String(Math.round(num));
  return String(Math.round(num * 10) / 10);
}

function renderProgress(bundle, component, direction) {
  const low = Number(bundle.rangeLow);
  const high = Number(bundle.rangeHigh);
  if (bundle.rangeLow != null && bundle.rangeHigh != null && Number.isFinite(low) && Number.isFinite(high) && high > low) {
    const val = Number(bundle.primaryValue);
    const hasVal = bundle.primaryValue != null && Number.isFinite(val);
    const bandWidth = high - low;
    const wholeBounds = bandWidth >= 3;
    const pad = Math.max(bandWidth * 0.65, Math.abs(high) * 0.15, 0.5);
    const nonNegative = low >= 0 && (!hasVal || val >= 0);
    const rawMin = Math.min(low - pad, hasVal ? val - bandWidth * 0.2 : low - pad);
    const spanMin = wholeBounds
      ? Math.floor(nonNegative ? Math.max(0, rawMin) : rawMin)
      : (nonNegative ? Math.max(0, rawMin) : rawMin);
    const rawMax = Math.max(high + pad, hasVal ? val + bandWidth * 0.2 : high + pad);
    const spanMax = wholeBounds ? Math.ceil(rawMax) : rawMax;
    const denom = Math.max(spanMax - spanMin, 1e-6);
    const pctAt = v => Math.max(0, Math.min(100, ((v - spanMin) / denom) * 100));
    const wrap = node('div', 'metric-progress');
    const track = node('div', 'metric-range-track');
    const zone = node('div', 'metric-range-zone');
    const zLeft = pctAt(low);
    const zWidth = Math.max(4, pctAt(high) - zLeft);
    zone.style.left = `${Math.round(zLeft * 10) / 10}%`;
    zone.style.width = `${Math.round(zWidth * 10) / 10}%`;
    track.append(zone);
    if (hasVal) {
      const pin = node('div', 'metric-range-pin');
      pin.style.left = `${Math.max(2, Math.min(98, Math.round(pctAt(val) * 10) / 10))}%`;
      pin.dataset.state = progressState(bundle, 'range', component.options?.accent);
      track.append(pin);
    }
    const scale = node('div', 'metric-range-scale');
    scale.append(
      node('span', '', formatZoneBound(spanMin, wholeBounds)),
      node('span', '', `Target ${formatZoneBound(low)}–${formatZoneBound(high)}${bundle.unit ? ` ${bundle.unit}` : ''}`),
      node('span', '', formatZoneBound(spanMax, wholeBounds))
    );
    wrap.append(track, scale);
    return wrap;
  }
  const ratio = bundle.progressRatio ?? bundle.progress;
  const has = ratio !== null && ratio !== undefined && Number.isFinite(Number(ratio));
  if (!has) return null;
  const wrap = node('div', 'metric-progress');
  const track = node('div', 'metric-summary-track');
  const fill = node('div', 'metric-summary-fill');
  const pct = typeof bundle.percent === 'number' ? bundle.percent : Math.round(Number(ratio) * 100);
  const over = typeof pct === 'number' && pct > 100;
  fill.style.width = `${Math.round(Math.min(100, Math.max(4, Number(ratio) * 100)))}%`;
  const state = progressState(bundle, direction, component.options?.accent);
  fill.dataset.state = state;
  if (component.options?.accent) fill.dataset.accent = String(component.options.accent);
  if (over) fill.dataset.overflow = 'true';
  track.append(fill);
  wrap.append(track);
  if (direction !== 'range') {
    let pctLabel;
    if (bundle.progressBaseline != null) {
      pctLabel = `${pct}% of goal (${bundle.progressBaseline} → ${bundle.targetDisplay ?? bundle.targetValue})`;
    } else {
      pctLabel = over
        ? (direction === 'fill' ? `${pct}% · target met` : `${pct}% · over target`)
        : `${pct}% of target`;
    }
    wrap.append(node('span', 'metric-percent', pctLabel));
  }
  return wrap;
}

function attachDetail(card, bundle, showMissing = true) {
  if (!bundle?.detail) return;
  const value = card.querySelector('.metric-hero, .metric-mid');
  if (value) value.title = bundle.detail;
  if (showMissing && bundle.missing) card.append(node('p', 'metric-subline', bundle.detail));
}

function renderSecondaries(bundle) {
  if (!Array.isArray(bundle?.secondaries) || !bundle.secondaries.length) return null;
  const grid = node('div', 'metric-summary-secondaries');
  for (const item of bundle.secondaries) {
    if (!item || (!item.label && !item.display)) continue;
    const stat = node('div', 'metric-summary-stat');
    if (item.tone) stat.dataset.tone = item.tone;
    stat.append(
      node('span', 'metric-summary-stat-label', String(item.label ?? '')),
      node('span', 'metric-summary-stat-value', String(item.display ?? '—'))
    );
    grid.append(stat);
  }
  return grid.childElementCount ? grid : null;
}

function renderMetricSummary(card, component, bundle) {
  const meta = summaryMeta(component);
  const { role, size, direction } = resolveSummaryShape(meta, bundle);
  card.dataset.summarySize = size;
  card.dataset.fit = size === 'stat'
    ? 'stat'
    : (role && role !== 'metric' ? role : (size === 'compact' ? 'compact' : 'lead'));
  if (component.options?.accent) card.dataset.accent = String(component.options.accent);
  const title = bundle?.title ?? component.title ?? 'Summary';
  if (!bundle) {
    card.append(node('h3', 'metric-summary-title', title), node('p', 'compose-note', 'Summary data is not available yet.'));
    card.dataset.state = 'missing';
    return;
  }
  if (bundle.tone) card.dataset.tone = bundle.tone;

  if (size === 'compact') {
    card.append(node('h3', 'metric-summary-title', title));
  } else {
    card.append(node('p', 'metric-kicker', title));
  }

  const primaryClass = size === 'hero' ? 'metric-hero' : 'metric-mid';
  const primary = node('p', primaryClass, bundle.primaryDisplay ?? '—');
  if (bundle.unit) primary.append(node('span', 'metric-summary-unit', ` ${bundle.unit}`));
  card.append(primary);

  const hasRange = bundle.rangeLow != null && bundle.rangeHigh != null;
  const hasTargetDisplay = Boolean(bundle.targetDisplay && bundle.targetDisplay !== '—');
  if (hasRange) {
    card.append(node('p', 'metric-subline', `Desired ${bundle.rangeLow}–${bundle.rangeHigh} ${bundle.unit ?? ''}`.trim()));
  } else if (hasTargetDisplay && size !== 'hero') {
    const labelPrefix = bundle.targetLabel || 'Target';
    const unitSuffix = bundle.unit && !String(bundle.targetDisplay).includes(bundle.unit) ? ` ${bundle.unit}` : '';
    card.append(node('p', 'metric-subline', `${labelPrefix} ${bundle.targetDisplay}${unitSuffix}`));
  } else if (meta?.note) {
    card.append(node('p', 'metric-subline', String(meta.note)));
  }

  const hasCue = appendCue(card, bundle, direction, meta?.rangePast);
  if (!hasCue && size === 'stat' && !bundle.missing && (bundle.tone === 'good' || bundle.tone === 'danger')) {
    const line = node('p', 'metric-cue', bundle.tone === 'good' ? 'Inside the range' : 'Outside the range');
    line.dataset.cue = bundle.tone === 'good' ? 'ok' : 'less';
    card.append(line);
  }

  const bar = renderProgress(bundle, component, direction);
  if (bar) card.append(bar);

  const secondaries = renderSecondaries(bundle);
  if (secondaries) card.append(secondaries);

  if (typeof bundle.footnote === 'string' && bundle.footnote.trim()) {
    card.append(node('p', 'metric-summary-footnote', bundle.footnote.trim()));
  }

  card.dataset.state = bundle.missing ? 'missing' : 'ready';
  attachDetail(card, bundle, size !== 'stat');
  if (component.options?.editHost) appendSeriesFormula(card, component);
}

function attachCardInfo(card, component) {
  const text = typeof component?.options?.info === 'string' ? component.options.info.trim() : '';
  if (!text) return;
  card.classList.add('has-info');
  const btn = node('button', 'card-info-btn', 'i');
  btn.type = 'button';
  btn.title = 'What is this?';
  btn.setAttribute('aria-label', `Explain ${component.title || 'this card'}`);
  btn.setAttribute('aria-expanded', 'false');
  const box = node('p', 'card-info-box', text);
  box.hidden = true;
  btn.addEventListener('click', event => {
    event.stopPropagation();
    const open = box.hidden;
    box.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.classList.toggle('is-open', open);
  });
  const head = card.querySelector('h3, .metric-kicker, .metric-summary-title');
  if (head && head.parentElement === card) {
    head.insertAdjacentElement('afterend', box);
  } else {
    card.prepend(box);
  }
  card.append(btn);
}

function renderComponent(component, rows, meta = {}, targetId = '') {
  const card = node('article', 'compose-card');
  card.dataset.lego = component.lego;
  if (component.options?.height) card.dataset.height = String(component.options.height);
  applyCardSize(card, component, targetId);
  applyCardTone(card, component);
  if (component.lego === 'ui.metric-summary@1') {
    renderMetricSummary(card, component, meta.bundles?.[component.id]);
    attachCardInfo(card, component);
    return card;
  }
  if (component.lego === 'ui.heading@1' || (component.draw === 'text' && String(component.lego).includes('heading'))) {
    card.append(node('h2', '', component.text));
    return card;
  }
  if (component.lego === 'ui.text@1' || component.draw === 'text') {
    const metric = metricSentence(component.text);
    if (!metric) {
      card.append(node('p', '', component.text));
      return card;
    }
    card.append(node('h3', '', metric.label));
    const value = node('p', 'compose-kpi', metric.value);
    if (metric.unit) value.append(node('span', 'compose-kpi-unit', ` ${metric.unit}`));
    card.append(value);
    if (metric.note) card.append(node('p', 'compose-note', metric.note));
    card.dataset.state = metric.missing ? 'missing' : 'ready';
    const tone = metric.missing ? 'warn' : metricGoalTone(metric, component);
    if (tone) card.dataset.tone = tone;
    appendSeriesFormula(card, component);
    return card;
  }
  if (component.lego === 'ui.form@1' || component.draw === 'form') {
    card.append(node('h3', '', component.title));
    const form = node('form', 'compose-form-preview');
    const input = node('input');
    input.placeholder = formPlaceholder(component);
    const button = node('button', '', component.submitLabel || 'Ask to save');
    button.type = 'button';
    button.addEventListener('click', () => {
      const text = component.tracker
        ? `Log ${component.tracker}: ${input.value}. Ask me to confirm before you save.`
        : `${component.title}: ${input.value}. Ask me to confirm before you save.`;
      const box = document.querySelector('#compose-request');
      if (box) box.value = text;
      runConversation(text).catch(error => globalThis.console.error(error));
    });
    form.append(input, button);
    card.append(form, node('p', 'compose-note', 'This asks in chat. Nothing is saved until you say yes.'));
    return card;
  }
  card.append(node('h3', '', component.title));
  appendSeriesFormula(card, component);
  if (component.draw === 'places') {
    card.append(drawMap(component, rows));
    appendSourceNote(card, meta);
    return card;
  }
  if (component.draw === 'photos') {
    const pictures = drawImage(component, rows);
    card.append(cameraPicker(pictures), pictures);
    return card;
  }
  const drawn = drawLego(component, rows, meta);
  if (drawn) {
    if (drawn.dataset.state) card.dataset.state = drawn.dataset.state;
    card.append(drawn);
    appendSourceNote(card, meta);
    attachCardInfo(card, component);
    return card;
  }
  const shapes = shapesFromDraw(component);
  if (shapes?.length) {
    card.append(drawRecipe({ ...component, recipe: shapes }, rows));
    appendSourceNote(card, meta);
    return card;
  }
  if (component.lego === 'ui.kpi@1' || (component.draw === 'number' && component.lego !== 'ui.progress@1')) {
    const value = aggregate(rows, component.valueField, component.aggregation);
    const metric = node('p', 'compose-kpi', formatValue(value));
    if (component.unit && value !== null) metric.append(node('span', 'compose-kpi-unit', component.unit));
    const basis = { latest: 'Latest recorded', average: 'Period average', sum: 'Added up' }[component.aggregation];
    card.dataset.state = value === null ? 'missing' : 'ready';
  if (value !== null && component.goalComparator) {
      const target = Number(component.target);
      if (Number.isFinite(target)) {
        const relation = relationForGoal(value, target, component.goalComparator, component.targetHigh);
        card.dataset.tone = goalSatisfied(relation, component.goalComparator) ? 'good' : 'danger';
      }
    }
    card.append(metric, node('p', 'compose-note', value === null ? 'No recorded value — this is missing, not zero' : basis));
    appendSourceNote(card, meta);
    return card;
  }
  if (component.lego === 'ui.raw-weight-line-chart@1') {
    card.dataset.state = rows.length ? 'ready' : 'empty';
    card.append(lineChart(component, rows, true));
    appendSourceNote(card, meta);
    return card;
  }
  if (component.lego === 'ui.line-chart@1' || component.draw === 'line') {
    card.dataset.state = rows.length ? (rows.some(row => numericValue(row[component.yField]) === null) ? 'partial' : 'ready') : 'empty';
    card.append(lineChart(component, rows));
    const target = Number(component.target);
    if (Number.isFinite(target) && component.goalComparator && rows.length) {
      const values = rows.map(row => numericValue(row[component.yField])).filter(value => value !== null);
      const latest = values.at(-1);
      if (latest !== null && latest !== undefined) {
        const relation = relationForGoal(latest, target, component.goalComparator, component.targetHigh);
        card.dataset.tone = goalSatisfied(relation, component.goalComparator) ? 'good' : 'danger';
      }
    }
    appendSourceNote(card, meta);
    return card;
  }
  if (component.lego === 'ui.progress@1') {
    const value = aggregate(rows, component.valueField, 'latest');
    const target = Number(component.target);
    const ratio = value !== null && target > 0 ? Math.max(0, Math.min(1, value / target)) : null;
    const bar = node('div', 'compose-bar-track');
    const fill = node('div', 'compose-bar-fill');
    fill.style.width = `${ratio === null ? 0 : ratio * 100}%`;
    bar.append(fill);
    card.append(node('p', 'compose-kpi', value === null ? '—' : formatValue(value, component.unit)), bar);
    return card;
  }
    if (component.lego === 'ui.stacked-bar@1') {
    const wrap = node('div', 'compose-bars');
    const max = Math.max(1, ...rows.slice(0, 12).flatMap(row => component.yFields.map(field => Number(row[field]) || 0)));
    for (const row of rows.slice(0, 12)) {
      const line = node('div', 'compose-bar');
      line.append(node('span', '', String(row[component.xField] ?? '')));
      const stack = node('span', 'compose-stack');
      for (const field of component.yFields) {
        const part = node('i');
        part.style.width = `${((Number(row[field]) || 0) / max) * 100}%`;
        part.title = field;
        stack.append(part);
      }
      line.append(stack);
      wrap.append(line);
    }
    card.append(wrap);
    return card;
  }
  if (component.lego === 'ui.bar-chart@1' || component.draw === 'bars') {
    card.dataset.state = rows.length ? 'ready' : 'empty';
    card.append(barChart(component, rows));
    appendSourceNote(card, meta);
    return card;
  }
  if (component.lego === 'ui.table@1' || component.draw === 'table') {
    card.dataset.state = rows.length ? (rows.some(row => component.columns.some(column => row[column.field] == null)) ? 'partial' : 'ready') : 'empty';
    card.append(dataTable(component, rows));
    appendSourceNote(card, meta);
    return card;
  }
  card.append(node('p', 'compose-note', `Unsupported component: ${component.lego}`));
  return card;
}

function appendSourceNote(card, meta) {
  if (!meta?.month) return;
  const selectedMonth = day().localDate.slice(0, 7);
  if (meta.month === selectedMonth) return;
  const label = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(meta.month + '-01T00:00:00Z'));
  card.append(node('p', 'compose-note', `Recorded for ${label}; not the selected month.`));
}

function showSkeletons(spec, grid) {
  const ordered = orderComponentsByPlacement(spec.components);
  const cards = ordered.map(component => {
    const card = node('article', 'compose-card compose-skeleton');
    card.dataset.component = component.id;
    card.dataset.lego = component.lego;
    applyCardSize(card, component);
    const title = 'title' in component ? component.title : 'text' in component ? component.text.slice(0, 70) : component.lego;
    card.append(node('h3', '', title), node('div', 'compose-skeleton-line'));
    return card;
  });
  sizeGrid(grid);
  grid.replaceChildren(...cards);
  applyGridPlacement(grid, ordered);
}

function showBlockPreview() {
  const placement = (row, column, span) => ({ row, column, span, mobileSpan: 12 });
  const spec = {
    schemaVersion: 1, title: 'Blocks',
    queries: [{ id: 'q', source: 'health.daily-summary@1', params: { days: 7 } }],
    components: [
      { id: 'h', lego: 'ui.heading@1', text: 'Blocks', placement: placement(1, 1, 12) },
      { id: 'k', lego: 'ui.kpi@1', title: 'Value', query: 'q', valueField: 'value', aggregation: 'latest', unit: '', placement: placement(2, 1, 4) },
      { id: 'r', lego: 'ui.progress@1', draw: 'ring', title: 'Ring', query: 'q', valueField: 'value', target: 20, unit: '', placement: placement(2, 5, 4) },
      { id: 'g', lego: 'ui.progress@1', draw: 'goal', title: 'Goal', query: 'q', valueField: 'value', target: 20, unit: '', placement: placement(2, 9, 4) },
      { id: 'c', lego: 'ui.bar-chart@1', draw: 'calendar', title: 'Days', query: 'q', xField: 'localDate', yField: 'value', unit: '', placement: placement(3, 1, 12) },
      { id: 'd', lego: 'ui.bar-chart@1', draw: 'dots', title: 'Dots', query: 'q', xField: 'localDate', yField: 'value', unit: '', placement: placement(4, 1, 12) }
    ]
  };
  const rows = [{ localDate: '2026-11-24', value: 16 }, { localDate: '2026-11-25', value: 18 }];
  void renderSpecData(spec, { queries: [{ id: 'q', rows, meta: {} }] });
}

let lastPayloadData = new Map();

async function renderSpecData(spec, result, targetId = 'compose-grid', options = {}) {
  const grid = byId(targetId);
  const rows = new Map(result.queries.map(query => [query.id, query.rows]));
  if (targetId === 'compose-grid' || !lastPayloadData.size) {
    lastPayloadData = rows;
  }
  const meta = new Map(result.queries.map(query => [query.id, query.meta ?? {}]));
  const bundleMeta = result.bundles ? { bundles: result.bundles } : {};
  const ordered = orderComponentsByPlacement(spec.components);
  const savedBoard = targetId === 'active-personal-grid' || targetId === 'chat-view-grid';
  const activeView = savedBoard ? summaryView() : null;
  const singleDayBoard = Boolean(activeView && activeView.viewPeriod !== 'default' && activeView.days <= 1);
  const shown = savedBoard
    ? ordered.filter(component => {
      const lego = String(component.lego || '');
      if (!lego.includes('chart')) return true;
      const series = rows.get(component.query) ?? [];
      const field = component.yField;
      const count = series.filter(row => numericValue(field ? row[field] : row.value) !== null).length;
      return (String(component.id || '').startsWith('block-') || singleDayBoard) ? count >= 1 : count >= 2;
    })
    : ordered;
  const charts = shown.filter(component => String(component.lego || '').includes('chart'));
  const limited = savedBoard
    ? shown.filter(component => !String(component.lego || '').includes('chart') || charts.indexOf(component) < 16)
    : shown;
  sizeGrid(grid, targetId);
  const cards = limited.map(component => {
    const card = renderComponent(component, rows.get(component.query) ?? [], { ...(meta.get(component.query) ?? {}), ...bundleMeta }, targetId);
    card.dataset.component = component.id;
    applyCardSize(card, component, targetId);
    card.addEventListener('click', () => {
      for (const other of grid.children) other.dataset.selected = 'false';
      card.dataset.selected = 'true';
    });
    return card;
  });
  const revision = grid.dataset.revision;
  if (targetId !== 'compose-grid' || options.immediate) { grid.replaceChildren(...cards); }
  else await transitionCards(grid, cards);
  if (revision) grid.dataset.revision = revision;
  applyGridPlacement(grid, limited);
  if (savedBoard) {
    grid.classList.add('dashboard-board', 'compose-grid');
    mountChatLayout(grid, limited);
    mountPageRange(grid, spec);
    mountWarnings(grid, result.warnings);
  }
  markMetric('renderAt');
  setStage('Preview ready', 'ready');
}

function layoutNotice(message) {
  const body = byId('chat-place-body');
  if (!body) return;
  let note = body.querySelector(':scope > .notice');
  if (!message) {
    note?.remove();
    return;
  }
  if (!note) {
    note = node('p', 'notice', message);
    body.append(note);
  } else note.textContent = message;
}

async function postChatLayout(grid, payload) {
  const revision = Number(grid?.dataset.revision);
  if (!Number.isFinite(revision)) throw new Error('This page has no saved revision yet.');
  const result = await api('/api/adaptive/views/layout', { revision, components: payload.components ?? [], ...payload });
  const next = Number(result?.revision ?? revision);
  if (Number.isFinite(next)) grid.dataset.revision = String(next);
  layoutNotice('');
  const targetGridId = grid?.id || 'chat-view-grid';
  if (result?.pageSpec && payload.redraw !== false) await renderSpec(result.pageSpec, targetGridId, { immediate: true });
  return result;
}

function paintSentence(card, text) {
  const tools = card.querySelector('.card-tools');
  for (const child of [...card.children]) if (child !== tools) child.remove();
  const metric = metricSentence(text);
  if (!metric) {
    card.append(node('p', '', text));
    delete card.dataset.state;
    return;
  }
  card.append(node('h3', '', metric.label));
  const value = node('p', 'compose-kpi', metric.value);
  if (metric.unit) value.append(node('span', 'compose-kpi-unit', ` ${metric.unit}`));
  card.append(value);
  if (metric.note) card.append(node('p', 'compose-note', metric.note));
  card.dataset.state = metric.missing ? 'missing' : 'ready';
}

let cardOverflowGlobalBound = false;

function closeAllCardOverflowMenus(exceptWrap = null) {
  for (const openWrap of document.querySelectorAll('.qf-card-overflow.is-open')) {
    if (openWrap === exceptWrap) continue;
    openWrap.classList.remove('is-open');
    openWrap.closest('.compose-card, .qf-card-tile')?.classList.remove('has-open-menu');
    const btn = openWrap.querySelector('.qf-card-more-btn');
    const menu = openWrap.querySelector('.qf-card-menu');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (menu) menu.hidden = true;
  }
}

function cardMenuSvg(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  if (kind === 'dots') {
    svg.setAttribute('fill', 'currentColor');
    for (const cx of ['3.2', '8', '12.8']) {
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', cx);
      c.setAttribute('cy', '8');
      c.setAttribute('r', '1.35');
      svg.append(c);
    }
    return svg;
  }
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  if (kind === 'close') {
    path.setAttribute('d', 'M4 4l8 8M12 4l-8 8');
  } else if (kind === 'delete') {
    path.setAttribute('d', 'M2.75 4.25h10.5M6.25 4.25V2.9c0-.36.29-.65.65-.65h2.2c.36 0 .65.29.65.65v1.35M4.25 4.25l.65 8.6c.04.5.45.9.95.9h4.3c.5 0 .91-.4.95-.9l.65-8.6M6.75 7.25v3.75M9.25 7.25v3.75');
  } else if (kind === 'edit') {
    path.setAttribute('d', 'M10.9 2.6a1.3 1.3 0 0 1 1.84 1.84L5.5 11.68l-2.65.72.72-2.65 7.33-7.15Z');
  } else if (kind === 'formula') {
    path.setAttribute('d', 'M9.5 3.25c-1.1 0-1.65.65-1.85 1.85L6.6 11.2c-.2 1.05-.7 1.55-1.6 1.55M5.25 7h4.25M10.75 8.75l2.75 3.5M13.5 8.75l-2.75 3.5');
  }
  svg.append(path);
  return svg;
}

export function createCardOverflowMenu({ label = 'Card options', items = [] } = {}) {
  if (!cardOverflowGlobalBound && typeof document !== 'undefined') {
    cardOverflowGlobalBound = true;
    document.addEventListener('click', event => {
      const target = event.target;
      if (target && typeof target.closest === 'function' && target.closest('.qf-card-overflow')) return;
      closeAllCardOverflowMenus();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') closeAllCardOverflowMenus();
    });
  }
  const wrap = node('div', 'qf-card-overflow');
  const btn = node('button', 'qf-card-more-btn');
  btn.type = 'button';
  btn.setAttribute('aria-haspopup', 'menu');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.append(cardMenuSvg('dots'));

  const menu = node('div', 'qf-card-menu');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  const closeThis = () => {
    wrap.classList.remove('is-open');
    wrap.closest('.compose-card, .qf-card-tile')?.classList.remove('has-open-menu');
    btn.setAttribute('aria-expanded', 'false');
    menu.hidden = true;
  };

  for (const spec of items) {
    if (!spec) continue;
    const itemBtn = node('button', spec.danger ? 'qf-card-menu-item is-danger' : 'qf-card-menu-item');
    itemBtn.type = 'button';
    itemBtn.setAttribute('role', 'menuitem');
    if (spec.ariaLabel) itemBtn.setAttribute('aria-label', spec.ariaLabel);
    itemBtn.append(cardMenuSvg(spec.icon || 'close'), node('span', 'qf-card-menu-label', spec.text));
    itemBtn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      closeThis();
      if (typeof spec.onSelect === 'function') spec.onSelect();
    });
    menu.append(itemBtn);
  }

  btn.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    const opening = menu.hidden;
    closeAllCardOverflowMenus(opening ? wrap : null);
    if (opening) {
      wrap.classList.add('is-open');
      wrap.closest('.compose-card, .qf-card-tile')?.classList.add('has-open-menu');
      btn.setAttribute('aria-expanded', 'true');
      menu.hidden = false;
    } else {
      closeThis();
    }
  });

  wrap.append(btn, menu);
  return wrap;
}

function beginCardEdit(card, component, kind) {
  if (card.querySelector('.card-edit-field')) return;
  const previous = kind === 'text' ? String(component.text ?? '') : String(component.title ?? '');
  const field = node(previous.length > 90 ? 'textarea' : 'input', 'card-edit-field');
  if (field.tagName === 'INPUT') field.type = 'text';
  field.value = previous;
  field.draggable = false;
  const tools = card.querySelector('.card-tools') ?? node('div', 'card-tools');
  if (!tools.parentElement) card.prepend(tools);
  const edit = tools.querySelector('.card-edit, .qf-card-overflow');
  const save = node('button', 'card-save', 'Save');
  const cancel = node('button', 'card-cancel', 'Cancel');
  save.type = 'button';
  cancel.type = 'button';
  if (edit) edit.hidden = true;
  tools.append(save, cancel);
  const hidden = [...card.children].filter(child => child !== tools);
  for (const child of hidden) child.hidden = true;
  tools.after(field);
  let closed = false;
  let pending = false;
  const close = (value) => {
    if (closed) return;
    closed = true;
    field.remove();
    save.remove();
    cancel.remove();
    if (edit) edit.hidden = false;
    if (kind === 'text') paintSentence(card, value);
    else {
      for (const child of hidden) child.hidden = false;
      const heading = card.querySelector('h3');
      if (heading) heading.textContent = value;
    }
  };
  const commit = async () => {
    if (closed || pending) return;
    const next = field.value;
    if (next === previous) { close(previous); return; }
    pending = true;
    const payload = kind === 'text' ? { id: component.id, text: next } : { id: component.id, title: next };
    try {
      await postChatLayout(card.parentElement, { components: [payload] });
      if (kind === 'text') component.text = next;
      else component.title = next;
      close(next);
    } catch (error) {
      pending = false;
      close(previous);
      layoutNotice(error.message);
    }
  };
  for (const button of [save, cancel]) button.addEventListener('mousedown', event => event.preventDefault());
  cancel.addEventListener('click', () => close(previous));
  save.addEventListener('click', () => void commit());
  field.addEventListener('blur', () => void commit());
  field.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(previous); }
    else if (event.key === 'Enter' && field.tagName === 'INPUT') { event.preventDefault(); void commit(); }
  });
  field.focus();
  field.select();
}

function sortGridCards(grid, byComponent) {
  const cards = [...grid.querySelectorAll(':scope > .compose-card')];
  if (cards.length < 2) return cards;
  const indexed = cards.map((card, index) => {
    const component = byComponent.get(card.dataset.component);
    const rawRow = Number(component?.placement?.row);
    const hasRow = Number.isFinite(rawRow) && rawRow > 0;
    const rawCol = Number(component?.placement?.column);
    const col = Number.isFinite(rawCol) && rawCol > 0 ? rawCol : 1;
    return {
      card,
      index,
      hasRow,
      row: hasRow ? rawRow : Number.MAX_SAFE_INTEGER,
      col
    };
  });
  if (!indexed.some(entry => entry.hasRow)) return cards;
  indexed.sort((left, right) => left.row - right.row || left.col - right.col || left.index - right.index);
  const sorted = indexed.map(entry => entry.card);
  if (sorted.some((card, idx) => card !== cards[idx])) {
    for (const card of sorted) grid.append(card);
  }
  return sorted;
}

function applyGridPlacement(grid, components) {
  if (!grid) return;
  const list = Array.isArray(components) ? components : [];
  const byComponent = new Map(list.map(component => [component.id, component]));
  const cards = sortGridCards(grid, byComponent);
  let previousRow = null;
  for (const card of cards) {
    const component = byComponent.get(card.dataset.component);
    if (!component) continue;
    applyComponentPlacement(card, component);
    const rawRow = Number(component.placement?.row);
    const hasRow = Number.isFinite(rawRow) && rawRow > 0;
    if (hasRow && rawRow !== previousRow) {
      card.dataset.rowStart = 'true';
      previousRow = rawRow;
    } else {
      delete card.dataset.rowStart;
    }
  }
}

function mountChatLayout(grid, components) {
  grid.parentElement?.querySelector(':scope > .arrange-panel')?.remove();
  grid.classList.add('card-board');
  grid.style.minHeight = '';
  const list = Array.isArray(components) ? components : [];
  const byComponent = new Map(list.map(component => [component.id, component]));
  const cards = sortGridCards(grid, byComponent);
  let previousRow = null;
  cards.forEach(card => {
    const component = byComponent.get(card.dataset.component);
    if (!component) return;
    applyComponentPlacement(card, component);
    const rawRow = Number(component.placement?.row);
    const hasRow = Number.isFinite(rawRow) && rawRow > 0;
    if (hasRow && rawRow !== previousRow) {
      card.dataset.rowStart = 'true';
      previousRow = rawRow;
    } else {
      delete card.dataset.rowStart;
    }
    const isHeadingCard = String(component.lego || '').includes('heading') || card.dataset.fit === 'banner';
    const sentence = typeof component.text === 'string'
      && (component.lego === 'ui.text@1' || (component.draw === 'text' && !isHeadingCard));
    const kind = sentence ? 'text' : (!isHeadingCard && typeof component.title === 'string') ? 'title' : '';
    const hasRevision = Number.isFinite(Number(grid.dataset.revision)) && Number(grid.dataset.revision) > 0;
    const series = formulaTargetFrom(component);
    if (!isHeadingCard && (hasRevision || series)) {
      const tools = card.querySelector('.card-tools') ?? node('div', 'card-tools');
      if (!tools.parentElement) card.prepend(tools);
      const legacyFormula = tools.querySelector('.card-formula');
      if (legacyFormula) legacyFormula.remove();
      const existingOverflow = tools.querySelector('.qf-card-overflow');
      if (existingOverflow) existingOverflow.remove();
      const menuItems = [];
      if (kind && hasRevision) {
        menuItems.push({
          icon: 'edit',
          text: 'Edit title',
          onSelect: () => beginCardEdit(card, component, kind)
        });
      }
      if (series) {
        menuItems.push({
          icon: 'formula',
          text: 'Formula',
          onSelect: () => { void openFormula(series); }
        });
      }
      menuItems.push({
        icon: 'close',
        text: 'Hide card',
        onSelect: () => { card.hidden = true; }
      });
      if (hasRevision && component.id) {
        menuItems.push({
          icon: 'delete',
          text: 'Delete card',
          danger: true,
          onSelect: () => {
            const label = component.title || component.text || 'this card';
            if (!globalThis.confirm(`Remove “${label}” from this dashboard?`)) return;
            void postChatLayout(grid, { remove: [component.id] }).catch(err => layoutNotice(err.message));
          }
        });
      }
      const cardTitle = component.title || component.text || 'card';
      tools.append(createCardOverflowMenu({ label: `Options for ${cardTitle}`, items: menuItems }));
    }
  });
  simplifyBoardForClarity(grid, list);
}

function simplifyBoardForClarity(grid, components = []) {
  if (!grid || (grid.id !== 'active-personal-grid' && grid.id !== 'chat-view-grid')) return;
  grid.querySelectorAll('.board-starter-card, .board-more-bar').forEach(el => el.remove());
  const allCards = [...grid.querySelectorAll(':scope > article.compose-card')];
  if (allCards.length < 5) return;
  const byComponent = new Map((Array.isArray(components) ? components : []).map(item => [item.id, item]));

  const isHeading = card => card.dataset.fit === 'banner' || String(card.dataset.lego || '').includes('heading');
  const hasRealData = card => {
    if (isHeading(card)) return false;
    if (card.dataset.state === 'ready') return true;
    if (card.dataset.state === 'missing') return false;
    if (card.dataset.fit === 'sheet') return card.querySelectorAll('tbody tr').length > 0;
    if (card.dataset.fit === 'chart') return Boolean(card.querySelector('svg path, svg rect, svg circle, canvas'));
    if (String(card.dataset.lego || '').includes('region-map')) return true;
    return !/No recorded rows|not available yet/i.test(card.textContent || '');
  };

  const readyCards = allCards.filter(hasRealData);
  if (readyCards.length === 0) {
    const keepFirstHeading = allCards.find(isHeading);
    const hidden = allCards.filter(card => card !== keepFirstHeading);
    hidden.forEach(card => { card.hidden = true; });
    const welcome = node('div', 'compose-card board-starter-card');
    welcome.style.gridColumn = 'span 12';
    const title = node('h3', '', 'Ready for your first entry');
    const copy = node('p', '', 'Type or speak in the chat bar below to add an entry or ask Vantage to set your targets from your profile. Charts and progress cards appear automatically as your data grows.');
    const toggle = node('button', 'quiet board-more-toggle', `Preview all ${hidden.length} dashboard blocks`);
    toggle.type = 'button';
    let expanded = false;
    toggle.addEventListener('click', () => {
      expanded = !expanded;
      hidden.forEach(card => { card.hidden = !expanded; });
      toggle.textContent = expanded ? 'Hide empty template blocks' : `Preview all ${hidden.length} dashboard blocks`;
    });
    welcome.append(title, copy, toggle);
    if (keepFirstHeading && keepFirstHeading.nextSibling) grid.insertBefore(welcome, keepFirstHeading.nextSibling);
    else grid.prepend(welcome);
    return;
  }

  const secondary = [];
  let inCollapsedSection = false;
  for (const card of allCards) {
    const comp = byComponent.get(card.dataset.component);
    if (isHeading(card)) {
      inCollapsedSection = comp?.options?.collapsed === true || card.dataset.collapsed === 'true';
      if (inCollapsedSection) secondary.push(card);
      continue;
    }
    if (inCollapsedSection || comp?.options?.collapsed === true) {
      secondary.push(card);
      continue;
    }
    if (card.dataset.fit === 'stat' && card.dataset.state === 'missing') {
      secondary.push(card);
      continue;
    }
    if (card.dataset.fit === 'sheet' && card.querySelectorAll('tbody tr').length === 0) {
      secondary.push(card);
    }
  }
  if (!secondary.length) return;
  secondary.forEach(card => { card.hidden = true; });
  const bar = node('div', 'board-more-bar');
  bar.style.gridColumn = 'span 12';
  const btn = node('button', 'quiet board-more-toggle', `Show ${secondary.length} more details`);
  btn.type = 'button';
  let shown = false;
  btn.addEventListener('click', () => {
    shown = !shown;
    secondary.forEach(card => { card.hidden = !shown; });
    btn.textContent = shown ? 'Hide extra details' : `Show ${secondary.length} more details`;
  });
  bar.append(btn);
  grid.append(bar);
}

export async function renderSpec(spec, targetId = 'compose-grid', options = {}) {
  formulaView.spec = spec;
  formulaView.targetId = targetId;
  const grid = byId(targetId);
  const revision = grid?.dataset.revision;
  const keepShown = options.keepShown === true && targetId === 'compose-grid';
  const previous = targetId === 'compose-grid' ? [...grid.children] : [];
  const wasHidden = byId('compose-preview').hidden;
  const emptyWasHidden = byId('compose-empty').hidden;
  if (targetId === 'compose-grid' && !keepShown) {
    showSkeletons(spec, grid);
    markMetric('firstStructureAt');
    setStage('Loading journal data…');
    byId('compose-preview').hidden = false;
    byId('compose-empty').hidden = true;
  }
  try {
    const isBoard = targetId === 'active-personal-grid' || targetId === 'chat-view-grid';
    const payload = isBoard ? applySummaryViews(spec) : spec;
    const view = isBoard ? pageView() : null;
    const activeDay = view && view.viewPeriod === 'range' && view.rangeFrom && view.rangeTo && view.rangeFrom <= view.rangeTo
      ? { ...day(), localDate: view.rangeTo }
      : day();
    const result = await api('/api/adaptive/data', { pageSpec: payload, day: activeDay });
    markMetric('dataAt');
    await renderSpecData(spec, result, targetId, { immediate: keepShown });
    if (revision && grid) grid.dataset.revision = revision;
    if (keepShown) highlightGrid();
  } catch (error) {
    if (targetId === 'compose-grid') {
      grid.replaceChildren(...previous);
      byId('compose-preview').hidden = wasHidden;
      byId('compose-empty').hidden = emptyWasHidden;
      setStage(wasHidden ? 'Could not load the preview.' : 'Could not load the journal data. Previous view kept.', 'error');
    }
    throw error;
  }
}

const canvasTransitions = new WeakMap();

async function transitionCards(grid, cards) {
  const token = {};
  canvasTransitions.set(grid, token);
  if (globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    grid.replaceChildren(...cards);
    return;
  }
  const incoming = new Map(cards.map(card => [card.dataset.component, card.dataset.lego]));
  const previous = new Map();
  const exiting = [];
  for (const card of grid.children) {
    const id = card.dataset.component;
    if (incoming.get(id) === card.dataset.lego) previous.set(id, card.getBoundingClientRect());
    else exiting.push(card.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.96)' }], {
      duration: 150, easing: 'ease-in', fill: 'forwards',
    }).finished);
  }
  if (exiting.length) await Promise.allSettled(exiting);
  if (canvasTransitions.get(grid) !== token) return;
  grid.replaceChildren(...cards);
  for (const [index, card] of cards.entries()) {
    const from = previous.get(card.dataset.component);
    if (from) {
      const to = card.getBoundingClientRect();
      const x = from.left - to.left;
      const y = from.top - to.top;
      if (x || y) card.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], {
        duration: 340, easing: 'cubic-bezier(.2,.8,.2,1)',
      });
    } else card.animate([{ opacity: 0, transform: 'translateY(14px) scale(.97)' }, { opacity: 1, transform: 'none' }], {
      duration: 330, delay: Math.min(index, 5) * 36, easing: 'ease-out', fill: 'backwards',
    });
  }
}

export async function loadActiveView() {
  const active = byId('active-personal-view');
  if (!active) return;
  try {
    const { view } = await api('/api/adaptive/active');
    if (view) {
      byId('active-personal-title').textContent = view.pageSpec.title;
      byId('active-personal-meta').textContent = `${view.name} · revision ${view.revision}`;
      const activeGrid = byId('active-personal-grid');
      if (activeGrid) activeGrid.dataset.revision = String(view.revision ?? '');
      await renderSpec(view.pageSpec, 'active-personal-grid', { immediate: true });
    }
    active.hidden = !view;
    byId('standard-dashboard-overview').hidden = !!view;
    byId('standard-dashboard-main').hidden = !!view;
  } catch (error) {
    active.hidden = true;
    byId('standard-dashboard-overview').hidden = false;
    byId('standard-dashboard-main').hidden = false;
    byId('status').textContent = `Your saved view could not be opened. The standard dashboard is available. ${error.message}`;
  }
}

function renderGaps(gaps) {
  const container = byId('compose-gaps');
  if (!container) return;
  if (!gaps || !gaps.length) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.replaceChildren();
  container.append(node('h3', '', 'New support needed'));
  for (const gap of gaps) {
    container.append(node('p', '', gap.description));
    if (gap.buildRecipeId === 'raw-weight') {
      const button = node('button', 'quiet', 'Build verified private preview');
      button.type = 'button';
      button.addEventListener('click', () => void startPrivateBuild(byId('compose-request').value.trim() || gap.description));
      container.append(button);
    }
  }
  container.hidden = false;
}

function describeBuild(build) {
  const failure = build.failure_reason ? ` (${build.failure_reason})` : '';
  return {
    REQUESTED: 'Queued for verification.',
    BUILDING: 'Checking the candidate with the independent verifier.',
    REVIEW_READY: 'Verifier approved the candidate; registering disabled availability.',
    AVAILABLE_DISABLED: 'Verified preview ready. It stays off until you enable it.',
    FAILED: `Build failed verification${failure}. Your current view is unchanged.`,
    CANCELLED: 'Build cancelled. No preview or notification was created.',
  }[build.status] ?? `Build status: ${build.status}.`;
}

function createBuildRow(text) {
  const log = byId('compose-history');
  const nearEnd = historyAtEnd(log);
  const row = node('li', 'conversation-reply build-status-row');
  row.dataset.build = '1';
  row.append(node('strong', 'conversation-role', 'Vantage'), node('span', 'build-status', text));
  addCopy(row, text);
  log.append(row);
  sizeHistory();
  if (nearEnd) log.scrollTop = log.scrollHeight;
  buildRow = row;
  return row;
}

function updateBuildRow(text) {
  if (!buildRow || !buildRow.isConnected) createBuildRow(text);
  else buildRow.querySelector('.build-status').textContent = text;
  sizeHistory();
}

function buildActions(row, build, allowed) {
  row.querySelector('.build-actions')?.remove();
  const actions = node('div', 'build-actions');
  const button = (label, handler) => {
    const item = node('button', 'quiet', label);
    item.type = 'button';
    item.addEventListener('click', () => void handler());
    actions.append(item);
  };
  if (build.status === 'REQUESTED') button('Cancel queued build', () => cancelPrivateBuild(build.id));
  if (build.status === 'AVAILABLE_DISABLED') {
    if (allowed) {
      button('Preview the verified chart', previewVerified);
      button('Turn off private LEGO', disablePrivatePreview);
    } else {
      button('Enable preview', enablePrivatePreview);
      button('Keep it off', async () => { updateBuildRow('Kept off. No preview is enabled; the current view is unchanged.'); });
    }
  }
  if (build.status === 'FAILED') button('Retry build', () => startPrivateBuild('Raw daily weigh-ins'));
  if (actions.children.length) row.append(actions);
}

async function pollBuild(id, row) {
  globalThis.clearTimeout(buildPoll);
  let attempts = 0;
  const tick = async () => {
    attempts += 1;
    try {
      const result = await api('/api/adaptive/private-builds');
      const build = result.builds.find(item => item.id === id);
      if (build) {
        updateBuildRow(describeBuild(build));
        buildActions(row, build, result.allowed);
        if (['AVAILABLE_DISABLED', 'FAILED', 'CANCELLED'].includes(build.status)) {
          await refreshPrivateBuilds();
          setStage(build.status === 'AVAILABLE_DISABLED' ? 'Verified preview ready — it is off until you enable it.' : 'Private build finished', build.status === 'FAILED' ? 'error' : 'ready');
          return;
        }
      }
    } catch { /* keep polling until the bounded window ends */ }
    if (attempts >= 75) { setStage('The build is still running. Say “check the build” for its status.'); return; }
    buildPoll = globalThis.setTimeout(() => { void tick(); }, 1200);
  };
  await tick();
}

let privateBuildsPollTimer = null;

function ensurePrivateBuildPolling() {
  if (privateBuildsPollTimer) return;
  privateBuildsPollTimer = globalThis.setInterval(() => {
    if (!byId('page-compose')?.hidden) void refreshPrivateBuilds();
  }, 5000);
}

async function startPrivateBuild(text) {
  ensurePrivateBuildPolling();
  setStage('Checking for an existing verified preview…');
  try {
    const state = await api('/api/adaptive/private-builds');
    if (state.allowed) {
      const row = createBuildRow('The verified daily weigh-in preview is already enabled for this account. I won’t queue another build.');
      buildActions(row, { id: state.notifications?.[0]?.build_id, status: 'AVAILABLE_DISABLED' }, true);
      setStage('Verified preview already enabled', 'ready');
      return;
    }
    const ready = (state.notifications ?? []).find(item => !item.enabled);
    if (ready) {
      const row = createBuildRow('A verified daily weigh-in preview is already available. I won’t queue a duplicate; it stays off until you enable it.');
      buildActions(row, { id: ready.build_id, status: 'AVAILABLE_DISABLED' }, state.allowed);
      setStage('Verified preview already available — it is off until you enable it.', 'ready');
      return;
    }
    const active = (state.builds ?? []).find(item => /REQUESTED|BUILDING|REVIEW_READY/.test(item.status));
    if (active) {
      const row = createBuildRow(`A private build is already in progress. ${describeBuild(active)} I won’t queue a duplicate.`);
      await pollBuild(active.id, row);
      return;
    }
    const policy = await api('/api/personal/adaptive-policy');
    if (!policy.active || !policy.policy.allowedRecipes.includes('raw-weight')) {
      setStage('Recording one-hour consent for the reviewed, read-only recipe…');
      await api('/api/personal/adaptive-policy', { allowedRecipes: ['raw-weight'], ttlMinutes: 60 });
    }
    setStage('Queueing the private build…');
    const created = await api('/api/adaptive/private-builds', { recipe: 'raw-weight', request: text });
    const row = createBuildRow(created.reused
      ? `An existing private build is ${created.status.toLowerCase().replaceAll('_', ' ')}. I won’t create a duplicate.`
      : 'Queued for verification. Your current view stays active while the independent verifier runs.');
    buildActions(row, { id: created.id, status: created.status }, false);
    await pollBuild(created.id, row);
  } catch (error) {
    setStage('Private build request failed', 'error');
    say(error.message);
  }
}

async function cancelPrivateBuild(id) {
  try {
    await api('/api/adaptive/private-builds/cancel', { id });
    updateBuildRow('Build cancelled. No preview or notification was created.');
    setStage('Private build cancelled', 'ready');
    await refreshPrivateBuilds();
  } catch {
    updateBuildRow('The build could not be cancelled because it is already being verified. Your current view is unchanged.');
    setStage('Build already claimed by the verifier', 'error');
  }
}

async function enablePrivatePreview() {
  setStage('Enabling the verified private preview…');
  let enabled = false;
  try {
    await api('/api/adaptive/private-optin', { enabled: true });
    enabled = true;
    const preview = await api('/api/adaptive/private-preview', {});
    await renderSpec(preview.pageSpec);
    currentSpec = preview.pageSpec;
    byId('compose-title').textContent = preview.pageSpec.title;
    byId('compose-meta').textContent = 'Verified private preview · enabled for this account';
    byId('compose-preview').hidden = false;
    renderControls(currentSpec);
    renderGaps([]);
    say('Private preview enabled. Say “turn off private LEGO” to roll back to the standard dashboard.');
    setStage('Private preview ready', 'ready');
    await refreshPrivateBuilds();
  } catch (error) {
    setStage(enabled ? 'Private LEGO enabled · preview unavailable' : 'Private preview could not be enabled', 'error');
    say(enabled ? 'The private LEGO is enabled. Say “preview the verified chart” to try loading it again.' : error.message);
    finishMetrics('failed');
  }
}

async function previewVerified() {
  const state = await api('/api/adaptive/private-builds');
  if (!state.allowed) { say('The verified preview is available but still off. Say “enable the private preview” to turn it on.'); setStage(''); finishMetrics('local'); return; }
  setStage('Opening the verified private preview…');
  const preview = await api('/api/adaptive/private-preview', {});
  await renderSpec(preview.pageSpec);
  currentSpec = preview.pageSpec;
  byId('compose-title').textContent = preview.pageSpec.title;
  byId('compose-meta').textContent = 'Verified private preview · enabled for this account';
  byId('compose-preview').hidden = false;
  renderControls(currentSpec);
  renderGaps([]);
  say('Here is the verified private preview.');
  setStage('Private preview ready', 'ready');
  finishMetrics('local');
}

async function disablePrivatePreview() {
  setStage('Turning off the private preview…');
  await api('/api/adaptive/private-optin', { enabled: false });
  const active = await api('/api/adaptive/active');
  const rawActive = active.view?.pageSpec?.queries?.some(query => query.source === 'health.weight.daily-observations@1');
  if (active.view && !rawActive) {
    await openView(active.view);
    say('Private preview off. Your saved dashboard is restored; the standard dashboard remains available.');
  } else {
    currentSpec = null;
    renderGaps([]);
    await transitionCards(byId('compose-grid'), []);
    byId('compose-preview').hidden = true;
    byId('compose-empty').hidden = false;
    byId('compose-controls').hidden = true;
    byId('compose-title').textContent = 'Preview';
    byId('compose-meta').textContent = '';
    say('Private preview off. The canvas is cleared; your standard dashboard is unchanged.');
  }
  setStage('Private preview off', 'ready');
  await refreshPrivateBuilds();
}

async function refreshPrivateBuilds() {
  const target = byId('compose-builds');
  if (!target) return;
  try {
    const result = await api('/api/adaptive/private-builds');
    target.replaceChildren();
    if (!result.builds.length && !result.notifications.length) { target.hidden = true; return; }
    target.append(node('h3', '', 'Private LEGO builds'));
    for (const build of result.builds.slice(0, 5)) {
      target.append(node('p', '', `Raw daily weight · ${build.status}${build.failure_reason ? ` · ${build.failure_reason}` : ''}`));
      if (build.status === 'REQUESTED') {
        const cancel = node('button', 'quiet', 'Cancel queued build');
        cancel.type = 'button';
        cancel.addEventListener('click', () => void cancelPrivateBuild(build.id));
        target.append(cancel);
      }
    }
    if (result.notifications.length) {
      target.append(node('p', '', 'A verified raw-weight chart is ready. It is off until you enable it.'));
      const toggle = node('button', 'quiet', result.allowed ? 'Turn off private LEGO' : 'Enable and preview');
      toggle.type = 'button';
      toggle.addEventListener('click', () => void (result.allowed ? disablePrivatePreview() : enablePrivatePreview()));
      target.append(toggle);
    }
    target.hidden = false;
  } catch (error) { target.replaceChildren(node('p', 'compose-note', error.message)); target.hidden = false; }
}

let currentSpec = null;
let initialized = false;
let pending = 0;
let queue = Promise.resolve();
let followHistory = true;
let voiceSession;
let voiceTurn;
let playback;
let typedSpeech;
let lastSpoken = '';
let echoGuardUntil = 0;
let stageVisualActive = false;
let stageHideTimer;
let stageLeaveTimer;
let lastVisualUi;
let lastVisualRow;
let interrupted = false;
let thinkingTimer;
let ackTimer;
let voiceHeld = false;
let pendingEntry;
let voiceConfirm;
let oldestTurnId;
let hasOlderTurns = false;
let serverSpeaking = false;
let activeAudio;
let highlightTimer;
let viewGeneration = 0;
let activeMetrics;
let stageTimers = [];
let buildPoll;
let buildRow;
const submittedTurns = new Set();
const inFlightTurns = new Set();
const OUTBOX_STORAGE_KEY = 'vantage_chat_outbox_v1';

function outboxKey(id = threadId) {
  return id ? `thread:${id}` : 'default';
}

function readOutbox() {
  try {
    const raw = globalThis.localStorage?.getItem(OUTBOX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!Array.isArray(value) || !value.length) continue;
      const items = value.filter(item => item && typeof item.id === 'string' && typeof item.text === 'string');
      if (items.length) clean[key] = items;
    }
    return clean;
  } catch {
    return {};
  }
}

function writeOutbox(map) {
  try {
    if (!globalThis.localStorage) return;
    const next = {};
    for (const [key, list] of Object.entries(map || {})) {
      if (Array.isArray(list) && list.length) next[key] = list;
    }
    if (!Object.keys(next).length) globalThis.localStorage.removeItem(OUTBOX_STORAGE_KEY);
    else globalThis.localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* private browsing or storage disabled */
  }
}

function upsertOutboxItem(item) {
  if (!item || typeof item.id !== 'string') return;
  const map = readOutbox();
  const key = outboxKey(item.threadId);
  for (const bucketKey of Object.keys(map)) {
    map[bucketKey] = map[bucketKey].filter(entry => entry.id !== item.id);
  }
  map[key] = [...(map[key] || []), item];
  writeOutbox(map);
}

function removeOutboxItem(id) {
  if (!id) return;
  const map = readOutbox();
  let changed = false;
  for (const bucketKey of Object.keys(map)) {
    const filtered = map[bucketKey].filter(entry => entry.id !== id);
    if (filtered.length !== map[bucketKey].length) {
      map[bucketKey] = filtered;
      changed = true;
    }
  }
  if (changed) writeOutbox(map);
}

function migrateDefaultOutbox(newThreadId) {
  if (!newThreadId) return;
  const map = readOutbox();
  const pendingDefault = map.default;
  if (!pendingDefault?.length) return;
  const targetKey = outboxKey(newThreadId);
  const existing = map[targetKey] || [];
  const seen = new Set(existing.map(item => item.id));
  for (const item of pendingDefault) {
    if (!seen.has(item.id)) {
      existing.push({ ...item, threadId: newThreadId });
      seen.add(item.id);
    }
  }
  map[targetKey] = existing;
  delete map.default;
  writeOutbox(map);
}

function outboxItemsFor(id = threadId) {
  const map = readOutbox();
  return [...(map[outboxKey(id)] || [])];
}

function findUserRow(turnId) {
  if (!turnId) return null;
  const rows = document.querySelectorAll('#compose-history > li.conversation-user[data-turn-id]');
  for (const row of rows) {
    if (row.dataset.turnId === turnId) return row;
  }
  return null;
}

function clearTransientErrorReplies(turnId) {
  if (!turnId) return;
  const rows = document.querySelectorAll('#compose-history > li[data-transient-for]');
  for (const row of rows) {
    if (row.dataset.transientFor === turnId) row.remove();
  }
}

function setUserDelivery(row, state, options = {}) {
  if (!row) return;
  row.dataset.delivery = state;
  let foot = row.querySelector(':scope > .conversation-bubble-foot');
  if (!foot) {
    foot = node('div', 'conversation-bubble-foot');
    row.append(foot);
  }
  let delivery = foot.querySelector(':scope > .conversation-delivery');
  if (!delivery) {
    delivery = node('span', 'conversation-delivery');
    foot.append(delivery);
  }
  delivery.dataset.state = state;
  if (state === 'sending') {
    delivery.replaceChildren(node('span', 'conversation-delivery-label', 'Sending…'));
  } else if (state === 'sent') {
    const tick = node('span', 'conversation-delivery-tick', '✓');
    tick.setAttribute('aria-label', 'Sent');
    tick.title = 'Sent';
    delivery.replaceChildren(tick);
  } else if (state === 'failed') {
    const isConnection = options.reason === 'offline' || options.reason === 'network';
    const failureText = isConnection
      ? 'Waiting for connection · '
      : options.reason === 'timeout'
        ? 'Timed out · '
        : options.reason === 'aborted'
          ? 'Stopped · '
          : 'Didn’t get a reply · ';
    const label = node('span', 'conversation-delivery-label', failureText);
    const retry = node('button', 'conversation-inline-retry', 'Retry');
    retry.type = 'button';
    if (options.error) retry.title = options.error;
    retry.addEventListener('click', () => { options.onRetry?.(); });
    delivery.replaceChildren(label, retry);
  }
  sizeHistory();
}

function retryOutboxItem(turnId) {
  if (!turnId || inFlightTurns.has(turnId)) return;
  const map = readOutbox();
  let found;
  for (const list of Object.values(map)) {
    found = list.find(item => item.id === turnId);
    if (found) break;
  }
  const row = findUserRow(turnId);
  const text = found?.text || row?.querySelector('.conversation-text')?.textContent || '';
  if (!text.trim()) return;
  const createdAt = found?.createdAt || row?.querySelector('time')?.dateTime || new Date().toISOString();
  enqueue(text, turnId, undefined, {
    retry: true,
    row,
    createdAt,
    threadId: found?.threadId ?? threadId ?? null
  });
}

function flushOutbox() {
  if (globalThis.navigator?.onLine === false) return;
  const items = outboxItemsFor(threadId);
  for (const item of items) {
    if (!inFlightTurns.has(item.id)) retryOutboxItem(item.id);
  }
}

function restoreOutboxForCurrentThread() {
  const items = outboxItemsFor(threadId);
  if (!items.length) return;
  const log = byId('compose-history');
  if (!log) return;
  if (log.hidden) setHistoryExpanded(true);
  let autoFlush = false;
  for (const item of items) {
    if (item.reason === 'model') {
      removeOutboxItem(item.id);
      continue;
    }
    let row = findUserRow(item.id);
    if (!row) row = history('You', item.text, item.id, item.createdAt);
    const canAutoSend = globalThis.navigator?.onLine !== false && (item.status === 'pending' || item.reason === 'offline');
    if (canAutoSend) {
      setUserDelivery(row, 'sending');
      autoFlush = true;
    } else {
      setUserDelivery(row, 'failed', {
        reason: item.reason || 'offline',
        error: item.error || '',
        onRetry: () => { retryOutboxItem(item.id); }
      });
    }
  }
  if (autoFlush) flushOutbox();
}

function setStage(text, kind = 'progress') {
  const element = byId('compose-stage');
  if (!element) return;
  element.hidden = !text;
  element.textContent = text ?? '';
  element.dataset.kind = kind;
  mirrorStatus(text);
  if (text && activeMetrics && activeMetrics.ackAt === undefined && activeMetrics.startedAt !== undefined)
    activeMetrics.ackAt = Math.round(performance.now() - activeMetrics.startedAt);
}

const voiceLabels = {
  listening: 'Listening',
  hearing: 'Hearing',
  sending: 'Sending',
  thinking: 'Thinking',
  speaking: 'Speaking',
  held: 'Held',
  error: 'Voice error'
};

function mirrorStatus(text) {
  if (voiceSession) return;
  const line = byId('compose-speech-status');
  if (line) line.textContent = text ?? '';
  delete byId('compose-voice')?.dataset.voiceState;
}

function setVoiceState(state) {
  const dock = byId('compose-voice');
  if (!dock || !voiceLabels[state]) return;
  dock.dataset.voiceState = state;
  const line = byId('compose-speech-status');
  if (line) line.textContent = voiceLabels[state];
  const stop = byId('compose-speech-stop');
  if (stop) stop.hidden = state !== 'speaking';
}

function assistantSpeaking() {
  return serverSpeaking || Boolean(globalThis.speechSynthesis?.speaking);
}

function stopSpokenAudio() {
  if (activeAudio) {
    try { activeAudio.pause(); } catch { /* already ended */ }
    activeAudio = undefined;
  }
  serverSpeaking = false;
  stopSpeaking();
}

function dayKey(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function dayHeading(value) {
  const date = value ? new Date(value) : new Date();
  return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric', timeZone: zone }).format(date);
}

function formatClock(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: zone }).format(date);
}

function appendPlain(parent, text) {
  const pattern = /\*\*([^*]+)\*\*/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(text))) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const strong = document.createElement('strong');
    strong.textContent = match[1];
    parent.append(strong);
    last = match.index + match[0].length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function tableCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}

function isTableLine(line) {
  const text = line.trim();
  return text.startsWith('|') && text.endsWith('|') && text.split('|').length > 2;
}

function isStreamingTableTail(line) {
  const text = line.trim();
  return text.startsWith('|') && text.includes('|', 1);
}

function isRuleLine(line) {
  const cells = tableCells(line).filter((cell, idx, arr) => !(idx === arr.length - 1 && cell === '' && !line.trim().endsWith('|')));
  return cells.length > 0 && cells.every(cell => /^:?-*:?$/.test(cell) && cell.includes('-'));
}

function appendTable(container, rows) {
  const table = document.createElement('table');
  table.className = 'conversation-table';
  rows.forEach((cells, index) => {
    const row = document.createElement('tr');
    for (const cell of cells) {
      const item = document.createElement(index === 0 ? 'th' : 'td');
      appendPlain(item, cell);
      row.append(item);
    }
    table.append(row);
  });
  container.append(table);
}

function fillMessage(container, text) {
  container.replaceChildren();
  const source = String(text ?? '');
  if (!source) return;
  const streaming = container.dataset?.streaming === 'true';
  const lines = source.split('\n');
  let list = null;
  const closeList = () => {
    if (!list) return;
    container.append(list);
    list = null;
  };
  const matchesTable = (line, idx) => (
    isTableLine(line) || (streaming && idx === lines.length - 1 && isStreamingTableTail(line))
  );
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (matchesTable(line, index)) {
      closeList();
      const rows = [];
      while (index < lines.length && matchesTable(lines[index], index)) {
        const candidate = lines[index];
        if (!isRuleLine(candidate)) {
          const rawCells = tableCells(candidate);
          if (rawCells.some(Boolean)) rows.push(rawCells);
        }
        index += 1;
      }
      index -= 1;
      if (rows.length) appendTable(container, rows);
      continue;
    }
    if (/^\s*(?:[-*•])\s+/.test(line)) {
      list ??= document.createElement('ul');
      const item = document.createElement('li');
      appendPlain(item, line.replace(/^\s*(?:[-*•])\s+/, ''));
      list.append(item);
      continue;
    }
    closeList();
    if (!line.trim()) {
      container.append(document.createElement('br'));
      continue;
    }
    if (/^#{1,4}\s+/.test(line.trim())) {
      const heading = document.createElement('strong');
      heading.className = 'conversation-line';
      appendPlain(heading, line.trim().replace(/^#{1,4}\s+/, ''));
      container.append(heading);
      continue;
    }
    const paragraph = document.createElement('span');
    paragraph.className = 'conversation-line';
    appendPlain(paragraph, line);
    container.append(paragraph);
  }
  closeList();
}

const iconPaths = {
  copy: ['M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z', 'M5 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  up: ['M12 19V5', 'M6 11l6-6 6 6'],
  down: ['M12 5v14', 'M6 13l6 6 6-6'],
  retry: ['M20 12a8 8 0 1 1-2.6-5.9', 'M20 4v5h-5'],
  stop: ['M8 8h8v8H8z'],
  chart: ['M5 20v-8', 'M12 20V5', 'M19 20v-5']
};

function iconSvg(icon) {
  const svg = svgNode('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' });
  for (const d of iconPaths[icon] ?? []) svg.append(svgNode('path', { d }));
  return svg;
}

function iconButton(icon, label, className) {
  const button = node('button', `row-icon ${className}`);
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.title = label;
  button.append(iconSvg(icon));
  return button;
}

function setIcon(button, icon, label) {
  button.replaceChildren(iconSvg(icon));
  button.setAttribute('aria-label', label);
  button.title = label;
}

function rowActions(row) {
  let group = row.querySelector(':scope > .row-actions');
  if (!group) {
    group = node('div', 'row-actions');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Message actions');
    const anchor = row.querySelector(':scope > .conversation-text');
    if (anchor?.nextSibling) row.insertBefore(group, anchor.nextSibling);
    else row.append(group);
  }
  return group;
}

function postSignal(row, kind) {
  const exchangeId = row?.dataset.exchangeId;
  if (!exchangeId) return;
  void api('/api/chat/signal', { exchangeId, kind }).catch(() => {});
}

function rememberExchange(row, id) {
  if (!row || !id) return;
  row.dataset.exchangeId = id;
  const earlier = row.previousElementSibling;
  if (earlier?.classList.contains('conversation-user')) earlier.dataset.exchangeId = id;
}

function addThumbs(row) {
  if (row.querySelector('.conversation-up')) return;
  const up = iconButton('up', 'This helped', 'conversation-up');
  const down = iconButton('down', 'This missed', 'conversation-down');
  const pick = (button, other, kind) => {
    button.addEventListener('click', () => {
      button.classList.add('is-done');
      other.classList.remove('is-done');
      postSignal(row, kind);
    });
  };
  pick(up, down, 'thumb-up');
  pick(down, up, 'thumb-down');
  rowActions(row).append(up, down);
}

function addCopy(row, text) {
  if (row.querySelector('.conversation-copy')) return;
  const button = iconButton('copy', 'Copy message', 'conversation-copy');
  button.addEventListener('click', async () => {
    const value = String(text ?? '');
    try {
      await navigator.clipboard.writeText(value);
      setIcon(button, 'check', 'Copied');
      button.classList.add('is-done');
      postSignal(row, 'copy');
    } catch {
      setIcon(button, 'copy', 'Copy failed');
    }
    globalThis.setTimeout(() => {
      if (!button.isConnected) return;
      button.classList.remove('is-done');
      setIcon(button, 'copy', 'Copy message');
    }, 1200);
  });
  rowActions(row).prepend(button);
}

function addRetry(row, text) {
  if (!text || row.querySelector('.conversation-retry')) return;
  const button = iconButton('retry', 'Send again', 'conversation-retry');
  button.addEventListener('click', () => { postSignal(row, 'retry'); enqueue(text); });
  rowActions(row).append(button);
}

function addStop(row, abort) {
  for (const button of document.querySelectorAll('#compose-history .conversation-stop')) button.remove();
  const button = iconButton('stop', 'Stop this reply', 'conversation-stop');
  button.addEventListener('click', () => abort());
  rowActions(row).append(button);
}

function appendDayHeading(log, createdAt) {
  const key = dayKey(createdAt);
  if (!key || log.lastElementChild?.dataset.day === key) return;
  const heading = node('li', 'conversation-day', dayHeading(createdAt));
  heading.dataset.day = key;
  log.append(heading);
}

function highlightGrid() {
  if (prefersReducedMotion()) return;
  const grid = byId('compose-grid');
  if (!grid) return;
  grid.classList.remove('compose-grid-highlight');
  void grid.offsetWidth;
  grid.classList.add('compose-grid-highlight');
  globalThis.clearTimeout(highlightTimer);
  highlightTimer = globalThis.setTimeout(() => grid.classList.remove('compose-grid-highlight'), 600);
}

function beginMetrics(request) {
  activeMetrics = { request, startedAt: performance.now(), outcome: null };
  globalThis.__composeMetrics ??= [];
  globalThis.__composeMetrics.push(activeMetrics);
}

function markMetric(name) {
  if (!activeMetrics || activeMetrics[name] !== undefined) return;
  activeMetrics[name] = Math.round(performance.now() - activeMetrics.startedAt);
}

function finishMetrics(outcome, extra = {}) {
  if (activeMetrics) {
    activeMetrics.outcome = outcome;
    activeMetrics.durationMs = Math.round(performance.now() - activeMetrics.startedAt);
    Object.assign(activeMetrics, extra);
  }
  clearWatchdog();
  activeMetrics = undefined;
}

function clearWatchdog() {
  for (const timer of stageTimers) globalThis.clearTimeout(timer);
  stageTimers = [];
}

function historyAtEnd(log) {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 10;
}

function history(role, text, turnId, createdAt = new Date().toISOString()) {
  const log = byId('compose-history');
  const nearEnd = historyAtEnd(log);
  appendDayHeading(log, createdAt);
  const you = role === 'You' || role === 'user';
  const row = node('li', you ? 'conversation-user is-arriving' : 'conversation-reply is-arriving');
  if (turnId) row.dataset.turnId = turnId;
  row.dataset.day = dayKey(createdAt);
  const label = role === 'user' ? 'You' : role === 'assistant' ? 'Vantage' : role;
  const body = node('span', 'conversation-text');
  fillMessage(body, text);
  const foot = node('div', 'conversation-bubble-foot');
  const time = node('time', 'conversation-time', formatClock(createdAt));
  time.dateTime = createdAt;
  foot.append(time);
  row.append(node('strong', 'conversation-role', label), body, foot);
  if (text) addCopy(row, text);
  if (you && text) addRetry(row, text);
  log.append(row);
  byId('compose-history-controls').hidden = false;
  syncEarlier();
  sizeHistory();
  if (nearEnd) log.scrollTop = log.scrollHeight;
  return row;
}

function syncEarlier() {
  const earlier = byId('compose-earlier');
  if (earlier) earlier.hidden = true;
}

function setHistoryExpanded(expanded) {
  const log = byId('compose-history');
  const toggle = byId('compose-history-toggle');
  log.hidden = !expanded;
  const label = expanded ? 'Collapse chat history' : 'Show chat history';
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-label', label);
  toggle.title = label;
  if (expanded) {
    const icon = node('span', '', '×');
    icon.setAttribute('aria-hidden', 'true');
    toggle.replaceChildren(icon);
    sizeHistory();
    log.scrollTop = log.scrollHeight;
  } else {
    toggle.textContent = label;
  }
}

function sizeHistory() {
  const log = byId('compose-history');
  if (log.hidden) return;
  const newest = log.lastElementChild;
  if (!newest) return;
  const first = [...log.children].slice(-3).find(item => item.offsetParent !== null) ?? newest;
  const padding = Number.parseFloat(globalThis.getComputedStyle(log).paddingBlockStart);
  const height = newest.offsetTop + newest.offsetHeight - first.offsetTop;
  log.style.setProperty('--recent-height', `${Math.ceil(height + 2 * padding + 2)}px`);
}

const modelSilentReply = 'I didn’t get a reply just then. Ask me again in a moment. Nothing was changed.';

function announceReply(text) {
  const live = byId('compose-reply-live');
  if (!live) return;
  const value = String(text ?? '').trim();
  if (!value) return;
  live.textContent = '';
  globalThis.requestAnimationFrame(() => {
    if (live.isConnected) live.textContent = value;
  });
}

function replyOffersUndo(text) {
  const value = String(text ?? '').trim();
  if (/^Saved pages\b/.test(value)) return false;
  return /\bSaved\b/.test(value)
    || /undo\s+removes|say\s+[“"']?undo[”"']?\s+to\s+remove/i.test(value);
}

async function refreshShowingChart() {
  if (stageVisualActive && currentSpec) {
    try { await renderSpec(currentSpec, 'compose-grid', { keepShown: true }); }
    catch { /* the chart stays as it was */ }
  }
  if (formulaView?.spec && formulaView?.targetId && formulaView.targetId !== 'compose-grid') {
    const host = byId(formulaView.targetId);
    if (host && host.isConnected && !host.closest('[hidden]')) {
      try { await renderSpec(formulaView.spec, formulaView.targetId, { immediate: true }); }
      catch { /* keep open dashboard as-is */ }
    }
  }
  globalThis.dispatchEvent(new CustomEvent('vantage:data-changed'));
}

function addTableUndo(row) {
  if (!row || row.querySelector('.conversation-undo-change')) return;
  row.querySelectorAll('.conversation-undo, .qf-inline-undo-btn').forEach(btn => btn.remove());
  const button = node('button', 'conversation-undo-change qf-inline-undo-btn', 'Undo');
  button.type = 'button';
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Undoing…';
    try {
      await api('/api/table/undo', {});
      button.textContent = 'Undone';
      await refreshShowingChart();
    } catch (error) {
      button.disabled = false;
      button.textContent = error?.message || 'Undo failed';
    }
  });
  const actions = rowActions(row);
  const copy = actions.querySelector('.conversation-copy');
  if (copy?.nextSibling) actions.insertBefore(button, copy.nextSibling);
  else actions.append(button);
}

function addUndo(row) {
  if (!row || row.querySelector('.conversation-undo-change, .qf-inline-undo-btn')) return;
  const button = node('button', 'conversation-undo qf-inline-undo-btn', 'Undo');
  button.type = 'button';
  button.addEventListener('click', () => {
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Undoing…';
    const input = byId('compose-request') || byId('compose-input');
    const form = byId('compose-form');
    if (input && form && !form.hidden && typeof form.requestSubmit === 'function') {
      input.value = 'undo';
      input.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
      form.requestSubmit();
    } else {
      enqueue('undo');
    }
  });
  const actions = rowActions(row);
  const copy = actions.querySelector('.conversation-copy');
  if (copy?.nextSibling) actions.insertBefore(button, copy.nextSibling);
  else actions.append(button);
  sizeHistory();
}

function noteAssistantReply(row, text, hasUndo = false) {
  const value = String(text ?? '');
  const banner = byId('compose-model-banner');
  if (banner) banner.hidden = value !== modelSilentReply;
  announceReply(value);
  for (const button of document.querySelectorAll('#compose-history .conversation-undo, #compose-history .qf-inline-undo-btn')) button.remove();
  if (row && (hasUndo || replyOffersUndo(value))) addUndo(row);
}

function say(text, spoken = text) {
  byId('compose-status').textContent = text;
  mirrorStatus(text);
  const row = history('Vantage', text);
  row.dataset.spoken = spoken;
  noteAssistantReply(row, text);
  return row;
}
function answer(text, spoken = text) {
  return say(text, spoken);
}

function enqueue(request, turnId = globalThis.crypto.randomUUID(), session, options = {}) {
  const text = String(request ?? '').trim();
  if (!text) return false;
  if (inFlightTurns.has(turnId)) return false;
  if (!options.retry && submittedTurns.has(turnId)) return false;
  if (!session) stopSpeaking();
  if (byId('compose-history').hidden) setHistoryExpanded(true);
  if (text.length > 4000 || (!options.retry && pending >= 3)) {
    const message = text.length > 4000 ? 'That was a long request. Could you try it in two parts?' : 'Give me a moment to finish the current request.';
    say(message);
    if (session) void respondInVoice(session, message);
    return false;
  }

  const createdAt = options.createdAt || new Date().toISOString();
  let userRow = options.row || findUserRow(turnId);
  if (!userRow) userRow = history('You', text, turnId, createdAt);
  clearTransientErrorReplies(turnId);

  const outboxItem = {
    id: turnId,
    text,
    threadId: options.threadId ?? threadId ?? null,
    createdAt,
    status: 'pending',
    reason: ''
  };
  upsertOutboxItem(outboxItem);
  setUserDelivery(userRow, 'sending');

  if (globalThis.navigator?.onLine === false) {
    upsertOutboxItem({ ...outboxItem, status: 'failed', reason: 'offline', error: 'Waiting for connection' });
    setUserDelivery(userRow, 'failed', {
      reason: 'offline',
      error: 'Waiting for connection',
      onRetry: () => { retryOutboxItem(turnId); }
    });
    setStage('Waiting for connection', 'error');
    return true;
  }

  const turn = new globalThis.AbortController();
  if (session) {
    voiceTurn?.abort();
    voiceTurn = turn;
    setVoiceState('sending');
  }
  const wasInterrupted = options.interrupted === true || interrupted;
  interrupted = false;
  submittedTurns.add(turnId);
  inFlightTurns.add(turnId);
  pending += 1;
  queue = queue.then(async () => {
    if (turn.signal.aborted || session?.signal.aborted) {
      upsertOutboxItem({ ...outboxItem, threadId: outboxItem.threadId ?? threadId ?? null, status: 'failed', reason: 'aborted' });
      setUserDelivery(userRow, 'failed', {
        reason: 'aborted',
        onRetry: () => { retryOutboxItem(turnId); }
      });
      return;
    }
    if (session) setVoiceState('thinking');
    setUserDelivery(userRow, 'sending');
    beginMetrics(text);
    let result;
    try {
      result = await compose(text, turn.signal, wasInterrupted, Boolean(session), () => turn.abort(), { turnId });
    } catch (error) {
      if (!turn.signal.aborted && error?.name !== 'AbortError') {
        result = { ok: false, reason: 'network', error: error?.message || 'Request failed.' };
        setStage('Waiting for connection', 'error');
        finishMetrics('failed', { error: error?.message });
      } else {
        result = { ok: false, reason: 'aborted' };
      }
    }
    if (turn.signal.aborted || result?.reason === 'aborted') {
      if (result?.replyRow?.dataset.spoken) {
        removeOutboxItem(turnId);
        setUserDelivery(userRow, 'sent');
      } else {
        upsertOutboxItem({ ...outboxItem, threadId: outboxItem.threadId ?? threadId ?? null, status: 'failed', reason: 'aborted' });
        setUserDelivery(userRow, 'failed', {
          reason: 'aborted',
          onRetry: () => { retryOutboxItem(turnId); }
        });
      }
      if (session === voiceSession && voiceTurn === turn && !assistantSpeaking()) setVoiceState(voiceHeld ? 'held' : 'listening');
      return;
    }
    if (result?.ok) {
      removeOutboxItem(turnId);
      setUserDelivery(userRow, 'sent');
    } else {
      const reason = result?.reason || 'server';
      if (reason === 'model') {
        removeOutboxItem(turnId);
      } else {
        upsertOutboxItem({
          ...outboxItem,
          threadId: outboxItem.threadId ?? threadId ?? null,
          status: 'failed',
          reason,
          error: result?.error || ''
        });
      }
      setUserDelivery(userRow, 'failed', {
        reason,
        error: result?.error || '',
        onRetry: () => { retryOutboxItem(turnId); }
      });
    }
    if (activeMetrics) { finishMetrics('local'); setStage(''); }
    else if (/Thinking about|Working on it|Planning the layout|Checking the trusted/.test(byId('compose-stage')?.textContent ?? '')) setStage('');
    const reply = result?.replyRow?.dataset.spoken;
    if (session) await respondInVoice(session, reply);
    else if (reply && speaksTypedReplies()) void speakTypedReply(reply);
  }).catch(error => {
    if (turn.signal.aborted || error?.name === 'AbortError') return;
    if (session && session === voiceSession) stopVoice();
    upsertOutboxItem({
      ...outboxItem,
      threadId: outboxItem.threadId ?? threadId ?? null,
      status: 'failed',
      reason: 'network',
      error: error?.message || ''
    });
    setUserDelivery(userRow, 'failed', {
      reason: 'network',
      error: error?.message || '',
      onRetry: () => { retryOutboxItem(turnId); }
    });
  }).finally(() => {
    inFlightTurns.delete(turnId);
    if (voiceTurn === turn) voiceTurn = undefined;
    pending -= 1;
  });
  return true;
}

function interruptVoice() {
  interrupted = true;
  playback?.abort();
  stopSpokenAudio();
  voiceTurn?.abort();
  if (voiceSession && !voiceHeld && !speech.running()) void speech.start();
  const dock = byId('compose-voice');
  dock?.classList.add('is-interrupted');
  globalThis.setTimeout(() => dock?.classList.remove('is-interrupted'), 900);
  setVoiceState(voiceHeld ? 'held' : 'listening');
}

async function playServerSpeech(text, signal, onStart) {
  if (!text || signal?.aborted) return 'aborted';
  let response;
  try {
    const studioVoice = preferredStudioVoice();
    const prosody = voiceSettings();
    response = await fetch('/api/speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        ...(studioVoice ? { voice: studioVoice } : {}),
        ...(Number.isFinite(prosody.rate) ? { rate: prosody.rate } : {})
      }),
      signal
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return 'aborted';
    return 'fallback';
  }
  if (signal?.aborted) return 'aborted';
  if (response.status === 501 || !response.ok) return 'fallback';
  const type = response.headers.get('content-type') || '';
  if (type.includes('json') || type.startsWith('text/')) return 'fallback';
  const blob = await response.blob();
  if (signal?.aborted) return 'aborted';
  if (!blob.size || (blob.type && blob.type.includes('json'))) return 'fallback';
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  activeAudio = audio;
  serverSpeaking = true;
  onStart?.();
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (activeAudio === audio) activeAudio = undefined;
    serverSpeaking = false;
    try { audio.pause(); } catch { /* already ended */ }
    URL.revokeObjectURL(url);
  };
  try {
    const outcome = await new Promise(resolve => {
      const onAbort = () => { finish(); resolve('aborted'); };
      signal?.addEventListener('abort', onAbort, { once: true });
      audio.onended = () => {
        if (signal?.aborted) return;
        signal?.removeEventListener('abort', onAbort);
        finish();
        resolve('played');
      };
      audio.onerror = () => {
        signal?.removeEventListener('abort', onAbort);
        finish();
        resolve('fallback');
      };
      audio.play().catch(() => {
        signal?.removeEventListener('abort', onAbort);
        finish();
        resolve(signal?.aborted ? 'aborted' : 'fallback');
      });
    });
    return outcome;
  } catch {
    finish();
    return signal?.aborted ? 'aborted' : 'fallback';
  }
}

async function speakTurn(text, signal) {
  const mark = () => { if (!signal.aborted) setVoiceState('speaking'); };
  const outcome = await playServerSpeech(text, signal, mark);
  if (outcome === 'aborted' || signal.aborted) return false;
  if (outcome === 'played') return true;
  return speakLocally(text, { signal, onStart: mark });
}

let earlySpeech = Promise.resolve();

async function respondInVoice(session, reply) {
  if (session !== voiceSession || session.signal.aborted || !reply) return;
  await earlySpeech;
  const row = byId('compose-history')?.lastElementChild;
  const rest = row?.dataset.rest ?? '';
  const text = row?.dataset.leadSpoken === '1' ? rest : reply;
  if (!text) {
    if (voiceHeld) setVoiceState('held');
    else setVoiceState('listening');
    return;
  }
  lastSpoken = text;
  const bargeIn = bargeInEnabled();
  if (!bargeIn) speech.stop();
  else if (!voiceHeld && !speech.running()) await speech.start();
  const controller = new globalThis.AbortController();
  playback = controller;
  echoGuardUntil = Date.now() + 30_000;
  setVoiceState('speaking');
  const onSessionAbort = () => controller.abort();
  session.signal.addEventListener('abort', onSessionAbort, { once: true });
  const split = splitSpokenReply(text);
  const playedLead = await speakTurn(split.lead || text, controller.signal);
  const played = split.rest && !controller.signal.aborted ? await speakTurn(split.rest, controller.signal) : playedLead;
  session.signal.removeEventListener('abort', onSessionAbort);
  if (playback === controller) playback = undefined;
  echoGuardUntil = Date.now() + 3_000;
  if (controller.signal.aborted || session.signal.aborted) return;
  if (played) playVoiceCue('done');
  else say('Voice playback is unavailable. My reply is in the conversation.');
  if (voiceHeld) {
    setVoiceState('held');
    return;
  }
  if (!speech.running()) await speech.start();
  setVoiceState('listening');
}

async function speakTypedReply(reply) {
  typedSpeech?.abort();
  const controller = new globalThis.AbortController();
  typedSpeech = controller;
  lastSpoken = reply;
  echoGuardUntil = Date.now() + 30_000;
  const stopButton = byId('compose-reply-stop');
  if (stopButton) stopButton.hidden = false;
  const played = await speakLocally(reply, {
    signal: controller.signal,
    onStart: () => { byId('compose-speech-status').textContent = 'Speaking reply · stop available'; }
  });
  echoGuardUntil = Date.now() + 3_000;
  if (typedSpeech === controller) typedSpeech = undefined;
  if (stopButton) stopButton.hidden = true;
  if (!played && !controller.signal.aborted) byId('compose-speech-status').textContent = 'Voice playback is unavailable.';
}

const speech = localSpeech({
  partial(text) {
    const transcript = byId('compose-transcript');
    transcript.textContent = text;
    transcript.scrollTop = transcript.scrollHeight;
    if (!voiceSession || voiceHeld) return;
    const speaking = assistantSpeaking();
    if (text && !speaking) setVoiceState('hearing');
    else if (!text && !speaking && !voiceTurn) setVoiceState('listening');
    if (speaking) {
      const echo = isLikelyEcho(text, lastSpoken, 0.6);
      const candidate = isBargeInPhrase(text) || isBargeInCandidate(text, lastSpoken, 1200, { minWords: 3 });
      if (candidate && !echo && bargeInEnabled()) interruptVoice();
      return;
    }
    if (Date.now() < echoGuardUntil && isLikelyEcho(text, lastSpoken, 0.5)) return;
    if (voiceTurn && isBargeInCandidate(text, '', 1000, { minWords: 2 })) {
      voiceTurn.abort();
      setVoiceState('hearing');
    }
  },
  final({ id, text }) {
    if (!voiceSession) return;
    const awaitingConfirmation = Boolean(pendingEntry) || Boolean(voiceConfirm);
    if (!awaitingConfirmation && isStopIntent(text)) {
      interruptVoice();
      interrupted = false;
      byId('compose-transcript').textContent = '';
      setVoiceState('listening');
      return;
    }
    if (!awaitingConfirmation && Date.now() < echoGuardUntil && isLikelyEcho(text, lastSpoken, 0.5)) {
      byId('compose-transcript').textContent = '';
      setVoiceState(voiceHeld ? 'held' : 'listening');
      return;
    }
    const speaking = assistantSpeaking();
    if (speaking && !isBargeInPhrase(text) && !bargeInEnabled()) {
      byId('compose-transcript').textContent = '';
      return;
    }
    if (!awaitingConfirmation && isBackchannel(text) && (speaking || voiceTurn)) {
      byId('compose-transcript').textContent = '';
      return;
    }
    if (speaking) interruptVoice();
    else if (voiceTurn) voiceTurn.abort();
    byId('compose-transcript').textContent = '';
    setVoiceState('sending');
    playVoiceCue('heard');
    enqueue(text, id, voiceSession, { interrupted: interrupted || speaking });
  },
  status(text) {
    byId('compose-status').textContent = text;
    if (voiceSession && /listening/i.test(text) && !voiceHeld && !assistantSpeaking() && !voiceTurn) setVoiceState('listening');
  },
  activity(kind) {
    byId('compose-voice')?.classList.toggle('is-speaking', kind === 'speech-start');
    if (!voiceSession || voiceHeld || assistantSpeaking()) return;
    if (kind === 'speech-start') setVoiceState('hearing');
    if (kind === 'speech-end' && !byId('compose-transcript')?.textContent && !voiceTurn) setVoiceState('listening');
  },
  error(text) {
    stopVoice();
    say(text);
    setStage(/permission|microphone|speech/i.test(text) ? 'Microphone blocked — typing still works' : 'Voice stopped — typing still works', 'error');
    setVoiceState('error');
  },
  setup() {
    stopVoice();
    const row = say('Set up the English speech pack to use your mic.');
    const install = node('button', 'quiet', 'Set up on-device speech');
    install.type = 'button';
    install.addEventListener('click', async () => {
      install.disabled = true;
      try {
        const ready = await speech.install();
        say(ready ? 'Speech pack ready. Select Start mic when you want to speak.' : 'Speech setup could not finish. You can try again or type.');
        if (ready) install.remove();
      } catch {
        say('The browser declined speech setup. Check browser permissions or type.');
      } finally {
        install.disabled = false;
      }
    });
    row.append(install);
    sizeHistory();
    byId('compose-history').scrollTop = byId('compose-history').scrollHeight;
  },
});

export function stopVoice(focus = false) {
  setStage('');
  globalThis.clearInterval(thinkingTimer);
  thinkingTimer = undefined;
  globalThis.clearInterval(ackTimer);
  ackTimer = undefined;
  voiceTurn?.abort();
  voiceTurn = undefined;
  playback?.abort();
  playback = undefined;
  typedSpeech?.abort();
  typedSpeech = undefined;
  stopSpokenAudio();
  voiceSession?.abort();
  voiceSession = undefined;
  voiceHeld = false;
  interrupted = false;
  lastSpoken = '';
  echoGuardUntil = 0;
  speech.stop();
  byId('compose-speech-stop').hidden = true;
  byId('compose-reply-stop').hidden = true;
  byId('page-compose')?.classList.remove('voice-mode');
  byId('compose-voice')?.classList.remove('is-live', 'is-held', 'is-entering', 'is-speaking', 'is-interrupted');
  delete byId('compose-voice')?.dataset.voiceState;
  byId('compose-voice').hidden = true;
  byId('compose-form').hidden = false;
  byId('compose-transcript').textContent = '';
  if (byId('compose-speech-status')) byId('compose-speech-status').textContent = 'Mic off · typing is available';
  if (focus) byId('compose-request').focus();
}

async function openView(view) {
  await renderSpec(view.pageSpec);
  renderControls(view.pageSpec);
  renderGaps([]);
  currentSpec = view.pageSpec;
  byId('compose-title').textContent = view.pageSpec.title;
  byId('compose-meta').textContent = `Saved draft · revision ${view.revision} · ${view.status}`;
  byId('compose-preview').hidden = false;
}

function isConversationEligible(text) {
  return Boolean(text.trim());
}

function activityList(row) {
  const details = node('details', 'how-got');
  details.open = true;
  const summary = node('summary', '', 'How I got this');
  const list = node('ol', 'activity');
  const meta = node('p', 'conversation-trace', '');
  details.append(summary, list, meta);
  row.append(details);
  const steps = new Map();
  return {
    status(label) {
      if (!label) return;
      let step = steps.get(label);
      if (!step) {
        step = node('li', 'activity-step is-live', label);
        list.append(step);
        steps.set(label, step);
      }
      for (const item of list.children) item.classList.toggle('is-live', item === step);
      sizeHistory();
    },
    tool(name, state, ms) {
      const key = `tool:${name}`;
      let step = steps.get(key);
      if (!step) {
        step = node('li', 'activity-step', name);
        list.append(step);
        steps.set(key, step);
      }
      step.classList.toggle('is-live', state === 'start');
      step.classList.toggle('is-done', state === 'done');
      step.textContent = state === 'done' && ms != null ? `${name} · ${ms} ms` : name;
      sizeHistory();
    },
    finish(done) {
      if (Array.isArray(done?.steps) && done.steps.length) {
        list.replaceChildren();
        for (const step of done.steps) {
          const label = step?.label ?? '';
          const line = step?.ms != null ? `${label} · ${step.ms} ms` : label;
          if (line) list.append(node('li', 'activity-step is-done', line));
        }
      } else {
        for (const item of list.children) item.classList.remove('is-live');
      }
      const bits = [];
      if (done?.meta?.model) bits.push(String(done.meta.model));
      if (done?.meta?.elapsedMs != null) bits.push(`${Math.round(done.meta.elapsedMs)} ms`);
      meta.textContent = bits.join(' · ');
      details.open = false;
      if (!list.childElementCount && !meta.textContent) details.remove();
      sizeHistory();
    }
  };
}

function watchElapsed(row) {
  const note = node('p', 'conversation-elapsed', '0s');
  row.append(note);
  const started = Date.now();
  const timer = globalThis.setInterval(() => {
    note.textContent = `${Math.max(0, Math.round((Date.now() - started) / 1000))}s`;
  }, 1000);
  return () => {
    globalThis.clearInterval(timer);
    note.remove();
  };
}

function markShowing(row) {
  lastVisualRow = row;
  for (const item of document.querySelectorAll('#compose-history > li.is-showing')) item.classList.remove('is-showing');
  row?.classList.add('is-showing');
}

let pinnedTitle = '';

function chartActions(ui) {
  return {
    expand() {
      const preview = byId('compose-preview');
      preview?.classList.add('is-sheet');
      document.body.classList.add('has-sheet-open');
      if (preview && !preview.querySelector('.chat-sheet-close')) {
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'quiet chat-sheet-close';
        close.textContent = 'Close';
        close.addEventListener('click', () => {
          preview.classList.remove('is-sheet');
          document.body.classList.remove('has-sheet-open');
        });
        preview.querySelector('.compose-preview-head')?.append(close);
      }
      void renderTurnUi(ui, { force: true });
    },
    pin(button) {
      const title = ui.pageSpec?.title || ui.compact?.title || '';
      pinnedTitle = pinnedTitle === title ? '' : title;
      button.setAttribute('aria-pressed', pinnedTitle ? 'true' : 'false');
      if (pinnedTitle) void renderTurnUi(ui, { force: true });
    }
  };
}

function addShowChart(row, ui) {
  if (!ui || !row) return;
  if (ui.compact) {
    let host = row.querySelector('.chat-chart-host');
    if (!host) {
      host = document.createElement('div');
      host.className = 'chat-chart-host';
      row.append(host);
    }
    mountChart(host, ui.compact, chartActions(ui));
    sizeHistory();
    return;
  }
  let button = row.querySelector('.show-chart');
  if (!button) {
    button = iconButton('chart', 'Show chart', 'show-chart');
    button.addEventListener('click', () => { postSignal(row, 'chart-opened'); void renderTurnUi(button.chartUi); });
    rowActions(row).append(button);
  }
  button.chartUi = ui;
  sizeHistory();
}

function previewText(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') {
    try { return JSON.stringify(value); } catch { return '—'; }
  }
  return String(value);
}

function previewFields(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return '';
  return Object.keys(record).map(key => `${key}: ${previewText(record[key])}`).join(', ');
}

function previewDiff(before, after) {
  const left = before && typeof before === 'object' && !Array.isArray(before) ? before : {};
  const right = after && typeof after === 'object' && !Array.isArray(after) ? after : {};
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
  const changed = keys.filter(key => previewText(left[key]) !== previewText(right[key]));
  if (!changed.length) return previewFields(left) || previewFields(right);
  return changed.map(key => `${key}: ${previewText(left[key])} → ${previewText(right[key])}`).join(', ');
}

function renderPendingPreview(card, preview) {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return;
  // The first line says what one yes does. Every further line is one field list, goal, calculation or block.
  const lines = String(preview.text ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  card.append(node('p', 'conversation-pending-lead', lines[0] ?? ''));
  if (lines.length > 1) {
    const list = node('ul', 'conversation-pending-lines');
    for (const line of lines.slice(1)) list.append(node('li', '', line));
    card.append(list);
  }
  const examples = Array.isArray(preview.examples) ? preview.examples : [];
  const shown = examples.slice(0, 5);
  const scroll = node('div', 'conversation-pending-scroll');
  const table = node('table', 'conversation-pending-table');
  const body = node('tbody');
  for (const example of shown) {
    const cell = node('td');
    if (!example || example.after == null) {
      const struck = node('s', '', previewFields(example?.before));
      cell.append(struck, node('span', 'conversation-pending-badge', 'Removed'));
    } else {
      cell.textContent = previewDiff(example.before, example.after);
    }
    const line = node('tr');
    line.append(cell);
    body.append(line);
  }
  table.append(body);
  scroll.append(table);
  card.append(scroll);
  const total = Number(preview.count);
  const extra = Number.isFinite(total) ? total - shown.length : 0;
  if (extra > 0) card.append(node('p', 'conversation-pending-more', `and ${extra} more`));
}

/**
 * A button inside a card (Yes, No, an option) answers inside that same card: the card shows progress,
 * then turns into the reply, and any new options, saved-row card or chart appear in it. No new bubbles.
 * Spoken sessions keep the normal conversation path.
 */
async function answerInCard(row, holder, text) {
  if (!holder?.isConnected || holder.dataset.busy === '1') return;
  holder.dataset.busy = '1';
  holder.classList.add('is-working');
  holder.setAttribute('aria-busy', 'true');
  const buttons = [...holder.querySelectorAll('button')];
  for (const button of buttons) button.disabled = true;
  holder.querySelector(':scope > .conversation-card-status')?.remove();
  const status = node('p', 'conversation-card-status', 'Working on it…');
  status.setAttribute('role', 'status');
  holder.append(status);
  const payload = { message: text, current: currentSpec, zone, interrupted: false, model: selectedModel() };
  if (threadId) payload.thread = threadId;
  try {
    const turn = await api('/api/chat', payload);
    if (!turn?.reply) throw new Error('I did not get a reply. Try again.');
    if (!applyTurnThread(turn.thread)) void refreshThreadList();
    holder.replaceChildren();
    holder.classList.remove('is-working');
    holder.classList.add('is-answered');
    holder.removeAttribute('aria-busy');
    delete holder.dataset.busy;
    const body = node('div', 'conversation-text conversation-card-reply');
    fillMessage(body, turn.reply);
    holder.append(body);
    announceReply(turn.reply);
    mountTurnSurfaces(holder, turn.a2ui);
    if (turn.ui?.compact) {
      try { addShowChart(holder, turn.ui); } catch { /* the reply still stands without the chart */ }
    }
    if (turn.pending) renderPending(holder, turn.pending);
    else voiceConfirm = undefined;
    if (turn.clarify?.options?.length) renderClarify(holder, turn.clarify.options, turn.clarify.multiple === true);
    if (turn.undo || replyOffersUndo(turn.reply)) void refreshShowingChart();
    sizeHistory();
  } catch (error) {
    holder.classList.remove('is-working');
    holder.removeAttribute('aria-busy');
    delete holder.dataset.busy;
    for (const button of buttons) button.disabled = false;
    status.textContent = error?.message || 'That did not go through. Try again.';
  }
}

function renderPendingCard(row, pending) {
  const card = node('div', 'conversation-pending');
  renderPendingPreview(card, pending.preview);
  const lead = card.querySelector('.conversation-pending-lead')?.textContent ?? '';
  if ((pending.summary ?? '') !== lead) card.append(node('p', '', pending.summary ?? ''));
  const actions = node('div', 'conversation-pending-actions');
  const save = node('button', '', 'Yes');
  const skip = node('button', '', 'No');
  save.type = 'button';
  skip.type = 'button';
  const send = answer => {
    if (!voiceSession) {
      void answerInCard(row, card, answer);
      return;
    }
    card.remove();
    if (!row.querySelector('.conversation-pending')) voiceConfirm = undefined;
    enqueue(answer, globalThis.crypto.randomUUID(), voiceSession || undefined);
  };
  save.addEventListener('click', () => send('yes'));
  skip.addEventListener('click', () => send('no'));
  actions.append(save, skip);
  card.append(actions);
  row.append(card);
}

function renderPending(row, pending) {
  const items = Array.isArray(pending) ? pending : [pending];
  const cards = items.filter(item => item && typeof item === 'object' && !Array.isArray(item));
  if (!cards.length) {
    voiceConfirm = undefined;
    return;
  }
  voiceConfirm = Array.isArray(pending) ? cards[0] : pending;
  for (const item of cards) renderPendingCard(row, item);
  sizeHistory();
}

function closeExpandedChart() {
  const preview = byId('compose-preview');
  if (!preview) return;
  preview.classList.remove('is-sheet');
  document.body.classList.remove('has-sheet-open');
  preview.hidden = true;
  pinnedTitle = '';
}

function collapseVerboseProse(row, hasTurnVisual = false) {
  if (!row || row.querySelector('.conversation-details-toggle')) return;
  const textNode = row.querySelector(':scope > .conversation-text');
  if (!textNode || textNode.dataset.streaming === 'true') return;
  const hasVisual = Boolean(
    hasTurnVisual
    || row.querySelector('.chat-chart-host, .show-chart, .conversation-pending, .conversation-table, .conversation-ui')
  );
  if (!hasVisual) return;

  const children = [...textNode.childNodes];
  const isTable = el => el.nodeName === 'TABLE' && el.classList?.contains('conversation-table');
  const proseNodes = children.filter(el => !isTable(el) && el.nodeName !== 'BR');
  if (proseNodes.length < 2) return;
  const totalChars = proseNodes.reduce((sum, el) => sum + (el.textContent?.trim().length ?? 0), 0);
  if (totalChars <= 280) return;

  const hasBlankBreak = children.some(el => el.nodeName === 'BR');
  const kept = [];
  const extra = [];
  let summaryDone = false;
  let sawFirstProse = false;

  for (const child of children) {
    if (isTable(child)) {
      kept.push(child);
      if (sawFirstProse) summaryDone = true;
      continue;
    }
    if (child.nodeName === 'BR') {
      if (sawFirstProse && !summaryDone) {
        summaryDone = true;
        continue;
      }
      if (summaryDone) extra.push(child);
      continue;
    }
    if (!summaryDone) {
      kept.push(child);
      sawFirstProse = true;
      if (!hasBlankBreak) summaryDone = true;
    } else {
      extra.push(child);
    }
  }

  while (extra.length && extra[0].nodeName === 'BR') extra.shift();
  while (extra.length && extra.at(-1).nodeName === 'BR') extra.pop();
  const extraChars = extra
    .filter(el => el.nodeName !== 'BR')
    .reduce((sum, el) => sum + (el.textContent?.trim().length ?? 0), 0);
  if (extraChars < 40) return;

  const detailsWrap = node('div', 'conversation-details');
  const detailsBody = node('div', 'conversation-details-body');
  detailsBody.hidden = true;
  for (const item of extra) detailsBody.append(item);

  const toggle = node('button', 'conversation-details-toggle', 'Show details');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.addEventListener('click', () => {
    const expanded = detailsBody.hidden;
    detailsBody.hidden = !expanded;
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? 'Hide details' : 'Show details';
    sizeHistory();
  });

  textNode.replaceChildren(...kept);
  detailsWrap.append(detailsBody, toggle);
  textNode.after(detailsWrap);
  sizeHistory();
}

async function runConversation(text, signal, wasInterrupted = false, voice = false, abort = () => {}, options = {}) {
  if (!isConversationEligible(text)) return { ok: false, reason: 'invalid' };
  closeExpandedChart();
  const row = history('Vantage', '');
  const textNode = row.querySelector('.conversation-text');
  addStop(row, abort);
  const stopElapsed = watchElapsed(row);
  const activity = activityList(row);
  activity.status('Thinking');
  let turn;
  let tokenFrame = 0;
  let latestTokenText = '';
  const cancelNextFrame = id => {
    if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(id);
    else globalThis.clearTimeout(id);
  };
  const cancelTokenFrame = (flushPending = false) => {
    if (tokenFrame) {
      cancelNextFrame(tokenFrame);
      tokenFrame = 0;
      if (flushPending && latestTokenText && row.isConnected) fillMessage(textNode, latestTokenText);
    }
    delete textNode.dataset.streaming;
  };
  const scheduleTokenPaint = nextText => {
    latestTokenText = String(nextText ?? '');
    if (latestTokenText) textNode.dataset.streaming = 'true';
    else delete textNode.dataset.streaming;
    if (tokenFrame) return;
    const requestNextFrame = typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame.bind(globalThis)
      : fn => globalThis.setTimeout(fn, 16);
    tokenFrame = requestNextFrame(() => {
      tokenFrame = 0;
      if (!row.isConnected) return;
      fillMessage(textNode, latestTokenText);
      const log = byId('compose-history');
      if (log && !log.hidden) {
        sizeHistory();
        if (followHistory) log.scrollTop = log.scrollHeight;
      }
    });
  };
  const payload = { message: text, current: currentSpec, zone, interrupted: wasInterrupted, model: selectedModel(), stream: true };
  if (threadId) payload.thread = threadId;
  if (voice) payload.voice = true;
  const requestController = new globalThis.AbortController();
  let timedOut = false;
  const onCallerAbort = () => requestController.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  const timeoutId = globalThis.setTimeout(() => {
    timedOut = true;
    requestController.abort();
  }, 120000);
  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: requestController.signal
    });
    if (response.status === 401) stopVoice(false);
    if (!response.ok || !response.body) {
      const failed = await response.json().catch(() => ({}));
      const error = new Error(failed.error || `Request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    const reader = response.body.getReader();
    const decoder = new globalThis.TextDecoder();
    let buffer = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const line = frame.split('\n').find(item => item.startsWith('data: '));
        if (!line) continue;
        const event = JSON.parse(line.slice(6));
        if (event.type === 'status') activity.status(event.label);
        if (event.type === 'tool') activity.tool(event.name, event.state, event.ms);
        if (event.type === 'ui') {
          try { await renderTurnUi(event.ui); markShowing(row); addShowChart(row, event.ui); }
          catch { /* the final turn still renders it */ }
        }
        if (event.type === 'token' && !voice) scheduleTokenPaint(event.text);
        if (event.type === 'reply' && voice) {
          const split = splitSpokenReply(event.text || '');
          row.dataset.leadSpoken = '1';
          row.dataset.rest = split.rest;
          const controller = new globalThis.AbortController();
          playback = controller;
          earlySpeech = speakTurn(split.lead, controller.signal);
        }
        if (event.type === 'done') turn = event.turn;
      }
    }
  } catch (error) {
    if (!timedOut && (signal?.aborted || error?.name === 'AbortError')) {
      cancelTokenFrame(true);
      if (!textNode.textContent) row.remove();
      else activity.finish(null);
      return { ok: false, reason: 'aborted', replyRow: row.isConnected ? row : null };
    }
    cancelTokenFrame(false);
    row.remove();
    const signedOut = error?.status === 401;
    const failure = timedOut
      ? 'Request timed out.'
      : signedOut
        ? 'Your session ended. Refresh the page to sign in again.'
        : (error?.message || 'The request failed.');
    const reason = timedOut
      ? 'timeout'
      : globalThis.navigator?.onLine === false
        ? 'offline'
        : error?.status >= 500
          ? 'server'
          : error?.status
            ? 'http'
            : 'network';
    byId('compose-status').textContent = failure;
    setStage(reason === 'network' || reason === 'offline' ? 'Waiting for connection' : failure, 'error');
    finishMetrics('failed', { error: failure });
    return { ok: false, reason, error: failure };
  } finally {
    globalThis.clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onCallerAbort);
    cancelTokenFrame(false);
    stopElapsed();
    row.querySelector('.conversation-stop')?.remove();
  }
  if (signal?.aborted) {
    if (row.isConnected && !textNode.textContent) row.remove();
    return { ok: false, reason: 'aborted', replyRow: row.isConnected ? row : null };
  }
  if (!turn?.reply) {
    row.remove();
    return { ok: false, reason: 'model', error: 'No reply received.' };
  }
  if (!applyTurnThread(turn.thread)) void refreshThreadList();
  fillMessage(textNode, turn.reply);
  rememberExchange(row, turn.exchangeId);
  addCopy(row, turn.reply);
  addThumbs(row);
  row.dataset.spoken = turn.spoken || turn.reply;
  activity.finish(turn);
  noteAssistantReply(row, turn.reply, Boolean(turn?.undo));
  if (turn.pending) renderPending(row, turn.pending);
  else voiceConfirm = undefined;
  if (turn.undo && typeof turn.undo === 'object' && turn.undo.id) addTableUndo(row);
  mountTurnSurfaces(row, turn.a2ui);
  if (Boolean(turn?.undo) || replyOffersUndo(turn.reply)) {
    void refreshShowingChart();
  }
  if (turn.ui) {
    try {
      await renderTurnUi(turn.ui);
      markShowing(row);
      addShowChart(row, turn.ui);
      if (turn.ui.openBoard) {
        chartActions(turn.ui).expand();
      }
    }
    catch { hideStageVisual(0); }
  }
  if (turn.download?.days) {
    const link = node('a', 'compose-export-link', `Download ${turn.download.days}-day journal export`);
    link.href = `/api/export?date=${encodeURIComponent(dateFor('today'))}&zone=${encodeURIComponent(zone)}&days=${turn.download.days}`;
    link.download = `vantage-${turn.download.days}-days.json`;
    row.append(document.createTextNode(' '), link);
  }
  if (turn.clearVisual) hideStageVisual(0);
  else if (!turn.ui && shouldHideStage(text, turn)) hideStageVisual(1800);
  if (turn.clarify?.options?.length) renderClarify(row, turn.clarify.options, turn.clarify.multiple === true);
  collapseVerboseProse(row, Boolean(turn.ui || turn.pending));
  finishMetrics('local', { model: turn.meta?.model ?? null, tools: (turn.meta?.tools ?? []).join(',') });
  if (turn.reply === modelSilentReply) {
    if (options.turnId) row.dataset.transientFor = options.turnId;
    return { ok: false, reason: 'model', error: modelSilentReply, replyRow: row };
  }
  return { ok: true, replyRow: row };
}

/**
 * A saved row arrives as an interactive card (editable amount and unit, live numbers, 1-tap Half, Double, Undo)
 * instead of a static table. If the card cannot be drawn, the plain table stays.
 */
function mountTurnSurfaces(row, surfaces) {
  if (!Array.isArray(surfaces)) return;
  const cards = surfaces.filter(surface => surface?.kind === 'entry');
  if (!cards.length) return;
  try {
    const stack = node('div', 'a2ui-stack');
    for (const surface of cards) {
      stack.append(mountA2uiSurface(surface, {
        post: (path, body) => api(path, body),
        sendChat: text => { void enqueue(text); },
        onChange: () => { void refreshShowingChart(); }
      }));
    }
    row.querySelectorAll('.conversation-table').forEach(table => table.remove());
    row.querySelectorAll('.conversation-undo-change, .conversation-undo, .qf-inline-undo-btn').forEach(button => button.remove());
    const foot = row.querySelector('.conversation-bubble-foot');
    if (foot) row.insertBefore(stack, foot);
    else row.append(stack);
    sizeHistory();
  } catch { /* the plain table stays when the card cannot be drawn */ }
}

function renderClarify(row, options, multiple = false) {
  const choices = [];
  if (!Array.isArray(options)) return;
  for (const option of options) {
    if (typeof option !== 'string') continue;
    const text = option.trim();
    if (!text || choices.includes(text)) continue;
    choices.push(text);
    if (choices.length === 6) break;
  }
  if (!choices.length) return;
  const wrap = node('div', multiple ? 'conversation-clarify is-multiple' : 'conversation-clarify');
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', multiple ? 'Pick one or more' : 'Pick one');
  const picked = new Set();
  let send;
  for (const option of choices) {
    const button = node('button', 'quiet', option);
    button.type = 'button';
    if (multiple) button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      if (!multiple) {
        if (voiceSession) {
          wrap.remove();
          void enqueue(option);
        } else void answerInCard(row, wrap, option);
        return;
      }
      if (picked.has(option)) picked.delete(option);
      else picked.add(option);
      button.setAttribute('aria-pressed', picked.has(option) ? 'true' : 'false');
      send.disabled = picked.size === 0;
    });
    wrap.append(button);
  }
  if (multiple) {
    send = node('button', 'conversation-clarify-send', 'Send');
    send.type = 'button';
    send.disabled = true;
    send.addEventListener('click', () => {
      const answer = choices.filter(option => picked.has(option)).join(', ');
      if (!answer) return;
      if (voiceSession) {
        wrap.remove();
        void enqueue(answer);
      } else void answerInCard(row, wrap, answer);
    });
    wrap.append(send);
  }
  row.append(wrap);
  sizeHistory();
}

function offerShowVisual(row) {
  if (!lastVisualUi || !row?.isConnected) return;
  addShowChart(row, lastVisualUi);
}

function stageEnter() {
  globalThis.clearTimeout(stageLeaveTimer);
  const preview = byId('compose-preview');
  preview.hidden = false;
  preview.classList.remove('is-leaving');
  const head = preview.querySelector('.compose-preview-head');
  if (head && !head.querySelector('.chat-stage-expand')) {
    const expand = node('button', 'quiet chat-stage-expand', 'Expand');
    expand.type = 'button';
    expand.setAttribute('aria-label', 'Open the full view');
    expand.addEventListener('click', () => { if (lastVisualUi) chartActions(lastVisualUi).expand(); });
    head.append(expand);
  }
  if (!prefersReducedMotion()) preview.classList.add('is-entering');
  byId('compose-empty').hidden = true;
  globalThis.setTimeout(() => preview.classList.remove('is-entering'), 520);
}

function hideStageVisual(delay = 0) {
  globalThis.clearTimeout(stageHideTimer);
  globalThis.clearTimeout(stageLeaveTimer);
  stageHideTimer = globalThis.setTimeout(() => {
    const preview = byId('compose-preview');
    if (!stageVisualActive) return;
    preview.classList.remove('is-entering');
    if (!prefersReducedMotion()) preview.classList.add('is-leaving');
    stageLeaveTimer = globalThis.setTimeout(() => {
      preview.hidden = true;
      preview.classList.remove('is-leaving');
      byId('compose-grid').replaceChildren();
      stageVisualActive = false;
      offerShowVisual(lastVisualRow);
    }, 360);
  }, delay);
}

function previewAlreadyShowing() {
  const grid = byId('compose-grid');
  return Boolean(grid && !byId('compose-preview').hidden && grid.childElementCount > 0);
}

async function renderStageMetric(ui) {
  globalThis.clearTimeout(stageHideTimer);
  globalThis.clearTimeout(stageLeaveTimer);
  const replacing = previewAlreadyShowing();
  stageVisualActive = true;
  lastVisualUi = ui;
  currentSpec = null;
  byId('compose-title').textContent = ui.title;
  byId('compose-meta').textContent = 'From the conversation';
  renderControls(null);
  const card = node('article', 'compose-card conversation-metric');
  card.append(node('h3', '', ui.title));
  const value = node('p', 'compose-kpi', ui.value === null ? '—' : formatValue(ui.value));
  if (ui.unit && ui.value !== null) value.append(node('span', 'compose-kpi-unit', ui.unit));
  card.append(value, node('p', 'compose-note', ui.note));
  card.dataset.state = ui.value === null ? 'missing' : 'ready';
  byId('compose-grid').replaceChildren(card);
  stageEnter();
  if (replacing) highlightGrid();
}

async function renderStagePage(ui) {
  globalThis.clearTimeout(stageHideTimer);
  globalThis.clearTimeout(stageLeaveTimer);
  const replacing = previewAlreadyShowing();
  stageVisualActive = true;
  lastVisualUi = ui;
  currentSpec = ui.pageSpec;
  if (ui.day?.localDate) byId('day').value = ui.day.localDate;
  byId('compose-title').textContent = ui.pageSpec.title;
  byId('compose-meta').textContent = 'From the conversation';
  renderControls(ui.pageSpec);
  if (ui.data) {
    await renderSpecData(ui.pageSpec, ui.data, 'compose-grid', { immediate: replacing });
    if (replacing) highlightGrid();
  } else await renderSpec(ui.pageSpec, 'compose-grid', { keepShown: replacing });
  stageEnter();
}

async function renderTurnUi(ui, options = {}) {
  const title = ui.pageSpec?.title || '';
  if (!options.force && pinnedTitle && title && title !== pinnedTitle) return;
  if (!options.force && ui.compact && !pinnedTitle) return;
  if (ui.kind === 'metric') return renderStageMetric(ui);
  if (ui.kind === 'page') return renderStagePage(ui);
}

function shouldHideStage(text) {
  if (!stageVisualActive) return false;
  if (/\b(?:hide|clear|remove|close|dismiss)\b.*\b(?:chart|graph|view|visual|dashboard)\b/i.test(text)) return true;
  if (/^(?:leave it|not now|that'?s all|clear it)\b/i.test(text)) return true;
  return false;
}

async function compose(request, signal, wasInterrupted = false, voice = false, abort = () => {}, options = {}) {
  const text = String(request || '').trim();
  if (!text) return { ok: false, reason: 'invalid' };
  const result = await runConversation(text, signal, wasInterrupted, voice, abort, options);
  if (!result?.ok && result?.reason !== 'aborted' && result?.reason !== 'model') {
    finishMetrics('failed', { error: result?.error });
  }
  return result;
}

function isDateField(name) {
  return typeof name === 'string' && name.length > 0 && !/weekday/i.test(name) && /date|month|(?:^|_)day$/i.test(name);
}

function seriesValueField(component) {
  if (typeof component.yField === 'string' && component.yField) return component.yField;
  if (Array.isArray(component.yFields)) return component.yFields.find(field => typeof field === 'string' && field) || '';
  return '';
}

function datedNumericSeries(component) {
  if (!component || typeof component !== 'object') return false;
  const x = typeof component.xField === 'string' ? component.xField : '';
  const y = seriesValueField(component);
  if (!x || !y) return false;
  const timeChart = component.draw === 'line' || component.draw === 'area' || component.draw === 'calendar'
    || (typeof component.lego === 'string' && /line-chart|area-chart/.test(component.lego));
  return timeChart || isDateField(x);
}

function readQueryWindowDays(query) {
  if (!query || typeof query !== 'object') return null;
  const params = query.params;
  if (!params || typeof params !== 'object') return null;
  if (query.source === 'tables.query@1' && typeof params.request === 'string') {
    try {
      const request = JSON.parse(params.request);
      if (typeof request?.from === 'string' && typeof request?.to === 'string') {
        const diffMs = Date.parse(`${request.to}T00:00:00Z`) - Date.parse(`${request.from}T00:00:00Z`);
        if (Number.isFinite(diffMs) && diffMs >= 0) {
          const span = Math.round(diffMs / 86_400_000) + 1;
          return span <= 1 ? 1 : span;
        }
      }
    } catch {
      // Fallback below
    }
    if (typeof params.days === 'number') return params.days;
    return null;
  }
  if (typeof params.days === 'number') return params.days;
  if (typeof params.from === 'string' && typeof params.to === 'string') {
    const diffMs = Date.parse(`${params.to}T00:00:00Z`) - Date.parse(`${params.from}T00:00:00Z`);
    if (Number.isFinite(diffMs) && diffMs >= 0) {
      const span = Math.round(diffMs / 86_400_000) + 1;
      return span <= 1 ? 1 : span;
    }
  }
  return null;
}

function applyQueryWindowDays(query, days, todayStr) {
  if (!query || typeof query !== 'object') return false;
  if (!query.params || typeof query.params !== 'object') query.params = {};
  const safeDays = Math.max(1, Math.round(Number(days) || 1));
  if (query.source === 'tables.query@1') {
    let updated = false;
    if (typeof query.params.request === 'string') {
      try {
        const request = JSON.parse(query.params.request);
        if (request && typeof request === 'object' && request.timeless !== true) {
          request.from = shiftIsoDate(todayStr, -(safeDays - 1));
          request.to = todayStr;
          if (safeDays > 1) {
            request.limit = Math.min(500, Math.max(Number(request.limit) || 0, 200));
          }
          query.params.request = JSON.stringify(request);
          updated = true;
        }
      } catch {
        // Ignore invalid JSON request
      }
    }
    if (typeof query.params.days === 'number') {
      query.params.days = safeDays;
      updated = true;
    }
    return updated;
  }
  if (
    query.source === 'tables.series@1' ||
    query.source === 'health.tracker.series@1' ||
    typeof query.params.days === 'number'
  ) {
    query.params.days = safeDays;
    return true;
  }
  return false;
}

function renderControls(spec) {
  const controls = byId('compose-controls');
  const note = byId('compose-control-note');
  if (!controls) return;
  controls.hidden = !rangeControlVisible(spec);
  const compare = byId('compose-compare');
  if (compare) compare.hidden = !(spec?.components ?? []).some(datedNumericSeries);
  let current = null;
  for (const query of spec?.queries ?? []) {
    const windowDays = readQueryWindowDays(query);
    if (typeof windowDays === 'number') {
      current = windowDays;
      break;
    }
  }
  if (typeof current !== 'number' && !controls.hidden) {
    current = 7;
  }
  if (typeof current !== 'number') { note.textContent = ''; return; }
  for (const button of controls.querySelectorAll('[data-range]')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.range) === current));
  }
  note.textContent = current === 1 ? 'Showing today.' : `Showing the last ${current} days.`;
  note.hidden = false;
}

async function compareCoverage() {
  setStage('Reading observed coverage…');
  const note = byId('compose-control-note');
  try {
    const component = (currentSpec?.components ?? []).find(datedNumericSeries);
    if (!component) {
      if (note) { note.textContent = 'No dated chart series available to compare.'; note.hidden = false; }
      setStage('Coverage unavailable', 'error');
      return;
    }
    const rows = lastPayloadData.get(component.query) ?? [];
    const xField = component.xField;
    const yField = seriesValueField(component);
    const unit = component.unit || '';
    const fmt = component.format || '';
    const options = { minorUnits: component.options?.minorUnits === true };
    const dated = rows
      .map(row => ({
        day: String(row?.[xField] ?? '').slice(0, 10),
        value: numericValue(row?.[yField])
      }))
      .filter(entry => entry.value !== null);
    if (!dated.length) {
      if (note) { note.textContent = 'No observations in the current view to compare.'; note.hidden = false; }
      setStage('Coverage loaded', 'ready');
      return;
    }
    const isoPoints = dated.filter(entry => /^\d{4}-\d{2}-\d{2}$/.test(entry.day));
    let avg7 = null;
    let avg28 = null;
    if (isoPoints.length) {
      const sorted = [...isoPoints].sort((a, b) => a.day.localeCompare(b.day));
      const anchor = sorted.at(-1).day;
      const from7 = shiftIsoDate(anchor, -6);
      const from28 = shiftIsoDate(anchor, -27);
      const win7 = sorted.filter(item => item.day >= from7 && item.day <= anchor);
      const win28 = sorted.filter(item => item.day >= from28 && item.day <= anchor);
      avg7 = win7.length ? win7.reduce((sum, item) => sum + item.value, 0) / win7.length : null;
      avg28 = win28.length ? win28.reduce((sum, item) => sum + item.value, 0) / win28.length : null;
    } else {
      const win7 = dated.slice(-7);
      const win28 = dated.slice(-28);
      avg7 = win7.length ? win7.reduce((sum, item) => sum + item.value, 0) / win7.length : null;
      avg28 = win28.length ? win28.reduce((sum, item) => sum + item.value, 0) / win28.length : null;
    }
    if (note) {
      note.textContent = `7-day avg: ${formatValue(avg7, unit, fmt, options)} · 28-day avg: ${formatValue(avg28, unit, fmt, options)}`;
      note.hidden = false;
    }
    setStage('Coverage loaded', 'ready');
  } catch (error) {
    if (note) note.textContent = error.message;
    setStage('Coverage unavailable', 'error');
  }
}

let rangeTask = Promise.resolve();

function changeRange(days, announce = false) {
  rangeTask = performRangeChange(days, announce);
  return rangeTask;
}

async function performRangeChange(days, announce = false) {
  if (!currentSpec) return;
  const generation = ++viewGeneration;
  const spec = JSON.parse(JSON.stringify(currentSpec));
  const rangeLabel = days === 1 ? '1 day' : `${days} days`;
  spec.title = spec.title.replace(/\b(?:one|1|seven|7|fourteen|14|thirty|30)[ -]days?\b/i, rangeLabel);
  for (const component of spec.components) {
    if (component.lego === 'ui.heading@1' || component.lego === 'ui.text@1') {
      component.text = component.text.replace(
        /\b(?:today|(?:over |for |in )?the last (?:one|1|seven|7|fourteen|14|thirty|30) days?)\b/i,
        days === 1 ? 'today' : `the last ${days} days`
      );
    }
  }
  const todayStr = byId('day')?.value || dateFor('today');
  let changed = false;
  for (const query of spec.queries ?? []) {
    if (applyQueryWindowDays(query, days, todayStr)) {
      changed = true;
    }
  }
  if (!changed) return;
  beginMetrics(`range:${days}`);
  setStage(days === 1 ? 'Updating to today…' : `Updating to the last ${days} days…`);
  markMetric('rangeStart');
  try {
    const result = await api('/api/adaptive/replan', { pageSpec: spec });
    if (generation !== viewGeneration) return;
    await renderSpec(result.pageSpec);
    if (generation !== viewGeneration) return;
    currentSpec = result.pageSpec;
    byId('compose-title').textContent = result.pageSpec.title;
    const base = byId('compose-meta').textContent.replace(/ · (?:\d+-day range|today)$/, '');
    byId('compose-meta').textContent = `${base} · ${days === 1 ? 'today' : `${days}-day range`}`;
    renderControls(currentSpec);
    setStage('Preview ready', 'ready');
    if (announce) answer(days === 1 ? 'Showing today. The same chart bindings are kept.' : `Showing the last ${days} days. The same chart bindings are kept.`);
    finishMetrics('range', { range: days });
  } catch (error) {
    setStage('Previous view kept', 'error');
    byId('compose-control-note').textContent = error.message;
    if (announce) answer(`I couldn’t load the ${days === 1 ? 'today' : `${days}-day`} range. The previous view is unchanged; try again.`);
    finishMetrics('failed', { error: error.message });
  }
}

function storedRow(turn) {
  const you = turn.role === 'user';
  const label = you ? 'You' : turn.role === 'assistant' ? 'Vantage' : String(turn.role || 'Vantage');
  const row = node('li', you ? 'conversation-user' : 'conversation-reply');
  if (turn.id != null) row.dataset.turnId = String(turn.id);
  const createdAt = turn.createdAt || new Date().toISOString();
  row.dataset.day = dayKey(createdAt);
  const body = node('span', 'conversation-text');
  fillMessage(body, turn.body ?? '');
  const foot = node('div', 'conversation-bubble-foot');
  const time = node('time', 'conversation-time', formatClock(createdAt));
  time.dateTime = createdAt;
  foot.append(time);
  row.append(node('strong', 'conversation-role', label), body, foot);
  addCopy(row, turn.body ?? '');
  if (you) {
    if (turn.body) addRetry(row, turn.body);
    setUserDelivery(row, 'sent');
  }
  if (turn.detail?.spoken) row.dataset.spoken = turn.detail.spoken;
  if (Array.isArray(turn.detail?.steps) && turn.detail.steps.length) {
    const details = node('details', 'how-got');
    details.append(node('summary', '', 'How I got this'));
    const list = node('ol', 'activity');
    for (const step of turn.detail.steps) {
      const line = step?.ms != null ? `${step.label ?? ''} · ${step.ms} ms` : (step?.label ?? '');
      if (line) list.append(node('li', 'activity-step is-done', line));
    }
    details.append(list);
    row.append(details);
  }
  if (turn.detail?.ui) addShowChart(row, turn.detail.ui);
  if (Array.isArray(turn.detail?.clarify?.options)) row.storedClarify = turn.detail.clarify;
  if (!you) collapseVerboseProse(row, Boolean(turn.detail?.ui || turn.detail?.pending));
  return row;
}

let threadId;
const chatPanelKey = 'life-os.chat-panel';
const threadGroups = ['Pinned', 'Today', 'Last 7 days', 'Earlier'];
let panelState = 'open';
let activeThreads = [];
let archivedThreads = [];
let threadQuery = '';
let openMenuId = null;
let renamingId = null;

function clearHistory() {
  const log = byId('compose-history');
  if (log) log.replaceChildren();
  oldestTurnId = undefined;
  hasOlderTurns = false;
  const controls = byId('compose-history-controls');
  if (controls) controls.hidden = true;
}

async function threadRequest(path, method, payload) {
  const response = await fetch(path, payload === undefined ? { method } : {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (response.status === 401) globalThis.location.replace('/');
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Request failed.');
  return result;
}

function threadNote(message) {
  const note = byId('compose-thread-note');
  if (note) note.textContent = message || '';
}

function threadPath(id) {
  return '/api/chat/threads/' + encodeURIComponent(id);
}

function menuDots() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const cx of ['6', '12', '18']) {
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', cx);
    circle.setAttribute('cy', '12');
    circle.setAttribute('r', '1.35');
    svg.append(circle);
  }
  return svg;
}

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function threadGroup(thread, now) {
  if (thread.pinned) return 'Pinned';
  const updated = new Date(thread.updatedAt || 0);
  if (Number.isNaN(updated.getTime())) return 'Earlier';
  const today = dayStart(now);
  const day = dayStart(updated);
  if (day === today) return 'Today';
  if (day < today && day >= today - 7 * 86400000) return 'Last 7 days';
  return 'Earlier';
}

function threadMatches(thread) {
  const query = threadQuery.trim().toLowerCase();
  if (!query) return true;
  return `${thread.title || ''} ${thread.summary || ''}`.toLowerCase().includes(query);
}

function paintRoving(list) {
  const buttons = [...list.querySelectorAll('button.compose-thread')];
  const preferred = buttons.find(button => button.dataset.threadId === threadId) || buttons[0];
  for (const button of buttons) button.tabIndex = button === preferred ? 0 : -1;
}

function threadActions(thread) {
  const actions = node('button', 'compose-thread-actions');
  actions.type = 'button';
  actions.dataset.actionsFor = thread.id;
  actions.setAttribute('aria-label', 'Chat actions');
  actions.setAttribute('aria-haspopup', 'menu');
  actions.setAttribute('aria-expanded', openMenuId === thread.id ? 'true' : 'false');
  actions.append(menuDots());
  actions.addEventListener('click', event => {
    event.stopPropagation();
    openMenuId = openMenuId === thread.id ? null : thread.id;
    renamingId = null;
    renderActive();
    if (openMenuId) {
      byId('compose-thread-list')?.querySelector(`[data-menu-for="${CSS.escape(thread.id)}"] button`)?.focus();
    }
  });
  const menu = node('ul', 'compose-thread-menu');
  menu.dataset.menuFor = thread.id;
  menu.setAttribute('role', 'menu');
  menu.hidden = openMenuId !== thread.id;
  const commands = [
    ['Rename', () => beginRename(thread.id)],
    [thread.pinned ? 'Unpin' : 'Pin', () => { void pinThread(thread); }],
    ['Archive', () => { void archiveThread(thread); }],
    ['Delete', () => { void deleteThread(thread); }]
  ];
  for (const [label, run] of commands) {
    const item = node('li');
    item.setAttribute('role', 'none');
    const command = node('button', label === 'Delete' ? 'compose-thread-danger' : '', label);
    command.type = 'button';
    command.setAttribute('role', 'menuitem');
    command.addEventListener('click', event => {
      event.stopPropagation();
      openMenuId = null;
      run();
    });
    item.append(command);
    menu.append(item);
  }
  menu.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = [...menu.querySelectorAll('button')];
    const index = items.indexOf(document.activeElement);
    if (!items.length || index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === 'ArrowDown' ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
    items[next].focus();
  });
  return [actions, menu];
}

function threadRow(thread, archived) {
  const item = node('li', 'compose-thread-row');
  if (archived) {
    item.append(node('span', 'compose-thread-title', thread.title || 'New chat'));
    const restore = node('button', 'compose-thread-text', 'Unarchive');
    restore.type = 'button';
    restore.addEventListener('click', () => { void unarchiveThread(thread); });
    const remove = node('button', 'compose-thread-text compose-thread-danger', 'Delete');
    remove.type = 'button';
    remove.addEventListener('click', () => { void deleteThread(thread); });
    item.append(restore, remove);
    return item;
  }
  if (renamingId === thread.id) {
    const input = node('input', 'compose-thread-rename');
    input.type = 'text';
    input.value = thread.title || '';
    input.maxLength = 60;
    input.setAttribute('aria-label', 'Chat title');
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void commitRename(thread, input);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        renamingId = null;
        renderActive();
      }
    });
    item.append(input);
    return item;
  }
  const button = node('button', thread.id === threadId ? 'compose-thread is-current' : 'compose-thread');
  button.type = 'button';
  button.dataset.threadId = thread.id;
  const label = node('span', 'compose-thread-copy');
  label.append(node('span', 'compose-thread-title', thread.title || 'New chat'));
  const summary = String(thread.summary || '').trim();
  if (summary) label.append(node('span', 'compose-thread-preview', summary));
  button.append(label);
  if (thread.hasPending) {
    const dot = node('span', 'compose-thread-dot');
    dot.setAttribute('aria-label', 'Waiting for an answer');
    button.append(dot);
  }
  if (thread.id === threadId) button.setAttribute('aria-current', 'true');
  button.addEventListener('click', () => { void openThread(thread.id); });
  item.append(button, ...threadActions(thread));
  return item;
}

function renderActive() {
  const list = byId('compose-thread-list');
  if (!list) return;
  const visible = activeThreads.filter(threadMatches);
  list.replaceChildren();
  if (!activeThreads.length) {
    list.append(node('li', 'compose-thread-empty', 'No chats yet'));
    return;
  }
  const now = new Date();
  for (const name of threadGroups) {
    const rows = visible.filter(thread => threadGroup(thread, now) === name)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    if (!rows.length) continue;
    const group = node('li', 'compose-thread-group');
    group.append(node('span', 'compose-thread-group-label', name));
    const nested = node('ol');
    nested.setAttribute('aria-label', name);
    for (const thread of rows) nested.append(threadRow(thread, false));
    group.append(nested);
    list.append(group);
  }
  paintRoving(list);
}

function renderArchived() {
  const list = byId('compose-thread-archived-list');
  if (!list) return;
  list.replaceChildren();
  for (const thread of archivedThreads.filter(threadMatches)) list.append(threadRow(thread, true));
}

async function refreshThreadList() {
  const list = byId('compose-thread-list');
  if (!list) return;
  let payload;
  try { payload = await api('/api/chat/threads'); }
  catch { return; }
  activeThreads = Array.isArray(payload?.threads) ? payload.threads : [];
  renderActive();
  const current = activeThreads.find(item => item.id === threadId);
  if (current) showThreadHeading(current, false);
}

async function loadArchived() {
  if (!byId('compose-thread-archived-list')) return;
  let payload;
  try { payload = await api('/api/chat/threads?archived=1'); }
  catch (error) {
    threadNote(error.message);
    return;
  }
  archivedThreads = Array.isArray(payload?.threads) ? payload.threads : [];
  renderArchived();
}

function headingEditorOpen() {
  return Boolean(byId('compose-thread-heading')?.parentElement?.querySelector('.compose-thread-heading-input'));
}

function showThreadHeading(thread, force) {
  const heading = byId('compose-thread-heading');
  const summary = byId('compose-thread-summary');
  if (!heading) return;
  if (!force && headingEditorOpen()) return;
  heading.parentElement?.querySelector('.compose-thread-heading-input')?.remove();
  heading.hidden = false;
  const title = String(thread?.title || '').trim() || 'New chat';
  heading.textContent = title;
  if (!summary) return;
  summary.textContent = '';
  summary.hidden = true;
}

function rememberThread(id, title, summary) {
  let thread = activeThreads.find(item => item.id === id);
  if (!thread) {
    thread = { id, title, summary: summary || '', pinned: false, updatedAt: new Date().toISOString(), hasPending: false };
    activeThreads.unshift(thread);
    if (byId('compose-thread-list')) renderActive();
    return thread;
  }
  thread.title = title;
  if (summary !== undefined) thread.summary = summary;
  const label = byId('compose-thread-list')?.querySelector(`button.compose-thread[data-thread-id="${CSS.escape(id)}"] .compose-thread-title`);
  if (label) label.textContent = title || 'New chat';
  else if (byId('compose-thread-list') && renamingId !== id) renderActive();
  return thread;
}

function beginHeadingEdit() {
  const heading = byId('compose-thread-heading');
  if (!heading || heading.hidden || !threadId || headingEditorOpen()) return;
  const thread = activeThreads.find(item => item.id === threadId);
  const input = node('input', 'compose-thread-heading-input');
  input.type = 'text';
  input.maxLength = 60;
  input.value = thread?.title || heading.textContent || '';
  input.setAttribute('aria-label', 'Chat title');
  const previous = heading.textContent;
  heading.hidden = true;
  heading.after(input);
  input.focus();
  input.select();
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void commitHeadingTitle(input);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      heading.hidden = false;
      heading.textContent = previous;
      input.remove();
    }
  });
}

async function commitHeadingTitle(input) {
  const title = input.value.trim();
  if (title.length < 1 || title.length > 60) {
    input.setCustomValidity('Use 1 to 60 characters.');
    input.reportValidity();
    return;
  }
  input.setCustomValidity('');
  const thread = activeThreads.find(item => item.id === threadId);
  if (thread && title === String(thread.title || '').trim()) {
    showThreadHeading(thread, true);
    return;
  }
  if (!threadId) return;
  threadNote('');
  try {
    const saved = await threadRequest(threadPath(threadId), 'PATCH', { title });
    const nextTitle = typeof saved?.title === 'string' && saved.title.trim() ? saved.title.trim() : title;
    const summary = typeof saved?.summary === 'string' ? saved.summary : thread?.summary;
    const next = rememberThread(threadId, nextTitle, summary || '');
    showThreadHeading(next, true);
  } catch (error) {
    input.setCustomValidity(error.message);
    input.reportValidity();
    threadNote(error.message);
  }
}

function applyTurnThread(meta) {
  if (!meta || typeof meta.id !== 'string' || !meta.id) return false;
  const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim().slice(0, 60) : 'New chat';
  const summary = typeof meta.summary === 'string' ? meta.summary.replace(/\s+/g, ' ').trim() : '';
  if (!threadId) {
    threadId = meta.id;
    migrateDefaultOutbox(meta.id);
  }
  const list = byId('compose-thread-list');
  if (!list) {
    if (meta.id === threadId) showThreadHeading({ title, summary }, false);
    return false;
  }
  const thread = rememberThread(meta.id, title, summary);
  if (meta.id === threadId) showThreadHeading(thread, false);
  return true;
}

async function openThread(id, keepPanel) {
  threadId = id;
  openMenuId = null;
  renamingId = null;
  clearHistory();
  const known = activeThreads.find(item => item.id === id);
  showThreadHeading(known || { title: 'New chat', summary: '' }, true);
  await loadTurns();
  restoreOutboxForCurrentThread();
  await refreshThreadList();
  if (!keepPanel && byId('compose-threads') && globalThis.matchMedia('(max-width: 760px)').matches) applyPanel('closed');
}

async function startThread() {
  try {
    const created = await api('/api/chat/threads', {});
    await openThread(created.id, true);
  } catch {
    restoreOutboxForCurrentThread();
  }
}

async function openLatestOrNew() {
  await refreshThreadList();
  const latest = activeThreads[0];
  if (latest) await openThread(latest.id, true);
  else await startThread();
}

function beginRename(id) {
  openMenuId = null;
  renamingId = id;
  renderActive();
  const input = byId('compose-thread-list')?.querySelector('.compose-thread-rename');
  input?.focus();
  input?.select();
}

async function commitRename(thread, input) {
  const title = input.value.trim();
  if (title.length < 1 || title.length > 60) {
    input.setCustomValidity('Use 1 to 60 characters.');
    input.reportValidity();
    return;
  }
  input.setCustomValidity('');
  if (title === String(thread.title || '').trim()) {
    renamingId = null;
    renderActive();
    return;
  }
  threadNote('');
  try {
    await threadRequest(threadPath(thread.id), 'PATCH', { title });
    renamingId = null;
    await refreshThreadList();
  } catch (error) {
    input.setCustomValidity(error.message);
    input.reportValidity();
    threadNote(error.message);
  }
}

async function pinThread(thread) {
  threadNote('');
  renderActive();
  try {
    await threadRequest(threadPath(thread.id), 'PATCH', { pinned: !thread.pinned });
    await refreshThreadList();
  } catch (error) {
    threadNote(error.message);
  }
}

async function archiveThread(thread) {
  threadNote('');
  renderActive();
  try {
    await threadRequest(threadPath(thread.id), 'PATCH', { archived: true });
    if (thread.id === threadId) await startThread();
    else await refreshThreadList();
    if (byId('compose-thread-archived')?.open) await loadArchived();
  } catch (error) {
    threadNote(error.message);
  }
}

async function unarchiveThread(thread) {
  threadNote('');
  try {
    await threadRequest(threadPath(thread.id), 'PATCH', { archived: false });
    await refreshThreadList();
    await loadArchived();
  } catch (error) {
    threadNote(error.message);
  }
}

async function deleteThread(thread) {
  openMenuId = null;
  renderActive();
  if (!globalThis.confirm('Delete this chat? Its messages are removed.')) return;
  threadNote('');
  try {
    await threadRequest(threadPath(thread.id), 'DELETE');
    if (thread.id === threadId) await startThread();
    else await refreshThreadList();
    if (byId('compose-thread-archived')?.open) await loadArchived();
  } catch (error) {
    threadNote(error.message);
  }
}

function applyPanel(state) {
  panelState = state === 'closed' ? 'closed' : 'open';
  const aside = byId('compose-threads');
  if (!aside) return;
  const collapsed = panelState === 'closed';
  aside.classList.toggle('is-collapsed', collapsed);
  const toggle = byId('compose-thread-collapse');
  if (toggle) {
    toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    toggle.setAttribute('aria-label', collapsed ? 'Expand chats' : 'Collapse chats');
  }
  const scrim = aside.querySelector('.compose-thread-scrim');
  if (scrim) scrim.hidden = collapsed || !globalThis.matchMedia('(max-width: 760px)').matches;
  byId('compose-thread-open')?.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  syncPanelTop();
}

function bindLatestButton() {
  const log = byId('compose-history');
  const dock = log?.closest('.conversation-dock');
  if (!log || !dock || byId('compose-latest')) return;
  const button = node('button', '', '');
  button.id = 'compose-latest';
  button.type = 'button';
  button.hidden = true;
  button.setAttribute('aria-label', 'Jump to latest message');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M6 9l6 6 6-6');
  svg.append(path);
  button.append(svg);
  dock.append(button);
  const sync = () => { button.hidden = log.hidden || historyAtEnd(log) || log.scrollHeight <= log.clientHeight; };
  log.addEventListener('scroll', sync, { passive: true });
  new MutationObserver(sync).observe(log, { childList: true });
  button.addEventListener('click', () => {
    log.scrollTo({ top: log.scrollHeight, behavior: globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
}

function syncPanelTop() {
  const header = document.querySelector('body > header');
  const bottom = header ? Math.max(0, Math.round(header.getBoundingClientRect().bottom)) : 0;
  document.documentElement.style.setProperty('--chat-panel-top', `${bottom}px`);
}

function persistPanel(state) {
  try { globalThis.localStorage.setItem(chatPanelKey, state); } catch { /* private browsing */ }
  applyPanel(state);
}

function initialPanelState() {
  try {
    const stored = globalThis.localStorage.getItem(chatPanelKey);
    if (stored === 'open' || stored === 'closed') return stored;
  } catch { /* private browsing */ }
  return 'closed';
}

function bindChatPanel() {
  applyPanel(initialPanelState());
  byId('compose-thread-collapse')?.addEventListener('click', () => {
    persistPanel(panelState === 'closed' ? 'open' : 'closed');
  });
  byId('compose-thread-open')?.addEventListener('click', () => persistPanel('open'));
  bindLatestButton();
  globalThis.addEventListener('scroll', syncPanelTop, { passive: true });
  byId('compose-thread-heading')?.addEventListener('click', () => beginHeadingEdit());
  byId('compose-thread-search')?.addEventListener('input', event => {
    threadQuery = event.currentTarget.value;
    renderActive();
    renderArchived();
  });
  byId('compose-threads')?.querySelector('.compose-thread-scrim')?.addEventListener('click', () => {
    persistPanel('closed');
  });
  byId('compose-thread-archived')?.addEventListener('toggle', () => {
    if (byId('compose-thread-archived')?.open) void loadArchived();
  });
  byId('compose-thread-list')?.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target.closest('input, textarea, .compose-thread-menu')) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = [...byId('compose-thread-list').querySelectorAll('button.compose-thread')];
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement);
    const next = index < 0
      ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1)
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    for (const button of buttons) button.tabIndex = -1;
    buttons[next].tabIndex = 0;
    buttons[next].focus();
  });
  document.addEventListener('click', event => {
    if (!openMenuId) return;
    const list = byId('compose-thread-list');
    const menu = list?.querySelector(`[data-menu-for="${CSS.escape(openMenuId)}"]`);
    const opener = list?.querySelector(`[data-actions-for="${CSS.escape(openMenuId)}"]`);
    if (menu?.contains(event.target) || opener?.contains(event.target)) return;
    openMenuId = null;
    renderActive();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !openMenuId) return;
    if (event.target.closest('.compose-thread-rename')) return;
    const id = openMenuId;
    openMenuId = null;
    renderActive();
    byId('compose-thread-list')?.querySelector(`[data-actions-for="${CSS.escape(id)}"]`)?.focus();
  });
  globalThis.addEventListener('resize', () => applyPanel(panelState));
}

async function loadTurns(before) {
  const params = new URLSearchParams({ limit: '30' });
  if (threadId) params.set('thread', threadId);
  if (before != null && before !== '') params.set('before', String(before));
  let payload;
  try { payload = await api('/api/chat/turns?' + params.toString()); }
  catch { return; }
  const turns = Array.isArray(payload?.turns) ? payload.turns : [];
  const log = byId('compose-history');
  if (!log || !turns.length) {
    if (!before) { hasOlderTurns = false; syncEarlier(); }
    return;
  }
  const fragment = document.createDocumentFragment();
  let previous = before ? undefined : undefined;
  for (const turn of turns) {
    const key = dayKey(turn.createdAt);
    if (key && key !== previous) {
      const heading = node('li', 'conversation-day', dayHeading(turn.createdAt));
      heading.dataset.day = key;
      fragment.append(heading);
      previous = key;
    }
    fragment.append(storedRow(turn));
  }
  const prepend = Boolean(before) || log.childElementCount > 0;
  if (prepend) {
    const firstDay = [...log.children].find(item => item.classList.contains('conversation-day'));
    const newDays = [...fragment.childNodes].filter(item => item.classList?.contains('conversation-day'));
    const lastNew = newDays.at(-1);
    if (firstDay && lastNew && firstDay.dataset.day === lastNew.dataset.day) firstDay.remove();
    log.insertBefore(fragment, log.firstChild);
  } else {
    log.append(fragment);
    const last = log.lastElementChild;
    if (last?.classList.contains('conversation-reply')) {
      if (last.storedClarify) {
        renderClarify(last, last.storedClarify.options, last.storedClarify.multiple === true);
      }
      const lastText = last.querySelector('.conversation-text')?.textContent || '';
      if (replyOffersUndo(lastText)) addUndo(last);
    }
  }
  oldestTurnId = turns[0].id;
  hasOlderTurns = !(turns.length < 30 || oldestTurnId == null);
  syncEarlier();
  byId('compose-history-controls').hidden = false;
  if (!before) log.scrollTop = log.scrollHeight;
  sizeHistory();
}

export function initCompose() {
  if (initialized) return;
  const form = byId('compose-form');
  if (!form) return;
  initialized = true;
  const modelPicker = byId('compose-model');
  if (modelPicker) {
    try { modelPicker.value = globalThis.localStorage.getItem('life-os.compose-model') || 'auto'; } catch { /* private browsing */ }
    modelPicker.addEventListener('change', () => {
      try { globalThis.localStorage.setItem('life-os.compose-model', modelPicker.value); } catch { /* private browsing */ }
      byId('compose-speech-status').textContent = `Using ${modelPicker.options[modelPicker.selectedIndex]?.text ?? 'selected model'}.`;
    });
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const prompt = byId('compose-request');
    if (enqueue(prompt.value) !== false) prompt.value = '';
  });
  byId('compose-request').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  byId('compose-mic').addEventListener('click', () => {
    stopVoice();
    voiceSession = new globalThis.AbortController();
    voiceHeld = false;
    interrupted = false;
    lastSpoken = '';
    globalThis.speechSynthesis?.getVoices();
    form.hidden = true;
    byId('compose-voice').hidden = false;
    byId('page-compose').classList.add('voice-mode');
    byId('compose-voice').classList.add('is-live');
    if (!prefersReducedMotion()) byId('compose-voice').classList.add('is-entering');
    setVoiceState('listening');
    byId('compose-mic-center').focus();
    void speech.start();
  });
  byId('compose-mic-center').addEventListener('click', async () => {
    if (!voiceSession) return;
    if (voiceHeld) {
      voiceHeld = false;
      byId('compose-voice').classList.remove('is-held');
      byId('compose-mic-center').setAttribute('aria-label', 'Pause microphone');
      byId('compose-mic-center').title = 'Pause microphone';
      setVoiceState('listening');
      await speech.start();
    } else {
      voiceHeld = true;
      playback?.abort();
      stopSpokenAudio();
      speech.stop();
      byId('compose-voice').classList.add('is-held');
      byId('compose-mic-center').setAttribute('aria-label', 'Resume microphone');
      byId('compose-mic-center').title = 'Resume microphone';
      setVoiceState('held');
    }
  });
  byId('compose-speech-stop').addEventListener('click', () => {
    interruptVoice();
  });
  byId('compose-reply-stop').addEventListener('click', () => {
    typedSpeech?.abort();
    stopSpeaking();
    byId('compose-reply-stop').hidden = true;
    byId('compose-speech-status').textContent = 'Stopped speaking.';
  });
  byId('compose-mic-stop').addEventListener('click', () => stopVoice(true));
  for (const button of document.querySelectorAll('#compose-controls [data-range]')) {
    button.addEventListener('click', () => {
      queue = queue.then(() => changeRange(Number(button.dataset.range)));
    });
  }
  byId('compose-compare')?.addEventListener('click', () => { void compareCoverage(); });
  byId('entry-dialog')?.addEventListener('close', () => { pendingEntry = undefined; setStage(''); });
  const log = byId('compose-history');
  byId('compose-history-toggle').addEventListener('click', () => setHistoryExpanded(log.hidden));
  byId('compose-history').classList.remove('is-focus');
  let loadingOlder = false;
  byId('compose-history')?.addEventListener('scroll', () => {
    const log = byId('compose-history');
    if (!log || loadingOlder || !hasOlderTurns || oldestTurnId == null || log.scrollTop > 48) return;
    loadingOlder = true;
    const beforeHeight = log.scrollHeight;
    void loadTurns(oldestTurnId).then(() => {
      log.scrollTop = log.scrollHeight - beforeHeight;
    }).finally(() => { loadingOlder = false; });
  });
  bindChatPanel();
  byId('compose-thread-new')?.addEventListener('click', () => { void startThread(); });
  void openLatestOrNew();
  log.addEventListener('scroll', () => { followHistory = historyAtEnd(log); });
  globalThis.addEventListener('resize', () => {
    sizeHistory();
    if (followHistory) log.scrollTop = log.scrollHeight;
  });
  if (typeof window !== 'undefined') window.addEventListener('online', () => { flushOutbox(); });
  globalThis.addEventListener('pagehide', () => stopVoice());
  if (globalThis.location.hash === '#blocks') showBlockPreview();
  void refreshPrivateBuilds();
  void api('/api/trackers').catch(() => {});
}
