/** Cards grouped by two fields. The field names come from the block. Nothing here names a subject. */

import { finish, node } from './dom.js';
import { emptyCopy, searchText } from './format.js';

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** Listed names first, then any extra names that appear on the rows. */
export function orderedNames(listed, seen) {
  const wanted = (listed ?? []).map(item => text(item)).filter(Boolean);
  const extra = [];
  for (const name of seen) {
    if (name && !wanted.includes(name) && !extra.includes(name)) extra.push(name);
  }
  return [...wanted, ...extra];
}

/** `rows ; columns`, with commas between names. */
export function parseAxisOrder(value) {
  const raw = text(value);
  if (!raw) return { rows: [], columns: [] };
  const [rowPart, columnPart] = raw.split(';');
  const split = part => (part ?? '').split(',').map(item => item.trim()).filter(Boolean);
  return { rows: split(rowPart), columns: split(columnPart) };
}

export function matrixGrid(rows, fields) {
  const list = Array.isArray(rows) ? rows.filter(row => row && typeof row === 'object') : [];
  const query = text(fields.query).toLowerCase();
  const filtered = query
    ? list.filter(row => Object.values(row).some(value => searchText(value).includes(query)))
    : list;
  const rowNames = orderedNames(fields.rowOrder, filtered.map(row => text(row[fields.rowField])));
  const columnNames = orderedNames(fields.columnOrder, filtered.map(row => text(row[fields.columnField])));
  const cells = new Map();
  for (const row of filtered) {
    const rowName = text(row[fields.rowField]);
    const columnName = text(row[fields.columnField]);
    if (!rowName || !columnName) continue;
    const key = `${rowName}\u0000${columnName}`;
    const cards = cells.get(key) ?? [];
    cards.push({
      title: text(row[fields.labelField]) || 'Untitled',
      status: fields.statusField ? text(row[fields.statusField]) : '',
      row
    });
    cells.set(key, cards);
  }
  return { rowNames, columnNames, cells };
}

async function relatedRows(tableName, field, label) {
  if (!tableName || !field || !label) return [];
  const listed = await globalThis.fetch('/api/trackers').then(response => response.json());
  const tracker = listed.trackers?.find(item => item.name === tableName);
  if (!tracker) return [];
  const table = await globalThis.fetch(`/api/trackers/${tracker.id}/rows`).then(response => response.json());
  return (table.rows ?? [])
    .map(row => row.values ?? {})
    .filter(row => text(row[field]).toLowerCase() === label.toLowerCase());
}

export function drawMatrix(component, rows) {
  const animate = component?.options?.animate !== false;
  const root = node('div', 'matrix');
  const rowField = component?.rowField;
  const columnField = component?.columnField;
  const labelField = component?.labelField;
  if (!rowField || !columnField || !labelField) {
    root.append(node('p', '', 'This matrix needs a row field, a column field, and a label field.'));
    return finish(root, 'empty', animate);
  }
  const safe = Array.isArray(rows) ? rows.filter(row => row && typeof row === 'object') : [];
  const order = parseAxisOrder(component?.options?.axisOrder);
  if (!safe.length && !order.rows.length && !order.columns.length) {
    root.append(node('p', 'compose-empty-state', emptyCopy(component, 'No items to place on this board yet.')));
    return finish(root, 'empty', animate);
  }

  let query = '';
  let activeRow = '';
  let selected = '';

  const toolbar = node('div', 'matrix-toolbar');
  const pills = node('div', 'matrix-pills');
  pills.setAttribute('role', 'group');
  pills.setAttribute('aria-label', 'Filter row groups');

  const search = node('input', 'matrix-search');
  search.type = 'search';
  search.placeholder = 'Filter';
  search.setAttribute('aria-label', 'Filter cards');
  toolbar.append(pills, search);

  const board = node('div', 'matrix-board');
  const detail = node('div', 'matrix-detail');
  detail.hidden = true;
  search.addEventListener('input', () => { query = search.value; paint(); });

  function paintPills(rowNames) {
    pills.replaceChildren();
    if (!rowNames.length) {
      pills.hidden = true;
      return;
    }
    pills.hidden = false;
    const allBtn = node('button', 'matrix-pill', 'All');
    allBtn.type = 'button';
    allBtn.setAttribute('aria-pressed', activeRow === '' ? 'true' : 'false');
    allBtn.addEventListener('click', () => {
      activeRow = '';
      paint();
    });
    pills.append(allBtn);

    for (const rowName of rowNames) {
      const btn = node('button', 'matrix-pill', rowName);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', activeRow === rowName ? 'true' : 'false');
      btn.addEventListener('click', () => {
        activeRow = activeRow === rowName ? '' : rowName;
        paint();
      });
      pills.append(btn);
    }
  }

  function paint() {
    const grid = matrixGrid(safe, {
      rowField, columnField, labelField,
      statusField: component.statusField,
      rowOrder: order.rows,
      columnOrder: order.columns,
      query
    });
    if (activeRow && !grid.rowNames.includes(activeRow)) activeRow = '';
    paintPills(grid.rowNames);

    board.replaceChildren();
    board.style.setProperty('--matrix-columns', String(Math.max(grid.columnNames.length, 1)));
    const head = node('div', 'matrix-line');
    head.append(node('div', 'matrix-corner', ''));
    for (const column of grid.columnNames) head.append(node('div', 'matrix-head', column));
    if (!grid.columnNames.length) head.append(node('div', 'matrix-head', '—'));
    board.append(head);

    const rowLabels = activeRow
      ? [activeRow]
      : (grid.rowNames.length ? grid.rowNames : ['—']);

    for (const rowName of rowLabels) {
      const line = node('div', 'matrix-line');
      line.append(node('div', 'matrix-head', rowName));
      const columns = grid.columnNames.length ? grid.columnNames : [''];
      for (const column of columns) {
        const cell = node('div', 'matrix-cell');
        const cards = column ? (grid.cells.get(`${rowName}\u0000${column}`) ?? []) : [];
        if (!cards.length) cell.append(node('p', 'matrix-empty', '—'));
        for (const card of cards) {
          const button = node('button', 'matrix-card', '');
          button.type = 'button';
          button.append(node('strong', '', card.title));
          if (card.status) button.append(node('span', 'matrix-card-status', card.status));
          if (selected === card.title) button.setAttribute('aria-pressed', 'true');
          button.addEventListener('click', () => {
            selected = card.title;
            show(card);
            paint();
          });
          cell.append(button);
        }
        line.append(cell);
      }
      board.append(line);
    }
  }

  function show(card) {
    detail.hidden = false;
    detail.replaceChildren();
    const head = node('div', 'matrix-detail-head');
    head.append(node('h3', '', card.title));
    if (card.status) head.append(node('span', 'matrix-status-pill', card.status));
    detail.append(head);

    const fields = node('dl', 'matrix-detail-fields');
    let count = 0;
    for (const [key, value] of Object.entries(card.row)) {
      if (
        key === 'id' ||
        key.startsWith('_') ||
        key === labelField ||
        key === component.statusField ||
        value === '' ||
        value === null ||
        value === undefined
      ) continue;
      const shown = text(value);
      if (!shown) continue;
      const item = node('div', 'matrix-detail-item');
      item.append(node('dt', '', key.replaceAll('_', ' ')), node('dd', '', shown));
      fields.append(item);
      count += 1;
    }
    if (count > 0) detail.append(fields);

    const tableName = text(component?.options?.mapTable);
    const field = text(component?.options?.linkField);
    if (!tableName || !field) return;
    detail.append(node('p', 'matrix-related-note', 'Related rows…'));
    relatedRows(tableName, field, card.title).then(found => {
      if (selected !== card.title) return;
      const note = detail.querySelector('.matrix-related-note');
      if (note?.textContent === 'Related rows…') note.remove();
      detail.append(node('p', 'matrix-related-note', found.length ? `${found.length} related ${found.length === 1 ? 'row' : 'rows'}` : 'No related rows.'));
      for (const row of found.slice(0, 12)) {
        const name = text(row.name) || text(row[labelField]) || 'Row';
        const status = text(row.status);
        detail.append(node('p', 'matrix-related-row', status ? `${name} · ${status}` : name));
      }
    }).catch(() => {});
  }

  root.append(toolbar, board, detail);
  paint();
  return finish(root, 'ready', animate);
}
