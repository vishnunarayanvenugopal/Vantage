/** One cell per recorded day. A day with no value is not coloured as zero. */

import { finish, node, paint } from './dom.js';
import { emptyCopy, formatValue, shortPeriod } from './format.js';
import { numericValue } from './stats.js';

const EMPTY = 'No days in this period.';

function dateOf(value) {
  const text = String(value ?? '');
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

export function drawCalendar(component, rows) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  const grid = node('div', 'compose-calendar');
  if (!safe.length) {
    grid.append(node('p', 'compose-empty-state', emptyCopy(component, EMPTY)));
    return finish(grid, 'empty', animate);
  }
  const entries = safe.map(row => ({
    label: row[component.xField],
    date: dateOf(row[component.xField]),
    value: numericValue(row[component.yField])
  }));
  const present = entries.filter(entry => entry.value !== null);
  const span = present.length ? { min: Math.min(...present.map(entry => entry.value)), max: Math.max(...present.map(entry => entry.value)) } : null;
  const shade = value => {
    if (value === null || !span) return null;
    const ratio = span.max === span.min ? 0.7 : (value - span.min) / (span.max - span.min);
    return `color-mix(in srgb, var(--viz-1, var(--chat-plot)) ${Math.round(18 + ratio * 62)}%, transparent)`;
  };
  const dated = entries.filter(entry => entry.date);
  const drawDay = entry => {
    const day = node('div', 'compose-calendar-day');
    const when = entry.date ? shortPeriod(entry.date) : String(entry.label ?? '');
    const text = entry.value === null ? `${when}\nmissing` : `${when}\n${formatValue(entry.value, component.unit)}`;
    day.textContent = text;
    day.setAttribute('role', 'img');
    day.setAttribute('aria-label', entry.value === null ? `${when}: missing` : `${when}: ${formatValue(entry.value, component.unit)}`);
    const colour = shade(entry.value);
    if (colour) paint(day, { background: colour });
    else if (entry.value === null) paint(day, { background: 'transparent', 'box-shadow': 'inset 0 0 0 1px var(--chat-muted, var(--chat-plot))' });
    return day;
  };
  if (dated.length === entries.length && dated.length > 1) {
    const sorted = [...dated].sort((left, right) => left.date.localeCompare(right.date));
    const first = new Date(`${sorted[0].date}T00:00:00Z`);
    const last = new Date(`${sorted.at(-1).date}T00:00:00Z`);
    const days = Math.round((last - first) / 86400000);
    if (days >= 0 && days <= 42) {
      const byDate = new Map(sorted.map(entry => [entry.date, entry]));
      const lead = (first.getUTCDay() + 6) % 7;
      for (let index = 0; index < lead; index += 1) {
        const blank = node('div', 'compose-calendar-day', '');
        blank.setAttribute('aria-hidden', 'true');
        grid.append(blank);
      }
      for (let offset = 0; offset <= days; offset += 1) {
        const date = new Date(first);
        date.setUTCDate(date.getUTCDate() + offset);
        const key = date.toISOString().slice(0, 10);
        const entry = byDate.get(key);
        if (entry) grid.append(drawDay(entry));
        else {
          const gap = node('div', 'compose-calendar-day', `${shortPeriod(key)}\nno record`);
          gap.setAttribute('role', 'img');
          gap.setAttribute('aria-label', `${shortPeriod(key)}: no record`);
          paint(gap, { background: 'transparent' });
          grid.append(gap);
        }
      }
      const holes = days + 1 - new Set(sorted.map(entry => entry.date)).size;
      const missingValues = entries.some(entry => entry.value === null);
      return finish(grid, holes || missingValues ? 'partial' : 'ready', animate);
    }
  }
  for (const entry of entries.slice(0, 42)) grid.append(drawDay(entry));
  return finish(grid, entries.some(entry => entry.value === null) ? 'partial' : 'ready', animate);
}
