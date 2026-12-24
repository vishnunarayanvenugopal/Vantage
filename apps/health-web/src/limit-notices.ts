import type { Pool } from 'pg';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import { announceAlexaLimitIfEnabled } from './alexa-bridge.js';
import { dispatchNotificationToChannels, readNotificationPreferences } from './reminder-notifications.js';
import { addNote } from './user-notes.js';
import {
  limitComparisons,
  listEntries,
  listTrackers,
  trackerContract,
  type FieldLimit,
  type LimitComparison,
  type TrackerContract
} from './trackers.js';

const checkEveryMs = 15 * 60 * 1000;
let registered = false;
let timer: ReturnType<typeof setInterval> | undefined;

type StoredEntry = Awaited<ReturnType<typeof listEntries>>[number];

function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function localDay(instant: Date | string, zone: string): string | undefined {
  try {
    return dateInZone(instant instanceof Date ? instant.toISOString() : instant, zone);
  } catch {
    return undefined;
  }
}

function mondayOnOrBefore(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const back = weekday === 0 ? 6 : weekday - 1;
  return shiftDate(day, -back);
}

function periodBounds(period: 'day' | 'week', day: string) {
  const start = period === 'day' ? day : mondayOnOrBefore(day);
  const end = period === 'day' ? day : shiftDate(start, 6);
  return { start, end };
}

function newest(rows: StoredEntry[]): StoredEntry | undefined {
  return rows.reduce<StoredEntry | undefined>((best, row) => {
    if (!best || row.occurredAt > best.occurredAt) return row;
    return best;
  }, undefined);
}

function asAnchor(row: StoredEntry) {
  return {
    id: row.id,
    values: row.values,
    occurredAt: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : String(row.occurredAt),
    timeZone: row.timeZone
  };
}

function rowsInPeriod(rows: StoredEntry[], fieldName: string, period: 'day' | 'week', zone: string) {
  let today: string;
  try {
    today = dateInZone(new Date().toISOString(), zone);
  } catch {
    return [];
  }
  const bounds = periodBounds(period, today);
  return rows.filter(row => {
    if (finiteNumber(row.values[fieldName]) === undefined) return false;
    const day = localDay(row.occurredAt, row.timeZone);
    return day !== undefined && day >= bounds.start && day <= bounds.end;
  });
}

function anchorFor(rows: StoredEntry[], fieldName: string, limit: FieldLimit) {
  const numeric = rows.filter(row => finiteNumber(row.values[fieldName]) !== undefined);
  if (!numeric.length) return undefined;
  if (limit.period === 'entry') {
    const latest = newest(numeric);
    return latest ? asAnchor(latest) : undefined;
  }
  const zone = newest(rows)?.timeZone;
  if (!zone) return undefined;
  const inPeriod = rowsInPeriod(numeric, fieldName, limit.period, zone);
  const latest = newest(inPeriod);
  return latest ? asAnchor(latest) : undefined;
}

function outsideLimit(comparison: LimitComparison): boolean {
  if (comparison.relation === 'met') return false;
  return comparison.direction === 'at-most' ? comparison.relation === 'over' : comparison.relation === 'under';
}

function likeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, char => `\\${char}`);
}

async function sameNoticeRecently(pool: Pool, workspace: string, owner: string, label: string, relation: LimitComparison['relation']) {
  const pattern = `${likeLiteral(label)} %, ${relation}`;
  const { rowCount } = await pool.query(
    `SELECT id FROM conversation_notes
     WHERE workspace=$1 AND owner=$2
       AND created_at > now() - interval '20 hours'
       AND body ILIKE $3 ESCAPE '\\'
     LIMIT 1`,
    [workspace, owner, pattern]
  );
  return (rowCount ?? 0) > 0;
}

async function noticeForField(
  pool: Pool,
  workspace: string,
  owner: string,
  contract: TrackerContract,
  rows: StoredEntry[],
  fieldName: string,
  limit: FieldLimit,
  fetchImpl?: typeof fetch
) {
  const anchor = anchorFor(rows, fieldName, limit);
  if (!anchor) return false;
  const checks = await limitComparisons(pool, workspace, owner, contract, anchor);
  const comparison = checks.find(item => item.field === fieldName);
  if (!comparison || !outsideLimit(comparison)) return false;
  if (await sameNoticeRecently(pool, workspace, owner, comparison.label, comparison.relation)) return false;
  await addNote(pool, workspace, owner, `${comparison.label} ${comparison.total}, ${comparison.relation}`);
  try {
    const prefs = await readNotificationPreferences(pool, workspace, owner).catch(() => null);
    if (!prefs || prefs.notifyEvents.goalAlerts !== false) {
      await announceAlexaLimitIfEnabled(
        pool,
        workspace,
        owner,
        {
          table: contract.name,
          label: comparison.label,
          total: comparison.total,
          limit: limit.value,
          relation: comparison.relation
        },
        fetchImpl
      );
      if (prefs && prefs.preferredChannels.some(c => c !== 'voice')) {
        await dispatchNotificationToChannels(
          pool,
          workspace,
          owner,
          {
            kind: 'notice',
            title: `Goal Limit Notice — ${contract.name}`,
            body: `${comparison.label} is at ${comparison.total} (${comparison.relation} target ${limit.value}).`
          },
          prefs.preferredChannels.filter(c => c !== 'voice'),
          fetchImpl
        );
      }
    }
  } catch {
    // Non-fatal: outbound speaker failures must never disrupt limit-notice recording.
  }
  return true;
}

async function noticeForTracker(
  pool: Pool,
  workspace: string,
  owner: string,
  contract: TrackerContract,
  fetchImpl?: typeof fetch
) {
  const rows = await listEntries(pool, workspace, owner, contract.name, '1970-01-01T00:00:00.000Z', 1000);
  let written = 0;
  for (const field of contract.fields) {
    if (!field.limit) continue;
    if (await noticeForField(pool, workspace, owner, contract, rows, field.name, field.limit, fetchImpl)) written += 1;
  }
  return written;
}

export async function checkLimitNotices(pool: Pool, fetchImpl?: typeof fetch): Promise<number> {
  const identity = await pool.query<{ workspace: string | null }>('SELECT current_personal_workspace() AS workspace');
  const workspace = identity.rows[0]?.workspace;
  if (!workspace) return 0;
  const owners = await pool.query<{ owner: string }>(
    'SELECT DISTINCT owner FROM tracker_contracts WHERE workspace=$1',
    [workspace]
  );
  let written = 0;
  for (const row of owners.rows) {
    const trackers = await listTrackers(pool, workspace, row.owner);
    for (const tracker of trackers) {
      const parsed = trackerContract.safeParse({
        name: tracker.name,
        timeField: tracker.timeField,
        fields: tracker.fields
      });
      if (!parsed.success) continue;
      written += await noticeForTracker(pool, workspace, row.owner, parsed.data, fetchImpl);
    }
  }
  return written;
}

export function startLimitNotices(pool: Pool) {
  if (registered) return;
  registered = true;
  const run = () => {
    void checkLimitNotices(pool).catch(error => {
      console.error('Limit notice check failed', error instanceof Error ? error.message : '');
    });
  };
  run();
  timer = setInterval(run, checkEveryMs);
  timer.unref();
}

export function stopLimitNotices() {
  if (timer) clearInterval(timer);
  timer = undefined;
  registered = false;
}
