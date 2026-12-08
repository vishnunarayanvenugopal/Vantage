export declare function rowsOf(rows: unknown): Array<Record<string, unknown>>;
export declare function hasValue(value: unknown): boolean;
export declare function valuePresent(value: unknown, threshold?: unknown): boolean;
export declare function presentCount(rows: unknown, fields: unknown): number;
export declare function coverageOf(rows: unknown, fields?: unknown): 'empty' | 'partial' | 'ready';
export declare function sumPresent(values: unknown): number | null;
export declare function shareItems(rows: unknown, component?: unknown, settings?: unknown): {
  items: Array<{ label: string; value: number; row: Record<string, unknown>; share: number | null }>;
  total: number | null;
  missing: number;
};
export declare function dateKey(value: unknown): string;
export declare function streakFrom(rows: unknown, settings?: unknown): {
  count: number;
  anchor: string | null;
  lastDays: Array<{ date: string; done: boolean }>;
};
export declare function binValues(values: unknown, bins?: unknown): Array<{
  start: number;
  end: number;
  count: number;
  values: number[];
}>;
export declare function quantiles(values: unknown): {
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
} | null;
export declare function waterfallSteps(rows: unknown, settings?: unknown): {
  steps: Array<{ label: string; value: number; start: number; end: number; kind: 'up' | 'down' }>;
  total: number | null;
};
export declare function treemapLayout(items: unknown, width: number, height: number): Array<{
  label: string;
  value: number;
  x: number;
  y: number;
  width: number;
  height: number;
  group?: string;
}>;
export declare function runningTotal(values: unknown): Array<number | null>;
export declare function parseHour(value: unknown): number | null;
export declare function formatDuration(value: unknown): string;
export declare function formatNumber(value: unknown, component?: unknown, formatOverride?: string): string;
export declare function percentText(share: unknown): string;
export declare function weekdayName(date: string): string;
export declare function yearCells(rows: unknown, settings?: unknown): {
  cells: Array<{ date: string; value: number | null; present: boolean }>;
  start: string;
  end: string;
  weeks: number;
};
