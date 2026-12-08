/** A Monday-to-Sunday window, and the rows a chart can list. No subject is named here. */

export type ChartEntry = Record<string, string | number>;

export function weekContaining(day: string): { from: string; to: string } | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  const start = new Date(date);
  start.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  const iso = (value: Date) => value.toISOString().slice(0, 10);
  return { from: iso(start), to: iso(end) };
}

export function flattenRows(
  rows: Array<{ values: Record<string, unknown> }>,
  fields: Array<{ name: string; label: string }>,
  timeField: string,
  dayOf: (row: { values: Record<string, unknown> }) => string,
  window?: { from?: string | undefined; to?: string | undefined },
  cap = 100
): { entries: ChartEntry[]; labels: Record<string, string> } {
  const labels = Object.fromEntries(fields.map(field => [field.name, field.label]));
  const entries: ChartEntry[] = [];
  const ordered = [...rows].sort((left, right) => dayOf(left) < dayOf(right) ? -1 : dayOf(left) > dayOf(right) ? 1 : 0);
  for (const row of ordered) {
    const localDate = dayOf(row);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) continue;
    if (window?.from && localDate < window.from) continue;
    if (window?.to && localDate > window.to) continue;
    const flat: ChartEntry = { localDate };
    for (const field of fields) {
      if (field.name === timeField) continue;
      const value = row.values[field.name];
      if (typeof value === 'number' && Number.isFinite(value)) flat[field.name] = Math.round(value * 100) / 100;
      else if (typeof value === 'string' && value.trim()) flat[field.name] = value.trim().slice(0, 40);
      if (Object.keys(flat).length >= 8) break;
    }
    entries.push(flat);
    if (entries.length >= cap) break;
  }
  return { entries, labels };
}
