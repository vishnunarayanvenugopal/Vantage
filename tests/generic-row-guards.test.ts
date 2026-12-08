import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { conversationTurn, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { registerFillSource, unregisterFillSource } from '../apps/health-web/src/field-fill.js';
import { saveTableSettings } from '../apps/health-web/src/table-settings.js';
import {
  hasPositiveDerivedValues,
  isDiscreteCountUnit,
  listEntries,
  misparsedRowReason,
  missingFromLatest,
  saveEntry,
  saveTracker,
  scaleFromStored,
  type TrackerContract,
  type TrackerField
} from '../apps/health-web/src/trackers.js';
import { replyClaimsNewSave, stagedNotSavedInstruction } from '../apps/health-web/src/turn-claim.js';

const workspace = 'synthetic-personal';
const owner = 'reader-owner';

const suppliesContract: TrackerContract = {
  name: 'Supplies',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'item', label: 'Item', type: 'text', role: 'label', required: true },
    { name: 'qty', label: 'Quantity', type: 'number', role: 'quantity', required: false },
    { name: 'unit', label: 'Unit', type: 'text', role: 'unit', required: false },
    { name: 'mass_g', label: 'Mass', type: 'number', unit: 'g', required: false },
    { name: 'sheets', label: 'Sheets', type: 'number', required: false }
  ]
};

const pagesContract: TrackerContract = {
  name: 'Pages',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'pages', label: 'Pages', type: 'number', required: true }
  ]
};

function createMemoryPool() {
  const contracts: Array<{ id: string; workspace: string; owner: string; name: string; version: number; timeField: string; fields: TrackerField[] }> = [];
  const entries: Array<{ id: string; workspace: string; owner: string; trackerId: string; occurredAt: Date; timeZone: string; values: Record<string, unknown>; retryKey: string }> = [];
  const settings = new Map<string, { record: Record<string, unknown>; previous: Record<string, unknown> | null }>();
  const pending = new Map<string, Array<{ key: string; kind: string; payload: unknown }>>();
  const undos: Array<{ id: string; trackerId: string; before: unknown }> = [];

  const latestContracts = (ws: string, own: string) => {
    const map = new Map<string, (typeof contracts)[number]>();
    for (const c of contracts) {
      if (c.workspace !== ws || c.owner !== own) continue;
      const k = c.name.toLowerCase();
      const prev = map.get(k);
      if (!prev || c.version > prev.version) map.set(k, c);
    }
    return [...map.values()];
  };

  const pool = {
    entries,
    pending,
    async connect() {
      return { query: (rawSql: string, params?: unknown[]) => pool.query(rawSql, params), release() {} };
    },
    async query(rawSql: string, params: unknown[] = []) {
      const sql = rawSql.replace(/\s+/g, ' ').trim();
      if (sql.includes('INSERT INTO tracker_contracts')) {
        const [id, ws, own, name, version, timeField, fieldsJson] = params;
        contracts.push({
          id: String(id),
          workspace: String(ws),
          owner: String(own),
          name: String(name),
          version: Number(version),
          timeField: String(timeField),
          fields: JSON.parse(String(fieldsJson)) as TrackerField[]
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT DISTINCT ON (name)') && sql.includes('FROM tracker_contracts')) {
        const [ws, own] = params;
        const rows = latestContracts(String(ws), String(own)).map(c => ({
          id: c.id,
          name: c.name,
          version: c.version,
          timeField: c.timeField,
          fields: structuredClone(c.fields)
        }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('FROM tracker_contracts WHERE id=$1')) {
        const [id, ws, own] = params;
        const found = contracts.find(c => c.id === id && c.workspace === ws && c.owner === own);
        return { rows: found ? [{ ...found, fields: structuredClone(found.fields) }] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes('SELECT record, previous FROM table_settings')) {
        const [ws, own, name] = params;
        const hit = settings.get(`${String(ws)}\0${String(own)}\0${String(name).toLowerCase()}`);
        return { rows: hit ? [structuredClone(hit)] : [], rowCount: hit ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO table_settings')) {
        const [ws, own, name, , recJson, prevJson] = params;
        const key = `${String(ws)}\0${String(own)}\0${String(name).toLowerCase()}`;
        const prev = settings.get(key);
        settings.set(key, {
          record: JSON.parse(String(recJson)) as Record<string, unknown>,
          previous: prev ? prev.record : (JSON.parse(String(prevJson)) as Record<string, unknown>)
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND retry_key=$3')) {
        const [ws, own, rk] = params;
        const found = entries.find(e => e.workspace === ws && e.owner === own && e.retryKey === rk);
        return { rows: found ? [{ id: found.id, values: structuredClone(found.values) }] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO tracker_entries')) {
        const [id, ws, own, , trackerId, , occurredAt, timeZone, valuesJson, retryKey] = params;
        entries.push({
          id: String(id),
          workspace: String(ws),
          owner: String(own),
          trackerId: String(trackerId),
          occurredAt: new Date(String(occurredAt)),
          timeZone: String(timeZone),
          values: JSON.parse(String(valuesJson)) as Record<string, unknown>,
          retryKey: String(retryKey)
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT DISTINCT ON (lower(e.values->>$4)) e.values')) {
        const [ws, own, tableName, keyField] = params;
        const matching = entries
          .filter(e => {
            if (e.workspace !== ws || e.owner !== own) return false;
            const c = contracts.find(item => item.id === e.trackerId);
            return Boolean(c && c.name.toLowerCase() === String(tableName).toLowerCase() && e.values[String(keyField)]);
          })
          .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
        const seen = new Set<string>();
        const rows: Array<{ values: Record<string, unknown> }> = [];
        for (const e of matching) {
          const k = String(e.values[String(keyField)] ?? '').toLowerCase();
          if (!k || seen.has(k)) continue;
          seen.add(k);
          rows.push({ values: structuredClone(e.values) });
        }
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id') && sql.includes('lower(c.name)=lower($3)')) {
        const [ws, own, tableName, sinceIso, limitOrTo] = params;
        const sinceMs = Date.parse(String(sinceIso));
        const isBetween = sql.includes('e.occurred_at < $5');
        const toMs = isBetween ? Date.parse(String(limitOrTo)) : Number.POSITIVE_INFINITY;
        const limit = isBetween ? 1000 : Number(limitOrTo ?? 100);
        const rows = entries
          .filter(e => {
            if (e.workspace !== ws || e.owner !== own) return false;
            const c = contracts.find(item => item.id === e.trackerId);
            if (!c || c.name.toLowerCase() !== String(tableName).toLowerCase()) return false;
            const t = e.occurredAt.getTime();
            return t >= sinceMs && t < toMs;
          })
          .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
          .slice(0, limit)
          .map(e => ({
            id: e.id,
            values: structuredClone(e.values),
            occurredAt: new Date(e.occurredAt.getTime()),
            timeZone: e.timeZone
          }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('conversation_pending')) {
        if (sql.startsWith('DELETE FROM conversation_pending')) {
          const [ws, maybeTableKey] = params;
          const mapKey = String(ws);
          if (maybeTableKey) {
            const list = pending.get(mapKey) ?? [];
            pending.set(mapKey, list.filter(item => item.key !== String(maybeTableKey)));
          } else {
            pending.delete(mapKey);
          }
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO conversation_pending')) {
          const [ws, , kind, payloadJson, tableKey] = params;
          const mapKey = String(ws);
          const tk = String(tableKey ?? 'workspace');
          const list = (pending.get(mapKey) ?? []).filter(item => item.key !== tk);
          list.push({ key: tk, kind: String(kind), payload: JSON.parse(String(payloadJson)) });
          pending.set(mapKey, list);
          return { rows: [], rowCount: 1 };
        }
        const [ws, maybeTableKey] = params;
        let list = pending.get(String(ws)) ?? [];
        if (sql.includes('table_key=$2') && maybeTableKey !== undefined) {
          list = list.filter(item => item.key === String(maybeTableKey));
        }
        return {
          rows: list.map(item => ({ table_key: item.key, kind: item.kind, payload: structuredClone(item.payload), thread_id: null })),
          rowCount: list.length
        };
      }
      if (sql.includes('INSERT INTO table_undo')) {
        const [id, , , trackerId, beforeJson] = params;
        undos.push({ id: String(id), trackerId: String(trackerId), before: JSON.parse(String(beforeJson)) });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  return pool as unknown as Pool & {
    entries: typeof entries;
    pending: typeof pending;
  };
}

function makeTurnInput(pool: Pool, extra: Partial<ConversationTurnInput> & Pick<ConversationTurnInput, 'sessionKey' | 'message'>): ConversationTurnInput {
  return {
    pool,
    workspace,
    owner,
    day: { localDate: '2026-12-06', timeZone: 'Asia/Kolkata' },
    router: { call: async () => ({ nutrition: { entryCount: 0 }, weight7: {}, weight28: {} }) } as never,
    context: {} as never,
    composer: (async () => ({ status: 'preview', pageSpec: { schemaVersion: 1, title: 'View', queries: [], components: [] }, gaps: [], planner: 'test', model: null, elapsedMs: 1, usage: null, trace: [], fallback: false })) as never,
    registered: false,
    allowUi: false,
    ...extra
  };
}

describe('generic row guards, scaling, dedup, and claim safety (Supplies & Pages tables)', () => {
  it('rejects 2-word merged unit strings and repeated item names in misparsedRowReason while accepting discrete units', () => {
    expect(isDiscreteCountUnit('peice')).toBe(true);
    expect(isDiscreteCountUnit('capsule')).toBe(true);
    expect(isDiscreteCountUnit('spoon')).toBe(true);

    expect(misparsedRowReason(suppliesContract.fields, 'on_date', 'item', {
      item: 'binder',
      qty: 1,
      unit: 'chalk marker'
    })).toMatch(/single unit/);

    expect(misparsedRowReason(suppliesContract.fields, 'on_date', 'item', {
      item: 'marker',
      qty: 1,
      unit: 'marker'
    })).toMatch(/single unit/);

    expect(misparsedRowReason(suppliesContract.fields, 'on_date', 'item', {
      item: 'marker',
      qty: 2,
      unit: 'capsule'
    })).toBeUndefined();
  });

  it('scales across unit families & discrete count typos, and refuses to copy all-zero poisoned baselines', () => {
    // 100 g -> 0.25 kg (factor 2.5)
    const massScaled = scaleFromStored(
      suppliesContract.fields,
      'on_date',
      'item',
      { item: 'resin', qty: 0.25, unit: 'kg' },
      { item: 'resin', qty: 100, unit: 'g', mass_g: 100, sheets: 10 }
    );
    expect(massScaled).toEqual({
      values: { item: 'resin', qty: 0.25, unit: 'kg', mass_g: 250, sheets: 25 },
      scaled: ['mass_g', 'sheets']
    });

    // 5 peice -> 3 count (factor 0.6)
    const countTypoScaled = scaleFromStored(
      suppliesContract.fields,
      'on_date',
      'item',
      { item: 'notebook', qty: 3, unit: 'count' },
      { item: 'notebook', qty: 5, unit: 'peice', mass_g: 500, sheets: 35 }
    );
    expect(countTypoScaled).toEqual({
      values: { item: 'notebook', qty: 3, unit: 'count', mass_g: 300, sheets: 21 },
      scaled: ['mass_g', 'sheets']
    });

    // All-zero poisoned baseline returns scaled: [] and leaves derived numbers untouched
    const poisoned = { item: 'varnish', qty: 1, unit: 'count', mass_g: 0, sheets: 0 };
    expect(hasPositiveDerivedValues(suppliesContract.fields, 'on_date', 'item', poisoned)).toBe(false);
    const fromPoisoned = scaleFromStored(
      suppliesContract.fields,
      'on_date',
      'item',
      { item: 'varnish', qty: 2, unit: 'count' },
      poisoned
    );
    expect(fromPoisoned).toEqual({
      values: { item: 'varnish', qty: 2, unit: 'count' },
      scaled: []
    });
    expect(missingFromLatest(suppliesContract.fields, 'on_date', { item: 'varnish' }, poisoned, 'item')).toEqual({
      item: 'varnish',
      qty: 1,
      unit: 'count'
    });
  });

  it('blocks stored item names inside unitField, heals zeroed baselines from older rows, and strips unstated model guesses on fill rules', async () => {
    const pool = createMemoryPool();
    const table = await saveTracker(pool, workspace, owner, suppliesContract);

    // Older healthy row for "ink" (1 count = 30 g, 12 sheets), followed by a newer corrupted 0-row
    await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-01', item: 'ink', qty: 1, unit: 'count', mass_g: 30, sheets: 12 },
      '2026-12-01T10:00:00.000Z', 'Asia/Kolkata', 'ink-good'
    );
    await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-04', item: 'ink', qty: 1, unit: 'count', mass_g: 0, sheets: 0 },
      '2026-12-04T10:00:00.000Z', 'Asia/Kolkata', 'ink-zero'
    );
    await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-02', item: 'tape', qty: 1, unit: 'count', mass_g: 15, sheets: 1 },
      '2026-12-02T10:00:00.000Z', 'Asia/Kolkata', 'tape-good'
    );

    registerFillSource({
      name: 'supplies-catalog',
      outputs: ['mass_g', 'sheets'],
      usualKeys: ['item'],
      lookup: async (key, ctx) => {
        const qty = Number(ctx.row.qty ?? 1);
        if (key.toLowerCase() === 'clay') return { values: { mass_g: 40 * qty, sheets: 2 * qty } };
        return null;
      }
    });

    try {
      await saveTableSettings(pool, workspace, owner, table.id, {
        labelField: 'item',
        fills: [{ fields: ['mass_g', 'sheets'], source: 'supplies-catalog', keyField: 'item' }]
      });

      // Step 1: Model mistakenly puts stored item "tape" inside unit of "ink", and guesses unscaled mass_g=40 on "3 clay".
      // Engine rejects the "tape"-unit collision so model splits them, heals "ink" from older positive row, and fills "3 clay" = 120!
      let callNum = 0;
      const gen = vi.fn(async () => {
        callNum += 1;
        if (callNum === 1) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'tracker.propose',
              input: {
                name: 'Supplies',
                rows: [
                  { item: 'ink', qty: 2, unit: 'tape', mass_g: 0 },
                  { item: 'clay', qty: 3, unit: 'count', mass_g: 40 }
                ]
              }
            }),
            model: 'test-model'
          };
        }
        if (callNum === 2) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'tracker.propose',
              input: {
                name: 'Supplies',
                rows: [
                  { item: 'ink', qty: 2, unit: 'count', mass_g: 0 },
                  { item: 'tape', qty: 1, unit: 'count' }
                ]
              }
            }),
            model: 'test-model'
          };
        }
        return {
          text: JSON.stringify({
            action: 'final',
            reply: 'Saved ink, tape, and clay. Undo removes this.',
            did: ['saved']
          }),
          model: 'test-model'
        };
      });

      const res = await conversationTurn(makeTurnInput(pool, {
        sessionKey: 'sess-split',
        message: '2 ink tape 3 clay',
        generate: gen
      }));

      expect(res.meta.toolTrace).toHaveLength(2);
      expect(res.reply).toContain('Saved ink, tape, and clay');
      const todayRows = (await listEntries(pool, workspace, owner, 'Supplies', '2026-12-06T00:00:00.000Z', 20))
        .filter(r => r.values.on_date === '2026-12-06');
      expect(todayRows).toHaveLength(3);

      const clayRow = todayRows.find(r => r.values.item === 'clay');
      expect(clayRow?.values).toMatchObject({ item: 'clay', qty: 3, mass_g: 120, sheets: 6 });

      const inkRow = todayRows.find(r => r.values.item === 'ink');
      // Healed from ink-good (2 * 30 = 60, 2 * 12 = 24) rather than poisoned ink-zero!
      expect(inkRow?.values).toMatchObject({ item: 'ink', qty: 2, mass_g: 60, sheets: 24 });

      const tapeRow = todayRows.find(r => r.values.item === 'tape');
      expect(tapeRow?.values).toMatchObject({ item: 'tape', qty: 1, mass_g: 15, sheets: 1 });
    } finally {
      unregisterFillSource('supplies-catalog');
    }
  });

  it('deduplicates <2m identical readings and stages 2..15m repeats instead of silently inserting duplicates', async () => {
    const pool = createMemoryPool();
    const table = await saveTracker(pool, workspace, owner, pagesContract);

    // Seed a reading 60 seconds ago -> <2m duplicate is absorbed idempotently
    await saveEntry(
      pool, workspace, owner, owner, table.id,
      { on_date: '2026-12-06', pages: 42 },
      new Date(Date.now() - 60_000).toISOString(), 'Asia/Kolkata', 'pages-first'
    );

    let step = 0;
    await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-dedup-1m',
      message: '42 pages today',
      generate: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Pages', values: { pages: 42 } } }),
            model: 'test'
          };
        }
        return { text: JSON.stringify({ action: 'final', reply: 'Saved 42 pages. Undo removes this.', did: ['saved'] }), model: 'test' };
      }
    }));
    expect(pool.entries).toHaveLength(1);

    // Move the stored entry to 5 minutes ago -> 2..15m identical reading stages for confirmation instead of saving silently
    pool.entries[0]!.occurredAt = new Date(Date.now() - 5 * 60_000);
    let step2 = 0;
    const stagedTurn = await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-dedup-5m',
      message: '42 pages today',
      generate: async () => {
        step2 += 1;
        if (step2 === 1) {
          return {
            text: JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Pages', values: { pages: 42 } } }),
            model: 'test'
          };
        }
        // Notice: even if model tries to claim "I saved 42 pages" while only staged, the staged-vs-saved guard catches it!
        if (step2 === 2) {
          return { text: JSON.stringify({ action: 'final', reply: 'Saved 42 pages to Pages.', did: ['staged'] }), model: 'test' };
        }
        return {
          text: JSON.stringify({ action: 'final', reply: 'That reading was logged 5 minutes ago — save a second copy?', asksToSave: true, did: ['staged'] }),
          model: 'test'
        };
      }
    }));

    expect(pool.entries).toHaveLength(1);
    expect(stagedTurn.pending?.kind).toBe('tracker-commit');
    expect(stagedTurn.reply).toMatch(/save a second copy/i);
  });

  it('catches passive and leading save claims when only a staged change exists', () => {
    expect(replyClaimsNewSave('Your entry has been saved.')).toBe(true);
    expect(replyClaimsNewSave('Saved 42 pages to your log.')).toBe(true);
    expect(replyClaimsNewSave('Saved? Shall I confirm it?')).toBe(false);
    expect(stagedNotSavedInstruction()).toMatch(/not saved yet/);
  });
});
