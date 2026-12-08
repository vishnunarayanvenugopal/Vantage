import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { executePageSpec } from '../../apps/health-web/src/adaptive-data.js';
import { dataCatalog, validatePageSpec } from '../../apps/health-web/src/page-spec.js';

const day = { localDate: '2026-11-25', timeZone: 'UTC' };
const router = { call: async () => ({}) } as never;
const context = {} as never;

function page(source: string, params: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    title: 'New source',
    queries: [{ id: 'q', source, params }],
    components: [{ id: 'heading', lego: 'ui.heading@1', text: 'New source', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } }]
  };
}

const transaction = {
  id: '11111111-1111-4111-8111-111111111111',
  date: '2026-11-20',
  kind: 'expense',
  group: 'Essentials',
  category: 'Groceries',
  description: 'Market',
  amountMinor: 25000,
  account: 'Bank',
  toAccount: '',
  currency: 'INR',
  status: 'posted',
  source: 'manual'
};

const financeValue = {
  transactions: [transaction, {
    ...transaction,
    id: '22222222-2222-4222-8222-222222222222',
    date: '2026-10-02',
    kind: 'income',
    group: 'Wealth',
    category: 'Salary',
    description: 'Employer',
    amountMinor: 100000
  }],
  budgets: [{ id: '33333333-3333-4333-8333-333333333333', month: '2026-11', group: 'Essentials', category: 'Groceries', limitMinor: 300000 }],
  holdings: [{
    id: '44444444-4444-4444-8444-444444444444', name: 'Index fund', identifier: 'TEST', bucket: 'Long term',
    units: 10, investedMinor: 100000, navMicros: 1200000, navAsOf: '2026-11-20', source: 'manual'
  }]
};

function fakePool(): Pool {
  return {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('current_personal_owner')) {
        return { rows: [{ owner: 'owner-a' }] };
      }
      if (sql.includes('personal_journals')) {
        const domain = params?.[1];
        if (domain === 'finance') return { rows: [{ revision: 1, value: financeValue }] };
        if (domain === 'career') {
          return { rows: [{ revision: 1, value: { records: [{
            id: '55555555-5555-4555-8555-555555555555', date: '2026-11-21', area: 'skills',
            title: 'Read a chapter', status: 'Done', next: '', source: 'manual'
          }] } }] };
        }
        return { rows: [] };
      }
      if (sql.includes('conversation_exchanges')) {
        if (params?.[1] !== 'owner-a') return { rows: [] };
        const exchange = {
          local_date: '2026-11-24',
          started_at: new Date('2026-11-24T10:15:00.000Z'),
          time_zone: 'UTC',
          outcome: 'answered',
          channel: 'typed',
          elapsed_ms: 2100,
          tools: [{ name: 'data.read', ms: 100, ok: true }, { name: 'data.read', ms: 300, ok: false }],
          legos: ['ui.table@1'],
          question: 'How did today look?'
        };
        if (sql.includes('started_at')) return { rows: [exchange] };
        return { rows: [{ local_date: exchange.local_date, tools: exchange.tools }] };
      }
      return { rows: [] };
    }
  } as unknown as Pool;
}

describe('new data sources', () => {
  it('admits every proposed source after the catalogue adds it', () => {
    const sources = [
      'health.tracker.entries@1', 'health.trackers.daily@1', 'finance.transactions@1',
      'finance.month-totals@1', 'finance.budgets@1', 'finance.holdings@1', 'career.records@1',
      'chat.exchanges@1', 'chat.tools@1', 'chat.learnings@1'
    ];
    for (const source of sources) {
      expect(() => validatePageSpec(page(source))).not.toThrow();
      expect(dataCatalog[source as keyof typeof dataCatalog]).toBeDefined();
    }
    expect(dataCatalog['career.records@1'].fields).not.toHaveProperty('done');
  });

  it('allows a year only on sources with one row per day', () => {
    expect(() => validatePageSpec(page('chat.tools@1', { days: 366 }))).not.toThrow();
    expect(() => validatePageSpec(page('health.trackers.daily@1', { days: 366 }))).not.toThrow();
    expect(() => validatePageSpec(page('health.weight.readings@1', { days: 366 }))).not.toThrow();
    expect(() => validatePageSpec(page('career.records@1', { days: 366 }))).not.toThrow();
    expect(() => validatePageSpec(page('finance.transactions@1', { days: 366 }))).toThrow(/at most 31/);
  });

  it('reads stored chats for the signed-in owner only', async () => {
    const mine = await executePageSpec(page('chat.exchanges@1', { days: 7 }), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-a'
    });
    expect(mine.queries[0]?.rows[0]).toMatchObject({
      localDate: '2026-11-24', hour: 10, weekday: 'Tuesday', outcome: 'answered',
      channel: 'typed', elapsedMs: 2100, tools: 2, legos: 1, question: 'How did today look?'
    });
    const other = await executePageSpec(page('chat.exchanges@1', { days: 7 }), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-b'
    });
    expect(other.queries[0]?.rows).toEqual([]);
  });

  it('counts tool calls and failures per day', async () => {
    const result = await executePageSpec(page('chat.tools@1', { days: 7 }), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-a'
    });
    expect(result.queries[0]?.rows).toEqual([
      { localDate: '2026-11-24', tool: 'data.read', calls: 2, failed: 1, averageMs: 200 }
    ]);
  });

  it('maps finance journal rows into transactions, month totals, budgets and holdings', async () => {
    const transactions = await executePageSpec(page('finance.transactions@1', { days: 30 }), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-a'
    });
    expect(transactions.queries[0]?.rows).toEqual([
      { localDate: '2026-11-20', flow: 'Expense', group: 'Essentials', category: 'Groceries', payee: 'Market', account: 'Bank', minorUnits: 25000, status: 'posted' }
    ]);
    const otherOwner = await executePageSpec(page('finance.transactions@1', { days: 30 }), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-b'
    });
    expect(otherOwner.queries[0]?.rows).toEqual([]);
    const totals = await executePageSpec(page('finance.month-totals@1', { month: '2026-11' }), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-a'
    });
    expect(totals.queries[0]?.rows).toEqual([
      { month: '2026-10', flow: 'Income', group: 'Wealth', minorUnits: 100000 },
      { month: '2026-11', flow: 'Expense', group: 'Essentials', minorUnits: 25000 }
    ]);
    const budgets = await executePageSpec(page('finance.budgets@1', { month: '2026-11' }), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-a'
    });
    expect(budgets.queries[0]?.rows).toEqual([{
      month: '2026-11', group: 'Essentials', category: 'Groceries',
      plannedMinorUnits: 300000, spentMinorUnits: 25000, leftMinorUnits: 275000
    }]);
    const holdings = await executePageSpec(page('finance.holdings@1'), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-a'
    });
    expect(holdings.queries[0]?.rows).toEqual([{
      fund: 'Index fund', bucket: 'Long term', units: 10, investedMinorUnits: 100000,
      navDate: '2026-11-20', valueMinorUnits: 120000, gainMinorUnits: 20000
    }]);
  });

  it('maps career records without inventing a done field', async () => {
    const result = await executePageSpec(page('career.records@1', { days: 30 }), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-a'
    });
    expect(result.queries[0]?.rows).toEqual([
      { localDate: '2026-11-21', area: 'skills', title: 'Read a chapter', status: 'Done', next: '' }
    ]);
  });

  it('keeps chat learnings empty until findings are stored', async () => {
    const result = await executePageSpec(page('chat.learnings@1'), day, router, context, {
      pool: fakePool(), workspace: 'workspace-a', owner: 'owner-a'
    });
    expect(result.queries[0]?.rows).toEqual([]);
  });
});
