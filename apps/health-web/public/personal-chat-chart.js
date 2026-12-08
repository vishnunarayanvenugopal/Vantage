function node(name, className, text) {
  const element = document.createElement(name);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function bars(compact) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 320 140');
  svg.setAttribute('role', 'img');
  const values = compact.rows.map(row => Number(row[compact.y] ?? 0));
  const max = Math.max(...values, 1);
  const width = 300 / Math.max(compact.rows.length, 1);
  compact.rows.forEach((row, index) => {
    const height = (Number(row[compact.y] ?? 0) / max) * 110;
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', String(10 + index * width));
    rect.setAttribute('y', String(120 - height));
    rect.setAttribute('width', String(Math.max(width - 6, 2)));
    rect.setAttribute('height', String(height));
    rect.setAttribute('fill', 'currentColor');
    const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    title.textContent = `${row[compact.x]} ${row[compact.y]}`;
    rect.append(title);
    svg.append(rect);
  });
  return svg;
}

function line(compact) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 320 140');
  svg.setAttribute('role', 'img');
  const values = compact.rows.map(row => Number(row[compact.y] ?? 0));
  if (typeof compact.target === 'number') values.push(compact.target);
  if (typeof compact.targetHigh === 'number') values.push(compact.targetHigh);
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = max - min || 1;
  const yOf = (value) => 120 - ((value - min) / span) * 100;
  const step = compact.rows.length > 1 ? 300 / (compact.rows.length - 1) : 0;
  if (typeof compact.target === 'number' && typeof compact.targetHigh === 'number' && compact.targetHigh > compact.target) {
    const band = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    const top = yOf(compact.targetHigh);
    const bottom = yOf(compact.target);
    band.setAttribute('x', '10');
    band.setAttribute('y', String(Math.min(top, bottom)));
    band.setAttribute('width', '300');
    band.setAttribute('height', String(Math.abs(bottom - top)));
    band.setAttribute('fill', 'currentColor');
    band.setAttribute('opacity', '0.12');
    svg.append(band);
  }
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  path.setAttribute('points', compact.rows.map((row, index) => `${10 + index * step},${yOf(Number(row[compact.y] ?? 0))}`).join(' '));
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  svg.append(path);
  if (typeof compact.target === 'number') {
    const mark = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    const y = yOf(compact.target);
    mark.setAttribute('x1', '10');
    mark.setAttribute('x2', '310');
    mark.setAttribute('y1', String(y));
    mark.setAttribute('y2', String(y));
    mark.setAttribute('stroke', 'currentColor');
    mark.setAttribute('stroke-dasharray', '4 3');
    mark.setAttribute('opacity', '0.7');
    const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    title.textContent = `Target ${compact.target}`;
    mark.append(title);
    svg.append(mark);
  }
  return svg;
}

function table(compact) {
  const tableElement = document.createElement('table');
  const head = document.createElement('tr');
  for (const column of compact.columns) head.append(node('th', '', column.replaceAll('_', ' ')));
  tableElement.append(head);
  for (const row of compact.rows) {
    const line = document.createElement('tr');
    for (const column of compact.columns) line.append(node('td', '', String(row[column] ?? '')));
    tableElement.append(line);
  }
  return tableElement;
}

const ranges = [['7 days', 7], ['20 days', 20], ['30 days', 30], ['60 days', 60], ['90 days', 90]];
const shapes = [['Each day', 'each'], ['7-day average', 7], ['20-day average', 20], ['30-day average', 30], ['Running total', 'sum']];

function dayShift(day, back) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - back);
  return date.toISOString().slice(0, 10);
}

/** Trailing mean of the logged points inside a calendar window. A day with no point is skipped, not filled with 0. */
function trailingMean(points, span) {
  return points.map(point => {
    const from = dayShift(point.day, span - 1);
    const window = points.filter(other => other.day >= from && other.day <= point.day);
    const value = window.reduce((total, item) => total + item.value, 0) / window.length;
    return { day: point.day, value };
  });
}

function runningTotal(points) {
  let total = 0;
  return points.map(point => ({ day: point.day, value: total += point.value }));
}

function shapePoints(points, shape) {
  if (shape === 'sum') return runningTotal(points);
  if (typeof shape === 'number') return trailingMean(points, shape);
  return points;
}

/** One small line per calculation. Each line has its own scale, so different units are not drawn against each other. */
function boardLines(list) {
  const wrap = node('div', '');
  const chosen = { days: 30, shape: 'each' };
  const range = node('div', 'chat-chart-range');
  const shapeRow = node('div', 'chat-chart-range');
  const grid = node('div', 'chat-chart-lines');
  const draw = () => {
    grid.replaceChildren();
    for (const series of list.slice(0, 8)) {
      const points = shapePoints(series.points.slice(-chosen.days), chosen.shape);
      if (points.length < 2 && series.points.length >= 2) continue;
      const block = node('div', 'chat-chart-line');
      const caption = node('p', 'chat-chart-line-name', series.name);
      if (series.unit) caption.append(node('span', 'chat-chart-unit', ` ${series.unit}`));
      block.append(caption);
      const shown = points.length >= 2 ? points : series.points;
      const keepTarget = chosen.shape !== 'sum';
      block.append(line({
        rows: shown.map(point => ({ day: point.day, value: point.value })),
        x: 'day', y: 'value',
        ...(keepTarget && typeof series.target === 'number' ? { target: series.target } : {}),
        ...(keepTarget && typeof series.targetHigh === 'number' ? { targetHigh: series.targetHigh } : {})
      }));
      grid.append(block);
    }
  };
  const buttons = (host, items, key, current) => {
    for (const [label, value] of items) {
      const button = node('button', '', label);
      button.type = 'button';
      button.setAttribute('aria-pressed', value === current ? 'true' : 'false');
      button.addEventListener('click', () => {
        chosen[key] = value;
        for (const other of host.querySelectorAll('button')) other.setAttribute('aria-pressed', other === button ? 'true' : 'false');
        draw();
      });
      host.append(button);
    }
  };
  buttons(range, ranges, 'days', chosen.days);
  buttons(shapeRow, shapes, 'shape', chosen.shape);
  draw();
  wrap.append(range, shapeRow, grid);
  return wrap;
}

function shownNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function numberCell(item) {
  const cell = node('div', 'chat-chart-number');
  cell.append(node('dt', '', item.label));
  const value = node('dd', '', shownNumber(item.value));
  if (item.unit && item.value !== null && item.value !== undefined) value.append(node('span', 'chat-chart-unit', ` ${item.unit}`));
  cell.append(value);
  if (typeof item.target === 'number') {
    const high = typeof item.targetHigh === 'number' ? `–${shownNumber(item.targetHigh)}` : '';
    cell.append(node('dd', 'chat-chart-target', `of ${shownNumber(item.target)}${high}${item.unit ? ` ${item.unit}` : ''}`));
    const ratio = item.value == null || item.target <= 0 ? 0 : Math.max(0, Math.min(1, item.value / item.target));
    const track = node('div', 'chat-chart-bar');
    const fill = node('div', 'chat-chart-bar-fill');
    fill.style.width = `${Math.round(ratio * 100)}%`;
    if (item.value != null && item.value > item.target) fill.dataset.over = 'true';
    track.append(fill);
    cell.append(track);
  }
  if (item.note) cell.append(node('dd', 'chat-chart-target', item.note));
  return cell;
}

/** Figures on the first row. Goals with a target and a bar on the second row. */
function numbers(list) {
  const wrap = node('div', 'chat-chart-metrics');
  const figures = list.filter(item => typeof item.target !== 'number').slice(0, 6);
  const goals = list.filter(item => typeof item.target === 'number').slice(0, 6);
  if (figures.length) {
    const row = node('dl', 'chat-chart-numbers');
    for (const item of figures) row.append(numberCell(item));
    wrap.append(row);
  }
  if (goals.length) {
    const row = node('dl', 'chat-chart-numbers chat-chart-goal-row');
    for (const item of goals) row.append(numberCell(item));
    wrap.append(row);
  }
  return wrap;
}

/** The tables this card read. Four rows first. More reveals the next eight already loaded. */
function sourceTables(list) {
  if (!list?.length) return null;
  const wrap = node('div', 'chat-chart-sources');
  for (const source of list) {
    const block = node('section', 'chat-chart-source');
    block.append(node('h4', '', source.name));
    const shown = { count: Math.min(4, source.rows.length) };
    const grid = node('table', '');
    const paint = () => {
      grid.replaceChildren();
      if (!source.columns.length || !source.rows.length) return;
      const head = node('tr', '');
      for (const column of source.columns) head.append(node('th', '', column));
      grid.append(head);
      for (const row of source.rows.slice(0, shown.count)) {
        const line = node('tr', '');
        for (const column of source.columns) line.append(node('td', '', row[column] || '—'));
        grid.append(line);
      }
    };
    paint();
    block.append(source.rows.length ? grid : node('p', 'chat-chart-note', 'No rows yet'));
    if (source.rows.length > shown.count) {
      const more = node('button', 'chat-chart-more', `More (${source.rows.length - shown.count})`);
      more.type = 'button';
      more.addEventListener('click', () => {
        shown.count = Math.min(source.rows.length, shown.count + 8);
        paint();
        if (shown.count >= source.rows.length) more.remove();
        else more.textContent = `More (${source.rows.length - shown.count})`;
      });
      block.append(more);
    }
    wrap.append(block);
  }
  return wrap;
}

export function mountChart(host, compact, actions) {
  host.replaceChildren();
  const card = node('figure', 'chat-chart');
  card.setAttribute('aria-label', compact.note ? `${compact.title}. ${compact.note}` : compact.title);
  const head = node('div', 'chat-chart-head');
  head.append(node('figcaption', '', compact.title));
  const expand = node('button', 'chat-chart-expand', 'Expand');
  expand.type = 'button';
  expand.addEventListener('click', () => actions.expand());
  const pin = node('button', 'chat-chart-pin', 'Pin');
  pin.type = 'button';
  pin.addEventListener('click', () => actions.pin(pin));
  head.append(expand, pin);
  card.append(head);
  if (compact.numbers?.length) card.append(numbers(compact.numbers));
  if (compact.lines?.length) card.append(boardLines(compact.lines));
  if (compact.draw === 'numbers') {
    if (compact.note) card.append(node('p', 'chat-chart-note', compact.note));
    const listed = sourceTables(compact.sources);
    if (listed) card.append(listed);
    host.append(card);
    return;
  }
  if (compact.draw === 'empty' || compact.draw === 'placeholder') card.append(node('p', 'chat-chart-note', compact.note || 'Open the full page.'));
  else if (compact.draw === 'number') {
    const value = compact.rows[0]?.[compact.y ?? compact.columns[0]];
    card.append(node('p', 'chat-chart-value', String(value ?? '—')));
    if (compact.goal) card.append(node('p', 'chat-chart-note', compact.goal.label));
  } else if (compact.draw === 'table') card.append(table(compact));
  else if (compact.draw === 'line') card.append(line(compact));
  else card.append(bars(compact));
  if (compact.note && compact.draw !== 'empty' && compact.draw !== 'placeholder') card.append(node('p', 'chat-chart-note', compact.note));
  const listed = sourceTables(compact.sources);
  if (listed) card.append(listed);
  host.append(card);
}
