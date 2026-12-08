import { round } from '@life-os/health-contracts';
import { addMonths } from './clock.js';
import type { FinanceTransaction } from './fixtures.js';

export type Money = { currency: string; minorUnits: number; majorUnits: number };
export type MonthWindow = {
  month: string; timeZone: string; startDate: string; endDateExclusive: string; start: string; endExclusive: string;
};
export type CategoryRow = { category: string; currency: string; minorUnits: number; share: number; sources: string[] };
export type CategoryGroup = { currency: string; categories: CategoryRow[]; totalMinorUnits: number; shareTotal: number };
export type MonthRow = {
  month: string; currency: string; minorUnits: number | null;
  coverage: 'complete' | 'unavailable'; note: string | null;
};
export type Comparison = {
  currency: string; currentMonth: string; previousMonth: string | null;
  currentMinorUnits: number | null; previousMinorUnits: number | null;
  absoluteChangeMinorUnits: number | null; percentChange: number | null; percentReason: string | null;
  rows: MonthRow[];
};
export type DrilldownEntry = {
  sourceId: string; postedAtUTC: string; localDate: string; kind: FinanceTransaction['kind'];
  category: string | null; currency: string; signedMinorUnits: number; spendMinorUnits: number;
};
export type ExcludedEntry = { kind: FinanceTransaction['kind']; category: string | null; currency: string; minorUnits: number };
export type DrilldownResult = { entries: DrilldownEntry[]; duplicatesSuppressed: number; excluded: ExcludedEntry[] };

export function isSpendKind(kind: FinanceTransaction['kind']): boolean {
  return kind === 'purchase' || kind === 'refund';
}

export function spendMinorUnits(transaction: FinanceTransaction): number {
  return isSpendKind(transaction.kind) ? -transaction.signedMinorUnits : 0;
}

function zoneOffsetMs(date: Date, timeZone: string): number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  const parts = Object.fromEntries(format.formatToParts(date).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  const asUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return asUTC - date.getTime();
}

function zonedMidnight(date: string, timeZone: string): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const target = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const next = target - zoneOffsetMs(new Date(guess), timeZone);
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess).toISOString();
}

export function monthWindow(month: string, timeZone: string): MonthWindow {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('invalid finance month');
  new Intl.DateTimeFormat('en', { timeZone });
  const startDate = `${month}-01`, endDateExclusive = `${addMonths(month, 1)}-01`;
  return { month, timeZone, startDate, endDateExclusive, start: zonedMidnight(startDate, timeZone), endExclusive: zonedMidnight(endDateExclusive, timeZone) };
}

export function localMonthOf(instant: string, timeZone: string): string {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = Object.fromEntries(format.formatToParts(new Date(instant)).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}`;
}

function localDateOf(instant: string, timeZone: string): string {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = Object.fromEntries(format.formatToParts(new Date(instant)).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function dedupeTransactions(transactions: readonly FinanceTransaction[]): { transactions: FinanceTransaction[]; duplicates: number } {
  const seen = new Map<string, FinanceTransaction>();
  let duplicates = 0;
  for (const transaction of transactions) {
    const key = `${transaction.owner}|${transaction.sourceId}`;
    const existing = seen.get(key);
    if (!existing) { seen.set(key, { ...transaction }); continue; }
    if (JSON.stringify(existing) !== JSON.stringify(transaction)) throw new Error(`finance fixture conflict: ${transaction.owner}/${transaction.sourceId}`);
    duplicates++;
  }
  return { transactions: [...seen.values()], duplicates };
}

export function monthlyTotals(transactions: readonly FinanceTransaction[], month: string, timeZone: string): Money[] {
  const totals = new Map<string, number>();
  for (const transaction of dedupeTransactions(transactions).transactions) {
    if (!isSpendKind(transaction.kind)) continue;
    if (localMonthOf(transaction.postedAtUTC, timeZone) !== month) continue;
    totals.set(transaction.currency, (totals.get(transaction.currency) ?? 0) + spendMinorUnits(transaction));
  }
  return [...totals.entries()]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(([currency, minorUnits]) => ({ currency, minorUnits, majorUnits: round(minorUnits / 100) }));
}

export function categoryBreakdown(transactions: readonly FinanceTransaction[], month: string, timeZone: string): CategoryGroup[] {
  const groups = new Map<string, Map<string, { minorUnits: number; sources: Set<string> }>>();
  for (const transaction of dedupeTransactions(transactions).transactions) {
    if (!isSpendKind(transaction.kind)) continue;
    if (localMonthOf(transaction.postedAtUTC, timeZone) !== month) continue;
    const currencyGroups = groups.get(transaction.currency) ?? new Map();
    const name = transaction.category?.trim() || 'Uncategorized';
    const entry = currencyGroups.get(name) ?? { minorUnits: 0, sources: new Set<string>() };
    entry.minorUnits += spendMinorUnits(transaction);
    entry.sources.add(transaction.sourceId);
    currencyGroups.set(name, entry); groups.set(transaction.currency, currencyGroups);
  }
  return [...groups.entries()].sort(([first], [second]) => first.localeCompare(second)).map(([currency, currencyGroups]) => {
    const totalMinorUnits = [...currencyGroups.values()].reduce((sum, entry) => sum + entry.minorUnits, 0);
    const categories = [...currencyGroups.entries()].map(([category, entry]) => ({
      category, currency, minorUnits: entry.minorUnits,
      share: totalMinorUnits ? round(entry.minorUnits / totalMinorUnits * 100) : 0,
      sources: [...entry.sources].sort()
    })).sort((first, second) => second.minorUnits - first.minorUnits || first.category.localeCompare(second.category));
    const shareTotal = round(categories.reduce((sum, category) => sum + category.share, 0));
    return { currency, categories, totalMinorUnits, shareTotal };
  });
}

export function coverageByCurrency(coverage: Readonly<Record<string, readonly string[]>>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(coverage).sort(([first], [second]) => first.localeCompare(second)).map(([currency, months]) => [currency, [...months].sort()]));
}

export function monthlyComparison(
  transactions: readonly FinanceTransaction[],
  coverage: Readonly<Record<string, readonly string[]>>,
  month: string,
  timeZone: string,
  months = 3
): Comparison[] {
  if (!Number.isInteger(months) || months < 2 || months > 12) throw new Error('comparison requires 2–12 months');
  const deduped = dedupeTransactions(transactions).transactions;
  const currencies = [...new Set(deduped.filter(transaction => isSpendKind(transaction.kind)).map(transaction => transaction.currency))].sort();
  const totals = new Map<string, Map<string, number>>();
  for (const transaction of deduped) {
    if (!isSpendKind(transaction.kind)) continue;
    const localMonth = localMonthOf(transaction.postedAtUTC, timeZone);
    const currencyTotals = totals.get(localMonth) ?? new Map<string, number>();
    currencyTotals.set(transaction.currency, (currencyTotals.get(transaction.currency) ?? 0) + spendMinorUnits(transaction));
    totals.set(localMonth, currencyTotals);
  }
  return currencies.map(currency => {
    const complete = new Set(coverage[currency] ?? []);
    const rows: MonthRow[] = Array.from({ length: months }, (_, index) => addMonths(month, index - (months - 1))).map(rowMonth => {
      const isComplete = complete.has(rowMonth);
      return {
        month: rowMonth, currency,
        minorUnits: isComplete ? (totals.get(rowMonth)?.get(currency) ?? 0) : null,
        coverage: isComplete ? 'complete' : 'unavailable',
        note: isComplete ? null : 'Ledger coverage does not include this month.'
      };
    });
    const current = rows[rows.length - 1];
    const previous = rows[rows.length - 2];
    const currentMinorUnits = current?.minorUnits ?? null;
    const previousMinorUnits = previous?.minorUnits ?? null;
    const absoluteChangeMinorUnits = currentMinorUnits !== null && previousMinorUnits !== null ? currentMinorUnits - previousMinorUnits : null;
    const percentChange = previousMinorUnits !== null && previousMinorUnits !== 0 && absoluteChangeMinorUnits !== null
      ? round(absoluteChangeMinorUnits / previousMinorUnits * 100) : null;
    const percentReason = previousMinorUnits === null ? 'previous-unavailable' : previousMinorUnits === 0 ? 'base-is-zero' : null;
    return {
      currency, currentMonth: month, previousMonth: previous?.month ?? null,
      currentMinorUnits, previousMinorUnits, absoluteChangeMinorUnits, percentChange, percentReason, rows
    };
  });
}

export function drilldown(transactions: readonly FinanceTransaction[], month: string, timeZone: string): DrilldownResult {
  const deduped = dedupeTransactions(transactions);
  const inMonth = deduped.transactions.filter(transaction => localMonthOf(transaction.postedAtUTC, timeZone) === month);
  const entries: DrilldownEntry[] = inMonth
    .filter(transaction => isSpendKind(transaction.kind))
    .sort((first, second) => first.postedAtUTC.localeCompare(second.postedAtUTC) || first.sourceId.localeCompare(second.sourceId))
    .map(transaction => ({
      sourceId: transaction.sourceId, postedAtUTC: transaction.postedAtUTC, localDate: localDateOf(transaction.postedAtUTC, timeZone),
      kind: transaction.kind, category: transaction.category?.trim() || null, currency: transaction.currency,
      signedMinorUnits: transaction.signedMinorUnits, spendMinorUnits: spendMinorUnits(transaction)
    }));
  const excluded: ExcludedEntry[] = inMonth
    .filter(transaction => !isSpendKind(transaction.kind))
    .sort((first, second) => first.postedAtUTC.localeCompare(second.postedAtUTC) || first.sourceId.localeCompare(second.sourceId))
    .map(transaction => ({
      kind: transaction.kind, category: transaction.category?.trim() || null, currency: transaction.currency,
      minorUnits: Math.abs(transaction.signedMinorUnits)
    }));
  return { entries, duplicatesSuppressed: deduped.duplicates, excluded };
}
