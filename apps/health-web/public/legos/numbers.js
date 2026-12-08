/** Number pictures: a hero, a pair, a strip, a range, a top row, a countdown, and a streak. */

import { finish, node, paint, svgNode, titled } from './dom.js';
import { formatValue, shortPeriod } from './format.js';
import { sparkSvg } from './sparkline.js';
import {
  attachFootnote,
  emptyView,
  iconBadge,
  readableField,
  safeRows,
  textOf,
  toneColour,
  valueField
} from './common.js';
import { coverageOf, formatNumber, percentText, streakFrom, weekdayName } from './pure.js';
import { aggregate, change, comparisonPair, deltaTone, numericValue, optionChoice } from './stats.js';

const BASIS = {
  latest: 'Latest recorded',
  average: 'Period average',
  sum: 'Added up',
  min: 'Lowest recorded',
  max: 'Highest recorded',
  count: 'Recorded values',
  median: 'Median recorded'
};

function aggregationOf(component) {
  return optionChoice(component.options ?? {}, 'aggregation', ['latest', 'sum', 'average', 'min', 'max', 'count', 'median'], component.aggregation || 'latest');
}

function note(text) {
  return node('p', 'compose-note', text);
}

function bigValue(value, component, size = 'clamp(2.1rem, 5vw, 3.4rem)') {
  const metric = node('p', 'compose-kpi', value === null ? '—' : formatNumber(value, component));
  paint(metric, { 'font-size': size, 'line-height': '1', margin: '0', 'font-variant-numeric': 'tabular-nums' });
  return metric;
}

function deltaLine(component, rows, field, latest) {
  const mode = optionChoice(component.options ?? {}, 'delta', ['none', 'absolute', 'percent'], 'none');
  if (mode === 'none' || !field || latest === null) return null;
  const pair = comparisonPair(rows, field);
  const diff = change(pair.latest, pair.previous, mode);
  if (!diff) return null;
  const tone = deltaTone(diff.amount, optionChoice(component.options ?? {}, 'deltaGood', ['up', 'down', 'none'], 'none'));
  const line = node('p', 'compose-note kpi-delta', `${diff.text} from the previous value`);
  paint(line, {
    color: tone === 'good' ? 'var(--chat-good)' : tone === 'danger' ? 'var(--chat-danger)' : 'var(--chat-muted)',
    'font-variant-numeric': 'tabular-nums'
  });
  return line;
}

export function drawHero(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = valueField(component);
  const kind = aggregationOf(component);
  const value = field ? aggregate(safe, field, kind) : null;
  if (value === null) return emptyView(component, 'No recorded value yet — this is missing, not zero.', animate);
  const wrap = node('div');
  const head = node('div');
  paint(head, { display: 'flex', 'align-items': 'center', gap: '0.6rem', 'flex-wrap': 'wrap' });
  const icon = iconBadge(component);
  if (icon) head.append(icon);
  head.append(bigValue(value, component));
  const spark = optionChoice(options, 'spark', ['none', 'line', 'bars'], 'none');
  if (spark !== 'none' && field) {
    const values = safe.map(row => numericValue(row[field]));
    const tiny = sparkSvg(values, { bars: spark === 'bars', label: `${component.title || 'Trend'}: ${values.filter(item => item !== null).length} recorded` });
    if (tiny) head.append(tiny);
  }
  wrap.append(head);
  const words = textOf(component, 'text');
  if (words) wrap.append(node('p', 'compose-note', words));
  const delta = deltaLine(component, safe, field, value);
  if (delta) wrap.append(delta);
  const present = safe.filter(row => numericValue(row[field]) !== null).length;
  wrap.append(note(`${BASIS[kind] || 'Period value'} · ${present} of ${safe.length} rows`));
  return finish(attachFootnote(wrap, component), coverageOf(safe, field), animate);
}

export function drawPair(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const firstField = typeof component.valueField === 'string' ? component.valueField : '';
  const secondField = typeof component.secondField === 'string' ? component.secondField : '';
  if (!firstField || !secondField) return emptyView(component, 'Two fields are needed for a pair.', animate);
  const kind = aggregationOf(component);
  const first = aggregate(safe, firstField, kind);
  const second = aggregate(safe, secondField, kind);
  if (first === null && second === null) return emptyView(component, 'Neither value is recorded yet.', animate);
  const wrap = node('div');
  const strip = node('div');
  paint(strip, { display: 'grid', 'grid-template-columns': 'repeat(2, minmax(0, 1fr))', gap: '0.8rem' });
  const firstLabel = textOf(component, 'firstLabel') || readableField(firstField);
  const secondLabel = textOf(component, 'secondLabel') || readableField(secondField);
  for (const side of [
    { label: firstLabel, value: first, field: firstField },
    { label: secondLabel, value: second, field: secondField }
  ]) {
    const cell = node('div');
    cell.append(node('p', 'compose-note', side.label));
    cell.append(bigValue(side.value, { ...component, valueField: side.field }, 'clamp(1.5rem, 3.4vw, 2.4rem)'));
    strip.append(cell);
  }
  wrap.append(strip);
  const mode = optionChoice(options, 'delta', ['none', 'absolute', 'percent'], 'none');
  if (mode !== 'none' && first !== null && second !== null) {
    const diff = change(second, first, mode);
    if (diff) {
      const tone = deltaTone(diff.amount, optionChoice(options, 'deltaGood', ['up', 'down', 'none'], 'none'));
      const line = node('p', 'compose-note kpi-delta', `${diff.text} between the two`);
      paint(line, {
        color: tone === 'good' ? 'var(--chat-good)' : tone === 'danger' ? 'var(--chat-danger)' : 'var(--chat-muted)',
        'font-variant-numeric': 'tabular-nums'
      });
      wrap.append(line);
    }
  }
  const missing = [first, second].filter(value => value === null).length;
  if (missing) wrap.append(note(`${missing} of 2 values missing — shown as a gap, not zero`));
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawStatRow(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const fields = Array.isArray(component.valueFields) ? component.valueFields.filter(field => typeof field === 'string') : [];
  if (!fields.length) return emptyView(component, 'No value fields chosen.', animate);
  const labels = Array.isArray(component.labels) ? component.labels : [];
  const kind = aggregationOf(component);
  const strip = node('div');
  paint(strip, {
    display: 'grid',
    'grid-template-columns': `repeat(${Math.min(5, Math.max(3, fields.length))}, minmax(0, 1fr))`,
    gap: '0.55rem'
  });
  let present = 0;
  fields.slice(0, 5).forEach((field, index) => {
    const value = aggregate(safe, field, kind);
    if (value !== null) present += 1;
    const cell = node('div');
    paint(cell, { padding: '0.45rem 0.5rem', 'border-radius': '0.6rem', background: 'color-mix(in srgb, var(--viz-1, var(--chat-plot)) 5%, transparent)' });
    cell.append(node('p', 'compose-note', String(labels[index] ?? readableField(field))));
    cell.append(bigValue(value, { ...component, valueField: field }, 'clamp(1.1rem, 2.4vw, 1.7rem)'));
    strip.append(cell);
  });
  if (!present) return emptyView(component, 'None of these numbers are recorded yet.', animate);
  return finish(attachFootnote(strip, component), present < fields.slice(0, 5).length ? 'partial' : 'ready', animate);
}

export function drawRange(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = valueField(component);
  if (!field) return emptyView(component, 'No value field chosen.', animate);
  const entries = safe.map((row, index) => ({ value: numericValue(row[field]), row, index, sortKey: String(row[component.xField] ?? '') }))
    .filter(entry => entry.value !== null);
  if (!entries.length) return emptyView(component, 'No recorded values in this period.', animate);
  const ordered = component.xField ? [...entries].sort((left, right) => left.sortKey.localeCompare(right.sortKey)) : entries;
  const latest = ordered.at(-1).value;
  const values = entries.map(entry => entry.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const wrap = node('div');
  const head = node('div');
  paint(head, { display: 'flex', 'align-items': 'baseline', 'justify-content': 'space-between', gap: '0.5rem', 'font-variant-numeric': 'tabular-nums' });
  head.append(node('span', 'compose-note', `${formatNumber(min, component)}`), node('strong', '', formatNumber(latest, component)), node('span', 'compose-note', `${formatNumber(max, component)}`));
  const track = node('div', 'compose-bar-track');
  paint(track, { position: 'relative', height: '0.7rem' });
  const latestRatio = (latest - min) / span;
  const marker = node('span');
  paint(marker, {
    position: 'absolute',
    top: '-0.25rem',
    bottom: '-0.25rem',
    width: '0.28rem',
    'border-radius': '999px',
    background: 'var(--viz-1, var(--chat-plot))',
    left: `calc(${Math.max(0, Math.min(100, latestRatio * 100))}% - 0.14rem)`
  });
  marker.title = `Latest ${formatNumber(latest, component)}`;
  track.append(marker);
  wrap.append(head, track);
  wrap.append(note(`Lowest ${formatNumber(min, component)}, highest ${formatNumber(max, component)}. The marker is the latest value.`));
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawTop(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const label = typeof component.labelField === 'string' ? component.labelField : '';
  const field = valueField(component);
  if (!label || !field) return emptyView(component, 'A label and a value are needed.', animate);
  const items = [];
  for (const row of safe) {
    const value = numericValue(row[field]);
    if (value === null) continue;
    items.push({ label: String(row[label] ?? ''), value });
  }
  if (!items.length) return emptyView(component, 'No recorded values in this period.', animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'value-desc');
  if (sort === 'value-asc') items.sort((left, right) => left.value - right.value || left.label.localeCompare(right.label));
  else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  else items.sort((left, right) => right.value - left.value || left.label.localeCompare(right.label));
  const top = items[0];
  const total = items.reduce((sum, item) => sum + item.value, 0);
  const share = total ? top.value / total : null;
  const wrap = node('div');
  wrap.append(node('p', 'compose-note', top.label));
  wrap.append(bigValue(top.value, component));
  if (share !== null) wrap.append(note(`${percentText(share)} of ${formatNumber(total, component)} across ${items.length} rows`));
  return finish(attachFootnote(wrap, component), items.length < safe.length ? 'partial' : 'ready', animate);
}

export function drawCountdown(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const field = valueField(component);
  const until = textOf(component, 'untilDate');
  if (until) {
    const target = new Date(`${until.slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(target.getTime())) return emptyView(component, 'That date cannot be read.', animate);
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
    const days = Math.ceil((target - today) / 86400000);
    const wrap = node('div');
    wrap.append(bigValue(Math.abs(days), { ...component, options: { ...(options || {}), format: 'integer' } }));
    wrap.append(node('p', 'compose-note', days > 0 ? `${days} day${days === 1 ? '' : 's'} to go` : days === 0 ? 'Today' : `${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago`));
    return finish(attachFootnote(wrap, component), 'ready', animate);
  }
  let target = Number(component.target);
  if (!Number.isFinite(target) && typeof component.targetField === 'string') {
    const values = safe.map(row => numericValue(row[component.targetField])).filter(value => value !== null);
    target = values.length ? values.at(-1) : Number.NaN;
  }
  const kind = aggregationOf(component);
  const value = field ? aggregate(safe, field, kind) : null;
  if (!Number.isFinite(target)) return emptyView(component, 'Add a target to count down from.', animate);
  if (value === null) return emptyView(component, 'No recorded value yet — this is missing, not zero.', animate);
  const left = target - value;
  const wrap = node('div');
  wrap.append(bigValue(left, { ...component, valueField: field }));
  wrap.append(node('p', 'compose-note', left >= 0 ? `left of ${formatNumber(target, component)}` : `${formatNumber(Math.abs(left), component)} over ${formatNumber(target, component)}`));
  const ratio = target > 0 ? Math.max(0, Math.min(1, value / target)) : null;
  if (ratio !== null) {
    const track = node('div', 'compose-bar-track');
    paint(track, { position: 'relative' });
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', String(target));
    track.setAttribute('aria-valuenow', String(Math.max(0, Math.min(target, value))));
    track.setAttribute('aria-label', `${formatNumber(value, component)} of ${formatNumber(target, component)}`);
    const fill = node('div', 'compose-bar-fill');
    paint(fill, { width: `${ratio * 100}%` });
    track.append(fill);
    wrap.append(track);
  }
  return finish(attachFootnote(wrap, component), safe.some(row => field && numericValue(row[field]) === null) ? 'partial' : 'ready', animate);
}

export function drawStreak(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = safeRows(rows);
  const xField = typeof component.xField === 'string' ? component.xField : 'localDate';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  if (!yField) return emptyView(component, 'No value field chosen.', animate);
  const streak = streakFrom(safe, { xField, yField, threshold: component.threshold });
  if (!safe.length) return emptyView(component, 'No records in this period.', animate);
  const wrap = node('div');
  wrap.append(bigValue(streak.count, { ...component, options: { ...(options || {}), format: 'integer' }, valueField: yField }));
  wrap.append(node('p', 'compose-note', streak.count === 1 ? 'day in a row' : 'days in a row'));
  const dots = node('div');
  paint(dots, { display: 'flex', gap: '0.35rem', 'margin-top': '0.5rem', 'align-items': 'center' });
  const labelMode = optionChoice(options, 'cellLabel', ['none', 'value', 'day'], 'none');
  for (const day of streak.lastDays) {
    const cell = node('span', '');
    paint(cell, {
      width: '1.1rem',
      height: '1.1rem',
      'border-radius': '999px',
      display: 'inline-flex',
      'align-items': 'center',
      'justify-content': 'center',
      'font-size': '0.58rem',
      background: day.done ? 'var(--viz-1, var(--chat-plot))' : 'var(--chat-track)',
      color: day.done ? 'var(--chat-on-fill, #fff)' : 'var(--chat-muted)'
    });
    if (labelMode === 'day') cell.textContent = weekdayName(day.date).slice(0, 1);
    cell.title = `${shortPeriod(day.date)}: ${day.done ? 'recorded' : 'no entry'}`;
    cell.setAttribute('role', 'img');
    cell.setAttribute('aria-label', cell.title);
    dots.append(cell);
  }
  wrap.append(dots);
  if (!streak.count) wrap.append(note('No consecutive days recorded. A gap stops the count.'));
  return finish(attachFootnote(wrap, component), coverageOf(safe, [xField, yField]), animate);
}

export function rangeValues(rows, field) {
  const values = safeRows(rows).map(row => numericValue(row[field])).filter(value => value !== null);
  if (!values.length) return null;
  return { min: Math.min(...values), max: Math.max(...values), latest: values.at(-1) };
}

export function formatBasis(kind) {
  return BASIS[kind] || 'Period value';
}

export function toneFor(value, good) {
  if (!Number.isFinite(value) || value === 0) return 'var(--chat-muted)';
  return toneColour(good === 'down' ? value < 0 ? 'good' : 'danger' : value > 0 ? 'good' : 'danger');
}

export function markerSvg(x, y, label) {
  const marker = svgNode('circle', { cx: x, cy: y, r: '4', fill: 'var(--viz-1, var(--chat-plot))' });
  titled(marker, label);
  return marker;
}

export function labelText(value, component) {
  return formatValue(value, component.unit || '');
}
