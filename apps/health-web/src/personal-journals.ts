import type { Pool } from 'pg';
import { z } from 'zod';
import { readPersonalJournalRow, writePersonalJournalRow } from './store-adapter.js';

const date = z.iso.date();
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const title = z.string().trim().min(1).max(180);
const detail = z.string().trim().max(500);
const id = z.uuid();
const minor = z.number().int().min(0).max(100_000_000_000);
const group = z.enum(['Essentials','Lifestyle','Growth','Wealth','Other']);
const transaction = z.strictObject({
  id, date, kind: z.enum(['expense','income','transfer','investment']), group, category: title,
  description: title, amountMinor: minor.min(1), account: title, toAccount: detail,
  currency: z.literal('INR'), status: z.enum(['posted','pending','void']), source: z.literal('manual')
}).refine(row => row.kind !== 'transfer' || (row.toAccount && row.toAccount !== row.account), 'Select a different destination account');
const budget = z.strictObject({ id, month, group, category: title, limitMinor: minor });
const holding = z.strictObject({
  id, name: title, identifier: detail, bucket: detail, units: z.number().min(0).max(1_000_000),
  investedMinor: minor, navMicros: minor.max(100_000_000).nullable(), navAsOf: date.nullable(), source: z.literal('manual')
}).refine(row => (row.navMicros === null) === (row.navAsOf === null), 'Enter NAV with its date');
const careerRecord = z.strictObject({
  id, date, area: z.enum(['skills','projects','opportunities']), title,
  status: z.enum(['Planned','In progress','Done','Paused']), next: detail, source: z.literal('manual')
});
const records = <T extends { id: string }>(schema: z.ZodType<T>, max: number) =>
  z.array(schema).max(max).refine(rows => new Set(rows.map(row => row.id)).size === rows.length, 'Duplicate record ID');
const schemas = {
  finance: z.strictObject({ transactions: records(transaction, 5000), budgets: records(budget, 1500), holdings: records(holding, 1000) }),
  career: z.strictObject({ records: records(careerRecord, 5000) })
};
export const personalDomain = z.enum(['finance','career']);
type Domain = z.infer<typeof personalDomain>;
const empty = { finance: { transactions: [], budgets: [], holdings: [] }, career: { records: [] } };

export async function readPersonalJournal(pool: Pool, workspace: string, domain: Domain, owner?: string | null) {
  const row = await readPersonalJournalRow(pool, workspace, owner, domain);
  return row ? { revision: row.revision, value: schemas[domain].parse(row.value) } : { revision: 0, value: empty[domain] };
}

export async function savePersonalJournal(pool: Pool, workspace: string, domain: Domain, body: unknown, owner?: string | null) {
  const { revision, value } = z.strictObject({ revision: z.number().int().min(0).max(2_147_483_646), value: schemas[domain] }).parse(body);
  const rowCount = await writePersonalJournalRow(pool, workspace, owner, domain, revision, value);
  if (rowCount !== 1) return null;
  return { revision: revision + 1, value };
}
