/** Share pictures: a donut, one segmented bar, a treemap, and a funnel. */

import { finish, node, paint, svgNode, titled } from './dom.js';
import { legend, round } from './frame.js';
import { seriesColour } from './scale.js';
import { attachFootnote, emptyView, safeRows, textOf } from './common.js';
import { formatNumber, percentText, shareItems, treemapLayout } from './pure.js';
import { numericValue, optionChoice, resolveLimit } from './stats.js';

function swatch(index) {
  return seriesColour(index);
}

function donutPath(cx, cy, outer, inner, start, end) {
  const outerStart = { x: cx + outer * Math.cos(start), y: cy + outer * Math.sin(start) };
  const outerEnd = { x: cx + outer * Math.cos(end), y: cy + outer * Math.sin(end) };
  const innerEnd = { x: cx + inner * Math.cos(end), y: cy + inner * Math.sin(end) };
  const innerStart = { x: cx + inner * Math.cos(start), y: cy + inner * Math.sin(start) };
  const large = end - start > Math.PI ? 1 : 0;
  return [
    `M ${round(outerStart.x)} ${round(outerStart.y)}`,
    `A ${outer} ${outer} 0 ${large} 1 ${round(outerEnd.x)} ${round(outerEnd.y)}`,
    `L ${round(innerEnd.x)} ${round(innerEnd.y)}`,
    `A ${inner} ${inner} 0 ${large} 0 ${round(innerStart.x)} ${round(innerStart.y)}`,
    'Z'
  ].join(' ');
}

function centreText(component, items, total) {
  const mode = optionChoice(component.options ?? {}, 'centre', ['none', 'total', 'top-share', 'value', 'percent', 'remaining'], 'none');
  if (mode === 'none' || !items.length) return null;
  const top = items[0];
  if (mode === 'total') return { value: formatNumber(total, component), note: 'total' };
  if (mode === 'top-share') return { value: percentText(top.share), note: top.label };
  if (mode === 'value') return { value: formatNumber(top.value, component), note: top.label };
  if (mode === 'percent') return { value: percentText(total ? top.value / total : null), note: 'of total' };
  return { value: formatNumber(total - top.value, component), note: `besides ${top.label}` };
}

export function drawDonut(component, rows, _meta = {}) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const share = shareItems(rows, component, { limitDefault: 8, defaultSort: 'value-desc' });
  if (!share.items.length) return emptyView(component, 'No recorded shares in this period.', animate);
  const holeMode = optionChoice(options, 'hole', ['none', 'small', 'large'], 'large');
  const width = 240;
  const height = 240;
  const cx = 120;
  const cy = 120;
  const outer = 96;
  const inner = holeMode === 'none' ? 0 : holeMode === 'small' ? outer * 0.45 : outer * 0.64;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Shares' });
  const centre = centreText(component, share.items, share.total);
  const centreValNode = centre ? svgNode('text', { x: cx, y: cy + 2, 'text-anchor': 'middle', 'font-size': '20', 'font-weight': '700', fill: 'var(--chat-ink, currentColor)' }) : null;
  const centreCapNode = centre ? svgNode('text', { x: cx, y: cy + 20, 'text-anchor': 'middle', class: 'compose-axis-label' }) : null;
  const resetCentre = () => {
    if (!centreValNode || !centreCapNode || !centre) return;
    centreValNode.textContent = centre.value;
    centreCapNode.textContent = centre.note;
  };
  resetCentre();
  const bindSlice = (slice, item) => {
    titled(slice, `${item.label}: ${formatNumber(item.value, component)} (${percentText(item.share)})`);
    slice.style.setProperty('transition', 'opacity 0.15s ease');
    slice.addEventListener('pointerenter', () => {
      if (centreValNode && centreCapNode) {
        centreValNode.textContent = percentText(item.share);
        centreCapNode.textContent = `${item.label} · ${formatNumber(item.value, component)}`;
      }
    });
  };
  svg.addEventListener('pointerleave', resetCentre);
  if (share.items.length === 1) {
    const item = share.items[0];
    const ring = svgNode('circle', { cx, cy, r: (outer + inner) / 2, fill: 'none', stroke: swatch(0), 'stroke-width': String(outer - inner) });
    bindSlice(ring, item);
    svg.append(ring);
  } else if (holeMode === 'none' && share.items.length > 1) {
    let start = -Math.PI / 2;
    share.items.forEach((item, index) => {
      const end = start + (item.share ?? 0) * Math.PI * 2;
      const slice = svgNode('path', {
        d: `M ${cx} ${cy} L ${round(cx + outer * Math.cos(start))} ${round(cy + outer * Math.sin(start))} A ${outer} ${outer} 0 ${end - start > Math.PI ? 1 : 0} 1 ${round(cx + outer * Math.cos(end))} ${round(cy + outer * Math.sin(end))} Z`,
        fill: swatch(index),
        stroke: 'var(--chat-card, var(--surface, #ffffff))',
        'stroke-width': '2',
        'stroke-linejoin': 'round'
      });
      bindSlice(slice, item);
      svg.append(slice);
      start = end;
    });
  } else {
    let start = -Math.PI / 2;
    share.items.forEach((item, index) => {
      const end = start + (item.share ?? 0) * Math.PI * 2;
      const slice = svgNode('path', {
        d: donutPath(cx, cy, outer, inner, start, end),
        fill: swatch(index),
        stroke: 'var(--chat-card, var(--surface, #ffffff))',
        'stroke-width': '2',
        'stroke-linejoin': 'round'
      });
      bindSlice(slice, item);
      svg.append(slice);
      start = end;
    });
  }
  if (centreValNode && centreCapNode) svg.append(centreValNode, centreCapNode);
  const wrap = node('div');
  const legendMode = optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none');
  const key = legend(share.items.map((item, index) => ({ name: `${item.label} ${percentText(item.share)}`, colour: swatch(index) })));
  if (legendMode === 'right') {
    paint(wrap, { display: 'flex', 'align-items': 'center', gap: '1rem', 'flex-wrap': 'wrap' });
    wrap.append(svg);
    if (key) wrap.append(key);
  } else {
    if (legendMode === 'top' && key) wrap.append(key);
    wrap.append(svg);
    if (legendMode === 'inline' && key) wrap.append(key);
  }
  const labels = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  if (labels === 'all') {
    wrap.append(node('p', 'compose-note', share.items.map(item => `${item.label} ${formatNumber(item.value, component)}`).join(' · ')));
  }
  return finish(attachFootnote(wrap, component), share.missing ? 'partial' : 'ready', animate);
}

export function drawSegmented(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const share = shareItems(rows, component, { limitDefault: 8, defaultSort: 'value-desc' });
  if (!share.items.length) return emptyView(component, 'No recorded shares in this period.', animate);
  const wrap = node('div');
  const bar = node('div', 'compose-segmented');
  paint(bar, { display: 'flex', width: '100%', height: '1.4rem', 'border-radius': '0.45rem', overflow: 'hidden', background: 'var(--chat-track)' });
  const labels = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  share.items.forEach((item, index) => {
    if (!(item.share > 0)) return;
    const segment = node('div', '');
    paint(segment, { width: `${item.share * 100}%`, background: swatch(index), display: 'flex', 'align-items': 'center', 'justify-content': 'center', 'font-size': '0.65rem', color: 'var(--chat-on-fill, #fff)', overflow: 'hidden' });
    const label = `${item.label}: ${formatNumber(item.value, component)} (${percentText(item.share)})`;
    segment.title = label;
    segment.setAttribute('role', 'img');
    segment.setAttribute('aria-label', label);
    if (labels === 'all' && item.share > 0.12) segment.textContent = percentText(item.share);
    bar.append(segment);
  });
  wrap.append(bar);
  const key = legend(share.items.map((item, index) => ({ name: `${item.label} ${formatNumber(item.value, component)}`, colour: swatch(index) })));
  if (key) wrap.append(key);
  return finish(attachFootnote(wrap, component), share.missing ? 'partial' : 'ready', animate);
}

export function drawTreemap(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const share = shareItems(rows, component, { limitDefault: 12, defaultSort: 'value-desc' });
  if (!share.items.length) return emptyView(component, 'No recorded values in this period.', animate);
  const parentField = typeof component.parentField === 'string' ? component.parentField : '';
  const items = share.items.map(item => ({
    label: item.label,
    value: item.value,
    share: item.share,
    group: parentField ? String(item.row[parentField] ?? '') : ''
  }));
  const width = 540;
  const height = 230;
  const rects = treemapLayout(items, width, height);
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Treemap' });
  const labels = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'all');
  rects.forEach((rect, index) => {
    const pad = 2;
    const w = Math.max(0, rect.width - pad);
    const h = Math.max(0, rect.height - pad);
    if (w < 1 || h < 1) return;
    const block = svgNode('rect', { x: round(rect.x + pad / 2), y: round(rect.y + pad / 2), width: round(w), height: round(h), rx: '3', fill: swatch(index) });
    const label = `${rect.label}: ${formatNumber(rect.value, component)} (${percentText(rect.share)})`;
    titled(block, label);
    svg.append(block);
    const showLabel = labels === 'all'
      || (labels === 'last' && index === rects.length - 1)
      || (labels === 'extremes' && (index === 0 || index === rects.length - 1));
    if (showLabel && w > 46 && h > 24) {
      const text = svgNode('text', { x: round(rect.x + 6), y: round(rect.y + 16), 'font-size': '10', fill: 'var(--chat-on-fill, #fff)' });
      text.textContent = rect.label;
      const value = svgNode('text', { x: round(rect.x + 6), y: round(rect.y + 28), 'font-size': '9', fill: 'var(--chat-on-fill, #fff)', opacity: '.85' });
      value.textContent = formatNumber(rect.value, component);
      svg.append(text, value);
    }
  });
  const wrap = node('div');
  wrap.append(svg);
  if (optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') !== 'none') {
    const key = legend(share.items.map((item, index) => ({ name: item.label, colour: swatch(index) })));
    if (key) wrap.append(key);
  }
  return finish(attachFootnote(wrap, component), share.missing ? 'partial' : 'ready', animate);
}

export function drawFunnel(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const labelField = typeof component.labelField === 'string' ? component.labelField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  if (!labelField || !valueField) return emptyView(component, 'A label and a value are needed.', animate);
  const items = [];
  for (const row of safe) {
    const value = numericValue(row[valueField]);
    if (value === null) continue;
    items.push({ label: String(row[labelField] ?? ''), value });
  }
  if (!items.length) return emptyView(component, 'No stages in this period.', animate);
  const max = Math.max(1, ...items.map(item => item.value));
  const wrap = node('div');
  const labels = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  items.forEach((item, index) => {
    const stage = node('div');
    paint(stage, { display: 'flex', 'flex-direction': 'column', 'align-items': 'center', gap: '0.1rem', 'margin-bottom': '0.2rem' });
    const bar = node('div');
    paint(bar, { width: `${Math.max(6, (item.value / max) * 100)}%`, height: '2rem', 'border-radius': '0.4rem', background: swatch(index % 8), display: 'flex', 'align-items': 'center', 'justify-content': 'center', color: 'var(--chat-on-fill, #fff)', 'font-size': '0.72rem', overflow: 'hidden' });
    if (labels === 'all' || labels === 'last' && index === items.length - 1) bar.textContent = formatNumber(item.value, component);
    bar.title = `${item.label}: ${formatNumber(item.value, component)}`;
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', bar.title);
    stage.append(bar, node('span', 'compose-note', item.label));
    wrap.append(stage);
    if (index < items.length - 1) {
      const next = items[index + 1];
      const drop = item.value > 0 ? (item.value - next.value) / item.value : null;
      if (drop !== null) wrap.append(node('p', 'compose-note', drop >= 0 ? `−${percentText(drop)} to ${next.label}` : `+${percentText(Math.abs(drop))} to ${next.label}`));
    }
  });
  return finish(attachFootnote(wrap, component), items.length < safe.length ? 'partial' : 'ready', animate);
}

function sunburstCentre(component, groups, total) {
  const mode = optionChoice(component.options ?? {}, 'centre', ['none', 'total', 'top-share', 'value', 'percent', 'remaining'], 'none');
  if (mode === 'none' || !groups.length) return null;
  const top = [...groups].sort((left, right) => right.total - left.total)[0];
  if (mode === 'total') return { value: formatNumber(total, component), note: 'total' };
  if (mode === 'top-share') return { value: percentText(top.total / total), note: top.name };
  if (mode === 'value') return { value: formatNumber(top.total, component), note: top.name };
  if (mode === 'percent') return { value: percentText(total ? top.total / total : null), note: 'of total' };
  return { value: formatNumber(total - top.total, component), note: `besides ${top.name}` };
}

export function drawSunburst(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const labelField = typeof component.labelField === 'string' ? component.labelField : '';
  const parentField = typeof component.parentField === 'string' ? component.parentField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  if (!labelField || !valueField) return emptyView(component, 'A label and a value are needed.', animate);
  const groups = new Map();
  let missing = 0;
  for (const row of safe) {
    const value = numericValue(row[valueField]);
    if (value === null || value <= 0) {
      missing += 1;
      continue;
    }
    const name = parentField ? String(row[parentField] ?? '') : '';
    if (!groups.has(name)) groups.set(name, { name, total: 0, children: [] });
    const group = groups.get(name);
    group.total += value;
    group.children.push({ label: String(row[labelField] ?? ''), value });
  }
  const entries = [...groups.values()].filter(group => group.total > 0);
  if (!entries.length) return emptyView(component, 'No recorded shares in this period.', animate);
  const total = entries.reduce((sum, group) => sum + group.total, 0);
  if (!(total > 0)) return emptyView(component, 'No recorded shares in this period.', animate);
  const width = 240;
  const height = 240;
  const cx = 120;
  const cy = 120;
  const inner = 44;
  const middle = 72;
  const outer = 100;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Shares in two rings' });
  const labelMode = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  let groupStart = -Math.PI / 2;
  entries.forEach((group, groupIndex) => {
    const groupShare = group.total / total;
    const groupEnd = groupStart + Math.min(groupShare * Math.PI * 2, Math.PI * 2 - 0.0001);
    const innerSlice = svgNode('path', { d: donutPath(cx, cy, middle, inner, groupStart, groupEnd), fill: seriesColour(groupIndex) });
    titled(innerSlice, `${group.name || 'Group'}: ${formatNumber(group.total, component)} (${percentText(groupShare)})`);
    svg.append(innerSlice);
    const showLabel = labelMode === 'all'
      || (labelMode === 'last' && groupIndex === entries.length - 1)
      || (labelMode === 'extremes' && (groupIndex === 0 || groupIndex === entries.length - 1));
    if (showLabel && group.name) {
      const angle = (groupStart + groupEnd) / 2;
      const radius = (inner + middle) / 2;
      const text = svgNode('text', {
        x: round(cx + radius * Math.cos(angle)),
        y: round(cy + radius * Math.sin(angle) + 3),
        'text-anchor': 'middle',
        'font-size': '8',
        fill: 'var(--chat-on-fill, #fff)'
      });
      text.textContent = group.name;
      svg.append(text);
    }
    let childStart = groupStart;
    group.children.forEach(child => {
      const childShare = child.value / total;
      const childEnd = childStart + Math.min(childShare * Math.PI * 2, Math.PI * 2 - 0.0001);
      const slice = svgNode('path', { d: donutPath(cx, cy, outer, middle, childStart, childEnd), fill: seriesColour(groupIndex), 'fill-opacity': '0.62' });
      titled(slice, `${group.name || 'Group'} · ${child.label}: ${formatNumber(child.value, component)} (${percentText(childShare)})`);
      svg.append(slice);
      childStart = childEnd;
    });
    groupStart = groupEnd;
  });
  const centre = sunburstCentre(component, entries, total);
  if (centre) {
    const value = svgNode('text', { x: cx, y: cy + 2, 'text-anchor': 'middle', 'font-size': '20', 'font-weight': '700', fill: 'var(--chat-ink, currentColor)' });
    value.textContent = centre.value;
    const caption = svgNode('text', { x: cx, y: cy + 20, 'text-anchor': 'middle', class: 'compose-axis-label' });
    caption.textContent = centre.note;
    svg.append(value, caption);
  }
  const wrap = node('div');
  wrap.append(svg);
  const key = legend(entries.map((group, index) => ({ name: `${group.name || 'Group'} ${percentText(group.total / total)}`, colour: seriesColour(index) })));
  if (key) wrap.append(key);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawSankey(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const fromField = typeof component.fromField === 'string' ? component.fromField : '';
  const toField = typeof component.toField === 'string' ? component.toField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  if (!fromField || !toField || !valueField) return emptyView(component, 'A from, a to, and a value are needed.', animate);
  const leftNames = [];
  const rightNames = [];
  const flows = new Map();
  let missing = 0;
  for (const row of safe) {
    const value = numericValue(row[valueField]);
    const from = String(row[fromField] ?? '');
    const to = String(row[toField] ?? '');
    if (value === null || value <= 0 || !from || !to) {
      missing += 1;
      continue;
    }
    if (!leftNames.includes(from)) leftNames.push(from);
    if (!rightNames.includes(to)) rightNames.push(to);
    const key = `${from}\u0000${to}`;
    if (!flows.has(key)) flows.set(key, { from, to, value: 0 });
    flows.get(key).value += value;
  }
  const list = [...flows.values()];
  if (!list.length) return emptyView(component, 'No flows in this period.', animate);
  const total = list.reduce((sum, flow) => sum + flow.value, 0);
  if (!(total > 0)) return emptyView(component, 'No flows in this period.', animate);
  const leftTotals = new Map(leftNames.map(name => [name, 0]));
  const rightTotals = new Map(rightNames.map(name => [name, 0]));
  for (const flow of list) {
    leftTotals.set(flow.from, (leftTotals.get(flow.from) ?? 0) + flow.value);
    rightTotals.set(flow.to, (rightTotals.get(flow.to) ?? 0) + flow.value);
  }
  const width = 540;
  const top = 20;
  const bottom = 20;
  const height = Math.max(200, Math.max(leftNames.length, rightNames.length) * 30 + top + bottom);
  const left = 100;
  const right = width - 100;
  const nodeWidth = 12;
  const innerH = height - top - bottom;
  const gap = Math.min(8, innerH / Math.max(4, Math.max(leftNames.length, rightNames.length) * 3));
  const leftAvailable = innerH - gap * Math.max(0, leftNames.length - 1);
  const rightAvailable = innerH - gap * Math.max(0, rightNames.length - 1);
  const leftScale = Math.max(0.0001, leftAvailable / total);
  const rightScale = Math.max(0.0001, rightAvailable / total);
  const leftNodes = new Map();
  let cursor = top;
  for (const name of leftNames) {
    const heightOf = (leftTotals.get(name) ?? 0) * leftScale;
    leftNodes.set(name, { y: cursor, height: heightOf });
    cursor += heightOf + gap;
  }
  const rightNodes = new Map();
  cursor = top;
  for (const name of rightNames) {
    const heightOf = (rightTotals.get(name) ?? 0) * rightScale;
    rightNodes.set(name, { y: cursor, height: heightOf });
    cursor += heightOf + gap;
  }
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Flows' });
  const leftOffsets = new Map(leftNames.map(name => [name, leftNodes.get(name).y]));
  const rightOffsets = new Map(rightNames.map(name => [name, rightNodes.get(name).y]));
  const ordered = [...list].sort((leftFlow, rightFlow) => {
    const leftDelta = leftNames.indexOf(leftFlow.from) - leftNames.indexOf(rightFlow.from);
    if (leftDelta) return leftDelta;
    return rightNames.indexOf(leftFlow.to) - rightNames.indexOf(rightFlow.to);
  });
  for (const flow of ordered) {
    const sy = leftOffsets.get(flow.from);
    const ey = rightOffsets.get(flow.to);
    const thicknessLeft = flow.value * leftScale;
    const thicknessRight = flow.value * rightScale;
    const x1 = left + nodeWidth;
    const x2 = right;
    const mid = (x1 + x2) / 2;
    const path = svgNode('path', {
      d: `M ${round(x1)} ${round(sy)} C ${round(mid)} ${round(sy)}, ${round(mid)} ${round(ey)}, ${round(x2)} ${round(ey)} L ${round(x2)} ${round(ey + thicknessRight)} C ${round(mid)} ${round(ey + thicknessRight)}, ${round(mid)} ${round(sy + thicknessLeft)}, ${round(x1)} ${round(sy + thicknessLeft)} Z`,
      fill: seriesColour(leftNames.indexOf(flow.from)),
      'fill-opacity': '0.34',
      stroke: 'none'
    });
    titled(path, `${flow.from} → ${flow.to}: ${formatNumber(flow.value, component)}`);
    svg.append(path);
    leftOffsets.set(flow.from, sy + thicknessLeft);
    rightOffsets.set(flow.to, ey + thicknessRight);
  }
  const labelMode = optionChoice(options, 'labels', ['none', 'last', 'extremes', 'all'], 'none');
  leftNames.forEach((name, index) => {
    const node = leftNodes.get(name);
    const rect = svgNode('rect', { x: left, y: round(node.y), width: nodeWidth, height: round(Math.max(1, node.height)), rx: '2', fill: seriesColour(index) });
    titled(rect, `${name}: ${formatNumber(leftTotals.get(name) ?? 0, component)}`);
    svg.append(rect);
    const text = svgNode('text', { x: left - 6, y: round(node.y + node.height / 2 + 4), 'text-anchor': 'end', class: 'compose-axis-label' });
    text.textContent = labelMode === 'all' ? `${name} ${formatNumber(leftTotals.get(name) ?? 0, component)}` : name;
    svg.append(text);
  });
  rightNames.forEach((name, index) => {
    const node = rightNodes.get(name);
    const rect = svgNode('rect', { x: right, y: round(node.y), width: nodeWidth, height: round(Math.max(1, node.height)), rx: '2', fill: seriesColour(index) });
    titled(rect, `${name}: ${formatNumber(rightTotals.get(name) ?? 0, component)}`);
    svg.append(rect);
    const text = svgNode('text', { x: right + nodeWidth + 6, y: round(node.y + node.height / 2 + 4), class: 'compose-axis-label' });
    text.textContent = labelMode === 'all' ? `${name} ${formatNumber(rightTotals.get(name) ?? 0, component)}` : name;
    svg.append(text);
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function shareRows(component, rows) {
  return shareItems(rows, component, { limitDefault: 8, defaultSort: 'value-desc' });
}

export function funnelStages(rows, labelField, valueField) {
  return safeRows(rows).map(row => ({ label: String(row[labelField] ?? ''), value: numericValue(row[valueField]) })).filter(item => item.value !== null);
}

export function treemapRects(rows, component) {
  const share = shareItems(rows, component, { limitDefault: 12, defaultSort: 'value-desc' });
  const parentField = typeof component.parentField === 'string' ? component.parentField : '';
  return treemapLayout(share.items.map(item => ({ label: item.label, value: item.value, share: item.share, group: parentField ? String(item.row[parentField] ?? '') : '' })), 540, 230);
}

export function shareLabel(component, item) {
  return textOf(component, 'subtitle') || item?.label || '';
}

export function remainder(items, total) {
  return total === null ? null : items.reduce((sum, item) => sum + (item.value ?? 0), 0) - total;
}

export function stageLimit(component, fallback) {
  return resolveLimit(component?.options?.limit, fallback);
}
