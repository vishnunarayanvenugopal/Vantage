import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const financeKind = z.enum(['purchase', 'refund', 'transfer', 'contribution', 'income']);
export type FinanceKind = z.infer<typeof financeKind>;

const moneyRow = z.tuple([
  z.string().min(1), z.string().min(1), z.string().min(1), financeKind,
  z.string().nullable(), z.string().regex(/^[A-Z]{3}$/), z.number().int()
]);

const fixtureSchema = z.strictObject({
  clock: z.string().min(1),
  zone: z.string().min(1),
  users: z.array(z.string().min(1)),
  moneyColumns: z.array(z.string()),
  transactions: z.array(moneyRow),
  ledgerCoverage: z.record(z.string(), z.record(z.string(), z.array(z.string()))),
  weightColumns: z.array(z.string()),
  weights: z.array(z.tuple([z.string(), z.string(), z.number()])),
  portfolioColumns: z.array(z.string()),
  portfolioA: z.array(z.tuple([z.string(), z.string(), z.number(), z.number()]))
});

export type FinanceFixture = z.infer<typeof fixtureSchema>;

export type FinanceTransaction = {
  owner: string;
  sourceId: string;
  postedAtUTC: string;
  kind: FinanceKind;
  category: string | null;
  currency: string;
  signedMinorUnits: number;
};

export type PortfolioRow = {
  owner: string;
  syntheticFund: string;
  asOf: string;
  valuationINR: number;
  targetPercent: number;
};

export interface FinanceRepository {
  readonly revision: string;
  readonly clock: string;
  readonly zone: string;
  transactions(owner: string): readonly FinanceTransaction[];
  coverage(owner: string): Readonly<Record<string, readonly string[]>>;
  portfolio(owner: string): readonly PortfolioRow[];
}

export const defaultFinanceFixturePath = 'governance/personal-fixtures/finance.json';

export function loadFinanceFixture(path = process.env.LIFE_OS_FINANCE_FIXTURE ?? defaultFinanceFixturePath): FinanceFixture {
  return fixtureSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function fixtureRevision(fixture: FinanceFixture): string {
  return 'synthetic-fixtures@sha256:' + createHash('sha256').update(JSON.stringify(fixture)).digest('hex');
}

export function syntheticFinanceRepository(fixture: FinanceFixture = loadFinanceFixture()): FinanceRepository {
  const transactions: FinanceTransaction[] = fixture.transactions.map(row => ({
    owner: row[0], sourceId: row[1], postedAtUTC: row[2], kind: row[3],
    category: row[4], currency: row[5], signedMinorUnits: row[6]
  }));
  const portfolio: PortfolioRow[] = fixture.portfolioA.map(row => ({
    owner: 'A', syntheticFund: row[0], asOf: row[1], valuationINR: row[2], targetPercent: row[3]
  }));
  const revision = fixtureRevision(fixture);
  return {
    revision,
    clock: fixture.clock,
    zone: fixture.zone,
    transactions: owner => transactions.filter(row => row.owner === owner).map(row => ({ ...row })),
    coverage: owner => Object.fromEntries(Object.entries(fixture.ledgerCoverage[owner] ?? {}).map(([currency, months]) => [currency, [...months]])),
    portfolio: owner => portfolio.filter(row => row.owner === owner).map(row => ({ ...row }))
  };
}

export function mutateFinanceFixture(base: FinanceFixture, mutate: (fixture: FinanceFixture) => void): FinanceFixture {
  const copy = structuredClone(base);
  mutate(copy);
  return fixtureSchema.parse(copy);
}

export function addTransaction(fixture: FinanceFixture, row: [string, string, string, FinanceKind, string | null, string, number]): void {
  fixture.transactions.push(row);
}
