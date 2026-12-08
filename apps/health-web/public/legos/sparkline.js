/** A small trend with no axes. Gaps stay open. */

import { svgNode, titled } from './dom.js';
import { formatValue } from './format.js';
import { round } from './frame.js';
import { domain, xAt, yAt } from './scale.js';
import { lineRuns, numericValue } from './stats.js';
import { drawTrend } from './line.js';

export function sparkSvg(values, { bars = false, label = 'Trend', missing = 'gap' } = {}) {
  const series = (Array.isArray(values) ? values : []).map(value => numericValue(value));
  const present = series.filter(value => value !== null);
  if (!present.length) return null;
  const width = 96;
  const height = 32;
  const pad = 3;
  const span = domain(present, { zero: bars });
  const svg = svgNode('svg', {
    viewBox: `0 0 ${width} ${height}`,
    width: String(width),
    height: String(height),
    role: 'img',
    'aria-label': label,
    fill: 'none'
  });
  if (bars) {
    series.forEach((value, index) => {
      if (value === null) return;
      const slot = (width - pad * 2) / series.length;
      const x = pad + slot * index;
      const y = yAt(value, span, pad, height - pad * 2);
      const base = yAt(span.min <= 0 && span.max >= 0 ? 0 : span.min, span, pad, height - pad * 2);
      const rect = svgNode('rect', {
        x: round(x),
        y: round(Math.min(y, base)),
        width: round(Math.max(slot - 1.5, 1)),
        height: round(Math.max(Math.abs(base - y), value === 0 ? 1 : 0.8)),
        fill: 'var(--viz-1, var(--chat-plot))'
      });
      titled(rect, formatValue(value));
      svg.append(rect);
    });
    return svg;
  }
  const runs = lineRuns(series, missing === 'connect' ? 'connect' : 'gap');
  for (const run of runs) {
    if (run.length < 2) continue;
    const d = run.map((index, position) => {
      const x = xAt(index, series.length, pad, width - pad * 2);
      const y = yAt(series[index], span, pad, height - pad * 2);
      return `${position === 0 ? 'M' : 'L'} ${round(x)} ${round(y)}`;
    }).join(' ');
    const path = svgNode('path', {
      d,
      stroke: 'var(--viz-1, var(--chat-plot))',
      'stroke-width': '1.75',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    });
    titled(path, label);
    svg.append(path);
  }
  return svg;
}

export function drawSparkline(component, rows) {
  return drawTrend(component, rows, 'spark');
}
