/** Words: a callout, a live sentence, tags, a divider, and the friendly empty card. */

import { finish, node, paint } from './dom.js';
import { emptyCopy } from './format.js';
import {
  askButton,
  attachFootnote,
  buttonRow,
  emptyView,
  iconBadge,
  listOf,
  readableField,
  safeRows,
  textOf,
  toneColour,
  toneWash,
  valueField
} from './common.js';
import { formatNumber, rowsOf } from './pure.js';
import { aggregate, numericValue, optionChoice, resolveLimit } from './stats.js';

function textSize(component) {
  const size = optionChoice(component.options ?? {}, 'textSize', ['small', 'regular', 'large', 'display'], 'regular');
  if (size === 'small') return '0.92rem';
  if (size === 'large') return 'clamp(1.15rem, 2.4vw, 1.55rem)';
  if (size === 'display') return 'clamp(1.7rem, 4vw, 2.7rem)';
  return '1rem';
}

export function drawCallout(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const body = textOf(component, 'text');
  const title = textOf(component, 'title');
  if (!body && !title) return emptyView(component, 'Nothing to say yet.', animate);
  const wrap = node('div', 'compose-callout');
  const tone = toneColour(optionChoice(options, 'tone', ['accent', 'good', 'warn', 'danger', 'neutral'], 'accent'));
  paint(wrap, {
    display: 'flex',
    gap: '0.7rem',
    'align-items': 'flex-start',
    padding: '0.8rem 0.95rem',
    'border-left': `4px solid ${tone}`,
    'border-radius': '0.75rem',
    background: toneWash(optionChoice(options, 'tone', ['accent', 'good', 'warn', 'danger', 'neutral'], 'accent'))
  });
  const icon = iconBadge(component, 'info');
  if (icon) {
    paint(icon, { color: tone, 'margin-top': '0.1rem' });
    wrap.append(icon);
  }
  const words = node('div');
  if (title) words.append(node('strong', '', title));
  if (body) {
    const paragraph = node('p', '', body);
    paint(paragraph, { margin: title ? '0.15rem 0 0' : '0' });
    words.append(paragraph);
  }
  wrap.append(words);
  wrap.setAttribute('role', 'note');
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawSentence(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const template = textOf(component, 'template', 'text');
  const safe = safeRows(rows);
  if (!template) return emptyView(component, 'No sentence to show.', animate);
  const aggregation = optionChoice(options, 'aggregation', ['latest', 'sum', 'average', 'min', 'max', 'count', 'median'], component.aggregation || 'latest');
  let found = 0;
  let missing = 0;
  const body = template.replace(/\{([A-Za-z0-9_]+)\}/g, (_, name) => {
    const value = aggregate(safe, name, aggregation);
    if (value === null) {
      missing += 1;
      return '—';
    }
    found += 1;
    return formatNumber(value, component);
  });
  if (!found && missing) return emptyView(component, 'The numbers this sentence needs are not recorded.', animate);
  const wrap = node('div');
  const sentence = node('p', 'compose-sentence', body);
  paint(sentence, {
    'font-size': textSize(component),
    'line-height': '1.45',
    margin: '0',
    'text-align': optionChoice(options, 'align', ['start', 'center'], 'start') === 'center' ? 'center' : 'start'
  });
  wrap.append(sentence);
  if (missing) wrap.append(node('p', 'compose-note', `${missing} value${missing === 1 ? '' : 's'} missing — shown as a gap, not zero`));
  return finish(attachFootnote(wrap, component), missing ? 'partial' : 'ready', animate);
}

export function drawTags(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const field = typeof component.labelField === 'string' ? component.labelField : '';
  const numericField = typeof component.valueField === 'string' ? component.valueField : '';
  const safe = safeRows(rows);
  if (!field) return emptyView(component, 'No label field chosen.', animate);
  const items = [];
  for (const row of safe) {
    const label = String(row[field] ?? '').trim();
    if (!label) continue;
    items.push({ label, value: numericField ? numericValue(row[numericField]) : null });
  }
  if (!items.length) return emptyView(component, EMPTY_TAGS, animate);
  const sort = optionChoice(options, 'sort', ['none', 'value-desc', 'value-asc', 'label'], 'none');
  if (sort === 'value-desc') items.sort((left, right) => (right.value ?? Number.NEGATIVE_INFINITY) - (left.value ?? Number.NEGATIVE_INFINITY) || left.label.localeCompare(right.label));
  else if (sort === 'value-asc') items.sort((left, right) => (left.value ?? Number.POSITIVE_INFINITY) - (right.value ?? Number.POSITIVE_INFINITY) || left.label.localeCompare(right.label));
  else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  const limit = resolveLimit(options.limit, items.length);
  const shown = items.slice(0, limit);
  const wrap = node('div');
  paint(wrap, { display: 'flex', 'flex-wrap': 'wrap', gap: '0.4rem', 'align-items': 'center' });
  for (const item of shown) {
    const pill = node('span', 'compose-tag', item.label);
    paint(pill, {
      display: 'inline-flex',
      'align-items': 'baseline',
      gap: '0.35rem',
      padding: '0.18rem 0.55rem',
      'border-radius': '999px',
      background: 'color-mix(in srgb, var(--viz-1, var(--chat-plot)) 12%, transparent)',
      border: '1px solid color-mix(in srgb, var(--viz-1, var(--chat-plot)) 28%, transparent)'
    });
    if (item.value !== null) pill.append(node('strong', '', formatNumber(item.value, component)));
    wrap.append(pill);
  }
  if (items.length > shown.length) wrap.append(node('span', 'compose-note', `+${items.length - shown.length} more`));
  return finish(attachFootnote(wrap, component), items.length !== safe.length ? 'partial' : 'ready', animate);
}

const EMPTY_TAGS = 'No labels in this period.';

export function drawDivider(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const label = textOf(component, 'text');
  const wrap = node('div');
  if (!label) {
    const line = node('div');
    paint(line, { height: '1px', background: 'var(--chat-rule, var(--chat-border))' });
    wrap.append(line);
    return finish(wrap, 'ready', animate);
  }
  paint(wrap, { display: 'flex', 'align-items': 'center', gap: '0.6rem' });
  const left = node('span');
  const right = node('span');
  const rule = { flex: '1 1 auto', height: '1px', background: 'var(--chat-rule, var(--chat-border))' };
  paint(left, rule);
  paint(right, rule);
  wrap.append(left, node('span', 'compose-note', label), right);
  return finish(wrap, 'ready', animate);
}

export function drawEmpty(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const asks = listOf(component.asks);
  const message = textOf(component, 'text') || emptyCopy(component, 'Nothing here yet.');
  const wrap = node('div', 'compose-empty-card');
  paint(wrap, {
    display: 'flex',
    'flex-direction': 'column',
    gap: '0.5rem',
    'align-items': 'flex-start',
    padding: '0.9rem 1rem',
    'border-radius': '0.85rem',
    border: '1px dashed var(--chat-dash, var(--chat-border))',
    background: 'color-mix(in srgb, var(--viz-1, var(--chat-plot)) 5%, transparent)'
  });
  const icon = iconBadge(component, 'sparkle');
  if (icon) {
    paint(icon, { color: 'var(--viz-1, var(--chat-plot))' });
    wrap.append(icon);
  }
  wrap.append(node('p', '', message));
  if (asks.length) {
    const row = buttonRow();
    for (const ask of asks) {
      const text = typeof ask === 'string' ? ask : String(ask?.label ?? ask?.text ?? '');
      if (text) row.append(askButton(text, text));
    }
    if (row.childElementCount) wrap.append(row);
  }
  return finish(attachFootnote(wrap, component), 'empty', animate);
}

export function sentenceFields(template) {
  const fields = [];
  for (const match of String(template ?? '').matchAll(/\{([A-Za-z0-9_]+)\}/g)) fields.push(match[1]);
  return [...new Set(fields)];
}

export function tagLabels(rows, field) {
  return rowsOf(rows).map(row => String(row[field] ?? '')).filter(Boolean);
}

export function fieldHint(component) {
  return readableField(valueField(component) || '');
}
