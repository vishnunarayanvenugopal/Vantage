/** Grid pictures: a two-way heat grid, a week by hour grid, a pivot table, and a timeline. */

import { finish, node, paint, svgNode, titled } from './dom.js';
import { shortPeriod } from './format.js';
import { hasIcon, iconSvg } from './icons.js';
import { attachFootnote, emptyView, readableField, safeRows } from './common.js';
import { coverageOf, formatNumber, parseHour, weekdayName } from './pure.js';
import { round } from './frame.js';
import { domain, seriesColour } from './scale.js';
import { numericValue, optionChoice, resolveLimit } from './stats.js';

function unique(values) {
  const list = [];
  for (const value of values) if (!list.includes(value)) list.push(value);
  return list;
}

export function gridShade(value, values, scale = 'sequential') {
  const present = values.filter(item => Number.isFinite(item));
  if (!present.length || !Number.isFinite(value)) return null;
  const min = Math.min(...present);
  const max = Math.max(...present);
  if (scale === 'binary') return value ? 'var(--viz-1, var(--chat-plot))' : null;
  if (scale === 'diverging') {
    const edge = Math.max(Math.abs(min), Math.abs(max), 1);
    const strength = Math.max(12, Math.round((Math.abs(value) / edge) * 82));
    return value < 0
      ? `color-mix(in srgb, var(--chat-danger) ${strength}%, transparent)`
      : `color-mix(in srgb, var(--viz-1, var(--chat-plot)) ${strength}%, transparent)`;
  }
  let ratio = max === min ? 0.6 : (value - min) / (max - min);
  if (scale === 'steps') ratio = ratio < 0.25 ? 0.12 : ratio < 0.5 ? 0.35 : ratio < 0.75 ? 0.6 : 0.9;
  const strength = Math.round(12 + Math.max(0, Math.min(1, ratio)) * 78);
  return `color-mix(in srgb, var(--viz-1, var(--chat-plot)) ${strength}%, transparent)`;
}

function cellText(value, component) {
  return value === null ? '—' : formatNumber(value, component);
}

export function drawHeatGrid(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const rowField = typeof component.rowField === 'string' ? component.rowField : '';
  const columnField = typeof component.columnField === 'string' ? component.columnField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  if (!rowField || !columnField || !valueField) return emptyView(component, 'Two labels and a value are needed.', animate);
  const cells = new Map();
  const rowNames = [];
  const columnNames = [];
  for (const row of safe) {
    const rowName = String(row[rowField] ?? '');
    const columnName = String(row[columnField] ?? '');
    const value = numericValue(row[valueField]);
    if (!rowName || !columnName) continue;
    if (!rowNames.includes(rowName)) rowNames.push(rowName);
    if (!columnNames.includes(columnName)) columnNames.push(columnName);
    if (value === null) continue;
    const key = `${rowName}\u0000${columnName}`;
    cells.set(key, (cells.get(key) ?? 0) + value);
  }
  if (!cells.size) return emptyView(component, 'No recorded cells in this period.', animate);
  const values = [...cells.values()];
  const scale = optionChoice(options, 'scale', ['sequential', 'diverging', 'binary', 'steps'], 'sequential');
  const cellLabel = optionChoice(options, 'cellLabel', ['none', 'value', 'day'], 'none');
  const wrap = node('div');
  const grid = node('div');
  paint(grid, {
    display: 'grid',
    'grid-template-columns': `minmax(4rem, auto) repeat(${columnNames.length}, minmax(1.6rem, 1fr))`,
    gap: '2px',
    'font-size': '0.7rem',
    'align-items': 'center'
  });
  grid.append(node('span'));
  for (const name of columnNames) grid.append(node('span', 'compose-note', name));
  for (const rowName of rowNames) {
    grid.append(node('span', 'compose-note', rowName));
    for (const columnName of columnNames) {
      const value = cells.get(`${rowName}\u0000${columnName}`) ?? null;
      const cell = node('span');
      const shade = value === null ? null : gridShade(value, values, scale);
      paint(cell, {
        display: 'flex', 'align-items': 'center', 'justify-content': 'center',
        'min-height': '1.55rem', 'border-radius': '2px',
        background: shade || 'var(--chat-track)',
        color: 'var(--chat-on-fill, #fff)',
        'font-size': '0.62rem'
      });
      cell.title = `${rowName} · ${columnName}: ${value === null ? 'no record' : formatNumber(value, component)}`;
      cell.setAttribute('role', 'img');
      cell.setAttribute('aria-label', cell.title);
      if (cellLabel === 'value' && value !== null) cell.textContent = formatNumber(value, component, 'compact');
      grid.append(cell);
    }
  }
  wrap.append(grid);
  if (optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') !== 'none') {
    wrap.append(node('p', 'compose-note', 'Darker cells are higher values. An empty cell means no record, not zero.'));
  }
  return finish(attachFootnote(wrap, component), 'partial', animate);
}

export function drawWeekHours(component, dataRows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(dataRows);
  const dayField = typeof component.dayField === 'string' ? component.dayField : '';
  const hourField = typeof component.hourField === 'string' ? component.hourField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  if (!dayField || !hourField || !valueField) return emptyView(component, 'A day, an hour, and a value are needed.', animate);
  const cells = new Map();
  const days = [];
  for (const row of safe) {
    const hour = parseHour(row[hourField]);
    if (hour === null) continue;
    const rawDay = String(row[dayField] ?? '');
    if (!rawDay) continue;
    const date = /^\d{4}-\d{2}-\d{2}/.test(rawDay) ? rawDay.slice(0, 10) : '';
    const day = date ? weekdayName(date) : rawDay;
    if (!days.includes(day)) days.push(day);
    const value = numericValue(row[valueField]);
    if (value === null) continue;
    const key = `${day}\u0000${hour}`;
    cells.set(key, (cells.get(key) ?? 0) + value);
  }
  if (!cells.size) return emptyView(component, 'No hours recorded in this period.', animate);
  const values = [...cells.values()];
  const scale = optionChoice(options, 'scale', ['sequential', 'diverging', 'binary', 'steps'], 'sequential');
  const wrap = node('div');
  const grid = node('div');
  paint(grid, { display: 'grid', 'grid-template-columns': `minmax(2.2rem, auto) repeat(24, minmax(0, 1fr))`, gap: '1px', 'align-items': 'center' });
  grid.append(node('span'));
  for (let hour = 0; hour < 24; hour += 1) {
    const label = node('span', 'compose-note', hour % 3 === 0 ? String(hour) : '');
    paint(label, { 'font-size': '0.55rem', 'text-align': 'center' });
    grid.append(label);
  }
  for (const day of days) {
    grid.append(node('span', 'compose-note', day));
    for (let hour = 0; hour < 24; hour += 1) {
      const value = cells.get(`${day}\u0000${hour}`) ?? null;
      const cell = node('span');
      paint(cell, {
        'min-height': '0.9rem', 'border-radius': '1px',
        background: value === null ? 'var(--chat-track)' : (gridShade(value, values, scale) || 'var(--chat-track)')
      });
      const label = `${day} ${String(hour).padStart(2, '0')}:00`;
      cell.title = `${label}: ${value === null ? 'no record' : formatNumber(value, component)}`;
      cell.setAttribute('role', 'img');
      cell.setAttribute('aria-label', cell.title);
      grid.append(cell);
    }
  }
  wrap.append(grid);
  if (optionChoice(options, 'legend', ['none', 'top', 'right', 'inline'], 'none') !== 'none') {
    wrap.append(node('p', 'compose-note', 'Darker cells are higher values. An empty cell means no record.'));
  }
  return finish(attachFootnote(wrap, component), 'partial', animate);
}

export function drawPivot(component, dataRows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const rowField = typeof component.rowField === 'string' ? component.rowField : '';
  const columnField = typeof component.columnField === 'string' ? component.columnField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  const rows = safeRows(dataRows);
  if (!rowField || !columnField || !valueField || !rows.length) return emptyView(component, 'No table in this period.', animate);
  const rowNames = unique(rows.map(row => String(row[rowField] ?? '')).filter(Boolean));
  const columnNames = unique(rows.map(row => String(row[columnField] ?? '')).filter(Boolean));
  const cells = new Map();
  let max = 0;
  for (const row of rows) {
    const value = numericValue(row[valueField]);
    if (value === null) continue;
    const key = `${String(row[rowField] ?? '')}\u0000${String(row[columnField] ?? '')}`;
    cells.set(key, (cells.get(key) ?? 0) + value);
    max = Math.max(max, Math.abs(value));
  }
  if (!cells.size) return emptyView(component, 'No values to pivot.', animate);
  const wrap = node('div', 'compose-table-wrap');
  const table = node('table', 'compose-table');
  const head = node('thead');
  const headRow = node('tr');
  headRow.append(node('th', '', readableField(rowField)));
  for (const column of columnNames) headRow.append(node('th', '', column));
  if (optionChoice(options, 'totals', ['none', 'sum', 'average'], 'none') !== 'none') headRow.append(node('th', '', 'Total'));
  head.append(headRow);
  table.append(head);
  const body = node('tbody');
  const totals = new Map(columnNames.map(name => [name, 0]));
  for (const rowName of rowNames) {
    const tr = node('tr');
    tr.append(node('th', '', rowName));
    let rowTotal = 0;
    for (const column of columnNames) {
      const value = cells.get(`${rowName}\u0000${column}`) ?? null;
      if (value !== null) {
        rowTotal += value;
        totals.set(column, (totals.get(column) ?? 0) + value);
      }
      const td = node('td', '', cellText(value, component));
      if (value !== null && max > 0) paint(td, { background: `color-mix(in srgb, var(--viz-1, var(--chat-plot)) ${Math.round((Math.abs(value) / max) * 35)}%, transparent)` });
      tr.append(td);
    }
    if (optionChoice(options, 'totals', ['none', 'sum', 'average'], 'none') !== 'none') tr.append(node('td', '', cellText(rowTotal, component)));
    body.append(tr);
  }
  table.append(body);
  const totalsMode = optionChoice(options, 'totals', ['none', 'sum', 'average'], 'none');
  if (totalsMode !== 'none') {
    const foot = node('tfoot');
    const tr = node('tr');
    tr.append(node('th', '', totalsMode === 'average' ? 'Average' : 'Total'));
    for (const column of columnNames) {
      const value = totals.get(column) ?? 0;
      tr.append(node('td', '', cellText(totalsMode === 'average' ? value / rowNames.length : value, component)));
    }
    tr.append(node('td', '', ''));
    foot.append(tr);
    table.append(foot);
  }
  wrap.append(table);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

function timelineEvents(component, rows) {
  if (typeof component.xField !== 'string' || typeof component.labelField !== 'string') return [];
  const list = [];
  for (const row of safeRows(rows)) {
    const when = String(row[component.xField] ?? '');
    const label = String(row[component.labelField] ?? '');
    if (!when && !label) continue;
    list.push({
      when,
      label,
      value: typeof component.valueField === 'string' ? numericValue(row[component.valueField]) : null,
      icon: typeof component.iconField === 'string' ? String(row[component.iconField] ?? '') : '',
      group: typeof component.groupField === 'string' ? String(row[component.groupField] ?? '') : ''
    });
  }
  return list.sort((left, right) => left.when.localeCompare(right.when));
}

export function drawTimeline(component, dataRows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const events = timelineEvents(component, dataRows);
  if (!events.length) return emptyView(component, 'No events in this period.', animate);
  const limit = resolveLimit(options.limit, 12);
  const shown = events.slice(0, limit);
  const orientation = optionChoice(options, 'orientation', ['horizontal', 'vertical'], 'horizontal');
  const wrap = node('div', 'compose-timeline');
  const grouped = typeof component.groupField === 'string' && component.groupField;
  if (grouped) {
    const groups = new Map();
    for (const event of shown) {
      if (!groups.has(event.group)) groups.set(event.group, []);
      groups.get(event.group).push(event);
    }
    for (const [group, list] of groups) {
      wrap.append(node('h4', '', group || 'Other'));
      wrap.append(eventList(list, component, false));
    }
  } else if (orientation === 'vertical' || optionChoice(options, 'density', ['compact', 'regular'], 'regular') === 'compact') {
    wrap.append(eventList(shown, component, true));
  } else {
    const width = 540;
    const height = 150;
    const left = 16;
    const right = width - 16;
    const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Timeline' });
    svg.append(svgNode('line', { x1: left, y1: '78', x2: right, y2: '78', stroke: 'var(--chat-track)', 'stroke-width': '2' }));
    shown.forEach((event, index) => {
      const x = shown.length === 1 ? (left + right) / 2 : left + (index / (shown.length - 1)) * (right - left);
      const dot = svgNode('circle', { cx: Math.round(x), cy: '78', r: '5', fill: 'var(--viz-1, var(--chat-plot))' });
      titled(dot, `${shortPeriod(event.when)} ${event.label}`);
      svg.append(dot);
      const above = index % 2 === 0;
      const label = svgNode('text', { x: Math.round(x), y: above ? '58' : '104', 'text-anchor': 'middle', class: 'compose-axis-label' });
      label.textContent = event.label || shortPeriod(event.when);
      const date = svgNode('text', { x: Math.round(x), y: above ? '44' : '118', 'text-anchor': 'middle', class: 'compose-axis-label', opacity: '.7' });
      date.textContent = shortPeriod(event.when);
      svg.append(label, date);
    });
    wrap.append(svg);
  }
  if (events.length > shown.length) wrap.append(node('p', 'compose-note', `${events.length - shown.length} more events not shown`));
  return finish(attachFootnote(wrap, component), events.length < safeRows(dataRows).length ? 'partial' : 'ready', animate);
}

function eventList(events, component, withTime) {
  const list = node('div');
  paint(list, { display: 'grid', gap: '0.35rem' });
  for (const event of events) {
    const row = node('div');
    paint(row, { display: 'grid', 'grid-template-columns': withTime ? '4.5rem 1.4rem minmax(0, 1fr) auto' : '1.4rem minmax(0, 1fr) auto', gap: '0.4rem', 'align-items': 'center' });
    if (withTime) row.append(node('span', 'compose-note', shortPeriod(event.when)));
    const mark = node('span');
    paint(mark, { display: 'inline-flex', 'align-items': 'center', 'justify-content': 'center', width: '1.1rem', height: '1.1rem' });
    if (event.icon && hasIcon(event.icon)) {
      const icon = iconSvg(event.icon);
      if (icon) {
        paint(icon, { width: '1rem', height: '1rem', color: 'var(--viz-1, var(--chat-plot))' });
        mark.append(icon);
      }
    } else {
      const dot = node('span');
      paint(dot, { width: '0.5rem', height: '0.5rem', 'border-radius': '999px', background: 'var(--viz-1, var(--chat-plot))' });
      mark.append(dot);
    }
    row.append(mark, node('span', '', event.label), event.value === null ? node('span') : node('span', '', formatNumber(event.value, component)));
    list.append(row);
  }
  return list;
}

function clockMinutes(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 0 || value > 24) return null;
    return Math.min(1439, Math.round(value * 60));
  }
  const text = String(value ?? '');
  const found = text.match(/(?:^|[T ])(\d{1,2}):(\d{2})/);
  if (!found) return null;
  const hour = Number(found[1]);
  const minute = Number(found[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

function clockText(minutes) {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function drawDayClock(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const timeField = typeof component.timeField === 'string' ? component.timeField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  const labelField = typeof component.labelField === 'string' ? component.labelField : '';
  if (!timeField) return emptyView(component, 'A time field is needed.', animate);
  const marks = [];
  let missing = 0;
  for (const row of safe) {
    const minutes = clockMinutes(row[timeField]);
    if (minutes === null) {
      missing += 1;
      continue;
    }
    marks.push({
      minutes,
      value: valueField ? numericValue(row[valueField]) : null,
      label: labelField ? String(row[labelField] ?? '') : ''
    });
  }
  if (!marks.length) return emptyView(component, 'No times recorded in this period.', animate);
  const width = 300;
  const height = 300;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) / 2 - 26;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Times around a day' });
  svg.append(svgNode('circle', { cx, cy, r: round(radius), fill: 'none', stroke: 'var(--chat-guide)', 'stroke-width': '1' }));
  for (let hour = 0; hour < 24; hour += 3) {
    const angle = (hour / 24) * Math.PI * 2 - Math.PI / 2;
    const x1 = cx + (radius - 6) * Math.cos(angle);
    const y1 = cy + (radius - 6) * Math.sin(angle);
    const x2 = cx + radius * Math.cos(angle);
    const y2 = cy + radius * Math.sin(angle);
    svg.append(svgNode('line', { x1: round(x1), y1: round(y1), x2: round(x2), y2: round(y2), stroke: 'var(--chat-guide)', 'stroke-width': '1' }));
    const text = svgNode('text', {
      x: round(cx + (radius - 20) * Math.cos(angle)),
      y: round(cy + (radius - 20) * Math.sin(angle) + 3),
      'text-anchor': 'middle',
      class: 'compose-axis-label'
    });
    text.textContent = String(hour);
    svg.append(text);
  }
  const presentValues = marks.map(mark => mark.value).filter(value => value !== null);
  const max = presentValues.length ? Math.max(...presentValues.map(value => Math.abs(value)), 1) : 1;
  const palette = optionChoice(options, 'palette', ['accent', 'categorical', 'sequential', 'diverging', 'good-bad'], 'accent');
  marks.forEach((mark, index) => {
    const angle = (mark.minutes / 1440) * Math.PI * 2 - Math.PI / 2;
    const distance = radius * 0.72;
    const x = cx + distance * Math.cos(angle);
    const y = cy + distance * Math.sin(angle);
    const ratio = mark.value === null ? 0 : Math.abs(mark.value) / max;
    const dot = svgNode('circle', {
      cx: round(x),
      cy: round(y),
      r: round(3 + ratio * 4),
      fill: palette === 'categorical' ? seriesColour(index) : seriesColour(0)
    });
    const parts = [clockText(mark.minutes)];
    if (mark.label) parts.push(mark.label);
    if (mark.value !== null) parts.push(formatNumber(mark.value, component));
    const label = parts.join(' · ');
    titled(dot, label);
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', label);
    svg.append(dot);
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

function dateNumber(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.getTime();
  const text = String(value ?? '');
  const found = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!found) return null;
  const time = Date.parse(`${found[1]}T00:00:00Z`);
  return Number.isFinite(time) ? time : null;
}

function dateText(value) {
  return new Date(value).toISOString().slice(0, 10);
}

export function drawGantt(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const labelField = typeof component.labelField === 'string' ? component.labelField : '';
  const startField = typeof component.startField === 'string' ? component.startField : '';
  const endField = typeof component.endField === 'string' ? component.endField : '';
  const groupField = typeof component.groupField === 'string' ? component.groupField : '';
  if (!labelField || !startField || !endField) return emptyView(component, 'A label, a start, and an end are needed.', animate);
  const items = [];
  let missing = 0;
  for (const row of safe) {
    const start = dateNumber(row[startField]);
    const end = dateNumber(row[endField]);
    if (start === null || end === null) {
      missing += 1;
      continue;
    }
    items.push({
      label: String(row[labelField] ?? ''),
      start: Math.min(start, end),
      end: Math.max(start, end),
      group: groupField ? String(row[groupField] ?? '') : ''
    });
  }
  if (!items.length) return emptyView(component, 'No dated rows in this period.', animate);
  const limit = resolveLimit(options.limit, 12);
  const shown = items.slice(0, limit);
  const span = domain(shown.flatMap(item => [item.start, item.end]));
  const groups = [];
  for (const item of shown) if (!groups.includes(item.group)) groups.push(item.group);
  const width = 540;
  const rowHeight = 24;
  const left = 100;
  const right = 18;
  const top = 28;
  const bottom = 22;
  const height = Math.max(110, shown.length * rowHeight + top + bottom);
  const innerW = width - left - right;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'compose-chart', role: 'img', 'aria-label': component.title || 'Start to end' });
  const xAtTime = time => left + ((time - span.min) / (span.max - span.min || 1)) * innerW;
  for (let tick = 0; tick < 4; tick += 1) {
    const time = span.min + ((span.max - span.min) * tick) / 3;
    const x = xAtTime(time);
    svg.append(svgNode('line', { x1: round(x), y1: top - 6, x2: round(x), y2: height - bottom, class: 'compose-chart-guide' }));
    const text = svgNode('text', { x: round(x), y: 14, 'text-anchor': tick === 0 ? 'start' : tick === 3 ? 'end' : 'middle', class: 'compose-axis-label' });
    text.textContent = shortPeriod(dateText(time));
    svg.append(text);
  }
  shown.forEach((item, index) => {
    const y = top + index * rowHeight + rowHeight / 2;
    const startX = xAtTime(item.start);
    const endX = xAtTime(item.end);
    const colour = groups.length > 1 ? seriesColour(groups.indexOf(item.group)) : seriesColour(0);
    const bar = svgNode('rect', {
      x: round(startX),
      y: round(y - rowHeight * 0.28),
      width: round(Math.max(2, endX - startX)),
      height: round(rowHeight * 0.56),
      rx: '3',
      fill: colour
    });
    titled(bar, `${item.label}: ${shortPeriod(dateText(item.start))} → ${shortPeriod(dateText(item.end))}`);
    svg.append(bar);
    const text = svgNode('text', { x: 6, y: round(y + 4), class: 'compose-axis-label' });
    text.textContent = item.label;
    svg.append(text);
  });
  const wrap = node('div', 'compose-trend');
  wrap.append(svg);
  const missingRows = missing > 0 || shown.length < items.length;
  return finish(attachFootnote(wrap, component), missingRows ? 'partial' : 'ready', animate);
}

export function heatCells(rows, rowField, columnField, valueField) {
  const cells = new Map();
  for (const row of safeRows(rows)) {
    const rowName = String(row[rowField] ?? '');
    const columnName = String(row[columnField] ?? '');
    const value = numericValue(row[valueField]);
    if (!rowName || !columnName || value === null) continue;
    const key = `${rowName}\u0000${columnName}`;
    cells.set(key, (cells.get(key) ?? 0) + value);
  }
  return cells;
}

export function pivotCells(rows, rowField, columnField, valueField) {
  return heatCells(rows, rowField, columnField, valueField);
}

export function timelineOrder(rows, xField) {
  return safeRows(rows).slice().sort((left, right) => String(left[xField] ?? '').localeCompare(String(right[xField] ?? '')));
}

export function gridCoverage(rows, fields) {
  return coverageOf(rows, fields);
}
