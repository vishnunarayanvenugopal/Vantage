/** Pure numbers for the chart drawings. A gap stays null; it is never stored as 0. */

export function numericValue(value) {
  if (value == null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value === 'boolean' || Array.isArray(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function median(values) {
  const numbers = [];
  for (const value of values) if (Number.isFinite(value)) numbers.push(value);
  if (!numbers.length) return null;
  numbers.sort((left, right) => left - right);
  const mid = Math.floor(numbers.length / 2);
  if (numbers.length % 2) return numbers[mid];
  return (numbers[mid - 1] + numbers[mid]) / 2;
}

export function aggregate(rows, field, kind = 'latest') {
  const values = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const value = numericValue(row[field]);
    if (value !== null) values.push(value);
  }
  if (kind === 'count') return values.length;
  if (!values.length) return null;
  if (kind === 'latest') return values.at(-1);
  if (kind === 'average') return values.reduce((sum, value) => sum + value, 0) / values.length;
  if (kind === 'min') return Math.min(...values);
  if (kind === 'max') return Math.max(...values);
  if (kind === 'median') return median(values);
  return values.reduce((sum, value) => sum + value, 0);
}

export function change(latest, previous, mode) {
  if (latest === null || previous === null || !Number.isFinite(latest) || !Number.isFinite(previous)) return null;
  if (mode !== 'absolute' && mode !== 'percent') return null;
  if (mode === 'percent') {
    if (previous === 0) return null;
    const amount = (latest - previous) / Math.abs(previous) * 100;
    const body = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(Math.abs(amount));
    const sign = amount > 0 ? '+' : amount < 0 ? '−' : '';
    return { amount, text: `${sign}${body}%` };
  }
  const amount = latest - previous;
  const body = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(Math.abs(amount));
  const sign = amount > 0 ? '+' : amount < 0 ? '−' : '';
  return { amount, text: `${sign}${body}` };
}

export function deltaTone(amount, deltaGood) {
  if (!Number.isFinite(amount) || amount === 0) return 'muted';
  if (deltaGood === 'up') return amount > 0 ? 'good' : 'danger';
  if (deltaGood === 'down') return amount < 0 ? 'good' : 'danger';
  return 'muted';
}

export function comparisonPair(rows, field) {
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  if (!safe.length) return { latest: null, previous: null };
  const last = safe.at(-1);
  const latest = numericValue(last[field]);
  if (latest === null) return { latest: null, previous: null };
  if (Object.prototype.hasOwnProperty.call(last, 'previous')) return { latest, previous: numericValue(last.previous) };
  for (let index = safe.length - 2; index >= 0; index -= 1) {
    const value = numericValue(safe[index][field]);
    if (value !== null) return { latest, previous: value };
  }
  return { latest, previous: null };
}

export function lineRuns(values, missing = 'gap') {
  const present = [];
  values.forEach((value, index) => {
    if (Number.isFinite(value)) present.push(index);
  });
  if (missing === 'connect') return present.length ? [present] : [];
  const runs = [];
  let current = [];
  let previous = -1;
  for (const index of present) {
    if (current.length && index !== previous + 1) {
      runs.push(current);
      current = [];
    }
    current.push(index);
    previous = index;
  }
  if (current.length) runs.push(current);
  return runs;
}

export function optionChoice(options, key, allowed, fallback) {
  const value = options?.[key];
  return allowed.includes(value) ? value : fallback;
}

export function resolveLimit(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.floor(number);
}

export function coverageState(total, present) {
  if (!present) return 'empty';
  if (present < total) return 'partial';
  return 'ready';
}

export function referenceLevel(kind, values, target) {
  const present = values.filter(value => Number.isFinite(value));
  if (kind === 'target') {
    const number = Number(target);
    return Number.isFinite(number) ? number : null;
  }
  if (kind === 'average') return present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null;
  if (kind === 'median') return median(present);
  return null;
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

function labelKey(value) {
  return String(value);
}

export function seriesFrom(rows, component = {}) {
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const yField = typeof component.yField === 'string' ? component.yField : '';
  const yFields = Array.isArray(component.yFields) ? component.yFields.filter(field => typeof field === 'string' && field) : [];
  if (yFields.length) {
    return {
      labels: safe.map(row => row[xField]),
      series: yFields.map(name => ({ name, values: safe.map(row => numericValue(row[name])) }))
    };
  }
  const seriesField = typeof component.seriesField === 'string' ? component.seriesField : '';
  if (seriesField) {
    const labels = [];
    const labelIndex = new Map();
    const names = [];
    for (const row of safe) {
      const key = labelKey(row[xField]);
      if (!labelIndex.has(key)) {
        labelIndex.set(key, labels.length);
        labels.push(row[xField]);
      }
      const name = String(row[seriesField] ?? '');
      if (!names.includes(name)) names.push(name);
    }
    const cap = Math.max(resolveLimit(component.options?.seriesLimit, 6), 0);
    const kept = names.slice(0, cap);
    const folded = names.slice(cap);
    const blank = () => labels.map(() => null);
    const series = kept.map(name => ({ name, values: blank() }));
    const byName = new Map(series.map(entry => [entry.name, entry]));
    const other = folded.length ? { name: 'Other', values: blank() } : null;
    for (const row of safe) {
      const index = labelIndex.get(labelKey(row[xField]));
      const value = numericValue(row[yField]);
      if (index === undefined || value === null) continue;
      const named = byName.get(String(row[seriesField] ?? ''));
      const target = named || other;
      if (!target) continue;
      const current = target.values[index];
      target.values[index] = current === null ? value : (target === other ? current + value : current);
    }
    if (other?.values.some(value => value !== null)) series.push(other);
    return { labels, series };
  }
  return {
    labels: safe.map(row => row[xField]),
    series: [{ name: yField || 'Value', values: safe.map(row => numericValue(row[yField])) }]
  };
}

export function prepareBars(rows, component = {}, limitDefault = 12, settings = {}) {
  const options = component.options ?? {};
  const keepMissing = settings.keepMissing === true;
  const yFields = Array.isArray(component.yFields) ? component.yFields.filter(field => typeof field === 'string' && field) : [];
  const fields = yFields.length ? yFields : (typeof component.yField === 'string' && component.yField ? [component.yField] : []);
  const xField = typeof component.xField === 'string' ? component.xField : '';
  const items = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const parts = fields.map(name => ({ name, value: numericValue(row[name]) }));
    if (!keepMissing && parts.every(part => part.value === null)) continue;
    if (!parts.length) continue;
    items.push({ label: String(row[xField] ?? ''), parts, row });
  }
  const sort = options.sort;
  if (sort === 'value-desc' || sort === 'value-asc') {
    items.sort((left, right) => {
      const a = sumPresent(left.parts);
      const b = sumPresent(right.parts);
      if (a === null && b === null) return left.label.localeCompare(right.label);
      if (a === null) return 1;
      if (b === null) return -1;
      const diff = sort === 'value-desc' ? b - a : a - b;
      return diff || left.label.localeCompare(right.label);
    });
  } else if (sort === 'label') items.sort((left, right) => left.label.localeCompare(right.label));
  const limit = resolveLimit(options.limit, limitDefault);
  if (options.others === true && items.length > limit) {
    const rest = items.slice(limit);
    const kept = items.slice(0, limit);
    const names = [];
    for (const item of items) for (const part of item.parts) if (!names.includes(part.name)) names.push(part.name);
    const parts = names.map(name => {
      let total = 0;
      let any = false;
      for (const item of rest) {
        const part = item.parts.find(entry => entry.name === name);
        if (!part || part.value === null) continue;
        total += part.value;
        any = true;
      }
      return { name, value: any ? total : null };
    });
    if (parts.some(part => part.value !== null)) kept.push({ label: 'Other', parts, row: {} });
    return kept;
  }
  return items.slice(0, limit);
}
