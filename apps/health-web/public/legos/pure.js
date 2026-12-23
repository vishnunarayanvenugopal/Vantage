/** Pure maths for the drawings. No DOM is touched, so tests can call these. */

import { formatValue } from './format.js';
import { median, numericValue, resolveLimit } from './stats.js';

export function rowsOf(rows) {
  return (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object' && !Array.isArray(row));
}

export function hasValue(value) {
  if (value === null || value === undefined || value === '') return false;
  if (typeof value === 'number') return Number.isFinite(value);
  return true;
}

export function valuePresent(value, threshold = null) {
  if (typeof value === 'boolean') return value;
  const numeric = numericValue(value);
  if (threshold !== null && threshold !== undefined && threshold !== '') {
    const limit = Number(threshold);
    return numeric !== null && Number.isFinite(limit) && numeric >= limit;
  }
  return numeric !== null;
}

export function presentCount(rows, fields) {
  const safe = rowsOf(rows);
  const list = (Array.isArray(fields) ? fields : [fields]).filter(field => typeof field === 'string' && field);
  if (!list.length) return 0;
  let present = 0;
  for (const row of safe) for (const field of list) if (hasValue(row[field])) present += 1;
  return present;
}

export function coverageOf(rows, fields) {
  const safe = rowsOf(rows);
  const list = (Array.isArray(fields) ? fields : [fields]).filter(field => typeof field === 'string' && field);
  if (!list.length) return safe.length ? 'ready' : 'empty';
  const present = presentCount(safe, list);
  if (!present) return 'empty';
  return present < safe.length * list.length ? 'partial' : 'ready';
}

export function sumPresent(values) {
  let total = 0;
  let any = false;
  for (const value of values) {
    const number = numericValue(value);
    if (number === null) continue;
    total += number;
    any = true;
  }
  return any ? total : null;
}

function compareItems(sort) {
  if (sort === 'value-asc') return (left, right) => left.value - right.value || left.label.localeCompare(right.label);
  if (sort === 'label') return (left, right) => left.label.localeCompare(right.label);
  return (left, right) => right.value - left.value || left.label.localeCompare(right.label);
}

/** Rows become one item per label with a share of the total. Missing values are skipped. */
export function shareItems(rows, component = {}, settings = {}) {
  const options = component.options ?? {};
  const labelField = typeof component.labelField === 'string' && component.labelField
    ? component.labelField
    : (typeof component.xField === 'string' ? component.xField : '');
  const valueField = typeof component.valueField === 'string' && component.valueField
    ? component.valueField
    : (typeof component.yField === 'string' ? component.yField : '');
  const safe = rowsOf(rows);
  const items = [];
  for (const row of safe) {
    const value = numericValue(row[valueField]);
    if (value === null) continue;
    const rawLabel = labelField ? String(row[labelField] ?? '').trim() : '';
    items.push({ label: labelField ? (rawLabel || 'Other') : '', value, row });
  }
  const sort = typeof options.sort === 'string' ? options.sort : (settings.defaultSort ?? 'value-desc');
  if (sort !== 'none') items.sort(compareItems(sort));
  const limit = Math.max(0, resolveLimit(options.limit, settings.limitDefault ?? 8));
  let kept = items;
  if (options.others === true && items.length > limit) {
    kept = items.slice(0, limit);
    const rest = items.slice(limit);
    const total = sumPresent(rest.map(item => item.value));
    if (total !== null) kept.push({ label: 'Other', value: total, row: {} });
  } else if (limit > 0) {
    kept = items.slice(0, limit);
  }
  const total = sumPresent(kept.map(item => item.value));
  return {
    items: kept.map(item => ({ ...item, share: total && total !== 0 ? item.value / total : null })),
    total,
    missing: safe.length - items.length
  };
}

export function dateKey(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value ?? '');
  const found = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return found ? found[1] : '';
}

function dayBefore(date) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() - 1);
  return next;
}

/** Counts back from the latest present day. A gap stops the count. */
export function streakFrom(rows, settings = {}) {
  const xField = typeof settings.xField === 'string' ? settings.xField : 'localDate';
  const yField = typeof settings.yField === 'string' ? settings.yField : 'value';
  const threshold = settings.threshold ?? null;
  const done = new Set();
  for (const row of rowsOf(rows)) {
    const key = dateKey(row[xField]);
    if (!key) continue;
    if (valuePresent(row[yField], threshold)) done.add(key);
  }
  const dates = [...done].sort();
  if (!dates.length) return { count: 0, anchor: null, lastDays: [] };
  const anchor = dates.at(-1);
  let count = 0;
  let cursor = new Date(`${anchor}T00:00:00Z`);
  while (done.has(dateKey(cursor))) {
    count += 1;
    cursor = dayBefore(cursor);
  }
  const lastDays = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const day = new Date(`${anchor}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() - offset);
    const key = dateKey(day);
    lastDays.push({ date: key, done: done.has(key) });
  }
  return { count, anchor, lastDays };
}

export function binValues(values, bins = 'auto') {
  const numbers = (Array.isArray(values) ? values : []).map(numericValue).filter(value => value !== null);
  if (!numbers.length) return [];
  let count = Number(bins);
  if (!Number.isFinite(count) || count <= 0) {
    count = Math.max(5, Math.min(20, Math.ceil(Math.log2(numbers.length) + 1)));
  }
  count = Math.max(1, Math.floor(count));
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  if (min === max) return [{ start: min, end: max, count: numbers.length, values: [...numbers] }];
  const step = (max - min) / count;
  const out = Array.from({ length: count }, (_, index) => ({
    start: min + index * step,
    end: min + (index + 1) * step,
    count: 0,
    values: []
  }));
  for (const value of numbers) {
    let index = Math.floor((value - min) / step);
    if (index < 0) index = 0;
    if (index >= count) index = count - 1;
    out[index].count += 1;
    out[index].values.push(value);
  }
  return out;
}

function quantile(sorted, fraction) {
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export function quantiles(values) {
  const numbers = (Array.isArray(values) ? values : []).map(numericValue).filter(value => value !== null).sort((left, right) => left - right);
  if (!numbers.length) return null;
  return {
    min: numbers[0],
    q1: quantile(numbers, 0.25),
    median: median(numbers),
    q3: quantile(numbers, 0.75),
    max: numbers.at(-1)
  };
}

export function waterfallSteps(rows, settings = {}) {
  const xField = typeof settings.xField === 'string' ? settings.xField : '';
  const yField = typeof settings.yField === 'string' ? settings.yField : '';
  const start = Number.isFinite(Number(settings.startValue)) ? Number(settings.startValue) : 0;
  const steps = [];
  let running = start;
  for (const row of rowsOf(rows)) {
    const value = numericValue(row[yField]);
    if (value === null) continue;
    const before = running;
    running += value;
    steps.push({
      label: xField ? String(row[xField] ?? '') : '',
      value,
      start: before,
      end: running,
      kind: value < 0 ? 'down' : 'up'
    });
  }
  if (!steps.length) return { steps: [], total: null };
  return { steps, total: running };
}

function placeTreemap(items, x, y, width, height, out) {
  const list = items.filter(item => item.value > 0);
  if (!list.length) return;
  if (list.length === 1) {
    out.push({ ...list[0], x, y, width, height });
    return;
  }
  const total = list.reduce((sum, item) => sum + item.value, 0);
  if (!(total > 0)) return;
  let accumulated = 0;
  let split = 1;
  let best = Number.POSITIVE_INFINITY;
  for (let index = 1; index < list.length; index += 1) {
    accumulated += list[index - 1].value;
    const difference = Math.abs(accumulated - total / 2);
    if (difference < best) {
      best = difference;
      split = index;
    }
  }
  const left = list.slice(0, split);
  const right = list.slice(split);
  const leftTotal = left.reduce((sum, item) => sum + item.value, 0);
  const ratio = leftTotal / total;
  if (width >= height) {
    const leftWidth = width * ratio;
    placeTreemap(left, x, y, leftWidth, height, out);
    placeTreemap(right, x + leftWidth, y, width - leftWidth, height, out);
  } else {
    const leftHeight = height * ratio;
    placeTreemap(left, x, y, width, leftHeight, out);
    placeTreemap(right, x, y + leftHeight, width, height - leftHeight, out);
  }
}

/** Slice-and-split rectangles. A group field keeps groups next to each other. */
export function treemapLayout(items, width, height) {
  const safe = (Array.isArray(items) ? items : []).filter(item => item && Number.isFinite(item.value) && item.value > 0);
  if (!safe.length) return [];
  const sorted = [...safe].sort((left, right) => right.value - left.value);
  const groups = new Map();
  for (const item of sorted) {
    const key = item.group ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const out = [];
  if (groups.size > 1) {
    const groupItems = [...groups.entries()].map(([group, list]) => ({
      group,
      value: list.reduce((sum, item) => sum + item.value, 0),
      list
    })).sort((left, right) => right.value - left.value);
    const placed = [];
    placeTreemap(groupItems, 0, 0, width, height, placed);
    for (const group of placed) placeTreemap(group.list, group.x, group.y, group.width, group.height, out);
    return out;
  }
  placeTreemap(sorted, 0, 0, width, height, out);
  return out;
}

export function runningTotal(values) {
  let total = 0;
  let any = false;
  return (Array.isArray(values) ? values : []).map(value => {
    const number = numericValue(value);
    if (number === null) return null;
    total += number;
    any = true;
    return any ? total : null;
  });
}

export function parseHour(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 0 || value > 24) return null;
    return Math.min(23, Math.floor(value));
  }
  const text = String(value ?? '');
  const clock = text.match(/(?:^|[T ])(\d{1,2}):(\d{2})/);
  if (clock) {
    const hour = Number(clock[1]);
    return hour >= 0 && hour <= 23 ? hour : null;
  }
  return null;
}

export function formatDuration(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return '—';
  const sign = seconds < 0 ? '−' : '';
  const total = Math.round(Math.abs(seconds));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.round((total % 3600) / 60);
    return `${sign}${hours}h${minutes ? ` ${minutes}m` : ''}`;
  }
  if (total >= 60) {
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return `${sign}${minutes}m${rest ? ` ${rest}s` : ''}`;
  }
  return `${sign}${total}s`;
}

export function formatNumber(value, component = {}, formatOverride = '') {
  if (value === null || value === undefined || value === '') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return String(value);
  const format = formatOverride || component.options?.format || 'number';
  const unit = typeof component.unit === 'string' ? component.unit : '';
  const withUnit = text => unit ? `${text} ${unit}` : text;
  const fixed = digits => new Intl.NumberFormat(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(numeric);
  if (format === 'currency') return formatValue(numeric, '', 'currency');
  if (format === 'integer') return withUnit(fixed(0));
  if (format === 'decimal1') return withUnit(fixed(1));
  if (format === 'decimal2') return withUnit(fixed(2));
  if (format === 'compact') return withUnit(new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(numeric));
  if (format === 'percent') {
    const percent = Math.abs(numeric) <= 1 ? numeric * 100 : numeric;
    return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(percent)}%`;
  }
  if (format === 'duration') {
    const field = typeof component.valueField === 'string' ? component.valueField : '';
    return formatDuration(/Ms$/.test(field) ? numeric / 1000 : numeric);
  }
  return formatValue(numeric, unit);
}

export function percentText(share) {
  if (!Number.isFinite(share)) return '—';
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(share * 100)}%`;
}

export function weekdayName(date) {
  return new Intl.DateTimeFormat(undefined, { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
}

/** The last `days` days as cells, aligned to the chosen first weekday. */
export function yearCells(rows, settings = {}) {
  const xField = typeof settings.xField === 'string' ? settings.xField : 'localDate';
  const yField = typeof settings.yField === 'string' ? settings.yField : '';
  const weekStart = settings.weekStart === 'sunday' ? 0 : 1;
  const days = Number.isFinite(Number(settings.days)) ? Math.max(1, Math.floor(Number(settings.days))) : 366;
  const values = new Map();
  for (const row of rowsOf(rows)) {
    const key = dateKey(row[xField]);
    if (!key) continue;
    values.set(key, numericValue(row[yField]));
  }
  const dates = [...values.keys()].sort();
  const end = dates.length ? dates.at(-1) : dateKey(settings.today ?? new Date());
  const endDate = new Date(`${end}T00:00:00Z`);
  const startDate = new Date(endDate);
  startDate.setUTCDate(startDate.getUTCDate() - (days - 1));
  const lead = (startDate.getUTCDay() - weekStart + 7) % 7;
  const gridStart = new Date(startDate);
  gridStart.setUTCDate(gridStart.getUTCDate() - lead);
  const cells = [];
  const cursor = new Date(gridStart);
  while (cursor <= endDate) {
    const key = dateKey(cursor);
    const present = values.has(key);
    cells.push({ date: key, value: present ? values.get(key) : null, present });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return { cells, start: dates[0] ?? dateKey(gridStart), end, weeks: Math.ceil(cells.length / 7) };
}
