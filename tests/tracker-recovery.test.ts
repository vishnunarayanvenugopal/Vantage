import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import {
  listDeletedTrackers,
  listEntries,
  listTrackers,
  recoverDeletedTracker,
  saveEntry,
  saveTracker,
  softDeleteTracker
} from '../apps/health-web/src/trackers.js';

type ContractRow = {
  id: string;
  workspace: string;
  owner: string;
  name: string;
  version: number;
  time_field: string;
  fields: unknown[];
  created_at: Date;
};

type EntryRow = {
  id: string;
  workspace: string;
  owner: string;
  tracker_id: string;
  tracker_name: string;
  contract_version: number;
  occurred_at: string;
  time_zone: string;
  values: Record<string, unknown>;
  idempotency_key: string;
  created_at: Date;
};

function makeRecoveryPool(): Pool {
  const contracts: ContractRow[] = [];
  const entries: EntryRow[] = [];
  const profiles = new Map<string, unknown>();

  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (/SELECT to_regclass\(/i.test(text)) {
      return { rows: [{ name: null }], rowCount: 1 };
    }
    if (/SELECT value FROM personal_profile WHERE workspace = \$1/i.test(text)) {
      const ws = String(params[0] ?? '');
      if (!profiles.has(ws)) return { rows: [], rowCount: 0 };
      return { rows: [{ value: profiles.get(ws) }], rowCount: 1 };
    }
    if (/INSERT INTO personal_profile/i.test(text)) {
      const ws = String(params[0] ?? '');
      const raw = params[1];
      profiles.set(ws, typeof raw === 'string' ? JSON.parse(raw) : raw);
      return { rows: [], rowCount: 1 };
    }
    if (/INSERT INTO tracker_contracts/i.test(text)) {
      const [id, workspace, owner, name, version, timeField, fieldsJson] = params;
      contracts.push({
        id: String(id),
        workspace: String(workspace),
        owner: String(owner),
        name: String(name),
        version: Number(version),
        time_field: String(timeField),
        fields: typeof fieldsJson === 'string' ? JSON.parse(fieldsJson) : (fieldsJson as unknown[]),
        created_at: new Date()
      });
      return { rows: [], rowCount: 1 };
    }
    if (/FROM tracker_contracts WHERE id=\$1 AND workspace=\$2 AND owner=\$3/i.test(text)) {
      const [id, workspace, owner] = params;
      const found = contracts.find(row => row.workspace === String(workspace) && row.owner === String(owner) && row.id === String(id));
      return {
        rows: found ? [{ id: found.id, name: found.name, version: found.version, timeField: found.time_field, fields: found.fields }] : [],
        rowCount: found ? 1 : 0
      };
    }
    if (/SELECT DISTINCT ON \(name\).*FROM tracker_contracts/i.test(text)) {
      const [workspace, owner] = params;
      const byName = new Map<string, ContractRow>();
      for (const row of contracts) {
        if (row.workspace !== String(workspace) || row.owner !== String(owner)) continue;
        const prev = byName.get(row.name);
        if (!prev || row.version > prev.version) byName.set(row.name, row);
      }
      const rows = [...byName.values()].map(row => ({
        id: row.id,
        name: row.name,
        version: row.version,
        timeField: row.time_field,
        fields: row.fields
      }));
      return { rows, rowCount: rows.length };
    }
    if (/SELECT id, name FROM tracker_contracts WHERE workspace = \$1 AND owner = \$2 AND lower\(name\) = lower\(\$3\)/i.test(text)) {
      const [workspace, owner, name] = params;
      const rows = contracts
        .filter(row => row.workspace === String(workspace) && row.owner === String(owner) && row.name.toLowerCase() === String(name).toLowerCase())
        .map(row => ({ id: row.id, name: row.name }));
      return { rows, rowCount: rows.length };
    }
    if (/DELETE FROM tracker_entries WHERE workspace = \$1 AND owner = \$2 AND tracker_id = ANY\(\$3::uuid\[\]\)/i.test(text)) {
      const [workspace, owner, ids] = params;
      const idSet = new Set((ids as string[]).map(String));
      const before = entries.length;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]!.workspace === String(workspace) && entries[i]!.owner === String(owner) && idSet.has(entries[i]!.tracker_id)) {
          entries.splice(i, 1);
        }
      }
      return { rows: [], rowCount: before - entries.length };
    }
    if (/DELETE FROM tracker_contracts WHERE workspace = \$1 AND owner = \$2 AND id = ANY\(\$3::uuid\[\]\)/i.test(text)) {
      const [workspace, owner, ids] = params;
      const idSet = new Set((ids as string[]).map(String));
      const before = contracts.length;
      for (let i = contracts.length - 1; i >= 0; i -= 1) {
        if (contracts[i]!.workspace === String(workspace) && contracts[i]!.owner === String(owner) && idSet.has(contracts[i]!.id)) {
          contracts.splice(i, 1);
        }
      }
      return { rows: [], rowCount: before - contracts.length };
    }
    if (/SELECT id, occurred_at AS "occurredAt", values FROM tracker_entries WHERE workspace=\$1 AND owner=\$2 AND idempotency_key=\$3/i.test(text)) {
      const [workspace, owner, key] = params;
      const found = entries.find(e => e.workspace === String(workspace) && e.owner === String(owner) && e.idempotency_key === String(key));
      return { rows: found ? [{ id: found.id, occurredAt: found.occurred_at, values: found.values }] : [], rowCount: found ? 1 : 0 };
    }
    if (/INSERT INTO tracker_entries/i.test(text)) {
      const [id, workspace, owner, _writer, trackerId, version, occurredAt, timeZone, valuesJson, retryKey] = params;
      const contract = contracts.find(c => c.id === String(trackerId));
      entries.push({
        id: String(id),
        workspace: String(workspace),
        owner: String(owner),
        tracker_id: String(trackerId),
        tracker_name: contract?.name ?? '',
        contract_version: Number(version),
        occurred_at: String(occurredAt),
        time_zone: String(timeZone),
        values: typeof valuesJson === 'string' ? JSON.parse(valuesJson) : (valuesJson as Record<string, unknown>),
        idempotency_key: String(retryKey),
        created_at: new Date()
      });
      return { rows: [], rowCount: 1 };
    }
    if (/FROM tracker_entries e JOIN tracker_contracts c ON c\.id = e\.tracker_id/i.test(text)) {
      const [workspace, owner, name] = params;
      const rows = entries
        .filter(e => {
          const contract = contracts.find(c => c.id === e.tracker_id);
          return e.workspace === String(workspace)
            && e.owner === String(owner)
            && contract
            && contract.name.toLowerCase() === String(name).toLowerCase();
        })
        .map(e => ({
          id: e.id,
          values: e.values,
          occurredAt: new Date(e.occurred_at),
          timeZone: e.time_zone
        }));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };

  return {
    query,
    connect: async () => ({ query, release: () => {} })
  } as unknown as Pool;
}

describe('7-day soft-delete and recovery for trackers', () => {
  const workspace = 'ws-recovery';
  const owner = 'reader';

  async function seedReadingTable(pool: Pool) {
    const tracker = await saveTracker(pool, workspace, owner, {
      name: 'Reading',
      timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'title', label: 'Title', type: 'text', required: true },
        { name: 'pages', label: 'Pages', type: 'number', required: false }
      ]
    });
    await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      tracker.id,
      { on_date: '2026-04-10', title: 'Dune', pages: 42 },
      '2026-04-10T10:00:00.000Z',
      'UTC',
      'reading-1'
    );
    return tracker;
  }

  it('softDeleteTracker hides the tracker from listTrackers while preserving rows and reporting daysLeft: 7', async () => {
    const pool = makeRecoveryPool();
    const tracker = await seedReadingTable(pool);
    const deletedAt = new Date('2026-04-10T12:00:00.000Z');

    const deleted = await softDeleteTracker(pool, workspace, owner, tracker.id, deletedAt);
    expect(deleted.id).toBe(tracker.id);
    expect(deleted.name).toBe('Reading');
    expect(deleted.daysLeft).toBe(7);

    const active = await listTrackers(pool, workspace, owner);
    expect(active).toHaveLength(0);

    const trash = await listDeletedTrackers(pool, workspace, owner, deletedAt);
    expect(trash).toHaveLength(1);
    expect(trash[0]!.name).toBe('Reading');
    expect(trash[0]!.daysLeft).toBe(7);

    const rows = await listEntries(pool, workspace, owner, 'Reading', '2026-01-01T00:00:00.000Z', 50);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.values.title).toBe('Dune');
    expect(rows[0]!.values.pages).toBe(42);
  });

  it('recoverDeletedTracker within 7 days restores the tracker to listTrackers with all rows intact', async () => {
    const pool = makeRecoveryPool();
    const tracker = await seedReadingTable(pool);
    const deletedAt = new Date('2026-04-10T12:00:00.000Z');
    const dayThree = new Date('2026-04-13T12:00:00.000Z');

    await softDeleteTracker(pool, workspace, owner, 'Reading', deletedAt);
    expect(await listTrackers(pool, workspace, owner)).toHaveLength(0);

    const recovered = await recoverDeletedTracker(pool, workspace, owner, 'reading', dayThree);
    expect(recovered).toEqual({ id: tracker.id, name: 'Reading', recovered: true });

    const active = await listTrackers(pool, workspace, owner);
    expect(active).toHaveLength(1);
    expect(active[0]!.name).toBe('Reading');

    const trash = await listDeletedTrackers(pool, workspace, owner, dayThree);
    expect(trash).toHaveLength(0);

    const rows = await listEntries(pool, workspace, owner, 'Reading', '2026-01-01T00:00:00.000Z', 50);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.values.title).toBe('Dune');
  });

  it('auto-purges expired (>7 days) deleted trackers in listDeletedTrackers so they cannot be recovered', async () => {
    const pool = makeRecoveryPool();
    await seedReadingTable(pool);
    const deletedAt = new Date('2026-04-10T12:00:00.000Z');
    const afterEightDays = new Date('2026-04-18T12:00:01.000Z');

    await softDeleteTracker(pool, workspace, owner, 'Reading', deletedAt);

    const trash = await listDeletedTrackers(pool, workspace, owner, afterEightDays);
    expect(trash).toHaveLength(0);

    await expect(recoverDeletedTracker(pool, workspace, owner, 'Reading', afterEightDays))
      .rejects.toThrow('No recently deleted tracker found with that name.');

    const rows = await listEntries(pool, workspace, owner, 'Reading', '2026-01-01T00:00:00.000Z', 50);
    expect(rows).toHaveLength(0);
    expect(await listTrackers(pool, workspace, owner)).toHaveLength(0);
  });
});
