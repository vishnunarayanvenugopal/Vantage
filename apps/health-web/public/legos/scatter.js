/** A point for each pair of numbers. A missing axis is left out. */

import { finish, node, svgNode, titled } from './dom.js';
import { emptyCopy, formatValue } from './format.js';
import { appendXLabels, appendYAxis, chartSvg, round } from './frame.js';
import { domain, yAt } from './scale.js';
import { numericValue } from './stats.js';

const EMPTY = 'No points in this period.';

function trend(points) {
  const count = points.length;
  if (count < 2) return null;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const point of points) {
    sumX += point.x;
    sumY += point.y;
    sumXY += point.x * point.y;
    sumXX += point.x * point.x;
  }
  const denom = count * sumXX - sumX * sumX;
  if (!denom) return null;
  const slope = (count * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / count;
  return { slope, intercept };
}

export function drawScatter(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const wrap = node('div', 'compose-trend');
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  const points = safe.map(row => ({ x: numericValue(row[component.xField]), y: numericValue(row[component.yField]) })).filter(point => point.x !== null && point.y !== null);
  if (!points.length) {
    wrap.append(node('p', 'compose-empty-state', emptyCopy(component, EMPTY)));
    return finish(wrap, 'empty', animate);
  }
  const width = 540;
  const height = 188;
  const left = 42;
  const right = 14;
  const top = 16;
  const bottom = 32;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const xSpan = domain(points.map(point => point.x));
  const ySpan = domain(points.map(point => point.y));
  const svg = chartSvg(width, height, component.title || 'Scatter');
  appendYAxis(svg, { span: ySpan, top, inner: innerH, left, plotRight: width - right, hidden: options.yAxis === 'hidden', grid: options.grid === 'none' ? 'none' : 'horizontal' });
  const xs = points.map(point => point.x);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  points.forEach(point => {
    const cx = left + ((point.x - xSpan.min) / (xSpan.max - xSpan.min || 1)) * innerW;
    const cy = yAt(point.y, ySpan, top, innerH);
    const marker = svgNode('circle', { cx: round(cx), cy: round(cy), r: 5, class: 'compose-trend-point', role: 'img', 'aria-label': `${formatValue(point.x)}, ${formatValue(point.y)}` });
    titled(marker, `${formatValue(point.x)}, ${formatValue(point.y)}`);
    svg.append(marker);
  });
  if (options.trend === 'linear') {
    const line = trend(points);
    if (line) {
      const y1 = line.slope * minX + line.intercept;
      const y2 = line.slope * maxX + line.intercept;
      const path = svgNode('line', {
        x1: round(left + ((minX - xSpan.min) / (xSpan.max - xSpan.min || 1)) * innerW),
        y1: round(yAt(y1, ySpan, top, innerH)),
        x2: round(left + ((maxX - xSpan.min) / (xSpan.max - xSpan.min || 1)) * innerW),
        y2: round(yAt(y2, ySpan, top, innerH)),
        stroke: 'var(--chat-muted, var(--chat-plot))',
        'stroke-width': '1.25',
        'stroke-dasharray': '5 4'
      });
      titled(path, 'Trend');
      path.setAttribute('role', 'img');
      path.setAttribute('aria-label', 'Trend');
      svg.append(path);
    }
  }
  appendXLabels(svg, [minX, maxX].map(value => formatValue(value)), {
    positions: [left, width - right],
    y: height - 8,
    hidden: options.xAxis === 'hidden',
    maxLabels: 2
  });
  wrap.append(svg);
  const state = points.length < safe.length ? 'partial' : 'ready';
  return finish(wrap, state, animate);
}
