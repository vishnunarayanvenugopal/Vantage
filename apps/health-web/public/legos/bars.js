/** Horizontal bars, including stacks and an Other row. */

import { finish, node, paint, titled } from './dom.js';
import { emptyCopy, formatBarValue, formatValue } from './format.js';
import { legend } from './frame.js';
import { seriesColour } from './scale.js';
import { numericValue, optionChoice, prepareBars, referenceLevel } from './stats.js';

const EMPTY = 'No recorded rows in this period. No data is not the same as zero.';

function stackMode(component) {
  const choice = component.options?.stack;
  if (choice === 'stacked' || choice === 'percent' || choice === 'none') return choice;
  if (component.lego === 'ui.stacked-bar@1') return 'stacked';
  if (Array.isArray(component.yFields) && component.yFields.length > 1) return 'stacked';
  return 'none';
}

function sumPresent(parts) {
  let total = 0;
  let any = false;
  for (const part of parts) {
    if (part.value === null) continue;
    total += part.value;
    any = true;
  }
  return any ? total : null;
}

function showEndLabel(index, items, mode) {
  if (mode === 'none') return false;
  if (mode === 'last') return index === items.length - 1;
  if (mode === 'extremes') {
    const totals = items.map(item => sumPresent(item.parts)).filter(value => value !== null);
    if (!totals.length) return false;
    const current = sumPresent(items[index].parts);
    return current === Math.min(...totals) || current === Math.max(...totals);
  }
  return true;
}

export function drawBars(component, rows, meta = {}) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const labelsMap = meta?.labels && typeof meta.labels === 'object' ? meta.labels : {};
  const labelFor = name => labelsMap[name] || name;
  const palette = optionChoice(options, 'palette', ['accent', 'categorical', 'sequential', 'diverging', 'good-bad'], 'accent');
  const mode = stackMode(component);
  const items = prepareBars(rows, component, 12);
  const wrap = node('div', 'compose-bars');
  if (!items.length) {
    wrap.append(node('p', 'compose-empty-state', emptyCopy(component, EMPTY)));
    return finish(wrap, 'empty', animate);
  }
  const multi = items.some(item => item.parts.length > 1);
  const labels = optionChoice(options, 'labels', ['none', 'all', 'last', 'extremes'], 'all');
  const presentValues = items.flatMap(item => item.parts.map(part => part.value).filter(value => value !== null));
  const referenceKind = optionChoice(options, 'reference', ['none', 'target', 'average', 'median'], 'none');
  const level = mode === 'percent' ? null : referenceLevel(referenceKind, presentValues, component.target);
  let max = Math.max(1, ...presentValues.map(value => Math.abs(value)), ...(level === null ? [] : [Math.abs(level)]));
  if (mode === 'stacked') {
    const totals = items.map(item => Math.abs(sumPresent(item.parts) ?? 0));
    max = Math.max(1, ...totals, ...(level === null ? [] : [Math.abs(level)]));
  }
  const names = [];
  for (const item of items) for (const part of item.parts) if (!names.includes(part.name)) names.push(part.name);
  items.forEach((item, index) => {
    const row = node('div', 'compose-bar');
    row.append(node('span', '', item.label));
    const described = item.parts.map(part => `${multi ? `${part.name} ` : ''}${part.value === null ? 'missing' : formatBarValue(part.value, component, item.row)}`);
    row.setAttribute('role', 'img');
    row.setAttribute('aria-label', `${item.label}: ${described.join(', ')}`);
    row.addEventListener('click', event => {
      event.stopPropagation();
      for (const other of wrap.querySelectorAll('.compose-bar.is-picked')) other.classList.remove('is-picked');
      row.classList.add('is-picked');
      wrap.dispatchEvent(new CustomEvent('chart-pick', { detail: { label: item.label } }));
    });
    if (mode === 'none' && multi) {
      const track = node('div', 'compose-bar-track');
      paint(track, { display: 'flex', 'flex-direction': 'column', gap: '2px', height: 'auto', background: 'transparent' });
      item.parts.forEach(part => {
        if (part.value === null) return;
        const fill = node('div', 'compose-bar-fill');
        const width = Math.max(0, Math.min(100, (Math.abs(part.value) / max) * 100));
        paint(fill, { width: `${width}%`, height: '8px', background: seriesColour(names.indexOf(part.name)) });
        titled(fill, `${item.label} · ${part.name}: ${formatBarValue(part.value, component, item.row)}`);
        track.append(fill);
      });
      row.append(track);
    } else if (mode === 'stacked' || mode === 'percent') {
      const stack = node('span', 'compose-stack');
      const total = sumPresent(item.parts);
      if (mode === 'percent') paint(stack, { width: '100%' });
      if (mode === 'stacked' && total !== null) paint(stack, { width: `${Math.max(0, Math.min(100, (Math.abs(total) / max) * 100))}%` });
      item.parts.forEach(part => {
        if (part.value === null || total === null || total === 0) return;
        const segment = node('i');
        const share = part.value / total;
        paint(segment, { width: `${Math.max(0, share * 100)}%`, background: seriesColour(names.indexOf(part.name)) });
        const text = mode === 'percent'
          ? `${part.name}: ${formatBarValue(part.value, component, item.row)} (${Math.round(share * 100)}%)`
          : `${part.name}: ${formatBarValue(part.value, component, item.row)}`;
        segment.title = text;
        segment.setAttribute('role', 'img');
        segment.setAttribute('aria-label', text);
        stack.append(segment);
      });
      const holder = node('div');
      paint(holder, { position: 'relative', width: '100%', height: '12px' });
      holder.append(stack);
      if (level !== null && mode === 'stacked') {
        const mark = node('span', '');
        paint(mark, {
          position: 'absolute', top: '0', bottom: '0', width: '0',
          left: `${Math.max(0, Math.min(100, (Math.abs(level) / max) * 100))}%`,
          'border-left': '1.5px dashed var(--chat-muted, var(--chat-plot))'
        });
        const referenceName = referenceKind === 'target' ? 'Target' : referenceKind === 'median' ? 'Median' : 'Average';
        titled(mark, `${referenceName} ${formatValue(level, component.unit)}`);
        holder.append(mark);
      }
      row.append(holder);
    } else {
      const part = item.parts.find(entry => entry.value !== null);
      const track = node('div', 'compose-bar-track');
      paint(track, { position: 'relative' });
      if (part) {
        const fill = node('div', 'compose-bar-fill');
        const fillStyle = { width: `${Math.max(0, Math.min(100, (Math.abs(part.value) / max) * 100))}%` };
        if (palette === 'good-bad') {
          const threshold = Number.isFinite(Number(component.target)) ? Number(component.target) : (level ?? 0);
          const ok = component.goalComparator === 'at-most' ? part.value <= threshold : part.value >= threshold;
          fillStyle.background = ok ? 'var(--chat-good, #16a34a)' : 'var(--chat-danger, #dc2626)';
        } else if (palette === 'categorical') {
          fillStyle.background = seriesColour(index);
        }
        paint(fill, fillStyle);
        titled(fill, `${item.label}: ${formatBarValue(part.value, component, item.row)}`);
        track.append(fill);
      }
      if (level !== null) {
        const mark = node('span', '');
        paint(mark, {
          position: 'absolute', top: '0', bottom: '0', width: '0',
          left: `${Math.max(0, Math.min(100, (Math.abs(level) / max) * 100))}%`,
          'border-left': '1.5px dashed var(--chat-muted, var(--chat-plot))'
        });
        const referenceName = referenceKind === 'target' ? 'Target' : referenceKind === 'median' ? 'Median' : 'Average';
        titled(mark, `${referenceName} ${formatValue(level, component.unit)}`);
        track.append(mark);
      }
      row.append(track);
    }
    const end = sumPresent(item.parts);
    if (showEndLabel(index, items, labels) && end !== null && mode !== 'percent') {
      row.append(node('span', '', formatBarValue(end, component, item.row)));
    } else row.append(node('span', '', ''));
    wrap.append(row);
  });
  if (multi) {
    const key = legend(names.map((name, index) => ({ name: labelFor(name), colour: seriesColour(index) })));
    if (key) wrap.append(key);
  }
  const fields = Array.isArray(component.yFields) && component.yFields.length
    ? component.yFields
    : (component.yField ? [component.yField] : []);
  const incomplete = (Array.isArray(rows) ? rows : []).some(row => row && typeof row === 'object' && fields.some(field => numericValue(row[field]) === null));
  return finish(wrap, incomplete ? 'partial' : 'ready', animate);
}
