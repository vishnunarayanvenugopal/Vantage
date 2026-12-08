import type { Pool } from 'pg';
import { readPersonalJournal } from './personal-journals.js';
import type { FinanceRepository, FinanceTransaction, PortfolioRow } from '../../finance/src/fixtures.js';

/**
 * Read-only finance repository backed by the owner's personal finance journal.
 *
 * The adaptive finance LEGO was written against a synthetic fixture. In personal
 * mode the owner's journal is the only finance source, so this adapter maps the
 * journal rows into the same `FinanceRepository` shape. It never writes, never
 * reaches a network and never mixes another workspace's records.
 */

type JournalTransaction = {
  id: string;
  date: string;
  kind: 'expense' | 'income' | 'transfer' | 'investment';
  group: string;
  category: string;
  description: string;
  amountMinor: number;
  account: string;
  toAccount: string;
  currency: 'INR';
  status: 'posted' | 'pending' | 'void';
  source: 'manual';
};

type JournalHolding = {
  id: string;
  name: string;
  identifier: string;
  bucket: string;
  units: number;
  investedMinor: number;
  navMicros: number | null;
  navAsOf: string | null;
  source: 'manual';
};

type JournalValue = {
  transactions: JournalTransaction[];
  budgets: Array<{ id: string; month: string; group: string; category: string; limitMinor: number }>;
  holdings: JournalHolding[];
};

const empty: JournalValue = { transactions: [], budgets: [], holdings: [] };

function kindOf(kind: JournalTransaction['kind']): FinanceTransaction['kind'] {
  if (kind === 'expense') return 'purchase';
  if (kind === 'income') return 'income';
  if (kind === 'transfer') return 'transfer';
  return 'contribution';
}

export type PersonalFinanceRepository = FinanceRepository & { refresh(): Promise<void> };

export function personalFinanceRepository(pool: Pool, workspace: string): PersonalFinanceRepository {
  let value: JournalValue = empty;
  let revision = 0;
  return {
    get revision() { return `personal-journal@${revision}`; },
    clock: new Date().toISOString(),
    zone: 'UTC',
    transactions(owner) {
      return value.transactions
        .filter(transaction => transaction.status !== 'void')
        .map(transaction => {
          const kind = kindOf(transaction.kind);
          const magnitude = Math.abs(transaction.amountMinor);
          return {
            owner,
            sourceId: transaction.id,
            postedAtUTC: `${transaction.date}T00:00:00.000Z`,
            kind,
            category: transaction.category,
            currency: transaction.currency,
            signedMinorUnits: kind === 'income' ? magnitude : -magnitude
          };
        });
    },
    coverage() {
      const months = new Set<string>();
      for (const transaction of value.transactions) if (transaction.status !== 'void') months.add(transaction.date.slice(0, 7));
      const now = new Date();
      for (let offset = 0; offset < 3; offset++) {
        months.add(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1)).toISOString().slice(0, 7));
      }
      return { INR: [...months].sort() };
    },
    portfolio(owner): PortfolioRow[] {
      return value.holdings
        .filter(holding => holding.navMicros !== null && holding.navAsOf !== null)
        .map(holding => ({
          owner,
          syntheticFund: holding.name,
          asOf: holding.navAsOf as string,
          valuationINR: Math.round(holding.units * (holding.navMicros as number) / 10_000 * 100) / 100,
          targetPercent: 0
        }));
    },
    async refresh() {
      const read = await readPersonalJournal(pool, workspace, 'finance');
      value = read.value as JournalValue;
      revision = read.revision;
    }
  };
}
