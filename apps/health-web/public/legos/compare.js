/** Compare pictures: diverging bars, a radar web, and a waterfall. */

import { finish, node, paint, svgNode, titled } from './dom.js';
import { appendXLabels, appendYAxis, chartSvg, legend, round } from './frame.js';
import { bandSlot, domain, seriesColour, xAt, yAt } from './scale.js';
import { attachFootnote, emptyView, readableField, safeRows } from './common.js';
import { coverageOf, formatNumber, percentText, waterfallSteps } from './pure.js';
import { numericValue, optionChoice, resolveLimit, seriesFrom } from './stats.js';

export function drawDiverging(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  const secondField = typeof component.secondField === 'string' ? component.secondField : '';
  if (!yField) return emptyView(component, 'No value field chosen.', animate);
  let items = [];
  for (const row of safe) {
    const value = numericValue(row[yField]);
    const second = secondField ? numericValue(row[secondField]) : null;
    if (value === null && second === null) continue;
    items.push({ label: xField ? String(row[xField] ?? '') : '', value, second });
  }
  if (!items.length) return emptyView(component, 'No recorded values in this period.', animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'none');
  if (sort === 'value-desc') items.sort((left, right) => Math.abs(right.value ?? right.second ?? 0) - Math.abs(left.value ?? left.second ?? 0));
  else if (sort === 'value-asc') items.sort((left, right) => Math.abs(left.value ?? left.second ?? 0) - Math.abs(right.value ?? right.second ?? 0));
  else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  items = items.slice(0, resolveLimit(options.limit, 12));
  const max = Math.max(1, ...items.flatMap(item => [Math.abs(item.value ?? 0), Math.abs(item.second ?? 0)]));
  const width = 540;
  const rowHeight = 24;
  const height = Math.max(90, items.length * rowHeight + 28);
  const left = 94;
  const right = 18;
  const centre = left + (width - left - right) / 2;
  const half = (width - left - right) / 2;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Gains and losses' });
  svg.append(svgNode('line', { x1: round(centre), y1: '10', x2: round(centre), y2: round(height - 10), stroke: 'var(--chat-guide)', 'stroke-width': '1' }));
  const labels = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  items.forEach((item, index) => {
    const y = 14 + index * rowHeight + rowHeight / 2;
    const barHeight = rowHeight * 0.55;
    if (item.second !== null) {
      const v = item.value ?? 0;
      const s = item.second ?? 0;
      const leftWidth = (Math.abs(v) / max) * half;
      const rightWidth = (Math.abs(s) / max) * half;
      svg.append(svgNode('rect', { x: round(centre - leftWidth), y: round(y - barHeight / 2), width: round(leftWidth), height: round(barHeight), rx: '2', fill: seriesColour(0) }));
      svg.append(svgNode('rect', { x: round(centre), y: round(y - barHeight / 2), width: round(rightWidth), height: round(barHeight), rx: '2', fill: seriesColour(1) }));
    } else {
      const value = item.value ?? 0;
      const length = (Math.abs(value) / max) * half;
      const x = value >= 0 ? centre : centre - length;
      const colour = optionChoice(options, 'palette', ['accent', 'categorical', 'sequential', 'diverging', 'good-bad'], 'accent') === 'good-bad'
        ? value >= 0 ? 'var(--chat-good)' : 'var(--chat-danger)'
        : seriesColour(0);
      svg.append(svgNode('rect', { x: round(x), y: round(y - barHeight / 2), width: round(Math.max(length, 1)), height: round(barHeight), rx: '2', fill: colour }));
      if (labels === 'all') {
        const text = svgNode('text', { x: round(value >= 0 ? centre + length + 4 : centre - length - 4), y: round(y + 4), 'text-anchor': value >= 0 ? 'start' : 'end', class: 'compose-axis-label' });
        text.textContent = formatNumber(value, component);
        svg.append(text);
      }
    }
    const label = svgNode('text', { x: '6', y: round(y + 4), class: 'compose-axis-label' });
    label.textContent = item.label;
    svg.append(label);
  });
  const wrap = node('div', 'compose-trend');
  if (secondField && optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') !== 'none') {
    const key = legend([{ name: readableField(yField), colour: seriesColour(0) }, { name: readableField(secondField), colour: seriesColour(1) }]);
    if (key) wrap.append(key);
  }
  wrap.append(svg);
  const missing = items.some(item => item.value === null || secondField && item.second === null);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawRadar(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const labelField = typeof component.labelField === 'string' ? component.labelField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  const seriesField = typeof component.seriesField === 'string' ? component.seriesField : '';
  if (!labelField || !yField) return emptyView(component, 'A label and a value are needed.', animate);
  const plotted = seriesFrom(safe, { xField: labelField, yField, seriesField: seriesField || undefined });
  const labels = plotted.labels.map(label => String(label ?? ''));
  const series = plotted.series;
  const all = series.flatMap(entry => entry.values).filter(value => value !== null);
  if (labels.length < 3 || !all.length) return emptyView(component, 'At least three labels with values are needed.', animate);
  const maxOption = Number(options.yMax);
  const max = Number.isFinite(maxOption) && maxOption > 0 ? maxOption : Math.max(...all, 1);
  const width = 280;
  const height = 250;
  const cx = width / 2;
  const cy = height / 2 + 6;
  const radius = Math.min(width, height) / 2 - 34;
  const point = (index, value) => {
    const angle = (Math.PI * 2 * index) / labels.length - Math.PI / 2;
    const distance = radius * Math.max(0, Math.min(1, value / max));
    return { x: cx + distance * Math.cos(angle), y: cy + distance * Math.sin(angle), angle };
  };
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Radar' });
  for (let ring = 1; ring <= 3; ring += 1) {
    const points = labels.map((_, index) => point(index, (max * ring) / 3)).map(entry => `${round(entry.x)},${round(entry.y)}`).join(' ');
    svg.append(svgNode('polygon', { points, fill: 'none', stroke: 'var(--chat-guide)', 'stroke-width': '0.8' }));
  }
  labels.forEach((label, index) => {
    const end = point(index, max);
    svg.append(svgNode('line', { x1: cx, y1: cy, x2: round(end.x), y2: round(end.y), stroke: 'var(--chat-guide)', 'stroke-width': '0.8' }));
    const text = svgNode('text', { x: round(end.x), y: round(end.y), 'text-anchor': end.x < cx - 4 ? 'end' : end.x > cx + 4 ? 'start' : 'middle', 'dominant-baseline': 'middle', class: 'compose-axis-label' });
    text.textContent = label;
    svg.append(text);
  });
  const fill = optionChoice(options, 'fill', ['none', 'soft', 'solid'], 'none');
  series.forEach((entry, seriesIndex) => {
    const present = entry.values.map((value, index) => value === null ? null : { index, value });
    const points = present.filter(Boolean);
    if (points.length < 2) return;
    const coordinates = points.map(item => point(item.index, item.value));
    const polygon = svgNode('polygon', {
      points: coordinates.map(coord => `${round(coord.x)},${round(coord.y)}`).join(' '),
      fill: fill === 'none' ? 'none' : seriesColour(seriesIndex),
      'fill-opacity': fill === 'solid' ? '0.45' : fill === 'soft' ? '0.2' : '0',
      stroke: seriesColour(seriesIndex),
      'stroke-width': '2'
    });
    titled(polygon, entry.name);
    svg.append(polygon);
  });
  const wrap = node('div', 'compose-trend');
  if (series.length > 1 && optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') !== 'none') {
    const key = legend(series.map((entry, index) => ({ name: entry.name, colour: seriesColour(index) })));
    if (key) wrap.append(key);
  }
  wrap.append(svg);
  const missing = series.some(entry => entry.values.some(value => value === null));
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawWaterfall(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  if (!yField) return emptyView(component, 'No value field chosen.', animate);
  const built = waterfallSteps(safe, { xField, yField, startValue: component.startValue });
  if (!built.steps.length) return emptyView(component, 'No steps in this period.', animate);
  const values = built.steps.flatMap(step => [step.start, step.end, 0]);
  const span = domain(values, { zero: true });
  const width = 540;
  const height = 210;
  const left = 44;
  const right = 14;
  const top = 18;
  const bottom = 32;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const slots = built.steps.length + 1;
  const svg = chartSvg(width, height, component.title || 'Waterfall');
  appendYAxis(svg, { span, top, inner: innerH, left, plotRight: width - right, hidden: false, grid: 'horizontal' });
  const base = yAt(0, span, top, innerH);
  const drawBar = (index, low, high, colour, label) => {
    const slot = bandSlot(index, slots, left, innerW);
    const yLow = yAt(low, span, top, innerH);
    const yHigh = yAt(high, span, top, innerH);
    const rect = svgNode('rect', { x: round(slot.x), y: round(Math.min(yLow, yHigh)), width: round(slot.width), height: round(Math.max(1, Math.abs(yLow - yHigh))), rx: '2', fill: colour });
    titled(rect, label);
    svg.append(rect);
    return slot;
  };
  const labels = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  built.steps.forEach((step, index) => {
    const colour = step.kind === 'down' ? 'var(--chat-danger)' : step.kind === 'up' ? 'var(--chat-good)' : seriesColour(0);
    const slot = drawBar(index, step.start, step.end, colour, `${step.label}: ${formatNumber(step.value, component)}`);
    if (labels === 'all') {
      const text = svgNode('text', { x: round(slot.x + slot.width / 2), y: round(Math.min(yAt(step.start, span, top, innerH), yAt(step.end, span, top, innerH)) - 4), 'text-anchor': 'middle', class: 'compose-axis-label' });
      text.textContent = formatNumber(step.value, component);
      svg.append(text);
    }
  });
  drawBar(built.steps.length, 0, built.total, 'var(--viz-1, var(--chat-plot))', `Total: ${formatNumber(built.total, component)}`);
  svg.append(svgNode('line', { x1: left, y1: round(base), x2: width - right, y2: round(base), stroke: 'var(--chat-guide)', 'stroke-width': '1' }));
  appendXLabels(svg, [...built.steps.map(step => step.label), 'Total'], {
    positions: Array.from({ length: slots }, (_, index) => {
      const slot = bandSlot(index, slots, left, innerW);
      return slot.x + slot.width / 2;
    }),
    y: height - 10,
    maxLabels: slots
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  const missing = built.steps.length < safe.length;
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawPareto(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  if (!xField || !yField) return emptyView(component, 'A label and a value are needed.', animate);
  const items = [];
  for (const row of safe) {
    const value = numericValue(row[yField]);
    if (value === null) continue;
    items.push({ label: String(row[xField] ?? ''), value });
  }
  if (!items.length) return emptyView(component, 'No recorded values in this period.', animate);
  items.sort((left, right) => right.value - left.value || left.label.localeCompare(right.label));
  const limit = resolveLimit(options.limit, 12);
  const shown = items.slice(0, limit);
  const total = items.reduce((sum, item) => sum + item.value, 0);
  let running = 0;
  const cumulative = shown.map(item => {
    running += item.value;
    return total > 0 ? running / total : null;
  });
  const span = domain(shown.map(item => item.value), { zero: true });
  const width = 540;
  const height = 210;
  const left = 44;
  const right = 44;
  const top = 18;
  const bottom = 34;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const svg = chartSvg(width, height, component.title || 'Sorted bars and running share');
  appendYAxis(svg, { span, top, inner: innerH, left, plotRight: width - right, hidden: options.yAxis === 'hidden', grid: 'horizontal' });
  const labels = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  const slots = shown.map((_, index) => bandSlot(index, shown.length, left, innerW));
  shown.forEach((item, index) => {
    const slot = slots[index];
    const y = yAt(item.value, span, top, innerH);
    const base = yAt(0, span, top, innerH);
    const rect = svgNode('rect', { x: round(slot.x), y: round(Math.min(y, base)), width: round(slot.width), height: round(Math.max(1, Math.abs(base - y))), rx: '2', fill: seriesColour(0) });
    titled(rect, `${item.label}: ${formatNumber(item.value, component)}`);
    svg.append(rect);
    const showValue = labels === 'all'
      || (labels === 'last' && index === shown.length - 1)
      || (labels === 'extremes' && (index === 0 || index === shown.length - 1));
    if (showValue) {
      const text = svgNode('text', { x: round(slot.x + slot.width / 2), y: round(Math.min(y, base) - 4), 'text-anchor': 'middle', class: 'compose-axis-label' });
      text.textContent = formatNumber(item.value, component);
      svg.append(text);
    }
  });
  const linePoints = shown.map((item, index) => {
    const share = cumulative[index];
    return share === null ? null : {
      x: slots[index].x + slots[index].width / 2,
      y: top + innerH - share * innerH,
      label: `${item.label}: ${percentText(share)}`
    };
  }).filter(Boolean);
  if (linePoints.length) {
    const path = linePoints.map((point, index) => `${index === 0 ? 'M' : 'L'} ${round(point.x)} ${round(point.y)}`).join(' ');
    const line = svgNode('path', { d: path, fill: 'none', stroke: seriesColour(1), 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    titled(line, 'Running share');
    svg.append(line);
    for (const point of linePoints) {
      const dot = svgNode('circle', { cx: round(point.x), cy: round(point.y), r: '3.2', fill: seriesColour(1) });
      titled(dot, point.label);
      svg.append(dot);
    }
  }
  for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
    const text = svgNode('text', { x: width - right + 6, y: round(top + innerH - fraction * innerH + 4), class: 'compose-axis-label' });
    text.textContent = `${Math.round(fraction * 100)}%`;
    svg.append(text);
  }
  appendXLabels(svg, shown.map(item => item.label), {
    positions: slots.map(slot => slot.x + slot.width / 2),
    y: height - 8,
    hidden: options.xAxis === 'hidden',
    maxLabels: 8
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  const missing = shown.length < safe.length;
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

function radialPath(cx, cy, inner, outer, start, end) {
  const large = end - start > Math.PI ? 1 : 0;
  const point = (radius, angle) => ({ x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) });
  const outerStart = point(outer, start);
  const outerEnd = point(outer, end);
  const innerEnd = point(inner, end);
  const innerStart = point(inner, start);
  return [
    `M ${round(outerStart.x)} ${round(outerStart.y)}`,
    `A ${outer} ${outer} 0 ${large} 1 ${round(outerEnd.x)} ${round(outerEnd.y)}`,
    `L ${round(innerEnd.x)} ${round(innerEnd.y)}`,
    `A ${inner} ${inner} 0 ${large} 0 ${round(innerStart.x)} ${round(innerStart.y)}`,
    'Z'
  ].join(' ');
}

export function drawRadialBars(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  if (!xField || !yField) return emptyView(component, 'A label and a value are needed.', animate);
  let items = [];
  for (const row of safe) {
    const value = numericValue(row[yField]);
    if (value === null) continue;
    items.push({ label: String(row[xField] ?? ''), value });
  }
  if (!items.length) return emptyView(component, 'No recorded values in this period.', animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'none');
  if (sort === 'value-desc') items.sort((left, right) => right.value - left.value || left.label.localeCompare(right.label));
  else if (sort === 'value-asc') items.sort((left, right) => left.value - right.value || left.label.localeCompare(right.label));
  else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  const limit = resolveLimit(options.limit, 12);
  const shown = items.slice(0, limit);
  const max = Math.max(1, ...shown.map(item => Math.abs(item.value)));
  const palette = optionChoice(options, 'palette', ['accent', 'categorical', 'sequential', 'diverging', 'good-bad'], 'accent');
  const width = 300;
  const height = 300;
  const cx = width / 2;
  const cy = height / 2;
  const inner = 42;
  const outer = Math.min(width, height) / 2 - 40;
  const slot = (Math.PI * 2) / Math.max(shown.length, 1);
  const gap = Math.min(slot * 0.18, 0.08);
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Bars around a circle' });
  const target = numericValue(component.target);
  if (target !== null && target >= 0) {
    const radius = inner + (Math.min(target, max) / max) * (outer - inner);
    const ring = svgNode('circle', { cx, cy, r: round(radius), fill: 'none', stroke: 'var(--chat-muted, var(--chat-plot))', 'stroke-width': '1.25', 'stroke-dasharray': '5 4' });
    titled(ring, `Target ${formatNumber(target, component)}`);
    svg.append(ring);
  }
  shown.forEach((item, index) => {
    const start = -Math.PI / 2 + index * slot + gap / 2;
    const end = start + slot - gap;
    const ratio = Math.max(0, Math.min(1, Math.abs(item.value) / max));
    const radius = inner + ratio * (outer - inner);
    const colour = palette === 'categorical' ? seriesColour(index) : seriesColour(0);
    const bar = svgNode('path', { d: radialPath(cx, cy, inner, Math.max(inner + 1, radius), start, end), fill: colour });
    titled(bar, `${item.label}: ${formatNumber(item.value, component)}`);
    svg.append(bar);
    const mid = (start + end) / 2;
    const labelRadius = outer + 12;
    const x = cx + labelRadius * Math.cos(mid);
    const y = cy + labelRadius * Math.sin(mid);
    const text = svgNode('text', {
      x: round(x),
      y: round(y + 3),
      'text-anchor': x < cx - 4 ? 'end' : x > cx + 4 ? 'start' : 'middle',
      class: 'compose-axis-label'
    });
    text.textContent = item.label;
    svg.append(text);
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  const missing = shown.length < safe.length;
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function divergingItems(component, rows) {
  const xField = typeof component?.xField === 'string' ? component.xField : '';
  const yField = typeof component?.yField === 'string' ? component.yField : '';
  const secondField = typeof component?.secondField === 'string' ? component.secondField : '';
  return safeRows(rows).map(row => ({
    label: xField ? String(row[xField] ?? '') : '',
    value: numericValue(row[yField]),
    second: secondField ? numericValue(row[secondField]) : null
  })).filter(item => item.value !== null || item.second !== null);
}

export function radarSeries(component, rows) {
  return seriesFrom(rows, {
    xField: component?.labelField,
    yField: component?.yField,
    ...(typeof component?.seriesField === 'string' ? { seriesField: component.seriesField } : {})
  });
}

export function waterfallOf(component, rows) {
  return waterfallSteps(rows, {
    xField: component?.xField,
    yField: component?.yField,
    startValue: component?.startValue
  });
}

export function divergingLimit(component, fallback) {
  return resolveLimit(component?.options?.limit, fallback);
}

export function radarMax(values) {
  return Math.max(1, ...values.filter(value => Number.isFinite(value)));
}

export function coverageFor(rows, fields) {
  return coverageOf(rows, fields);
}

export function colourAt(index) {
  return seriesColour(index);
}

export function xPosition(index, count, left, inner) {
  return xAt(index, count, left, inner);
}

export function paintText(text) {
  return paint(node('span'), {}).appendChild(node('span', '', text));
}
