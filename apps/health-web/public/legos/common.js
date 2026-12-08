/** Small shared pieces for the drawings. Sizes go through setProperty, never a style attribute. */
/* global document, Event */

import { finish, node, paint } from './dom.js';
import { emptyCopy } from './format.js';
import { hasIcon, iconSvg } from './icons.js';
import { coverageOf, formatNumber, rowsOf } from './pure.js';

export const EMPTY = 'No records in this period. Missing is not zero.';

export function safeRows(rows) {
  return rowsOf(rows);
}

export function valueField(component) {
  if (typeof component?.valueField === 'string') return component.valueField;
  if (typeof component?.yField === 'string') return component.yField;
  return '';
}

export function labelField(component) {
  if (typeof component?.labelField === 'string') return component.labelField;
  if (typeof component?.xField === 'string') return component.xField;
  return '';
}

export function numberText(value, component, formatOverride = '') {
  return formatNumber(value, component, formatOverride);
}

export function readableField(name) {
  const text = String(name ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

export function textOf(component, ...keys) {
  for (const key of keys) {
    const value = component?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export function listOf(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) return value.split(',').map(part => part.trim()).filter(Boolean);
  return [];
}

export function numberList(value) {
  return listOf(value).map(entry => Number(entry)).filter(entry => Number.isFinite(entry));
}

export function iconFor(component) {
  const name = component?.options?.icon;
  return typeof name === 'string' && hasIcon(name) ? iconSvg(name) : null;
}

export function toneColour(tone) {
  if (tone === 'good') return 'var(--chat-good, var(--viz-2, #2f9e62))';
  if (tone === 'warn') return 'var(--chat-warn, #b8791b)';
  if (tone === 'danger') return 'var(--chat-danger, #c43838)';
  if (tone === 'neutral') return 'var(--chat-muted, var(--chat-plot))';
  return 'var(--viz-1, var(--chat-plot))';
}

export function toneWash(tone) {
  return `color-mix(in srgb, ${toneColour(tone)} 12%, transparent)`;
}

export function emptyView(component, fallback = EMPTY, animate = true) {
  const wrap = node('div', 'compose-empty');
  wrap.append(node('p', 'compose-empty-state', emptyCopy(component, fallback)));
  return finish(wrap, 'empty', animate);
}

export function emptyCard(component, fallback = EMPTY) {
  return node('p', 'compose-empty-state', emptyCopy(component, fallback));
}

export function footnote(component) {
  const value = component?.options?.footnote;
  return typeof value === 'string' && value.trim() ? node('p', 'compose-note', value.trim()) : null;
}

export function attachFootnote(wrap, component) {
  const note = footnote(component);
  if (note) wrap.append(note);
  return wrap;
}

export function titleOf(component, fallback = '') {
  return textOf(component, 'title', 'subtitle') || fallback;
}

export function stateFor(component, rows, fields) {
  return coverageOf(rows, fields || valueField(component));
}

export function finishFor(element, component, rows, fields, animate) {
  const state = stateFor(component, rows, fields);
  return finish(attachFootnote(element, component), state, animate);
}

export function submitChat(text) {
  const clean = String(text ?? '').trim();
  if (!clean) return;
  const box = document.querySelector('#compose-request');
  if (!box) return;
  box.value = clean;
  box.focus?.();
  const form = box.form || document.querySelector('#compose-form');
  if (form?.requestSubmit) {
    form.requestSubmit();
    return;
  }
  if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

export function askButton(label, message) {
  const button = node('button', '', label);
  button.type = 'button';
  button.addEventListener('click', () => submitChat(message));
  return button;
}

export function buttonRow() {
  const row = node('div', 'compose-asks');
  paint(row, { display: 'flex', 'flex-wrap': 'wrap', gap: '0.45rem', 'align-items': 'center' });
  return row;
}

export function pillButton(text, tone = 'accent') {
  const button = node('button', '', text);
  button.type = 'button';
  paint(button, {
    'border-radius': '999px',
    'border-color': `color-mix(in srgb, ${toneColour(tone)} 45%, transparent)`,
    color: toneColour(tone),
    background: toneWash(tone)
  });
  return button;
}

export function iconBadge(component, fallbackName = '') {
  const icon = iconFor(component) || (fallbackName && hasIcon(fallbackName) ? iconSvg(fallbackName) : null);
  if (!icon) return null;
  paint(icon, { 'flex-shrink': '0' });
  return icon;
}

export function gridStyle(columns) {
  return {
    display: 'grid',
    'grid-template-columns': `repeat(${Math.max(1, Number(columns) || 1)}, minmax(0, 1fr))`,
    gap: '0.55rem'
  };
}

export function barTrack() {
  const track = node('div', 'compose-bar-track');
  paint(track, { position: 'relative' });
  return track;
}

export function fillBar(ratio, colour) {
  const fill = node('div', 'compose-bar-fill');
  paint(fill, {
    width: `${Math.max(0, Math.min(100, ratio * 100))}%`,
    background: colour || 'var(--chat-fill, var(--viz-1))'
  });
  return fill;
}

export function targetTick(ratio, label) {
  const mark = node('span', '');
  paint(mark, {
    position: 'absolute',
    top: '-2px',
    bottom: '-2px',
    width: '0',
    left: `${Math.max(0, Math.min(100, ratio * 100))}%`,
    'border-left': '2px solid var(--chat-ink, currentColor)'
  });
  mark.title = label;
  return mark;
}

export function safeImageSource(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || /[\s\\]/.test(text) || text.startsWith('//')) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return /^https?:\/\//i.test(text) ? text : '';
  return text;
}

export function imageFor(value) {
  const src = safeImageSource(value);
  if (!src) return null;
  const image = node('img');
  image.src = src;
  image.alt = '';
  image.loading = 'lazy';
  paint(image, { width: '2rem', height: '2rem', 'border-radius': '0.45rem', 'object-fit': 'cover', 'flex-shrink': '0' });
  return image;
}

export function divider() {
  const line = node('div');
  paint(line, { height: '1px', background: 'var(--chat-rule, var(--chat-border))', margin: '0.5rem 0' });
  return line;
}
