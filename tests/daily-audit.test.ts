import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { executePageSpec } from '../apps/health-web/src/adaptive-data.js';
import {
  decideDailyAuditItem,
  inspectEntryBeforeSheetMutation,
  readDailyAuditState,
  recordImplicitRowCorrection,
  runDailyAuditForUser,
  runScheduledDailyAudits,
  saveDailyAuditSettings
} from '../apps/health-web/src/daily-audit.js';
import { registerFillSource, unregisterFillSource } from '../apps/health-web/src/field-fill.js';
import { saveTableSettings } from '../apps/health-web/src/table-settings.js';
import { correctEntry, listEntries, saveEntry, saveTracker, type TrackerContract, type TrackerField } from '../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';

const readingContract: TrackerContract = {
  name: 'Reading',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'book', label: 'Book', type: 'text', role: 'label', required: true },
    { name: 'pages', label: 'Pages', type: 'number', role: 'quantity', unit: 'pages', required: false },
    { name: 'unit', label: 'Unit', type: 'text', role: 'unit', required: false },
    { name: 'minutes', label: 'Minutes', type: 'duration', unit: 'min', required: false },
    { name: 'shelf', label: 'Shelf', type: 'choice', choices: ['Fiction', 'Non-fiction', 'Reference'], required: false }
  ]
};

type ContractRow = {
  id: string;
  workspace: string;
  owner: string;
  name: string;
  version: number;
  timeField: string;
  fields: TrackerField[];
  createdAt: Date;
};

type EntryRow = {
  id: string;
  workspace: string;
  owner: string;
  writer: string;
  trackerId: string;
  contractVersion: number;
  occurredAt: Date;
  createdAt: Date;
  timeZone: string;
  values: Record<string, unknown>;
  retryKey: string;
};

type SettingsRow = {
  workspace: string;
  owner: string;
  tableName: string;
  trackerId: string;
  record: Record<string, unknown>;
  previous: Record<string, unknown> | null;
};

type ExchangeRow = {
  id: string;
  workspace: string;
  owner: string;
  startedAt: Date;
  localDate: string;
  timeZone: string;
  channel: string;
  question: string;
  reply: string;
  outcome: string;
  tools: unknown[];
};

type TurnRow = {
  id: number;
  workspace: string;
  owner: string;
  role: string;
  body: string;
  createdAt: Date;
};

type SignalRow = {
  workspace: string;
  owner: string;
  exchangeId: string;
  kind: string;
  note: string | null;
};

type TelemetryRow = {
  workspace: string;
  username: string;
  eventType: string;
  payload: Record<string, unknown>;
};

function createAuditMemoryPool() {
  const contracts: ContractRow[] = [];
  const entries: EntryRow[] = [];
  const settings = new Map<string, SettingsRow>();
  const profiles = new Map<string, Record<string, unknown>>();
  const exchanges: ExchangeRow[] = [];
  const turns: TurnRow[] = [];
  const signals: SignalRow[] = [];
  const telemetry: TelemetryRow[] = [];
  const pendingRows: Array<{ workspace: string; owner: string }> = [];

  const latestContractsFor = (ws: string, owner: string) => {
    const byName = new Map<string, ContractRow>();
    for (const row of contracts) {
      if (row.workspace !== ws || row.owner !== owner) continue;
      const key = row.name.toLowerCase();
      const prev = byName.get(key);
      if (!prev || row.version > prev.version) byName.set(key, row);
    }
    return [...byName.values()];
  };

  const pool = {
    contracts,
    entries,
    exchanges,
    turns,
    signals,
    telemetry,
    pendingRows,
    async query(rawSql: string, params: unknown[] = []) {
      const sql = rawSql.replace(/\s+/g, ' ').trim();

      if (sql.includes('FROM personal_profile WHERE workspace')) {
        const ws = String(params[0] ?? '');
        const val = profiles.get(ws);
        return { rows: val ? [{ value: structuredClone(val) }] : [], rowCount: val ? 1 : 0 };
      }

      if (sql.startsWith('SELECT workspace, value FROM personal_profile')) {
        const rows = [...profiles.entries()].map(([ws, val]) => ({
          workspace: ws,
          value: structuredClone(val)
        }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('INSERT INTO personal_profile')) {
        const ws = String(params[0] ?? '');
        const val = typeof params[1] === 'string' ? (JSON.parse(params[1]) as Record<string, unknown>) : (params[1] as Record<string, unknown>);
        profiles.set(ws, structuredClone(val));
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('INSERT INTO tracker_contracts')) {
        const [id, ws, owner, name, version, timeField, fieldsJson] = params;
        contracts.push({
          id: String(id),
          workspace: String(ws),
          owner: String(owner),
          name: String(name),
          version: Number(version),
          timeField: String(timeField),
          fields: JSON.parse(String(fieldsJson)) as TrackerField[],
          createdAt: new Date()
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('SELECT DISTINCT ON (') && sql.includes('FROM tracker_contracts')) {
        const ws = String(params[0] ?? '');
        const owner = String(params[1] ?? '');
        const rows = latestContractsFor(ws, owner).map(c => ({
          id: c.id,
          name: c.name,
          version: c.version,
          timeField: c.timeField,
          fields: structuredClone(c.fields)
        }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('FROM tracker_contracts WHERE id=$1')) {
        const [id, ws, owner] = params;
        const found = contracts.find(c => c.id === id && c.workspace === ws && c.owner === owner);
        if (!found) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            id: found.id,
            version: found.version,
            fields: structuredClone(found.fields),
            timeField: found.timeField,
            name: found.name
          }],
          rowCount: 1
        };
      }

      if (sql.includes('SELECT record, previous FROM table_settings')) {
        const [ws, owner, tableName] = params;
        const key = `${String(ws)}\0${String(owner)}\0${String(tableName).toLowerCase()}`;
        const found = settings.get(key);
        return {
          rows: found ? [{ record: structuredClone(found.record), previous: structuredClone(found.previous) }] : [],
          rowCount: found ? 1 : 0
        };
      }

      if (sql.includes('INSERT INTO table_settings')) {
        const [ws, owner, tableName, trackerId, recJson, prevJson] = params;
        const key = `${String(ws)}\0${String(owner)}\0${String(tableName).toLowerCase()}`;
        const existing = settings.get(key);
        settings.set(key, {
          workspace: String(ws),
          owner: String(owner),
          tableName: String(tableName),
          trackerId: String(trackerId),
          record: JSON.parse(String(recJson)) as Record<string, unknown>,
          previous: existing ? existing.record : (JSON.parse(String(prevJson)) as Record<string, unknown>)
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('SELECT id FROM tracker_entries WHERE workspace = $1 AND owner = $2 AND id = ANY($3::uuid[])')) {
        const [ws, own, ids] = params as [string, string, string[]];
        const idSet = new Set(ids);
        const rows = entries.filter(e => e.workspace === ws && e.owner === own && idSet.has(e.id)).map(e => ({ id: e.id }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND retry_key=$3')) {
        const [ws, owner, retryKey] = params;
        const found = entries.find(e => e.workspace === ws && e.owner === owner && e.retryKey === retryKey);
        return {
          rows: found ? [{ id: found.id, values: structuredClone(found.values) }] : [],
          rowCount: found ? 1 : 0
        };
      }

      if (sql.includes('INSERT INTO tracker_entries')) {
        const [id, ws, owner, writer, trackerId, version, occurredAt, timeZone, valuesJson, retryKey] = params;
        const occ = new Date(String(occurredAt));
        entries.push({
          id: String(id),
          workspace: String(ws),
          owner: String(owner),
          writer: String(writer),
          trackerId: String(trackerId),
          contractVersion: Number(version),
          occurredAt: occ,
          createdAt: new Date(occ.getTime()),
          timeZone: String(timeZone),
          values: JSON.parse(String(valuesJson)) as Record<string, unknown>,
          retryKey: String(retryKey)
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id') && sql.includes('lower(c.name)=lower($3)')) {
        const [ws, owner, tableName, sinceOrFrom, limitOrTo] = params;
        const fromMs = Date.parse(String(sinceOrFrom));
        const isBetween = sql.includes('e.occurred_at < $5');
        const toMs = isBetween ? Date.parse(String(limitOrTo)) : Number.POSITIVE_INFINITY;
        const limit = isBetween ? 1000 : Number(limitOrTo ?? 1000);
        const filtered = entries
          .filter(e => {
            if (e.workspace !== ws || e.owner !== owner) return false;
            const c = contracts.find(item => item.id === e.trackerId);
            if (!c || c.name.toLowerCase() !== String(tableName).toLowerCase()) return false;
            const t = e.occurredAt.getTime();
            return t >= fromMs && t < toMs;
          })
          .sort((a, b) => (isBetween ? a.occurredAt.getTime() - b.occurredAt.getTime() : b.occurredAt.getTime() - a.occurredAt.getTime()))
          .slice(0, limit)
          .map(e => ({
            id: e.id,
            values: structuredClone(e.values),
            occurredAt: new Date(e.occurredAt.getTime()),
            timeZone: e.timeZone
          }));
        return { rows: filtered, rowCount: filtered.length };
      }

      if (sql.includes('FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id') && sql.includes('c.name AS table_name')) {
        const [ws, owner, fromIso, toIso] = params;
        const fromMs = Date.parse(String(fromIso));
        const toMs = Date.parse(String(toIso));
        const rows = entries
          .filter(e => e.workspace === ws && e.owner === owner && e.occurredAt.getTime() >= fromMs && e.occurredAt.getTime() < toMs)
          .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.createdAt.getTime() - b.createdAt.getTime())
          .flatMap(e => {
            const c = contracts.find(item => item.id === e.trackerId);
            if (!c) return [];
            return [{
              id: e.id,
              tracker_id: e.trackerId,
              table_name: c.name,
              time_field: c.timeField,
              occurred_at: new Date(e.occurredAt.getTime()),
              created_at: new Date(e.createdAt.getTime()),
              time_zone: e.timeZone,
              values: structuredClone(e.values),
              retry_key: e.retryKey
            }];
          });
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('FROM tracker_entries WHERE id = $1') || sql.includes('FROM tracker_entries WHERE id=$1')) {
        const [id, ws, owner] = params;
        const found = entries.find(e => e.id === id && e.workspace === ws && e.owner === owner);
        if (!found) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            id: found.id,
            trackerId: found.trackerId,
            values: structuredClone(found.values),
            occurredAt: new Date(found.occurredAt.getTime()),
            createdAt: new Date(found.createdAt.getTime()),
            created_at: new Date(found.createdAt.getTime()),
            retryKey: found.retryKey,
            retry_key: found.retryKey,
            timeZone: found.timeZone,
            time_zone: found.timeZone
          }],
          rowCount: 1
        };
      }

      if (sql.startsWith('UPDATE tracker_entries SET values')) {
        const [id, ws, owner, valuesJson, maybeMovedDate] = params;
        const found = entries.find(e => e.id === id && e.workspace === ws && e.owner === owner);
        if (!found) return { rows: [], rowCount: 0 };
        found.values = JSON.parse(String(valuesJson)) as Record<string, unknown>;
        if (maybeMovedDate) {
          found.occurredAt = new Date(`${String(maybeMovedDate)}T12:00:00.000Z`);
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.startsWith('DELETE FROM tracker_entries WHERE id=$1')) {
        const [id, ws, owner] = params;
        const idx = entries.findIndex(e => e.id === id && e.workspace === ws && e.owner === owner);
        if (idx === -1) return { rows: [], rowCount: 0 };
        entries.splice(idx, 1);
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM conversation_exchanges') && sql.includes('local_date = $3::date')) {
        const [ws, owner, localDate] = params;
        const rows = exchanges
          .filter(ex => ex.workspace === ws && ex.owner === owner && ex.localDate === localDate)
          .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
          .map(ex => ({
            started_at: new Date(ex.startedAt.getTime()),
            channel: ex.channel,
            outcome: ex.outcome,
            question: ex.question,
            reply: ex.reply,
            tools: structuredClone(ex.tools)
          }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('SELECT id FROM conversation_exchanges') && sql.includes("interval '15 minutes'")) {
        const [ws, owner] = params;
        const cutoff = Date.now() - 15 * 60 * 1000;
        const recent = exchanges
          .filter(ex => ex.workspace === ws && ex.owner === owner && ex.startedAt.getTime() >= cutoff)
          .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
        return { rows: recent[0] ? [{ id: recent[0].id }] : [], rowCount: recent[0] ? 1 : 0 };
      }

      if (sql.includes('INSERT INTO conversation_signals')) {
        const [ws, owner, exchangeId, kind, note] = params;
        const exists = exchanges.some(ex => ex.id === exchangeId && ex.workspace === ws && ex.owner === owner);
        if (!exists) return { rows: [], rowCount: 0 };
        signals.push({
          workspace: String(ws),
          owner: String(owner),
          exchangeId: String(exchangeId),
          kind: String(kind),
          note: note == null ? null : String(note)
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('INSERT INTO product_telemetry_events')) {
        const [ws, username, eventType, payloadJson] = params;
        telemetry.push({
          workspace: String(ws),
          username: String(username),
          eventType: String(eventType),
          payload: JSON.parse(String(payloadJson)) as Record<string, unknown>
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM conversation_turns')) {
        const [ws, owner, fromIso, toIso] = params;
        const fromMs = Date.parse(String(fromIso));
        const toMs = Date.parse(String(toIso));
        const rows = turns
          .filter(t => t.workspace === ws && t.owner === owner && t.createdAt.getTime() >= fromMs && t.createdAt.getTime() < toMs)
          .map(t => ({ role: t.role, body: t.body, created_at: t.createdAt }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('SELECT DISTINCT workspace, username FROM device_logins') || sql.includes('FROM personal_runtime_owner')) {
        return { rows: [], rowCount: 0 };
      }

      return { rows: [], rowCount: 0 };
    }
  };

  return pool as unknown as Pool & {
    contracts: ContractRow[];
    entries: EntryRow[];
    exchanges: ExchangeRow[];
    turns: TurnRow[];
    signals: SignalRow[];
    telemetry: TelemetryRow[];
    pendingRows: Array<{ workspace: string; owner: string }>;
  };
}

describe('generic daily AI audit engine (Reading tracker)', () => {
  it('stays completely silent with 0 LLM calls when day has no activity or when all entries match chat and baselines', async () => {
    const pool = createAuditMemoryPool();
    const owner = 'reader-silent';
    const table = await saveTracker(pool, workspace, owner, readingContract);

    const generateSpy = vi.fn(async () => ({
      text: JSON.stringify({ findings: [] }),
      model: 'gemini-2.5-pro'
    }));

    // Empty day -> 0 LLM calls, silent
    const emptyRes = await runDailyAuditForUser(pool, workspace, owner, {
      localDate: '2026-11-10',
      generate: generateSpy
    });
    expect(emptyRes.silent).toBe(true);
    expect(emptyRes.newFindings).toBe(0);
    expect(emptyRes.tokenEstimate).toBe(0);
    expect(emptyRes.audit.notification).toBeNull();
    expect(generateSpy).not.toHaveBeenCalled();

    // Seed clean historical baseline: 20 pages -> 30 minutes (1.5 min/page)
    await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-12', book: 'Dune', pages: 20, unit: 'count', minutes: 30, shelf: 'Fiction' },
      '2026-11-12T18:00:00.000Z',
      'Asia/Kolkata',
      'hist-dune-1'
    );

    // Accurate entry matching chat & baseline -> Stage B runs once, returns [], notification remains null
    await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-15', book: 'Dune', pages: 40, unit: 'count', minutes: 60, shelf: 'Fiction' },
      '2026-11-15T19:00:00.000Z',
      'Asia/Kolkata',
      'today-dune-ok'
    );
    pool.exchanges.push({
      id: randomUUID(),
      workspace,
      owner,
      startedAt: new Date('2026-11-15T19:00:00.000Z'),
      localDate: '2026-11-15',
      timeZone: 'Asia/Kolkata',
      channel: 'typed',
      question: 'Read 40 pages of Dune for 60 minutes',
      reply: 'Saved your Reading entry.',
      outcome: 'answered',
      tools: [{ name: 'tracker.propose', ok: true }]
    });

    const accurateRes = await runDailyAuditForUser(pool, workspace, owner, {
      localDate: '2026-11-15',
      generate: generateSpy
    });
    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(accurateRes.tokenEstimate).toBeGreaterThan(0);
    expect(accurateRes.tokenEstimate).toBeLessThanOrEqual(1200);
    expect(accurateRes.silent).toBe(true);
    expect(accurateRes.newFindings).toBe(0);
    expect(accurateRes.audit.notification).toBeNull();
  });

  it('catches duplicate entries within 10 minutes, unscaled/zero derived fields, and registered fill gaps in Stage A with 0 LLM tokens', async () => {
    const pool = createAuditMemoryPool();
    const owner = 'reader-stage-a';
    const table = await saveTracker(pool, workspace, owner, readingContract);

    // Seed historical baseline for "Foundation" (10 pages = 20 minutes -> 2 min/page)
    await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-01', book: 'Foundation', pages: 10, unit: 'count', minutes: 20, shelf: 'Fiction' },
      '2026-11-01T15:00:00.000Z',
      'Asia/Kolkata',
      'foundation-hist-1'
    );
    await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-03', book: 'Foundation', pages: 15, unit: 'count', minutes: 30, shelf: 'Fiction' },
      '2026-11-03T15:00:00.000Z',
      'Asia/Kolkata',
      'foundation-hist-2'
    );

    // Today row 1 & 2: Duplicate "Cosmos" rows saved within 2 minutes of each other
    const dup1 = await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-20', book: 'Cosmos', pages: 25, unit: 'count', minutes: 45, shelf: 'Non-fiction' },
      '2026-11-20T14:00:00.000Z',
      'Asia/Kolkata',
      'cosmos-dup-1'
    );
    const dup2 = await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-20', book: 'Cosmos', pages: 25, unit: 'count', minutes: 45, shelf: 'Non-fiction' },
      '2026-11-20T14:02:00.000Z',
      'Asia/Kolkata',
      'cosmos-dup-2'
    );

    // Today row 3: "Foundation" with 30 pages, but minutes left at 0 (unscaled/zero derived field; expected 60 min)
    const zeroDerived = await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-20', book: 'Foundation', pages: 30, unit: 'count', minutes: 0, shelf: 'Fiction' },
      '2026-11-20T16:00:00.000Z',
      'Asia/Kolkata',
      'foundation-zero'
    );

    // Today row 4: Registered deterministic fill source populates missing minutes on a brand-new book
    registerFillSource({
      name: 'reading-pace-source',
      outputs: ['minutes'],
      usualKeys: ['book'],
      lookup: async key => (key.toLowerCase() === 'contact' ? { values: { minutes: 35 } } : null)
    });

    try {
      await saveTableSettings(pool, workspace, owner, table.id, {
        fills: [{ fields: ['minutes'], source: 'reading-pace-source', keyField: 'book' }]
      });

      const unPopulated = await saveEntry(
        pool,
        workspace,
        owner,
        owner,
        table.id,
        { on_date: '2026-11-20', book: 'Contact', pages: 20, unit: 'count', shelf: 'Fiction' },
        '2026-11-20T17:00:00.000Z',
        'Asia/Kolkata',
        'contact-unfilled'
      );

      const res = await runDailyAuditForUser(pool, workspace, owner, {
        localDate: '2026-11-20'
      });

      expect(res.tokenEstimate).toBe(0);
      expect(res.model).toBeNull();
      expect(res.stageACount).toBe(3);
      expect(res.newFindings).toBe(3);
      expect(res.silent).toBe(false);
      expect(res.audit.pendingCount).toBe(3);
      expect(res.audit.notification).toEqual({
        id: 'batch-2026-11-20-3',
        message: 'We analysed your recent entries and found inaccurate data — we have prepared corrections for you. Approve these changes?'
      });

      const dupFinding = res.items.find(i => i.kind === 'delete_entry');
      expect(dupFinding?.entryId).toBe(dup2.id);
      expect(dupFinding?.entryId).not.toBe(dup1.id);
      expect(dupFinding?.source).toBe('rules');

      const scaleFinding = res.items.find(i => i.kind === 'update_entry' && i.entryId === zeroDerived.id);
      expect(scaleFinding?.proposedValues?.minutes).toBe(60);
      expect(scaleFinding?.diffs.some(d => d.field === 'minutes' && d.before === 0 && d.after === 60)).toBe(true);

      const fillFinding = res.items.find(i => i.kind === 'update_entry' && i.entryId === unPopulated.id);
      expect(fillFinding?.proposedValues?.minutes).toBe(35);

      // Re-running on the same date deduplicates against existing pending items
      const secondRun = await runDailyAuditForUser(pool, workspace, owner, {
        localDate: '2026-11-20'
      });
      expect(secondRun.newFindings).toBe(0);
      expect(secondRun.audit.pendingCount).toBe(3);
    } finally {
      unregisterFillSource('reading-pace-source');
    }
  });

  it('merges Stage B AI missing-row and conversational edit with engine math, keeps chat tables untouched, and mutates tracker_entries only on approve', async () => {
    const pool = createAuditMemoryPool();
    const owner = 'reader-stage-b';
    const table = await saveTracker(pool, workspace, owner, readingContract);

    // Historical baseline: "Hyperion" -> 10 pages = 25 minutes (2.5 min/page)
    await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-05', book: 'Hyperion', pages: 10, unit: 'count', minutes: 25, shelf: 'Fiction' },
      '2026-11-05T20:00:00.000Z',
      'Asia/Kolkata',
      'hyperion-hist'
    );

    const hyperionToday = await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: '2026-11-22', book: 'Hyperion', pages: 10, unit: 'count', minutes: 0, shelf: 'Fiction' },
      '2026-11-22T18:00:00.000Z',
      'Asia/Kolkata',
      'hyperion-today'
    );

    pool.exchanges.push({
      id: randomUUID(),
      workspace,
      owner,
      startedAt: new Date('2026-11-22T18:05:00.000Z'),
      localDate: '2026-11-22',
      timeZone: 'Asia/Kolkata',
      channel: 'typed',
      question: 'Actually make Hyperion 20 pages today, and also log Solaris 12 pages in Fiction for 18 minutes',
      reply: 'Ask me again in a moment.',
      outcome: 'fallback',
      tools: []
    });

    const turnsCountBefore = pool.turns.length;
    const exchangesCountBefore = pool.exchanges.length;
    const pendingCountBefore = pool.pendingRows.length;
    const entriesBefore = await listEntries(pool, workspace, owner, 'Reading', '2026-11-22T00:00:00.000Z', 20);
    expect(entriesBefore).toHaveLength(1);

    const mockStageB = vi.fn(async () => ({
      model: 'gemini-2.5-pro',
      text: JSON.stringify({
        findings: [
          {
            kind: 'update_entry',
            confidence: 'high',
            table: 'Reading',
            entryId: hyperionToday.id,
            reason: 'User corrected Hyperion from 10 pages to 20 pages.',
            evidenceQuote: 'Actually make Hyperion 20 pages today',
            proposedValues: { pages: 20, unit: 'count' }
          },
          {
            kind: 'create_entry',
            confidence: 'high',
            table: 'Reading',
            entryId: null,
            reason: 'User asked to log Solaris (12 pages, 18 minutes) which was dropped on fallback.',
            evidenceQuote: 'also log Solaris 12 pages in Fiction for 18 minutes',
            proposedValues: { book: 'Solaris', pages: 12, unit: 'count', minutes: 18, shelf: 'Fiction' }
          }
        ]
      })
    }));

    await saveDailyAuditSettings(pool, workspace, owner, { enabled: true, hour: 21, timeZone: 'Asia/Kolkata' });

    // Scheduler runs at 21:30 Asia/Kolkata (16:00 UTC)
    const scheduledCount = await runScheduledDailyAudits(
      pool,
      mockStageB,
      undefined,
      new Date('2026-11-22T16:05:00.000Z')
    );
    expect(scheduledCount).toBe(1);
    expect(mockStageB).toHaveBeenCalledTimes(1);

    const stateAfterAudit = await readDailyAuditState(pool, workspace, owner);
    expect(stateAfterAudit.pendingCount).toBe(2);

    // Zero chat pollution & zero silent mutations check
    expect(pool.turns).toHaveLength(turnsCountBefore);
    expect(pool.exchanges).toHaveLength(exchangesCountBefore);
    expect(pool.pendingRows).toHaveLength(pendingCountBefore);
    const entriesStillUnchanged = await listEntries(pool, workspace, owner, 'Reading', '2026-11-22T00:00:00.000Z', 20);
    expect(entriesStillUnchanged).toHaveLength(1);
    expect(entriesStillUnchanged[0]?.values.pages).toBe(10);

    // Stage A + Stage B merged into 'ai+rules' on Hyperion and engine scaled 20 pages * 2.5 = 50 minutes
    const hyperionItem = stateAfterAudit.items.find(i => i.entryId === hyperionToday.id);
    expect(hyperionItem?.source).toBe('ai+rules');
    expect(hyperionItem?.status).toBe('pending');
    expect(hyperionItem?.proposedValues).toMatchObject({
      book: 'Hyperion',
      pages: 20,
      minutes: 50
    });

    const solarisItem = stateAfterAudit.items.find(i => i.kind === 'create_entry');
    expect(solarisItem?.source).toBe('ai');
    expect(solarisItem?.status).toBe('pending');
    expect(solarisItem?.proposedValues).toMatchObject({
      on_date: '2026-11-22',
      book: 'Solaris',
      pages: 12,
      minutes: 18,
      shelf: 'Fiction'
    });

    // Approve all prepared items -> mutates tracker_entries and clears notification
    const decision = await decideDailyAuditItem(pool, workspace, owner, { action: 'approve_all' });
    expect(decision.applied).toBe(2);
    expect(decision.audit.pendingCount).toBe(0);
    expect(decision.audit.notification).toBeNull();
    expect(decision.audit.recentResolved).toHaveLength(2);
    expect(pool.telemetry.some(t => t.eventType === 'daily_audit_decision')).toBe(true);

    const entriesAfterApprove = await listEntries(pool, workspace, owner, 'Reading', '2026-11-22T00:00:00.000Z', 20);
    expect(entriesAfterApprove).toHaveLength(2);
    const savedHyperion = entriesAfterApprove.find(e => e.id === hyperionToday.id);
    const savedSolaris = entriesAfterApprove.find(e => e.values.book === 'Solaris');
    expect(savedHyperion?.values).toMatchObject({ book: 'Hyperion', pages: 20, minutes: 50 });
    expect(savedSolaris?.values).toMatchObject({ book: 'Solaris', pages: 12, minutes: 18, shelf: 'Fiction' });
  });

  it('captures implicit row corrections within 15 minutes of chat save and exposes findings via readChatLearnings', async () => {
    const pool = createAuditMemoryPool();
    const owner = 'reader-implicit';
    const table = await saveTracker(pool, workspace, owner, readingContract);
    const nowIso = new Date().toISOString();
    const todayStr = nowIso.slice(0, 10);

    const exchangeId = randomUUID();
    pool.exchanges.push({
      id: exchangeId,
      workspace,
      owner,
      startedAt: new Date(),
      localDate: todayStr,
      timeZone: 'UTC',
      channel: 'typed',
      question: 'Read 15 pages of Neuromancer',
      reply: 'Saved.',
      outcome: 'answered',
      tools: []
    });

    // Save entry from chat (non-sheet retryKey)
    const chatSaved = await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: todayStr, book: 'Neuromancer', pages: 15, minutes: 20, shelf: 'Fiction' },
      nowIso,
      'UTC',
      `chat-save-${randomUUID()}`
    );

    const beforeSnap = await inspectEntryBeforeSheetMutation(pool, workspace, owner, chatSaved.id);
    const updated = await correctEntry(pool, workspace, owner, chatSaved.id, { pages: 35, minutes: 45 });
    const recorded = await recordImplicitRowCorrection(pool, workspace, owner, {
      entryId: chatSaved.id,
      trackerId: table.id,
      action: 'edited',
      beforeValues: beforeSnap?.values ?? null,
      afterValues: updated.values,
      existingEntry: beforeSnap
    });
    expect(recorded).toBe(true);

    // Sheet-created row should NOT trigger implicit chat correction
    const sheetSaved = await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      table.id,
      { on_date: todayStr, book: 'Snow Crash', pages: 10, minutes: 15, shelf: 'Fiction' },
      nowIso,
      'UTC',
      `sheet-${nowIso}-manual`
    );
    const sheetSnap = await inspectEntryBeforeSheetMutation(pool, workspace, owner, sheetSaved.id);
    const ignoredSheetEdit = await recordImplicitRowCorrection(pool, workspace, owner, {
      entryId: sheetSaved.id,
      trackerId: table.id,
      action: 'edited',
      beforeValues: sheetSnap?.values ?? null,
      afterValues: { ...sheetSaved.values, pages: 12 },
      existingEntry: sheetSnap
    });
    expect(ignoredSheetEdit).toBe(false);

    // Verify implicit thumb-down signal and telemetry recorded
    expect(pool.signals).toContainEqual({
      workspace,
      owner,
      exchangeId,
      kind: 'thumb-down',
      note: 'implicit-sheet-correction'
    });
    expect(pool.telemetry.some(t => t.eventType === 'chat_row_corrected')).toBe(true);

    // Verify readChatLearnings exposes the implicit correction via chat.learnings@1
    const pageSpec = {
      schemaVersion: 1,
      title: 'Learnings',
      queries: [{ id: 'q', source: 'chat.learnings@1', params: { days: 7 } }],
      components: [{ id: 'h', lego: 'ui.heading@1', text: 'Learnings', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } }]
    };
    const learnings = await executePageSpec(
      pageSpec,
      { localDate: todayStr, timeZone: 'UTC' },
      { call: async () => ({}) } as never,
      {} as never,
      { pool, workspace, owner }
    );
    expect(learnings.queries[0]?.rows).toEqual([
      {
        localDate: todayStr,
        kind: 'sheet-edited',
        body: 'Reading: row edited shortly after chat save',
        status: 'recorded',
        count: 1
      }
    ]);
  });

  it('preserves explicit zero-valued secondary derived columns against a single historical mis-logged outlier in keyBaselines', async () => {
    const pool = createAuditMemoryPool();
    const owner = 'reader-zero-col';
    const labContract: TrackerContract = {
      name: 'Samples',
      timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'reagent', label: 'Reagent', type: 'text', role: 'label', required: true },
        { name: 'qty', label: 'Qty', type: 'number', role: 'quantity', required: false },
        { name: 'unit', label: 'Unit', type: 'text', role: 'unit', required: false },
        { name: 'mass_mg', label: 'Mass', type: 'number', required: false },
        { name: 'residue_mg', label: 'Residue', type: 'number', required: false }
      ]
    };
    const table = await saveTracker(pool, workspace, owner, labContract);

    // 1 old corrupted row had mass_mg=0, residue_mg=1.6; 4 subsequent healthy rows have mass_mg=35, residue_mg=0!
    await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-06', reagent: 'Polymer', qty: 1, unit: 'scoop', mass_mg: 0, residue_mg: 1.6 },
      '2026-12-06T08:00:00.000Z', 'UTC', 'poly-old-bad'
    );
    for (const day of ['2026-12-10', '2026-12-14', '2026-12-18', '2026-12-19']) {
      await saveEntry(
        pool, workspace, owner, owner, table.id,
        { on_date: day, reagent: 'Polymer', qty: 1, unit: 'scoop', mass_mg: 35, residue_mg: 0 },
        `${day}T08:00:00.000Z`, 'UTC', `poly-${day}`
      );
    }

    // Today's row also has mass_mg=35, residue_mg=0
    await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-20', reagent: 'Polymer', qty: 1, unit: 'scoop', mass_mg: 35, residue_mg: 0 },
      '2026-12-20T08:00:00.000Z', 'UTC', 'poly-today'
    );

    let capturedPrompt = '';
    const res = await runDailyAuditForUser(pool, workspace, owner, {
      localDate: '2026-12-20',
      generate: async messages => {
        capturedPrompt = String(messages.find(m => m.role === 'user')?.content ?? '');
        return { text: JSON.stringify({ findings: [] }), model: 'test-pro' };
      }
    });

    expect(res.newFindings).toBe(0);
    // Verify keyBaselines passed to Stage B computed perUnit.residue_mg === 0 (not 1.6 from the single old corrupted row!)
    pool.exchanges.push({
      id: randomUUID(),
      workspace,
      owner,
      startedAt: new Date('2026-12-20T08:00:00.000Z'),
      localDate: '2026-12-20',
      timeZone: 'UTC',
      channel: 'typed',
      question: 'Add 1 scoop Polymer',
      reply: 'Saved Polymer.',
      outcome: 'answered',
      tools: [{ name: 'tracker.propose' }]
    });
    await runDailyAuditForUser(pool, workspace, owner, {
      localDate: '2026-12-20',
      dryRun: true,
      generate: async messages => {
        capturedPrompt = String(messages.find(m => m.role === 'user')?.content ?? '');
        return { text: JSON.stringify({ findings: [] }), model: 'test-pro' };
      }
    });
    const parsedDigest = JSON.parse(capturedPrompt) as { keyBaselines?: Array<{ key: string; perUnit: Record<string, number> }> };
    const polymerBaseline = parsedDigest.keyBaselines?.find(b => b.key.toLowerCase() === 'polymer');
    expect(polymerBaseline?.perUnit.mass_mg).toBe(35);
    expect(polymerBaseline?.perUnit.residue_mg).toBe(0);
  });

  it('keeps resolved items out of active audit.items, does not re-propose dismissed items on re-run, and auto-prunes pending items whose entry was deleted', async () => {
    const pool = createAuditMemoryPool();
    const owner = 'reader-clean-queue';
    const table = await saveTracker(pool, workspace, owner, readingContract);

    await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-10', book: 'Foundation', pages: 10, unit: 'pages', minutes: 20, shelf: 'Fiction' },
      '2026-12-10T10:00:00.000Z', 'UTC', 'found-base'
    );
    const todayA = await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-20', book: 'Foundation', pages: 10, unit: 'pages', minutes: 0, shelf: 'Fiction' },
      '2026-12-20T10:00:00.000Z', 'UTC', 'found-today-a'
    );
    const todayB = await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-20', book: 'Foundation', pages: 5, unit: 'pages', minutes: 0, shelf: 'Fiction' },
      '2026-12-20T12:00:00.000Z', 'UTC', 'found-today-b'
    );

    const firstRun = await runDailyAuditForUser(pool, workspace, owner, { localDate: '2026-12-20' });
    expect(firstRun.audit.pendingCount).toBe(2);
    expect(firstRun.audit.items).toHaveLength(2);
    expect(firstRun.audit.runs).toHaveLength(1);

    // Dismiss item A -> active items list shrinks to 1 (no ghost resolved cards in audit.items!), recentResolved has 1
    const itemA = firstRun.audit.items.find(i => i.entryId === todayA.id)!;
    const afterDismiss = await decideDailyAuditItem(pool, workspace, owner, { action: 'dismiss', itemId: itemA.id });
    expect(afterDismiss.audit.pendingCount).toBe(1);
    expect(afterDismiss.audit.items).toHaveLength(1);
    expect(afterDismiss.audit.items[0]?.status).toBe('pending');
    expect(afterDismiss.audit.recentResolved).toHaveLength(1);
    expect(afterDismiss.audit.trust?.dismissedCount).toBe(1);

    // Re-running audit on the same date does NOT resurrect dismissed item A!
    const rerun = await runDailyAuditForUser(pool, workspace, owner, { localDate: '2026-12-20' });
    expect(rerun.newFindings).toBe(0);
    expect(rerun.audit.pendingCount).toBe(1);
    expect(rerun.audit.items).toHaveLength(1);

    // Delete underlying row B -> readDailyAuditState auto-prunes the stale pending item to 0 pending!
    const idxB = pool.entries.findIndex(e => e.id === todayB.id);
    if (idxB >= 0) pool.entries.splice(idxB, 1);
    const afterRowDeleted = await readDailyAuditState(pool, workspace, owner);
    expect(afterRowDeleted.pendingCount).toBe(0);
    expect(afterRowDeleted.items).toHaveLength(0);
  });

  it('suppresses pure keyField rename findings when the stored row already uses an established canonical baseline name', async () => {
    const pool = createAuditMemoryPool();
    const owner = 'reader-canonical-key';
    const table = await saveTracker(pool, workspace, owner, readingContract);

    // Historical canonical series title "Foundation"
    await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-15', book: 'Foundation', pages: 20, unit: 'pages', minutes: 30, shelf: 'Fiction' },
      '2026-12-15T10:00:00.000Z', 'UTC', 'found-hist-1'
    );
    const todayRow = await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-20', book: 'Foundation', pages: 20, unit: 'pages', minutes: 30, shelf: 'Fiction' },
      '2026-12-20T10:00:00.000Z', 'UTC', 'found-today-canon'
    );
    pool.exchanges.push({
      id: randomUUID(),
      workspace,
      owner,
      startedAt: new Date('2026-12-20T10:00:00.000Z'),
      localDate: '2026-12-20',
      timeZone: 'UTC',
      channel: 'typed',
      question: 'Read Asimov foundation bk 20 pages',
      reply: 'Saved Foundation.',
      outcome: 'answered',
      tools: [{ name: 'tracker.propose' }]
    });

    const run = await runDailyAuditForUser(pool, workspace, owner, {
      localDate: '2026-12-20',
      generate: async () => ({
        text: JSON.stringify({
          findings: [
            {
              kind: 'update_entry',
              confidence: 'high',
              table: 'Reading',
              entryId: todayRow.id,
              reason: 'User typed Asimov foundation bk',
              evidenceQuote: 'Asimov foundation bk',
              proposedValues: { book: 'Asimov foundation bk' }
            }
          ]
        }),
        model: 'test-pro'
      })
    });

    expect(run.newFindings).toBe(0);
    expect(run.audit.pendingCount).toBe(0);
  });
});
