export function numericValue(value: unknown): number | null;

export function median(values: readonly number[]): number | null;

export function aggregate(rows: readonly object[], field: string, kind?: string): number | null;

export function change(
  latest: number | null,
  previous: number | null,
  mode: string
): { amount: number; text: string } | null;

export function deltaTone(amount: number, deltaGood?: string): 'good' | 'danger' | 'muted';

export function comparisonPair(rows: readonly object[], field: string): { latest: number | null; previous: number | null };

export function lineRuns(values: readonly (number | null)[], missing?: string): number[][];

export function prepareBars(
  rows: readonly object[],
  component?: {
    xField?: string;
    yField?: string;
    yFields?: readonly string[];
    options?: { sort?: string; limit?: number | null; others?: boolean };
  },
  limitDefault?: number,
  settings?: { keepMissing?: boolean }
): { label: string; parts: { name: string; value: number | null }[] }[];

export function seriesFrom(
  rows: readonly object[],
  component?: {
    xField?: string;
    yField?: string;
    yFields?: readonly string[];
    seriesField?: string;
    options?: { seriesLimit?: number };
  }
): { labels: unknown[]; series: { name: string; values: (number | null)[] }[] };
