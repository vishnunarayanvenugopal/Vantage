import type { Pool } from 'pg';
import { dataCatalog, registeredDataCatalog } from './page-spec.js';

const catalogSources = [...Object.values(dataCatalog), ...Object.values(registeredDataCatalog)];

export const datasetConfigs = catalogSources.map(source => ({
  id: source.id,
  description: source.description,
  fields: Object.fromEntries(Object.entries(source.fields)) as Record<string, string>
}));

export function datasetFields(source: string): Record<string, string> | undefined {
  const found = datasetConfigs.find(item => item.id === source);
  return found ? { ...found.fields } : undefined;
}

/** Flat tables the page can read without a hand-written branch. Names here are the only tables this reader may touch. */
export const flatDatasets = {
  'records.measures@1': {
    table: 'item_measures',
    fields: { item: 'text', measure: 'text', toAmount: 'number', toMeasure: 'text' },
    columns: { item: 'item', measure: 'measure', toAmount: 'to_amount', toMeasure: 'to_measure' }
  }
} as const;

export type RowStore = { query(sql: string, params: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };

export function isFlatDataset(source: string) {
  return Object.hasOwn(flatDatasets, source);
}

export async function readFlat(store: RowStore, workspace: string, source: string) {
  const spec = flatDatasets[source as keyof typeof flatDatasets];
  if (!spec) return undefined;
  const select = Object.entries(spec.columns).map(([name, column]) => `${column} AS "${name}"`).join(', ');
  const { rows } = await store.query(
    `SELECT ${select} FROM ${spec.table} WHERE workspace=$1 ORDER BY 1 LIMIT 200`,
    [workspace]
  );
  return rows.map(row => {
    const out: Record<string, unknown> = {};
    for (const name of Object.keys(spec.fields)) out[name] = spec.fields[name as keyof typeof spec.fields] === 'number' ? Number(row[name]) : row[name];
    return out;
  });
}

export function poolStore(pool: Pool): RowStore {
  return { query: (sql, params) => pool.query(sql, params) };
}
