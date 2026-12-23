/** Shared axis, legend, and reference line. */

import { node, svgNode, titled } from './dom.js';
import { formatValue, shortPeriod } from './format.js';
import { pickIndexes, ticks, yAt } from './scale.js';

/**
 * The drawing box for a chart, sized from the room it will have: the screen width and how many of the
 * twelve columns the block takes. Text and dots then stay close to their natural size on every screen,
 * and a wide card does not turn into a tall one.
 */
export function chartBox(component) {
  const screen = Math.max(320, Math.min(globalThis.innerWidth || 1024, 1600));
  const phone = screen < 761;
  const span = Math.min(12, Math.max(3, Number(component?.placement?.span) || 12));
  const room = phone ? screen - 84 : Math.min(screen - 340, 1180) * span / 12 - 40;
  const width = Math.round(Math.min(860, Math.max(300, room)));
  const heightChoice = component?.options?.height;
  const ratio = heightChoice === 'tall' ? 0.34 : heightChoice === 'short' ? 0.22 : 0.28;
  const minH = heightChoice === 'tall' ? 210 : heightChoice === 'short' ? 135 : 175;
  const maxH = heightChoice === 'tall' ? 275 : heightChoice === 'short' ? 165 : 225;
  const height = Math.round(Math.min(maxH, Math.max(minH, width * ratio)));
  return { width, height };
}

/** Keep axis text near 11px on screen whatever the card width turns out to be. */
export function fitChartText(svg, width) {
  if (typeof globalThis.ResizeObserver !== 'function') return;
  const fit = new globalThis.ResizeObserver(entries => {
    const shown = entries[0]?.contentRect?.width ?? 0;
    if (shown > 40) svg.style.setProperty('--chart-text', `${Math.min(24, Math.max(7, (11.5 * width) / shown)).toFixed(2)}px`);
  });
  fit.observe(svg);
}

export function chartSvg(width, height, label) {
  const svg = svgNode('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'compose-chart',
    role: 'group',
    'aria-label': label || 'Chart'
  });
  fitChartText(svg, width);
  return svg;
}

/** Short axis numbers: 1,469.28 becomes 1.5k, and long decimals keep at most one. */
function compactTick(value) {
  const size = Math.abs(value);
  if (size >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`;
  if (size >= 10_000) return `${Math.round(value / 1000)}k`;
  if (size >= 1000) return `${Math.round(value / 100) / 10}k`;
  if (size >= 100) return String(Math.round(value));
  return formatValue(Math.round(value * 10) / 10);
}

export function appendYAxis(svg, { span, top, inner, left, plotRight, hidden, grid }) {
  if (hidden || !span || grid === 'none') return;
  for (const value of ticks(span, 3)) {
    const y = yAt(value, span, top, inner);
    if (grid !== 'none') {
      svg.append(svgNode('line', { x1: left, y1: y, x2: plotRight, y2: y, class: 'compose-chart-guide' }));
    }
    const label = svgNode('text', { x: left - 7, y: y + 4, 'text-anchor': 'end', class: 'compose-axis-label' });
    label.textContent = compactTick(value);
    svg.append(label);
  }
}

export function appendXLabels(svg, labels, { positions, y, hidden, maxLabels = 6 }) {
  if (hidden || !positions?.length) return;
  // Fewer labels on a narrow drawing, so dates never run into each other.
  const room = svg.viewBox?.baseVal?.width || 540;
  const fits = Math.max(2, Math.min(maxLabels, Math.floor(room / 78)));
  for (const index of pickIndexes(positions.length, fits)) {
    const text = svgNode('text', {
      x: positions[index],
      y,
      'text-anchor': index === 0 ? 'start' : index === positions.length - 1 ? 'end' : 'middle',
      class: 'compose-axis-label'
    });
    text.textContent = shortPeriod(labels[index]);
    svg.append(text);
  }
}

export function appendReference(svg, { value, span, top, inner, left, plotRight, label }) {
  if (!Number.isFinite(value) || !span) return;
  const y = yAt(value, span, top, inner);
  const line = svgNode('line', {
    x1: left,
    y1: y,
    x2: plotRight,
    y2: y,
    stroke: 'var(--chat-muted, var(--chat-plot))',
    'stroke-width': '1.25',
    'stroke-dasharray': '5 4',
    'vector-effect': 'non-scaling-stroke'
  });
  titled(line, label);
  svg.append(line);
}

export function legend(entries) {
  if (!entries.length) return null;
  const key = node('div', 'compose-note');
  key.setAttribute('role', 'list');
  key.style.setProperty('display', 'flex');
  key.style.setProperty('flex-wrap', 'wrap');
  key.style.setProperty('gap', '0.35rem 0.8rem');
  for (const entry of entries) {
    const item = node('span', '');
    item.setAttribute('role', 'listitem');
    item.style.setProperty('display', 'inline-flex');
    item.style.setProperty('align-items', 'center');
    item.style.setProperty('gap', '0.35rem');
    const swatch = node('span', '');
    swatch.style.setProperty('display', 'inline-block');
    swatch.style.setProperty('width', '0.75rem');
    if (entry.dashed) {
      swatch.style.setProperty('height', '0');
      swatch.style.setProperty('border-top', `2px dashed ${entry.colour}`);
    } else {
      swatch.style.setProperty('height', '0.75rem');
      swatch.style.setProperty('border-radius', '2px');
      swatch.style.setProperty('background', entry.colour);
    }
    item.append(swatch, document.createTextNode(entry.name));
    key.append(item);
  }
  return key;
}

export function round(value) {
  return Math.round(value * 100) / 100;
}
