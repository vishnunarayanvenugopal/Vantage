/** A chart answers a point: the day or the label, the Monday-to-Sunday week, and the rows. */

import { node } from './dom.js';
import { shortPeriod } from './format.js';

function weekContaining(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  const start = new Date(date);
  start.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  const iso = value => value.toISOString().slice(0, 10);
  return { from: iso(start), to: iso(end) };
}

function sameText(left, right) {
  return String(left ?? '').trim().toLowerCase() === String(right ?? '').trim().toLowerCase();
}

function rowText(entry, labels) {
  const parts = Object.entries(entry).flatMap(([key, value]) => {
    if (key === 'localDate' || value === '' || value == null) return [];
    return [`${labels[key] || key} ${value}`];
  });
  const day = shortPeriod(entry.localDate);
  return parts.length ? `${day}: ${parts.join(', ')}` : day;
}

function paintList(list, rows, labels, empty) {
  list.replaceChildren();
  if (!rows.length) {
    list.append(node('li', '', empty));
    return;
  }
  for (const entry of rows.slice(0, 12)) list.append(node('li', '', rowText(entry, labels)));
  if (rows.length > 12) list.append(node('li', '', `${rows.length - 12} more`));
}

export function mountChartFollow(root, meta = {}) {
  if (!root) return;
  const entries = Array.isArray(meta.entries) ? meta.entries : [];
  const labels = meta.labels && typeof meta.labels === 'object' ? meta.labels : {};
  if (meta.from && meta.to) root.append(node('p', 'compose-note', `${shortPeriod(meta.from)} – ${shortPeriod(meta.to)}`));
  if (!entries.length) return;
  const panel = node('div', 'compose-follow');
  panel.hidden = true;
  const title = node('p', 'compose-follow-title', '');
  const actions = node('div', 'compose-follow-actions');
  const list = node('ul', 'compose-follow-rows');
  panel.append(title, actions, list);
  root.append(panel);

  const show = (picked, scope) => {
    panel.hidden = false;
    actions.replaceChildren();
    const day = typeof picked.day === 'string' ? picked.day : '';
    const label = typeof picked.label === 'string' ? picked.label : '';
    const week = day ? weekContaining(day) : undefined;
    const labelled = label
      ? entries.filter(entry => Object.values(entry).some(value => sameText(value, label)))
      : entries;
    const shown = scope === 'all'
      ? entries
      : scope === 'week' && week
        ? labelled.filter(entry => entry.localDate >= week.from && entry.localDate <= week.to)
        : scope === 'day' && day
          ? labelled.filter(entry => entry.localDate === day)
          : labelled;
    if (label) title.textContent = meta.from && meta.to
      ? `${label}, ${shortPeriod(meta.from)} – ${shortPeriod(meta.to)}`
      : label;
    else if (scope === 'week' && week) title.textContent = `Week of ${shortPeriod(week.from)} – ${shortPeriod(week.to)}`;
    else if (day) title.textContent = shortPeriod(day);
    else title.textContent = meta.from && meta.to ? `${shortPeriod(meta.from)} – ${shortPeriod(meta.to)}` : 'Rows';
    const choices = [];
    if (day) choices.push(['day', 'This day'], ['week', 'This week']);
    if (label) choices.push(['label', 'These rows'], ['all', 'Whole window']);
    for (const [id, text] of choices) {
      const button = node('button', '', text);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(id === scope || (id === 'label' && scope === 'label')));
      button.addEventListener('click', event => {
        event.stopPropagation();
        show(picked, id === 'label' ? 'label' : id);
      });
      actions.append(button);
    }
    paintList(list, shown, labels, 'No rows in that window.');
  };

  root.addEventListener('chart-pick', event => {
    const picked = event.detail ?? {};
    show(picked, picked.label ? 'label' : 'day');
  });
}
