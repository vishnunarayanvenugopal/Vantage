/** Trend and compare pictures: combo, band, slope, lollipop, and dumbbell. */

import { finish, node, svgNode, titled } from './dom.js';
import { shortPeriod } from './format.js';
import { appendXLabels, appendYAxis, chartSvg, legend, round } from './frame.js';
import { bandSlot, domain, seriesColour, xAt, yAt } from './scale.js';
import { attachFootnote, emptyView, readableField, safeRows } from './common.js';
import { formatNumber } from './pure.js';
import { lineRuns, numericValue, optionChoice, prepareBars, referenceLevel, resolveLimit, seriesFrom } from './stats.js';

function valuesOf(rows, field) {
  return safeRows(rows).map(row => row[field] === undefined ? null : numericValue(row[field]));
}

export function drawCombo(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  const lineField = typeof component.lineField === 'string' ? component.lineField : '';
  if (!yField || !lineField) return emptyView(component, 'Two value fields are needed.', animate);
  const bars = valuesOf(safe, yField);
  const values = bars.filter(value => value !== null);
  const lineValues = valuesOf(safe, lineField).filter(value => value !== null);
  if (!values.length) return emptyView(component, 'No recorded values in this period.', animate);
  const barSpan = domain(values, { zero: true });
  const lineSpan = lineValues.length ? domain(lineValues, { zero: lineValues.every(value => value >= 0) }) : null;
  const width = 540;
  const height = 210;
  const left = 44;
  const right = 42;
  const top = 18;
  const bottom = 30;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const svg = chartSvg(width, height, component.title || 'Bars and line');
  appendYAxis(svg, { span: barSpan, top, inner: innerH, left, plotRight: width - right, hidden: false, grid: optionChoice(options, 'grid', ['none', 'horizontal', 'both'], 'horizontal') });
  bars.forEach((value, index) => {
    if (value === null) return;
    const slot = bandSlot(index, bars.length, left, innerW);
    const y = yAt(value, barSpan, top, innerH);
    const base = yAt(0, barSpan, top, innerH);
    const rect = svgNode('rect', { x: round(slot.x), y: round(Math.min(y, base)), width: round(slot.width), height: round(Math.max(Math.abs(base - y), 1)), fill: seriesColour(0) });
    titled(rect, `${String(safe[index]?.[xField] ?? '')}: ${formatNumber(value, component)}`);
    svg.append(rect);
  });
  if (lineSpan) {
    const lineValues = valuesOf(safe, lineField);
    for (const run of lineRuns(lineValues, 'gap')) {
      const path = run.map((index, position) => {
        const x = xAt(index, safe.length, left, innerW);
        const y = yAt(lineValues[index], lineSpan, top, innerH);
        return `${position === 0 ? 'M' : 'L'} ${round(x)} ${round(y)}`;
      }).join(' ');
      if (!path) continue;
      const line = svgNode('path', { d: path, fill: 'none', stroke: seriesColour(1), 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      titled(line, `${readableField(lineField)} line`);
      svg.append(line);
    }
  }
  appendXLabels(svg, safe.map(row => row[xField] ?? ''), {
    positions: safe.map((_, index) => xAt(index, safe.length, left, innerW)),
    y: height - 8,
    hidden: false,
    maxLabels: 6
  });
  const wrap = node('div', 'compose-trend');
  if (optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') !== 'none') {
    const key = legend([{ name: readableField(yField), colour: seriesColour(0) }, { name: readableField(lineField), colour: seriesColour(1) }]);
    if (key) wrap.append(key);
  }
  wrap.append(svg);
  const missing = bars.some(value => value === null) || valuesOf(safe, lineField).some(value => value === null);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawBand(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const lowField = typeof component.lowField === 'string' ? component.lowField : '';
  const highField = typeof component.highField === 'string' ? component.highField : '';
  const middleField = typeof component.yField === 'string' ? component.yField : '';
  if (!lowField || !highField) return emptyView(component, 'A low and high field are needed.', animate);
  const lows = valuesOf(safe, lowField);
  const highs = valuesOf(safe, highField);
  const middles = middleField ? valuesOf(safe, middleField) : [];
  const all = [...lows, ...highs, ...middles].filter(value => value !== null);
  if (!all.length) return emptyView(component, 'No range in this period.', animate);
  const span = domain(all, { yMin: Number.isFinite(Number(options.yMin)) ? Number(options.yMin) : null, yMax: Number.isFinite(Number(options.yMax)) ? Number(options.yMax) : null });
  const width = 540;
  const height = 190;
  const left = 44;
  const right = 14;
  const top = 16;
  const bottom = 30;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const svg = chartSvg(width, height, component.title || 'Range');
  appendYAxis(svg, { span, top, inner: innerH, left, plotRight: width - right, hidden: options.yAxis === 'hidden', grid: optionChoice(options, 'grid', ['none', 'horizontal', 'both'], 'horizontal') });
  let run = [];
  const flushBand = () => {
    if (!run.length) return;
    const topPoints = run.map(index => `${round(xAt(index, safe.length, left, innerW))} ${round(yAt(highs[index], span, top, innerH))}`);
    const bottomPoints = [...run].reverse().map(index => `${round(xAt(index, safe.length, left, innerW))} ${round(yAt(lows[index], span, top, innerH))}`);
    const band = svgNode('path', { d: `M ${topPoints.join(' L ')} L ${bottomPoints.join(' L ')} Z`, fill: `color-mix(in srgb, ${seriesColour(0)} 24%, transparent)`, stroke: 'none' });
    titled(band, 'Low to high range');
    svg.append(band);
    run = [];
  };
  for (let index = 0; index < safe.length; index += 1) {
    if (lows[index] === null || highs[index] === null) {
      flushBand();
      continue;
    }
    run.push(index);
  }
  flushBand();
  if (middleField) {
    for (const lineRun of lineRuns(middles, 'gap')) {
      const path = lineRun.map((index, position) => {
        const x = xAt(index, safe.length, left, innerW);
        const y = yAt(middles[index], span, top, innerH);
        return `${position === 0 ? 'M' : 'L'} ${round(x)} ${round(y)}`;
      }).join(' ');
      if (!path) continue;
      const line = svgNode('path', { d: path, fill: 'none', stroke: seriesColour(1), 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      titled(line, readableField(middleField));
      svg.append(line);
    }
  }
  appendXLabels(svg, safe.map(row => row[xField] ?? ''), {
    positions: safe.map((_, index) => xAt(index, safe.length, left, innerW)),
    y: height - 8,
    hidden: options.xAxis === 'hidden',
    maxLabels: 6
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  return finish(attachFootnote(wrap, component), all.length < safe.length * 2 ? 'partial' : 'ready', animate);
}

export function drawSlope(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const labelField = typeof component.labelField === 'string' ? component.labelField : '';
  const startField = typeof component.startField === 'string' ? component.startField : '';
  const endField = typeof component.endField === 'string' ? component.endField : '';
  if (!labelField || !startField || !endField) return emptyView(component, 'A label, a start, and an end are needed.', animate);
  let items = [];
  for (const row of safe) {
    const start = numericValue(row[startField]);
    const end = numericValue(row[endField]);
    if (start === null && end === null) continue;
    items.push({ label: String(row[labelField] ?? ''), start, end });
  }
  if (!items.length) return emptyView(component, 'No pairs to compare.', animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'none');
  if (sort === 'value-desc') items.sort((left, right) => (right.end ?? 0) - (left.end ?? 0));
  else if (sort === 'value-asc') items.sort((left, right) => (left.end ?? 0) - (right.end ?? 0));
  else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  items = items.slice(0, resolveLimit(options.limit, 12));
  const values = items.flatMap(item => [item.start, item.end]).filter(value => value !== null);
  const span = domain(values);
  const width = 540;
  const rowHeight = 24;
  const height = Math.max(110, items.length * rowHeight + 26);
  const left = 12;
  const right = width - 12;
  const top = 14;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Start and end' });
  items.forEach((item, index) => {
    const y = top + index * rowHeight + rowHeight / 2;
    const startX = item.start === null ? null : 12 + ((item.start - span.min) / (span.max - span.min || 1)) * (right - left - 24);
    const endX = item.end === null ? null : 12 + ((item.end - span.min) / (span.max - span.min || 1)) * (right - left - 24);
    if (startX !== null && endX !== null) {
      const line = svgNode('line', { x1: round(startX), y1: round(y), x2: round(endX), y2: round(y), stroke: seriesColour(index), 'stroke-width': '2', 'stroke-linecap': 'round' });
      titled(line, `${item.label}: ${formatNumber(item.start, component)} → ${formatNumber(item.end, component)}`);
      svg.append(line);
    }
    if (startX !== null) svg.append(svgNode('circle', { cx: round(startX), cy: round(y), r: '4', fill: 'var(--chat-muted, var(--chat-plot))' }));
    if (endX !== null) svg.append(svgNode('circle', { cx: round(endX), cy: round(y), r: '4.5', fill: seriesColour(index) }));
    const text = svgNode('text', { x: round(left), y: round(y - 6), class: 'compose-axis-label' });
    text.textContent = item.label;
    svg.append(text);
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  const missing = items.some(item => item.start === null || item.end === null);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawLollipop(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = typeof component.valueField === 'string' ? component.valueField : (typeof component.yField === 'string' ? component.yField : '');
  const label = typeof component.labelField === 'string' ? component.labelField : (typeof component.xField === 'string' ? component.xField : '');
  if (!field || !label) return emptyView(component, 'A label and a value are needed.', animate);
  const barComponent = typeof component.yField === 'string' ? component : { ...component, yField: field };
  const items = prepareBars(safe, barComponent, 12);
  const values = items.flatMap(item => item.parts.map(part => part.value).filter(value => value !== null));
  if (!values.length) return emptyView(component, 'No recorded values in this period.', animate);
  const span = domain(values, { zero: true });
  const orientation = optionChoice(options, 'orientation', ['horizontal', 'vertical'], 'horizontal');
  const wrap = node('div', 'compose-trend');
  const labels = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  if (orientation === 'vertical') {
    const width = 540;
    const height = 190;
    const left = 44;
    const right = 14;
    const top = 16;
    const bottom = 30;
    const innerW = width - left - right;
    const innerH = height - top - bottom;
    const svg = chartSvg(width, height, component.title || 'Dots');
    appendYAxis(svg, { span, top, inner: innerH, left, plotRight: width - right, hidden: false, grid: 'horizontal' });
    items.forEach((item, index) => {
      const value = item.parts.find(part => part.value !== null)?.value;
      if (value === undefined || value === null) return;
      const slot = bandSlot(index, items.length, left, innerW);
      const x = slot.x + slot.width / 2;
      const y = yAt(value, span, top, innerH);
      const base = yAt(0, span, top, innerH);
      if (optionChoice(options, 'stem', ['line', 'none'], 'line') === 'line') svg.append(svgNode('line', { x1: round(x), y1: round(base), x2: round(x), y2: round(y), stroke: 'var(--chat-track)', 'stroke-width': '1.5' }));
      svg.append(svgNode('circle', { cx: round(x), cy: round(y), r: '4', fill: seriesColour(0) }));
      if (labels === 'all') {
        const text = svgNode('text', { x: round(x), y: round(y - 8), 'text-anchor': 'middle', class: 'compose-axis-label' });
        text.textContent = formatNumber(value, component);
        svg.append(text);
      }
    });
    appendXLabels(svg, items.map(item => item.label), { positions: items.map((_, index) => bandSlot(index, items.length, left, innerW).x + bandSlot(index, items.length, left, innerW).width / 2), y: height - 8, maxLabels: 8 });
    wrap.append(svg);
  } else {
    const width = 540;
    const rowHeight = 22;
    const height = Math.max(90, items.length * rowHeight + 22);
    const left = 100;
    const right = 24;
    const innerW = width - left - right;
    const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Dots' });
    const zero = left + ((0 - span.min) / (span.max - span.min || 1)) * innerW;
    items.forEach((item, index) => {
      const value = item.parts.find(part => part.value !== null)?.value;
      if (value === undefined || value === null) return;
      const y = 14 + index * rowHeight + rowHeight / 2;
      const x = left + ((value - span.min) / (span.max - span.min || 1)) * innerW;
      if (optionChoice(options, 'stem', ['line', 'none'], 'line') === 'line') svg.append(svgNode('line', { x1: round(zero), y1: round(y), x2: round(x), y2: round(y), stroke: 'var(--chat-track)', 'stroke-width': '2' }));
      svg.append(svgNode('circle', { cx: round(x), cy: round(y), r: '4.5', fill: seriesColour(0) }));
      const text = svgNode('text', { x: '6', y: round(y + 4), class: 'compose-axis-label' });
      text.textContent = item.label;
      svg.append(text);
      if (labels === 'all' || labels === 'last' && index === items.length - 1) {
        const valueText = svgNode('text', { x: round(x + 6), y: round(y - 5), class: 'compose-axis-label' });
        valueText.textContent = formatNumber(value, component);
        svg.append(valueText);
      }
    });
    svg.append(svgNode('line', { x1: round(zero), y1: '10', x2: round(zero), y2: round(height - 10), stroke: 'var(--chat-guide)', 'stroke-width': '1' }));
    wrap.append(svg);
  }
  const reference = optionChoice(options, 'reference', ['none', 'target', 'average', 'median', 'previous'], 'none');
  if (reference !== 'none') {
    const level = referenceLevel(reference === 'previous' ? 'average' : reference, values, component.target);
    if (level !== null) wrap.append(node('p', 'compose-note', `${reference === 'target' ? 'Target' : reference === 'median' ? 'Median' : 'Average'} ${formatNumber(level, component)}`));
  }
  return finish(attachFootnote(wrap, component), items.length < safe.length ? 'partial' : 'ready', animate);
}

export function drawDumbbell(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const labelField = typeof component.xField === 'string' ? component.xField : (typeof component.labelField === 'string' ? component.labelField : '');
  const startField = typeof component.startField === 'string' ? component.startField : '';
  const endField = typeof component.endField === 'string' ? component.endField : '';
  if (!labelField || !startField || !endField) return emptyView(component, 'A label, a start, and an end are needed.', animate);
  let items = [];
  for (const row of safe) {
    const start = numericValue(row[startField]);
    const end = numericValue(row[endField]);
    if (start === null && end === null) continue;
    items.push({ label: String(row[labelField] ?? ''), start, end });
  }
  if (!items.length) return emptyView(component, 'No pairs to compare.', animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'none');
  if (sort === 'value-desc') items.sort((left, right) => (right.end ?? 0) - (left.end ?? 0));
  else if (sort === 'value-asc') items.sort((left, right) => (left.end ?? 0) - (right.end ?? 0));
  else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  items = items.slice(0, resolveLimit(options.limit, 12));
  const values = items.flatMap(item => [item.start, item.end]).filter(value => value !== null);
  const span = domain(values);
  const width = 540;
  const rowHeight = 24;
  const height = Math.max(100, items.length * rowHeight + 30);
  const left = 92;
  const right = 18;
  const innerW = width - left - right;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Before and after' });
  items.forEach((item, index) => {
    const y = 20 + index * rowHeight + rowHeight / 2;
    const startX = item.start === null ? null : left + ((item.start - span.min) / (span.max - span.min || 1)) * innerW;
    const endX = item.end === null ? null : left + ((item.end - span.min) / (span.max - span.min || 1)) * innerW;
    if (startX !== null && endX !== null) svg.append(svgNode('line', { x1: round(startX), y1: round(y), x2: round(endX), y2: round(y), stroke: 'var(--chat-track)', 'stroke-width': '2.5', 'stroke-linecap': 'round' }));
    if (startX !== null) svg.append(svgNode('circle', { cx: round(startX), cy: round(y), r: '4', fill: 'var(--chat-muted, var(--chat-plot))' }));
    if (endX !== null) svg.append(svgNode('circle', { cx: round(endX), cy: round(y), r: '4.5', fill: seriesColour(0) }));
    const text = svgNode('text', { x: '6', y: round(y + 4), class: 'compose-axis-label' });
    text.textContent = item.label;
    svg.append(text);
  });
  const wrap = node('div', 'compose-trend');
  if (optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') !== 'none') {
    const key = legend([{ name: 'Start', colour: 'var(--chat-muted, var(--chat-plot))' }, { name: 'End', colour: seriesColour(0) }]);
    if (key) wrap.append(key);
  }
  wrap.append(svg);
  const missing = items.some(item => item.start === null || item.end === null);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawBump(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const seriesField = typeof component.seriesField === 'string' ? component.seriesField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  if (!xField || !yField) return emptyView(component, 'A time and a value are needed.', animate);
  const plotted = seriesFrom(safe, { xField, yField, ...(seriesField ? { seriesField } : {}) });
  const labels = plotted.labels.map(label => String(label ?? ''));
  const series = plotted.series.filter(entry => entry.values.some(value => value !== null));
  if (!series.length) return emptyView(component, 'No rankings in this period.', animate);
  const count = labels.length;
  const ranks = series.map(() => labels.map(() => null));
  for (let index = 0; index < count; index += 1) {
    const present = series
      .map((entry, seriesIndex) => ({ seriesIndex, value: entry.values[index] }))
      .filter(item => item.value !== null)
      .sort((left, right) => right.value - left.value || left.seriesIndex - right.seriesIndex);
    present.forEach((item, rank) => { ranks[item.seriesIndex][index] = rank + 1; });
  }
  const width = 540;
  const height = 210;
  const left = 34;
  const right = 76;
  const top = 18;
  const bottom = 32;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const maxRank = series.length;
  const yForRank = rank => top + (maxRank <= 1 ? innerH / 2 : ((rank - 1) / (maxRank - 1)) * innerH);
  const xForIndex = index => xAt(index, count, left, innerW);
  const svg = chartSvg(width, height, component.title || 'Ranking');
  for (let rank = 1; rank <= maxRank; rank += 1) {
    const y = yForRank(rank);
    svg.append(svgNode('line', { x1: left, y1: round(y), x2: width - right, y2: round(y), class: 'compose-chart-guide' }));
    const text = svgNode('text', { x: left - 7, y: round(y + 4), 'text-anchor': 'end', class: 'compose-axis-label' });
    text.textContent = String(rank);
    svg.append(text);
  }
  const labelMode = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  series.forEach((entry, seriesIndex) => {
    const values = ranks[seriesIndex];
    const colour = seriesColour(seriesIndex);
    const name = entry.name || readableField(yField);
    for (const run of lineRuns(values, 'gap')) {
      const path = run.map((index, position) => {
        const rank = values[index];
        return `${position === 0 ? 'M' : 'L'} ${round(xForIndex(index))} ${round(yForRank(rank))}`;
      }).join(' ');
      if (!path) continue;
      const line = svgNode('path', { d: path, fill: 'none', stroke: colour, 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      titled(line, name);
      svg.append(line);
    }
    values.forEach((rank, index) => {
      if (rank === null) return;
      const label = `${name} · ${shortPeriod(labels[index])}: ${formatNumber(entry.values[index], component)} (rank ${rank})`;
      const dot = svgNode('circle', { cx: round(xForIndex(index)), cy: round(yForRank(rank)), r: '4', fill: colour, role: 'img', 'aria-label': label });
      titled(dot, label);
      svg.append(dot);
    });
    const lastIndex = values.reduce((found, rank, index) => rank === null ? found : index, -1);
    const showName = lastIndex >= 0 && (labelMode === 'all'
      || (labelMode === 'last' && seriesIndex === series.length - 1)
      || (labelMode === 'extremes' && (seriesIndex === 0 || seriesIndex === series.length - 1)));
    if (showName) {
      const text = svgNode('text', { x: round(xForIndex(lastIndex) + 8), y: round(yForRank(values[lastIndex]) + 4), class: 'compose-axis-label' });
      text.textContent = name;
      svg.append(text);
    }
  });
  appendXLabels(svg, labels, { positions: labels.map((_, index) => xForIndex(index)), y: height - 8, hidden: false, maxLabels: 6 });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  if (series.length > 1 && optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') !== 'none') {
    const key = legend(series.map((entry, index) => ({ name: entry.name || readableField(yField), colour: seriesColour(index) })));
    if (key) wrap.append(key);
  }
  const missing = series.some(entry => entry.values.some(value => value === null));
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawCandle(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const openField = typeof component.openField === 'string' ? component.openField : '';
  const highField = typeof component.highField === 'string' ? component.highField : '';
  const lowField = typeof component.lowField === 'string' ? component.lowField : '';
  const closeField = typeof component.closeField === 'string' ? component.closeField : '';
  if (!xField || !highField || !lowField) return emptyView(component, 'A time, a high, and a low are needed.', animate);
  const items = [];
  let missing = false;
  for (const row of safe) {
    const high = numericValue(row[highField]);
    const low = numericValue(row[lowField]);
    const open = openField ? numericValue(row[openField]) : null;
    const close = closeField ? numericValue(row[closeField]) : null;
    if (high === null || low === null) {
      missing = true;
      continue;
    }
    if (open === null || close === null) missing = true;
    items.push({ label: String(row[xField] ?? ''), open, high, low, close });
  }
  if (!items.length) return emptyView(component, 'No periods in this period.', animate);
  const values = [];
  for (const item of items) {
    values.push(item.high, item.low);
    if (item.open !== null) values.push(item.open);
    if (item.close !== null) values.push(item.close);
  }
  const span = domain(values, {
    zero: options.yStart === 'zero',
    yMin: Number.isFinite(Number(options.yMin)) ? Number(options.yMin) : null,
    yMax: Number.isFinite(Number(options.yMax)) ? Number(options.yMax) : null
  });
  const width = 540;
  const height = 210;
  const left = 44;
  const right = 14;
  const top = 18;
  const bottom = 32;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const svg = chartSvg(width, height, component.title || 'First, high, low, last');
  appendYAxis(svg, { span, top, inner: innerH, left, plotRight: width - right, hidden: options.yAxis === 'hidden', grid: optionChoice(options, 'grid', ['none', 'horizontal', 'both'], 'horizontal') });
  items.forEach((item, index) => {
    const slot = bandSlot(index, items.length, left, innerW, 0.24);
    const centre = slot.x + slot.width / 2;
    const rising = item.open !== null && item.close !== null ? item.close >= item.open : true;
    const colour = rising ? 'var(--chat-good, var(--viz-2, #2f9e62))' : 'var(--chat-danger, #c43838)';
    const highY = yAt(item.high, span, top, innerH);
    const lowY = yAt(item.low, span, top, innerH);
    const wick = svgNode('line', { x1: round(centre), y1: round(highY), x2: round(centre), y2: round(lowY), stroke: colour, 'stroke-width': '1.5' });
    titled(wick, `${item.label}: high ${formatNumber(item.high, component)}, low ${formatNumber(item.low, component)}`);
    svg.append(wick);
    if (item.open !== null && item.close !== null) {
      const openY = yAt(item.open, span, top, innerH);
      const closeY = yAt(item.close, span, top, innerH);
      const bodyWidth = Math.max(2, slot.width * 0.72);
      const body = svgNode('rect', {
        x: round(centre - bodyWidth / 2),
        y: round(Math.min(openY, closeY)),
        width: round(bodyWidth),
        height: round(Math.max(1, Math.abs(closeY - openY))),
        rx: '1.5',
        fill: colour
      });
      titled(body, `${item.label}: first ${formatNumber(item.open, component)}, last ${formatNumber(item.close, component)}`);
      svg.append(body);
    }
  });
  appendXLabels(svg, items.map(item => item.label), {
    positions: items.map((_, index) => {
      const slot = bandSlot(index, items.length, left, innerW, 0.24);
      return slot.x + slot.width / 2;
    }),
    y: height - 8,
    hidden: options.xAxis === 'hidden',
    maxLabels: 6
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function comboValues(rows, yField, lineField) {
  return { bars: valuesOf(rows, yField), line: valuesOf(rows, lineField) };
}

export function slopePairs(rows, labelField, startField, endField) {
  return safeRows(rows).map(row => ({
    label: String(row[labelField] ?? ''),
    start: numericValue(row[startField]),
    end: numericValue(row[endField])
  })).filter(item => item.start !== null || item.end !== null);
}

export function lollipopItems(component, rows) {
  return prepareBars(rows, component, 12);
}

export function shortLabel(value) {
  return shortPeriod(value);
}
