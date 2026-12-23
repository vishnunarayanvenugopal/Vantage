/**
 * Generic channel-agnostic device pairing & workspace snapshot helpers for external adapters.
 * Code knows shapes; data knows subjects. No channel name or subject word lives here.
 */

import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Pool } from 'pg';
import { loadSettingsPage } from './page-from-settings.js';
import type { PageSpec } from './page-spec.js';
import { evaluateGoal, limitsAsGoals, listGoals, tableGoal, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { readTableSettings } from './table-settings.js';
import {
  detectQuantityField,
  detectUnitField,
  latestNamedRows,
  listTrackers,
  trackerContract,
  type TrackerField
} from './trackers.js';
import { selectTrackerEntries } from './store-adapter.js';

type DevicePairRecord = {
  workspace: string;
  username: string;
  expiresAt: number;
};

const PAIR_TTL_MS = 10 * 60 * 1000;
const LAUNCH_TICKET_TTL_MS = 90 * 1000;
const placeholderGoalId = '00000000-0000-4000-8000-000000000001';
const activePairCodes = new Map<string, DevicePairRecord>();
const activeLaunchTickets = new Map<string, DevicePairRecord & { revision?: number }>();

function pruneLaunchTickets(now = Date.now()): void {
  for (const [ticket, rec] of activeLaunchTickets) {
    if (rec.expiresAt <= now) activeLaunchTickets.delete(ticket);
  }
}

export function createDeviceLaunchTicket(
  workspace: string,
  username: string,
  revision?: number,
  now = Date.now()
): { ticket: string; expiresInSeconds: number } {
  pruneLaunchTickets(now);
  const ticket = randomBytes(24).toString('hex');
  activeLaunchTickets.set(ticket, {
    workspace,
    username,
    ...(typeof revision === 'number' && Number.isInteger(revision) && revision >= 0 ? { revision } : {}),
    expiresAt: now + LAUNCH_TICKET_TTL_MS
  });
  return { ticket, expiresInSeconds: Math.floor(LAUNCH_TICKET_TTL_MS / 1000) };
}

export function consumeDeviceLaunchTicket(
  rawTicket: string,
  now = Date.now()
): { workspace: string; username: string; revision?: number } | null {
  pruneLaunchTickets(now);
  const cleaned = rawTicket.trim();
  if (!/^[a-f0-9]{48}$/.test(cleaned)) return null;
  const rec = activeLaunchTickets.get(cleaned);
  activeLaunchTickets.delete(cleaned);
  if (!rec || rec.expiresAt <= now) return null;
  return {
    workspace: rec.workspace,
    username: rec.username,
    ...(rec.revision !== undefined ? { revision: rec.revision } : {})
  };
}

function prunePairCodes(now = Date.now()): void {
  for (const [code, rec] of activePairCodes) {
    if (rec.expiresAt <= now) activePairCodes.delete(code);
  }
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function createDevicePairCode(
  workspace: string,
  username: string,
  now = Date.now()
): { code: string; spacedCode: string; expiresInSeconds: number } {
  prunePairCodes(now);
  for (const [existing, rec] of activePairCodes) {
    if (rec.workspace === workspace && rec.username === username) {
      activePairCodes.delete(existing);
    }
  }
  let code = '';
  for (let i = 0; i < 24; i += 1) {
    const candidate = String(randomInt(100_000, 1_000_000));
    if (!activePairCodes.has(candidate)) {
      code = candidate;
      break;
    }
  }
  if (!code) throw new Error('Unable to allocate pairing code');
  activePairCodes.set(code, {
    workspace,
    username,
    expiresAt: now + PAIR_TTL_MS
  });
  return {
    code,
    spacedCode: `${code.slice(0, 3)} ${code.slice(3)}`,
    expiresInSeconds: Math.floor(PAIR_TTL_MS / 1000)
  };
}

export async function claimDevicePairCode(
  pool: Pool,
  rawCode: string,
  now = Date.now()
): Promise<{ token: string; username: string; workspace: string } | null> {
  prunePairCodes(now);
  const cleaned = rawCode.replace(/\D+/g, '');
  if (!/^\d{6}$/.test(cleaned)) return null;
  const rec = activePairCodes.get(cleaned);
  if (!rec || rec.expiresAt <= now) {
    activePairCodes.delete(cleaned);
    return null;
  }
  activePairCodes.delete(cleaned);
  const token = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(token).digest('hex');
  await pool.query(
    'INSERT INTO device_logins(token_hash, username, workspace) VALUES ($1,$2,$3)',
    [digest, rec.username, rec.workspace]
  );
  return {
    token,
    username: rec.username,
    workspace: rec.workspace
  };
}

export type GenericEvaluatedGoal = {
  label: string;
  field: string;
  unit: string;
  period: string;
  comparator: string;
  actual: number;
  target: number;
  valueHigh: number | null;
  remaining: number | null;
  relation: string;
};

export type GenericTableSnapshot = {
  id: string;
  name: string;
  timeField: string;
  keyField: string | null;
  qtyField: string | null;
  unitField: string | null;
  fields: Array<{ name: string; label: string; type: TrackerField['type']; unit: string }>;
  goals: GenericEvaluatedGoal[];
  todayCount: number;
  todayRows: Array<{ id: string; values: Record<string, unknown> }>;
  recentItems: Array<Record<string, unknown>>;
};

export async function readGenericWorkspaceSnapshot(
  pool: Pool,
  workspace: string,
  owner: string,
  localDate: string
): Promise<{
  username: string;
  workspace: string;
  localDate: string;
  tables: GenericTableSnapshot[];
}> {
  const trackers = await listTrackers(pool, workspace, owner);
  const tables: GenericTableSnapshot[] = [];

  for (const tracker of trackers) {
    const contract = trackerContract.parse({
      name: tracker.name,
      timeField: tracker.timeField,
      fields: tracker.fields
    });
    const settings = await readTableSettings(pool, workspace, owner, tracker.id).catch(() => undefined);
    const unitField = detectUnitField(contract.fields, contract.timeField, settings?.labelField);
    const keyField =
      (settings?.labelField && contract.fields.some(f => f.name === settings.labelField)
        ? settings.labelField
        : undefined) ??
      contract.fields.find(
        field => field.type === 'text' && field.name !== contract.timeField && field.name !== unitField?.name
      )?.name ??
      null;
    const qtyField = detectQuantityField(contract.fields, contract.timeField, keyField ?? undefined);

    const stored = await selectTrackerEntries(pool, workspace, owner, tracker.name, '1970-01-01T00:00:00.000Z', 400).catch(
      () => []
    );
    const rows: TableRow[] = stored.map(entry => ({
      id: entry.id,
      at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
      values: entry.values ?? {}
    }));

    const todayRows = stored
      .filter(entry => String(entry.values?.[contract.timeField] ?? '').slice(0, 10) === localDate)
      .map(entry => ({ id: entry.id, values: entry.values ?? {} }));

    const storedGoals = await listGoals(pool, workspace, owner, tracker.id).catch(() => [] as TableGoal[]);
    const rawGoals: Array<Partial<TableGoal> & Pick<TableGoal, 'comparator' | 'value' | 'period'>> = [
      ...storedGoals,
      ...limitsAsGoals(contract)
    ];
    const evaluatedGoals: GenericEvaluatedGoal[] = [];
    const seenGoalKeys = new Set<string>();

    for (const g of rawGoals) {
      if (!g.field || (g.period !== 'day' && g.period !== 'week' && g.period !== 'entry')) continue;
      const dedupeKey = `${g.field}:${g.period}:${g.comparator}`;
      if (seenGoalKeys.has(dedupeKey)) continue;
      let full: TableGoal;
      try {
        full = tableGoal.parse({
          ...g,
          id: g.id ?? placeholderGoalId,
          workspace: g.workspace ?? workspace,
          owner: g.owner ?? owner,
          table: g.table ?? tracker.id,
          createdAt: g.createdAt ?? `${localDate}T00:00:00.000Z`
        });
      } catch {
        continue;
      }
      try {
        const res = evaluateGoal(contract, rows, full, localDate);
        if (res.actual === null) continue;
        seenGoalKeys.add(dedupeKey);
        const fld = contract.fields.find(item => item.name === g.field);
        evaluatedGoals.push({
          label: fld?.label ?? g.field,
          field: g.field,
          unit: fld?.unit ?? '',
          period: full.period,
          comparator: full.comparator,
          actual: round2(res.actual),
          target: round2(full.value),
          valueHigh: full.valueHigh !== undefined ? round2(full.valueHigh) : null,
          remaining: res.remaining !== null ? round2(res.remaining) : null,
          relation: res.relation
        });
      } catch {
        continue;
      }
    }

    const recentItems = keyField
      ? (await latestNamedRows(pool, workspace, owner, tracker.name, keyField).catch(() => [])).slice(0, 10)
      : [];

    tables.push({
      id: tracker.id,
      name: tracker.name,
      timeField: contract.timeField,
      keyField,
      qtyField: qtyField?.name ?? null,
      unitField: unitField?.name ?? null,
      fields: contract.fields.map(f => ({
        name: f.name,
        label: f.label,
        type: f.type,
        unit: f.unit ?? ''
      })),
      goals: evaluatedGoals,
      todayCount: todayRows.length,
      todayRows: todayRows.slice(-60),
      recentItems
    });
  }

  return {
    username: owner,
    workspace,
    localDate,
    tables
  };
}

export async function readGenericTableAutoPage(
  pool: Pool,
  workspace: string,
  owner: string,
  tableName: string,
  localDate: string
): Promise<{ trackerId: string; name: string; summary: string; pageSpec: PageSpec } | null> {
  const cleaned = tableName.trim().toLowerCase();
  if (!cleaned) return null;
  const trackers = await listTrackers(pool, workspace, owner);
  const matched = trackers.find(item => item.name.toLowerCase() === cleaned);
  if (!matched) return null;
  const built = await loadSettingsPage(pool, workspace, owner, matched.id, { day: localDate });
  return {
    trackerId: built.trackerId,
    name: built.contract.name,
    summary: built.summary,
    pageSpec: built.page
  };
}
