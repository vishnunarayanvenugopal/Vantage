import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { z } from 'zod';
import { readTableSettings, saveTableSettings, settingsConnector, type SettingsConnector } from './table-settings.js';
import { listTrackers, saveEntry } from './trackers.js';

/**
 * Generic optional connector sync engine.
 * Code knows shapes ({ source, metricKey, onDate, value, unit, retryKey });
 * stored table_settings.connectors knows which table & field each metric maps to.
 */

const here = dirname(fileURLToPath(import.meta.url));

export const connectorSampleSchema = z.strictObject({
  source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  metricKey: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,59}$/),
  onDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  value: z.number().finite(),
  unit: z.string().trim().max(24).optional(),
  timeZone: z.string().trim().min(1).max(64).default('UTC'),
  retryKey: z.string().trim().min(1).max(160)
});
export type ConnectorSample = z.infer<typeof connectorSampleSchema>;

export const connectorSyncRequestSchema = z.strictObject({
  samples: z.array(connectorSampleSchema).min(1).max(200)
});

export const connectorMappingRequestSchema = z.strictObject({
  table: z.string().trim().min(1).max(40),
  connector: settingsConnector
});

export function readConnectorCatalog(): unknown {
  return JSON.parse(readFileSync(join(here, 'connector-catalog.json'), 'utf8'));
}

export async function listConnectorMappings(pool: Pool, workspace: string, owner: string) {
  const trackers = await listTrackers(pool, workspace, owner);
  const mappings: Array<{ table: string; trackerId: string; connector: SettingsConnector }> = [];
  for (const tracker of trackers) {
    const settings = await readTableSettings(pool, workspace, owner, tracker.id);
    for (const connector of settings.connectors ?? []) {
      mappings.push({ table: tracker.name, trackerId: tracker.id, connector });
    }
  }
  return mappings;
}

export async function saveConnectorMapping(
  pool: Pool,
  workspace: string,
  owner: string,
  tableName: string,
  connector: SettingsConnector
) {
  const trackers = await listTrackers(pool, workspace, owner);
  const tracker = trackers.find((t) => t.name.toLowerCase() === tableName.toLowerCase());
  if (!tracker) throw new Error(`No table named "${tableName}"`);
  const fieldExists = tracker.fields.some((f) => f.name === connector.field);
  if (!fieldExists) throw new Error(`Field "${connector.field}" does not exist on "${tracker.name}"`);

  const current = await readTableSettings(pool, workspace, owner, tracker.id);
  const existing = current.connectors ?? [];
  const filtered = existing.filter((c) => !(c.source === connector.source && c.metricKey === connector.metricKey && c.field === connector.field));
  const next = {
    ...current,
    connectors: [...filtered, { ...connector, approvedAt: connector.approvedAt ?? new Date().toISOString() }]
  };
  await saveTableSettings(pool, workspace, owner, tracker.id, next);
  return { table: tracker.name, connector };
}

export async function syncConnectorSamples(
  pool: Pool,
  workspace: string,
  owner: string,
  samples: readonly ConnectorSample[]
): Promise<{ synced: number; updated: number; skipped: number }> {
  const trackers = await listTrackers(pool, workspace, owner);
  const byKey = new Map<string, Array<{ tracker: (typeof trackers)[number]; connector: SettingsConnector }>>();

  for (const tracker of trackers) {
    const settings = await readTableSettings(pool, workspace, owner, tracker.id);
    for (const connector of settings.connectors ?? []) {
      if (!connector.enabled) continue;
      const key = `${connector.source}:${connector.metricKey}`;
      const list = byKey.get(key) ?? [];
      list.push({ tracker, connector });
      byKey.set(key, list);
    }
  }

  let synced = 0;
  let updated = 0;
  let skipped = 0;

  for (const sample of samples) {
    const targets = byKey.get(`${sample.source}:${sample.metricKey}`);
    if (!targets || targets.length === 0) {
      skipped += 1;
      continue;
    }
    for (const { tracker, connector } of targets) {
      const values: Record<string, unknown> = {
        [tracker.timeField]: sample.onDate,
        [connector.field]: sample.value
      };
      const existing = await pool.query<{ id: string }>(
        'SELECT id FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND tracker_id=$3 AND retry_key=$4 LIMIT 1',
        [workspace, owner, tracker.id, sample.retryKey]
      );
      if (existing.rows[0]) {
        await pool.query(
          'UPDATE tracker_entries SET values = values || $1::jsonb WHERE id=$2',
          [JSON.stringify(values), existing.rows[0].id]
        );
        updated += 1;
      } else {
        await saveEntry(
          pool,
          workspace,
          owner,
          owner,
          tracker.id,
          values,
          `${sample.onDate}T12:00:00.000Z`,
          sample.timeZone,
          sample.retryKey
        );
        synced += 1;
      }
    }
  }

  return { synced, updated, skipped };
}
