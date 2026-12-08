/** One number, with an optional change, icon, and tiny trend. */

import { finish, node, paint } from './dom.js';
import { formatValue } from './format.js';
import { toneColour } from './scale.js';
import { sparkSvg } from './sparkline.js';
import { aggregate, change, comparisonPair, coverageState, deltaTone, numericValue, optionChoice } from './stats.js';
import { hasIcon, iconSvg } from './icons.js';

const BASIS = {
  latest: 'Latest recorded',
  average: 'Period average',
  sum: 'Added up',
  min: 'Lowest recorded',
  max: 'Highest recorded',
  count: 'Recorded values',
  median: 'Median recorded'
};

export function drawNumber(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const kind = optionChoice(options, 'aggregation', ['latest', 'sum', 'average', 'min', 'max', 'count', 'median'], component.aggregation || 'latest');
  const field = component.valueField || component.yField;
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  const value = typeof field === 'string' ? aggregate(safe, field, kind) : null;
  const present = typeof field === 'string' ? safe.filter(row => numericValue(row[field]) !== null).length : 0;
  const wrap = node('div', 'compose-kpi-block');
  const row = node('div', 'kpi-row');
  paint(row, { display: 'flex', 'align-items': 'center', gap: '0.7rem' });
  const icon = typeof options.icon === 'string' && hasIcon(options.icon) ? iconSvg(options.icon) : null;
  if (icon) {
    paint(icon, { flex: '0 0 auto' });
    row.append(icon);
  }
  const metric = node('p', 'compose-kpi', value === null ? '—' : formatValue(value, '', options.format === 'currency' ? 'currency' : ''));
  paint(metric, { 'font-variant-numeric': 'tabular-nums' });
  if (component.unit && value !== null && options.format !== 'currency') metric.append(node('span', 'compose-kpi-unit', component.unit));
  row.append(metric);
  const spark = optionChoice(options, 'spark', ['none', 'line', 'bars'], 'none');
  if (spark !== 'none' && typeof field === 'string') {
    const values = safe.map(entry => numericValue(entry[field]));
    const tiny = sparkSvg(values, {
      bars: spark === 'bars',
      label: `${component.title || 'Trend'}: ${values.filter(item => item !== null).length} recorded`
    });
    if (tiny) row.append(tiny);
  }
  wrap.append(row);
  const basis = BASIS[kind] || 'Added up';
  let state = value === null ? 'empty' : coverageState(safe.length, present);
  if (kind === 'count') state = safe.length === 0 ? 'empty' : coverageState(safe.length, present);
  const deltaMode = optionChoice(options, 'delta', ['none', 'absolute', 'percent'], 'none');
  if (deltaMode !== 'none' && typeof field === 'string') {
    const pair = comparisonPair(safe, field);
    const diff = change(pair.latest, pair.previous, deltaMode);
    if (diff) {
      const tone = deltaTone(diff.amount, optionChoice(options, 'deltaGood', ['up', 'down', 'none'], 'none'));
      const line = node('p', 'compose-note kpi-delta', `${diff.text} from the previous value`);
      paint(line, { color: toneColour(tone), 'font-variant-numeric': 'tabular-nums' });
      wrap.append(line);
    } else if (pair.latest !== null) state = state === 'empty' ? 'empty' : 'partial';
  }
  const note = value === null ? 'No recorded value — this is missing, not zero' : basis;
  wrap.append(node('p', 'compose-note kpi-basis', note));
  return finish(wrap, state, animate);
}
