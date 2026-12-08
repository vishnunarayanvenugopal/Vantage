/** Progress pictures: rings, a gauge, bullet bars, pace, steps, checklist, and a waffle. */

import { finish, node, paint, svgNode, titled } from './dom.js';
import { appendXLabels, appendYAxis, chartSvg, legend, round } from './frame.js';
import { iconSvg } from './icons.js';
import { domain, seriesColour, xAt, yAt } from './scale.js';
import {
  attachFootnote,
  barTrack,
  emptyView,
  fillBar,
  numberList,
  readableField,
  safeRows,
  targetTick,
  textOf,
  valueField
} from './common.js';
import { formatNumber, percentText, runningTotal } from './pure.js';
import { aggregate, lineRuns, numericValue, optionChoice, resolveLimit } from './stats.js';

function targetOf(component, row) {
  const direct = Number(component.target);
  if (Number.isFinite(direct)) return direct;
  if (typeof component.targetField === 'string' && row) {
    const value = numericValue(row[component.targetField]);
    if (value !== null) return value;
  }
  return null;
}

export function drawRings(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const fields = Array.isArray(component.valueFields) ? component.valueFields.filter(field => typeof field === 'string') : [];
  if (!fields.length) return emptyView(component, 'No value fields chosen.', animate);
  const targets = numberList(component.targets);
  const labels = Array.isArray(component.labels) ? component.labels : [];
  const entries = fields.slice(0, 4).map((field, index) => {
    const value = aggregate(safe, field, 'latest');
    const target = targets[index] ?? (fields.length === 1 ? Number(component.target) : null);
    return { field, value, target, label: String(labels[index] ?? readableField(field)), ratio: value !== null && target > 0 ? Math.max(0, Math.min(1, value / target)) : null };
  });
  if (entries.every(entry => entry.value === null)) return emptyView(component, 'No recorded values yet.', animate);
  const wrap = node('div');
  paint(wrap, { display: 'flex', 'align-items': 'center', gap: '1rem', 'flex-wrap': 'wrap' });
  const size = 128;
  const centre = size / 2;
  const svg = svgNode('svg', { viewBox: `0 0 ${size} ${size}`, width: String(size), height: String(size), role: 'img', 'aria-label': component.title || 'Rings' });
  entries.forEach((entry, index) => {
    const radius = centre - 10 - index * 15;
    const circumference = 2 * Math.PI * radius;
    svg.append(svgNode('circle', { cx: centre, cy: centre, r: radius, fill: 'none', stroke: 'var(--chat-track)', 'stroke-width': '9' }));
    if (entry.ratio !== null) {
      const arc = svgNode('circle', {
        cx: centre, cy: centre, r: radius, fill: 'none',
        stroke: seriesColour(index), 'stroke-width': '9', 'stroke-linecap': 'round',
        'stroke-dasharray': `${round(circumference * entry.ratio)} ${round(circumference)}`,
        transform: `rotate(-90 ${centre} ${centre})`
      });
      titled(arc, `${entry.label}: ${formatNumber(entry.value, component)} of ${formatNumber(entry.target, component)} (${percentText(entry.ratio)})`);
      svg.append(arc);
    }
  });
  wrap.append(svg);
  const key = legend(entries.map((entry, index) => ({ name: `${entry.label} ${entry.value === null ? '—' : formatNumber(entry.value, component)}${entry.target > 0 ? ` / ${formatNumber(entry.target, component)}` : ''}`, colour: seriesColour(index) })));
  if (key) wrap.append(key);
  if (optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') === 'none') {
    const notes = entries.map(entry => `${entry.label}: ${entry.value === null ? 'missing' : formatNumber(entry.value, component)}`).join(' · ');
    wrap.append(node('p', 'compose-note', notes));
  }
  const missing = entries.filter(entry => entry.value === null || !(entry.target > 0)).length;
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

function arcPath(cx, cy, radius, startAngle, endAngle) {
  const start = { x: cx + radius * Math.cos(startAngle), y: cy + radius * Math.sin(startAngle) };
  const end = { x: cx + radius * Math.cos(endAngle), y: cy + radius * Math.sin(endAngle) };
  const large = Math.abs(endAngle - startAngle) > Math.PI ? 1 : 0;
  return `M ${round(start.x)} ${round(start.y)} A ${radius} ${radius} 0 ${large} 1 ${round(end.x)} ${round(end.y)}`;
}

export function drawGauge(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = valueField(component);
  const value = field ? aggregate(safe, field, 'latest') : null;
  if (value === null) return emptyView(component, 'No recorded value yet — this is missing, not zero.', animate);
  const target = targetOf(component, safe.at(-1));
  let max = Number(options.yMax);
  if (!Number.isFinite(max)) max = target !== null && target > 0 ? target * 1.2 : 100;
  let min = Number(options.yMin);
  if (!Number.isFinite(min)) min = 0;
  if (!(max > min)) max = min + 1;
  const clamp = item => Math.max(min, Math.min(max, item));
  const ratio = (clamp(value) - min) / (max - min);
  const wrap = node('div');
  const width = 220;
  const height = 126;
  const cx = width / 2;
  const cy = 108;
  const radius = 84;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': `${component.title || 'Gauge'}: ${formatNumber(value, component)}` });
  const zones = optionChoice(options, 'zones', ['none', 'low-mid-high', 'under-over'], 'none');
  if (zones === 'low-mid-high') {
    svg.append(svgNode('path', { d: arcPath(cx, cy, radius, Math.PI, Math.PI * 1.25), fill: 'none', stroke: 'var(--chat-danger)', 'stroke-width': '10', 'stroke-linecap': 'butt' }));
    svg.append(svgNode('path', { d: arcPath(cx, cy, radius, Math.PI * 1.25, Math.PI * 1.75), fill: 'none', stroke: 'var(--chat-warn)', 'stroke-width': '10', 'stroke-linecap': 'butt' }));
    svg.append(svgNode('path', { d: arcPath(cx, cy, radius, Math.PI * 1.75, Math.PI * 2), fill: 'none', stroke: 'var(--chat-good)', 'stroke-width': '10', 'stroke-linecap': 'butt' }));
  } else if (zones === 'under-over') {
    svg.append(svgNode('path', { d: arcPath(cx, cy, radius, Math.PI, Math.PI * 1.5), fill: 'none', stroke: 'var(--chat-good)', 'stroke-width': '10' }));
    svg.append(svgNode('path', { d: arcPath(cx, cy, radius, Math.PI * 1.5, Math.PI * 2), fill: 'none', stroke: 'var(--chat-danger)', 'stroke-width': '10' }));
  } else {
    svg.append(svgNode('path', { d: arcPath(cx, cy, radius, Math.PI, Math.PI * 2), fill: 'none', stroke: 'var(--chat-track)', 'stroke-width': '10', 'stroke-linecap': 'round' }));
    svg.append(svgNode('path', { d: arcPath(cx, cy, radius, Math.PI, Math.PI + Math.PI * ratio), fill: 'none', stroke: 'var(--viz-1, var(--chat-plot))', 'stroke-width': '10', 'stroke-linecap': 'round' }));
  }
  const angle = Math.PI + Math.PI * ratio;
  const needle = svgNode('line', {
    x1: cx, y1: cy,
    x2: round(cx + (radius - 17) * Math.cos(angle)),
    y2: round(cy + (radius - 17) * Math.sin(angle)),
    stroke: 'var(--chat-ink, currentColor)', 'stroke-width': '2.5', 'stroke-linecap': 'round'
  });
  svg.append(needle, svgNode('circle', { cx, cy, r: '4', fill: 'var(--chat-ink, currentColor)' }));
  const valueLabel = svgNode('text', { x: cx, y: '84', 'text-anchor': 'middle', class: 'compose-axis-label', 'font-size': '18', 'font-weight': '700' });
  valueLabel.textContent = formatNumber(value, component);
  svg.append(valueLabel);
  wrap.append(svg);
  if (target !== null) wrap.append(node('p', 'compose-note', `Target ${formatNumber(target, component)}`));
  else wrap.append(node('p', 'compose-note', 'No target set — the dial shows the value on its own scale.'));
  return finish(attachFootnote(wrap, component), target === null ? 'partial' : 'ready', animate);
}

export function drawBullet(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = valueField(component);
  const label = typeof component.labelField === 'string' ? component.labelField : '';
  if (!field) return emptyView(component, 'No value field chosen.', animate);
  let items = [];
  if (label) {
    for (const row of safe) {
      const value = numericValue(row[field]);
      if (value === null) continue;
      items.push({ label: String(row[label] ?? ''), value, target: targetOf(component, row), previous: typeof component.previousField === 'string' ? numericValue(row[component.previousField]) : null, row });
    }
  } else {
    const value = aggregate(safe, field, 'latest');
    if (value !== null) items.push({ label: textOf(component, 'title') || 'Actual', value, target: targetOf(component, safe.at(-1)), previous: typeof component.previousField === 'string' ? numericValue(safe.at(-1)?.[component.previousField]) : null, row: safe.at(-1) });
  }
  if (!items.length) return emptyView(component, 'No recorded values in this period.', animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'none');
  if (sort === 'value-desc') items.sort((left, right) => right.value - left.value);
  else if (sort === 'value-asc') items.sort((left, right) => left.value - right.value);
  else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  const limit = resolveLimit(options.limit, 12);
  items = items.slice(0, limit);
  const max = Math.max(1, ...items.flatMap(item => [Math.abs(item.value), Math.abs(item.target ?? 0), Math.abs(item.previous ?? 0)]));
  const wrap = node('div');
  const zones = optionChoice(options, 'zones', ['none', 'low-mid-high', 'under-over'], 'none');
  for (const item of items) {
    const line = node('div');
    paint(line, { display: 'grid', 'grid-template-columns': label ? '7rem 1fr auto' : '1fr auto', gap: '0.5rem', 'align-items': 'center', 'margin-bottom': '0.4rem' });
    if (label) line.append(node('span', '', item.label));
    const track = barTrack();
    if (zones === 'under-over') paint(track, { background: 'color-mix(in srgb, var(--chat-good) 18%, var(--chat-track))' });
    else if (zones === 'low-mid-high') paint(track, { background: 'color-mix(in srgb, var(--chat-warn) 18%, var(--chat-track))' });
    track.append(fillBar(Math.abs(item.value) / max, item.value < 0 ? 'var(--chat-danger)' : 'var(--viz-1, var(--chat-plot))'));
    if (item.target !== null && item.target > 0) track.append(targetTick(item.target / max, `Target ${formatNumber(item.target, component)}`));
    line.append(track, node('span', '', formatNumber(item.value, component)));
    wrap.append(line);
  }
  const missing = items.some(item => item.target === null);
  if (missing) wrap.append(node('p', 'compose-note', 'A target is missing for some rows — shown as a gap, not zero.'));
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawPace(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = valueField(component);
  if (!field) return emptyView(component, 'No value field chosen.', animate);
  const values = safe.map(row => numericValue(row[field]));
  const running = runningTotal(values);
  const present = running.map((value, index) => ({ index, value })).filter(entry => entry.value !== null);
  if (!present.length) return emptyView(component, 'No recorded values in this period.', animate);
  const target = targetOf(component, safe.at(-1));
  const span = domain(present.map(entry => entry.value), { zero: true, extra: target === null ? [] : [target] });
  const wrap = node('div', 'compose-trend');
  const width = 540;
  const height = 180;
  const left = 44;
  const right = 12;
  const top = 14;
  const bottom = 28;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const svg = chartSvg(width, height, component.title || 'Pace');
  appendYAxis(svg, { span, top, inner: innerH, left, plotRight: width - right, hidden: options.yAxis === 'hidden', grid: optionChoice(options, 'grid', ['none', 'horizontal', 'both'], 'horizontal') });
  if (target !== null) {
    const targetLine = svgNode('line', {
      x1: left, y1: round(yAt(0, span, top, innerH)),
      x2: width - right, y2: round(yAt(target, span, top, innerH)),
      stroke: 'var(--chat-muted, var(--chat-plot))', 'stroke-width': '1.5', 'stroke-dasharray': '6 5'
    });
    titled(targetLine, `Target ${formatNumber(target, component)}`);
    svg.append(targetLine);
  }
  for (const run of lineRuns(running, 'gap')) {
    if (!run.length) continue;
    const path = run.map((index, position) => {
      const x = xAt(index, running.length, left, innerW);
      const y = yAt(running[index], span, top, innerH);
      return `${position === 0 ? 'M' : 'L'} ${round(x)} ${round(y)}`;
    }).join(' ');
    const line = svgNode('path', { d: path, fill: 'none', stroke: 'var(--viz-1, var(--chat-plot))', 'stroke-width': '2.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    titled(line, 'Running total');
    svg.append(line);
  }
  appendXLabels(svg, safe.map(row => row[component.xField] ?? ''), {
    positions: safe.map((_, index) => xAt(index, safe.length, left, innerW)),
    y: height - 8,
    hidden: options.xAxis === 'hidden',
    maxLabels: 6
  });
  wrap.append(svg, node('p', 'compose-note', target === null ? 'No target set — the line shows the running total only.' : `Target ${formatNumber(target, component)}. The dashed line runs from zero to the target.`));
  return finish(attachFootnote(wrap, component), target === null ? 'partial' : 'ready', animate);
}

export function drawSteps(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = valueField(component);
  const value = field ? aggregate(safe, field, 'latest') : null;
  const milestones = numberList(component.milestones);
  const labels = Array.isArray(component.labels) ? component.labels : [];
  if (value === null) return emptyView(component, 'No recorded value yet — this is missing, not zero.', animate);
  const points = [...milestones, value];
  const min = Math.min(0, ...points);
  const max = Math.max(...points, 1);
  const span = max - min || 1;
  const wrap = node('div');
  const track = node('div');
  paint(track, { position: 'relative', height: '1.8rem', margin: '0.7rem 0 1.6rem' });
  const rail = node('div');
  paint(rail, { position: 'absolute', left: '0', right: '0', top: '0.65rem', height: '2px', background: 'var(--chat-track)' });
  track.append(rail);
  milestones.forEach((milestone, index) => {
    const dot = node('span');
    paint(dot, { position: 'absolute', left: `calc(${((milestone - min) / span) * 100}% - 0.3rem)`, top: '0.25rem', width: '0.6rem', height: '0.6rem', 'border-radius': '999px', background: 'var(--chat-muted, var(--chat-plot))' });
    dot.title = `${labels[index] ?? `Milestone ${index + 1}`}: ${formatNumber(milestone, component)}`;
    track.append(dot);
    const caption = node('span', 'compose-note', String(labels[index] ?? formatNumber(milestone, component)));
    paint(caption, { position: 'absolute', left: `${((milestone - min) / span) * 100}%`, top: '1rem', transform: 'translateX(-50%)', 'white-space': 'nowrap' });
    track.append(caption);
  });
  const marker = node('span');
  paint(marker, { position: 'absolute', left: `calc(${((value - min) / span) * 100}% - 0.35rem)`, top: '0.1rem', width: '0.7rem', height: '0.7rem', 'border-radius': '999px', background: 'var(--viz-1, var(--chat-plot))', border: '2px solid var(--chat-card, #fff)' });
  marker.title = `Now ${formatNumber(value, component)}`;
  track.append(marker);
  wrap.append(track, node('p', 'compose-note', `Now ${formatNumber(value, component)}${milestones.length ? ` · ${milestones.length} milestone${milestones.length === 1 ? '' : 's'}` : ''}`));
  return finish(attachFootnote(wrap, component), milestones.length ? 'ready' : 'partial', animate);
}

export function drawChecklist(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const label = typeof component.labelField === 'string' ? component.labelField : '';
  const doneField = typeof component.doneField === 'string' ? component.doneField : '';
  if (!label || !doneField) return emptyView(component, 'A label and a done field are needed.', animate);
  const limit = resolveLimit(options.limit, safe.length);
  const entries = safe.slice(0, limit).filter(row => String(row[label] ?? '').trim());
  if (!entries.length) return emptyView(component, 'Nothing on this list yet.', animate);
  const done = entries.filter(row => row[doneField] === true).length;
  const wrap = node('div');
  const list = node('ul', 'compose-checklist');
  paint(list, { 'list-style': 'none', margin: '0', padding: '0' });
  for (const row of entries) {
    const item = node('li');
    paint(item, { display: 'flex', 'align-items': 'center', gap: '0.45rem', padding: '0.18rem 0' });
    const tick = node('span', '');
    paint(tick, {
      display: 'inline-flex', 'align-items': 'center', 'justify-content': 'center',
      width: '1rem', height: '1rem', 'border-radius': '999px',
      background: row[doneField] === true ? 'var(--chat-good)' : 'transparent',
      border: row[doneField] === true ? '0' : '1.5px solid var(--chat-muted, var(--chat-plot))'
    });
    if (row[doneField] === true) {
      const check = iconSvg('check');
      if (check) {
        paint(check, { width: '0.75rem', height: '0.75rem', color: 'var(--chat-on-fill, #fff)' });
        tick.append(check);
      }
    }
    item.append(tick, node('span', '', String(row[label])));
    if (row[doneField] === true) paint(item, { color: 'var(--chat-muted)' });
    list.append(item);
  }
  wrap.append(list, node('p', 'compose-note', `${done} of ${entries.length} done`));
  const partial = safe.length > entries.length || entries.some(row => typeof row[doneField] !== 'boolean');
  return finish(attachFootnote(wrap, component), partial ? 'partial' : 'ready', animate);
}

export function drawWaffle(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = valueField(component);
  const value = field ? aggregate(safe, field, 'latest') : null;
  if (value === null) return emptyView(component, 'No recorded value yet — this is missing, not zero.', animate);
  const target = targetOf(component, safe.at(-1));
  let share = null;
  if (target !== null && target > 0) share = Math.max(0, Math.min(1, value / target));
  else if (value >= 0 && value <= 100) share = value / 100;
  const cells = Number(optionChoice(options, 'cells', ['10', '20', '50', '100'], '100'));
  const filled = share === null ? 0 : Math.round(share * cells);
  const iconName = typeof options.cellIcon === 'string' ? options.cellIcon : '';
  const wrap = node('div');
  const grid = node('div');
  paint(grid, { display: 'grid', 'grid-template-columns': `repeat(${cells <= 10 ? 10 : 10}, minmax(0, 1fr))`, gap: '0.2rem', 'max-width': '18rem' });
  for (let index = 0; index < cells; index += 1) {
    const cell = node('span', '');
    paint(cell, {
      display: 'inline-flex', 'align-items': 'center', 'justify-content': 'center',
      width: '100%', 'aspect-ratio': '1', 'border-radius': '0.15rem',
      background: index < filled ? 'var(--viz-1, var(--chat-plot))' : 'var(--chat-track)'
    });
    if (iconName) {
      const icon = iconSvg(iconName);
      if (icon) {
        paint(icon, { width: '0.8rem', height: '0.8rem', color: index < filled ? 'var(--chat-on-fill, #fff)' : 'var(--chat-muted)' });
        cell.append(icon);
      }
    }
    grid.append(cell);
  }
  wrap.append(grid);
  const caption = typeof component.labelField === 'string' ? textOf(safe.at(-1) ?? {}, component.labelField) : '';
  if (caption) wrap.append(node('p', 'compose-note', caption));
  if (share === null) wrap.append(node('p', 'compose-note', 'No target set — the grid cannot show a share.'));
  else wrap.append(node('p', 'compose-note', `${percentText(share)} of ${target === null ? 100 : formatNumber(target, component)} · ${filled} of ${cells} cells`));
  return finish(attachFootnote(wrap, component), share === null ? 'partial' : 'ready', animate);
}
