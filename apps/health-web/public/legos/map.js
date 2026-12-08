/** Route pictures: points joined in the order they were recorded. */

import { finish, node, svgNode, titled } from './dom.js';
import { attachFootnote, emptyView, safeRows } from './common.js';
import { round } from './frame.js';
import { formatNumber } from './pure.js';
import { domain, seriesColour } from './scale.js';
import { numericValue } from './stats.js';

export function drawRoute(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  const orderField = typeof component.orderField === 'string' ? component.orderField : '';
  if (!xField || !yField || !orderField) return emptyView(component, 'Two positions and an order are needed.', animate);
  const points = [];
  let missing = 0;
  for (const row of safe) {
    const x = numericValue(row[xField]);
    const y = numericValue(row[yField]);
    if (x === null || y === null) {
      missing += 1;
      continue;
    }
    points.push({ x, y, order: row[orderField] });
  }
  if (!points.length) return emptyView(component, 'No points in this period.', animate);
  points.sort((left, right) => {
    const leftNumber = numericValue(left.order);
    const rightNumber = numericValue(right.order);
    if (leftNumber !== null && rightNumber !== null) return leftNumber - rightNumber;
    return String(left.order ?? '').localeCompare(String(right.order ?? ''));
  });
  const width = 540;
  const height = 260;
  const left = 24;
  const right = 24;
  const top = 18;
  const bottom = 24;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const xSpan = domain(points.map(point => point.x));
  const ySpan = domain(points.map(point => point.y));
  const xAt = value => left + ((value - xSpan.min) / (xSpan.max - xSpan.min || 1)) * innerW;
  const yAt = value => top + innerH - ((value - ySpan.min) / (ySpan.max - ySpan.min || 1)) * innerH;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Route' });
  if (points.length > 1) {
    const path = points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${round(xAt(point.x))} ${round(yAt(point.y))}`).join(' ');
    const line = svgNode('path', { d: path, fill: 'none', stroke: seriesColour(0), 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    titled(line, 'Route');
    svg.append(line);
  }
  points.forEach((point, index) => {
    const last = index === points.length - 1;
    const first = index === 0;
    const marker = svgNode('circle', {
      cx: round(xAt(point.x)),
      cy: round(yAt(point.y)),
      r: first || last ? '5' : '3.2',
      fill: last ? seriesColour(1) : first ? 'var(--chat-muted, var(--chat-plot))' : seriesColour(0)
    });
    const label = `${String(point.order ?? index + 1)}: ${formatNumber(point.x, component)}, ${formatNumber(point.y, component)}`;
    titled(marker, label);
    marker.setAttribute('role', 'img');
    marker.setAttribute('aria-label', label);
    svg.append(marker);
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}
