/** Input pictures fill the chat box and submit it. Nothing here writes a record. */

import { finish, node, paint } from './dom.js';
import { formatValue } from './format.js';
import {
  attachFootnote,
  askButton,
  buttonRow,
  emptyView,
  listOf,
  numberText,
  pillButton,
  safeRows,
  submitChat,
  textOf,
  valueField
} from './common.js';
import { formatDuration, formatNumber } from './pure.js';
import { aggregate, numericValue, optionChoice } from './stats.js';

function trackerOf(component) {
  return textOf(component, 'tracker', 'title') || 'this';
}

function logMessage(component, value) {
  const unit = typeof component.unit === 'string' && component.unit ? ` ${component.unit}` : '';
  return `Log ${trackerOf(component)}: ${value}${unit}. Ask me to confirm before you save.`;
}

function presetOf(preset, index) {
  if (preset && typeof preset === 'object') {
    const value = Number(preset.value ?? preset.amount ?? preset.quantity);
    const label = String(preset.label ?? preset.text ?? preset.value ?? preset.amount ?? `Option ${index + 1}`);
    return { value: Number.isFinite(value) ? value : null, label };
  }
  if (typeof preset === 'number' && Number.isFinite(preset)) return { value: preset, label: formatNumber(preset, { options: { format: 'integer' } }) };
  const text = String(preset ?? '').trim();
  const number = Number.parseFloat(text.replace(/[^0-9.+-]/g, ''));
  return { value: Number.isFinite(number) ? number : null, label: text };
}

export function drawQuickAdd(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const presets = Array.isArray(component.presets) ? component.presets : listOf(component.presets);
  if (!presets.length) return emptyView(component, 'No quick amounts set up yet.', animate);
  const wrap = node('div');
  const row = buttonRow();
  presets.forEach((preset, index) => {
    const value = presetOf(preset, index);
    if (!value.label) return;
    const label = value.value === null ? value.label : `+${formatNumber(value.value, component)}${component.unit ? ` ${component.unit}` : ''}`;
    row.append(askButton(label, logMessage(component, value.value === null ? value.label : formatNumber(value.value, component))));
  });
  if (!row.childElementCount) return emptyView(component, 'No quick amounts set up yet.', animate);
  wrap.append(row);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawAsks(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const asks = Array.isArray(component.asks) ? component.asks : listOf(component.asks);
  if (!asks.length) return emptyView(component, 'No questions ready yet.', animate);
  const wrap = node('div');
  const row = buttonRow();
  for (const ask of asks) {
    const text = typeof ask === 'string' ? ask : String(ask?.text ?? ask?.label ?? '');
    if (!text.trim()) continue;
    const label = typeof ask === 'object' && ask?.label ? String(ask.label) : text;
    row.append(askButton(label, text));
  }
  if (!row.childElementCount) return emptyView(component, 'No questions ready yet.', animate);
  wrap.append(row);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

function currentValue(component, rows) {
  const field = valueField(component);
  if (!field) return null;
  return aggregate(safeRows(rows), field, 'latest');
}

export function drawStepper(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const step = Number.isFinite(Number(options.step)) && Number(options.step) > 0 ? Number(options.step) : 1;
  const min = Number.isFinite(Number(options.min)) ? Number(options.min) : Number.NEGATIVE_INFINITY;
  const max = Number.isFinite(Number(options.max)) ? Number(options.max) : Number.POSITIVE_INFINITY;
  let value = currentValue(component, rows);
  if (value === null) value = min !== Number.NEGATIVE_INFINITY ? min : 0;
  const wrap = node('div');
  const row = node('div');
  paint(row, { display: 'grid', 'grid-template-columns': 'auto 1fr auto', gap: '0.45rem', 'align-items': 'center' });
  const minus = pillButton('−', 'neutral');
  const plus = pillButton('+', 'accent');
  const display = node('strong', '', numberText(value, component));
  paint(display, { 'text-align': 'center', 'font-size': '1.35rem', 'font-variant-numeric': 'tabular-nums' });
  const apply = direction => {
    const next = Math.max(min, Math.min(max, value + direction * step));
    value = next;
    display.textContent = numberText(value, component);
    submitChat(logMessage(component, numberText(value, component)));
  };
  minus.addEventListener('click', () => apply(-1));
  plus.addEventListener('click', () => apply(1));
  row.append(minus, display, plus);
  wrap.append(row);
  const field = valueField(component);
  if (field && !safeRows(rows).some(row => numericValue(row[field]) !== null)) {
    wrap.append(node('p', 'compose-note', 'No value recorded yet — the stepper starts from zero.'));
  }
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawSlider(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const min = Number.isFinite(Number(options.min)) ? Number(options.min) : 0;
  const max = Number.isFinite(Number(options.max)) && Number(options.max) > min ? Number(options.max) : 100;
  const step = Number.isFinite(Number(options.step)) && Number(options.step) > 0 ? Number(options.step) : 1;
  const wrap = node('div');
  const row = node('div');
  paint(row, { display: 'flex', 'align-items': 'center', gap: '0.6rem' });
  const input = node('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(Math.round((min + max) / 2));
  paint(input, { flex: '1 1 auto' });
  const display = node('strong', '', numberText(Number(input.value), component));
  paint(display, { 'font-variant-numeric': 'tabular-nums', 'min-width': '3rem', 'text-align': 'right' });
  input.addEventListener('input', () => { display.textContent = numberText(Number(input.value), component); });
  input.addEventListener('change', () => submitChat(logMessage(component, numberText(Number(input.value), component))));
  row.append(input, display);
  wrap.append(row);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawToggle(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const wrap = node('div');
  const button = pillButton('Done today', 'good');
  button.setAttribute('aria-pressed', 'false');
  button.addEventListener('click', () => {
    const pressed = button.getAttribute('aria-pressed') === 'true';
    button.setAttribute('aria-pressed', pressed ? 'false' : 'true');
    button.textContent = pressed ? 'Done today' : 'Done today ✓';
    if (!pressed) submitChat(logMessage(component, 'done today'));
  });
  wrap.append(button);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawRating(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const icon = optionChoice(options, 'ratingIcon', ['star', 'face', 'dot'], 'star');
  const max = Number(optionChoice(options, 'ratingMax', ['5', '10'], '5'));
  const marks = icon === 'star' ? '★' : icon === 'face' ? '☺' : '●';
  const wrap = node('div');
  const row = buttonRow();
  const buttons = [];
  for (let index = 1; index <= max; index += 1) {
    const button = node('button', '', marks);
    button.type = 'button';
    paint(button, { border: '0', background: 'transparent', color: 'var(--chat-muted)', 'font-size': '1.35rem', 'line-height': '1', cursor: 'pointer', padding: '0 0.1rem' });
    button.setAttribute('aria-label', `${index} of ${max}`);
    button.addEventListener('click', () => {
      buttons.forEach((other, otherIndex) => paint(other, { color: otherIndex < index ? 'var(--viz-1, var(--chat-plot))' : 'var(--chat-muted)' }));
      submitChat(logMessage(component, `${index} out of ${max}`));
    });
    buttons.push(button);
    row.append(button);
  }
  wrap.append(row);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

function choiceValues(component, rows) {
  const listed = Array.isArray(component.choices) ? component.choices : listOf(component.choices);
  if (listed.length) return listed.map(value => String(value)).filter(Boolean);
  const fields = ['choice', 'value', 'label', 'name'];
  for (const field of fields) {
    const values = [...new Set(safeRows(rows).map(row => String(row[field] ?? '').trim()).filter(Boolean))];
    if (values.length) return values;
  }
  return [];
}

export function drawChoice(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const values = choiceValues(component, rows);
  if (!values.length) return emptyView(component, 'This tracker has no choices yet.', animate);
  const wrap = node('div');
  const row = buttonRow();
  for (const value of values) row.append(askButton(value, logMessage(component, value)));
  wrap.append(row);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawTimer(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const wrap = node('div');
  const row = node('div');
  paint(row, { display: 'flex', 'align-items': 'center', gap: '0.6rem', 'flex-wrap': 'wrap' });
  const display = node('strong', '', '0:00');
  paint(display, { 'font-size': '1.5rem', 'font-variant-numeric': 'tabular-nums' });
  const start = pillButton('Start', 'good');
  const stop = pillButton('Stop', 'danger');
  stop.disabled = true;
  let startedAt = null;
  let handle = null;
  const paintTime = () => {
    const seconds = startedAt === null ? 0 : Math.max(0, Math.round((Date.now() - startedAt) / 1000));
    display.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    return seconds;
  };
  start.addEventListener('click', () => {
    if (startedAt !== null) return;
    startedAt = Date.now();
    start.disabled = true;
    stop.disabled = false;
    paintTime();
    handle = globalThis.setInterval(paintTime, 1000);
  });
  stop.addEventListener('click', () => {
    if (startedAt === null) return;
    const seconds = paintTime();
    globalThis.clearInterval(handle);
    handle = null;
    startedAt = null;
    start.disabled = false;
    stop.disabled = true;
    display.textContent = formatDuration(seconds);
    submitChat(logMessage(component, formatDuration(seconds)));
  });
  row.append(start, stop, display);
  wrap.append(row);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function presetList(value) {
  return (Array.isArray(value) ? value : listOf(value)).map((preset, index) => presetOf(preset, index));
}

export function formatAskValue(value, component) {
  return value === null ? '' : formatValue(value, component?.unit || '');
}
