export type ShapeStep = 'by-day' | 'by-week' | 'by-month' | 'sum' | 'average' | 'latest' | 'count' | 'min' | 'max' | 'share' | 'running' | 'change' | 'top5' | 'sort' | 'moving' | 'group-by' | 'unpivot' | 'previous-period' | 'fill-dates' | 'by-weekday' | 'top-n-others' | 'range-by-period' | 'bins' | 'pivot' | 'streak';

const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function num(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function strictNum(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function hasLabel(value: unknown): boolean {
  return value != null && String(value).trim() !== '';
}

/** Text that is not a number and not a day or a month. */
function isText(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '' && strictNum(value) === null && !/^\d{4}-\d{2}(-\d{2})?([T ].*)?$/.test(value.trim());
}

/** The label field the caller named, when the rows have it. Otherwise the first key that holds text. */
function labelKey(rows: Array<Record<string, unknown>>, labelField?: string): string | null {
  if (labelField && rows.some(row => hasLabel(row[labelField]))) return labelField;
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (isText(row[key])) return key;
    }
  }
  return null;
}

function groupKey(row: Record<string, unknown>, step: ShapeStep) {
  const day = String(row.localDate ?? row.month ?? row.name ?? '');
  if (step === 'by-month') return day.slice(0, 7);
  if (step === 'by-week' && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    return date.toISOString().slice(0, 10);
  }
  return day;
}

function isDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function addUtcDays(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function weekdayName(value: unknown): string | null {
  if (!isDay(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return weekdays[(date.getUTCDay() + 6) % 7] ?? null;
}

function periodKey(row: Record<string, unknown>): string {
  if (hasLabel(row.localDate)) return String(row.localDate);
  if (hasLabel(row.month)) return String(row.month);
  return '';
}

function groupBy(rows: Array<Record<string, unknown>>, valueField: string, labelField?: string): Array<Record<string, unknown>> {
  const key = labelKey(rows, labelField);
  if (!key) return [];
  const groups = new Map<string, { label: unknown; rows: Array<Record<string, unknown>> }>();
  for (const row of rows) {
    if (!hasLabel(row[key])) continue;
    const id = String(row[key]);
    const existing = groups.get(id);
    if (existing) existing.rows.push(row);
    else groups.set(id, { label: row[key], rows: [row] });
  }
  return [...groups.values()].map(({ label, rows: group }) => {
    const numbers = group.map(row => strictNum(row[valueField])).filter((value): value is number => value !== null);
    return {
      [key]: label,
      [valueField]: numbers.length ? numbers.reduce((sum, value) => sum + value, 0) : null,
      count: group.length
    };
  });
}

function unpivot(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const skip = new Set(['localDate', 'month', 'date']);
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (skip.has(key) || key.endsWith('Date')) continue;
      const value = strictNum(row[key]);
      if (value === null) continue;
      const next: Record<string, unknown> = { name: key, value };
      if (hasLabel(row.localDate)) next.localDate = row.localDate;
      out.push(next);
    }
  }
  return out;
}

function previousPeriod(rows: Array<Record<string, unknown>>, valueField: string): Array<Record<string, unknown>> {
  const ordered = rows.some(row => periodKey(row) !== '')
    ? [...rows].sort((left, right) => periodKey(left).localeCompare(periodKey(right)))
    : rows;
  const half = Math.floor(ordered.length / 2);
  return ordered.map((row, index) => {
    const next = { ...row };
    if (index - half < 0) return next;
    const earlier = ordered[index - half];
    const previous = earlier ? strictNum(earlier[valueField]) : null;
    if (previous === null) return next;
    next.previous = previous;
    const value = strictNum(row[valueField]);
    if (value !== null) next.change = value - previous;
    return next;
  });
}

function fillDates(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const dated = rows.filter(row => isDay(row.localDate));
  if (!dated.length) return rows;
  const sorted = [...dated].sort((left, right) => String(left.localDate).localeCompare(String(right.localDate)));
  const byDate = new Map<string, Array<Record<string, unknown>>>();
  for (const row of sorted) {
    const day = String(row.localDate);
    byDate.set(day, [...(byDate.get(day) ?? []), row]);
  }
  const start = sorted[0] ? String(sorted[0].localDate) : '';
  const end = sorted.at(-1) ? String(sorted.at(-1)?.localDate) : '';
  if (!isDay(start) || !isDay(end)) return rows;
  const out: Array<Record<string, unknown>> = [];
  for (let day = start; day <= end;) {
    const group = byDate.get(day);
    if (group) out.push(...group);
    else out.push({ localDate: day });
    if (day === end) break;
    const next = addUtcDays(day, 1);
    if (next <= day) break;
    day = next;
  }
  return [...out, ...rows.filter(row => !isDay(row.localDate))];
}

function byWeekday(rows: Array<Record<string, unknown>>, valueField: string): Array<Record<string, unknown>> {
  const present = new Set<string>();
  const buckets = new Map<string, number[]>();
  for (const row of rows) {
    const weekday = weekdayName(row.localDate);
    if (!weekday) continue;
    present.add(weekday);
    const value = strictNum(row[valueField]);
    if (value === null) continue;
    buckets.set(weekday, [...(buckets.get(weekday) ?? []), value]);
  }
  return weekdays.filter(day => present.has(day)).map(weekday => {
    const numbers = buckets.get(weekday) ?? [];
    return {
      weekday,
      [valueField]: numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null
    };
  });
}

function topNOthers(rows: Array<Record<string, unknown>>, valueField: string, labelField?: string): Array<Record<string, unknown>> {
  if (rows.length <= 8) return rows;
  const sorted = [...rows].sort((left, right) => {
    const a = strictNum(left[valueField]);
    const b = strictNum(right[valueField]);
    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return b - a;
  });
  const key = labelKey(rows, labelField) ?? 'name';
  const numbers = sorted.slice(8).map(row => strictNum(row[valueField])).filter((value): value is number => value !== null);
  const other: Record<string, unknown> = {
    [key]: 'Other',
    [valueField]: numbers.length ? numbers.reduce((sum, value) => sum + value, 0) : null
  };
  return [...sorted.slice(0, 8), other];
}

function weekStart(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function rangeByPeriod(rows: Array<Record<string, unknown>>, valueField: string): Array<Record<string, unknown>> {
  const groups = new Map<string, { keyName: 'week' | 'month'; rows: Array<Record<string, unknown>> }>();
  for (const row of rows) {
    const dated = isDay(row.localDate);
    const keyName = dated ? 'week' : 'month';
    const key = dated ? weekStart(String(row.localDate)) : hasLabel(row.month) ? String(row.month) : '';
    if (!key) continue;
    const id = `${keyName}:${key}`;
    groups.set(id, { keyName, rows: [...(groups.get(id)?.rows ?? []), row] });
  }
  return [...groups.values()]
    .sort((left, right) => String(left.rows[0]?.localDate ?? left.rows[0]?.month ?? '')
      .localeCompare(String(right.rows[0]?.localDate ?? right.rows[0]?.month ?? '')))
    .map(({ keyName, rows: group }) => {
      const ordered = [...group].sort((left, right) => String(left.localDate ?? left.month ?? '')
        .localeCompare(String(right.localDate ?? right.month ?? '')));
      const numbers = ordered.map(row => strictNum(row[valueField])).filter((value): value is number => value !== null);
      const key = keyName === 'week' ? weekStart(String(ordered[0]?.localDate)) : String(ordered[0]?.month);
      const out: Record<string, unknown> = { [keyName]: key };
      if (!numbers.length) return out;
      out.low = Math.min(...numbers);
      out.high = Math.max(...numbers);
      out.first = numbers[0];
      out.last = numbers.at(-1);
      out.average = numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
      return out;
    });
}

function binLabel(value: number): string {
  return String(Math.round((value + Number.EPSILON) * 100) / 100);
}

function bins(rows: Array<Record<string, unknown>>, valueField: string): Array<Record<string, unknown>> {
  const values = rows.map(row => strictNum(row[valueField])).filter((value): value is number => value !== null);
  if (!values.length) return [];
  const low = Math.min(...values);
  const high = Math.max(...values);
  if (low === high) return [{ name: binLabel(low), value: values.length }];
  const count = Math.max(1, Math.min(10, Math.ceil(Math.sqrt(values.length))));
  const width = (high - low) / count;
  const counted = Array.from({ length: count }, () => 0);
  for (const value of values) {
    const index = Math.min(count - 1, Math.max(0, Math.floor((value - low) / width)));
    counted[index] = (counted[index] ?? 0) + 1;
  }
  return counted.map((value, index) => ({
    name: `${binLabel(low + width * index)}-${binLabel(low + width * (index + 1))}`,
    value
  }));
}

function pivot(rows: Array<Record<string, unknown>>, valueField: string, labelField?: string): Array<Record<string, unknown>> {
  if (!rows.length) return [];
  const rowKey = ['localDate', 'month', 'week'].find(key => rows.some(row => hasLabel(row[key])))
    ?? labelKey(rows, labelField);
  if (!rowKey) return [];
  const columnKey = Object.keys(rows[0] ?? {})
    .find(key => key !== rowKey && key !== valueField && key !== 'count' &&
      rows.some(row => hasLabel(row[key]) && strictNum(row[key]) === null));
  if (!columnKey) return [];
  const rowsByKey = new Map<string, Record<string, unknown>>();
  const columns: string[] = [];
  for (const row of rows) {
    if (!hasLabel(row[rowKey]) || !hasLabel(row[columnKey])) continue;
    const id = String(row[rowKey]);
    const column = String(row[columnKey]);
    if (!columns.includes(column)) columns.push(column);
    const out = rowsByKey.get(id) ?? { [rowKey]: row[rowKey] };
    rowsByKey.set(id, out);
    const value = strictNum(row[valueField]);
    if (value === null) continue;
    const previous = strictNum(out[column]);
    out[column] = (previous ?? 0) + value;
  }
  return [...rowsByKey.values()].map(row => {
    const ordered: Record<string, unknown> = { [rowKey]: row[rowKey] };
    for (const column of columns) if (Object.hasOwn(row, column)) ordered[column] = row[column];
    return ordered;
  });
}

function dayField(rows: Array<Record<string, unknown>>): string | null {
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (!isDay(value)) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const key of ['localDate', 'on_date', 'date']) {
    if ((counts.get(key) ?? 0) > 0) return key;
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

function streak(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const field = dayField(rows);
  const days = field ? [...new Set(rows.filter(row => isDay(row[field])).map(row => String(row[field])))].sort() : [];
  if (!days.length) return [{ name: 'streak', value: 0 }];
  let length = 1;
  for (let index = days.length - 2; index >= 0; index -= 1) {
    if (addUtcDays(days[index]!, 1) !== days[index + 1]) break;
    length += 1;
  }
  return [{ name: 'streak', value: length }];
}

/**
 * `labelField` is the label field stored for the table. When it is left out, the first key that holds text is the label.
 */
export function applyShape(rows: Array<Record<string, unknown>>, steps: ShapeStep[] | undefined, field: string | undefined, labelField?: string): Array<Record<string, unknown>> {
  if (!steps?.length) return rows;
  let current = rows.map(row => ({ ...row }));
  const valueField = field && current.some(row => row[field] != null) ? field : Object.keys(current[0] ?? {}).find(key => num(current[0]?.[key]) !== null) ?? 'value';
  for (const step of steps) {
    if (step === 'by-day' || step === 'by-week' || step === 'by-month') {
      const groups = new Map<string, Array<Record<string, unknown>>>();
      for (const row of current) {
        const key = groupKey(row, step);
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      current = [...groups.entries()].map(([key, group]) => {
        const numbers = group.map(row => num(row[valueField])).filter((value): value is number => value !== null);
        return { localDate: key, [valueField]: numbers.reduce((sum, value) => sum + value, 0), count: group.length };
      });
      continue;
    }
    if (step === 'share') {
      const total = current.reduce((sum, row) => sum + (num(row[valueField]) ?? 0), 0);
      current = current.map(row => ({ ...row, share: total ? (num(row[valueField]) ?? 0) / total : 0 }));
      continue;
    }
    if (step === 'running') {
      let total = 0;
      current = current.map(row => {
        total += num(row[valueField]) ?? 0;
        return { ...row, running: total };
      });
      continue;
    }
    if (step === 'change') {
      let previous: number | null = null;
      current = current.map(row => {
        const value = num(row[valueField]);
        const change = value !== null && previous !== null ? value - previous : null;
        previous = value;
        return { ...row, change };
      });
      continue;
    }
    if (step === 'sort') {
      current = [...current].sort((left, right) => String(left.localDate ?? '').localeCompare(String(right.localDate ?? '')));
      continue;
    }
    if (step === 'moving') {
      current = current.map((row, index, all) => {
        const window = all.slice(Math.max(0, index - 2), index + 1).map(item => num(item[valueField])).filter((value): value is number => value !== null);
        const moving = window.length ? window.reduce((sum, value) => sum + value, 0) / window.length : null;
        return { ...row, moving };
      });
      continue;
    }
    if (step === 'top5') {
      current = [...current].sort((left, right) => (num(right[valueField]) ?? 0) - (num(left[valueField]) ?? 0)).slice(0, 5);
      continue;
    }
    if (step === 'group-by') {
      current = groupBy(current, valueField, labelField);
      continue;
    }
    if (step === 'unpivot') {
      current = unpivot(current);
      continue;
    }
    if (step === 'previous-period') {
      current = previousPeriod(current, valueField);
      continue;
    }
    if (step === 'fill-dates') {
      current = fillDates(current);
      continue;
    }
    if (step === 'by-weekday') {
      current = byWeekday(current, valueField);
      continue;
    }
    if (step === 'top-n-others') {
      current = topNOthers(current, valueField, labelField);
      continue;
    }
    if (step === 'range-by-period') {
      current = rangeByPeriod(current, valueField);
      continue;
    }
    if (step === 'bins') {
      current = bins(current, valueField);
      continue;
    }
    if (step === 'pivot') {
      current = pivot(current, valueField, labelField);
      continue;
    }
    if (step === 'streak') {
      current = streak(current);
      continue;
    }
    const numbers = current.map(row => num(row[valueField])).filter((value): value is number => value !== null);
    const value = step === 'sum' ? numbers.reduce((sum, item) => sum + item, 0)
      : step === 'average' ? (numbers.length ? numbers.reduce((sum, item) => sum + item, 0) / numbers.length : null)
      : step === 'min' ? (numbers.length ? Math.min(...numbers) : null)
      : step === 'max' ? (numbers.length ? Math.max(...numbers) : null)
      : step === 'count' ? current.length
      : numbers.at(-1) ?? null;
    current = [{ [valueField]: value, localDate: current.at(-1)?.localDate ?? null }];
  }
  return current;
}
