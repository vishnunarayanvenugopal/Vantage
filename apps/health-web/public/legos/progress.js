/** A bar or a ring against a target. A missing value does not fill the shape. */

import { finish, node, paint } from './dom.js';
import { formatValue } from './format.js';
import { aggregate, numericValue } from './stats.js';

function reading(component, rows) {
  const field = component.valueField || component.yField;
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  const value = typeof field === 'string' ? aggregate(safe, field, 'latest') : null;
  const present = typeof field === 'string' ? safe.filter(row => numericValue(row[field]) !== null).length : 0;
  const target = Number(component.target);
  const ratio = value !== null && target > 0 ? Math.max(0, Math.min(1, value / target)) : null;
  return { value, target, ratio, present, total: safe.length };
}

function targetNote(component, target) {
  if (target > 0) return `Target ${formatValue(target, component.unit)}`;
  return 'Set a target';
}

export function drawProgress(component, rows) {
  const animate = component.options?.animate !== false;
  const { value, target, ratio, present, total } = reading(component, rows);
  const wrap = node('div', 'compose-progress-block');
  const metric = node('p', 'compose-kpi', value === null ? '—' : formatValue(value, component.unit));
  paint(metric, { 'font-variant-numeric': 'tabular-nums' });
  wrap.append(metric);
  const track = node('div', 'compose-bar-track');
  if (ratio !== null) {
    const fill = node('div', 'compose-bar-fill');
    paint(fill, { width: `${ratio * 100}%` });
    fill.title = `${formatValue(value, component.unit)} of ${formatValue(target, component.unit)}`;
    track.append(fill);
  }
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', String(target > 0 ? target : 100));
  if (value !== null) {
    track.setAttribute('aria-valuenow', String(value));
  }
  track.setAttribute('aria-label', value === null ? 'No recorded value. Missing, not zero.' : `${formatValue(value, component.unit)} of ${target > 0 ? formatValue(target, component.unit) : 'the target'}`);
  wrap.append(track, node('p', 'compose-note kpi-basis', value === null ? 'No recorded value — this is missing, not zero' : targetNote(component, target)));
  const state = value === null ? 'empty' : present < total ? 'partial' : 'ready';
  return finish(wrap, state, animate);
}

export function drawRing(component, rows) {
  const animate = component.options?.animate !== false;
  const { value, target, ratio, present, total } = reading(component, rows);
  const wrap = node('div', 'compose-progress-block');
  const label = value === null ? '—' : target > 0 ? `${Math.round(ratio * 100)}%` : formatValue(value, component.unit);
  const ring = node('div', 'compose-ring', label);
  paint(ring, { 'font-variant-numeric': 'tabular-nums' });
  ring.setAttribute('role', target > 0 ? 'progressbar' : 'img');
  if (target > 0) {
    ring.setAttribute('aria-valuemin', '0');
    ring.setAttribute('aria-valuemax', String(target));
    if (value !== null) ring.setAttribute('aria-valuenow', String(value));
  }
  if (value === null) {
    paint(ring, { background: 'var(--chat-ring-track, var(--chat-muted))' });
    ring.setAttribute('aria-label', 'No recorded value. Missing, not zero.');
  } else {
    ring.style.setProperty('--ratio', String(ratio ?? 0));
    ring.setAttribute('aria-label', target > 0 ? `${label} of target ${formatValue(target, component.unit)}` : label);
  }
  wrap.append(ring, node('p', 'compose-note kpi-basis', value === null ? 'No recorded value — this is missing, not zero' : targetNote(component, target)));
  const state = value === null ? 'empty' : present < total ? 'partial' : 'ready';
  return finish(wrap, state, animate);
}
