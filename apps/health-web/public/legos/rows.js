/** Row pictures: a list, a grid of cards, and one record as field names and values. */

import { finish, node, paint } from './dom.js';
import { formatValue, shortPeriod } from './format.js';
import {
  attachFootnote,
  emptyView,
  gridStyle,
  imageFor,
  readableField,
  safeRows,
  textOf
} from './common.js';
import { coverageOf, formatNumber } from './pure.js';
import { hasIcon, iconSvg } from './icons.js';
import { numericValue, optionChoice, resolveLimit } from './stats.js';

function sortItems(items, sort) {
  if (sort === 'value-desc') items.sort((left, right) => (right.value ?? Number.NEGATIVE_INFINITY) - (left.value ?? Number.NEGATIVE_INFINITY) || left.label.localeCompare(right.label));
  else if (sort === 'value-asc') items.sort((left, right) => (left.value ?? Number.POSITIVE_INFINITY) - (right.value ?? Number.POSITIVE_INFINITY) || left.label.localeCompare(right.label));
  else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  return items;
}

function valueText(value, component) {
  return value === null ? '—' : formatNumber(value, component);
}

export function drawList(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const label = typeof component.labelField === 'string' ? component.labelField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  const secondaryField = typeof component.secondaryField === 'string' ? component.secondaryField : '';
  const iconField = typeof component.iconField === 'string' ? component.iconField : '';
  const imageField = typeof component.imageField === 'string' ? component.imageField : '';
  const timeField = typeof component.timeField === 'string' ? component.timeField : '';
  if (!label) return emptyView(component, 'No label field chosen.', animate);
  let items = [];
  for (const row of safe) {
    const name = String(row[label] ?? '').trim();
    if (!name) continue;
    items.push({
      row,
      label: name,
      value: valueField ? numericValue(row[valueField]) : null,
      secondary: secondaryField ? String(row[secondaryField] ?? '') : '',
      icon: iconField ? String(row[iconField] ?? '') : '',
      image: imageField ? row[imageField] : '',
      time: timeField ? row[timeField] : ''
    });
  }
  if (!items.length) return emptyView(component, 'No rows in this period.', animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'none');
  if (sort !== 'none') sortItems(items, sort);
  const limit = resolveLimit(options.limit, 12);
  if (options.others === true && items.length > limit) {
    const rest = items.slice(limit);
    const kept = items.slice(0, limit);
    const sum = rest.reduce((acc, item) => acc + (item.value ?? 0), 0);
    if (valueField && rest.some(item => item.value !== null)) {
      kept.push({ row: {}, label: 'Other', value: sum, secondary: `${rest.length} rows`, icon: '', image: '', time: '' });
    }
    items = kept;
  } else {
    items = items.slice(0, limit);
  }
  const max = Math.max(1, ...items.map(item => Math.abs(item.value ?? 0)));
  const wrap = node('div', 'compose-rows');
  paint(wrap, { display: 'grid', gap: optionChoice(options, 'density', ['compact', 'regular'], 'regular') === 'compact' ? '0.15rem' : '0.3rem' });
  items.forEach((item, index) => {
    const line = node('div', 'compose-row');
    paint(line, {
      position: 'relative',
      display: 'grid',
      'grid-template-columns': `${options.rank === true ? '1.2rem ' : ''}${imageField || iconField ? '1.5rem ' : ''}minmax(0, 1fr) auto`,
      gap: '0.45rem',
      'align-items': 'center',
      padding: optionChoice(options, 'density', ['compact', 'regular'], 'regular') === 'compact' ? '0.15rem 0' : '0.28rem 0',
      'border-bottom': '1px solid var(--chat-rule, var(--chat-border))'
    });
    if (options.bar === true && item.value !== null) {
      const bar = node('div');
      paint(bar, {
        position: 'absolute', left: '0', bottom: '0', height: '2px',
        width: `${Math.max(0, Math.min(100, (Math.abs(item.value) / max) * 100))}%`,
        background: 'color-mix(in srgb, var(--viz-1, var(--chat-plot)) 55%, transparent)'
      });
      line.append(bar);
    }
    if (options.rank === true) line.append(node('span', 'compose-note', String(index + 1)));
    if (imageField || iconField) {
      const picture = imageFor(item.image);
      if (picture) line.append(picture);
      else {
        const name = item.icon || (component.options?.icon ?? '');
        const icon = name && hasIcon(name) ? iconSvg(name) : null;
        if (icon) {
          paint(icon, { width: '1.2rem', height: '1.2rem', color: 'var(--chat-muted)' });
          line.append(icon);
        } else line.append(node('span'));
      }
    }
    const words = node('div');
    paint(words, { display: 'flex', 'flex-direction': 'column', gap: '0.05rem', 'min-width': '0' });
    words.append(node('span', '', item.label));
    if (item.secondary) words.append(node('span', 'compose-note', item.secondary));
    if (item.time) words.append(node('span', 'compose-note', shortPeriod(item.time)));
    line.append(words);
    line.append(node('span', '', valueText(item.value, component)));
    wrap.append(line);
  });
  const missing = items.some(item => valueField && item.value === null);
  const fields = [label, ...(valueField ? [valueField] : []), ...(secondaryField ? [secondaryField] : [])];
  const state = coverageOf(safe, fields);
  return finish(attachFootnote(wrap, component), state === 'ready' && !missing ? 'ready' : missing ? 'partial' : state, animate);
}

export function drawCards(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const label = typeof component.labelField === 'string' ? component.labelField : '';
  const valueField = typeof component.valueField === 'string' ? component.valueField : '';
  const secondaryField = typeof component.secondaryField === 'string' ? component.secondaryField : '';
  const iconField = typeof component.iconField === 'string' ? component.iconField : '';
  const imageField = typeof component.imageField === 'string' ? component.imageField : '';
  if (!label) return emptyView(component, 'No label field chosen.', animate);
  let items = [];
  for (const row of safe) {
    const name = String(row[label] ?? '').trim();
    if (!name) continue;
    items.push({
      label: name,
      value: valueField ? numericValue(row[valueField]) : null,
      secondary: secondaryField ? String(row[secondaryField] ?? '') : '',
      icon: iconField ? String(row[iconField] ?? '') : '',
      image: imageField ? row[imageField] : ''
    });
  }
  if (!items.length) return emptyView(component, 'No cards in this period.', animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'none');
  if (sort !== 'none') sortItems(items, sort);
  const limit = resolveLimit(options.limit, 12);
  items = items.slice(0, limit);
  const columns = optionChoice(options, 'columns', ['2', '3', '4'], '3');
  const wrap = node('div');
  paint(wrap, gridStyle(Number(columns)));
  for (const item of items) {
    const card = node('div', 'compose-tile');
    paint(card, { border: '1px solid var(--chat-border)', 'border-radius': '0.7rem', padding: '0.6rem', display: 'flex', 'flex-direction': 'column', gap: '0.2rem', position: 'relative' });
    if (imageField) {
      const picture = imageFor(item.image);
      if (picture) {
        paint(picture, { width: '100%', height: '4rem' });
        card.append(picture);
      }
    }
    if (item.icon && hasIcon(item.icon)) {
      const icon = iconSvg(item.icon);
      if (icon) {
        paint(icon, { width: '1.2rem', height: '1.2rem', color: 'var(--chat-muted)' });
        card.append(icon);
      }
    }
    card.append(node('strong', '', item.label));
    if (item.secondary) card.append(node('span', 'compose-note', item.secondary));
    if (valueField) card.append(node('span', '', valueText(item.value, component)));
    wrap.append(card);
  }
  return finish(attachFootnote(wrap, component), coverageOf(safe, [label, ...(valueField ? [valueField] : [])]), animate);
}

function columnValue(row, column, component) {
  const value = row[column.field];
  if (value === null || value === undefined || value === '') return '—';
  if (column.format === 'currency') return formatValue(value, '', 'currency');
  if (column.format === 'number') return formatNumber(value, component, 'number');
  if (column.format === 'date') return shortPeriod(value);
  return String(value);
}

export function drawKeyValue(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  if (!safe.length) return emptyView(component, 'No record to show.', animate);
  const row = safe[0];
  const columns = Array.isArray(component.columns) && component.columns.length
    ? component.columns.filter(column => column && typeof column.field === 'string')
    : Object.keys(row).filter(key => key !== 'id').map(field => ({ field, label: readableField(field), format: 'text' }));
  if (!columns.length) return emptyView(component, 'No fields to show.', animate);
  const wrap = node('dl', 'compose-key-value');
  paint(wrap, { display: 'grid', 'grid-template-columns': 'minmax(6rem, 1fr) 1.4fr', gap: '0.3rem 0.75rem', margin: '0' });
  const compact = optionChoice(options, 'density', ['compact', 'regular'], 'regular') === 'compact';
  for (const column of columns) {
    const key = node('dt', 'compose-note', String(column.label || readableField(column.field)));
    paint(key, { margin: '0', padding: compact ? '0.1rem 0' : '0.2rem 0' });
    const value = node('dd', '', columnValue(row, column, component));
    paint(value, { margin: '0', padding: compact ? '0.1rem 0' : '0.2rem 0', 'font-variant-numeric': 'tabular-nums' });
    wrap.append(key, value);
  }
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function listItems(rows, component) {
  const label = typeof component?.labelField === 'string' ? component.labelField : '';
  const valueField = typeof component?.valueField === 'string' ? component.valueField : '';
  return safeRows(rows).map(row => ({ label: String(row[label] ?? ''), value: valueField ? numericValue(row[valueField]) : null }));
}

export function cardColumns(component) {
  return Number(optionChoice(component?.options ?? {}, 'columns', ['2', '3', '4'], '3'));
}

export function keyValueColumns(component, row) {
  if (Array.isArray(component?.columns) && component.columns.length) return component.columns;
  return Object.keys(row ?? {}).filter(key => key !== 'id').map(field => ({ field, label: readableField(field), format: 'text' }));
}

export function rowHeading(component) {
  return textOf(component, 'title');
}

export function compactDensity(component) {
  return optionChoice(component?.options ?? {}, 'density', ['compact', 'regular'], 'regular') === 'compact';
}

export function rowValue(value, component) {
  return valueText(value, component);
}
