/** A whole year as small squares, one column per week. */

import { finish, node, paint } from './dom.js';
import { shortPeriod } from './format.js';
import { attachFootnote, emptyView, safeRows } from './common.js';
import { formatNumber, yearCells } from './pure.js';
import { numericValue, optionChoice } from './stats.js';

function shadeOf(value, values, scale, target) {
  if (value === null) return null;
  const present = values.filter(item => item !== null);
  if (!present.length) return null;
  const min = Math.min(...present);
  const max = Number.isFinite(target) && target > 0 ? target : Math.max(...present);
  if (scale === 'binary') return value ? 'var(--viz-1, var(--chat-plot))' : null;
  if (scale === 'diverging') {
    const edge = Math.max(Math.abs(min), Math.abs(max), 1);
    const strength = Math.max(12, Math.round((Math.abs(value) / edge) * 80));
    return value < 0
      ? `color-mix(in srgb, var(--chat-danger) ${strength}%, transparent)`
      : `color-mix(in srgb, var(--viz-1, var(--chat-plot)) ${strength}%, transparent)`;
  }
  const span = max - min;
  let ratio = span > 0 ? (value - min) / span : 0.65;
  if (scale === 'steps') ratio = ratio < 0.25 ? 0.15 : ratio < 0.5 ? 0.4 : ratio < 0.75 ? 0.65 : 0.9;
  const strength = Math.round(14 + Math.max(0, Math.min(1, ratio)) * 76);
  return `color-mix(in srgb, var(--viz-1, var(--chat-plot)) ${strength}%, transparent)`;
}

export function drawYearGrid(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : 'localDate';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  if (!yField) return emptyView(component, 'No value field chosen.', animate);
  const scale = optionChoice(options, 'scale', ['sequential', 'diverging', 'binary', 'steps'], 'sequential');
  const weekStart = optionChoice(options, 'weekStart', ['monday', 'sunday'], 'monday');
  const year = yearCells(safe, { xField, yField, weekStart, days: 366 });
  const values = year.cells.filter(cell => cell.present).map(cell => cell.value);
  if (!values.length) return emptyView(component, 'No recorded days in this year.', animate);
  const target = Number(component.target);
  const wrap = node('div');
  const grid = node('div', 'compose-year-grid');
  paint(grid, {
    display: 'grid',
    'grid-template-rows': 'repeat(7, minmax(0, 1fr))',
    'grid-auto-flow': 'column',
    'grid-auto-columns': 'minmax(0, 1fr)',
    gap: '2px',
    'max-width': '100%'
  });
  const labelMode = optionChoice(options, 'cellLabel', ['none', 'value', 'day'], 'none');
  year.cells.forEach(cell => {
    const square = node('span', '');
    const background = cell.present ? shadeOf(cell.value, values, scale, target) : null;
    paint(square, {
      'aspect-ratio': '1',
      'border-radius': '2px',
      background: background || 'var(--chat-track)',
      display: 'flex',
      'align-items': 'center',
      'justify-content': 'center',
      'font-size': '0.4rem',
      overflow: 'hidden',
      color: 'var(--chat-on-fill, #fff)'
    });
    if (cell.present && !background) paint(square, { background: 'var(--chat-track)' });
    if (cell.present && labelMode === 'value' && Number.isFinite(cell.value)) square.textContent = formatNumber(cell.value, component, 'compact');
    const when = shortPeriod(cell.date);
    square.title = cell.present ? `${when}: ${cell.value === null ? 'recorded' : formatNumber(cell.value, component)}` : `${when}: no record`;
    square.setAttribute('role', 'img');
    square.setAttribute('aria-label', square.title);
    grid.append(square);
  });
  wrap.append(grid);
  const legendMode = optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none');
  if (legendMode !== 'none') {
    const key = node('p', 'compose-note', 'Lighter is lower, darker is higher. An empty square means no record, not zero.');
    wrap.append(key);
  }
  const missing = year.cells.filter(cell => !cell.present).length;
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function yearValues(rows, xField, yField) {
  return safeRows(rows).map(row => ({
    date: String(row[xField] ?? ''),
    value: numericValue(row[yField])
  }));
}
