/** One number in the row above the table. `value` is null when there is none; `note` then says why. */
export type CompactNumber = {
  label: string;
  value: number | null;
  unit?: string;
  /** Set when the number is measured against a goal. */
  target?: number;
  /** The upper end, when the goal is a range. */
  targetHigh?: number;
  note?: string;
};

export const compactNumberLimit = 8;

export type CompactChart = {
  /** `numbers` is a card that is only the row of numbers. */
  draw: 'line' | 'bars' | 'table' | 'number' | 'numbers' | 'empty' | 'placeholder';
  title: string;
  rows: Array<Record<string, string | number>>;
  columns: string[];
  x?: string;
  y?: string;
  total: number;
  shownRows: number;
  shownColumns: number;
  note?: string;
  goal?: { value: number; label: string };
  /** Up to six numbers, drawn in one row above the rest of the card. */
  numbers?: CompactNumber[];
  /**
   * Lines already worked out, one per calculation. Each line has its own scale.
   * A phone app draws `points` and does not repeat the arithmetic.
   */
  lines?: Array<{ name: string; unit?: string; points: Array<{ day: string; value: number }>; target?: number; targetHigh?: number }>;
  /**
   * The tables this page read, own table first, then the others a calculation names.
   * `rows` is the newest handful. The card shows a few and reveals the rest on click.
   */
  sources?: Array<{ name: string; columns: string[]; rows: Array<Record<string, string>> }>;
};

type PageLike = {
  title?: string;
  queries?: Array<{ id?: string }>;
  components?: Array<Record<string, unknown>>;
};

type DataLike = { queries?: Array<{ id: string; rows?: Array<Record<string, unknown>> }> };

const smallDraws = /line|area|bar|column|share|kpi|goal|ring|gauge|spark|streak|table|key-value|list/i;

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : fallback;
}

function num(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function componentDraw(component: Record<string, unknown>): CompactChart['draw'] {
  const lego = String(component.lego ?? component.draw ?? '');
  if (/table/i.test(lego)) return 'table';
  if (/kpi|goal|progress/i.test(lego)) return 'number';
  if (/bar|share|column/i.test(lego)) return 'bars';
  if (/line|area|spark/i.test(lego)) return 'line';
  return smallDraws.test(lego) ? 'line' : 'placeholder';
}

function rowsOf(data: DataLike, queryId: unknown): Array<Record<string, unknown>> {
  const id = typeof queryId === 'string' ? queryId : '';
  return data.queries?.find(query => query.id === id)?.rows ?? [];
}

function bucket(rows: Array<Record<string, string | number>>, x: string, y: string, limit: number) {
  if (rows.length <= limit) return rows;
  const size = Math.ceil(rows.length / limit);
  const out: Array<Record<string, string | number>> = [];
  for (let index = 0; index < rows.length; index += size) {
    const slice = rows.slice(index, index + size);
    const values = slice.map(row => num(row[y])).filter((value): value is number => value !== null);
    const last = slice.at(-1);
    out.push({ [x]: String(last?.[x] ?? ''), [y]: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0 });
  }
  return out;
}

function figureNote(page: PageLike): string {
  return (page.components ?? [])
    .filter(item => item.lego === 'ui.text@1')
    .map(item => text(item.text, ''))
    .filter(Boolean)
    .join(' ');
}

function aggregate(rows: Array<Record<string, unknown>>, field: string, how: unknown): number | null {
  if (how === 'count') return rows.length;
  const values = rows.map(row => row[field]).filter(value => value !== null && value !== undefined && value !== '')
    .map(num).filter((value): value is number => value !== null);
  if (!values.length) return null;
  if (how === 'sum') return values.reduce((sum, value) => sum + value, 0);
  if (how === 'average') return values.reduce((sum, value) => sum + value, 0) / values.length;
  if (how === 'min') return Math.min(...values);
  if (how === 'max') return Math.max(...values);
  if (how === 'median') {
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] ?? null : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  }
  return values.at(-1) ?? null;
}

/** The number one number block shows, read the way the full page reads it. */
function numberOf(component: Record<string, unknown>, data: DataLike): CompactNumber {
  const field = typeof component.valueField === 'string' ? component.valueField : 'value';
  const target = num(component.target);
  const hasTarget = component.target !== undefined && component.target !== null && target !== null;
  const value = aggregate(rowsOf(data, component.query), field, hasTarget ? 'latest' : component.aggregation ?? 'latest');
  const unit = text(component.unit, '');
  return {
    label: text(component.title, field),
    value,
    ...(unit ? { unit } : {}),
    ...(hasTarget ? { target } : {})
  };
}

function tidyNumbers(numbers: readonly CompactNumber[]): CompactNumber[] {
  return numbers.slice(0, compactNumberLimit).map(item => {
    const unit = text(item.unit, '');
    const note = text(item.note, '');
    return {
      label: text(item.label, 'Value'),
      value: typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null,
      ...(unit ? { unit } : {}),
      ...(typeof item.target === 'number' && Number.isFinite(item.target) ? { target: item.target } : {}),
      ...(typeof item.targetHigh === 'number' && Number.isFinite(item.targetHigh) ? { targetHigh: item.targetHigh } : {}),
      ...(note ? { note } : {})
    };
  });
}

/**
 * The small card for one page.
 * A page that is one block keeps its own shape. A page with number blocks next to other blocks, or with several
 * number blocks, shows the numbers in one row and the first other block under them.
 * `extra.numbers` replaces the numbers read from the page. Use it for numbers that no query on the page produces.
 */
function tidyLines(lines: CompactChart['lines']): CompactChart['lines'] {
  return (lines ?? []).slice(0, 8).flatMap(line => {
    const points = line.points.filter(point => typeof point.day === 'string' && typeof point.value === 'number' && Number.isFinite(point.value));
    if (points.length < 2) return [];
    const unit = text(line.unit, '');
    const target = num(line.target);
    const targetHigh = num(line.targetHigh);
    return [{
      name: text(line.name, 'Value'), ...(unit ? { unit } : {}), points: points.slice(-90),
      ...(target !== null ? { target } : {}),
      ...(targetHigh !== null ? { targetHigh } : {})
    }];
  });
}

export function compactFromPage(page: PageLike, data: DataLike, extra?: { numbers?: readonly CompactNumber[]; lines?: CompactChart['lines'] }): CompactChart {
  const bound = (page.components ?? []).filter(item => typeof item.query === 'string');
  const numberBlocks = bound.filter(item => componentDraw(item) === 'number');
  const others = bound.filter(item => componentDraw(item) !== 'number');
  const given = extra?.numbers?.length ? tidyNumbers(extra.numbers) : undefined;
  const lines = tidyLines(extra?.lines);
  const withLines = (chart: CompactChart): CompactChart => lines?.length ? { ...chart, lines } : chart;
  if (!given && bound.length <= 1) return withLines(single(page, data, bound));
  if (!given && numberBlocks.length === 0) {
    const first = single(page, data, others.slice(0, 1));
    const more = others.length - 1;
    const note = [first.note, `${more} more on the full page.`].filter(Boolean).join(' ');
    return withLines({ ...first, note });
  }
  const numbers = given ?? tidyNumbers(numberBlocks.map(item => numberOf(item, data)));
  const title = text(page.title, 'Result');
  const main = others[0];
  // Text blocks that stand in for a given number are already in the row.
  const body = main
    ? single({ ...page, components: (page.components ?? []).filter(item => item === main || (item.lego === 'ui.text@1' && !(given && String(item.id ?? '').startsWith('num-')))) }, data, [main])
    : undefined;
  if (!body || body.draw === 'placeholder') {
    return withLines({ draw: 'numbers', title, rows: [], columns: [], total: 0, shownRows: 0, shownColumns: 0, numbers });
  }
  return withLines({ ...body, numbers });
}

function single(page: PageLike, data: DataLike, components: Array<Record<string, unknown>>): CompactChart {
  const title = text(page.title, 'Result');
  const figures = figureNote(page);
  const component = components[0];
  if (!component) return { draw: 'empty', title, rows: [], columns: [], total: 0, shownRows: 0, shownColumns: 0, note: figures || 'No rows for this.' };
  const source = rowsOf(data, component.query);
  if (!source.length) return { draw: 'empty', title: text(component.title, title), rows: [], columns: [], total: 0, shownRows: 0, shownColumns: 0, note: figures || 'No rows for this.' };
  const draw = componentDraw(component);
  const chartTitle = text(component.title, title);
  if (draw === 'placeholder') {
    return { draw, title: chartTitle, rows: [], columns: [], total: source.length, shownRows: 0, shownColumns: 0, note: 'Open the full page.' };
  }
  const x = typeof component.xField === 'string' ? component.xField : 'name';
  const y = typeof component.yField === 'string' ? component.yField : typeof component.valueField === 'string' ? component.valueField : 'value';
  if (draw === 'number') {
    const goal = num(component.target);
    const value = aggregate(source, y, goal !== null && component.target != null ? 'latest' : component.aggregation ?? 'latest');
    return {
      draw, title: chartTitle, x, y,
      rows: [{ [y]: value ?? 0 }],
      columns: [y],
      total: source.length, shownRows: 1, shownColumns: 1,
      ...(goal !== null && component.target != null ? { goal: { value: goal, label: `${value ?? 0} of ${goal}` } } : {})
    };
  }
  if (draw === 'table') {
    const listed = Array.isArray(component.columns)
      ? component.columns.flatMap(item => item && typeof item === 'object' && typeof (item as { field?: unknown }).field === 'string' ? [(item as { field: string }).field] : [])
      : [];
    const keys = listed.length ? listed : Object.keys(source[0] ?? {});
    const roomy = source.length <= 12;
    const columns = keys.slice(0, roomy ? 8 : 4);
    const rows = source.slice(0, roomy ? source.length : 5).map(row => Object.fromEntries(columns.map(column => {
      const value = num(row[column]);
      return [column, value ?? text(row[column], '')];
    })));
    const clipped = source.length > rows.length || keys.length > columns.length
      ? `${rows.length} of ${source.length} rows, ${columns.length} of ${keys.length} columns`
      : '';
    const note = [clipped, figures].filter(Boolean).join(' ');
    return { draw, title: chartTitle, rows, columns, total: source.length, shownRows: rows.length, shownColumns: columns.length, ...(note ? { note } : {}) };
  }
  const pairs = source.flatMap(row => {
    const label = text(row[x], '');
    const value = num(row[y]);
    return label && value !== null ? [{ [x]: label, [y]: value }] : [];
  });
  if (draw === 'bars' && pairs.length > 8) {
    const top = [...pairs].sort((left, right) => Number(right[y]) - Number(left[y])).slice(0, 7);
    const rest = pairs.filter(row => !top.includes(row));
    const other = rest.reduce((sum, row) => sum + Number(row[y]), 0);
    const rows = [...top, { [x]: 'Other', [y]: other }];
    return { draw, title: chartTitle, rows, columns: [x, y], x, y, total: pairs.length, shownRows: rows.length, shownColumns: 2, note: `${pairs.length - 7} more in Other` };
  }
  const rows = draw === 'line' ? bucket(pairs, x, y, 60) : pairs.slice(0, 8);
  const note = pairs.length > rows.length ? `${rows.length} of ${pairs.length} points` : undefined;
  return { draw, title: chartTitle, rows, columns: [x, y], x, y, total: pairs.length, shownRows: rows.length, shownColumns: 2, ...(note ? { note } : {}) };
}
