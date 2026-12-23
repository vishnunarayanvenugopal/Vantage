/** Upright bars. Missing categories stay empty unless the picture asks to connect them. */

import { finish, node, svgNode, titled } from './dom.js';
import { emptyCopy, formatValue, shortPeriod } from './format.js';
import { appendReference, appendXLabels, appendYAxis, chartBox, chartSvg, legend, round } from './frame.js';
import { bandSlot, domain, seriesColour, yAt } from './scale.js';
import { coverageState, optionChoice, prepareBars, referenceLevel } from './stats.js';

const EMPTY = 'No observations in this period.';

function sumPresent(parts) {
  let total = 0;
  let any = false;
  for (const part of parts) {
    if (part.value === null) continue;
    total += part.value;
    any = true;
  }
  return any ? total : null;
}

export function drawColumns(component, rows, meta = {}) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const labelsMap = meta?.labels && typeof meta.labels === 'object' ? meta.labels : {};
  const labelFor = name => labelsMap[name] || name;
  const missing = optionChoice(options, 'missing', ['gap', 'connect', 'mark'], 'gap');
  const stack = optionChoice(options, 'stack', ['none', 'stacked', 'percent'], 'none');
  const items = prepareBars(rows, component, Number.POSITIVE_INFINITY, { keepMissing: missing !== 'connect' });
  const wrap = node('div', 'compose-trend');
  const present = items.filter(item => item.parts.some(part => part.value !== null));
  if (!present.length) {
    wrap.append(node('p', 'compose-empty-state', emptyCopy(component, EMPTY)));
    return finish(wrap, items.length ? 'partial' : 'empty', animate);
  }
  const labels = optionChoice(options, 'labels', ['none', 'all', 'last', 'extremes'], 'none');
  const names = [];
  for (const item of items) for (const part of item.parts) if (!names.includes(part.name)) names.push(part.name);
  const flat = items.flatMap(item => item.parts.map(part => part.value).filter(value => value !== null));
  const referenceKind = optionChoice(options, 'reference', ['none', 'target', 'average', 'median'], 'none');
  const level = stack === 'percent' ? null : referenceLevel(referenceKind, flat, component.target);
  const zero = options.yStart === 'zero' || (options.yStart !== 'data' && flat.every(value => value >= 0));
  const span = stack === 'percent'
    ? { min: 0, max: 100 }
    : domain(flat, { extra: level === null ? [] : [level], zero, yMin: Number.isFinite(Number(options.yMin)) ? Number(options.yMin) : null, yMax: Number.isFinite(Number(options.yMax)) ? Number(options.yMax) : null });
  const box = chartBox(component);
  const width = box.width;
  const height = box.height;
  const left = 42;
  const right = 14;
  const top = 16;
  const bottom = 32;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const palette = optionChoice(options, 'palette', ['accent', 'categorical', 'sequential', 'diverging', 'good-bad'], 'categorical');
  const goodBadFill = value => {
    const threshold = Number.isFinite(Number(component.target)) ? Number(component.target) : (level ?? 0);
    const ok = component.goalComparator === 'at-most' ? value <= threshold : value >= threshold;
    return ok ? 'var(--chat-good, #16a34a)' : 'var(--chat-danger, #dc2626)';
  };
  const partFill = (part, fallbackIndex) => palette === 'good-bad' ? goodBadFill(part.value) : seriesColour(fallbackIndex);
  const summary = node('div', 'compose-trend-summary');
  const readout = node('span', 'compose-trend-value');
  const date = node('span', 'compose-trend-date');
  summary.append(readout, date);
  const showItem = item => {
    if (!item) return;
    const total = sumPresent(item.parts);
    readout.textContent = item.parts.filter(p => p.value !== null).length > 1
      ? item.parts.filter(p => p.value !== null).map(p => `${labelFor(p.name)}: ${formatValue(p.value, component.unit)}`).join(' · ')
      : (total !== null ? formatValue(total, component.unit) : '—');
    date.textContent = shortPeriod(item.label) || item.label;
  };
  const lastActive = [...present].at(-1);
  if (lastActive) showItem(lastActive);
  wrap.append(summary);
  const svg = chartSvg(width, height, component.title || 'Columns');
  appendYAxis(svg, {
    span, top, inner: innerH, left, plotRight: width - right,
    hidden: options.yAxis === 'hidden',
    grid: optionChoice(options, 'grid', ['none', 'horizontal', 'both'], 'horizontal')
  });
  const totals = items.map(item => sumPresent(item.parts)).filter(value => value !== null);
  const showLabel = index => {
    if (labels === 'all') return true;
    if (labels === 'last') return index === items.length - 1;
    if (labels === 'extremes') {
      const current = sumPresent(items[index].parts);
      return totals.length > 0 && (current === Math.min(...totals) || current === Math.max(...totals));
    }
    return false;
  };
  const writeLabel = (index, slot) => {
    if (!showLabel(index)) return;
    const total = sumPresent(items[index].parts);
    if (total === null) return;
    const text = svgNode('text', { x: round(slot.x + slot.width / 2), y: round(Math.max(top - 2, 10)), 'text-anchor': 'middle', class: 'compose-axis-label' });
    text.textContent = formatValue(total, component.unit);
    svg.append(text);
  };
  const baselineValue = span.min <= 0 && span.max >= 0 ? 0 : (span.max < 0 ? span.max : span.min);
  const baseline = yAt(baselineValue, span, top, innerH);
  const anyNegative = flat.some(value => value < 0);
  const grouped = stack === 'none' || anyNegative;
  items.forEach((item, index) => {
    const slot = bandSlot(index, items.length, left, innerW);
    const empty = item.parts.every(part => part.value === null);
    if (empty) {
      if (missing === 'mark') {
        const tick = svgNode('line', {
          x1: round(slot.x + slot.width / 2), y1: round(baseline - 7),
          x2: round(slot.x + slot.width / 2), y2: round(baseline),
          stroke: 'var(--chat-muted, var(--chat-plot))', 'stroke-width': '1.5'
        });
        titled(tick, `${item.label}: missing`);
        tick.setAttribute('role', 'img');
        tick.setAttribute('aria-label', `${item.label}: missing`);
        svg.append(tick);
      }
      return;
    }
    if (stack === 'percent' && !anyNegative) {
      const total = sumPresent(item.parts);
      let cursor = top + innerH;
      item.parts.forEach(part => {
        if (part.value === null || !total) return;
        const share = part.value / total;
        const barHeight = innerH * share;
        cursor -= barHeight;
        const rect = svgNode('rect', {
          x: round(slot.x), y: round(cursor), width: round(slot.width), height: round(Math.max(barHeight, 0)),
          fill: seriesColour(names.indexOf(part.name))
        });
        titled(rect, `${item.label} · ${part.name}: ${formatValue(part.value, component.unit)} (${Math.round(share * 100)}%)`);
        rect.setAttribute('role', 'img');
        rect.setAttribute('aria-label', `${item.label} · ${part.name}: ${formatValue(part.value, component.unit)}`);
        svg.append(rect);
      });
      writeLabel(index, slot);
      return;
    }
    if (!grouped && stack === 'stacked') {
      let running = baselineValue;
      item.parts.forEach(part => {
        if (part.value === null) return;
        const next = running + part.value;
        const y0 = yAt(running, span, top, innerH);
        const y1 = yAt(next, span, top, innerH);
        const rect = svgNode('rect', {
          x: round(slot.x),
          y: round(Math.min(y0, y1)),
          width: round(slot.width),
          height: round(Math.max(Math.abs(y1 - y0), part.value === 0 ? 1 : 0)),
          fill: seriesColour(names.indexOf(part.name))
        });
        titled(rect, `${item.label} · ${part.name}: ${formatValue(part.value, component.unit)}`);
        rect.setAttribute('role', 'img');
        rect.setAttribute('aria-label', `${item.label} · ${part.name}: ${formatValue(part.value, component.unit)}`);
        svg.append(rect);
        running = next;
      });
      writeLabel(index, slot);
      return;
    }
    const pieces = item.parts.filter(part => part.value !== null);
    pieces.forEach((part, pieceIndex) => {
      const pieceWidth = slot.width / pieces.length;
      const x = slot.x + pieceWidth * pieceIndex;
      const y = yAt(part.value, span, top, innerH);
      const topY = Math.min(y, baseline);
      const rectHeight = Math.max(Math.abs(baseline - y), part.value === 0 ? 1 : 0);
      const rect = svgNode('rect', {
        x: round(x), y: round(topY), width: round(Math.max(pieceWidth - 2, 1)), height: round(rectHeight),
        rx: round(Math.min(4, Math.max(pieceWidth - 2, 1) / 3, rectHeight / 2)),
        fill: partFill(part, names.indexOf(part.name))
      });
      const label = `${item.label}${pieces.length > 1 ? ` · ${labelFor(part.name)}` : ''}: ${formatValue(part.value, component.unit)}`;
      titled(rect, label);
      rect.setAttribute('role', 'img');
      rect.setAttribute('aria-label', label);
      rect.addEventListener('pointerenter', () => showItem(item));
      svg.append(rect);
    });
    writeLabel(index, slot);
  });
  svg.addEventListener('pointerleave', () => {
    if (lastActive) showItem(lastActive);
  });
  if (level !== null) {
    const name = referenceKind === 'target' ? 'Target' : referenceKind === 'median' ? 'Median' : 'Average';
    appendReference(svg, { value: level, span, top, inner: innerH, left, plotRight: width - right, label: `${name} ${formatValue(level, component.unit)}` });
  }
  appendXLabels(svg, items.map(item => item.label), {
    positions: items.map((_, index) => {
      const slot = bandSlot(index, items.length, left, innerW);
      return slot.x + slot.width / 2;
    }),
    y: height - 8,
    hidden: options.xAxis === 'hidden',
    maxLabels: items.length > 12 ? 6 : items.length
  });
  if (names.length > 1) {
    const key = legend(names.map((name, index) => ({ name: labelFor(name), colour: seriesColour(index) })));
    if (key) wrap.append(key);
  }
  wrap.append(svg);
  const holes = items.length - present.length;
  if (holes) wrap.append(node('p', 'compose-note', `${holes} missing`));
  return finish(wrap, coverageState(items.length, present.length), animate);
}
