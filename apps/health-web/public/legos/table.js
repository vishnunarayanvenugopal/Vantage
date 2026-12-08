/** A table that can filter, sort, page, total, and draw a value inside a cell. */

import { finish, node, paint } from './dom.js';
import { formatValue, searchText, shortPeriod } from './format.js';
import { toneColour } from './scale.js';
import { sparkSvg } from './sparkline.js';
import { deltaTone, numericValue, optionChoice, resolveLimit } from './stats.js';

const EMPTY = 'No recorded rows in this period. No data is not the same as zero.';
const EMPTY_FILTER = 'No matching rows for this filter.';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function cellText(value, format) {
  if (value == null || value === '') return '—';
  if (format === 'date') return shortPeriod(value);
  if (format === 'currency') return formatValue(value, '', 'currency');
  if (format === 'text') return formatValue(value);
  return formatValue(value);
}

function sortKey(value, format) {
  if (value == null || value === '') return { kind: 'empty', value: null };
  if (Array.isArray(value)) {
    const numbers = value.map(numericValue).filter(item => item !== null);
    return numbers.length ? { kind: 'number', value: numbers.at(-1) } : { kind: 'empty', value: null };
  }
  const number = numericValue(value);
  if (number !== null && format !== 'date' && format !== 'text') {
    return { kind: 'number', value: number };
  }
  const text = String(value).trim();
  if (!text) return { kind: 'empty', value: null };
  if (format === 'date' || ISO_DATE.test(text)) {
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text;
    const stamp = Date.parse(normalized);
    if (Number.isFinite(stamp)) return { kind: 'date', value: stamp };
  }
  if (number !== null) return { kind: 'number', value: number };
  return { kind: 'text', value: text };
}

function compareRows(field, direction, format) {
  return (left, right) => {
    const a = sortKey(left[field], format);
    const b = sortKey(right[field], format);
    if (a.kind === 'empty' && b.kind === 'empty') return 0;
    if (a.kind === 'empty') return 1;
    if (b.kind === 'empty') return -1;
    if ((a.kind === 'number' || a.kind === 'date') && a.kind === b.kind) {
      return (a.value - b.value) * direction;
    }
    if (a.kind === 'number' && b.kind !== 'number') return -1;
    if (b.kind === 'number' && a.kind !== 'number') return 1;
    return String(a.value).localeCompare(String(b.value), undefined, { numeric: true, sensitivity: 'base' }) * direction;
  };
}

function summarize(rows, field, kind) {
  const numbers = rows.map(row => numericValue(row[field])).filter(value => value !== null);
  if (!numbers.length) return null;
  const total = numbers.reduce((sum, value) => sum + value, 0);
  return kind === 'average' ? total / numbers.length : total;
}

function isNumericFormat(format) {
  return format === 'number' || format === 'integer' || format === 'decimal1' || format === 'percent' || format === 'currency' || format === 'delta' || format === 'heat' || format === 'bar';
}

export function drawTable(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const columns = Array.isArray(component.columns) ? component.columns.filter(column => column && typeof column.field === 'string') : [];
  const wrap = node('div', 'compose-table-wrap');
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', component.title || 'Table');
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  if (!columns.length || !safe.length) {
    wrap.append(node('p', 'compose-empty-state', EMPTY));
    return finish(wrap, 'empty', animate);
  }
  const table = node('table', 'compose-table');
  const thead = node('thead');
  const head = node('tr');
  const tbody = node('tbody');
  const sortable = options.sortable !== false;
  const searchable = options.searchable === true || (options.searchable !== false && safe.length >= 6);
  const paging = options.paging === true;
  const pageSize = resolveLimit(options.rowLimit, 50) || 50;
  const totals = optionChoice(options, 'totals', ['none', 'sum', 'average'], 'none');
  let order = { field: '', direction: 1, format: '' };
  let query = '';
  let page = 0;
  const extents = new Map(columns.map(column => {
    const values = safe.map(row => numericValue(row[column.field])).filter(value => value !== null);
    if (!values.length) return [column.field, null];
    return [column.field, { min: Math.min(...values), max: Math.max(...values), maxAbs: Math.max(...values.map(value => Math.abs(value))) }];
  }));
  const missing = safe.some(row => columns.some(column => row[column.field] == null || row[column.field] === ''));
  const haystacks = new Map(safe.map(row => [
    row,
    columns.map(column => {
      const raw = row[column.field];
      if (raw == null || raw === '') return '';
      return `${searchText(raw)} ${cellText(raw, column.format).toLowerCase()}`;
    }).join(' ')
  ]));

  const drawCell = (row, column, summary) => {
    const td = node('td');
    const format = column.format || 'text';
    const value = summary === undefined ? row[column.field] : summary;
    const number = Array.isArray(value) ? null : numericValue(value);
    if (number !== null || isNumericFormat(format)) {
      td.classList.add('lego-table-num');
      paint(td, { 'font-variant-numeric': 'tabular-nums' });
    }
    if ((format === 'bar' || format === 'heat' || format === 'delta') && !Array.isArray(value)) {
      if (number === null) {
        td.textContent = '—';
        return td;
      }
      if (format === 'heat') {
        const extent = extents.get(column.field);
        const ratio = !extent || extent.max === extent.min ? 0.55 : (number - extent.min) / (extent.max - extent.min);
        paint(td, { background: `color-mix(in srgb, var(--viz-1, var(--chat-plot)) ${Math.round(14 + ratio * 46)}%, transparent)` });
        td.textContent = formatValue(number);
        return td;
      }
      if (format === 'delta') {
        const tone = deltaTone(number, number > 0 ? 'up' : 'down');
        paint(td, { color: toneColour(tone) });
        td.textContent = `${number > 0 ? '+' : number < 0 ? '−' : ''}${formatValue(Math.abs(number))}`;
        return td;
      }
      const extent = extents.get(column.field);
      const width = !extent || !extent.maxAbs ? 0 : Math.max(0, Math.min(100, (Math.abs(number) / extent.maxAbs) * 100));
      td.append(node('span', '', formatValue(number)));
      const track = node('span', '');
      paint(track, {
        display: 'block', height: '0.35rem', 'margin-top': '0.2rem', 'border-radius': '999px',
        background: 'color-mix(in srgb, var(--chat-muted, var(--chat-plot)) 28%, transparent)'
      });
      const fill = node('span', '');
      paint(fill, {
        display: 'block', height: '100%', width: `${width}%`, 'border-radius': 'inherit',
        background: 'var(--viz-1, var(--chat-plot))', opacity: '0.45'
      });
      fill.title = formatValue(number);
      track.append(fill);
      td.append(track);
      return td;
    }
    if (format === 'spark' && Array.isArray(value)) {
      const tiny = sparkSvg(value, { label: `${column.label || column.field} trend` });
      if (!tiny) td.textContent = '—';
      else td.append(tiny);
      return td;
    }
    if (format === 'pill') {
      const pill = node('span', 'lego-table-pill', cellText(value, 'text'));
      paint(pill, {
        display: 'inline-block', 'border-radius': '999px', padding: '0.1rem 0.45rem',
        background: 'color-mix(in srgb, var(--chat-accent, var(--viz-1, var(--chat-plot))) 18%, transparent)'
      });
      td.append(pill);
      return td;
    }
    td.textContent = summary === null ? '—' : cellText(value, format);
    return td;
  };

  let countPill = null;
  let status = null;
  let previous = null;
  let next = null;
  const headerIcons = new Map();

  const matchingRows = () => {
    const clean = query.trim().toLowerCase();
    if (!clean) return safe;
    const tokens = clean.split(/\s+/).filter(Boolean);
    return safe.filter(row => {
      const hay = haystacks.get(row) || '';
      return tokens.every(token => hay.includes(token));
    });
  };

  const renderBody = () => {
    const filtered = matchingRows();
    const sorted = order.field ? [...filtered].sort(compareRows(order.field, order.direction, order.format)) : [...filtered];
    if (countPill) countPill.textContent = `${filtered.length} of ${safe.length}`;
    if (!sorted.length) {
      const emptyRow = node('tr', 'lego-table-empty-row');
      const emptyCell = node('td', 'lego-table-empty-cell', EMPTY_FILTER);
      emptyCell.colSpan = columns.length;
      emptyCell.setAttribute('colspan', String(columns.length));
      emptyRow.append(emptyCell);
      tbody.replaceChildren(emptyRow);
      if (status) status.textContent = '0 rows';
      if (previous) previous.disabled = true;
      if (next) next.disabled = true;
      return;
    }
    const start = paging ? page * pageSize : 0;
    const visible = sorted.slice(start, start + pageSize);
    const bodyRows = visible.map(row => {
      const tr = node('tr');
      for (const column of columns) tr.append(drawCell(row, column));
      return tr;
    });
    if (totals !== 'none') {
      const tr = node('tr', 'lego-table-totals');
      columns.forEach((column, index) => {
        const summary = summarize(filtered, column.field, totals);
        if (index === 0 && summary === null) {
          tr.append(node('th', '', totals === 'average' ? 'Average' : 'Sum'));
          return;
        }
        const cell = drawCell(rowStub(column.field, summary), column, summary);
        if (index === 0 && summary !== null) cell.title = totals === 'average' ? 'Average' : 'Sum';
        tr.append(cell);
      });
      bodyRows.push(tr);
    }
    tbody.replaceChildren(...bodyRows);
    if (status) {
      const end = Math.min(start + visible.length, sorted.length);
      status.textContent = paging && sorted.length > pageSize
        ? `${start + 1}–${end} of ${sorted.length}`
        : `${visible.length} row${visible.length === 1 ? '' : 's'}`;
    }
    if (previous) previous.disabled = page <= 0;
    if (next) next.disabled = !paging || (page + 1) * pageSize >= sorted.length;
  };

  if (searchable) {
    const toolbar = node('div', 'lego-table-toolbar');
    const searchInput = node('input', 'lego-table-search');
    searchInput.type = 'search';
    searchInput.placeholder = 'Filter rows…';
    searchInput.setAttribute('aria-label', 'Filter rows');
    searchInput.setAttribute('autocomplete', 'off');
    countPill = node('span', 'lego-table-count', `${safe.length} of ${safe.length}`);
    countPill.setAttribute('aria-live', 'polite');
    searchInput.addEventListener('input', () => {
      query = searchInput.value || '';
      page = 0;
      renderBody();
    });
    toolbar.append(searchInput, countPill);
    wrap.append(toolbar);
  }

  for (const column of columns) {
    const th = node('th');
    th.scope = 'col';
    const labelText = column.label || column.field;
    if (!sortable) {
      th.textContent = labelText;
    } else {
      th.setAttribute('aria-sort', 'none');
      const button = node('button', 'lego-table-sort');
      button.type = 'button';
      const label = node('span', 'lego-table-sort-label', labelText);
      const icon = node('span', 'lego-table-sort-icon', '');
      icon.setAttribute('aria-hidden', 'true');
      headerIcons.set(column.field, icon);
      button.append(label, icon);
      paint(button, { background: 'transparent', border: '0', padding: '0', color: 'inherit', font: 'inherit', cursor: 'pointer', 'text-align': 'left' });
      button.addEventListener('click', () => {
        if (order.field === column.field) {
          order = { field: column.field, direction: order.direction * -1, format: column.format || '' };
        } else {
          order = { field: column.field, direction: 1, format: column.format || '' };
        }
        page = 0;
        columns.forEach((other, index) => {
          const cell = head.children[index];
          const otherIcon = headerIcons.get(other.field);
          if (other.field === order.field) {
            cell?.setAttribute('aria-sort', order.direction > 0 ? 'ascending' : 'descending');
            if (otherIcon) otherIcon.textContent = order.direction > 0 ? '↑' : '↓';
          } else {
            cell?.setAttribute('aria-sort', 'none');
            if (otherIcon) otherIcon.textContent = '';
          }
        });
        renderBody();
      });
      th.append(button);
    }
    head.append(th);
  }
  thead.append(head);
  table.append(thead, tbody);
  wrap.append(table);
  if (paging || totals !== 'none') {
    const bar = node('div', 'compose-note lego-table-footer');
    paint(bar, { display: 'flex', gap: '0.6rem', 'align-items': 'center' });
    status = node('span', '', '');
    bar.append(status);
    if (paging) {
      previous = node('button', '', 'Previous');
      next = node('button', '', 'Next');
      previous.type = 'button';
      next.type = 'button';
      previous.addEventListener('click', () => { page = Math.max(0, page - 1); renderBody(); });
      next.addEventListener('click', () => { page += 1; renderBody(); });
      bar.append(previous, next);
    }
    wrap.append(bar);
  }
  renderBody();
  return finish(wrap, missing ? 'partial' : 'ready', animate);
}

function rowStub(field, summary) {
  return { [field]: summary };
}
