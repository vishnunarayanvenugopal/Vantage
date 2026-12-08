/** One dot per row. A missing value is a hollow dot, not a zero. */

import { finish, node, paint } from './dom.js';
import { emptyCopy, formatValue, shortPeriod } from './format.js';
import { numericValue, resolveLimit } from './stats.js';

const EMPTY = 'No points in this period.';

export function drawDots(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const wrap = node('div', 'compose-dots');
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  const limit = resolveLimit(options.limit, safe.length || 0);
  const shown = safe.slice(0, limit);
  if (!shown.length) {
    wrap.append(node('p', 'compose-empty-state', emptyCopy(component, EMPTY)));
    return finish(wrap, 'empty', animate);
  }
  let present = 0;
  for (const row of shown) {
    const value = numericValue(row[component.yField]);
    const when = shortPeriod(row[component.xField]);
    const dot = node('span', 'compose-dot', '');
    if (value === null) {
      paint(dot, { background: 'transparent', 'box-shadow': 'inset 0 0 0 1.5px var(--chat-muted, var(--chat-plot))' });
      dot.title = `${when}: missing`;
      dot.setAttribute('aria-label', `${when}: missing`);
    } else {
      present += 1;
      paint(dot, { background: 'var(--viz-1, var(--chat-plot))' });
      dot.title = `${when}: ${formatValue(value, component.unit)}`;
      dot.setAttribute('aria-label', `${when}: ${formatValue(value, component.unit)}`);
    }
    dot.setAttribute('role', 'img');
    wrap.append(dot);
  }
  const state = present === 0 ? 'partial' : present < shown.length ? 'partial' : 'ready';
  return finish(wrap, state, animate);
}
