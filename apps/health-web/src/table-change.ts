import { z } from 'zod';
import { runTableQuery, type TableRow } from './table-query.js';
import { parseEntryValues, type TrackerContract } from './trackers.js';

const where = z.array(z.strictObject({
  field: z.string().min(1).max(40),
  comparison: z.enum(['equals', 'not-equals', 'contains', 'greater', 'less', 'between', 'in', 'missing']),
  value: z.unknown().optional(),
  valueTo: z.unknown().optional()
})).max(12);

export const tableChangeRequest = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('delete'), table: z.string(), where, match: z.enum(['all', 'any']).optional() }),
  z.strictObject({ kind: z.literal('update'), table: z.string(), where, match: z.enum(['all', 'any']).optional(), set: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    kind: z.literal('merge'), table: z.string(), key: z.array(z.string().min(1)).min(1).max(4),
    sum: z.array(z.string()).max(8).optional()
  })
]);
export type TableChangeRequest = z.infer<typeof tableChangeRequest>;

export type ChangePreview = {
  kind: TableChangeRequest['kind'];
  count: number;
  examples: Array<{ before: Record<string, unknown>; after: Record<string, unknown> | null }>;
  rows: TableRow[];
};

function known(contract: TrackerContract, name: string) {
  if (!contract.fields.some(field => field.name === name)) {
    throw new Error(`No field named ${name}. Fields: ${contract.fields.map(field => field.name).join(', ')}`);
  }
}

/** Preview a row change. Zero matches throws, so nothing is staged. */
export function previewChange(contract: TrackerContract, rows: TableRow[], request: TableChangeRequest): ChangePreview {
  const parsed = tableChangeRequest.parse(request);
  if (parsed.kind === 'merge') {
    for (const name of [...parsed.key, ...(parsed.sum ?? [])]) known(contract, name);
    const groups = new Map<string, TableRow[]>();
    for (const row of rows) {
      const id = JSON.stringify(parsed.key.map(name => row.values[name]));
      groups.set(id, [...(groups.get(id) ?? []), row]);
    }
    const next: TableRow[] = [];
    const examples: ChangePreview['examples'] = [];
    for (const group of groups.values()) {
      if (group.length === 1) { next.push(group[0]!); continue; }
      const values = { ...group[0]!.values };
      for (const name of parsed.sum ?? []) {
        values[name] = group.reduce((sum, row) => sum + (typeof row.values[name] === 'number' ? row.values[name] : 0), 0);
      }
      const merged = { id: group[0]!.id, at: group[0]!.at, values };
      next.push(merged);
      if (examples.length < 5) examples.push({ before: group[0]!.values, after: values });
    }
    const count = rows.length - next.length;
    if (!count) throw new Error('No rows share that key, so nothing would merge.');
    return { kind: 'merge', count, examples, rows: next };
  }
  for (const item of parsed.where) known(contract, item.field);
  if (parsed.kind === 'update') for (const name of Object.keys(parsed.set)) known(contract, name);
  const matched = runTableQuery(contract, rows, { table: contract.name, where: parsed.where, ...(parsed.match ? { match: parsed.match } : {}) });
  const ids = new Set(matched.rows.map(row => String(row.id)));
  if (!ids.size) throw new Error('No rows match, so nothing was staged.');
  const examples: ChangePreview['examples'] = [];
  const next = rows.flatMap(row => {
    if (!ids.has(row.id)) return [row];
    if (parsed.kind === 'delete') {
      if (examples.length < 5) examples.push({ before: row.values, after: null });
      return [];
    }
    const merged = { ...row.values, ...parsed.set };
    const validated = parseEntryValues(contract, merged);
    const values: Record<string, unknown> = { ...validated };
    for (const [key, val] of Object.entries(row.values)) {
      if (!contract.fields.some(field => field.name === key) && val !== undefined) {
        values[key] = val;
      }
    }
    if (examples.length < 5) examples.push({ before: row.values, after: values });
    return [{ ...row, values }];
  });
  return { kind: parsed.kind, count: ids.size, examples, rows: next };
}
