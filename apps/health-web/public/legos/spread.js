/** Spread pictures: a histogram and a box with whiskers. */

import { finish, node, svgNode, titled } from './dom.js';
import { appendXLabels, appendYAxis, chartSvg, round } from './frame.js';
import { bandSlot, domain, seriesColour, yAt } from './scale.js';
import { attachFootnote, emptyView, readableField, safeRows } from './common.js';
import { binValues, coverageOf, formatNumber, quantiles } from './pure.js';
import { numericValue, optionChoice, referenceLevel } from './stats.js';

export function drawHistogram(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = typeof component.valueField === 'string' ? component.valueField : (typeof component.yField === 'string' ? component.yField : '');
  if (!field) return emptyView(component, 'No value field chosen.', animate);
  const values = safe.map(row => numericValue(row[field])).filter(value => value !== null);
  if (!values.length) return emptyView(component, 'No recorded values in this period.', animate);
  const bins = binValues(values, optionChoice(options, 'bins', ['auto', '5', '10', '20'], 'auto'));
  if (!bins.length) return emptyView(component, 'No values to group.', animate);
  const span = domain([0, ...bins.map(bin => bin.count)], { zero: true, yMin: Number.isFinite(Number(options.yMin)) ? Number(options.yMin) : null, yMax: Number.isFinite(Number(options.yMax)) ? Number(options.yMax) : null });
  const width = 540;
  const height = 190;
  const left = 42;
  const right = 14;
  const top = 16;
  const bottom = 34;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const svg = chartSvg(width, height, component.title || 'Spread');
  appendYAxis(svg, { span, top, inner: innerH, left, plotRight: width - right, hidden: options.yAxis === 'hidden', grid: optionChoice(options, 'grid', ['none', 'horizontal', 'both'], 'horizontal') });
  bins.forEach((bin, index) => {
    const slot = bandSlot(index, bins.length, left, innerW, 0.08);
    const y = yAt(bin.count, span, top, innerH);
    const base = yAt(0, span, top, innerH);
    const rect = svgNode('rect', { x: round(slot.x), y: round(Math.min(y, base)), width: round(slot.width), height: round(Math.max(1, Math.abs(base - y))), rx: '2', fill: seriesColour(0) });
    titled(rect, `${formatNumber(bin.start, component)} to ${formatNumber(bin.end, component)}: ${bin.count}`);
    svg.append(rect);
  });
  const reference = optionChoice(options, 'reference', ['none', 'target', 'average', 'median', 'previous'], 'none');
  if (reference !== 'none') {
    const level = referenceLevel(reference === 'previous' ? 'average' : reference, values, component.target);
    const valueSpan = domain(values);
    if (level !== null && valueSpan) {
      const x = left + ((level - valueSpan.min) / (valueSpan.max - valueSpan.min || 1)) * innerW;
      if (x >= left && x <= width - right) {
        const mark = svgNode('line', { x1: round(x), y1: top, x2: round(x), y2: top + innerH, stroke: 'var(--chat-muted, var(--chat-plot))', 'stroke-width': '1.25', 'stroke-dasharray': '5 4' });
        titled(mark, `${readableField(reference)} ${formatNumber(level, component)}`);
        svg.append(mark);
      }
    }
  }
  appendXLabels(svg, bins.map(bin => formatNumber(bin.start, component, options.format === 'duration' ? 'duration' : 'compact')), {
    positions: bins.map((_, index) => {
      const slot = bandSlot(index, bins.length, left, innerW, 0.08);
      return slot.x + slot.width / 2;
    }),
    y: height - 10,
    hidden: options.xAxis === 'hidden',
    maxLabels: 6
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  return finish(attachFootnote(wrap, component), coverageOf(safe, field) === 'ready' ? 'ready' : 'partial', animate);
}

export function drawBox(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = typeof component.valueField === 'string' ? component.valueField : (typeof component.yField === 'string' ? component.yField : '');
  const groupField = typeof component.groupField === 'string' ? component.groupField : '';
  if (!field) return emptyView(component, 'No value field chosen.', animate);
  const groups = new Map();
  for (const row of safe) {
    const value = numericValue(row[field]);
    if (value === null) continue;
    const name = groupField ? String(row[groupField] ?? '') : '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(value);
  }
  if (!groups.size) return emptyView(component, 'No recorded values in this period.', animate);
  const entries = [...groups.entries()].map(([name, values]) => ({ name, values, stats: quantiles(values) })).filter(entry => entry.stats);
  const all = entries.flatMap(entry => [entry.stats.min, entry.stats.max]);
  const span = domain(all);
  const orientation = optionChoice(options, 'orientation', ['horizontal', 'vertical'], 'horizontal');
  const wrap = node('div', 'compose-trend');
  const width = 540;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${orientation === 'vertical' ? 210 : Math.max(100, entries.length * 34 + 40)}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Spread' });
  const points = optionChoice(options, 'points', ['none', 'all', 'last', 'extremes'], 'none');
  if (orientation === 'vertical') {
    const left = 42;
    const right = 14;
    const top = 16;
    const innerW = width - left - right;
    const innerH = 160;
    entries.forEach((entry, index) => {
      const slot = bandSlot(index, entries.length, left, innerW, 0.2);
      drawBoxShape(svg, entry, { x0: slot.x, x1: slot.x + slot.width, span, top, inner: innerH, vertical: true, colour: seriesColour(index) });
      const text = svgNode('text', { x: round(slot.x + slot.width / 2), y: top + innerH + 18, 'text-anchor': 'middle', class: 'compose-axis-label' });
      text.textContent = entry.name || readableField(field);
      svg.append(text);
      if (points !== 'none') drawPoints(svg, entry, { left: slot.x, right: slot.x + slot.width, span, top, inner: innerH, vertical: true, mode: points });
    });
    appendBoxAxis(svg, span, { vertical: true, left, right, top, inner: innerH });
  } else {
    const left = 94;
    const right = 18;
    const innerW = width - left - right;
    const rowHeight = 34;
    const height = Math.max(100, entries.length * rowHeight + 40);
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    entries.forEach((entry, index) => {
      const y = 14 + index * rowHeight + rowHeight / 2;
      drawBoxShape(svg, entry, { x0: y - 10, x1: y + 10, span, top: left, inner: innerW, vertical: false, colour: seriesColour(index) });
      const text = svgNode('text', { x: '6', y: round(y + 4), class: 'compose-axis-label' });
      text.textContent = entry.name || readableField(field);
      svg.append(text);
      if (points !== 'none') {
        const mode = points === 'all' ? entry.stats : points === 'extremes' ? { min: entry.stats.min, max: entry.stats.max } : { median: entry.stats.median };
        for (const value of Object.values(mode)) {
          if (!Number.isFinite(value)) continue;
          const x = left + ((value - span.min) / (span.max - span.min || 1)) * innerW;
          svg.append(svgNode('circle', { cx: round(x), cy: round(y), r: '2', fill: 'var(--chat-muted)' }));
        }
      }
    });
  }
  wrap.append(svg);
  return finish(attachFootnote(wrap, component), coverageOf(safe, field) === 'ready' ? 'ready' : 'partial', animate);
}

function drawBoxShape(svg, entry, { x0, x1, span, top, inner, vertical, colour }) {
  const stats = entry.stats;
  if (vertical) {
    const y = value => yAt(value, span, top, inner);
    const centre = (x0 + x1) / 2;
    svg.append(svgNode('line', { x1: round(centre), y1: round(y(stats.min)), x2: round(centre), y2: round(y(stats.max)), stroke: colour, 'stroke-width': '1.5' }));
    svg.append(svgNode('line', { x1: round(x0), y1: round(y(stats.min)), x2: round(x1), y2: round(y(stats.min)), stroke: colour, 'stroke-width': '1.5' }));
    svg.append(svgNode('line', { x1: round(x0), y1: round(y(stats.max)), x2: round(x1), y2: round(y(stats.max)), stroke: colour, 'stroke-width': '1.5' }));
    svg.append(svgNode('rect', { x: round(x0), y: round(y(stats.q3)), width: round(x1 - x0), height: round(Math.max(1, y(stats.q1) - y(stats.q3))), fill: colour, 'fill-opacity': '0.3', stroke: colour }));
    svg.append(svgNode('line', { x1: round(x0), y1: round(y(stats.median)), x2: round(x1), y2: round(y(stats.median)), stroke: colour, 'stroke-width': '2' }));
  } else {
    const x = value => top + ((value - span.min) / (span.max - span.min || 1)) * inner;
    const centre = (x0 + x1) / 2;
    svg.append(svgNode('line', { x1: round(x(stats.min)), y1: round(centre), x2: round(x(stats.max)), y2: round(centre), stroke: colour, 'stroke-width': '1.5' }));
    svg.append(svgNode('line', { x1: round(x(stats.min)), y1: round(x0), x2: round(x(stats.min)), y2: round(x1), stroke: colour, 'stroke-width': '1.5' }));
    svg.append(svgNode('line', { x1: round(x(stats.max)), y1: round(x0), x2: round(x(stats.max)), y2: round(x1), stroke: colour, 'stroke-width': '1.5' }));
    svg.append(svgNode('rect', { x: round(x(stats.q1)), y: round(x0), width: round(Math.max(1, x(stats.q3) - x(stats.q1))), height: round(x1 - x0), fill: colour, 'fill-opacity': '0.3', stroke: colour }));
    svg.append(svgNode('line', { x1: round(x(stats.median)), y1: round(x0), x2: round(x(stats.median)), y2: round(x1), stroke: colour, 'stroke-width': '2' }));
  }
}

function drawPoints(svg, entry, { left, right, span, top, inner, vertical, mode }) {
  const values = mode === 'all' ? entry.values : mode === 'extremes' ? [entry.stats.min, entry.stats.max] : mode === 'last' ? [entry.values.at(-1)] : [entry.stats.median];
  for (const value of values) {
    if (vertical) {
      const x = left + (right - left) * 0.5 + (Math.random() - 0.5) * 8;
      const y = yAt(value, span, top, inner);
      svg.append(svgNode('circle', { cx: round(x), cy: round(y), r: '1.8', fill: 'var(--chat-muted)' }));
    } else {
      const y = left + (right - left) * 0.5 + (Math.random() - 0.5) * 8;
      const x = top + ((value - span.min) / (span.max - span.min || 1)) * inner;
      svg.append(svgNode('circle', { cx: round(x), cy: round(y), r: '1.8', fill: 'var(--chat-muted)' }));
    }
  }
}

function appendBoxAxis(svg, span, { left, top, inner }) {
  for (const value of [span.min, span.median ?? (span.min + span.max) / 2, span.max]) {
    const y = yAt(value, span, top, inner);
    const text = svgNode('text', { x: left - 6, y: round(y + 4), 'text-anchor': 'end', class: 'compose-axis-label' });
    text.textContent = formatNumber(value);
    svg.append(text);
  }
}

export function drawDotStrip(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = typeof component.valueField === 'string' ? component.valueField : (typeof component.yField === 'string' ? component.yField : '');
  const groupField = typeof component.groupField === 'string' ? component.groupField : '';
  if (!field) return emptyView(component, 'No value field chosen.', animate);
  const groups = new Map();
  let missing = 0;
  for (const row of safe) {
    const value = numericValue(row[field]);
    if (value === null) {
      missing += 1;
      continue;
    }
    const name = groupField ? String(row[groupField] ?? '') : '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(value);
  }
  const entries = [...groups.entries()].map(([name, values]) => ({ name, values }));
  if (!entries.length) return emptyView(component, 'No recorded values in this period.', animate);
  const all = entries.flatMap(entry => entry.values);
  const referenceKind = optionChoice(options, 'reference', ['none', 'target', 'average', 'median', 'previous'], 'none');
  const level = referenceLevel(referenceKind === 'previous' ? 'average' : referenceKind, all, component.target);
  const span = domain(all, { extra: level === null ? [] : [level] });
  const width = 540;
  const rowHeight = 34;
  const left = groupField ? 100 : 24;
  const right = 24;
  const top = 18;
  const bottom = 32;
  const height = Math.max(100, entries.length * rowHeight + top + bottom);
  const innerW = width - left - right;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Every value on a line' });
  const xAtValue = value => left + ((value - span.min) / (span.max - span.min || 1)) * innerW;
  entries.forEach((entry, index) => {
    const y = top + index * rowHeight + rowHeight / 2;
    svg.append(svgNode('line', { x1: left, y1: round(y), x2: width - right, y2: round(y), stroke: 'var(--chat-track)', 'stroke-width': '1.5' }));
    entry.values.forEach((value, dotIndex) => {
      const jitter = Math.sin((dotIndex + 1) * 12.9898 + index * 78.233) * 4;
      const dot = svgNode('circle', {
        cx: round(xAtValue(value)),
        cy: round(y + jitter),
        r: '3.2',
        fill: entries.length > 1 ? seriesColour(index) : seriesColour(0)
      });
      const label = entry.name ? `${entry.name} · ${formatNumber(value, component)}` : formatNumber(value, component);
      titled(dot, label);
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', label);
      svg.append(dot);
    });
    if (groupField) {
      const text = svgNode('text', { x: 6, y: round(y + 4), class: 'compose-axis-label' });
      text.textContent = entry.name || readableField(groupField);
      svg.append(text);
    }
  });
  for (let tick = 0; tick < 3; tick += 1) {
    const value = span.min + ((span.max - span.min) * tick) / 2;
    const text = svgNode('text', {
      x: round(xAtValue(value)),
      y: height - 8,
      'text-anchor': tick === 0 ? 'start' : tick === 2 ? 'end' : 'middle',
      class: 'compose-axis-label'
    });
    text.textContent = formatNumber(value, component);
    svg.append(text);
  }
  if (level !== null) {
    const x = xAtValue(level);
    const name = referenceKind === 'target' ? 'Target' : referenceKind === 'median' ? 'Median' : 'Average';
    const mark = svgNode('line', { x1: round(x), y1: top, x2: round(x), y2: height - bottom, stroke: 'var(--chat-muted, var(--chat-plot))', 'stroke-width': '1.25', 'stroke-dasharray': '5 4' });
    titled(mark, `${name} ${formatNumber(level, component)}`);
    svg.append(mark);
  }
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function histogramBins(values, bins) {
  return binValues(values, bins);
}

export function boxStats(values) {
  return quantiles(values);
}

export function boxGroups(rows, field, groupField) {
  const groups = new Map();
  for (const row of safeRows(rows)) {
    const value = numericValue(row[field]);
    if (value === null) continue;
    const name = groupField ? String(row[groupField] ?? '') : '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(value);
  }
  return [...groups.entries()].map(([name, values]) => ({ name, values, stats: quantiles(values) }));
}

export function spreadState(rows, field) {
  return coverageOf(rows, field);
}
