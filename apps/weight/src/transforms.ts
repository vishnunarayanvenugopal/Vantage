import { meanOfObservedDailyMeans as healthMeanOfObservedDailyMeans } from '@life-os/lego-weight';

/**
 * Weight readings are point observations. Readings are not additive. The
 * aggregation is the existing Health rule: first the mean of each observed
 * local day, then the mean of those observed daily means. Missing days remain
 * unknown, never zero. The rule itself lives in the Weight LEGO so this
 * analysis layer reuses it instead of re-implementing it.
 */
export type WeightReading = { localDate: string; weightKg: number };

export type DailyMean = { localDate: string; meanKg: number; measurements: number };

export type MonthWeight = {
  month: string;
  unit: 'kg';
  averageKg: number | null;
  observedDays: number;
  measurementCount: number;
  coverage: 'observed' | 'unavailable';
  aggregation: 'mean-of-observed-daily-means';
  dailyMeans: DailyMean[];
  note: string | null;
};

export function meanOfObservedDailyMeans(readings: readonly WeightReading[]) {
  return healthMeanOfObservedDailyMeans(readings);
}

export function monthWeight(month: string, readings: readonly WeightReading[]): MonthWeight {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('use a calendar month such as 2026-11');
  const inMonth = readings.filter(reading => reading.localDate.slice(0, 7) === month);
  const result = healthMeanOfObservedDailyMeans(inMonth);
  return {
    month,
    unit: 'kg',
    averageKg: result.averageKg,
    observedDays: result.observedDays,
    measurementCount: result.measurementCount,
    coverage: result.observedDays ? 'observed' : 'unavailable',
    aggregation: 'mean-of-observed-daily-means',
    dailyMeans: result.dailyMeans,
    note: result.observedDays ? 'Mean of observed daily means; missing days remain unknown.' : 'No Weight observations in this month; the value is unknown, not zero.'
  };
}

export function monthWeights(months: readonly string[], readings: readonly WeightReading[]): MonthWeight[] {
  return months.map(month => monthWeight(month, readings));
}
