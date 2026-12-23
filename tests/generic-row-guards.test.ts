import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { conversationTurn, isHypotheticalInquiryWithoutLogCommand, isQualityReviewFlagRequest, isStatusVerificationQuestion, type ConversationTurnInput } from '../apps/health-web/src/conversation-runtime.js';
import { stageDecision } from '../apps/health-web/src/pending-stage.js';
import { registerFillSource, unregisterFillSource } from '../apps/health-web/src/field-fill.js';
import { saveTableSettings } from '../apps/health-web/src/table-settings.js';
import {
  amendsTodayRow,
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

  it('keeps multi-set rows with a blank historical numeric column and same-day different-slot items as separate rows instead of overwriting via amendsTodayRow', () => {
    const setsFields: TrackerField[] = [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'activity', label: 'Activity', type: 'text', required: true },
      { name: 'resistance', label: 'Resistance', type: 'number', required: false },
      { name: 'count_done', label: 'Count', type: 'count', required: false },
      { name: 'round_no', label: 'Round', type: 'count', required: false },
      { name: 'tag', label: 'Tag', type: 'text', required: false }
    ];
    // Earlier row omitted round_no (blank), incoming row specifies round_no=1, 2, 3 -> distinct rounds, NOT an amend overwrite!
    expect(
      amendsTodayRow(
        setsFields,
        { on_date: '2026-12-20', activity: 'Press', resistance: 30, count_done: 12, round_no: 2, tag: 'Focus' },
        { on_date: '2026-12-20', activity: 'Press', resistance: 30, count_done: 12, tag: 'Warm' },
        'activity',
        'on_date'
      )
    ).toBe(false);

    // Same-day item in a different choice slot (Morning vs Evening) on a unit+quantity table is a second sitting, NOT an overwrite!
    const slottedSupplies: TrackerField[] = [
      ...suppliesContract.fields,
      { name: 'slot', label: 'Slot', type: 'choice', choices: ['Morning', 'Evening'], required: false }
    ];
    expect(
      amendsTodayRow(
        slottedSupplies,
        { on_date: '2026-12-20', item: 'resin', qty: 1, unit: 'count', mass_g: 100, sheets: 10, slot: 'Evening' },
        { on_date: '2026-12-20', item: 'resin', qty: 1, unit: 'count', mass_g: 100, sheets: 10, slot: 'Morning' },
        'item',
        'on_date'
      )
    ).toBe(false);
  });

  it('merges multiple staged row commits on the same table into one tracker-batch so none are lost', () => {
    const first = {
      kind: 'tracker-commit' as const,
      trackerId: 'trk-1',
      name: 'Supplies',
      values: { item: 'ink', qty: 1 },
      occurredAt: '2026-12-20T10:00:00.000Z',
      timeZone: 'UTC',
      idempotencyKey: 'k1'
    };
    const second = {
      kind: 'tracker-commit' as const,
      trackerId: 'trk-1',
      name: 'Supplies',
      values: { item: 'tape', qty: 2 },
      occurredAt: '2026-12-20T10:00:01.000Z',
      timeZone: 'UTC',
      idempotencyKey: 'k2'
    };
    const decision = stageDecision([{ pending: first, tableKey: 'rows:trk-1' }], second);
    expect(decision.allowed).toBe(true);
    if (decision.allowed) {
      expect(decision.merged).toEqual({
        kind: 'tracker-batch',
        trackerId: 'trk-1',
        name: 'Supplies',
        entries: [
          { values: first.values, occurredAt: first.occurredAt, timeZone: first.timeZone, idempotencyKey: 'k1' },
          { values: second.values, occurredAt: second.occurredAt, timeZone: second.timeZone, idempotencyKey: 'k2' }
        ]
      });
    }
  });

  it('blocks premature saves on hypothetical inquiries ("how about...", "can I...", "dont log") while enforcing saves on explicit add commands', async () => {
    expect(isHypotheticalInquiryWithoutLogCommand('How about 1 binder and 2 markers')).toBe(true);
    expect(isHypotheticalInquiryWithoutLogCommand('Can i use 5 sheets tonight')).toBe(true);
    expect(isHypotheticalInquiryWithoutLogCommand('Add 1 binder and 2 markers')).toBe(false);
    expect(isHypotheticalInquiryWithoutLogCommand('How about 1 binder — log it')).toBe(false);

    const pool = createMemoryPool();
    await saveTracker(pool, workspace, owner, suppliesContract);

    // 1. Hypothetical turn where model tries to call tracker.propose -> blocked cleanly, 0 rows saved!
    let stepHyp = 0;
    const hypTurn = await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-hyp-guard',
      message: 'How about 2 binders and 5 markers',
      generate: async () => {
        stepHyp += 1;
        if (stepHyp === 1) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'tracker.propose',
              input: { name: 'Supplies', rows: [{ item: 'binder', qty: 2, unit: 'count' }] }
            }),
            model: 'test'
          };
        }
        return {
          text: JSON.stringify({
            action: 'final',
            reply: 'Two binders and five markers fit your targets well — let me know if you want me to log them!',
            did: ['none']
          }),
          model: 'test'
        };
      }
    }));
    expect(pool.entries).toHaveLength(0);
    expect(hypTurn.reply).toMatch(/fit your targets/i);

    // 2. Explicit "Add 1 binder" where model forgets to call tracker.propose on step 1 -> bounced back so it actually saves!
    let stepAdd = 0;
    const addTurn = await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-explicit-add',
      message: 'Add 1 binder',
      generate: async () => {
        stepAdd += 1;
        if (stepAdd === 1) {
          // Model tries to reply from chat context without calling tracker.propose
          return {
            text: JSON.stringify({
              action: 'final',
              reply: 'Here is your current summary with 1 binder.',
              did: ['none']
            }),
            model: 'test'
          };
        }
        if (stepAdd === 2) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'tracker.propose',
              input: { name: 'Supplies', values: { item: 'binder', qty: 1, unit: 'count', mass_g: 50, sheets: 20 } }
            }),
            model: 'test'
          };
        }
        return {
          text: JSON.stringify({
            action: 'final',
            reply: 'Logged 1 binder. Undo removes this.',
            did: ['saved']
          }),
          model: 'test'
        };
      }
    }));
    expect(stepAdd).toBe(3);
    expect(pool.entries).toHaveLength(1);
    expect(addTurn.reply).toMatch(/Logged 1 binder/i);
  });

  it('blocks duplicate adds on status-check questions, tolerates extra keys on tool JSON, and intercepts quality-review flags', async () => {
    expect(isStatusVerificationQuestion('Is binder added already')).toBe(true);
    expect(isStatusVerificationQuestion('Did you log the notebook already?')).toBe(true);
    expect(isStatusVerificationQuestion('Add 1 binder')).toBe(false);
    expect(isQualityReviewFlagRequest('No flat this for review')).toBe(true);
    expect(isQualityReviewFlagRequest('Flag this for review')).toBe(true);

    const pool = createMemoryPool();
    await saveTracker(pool as unknown as Pool, workspace, owner, suppliesContract);

    // 1. Extra keys ("did", "tables") on action:"tool" must NOT reject the tool call into a No-JSON loop!
    let toolCalls = 0;
    const extraKeyTurn = await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-extra-keys',
      message: 'Add 2 binders',
      generate: async () => {
        toolCalls += 1;
        if (toolCalls === 1) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'tracker.propose',
              input: { name: 'Supplies', values: { item: 'binder', qty: 2, unit: 'count', mass_g: 100, sheets: 40 } },
              did: ['saved'],
              tables: ['Supplies']
            }),
            model: 'test'
          };
        }
        return {
          text: JSON.stringify({ action: 'final', reply: 'Logged 2 binders.', did: ['saved'] }),
          model: 'test'
        };
      }
    }));
    expect(toolCalls).toBe(2);
    expect(pool.entries).toHaveLength(1);
    expect(extraKeyTurn.reply).toMatch(/Logged 2 binders/i);

    // 2. Status verification question ("Is binder added already") must NEVER save a duplicate row!
    let checkStep = 0;
    const statusTurn = await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-status-check',
      message: 'Is binder added already',
      generate: async () => {
        checkStep += 1;
        if (checkStep === 1) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'tracker.propose',
              input: { name: 'Supplies', values: { item: 'binder', qty: 2, unit: 'count', mass_g: 100, sheets: 40 } }
            }),
            model: 'test'
          };
        }
        return {
          text: JSON.stringify({ action: 'final', reply: 'Yes, 2 binders are already logged for today.', did: ['none'] }),
          model: 'test'
        };
      }
    }));
    expect(pool.entries).toHaveLength(1);
    expect(statusTurn.reply).toMatch(/already logged/i);

    // 3. Quality review flag ("No flat this for review") replies cleanly without saving tracker rows
    const flagTurn = await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-flag-review',
      message: 'No flat this for review'
    }));
    expect(pool.entries).toHaveLength(1);
    expect(flagTurn.reply).toMatch(/flagged the previous reply for quality review/i);
  });

  it('finds spacing/phrase variants in table.query fallback and canonicalizes keyField on unitless keyed tables', async () => {
    const drillsContract: TrackerContract = {
      name: 'Drills',
      timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'drill', label: 'Drill', type: 'text', role: 'label', required: true },
        { name: 'level', label: 'Level', type: 'number', required: false },
        { name: 'tries', label: 'Tries', type: 'count', required: false }
      ]
    };
    const pool = createMemoryPool();
    const savedTracker = await saveTracker(pool as unknown as Pool, workspace, owner, drillsContract);
    await saveEntry(
      pool as unknown as Pool, workspace, owner, owner, savedTracker.id,
      { on_date: '2026-12-19', drill: 'Cable pulldown', level: 60, tries: 12 },
      '2026-12-19T10:00:00.000Z', 'UTC', 'seed-1'
    );
    await saveEntry(
      pool as unknown as Pool, workspace, owner, owner, savedTracker.id,
      { on_date: '2026-12-19', drill: 'Ribbon pull down tool', level: 32, tries: 15 },
      '2026-12-19T10:15:00.000Z', 'UTC', 'seed-2'
    );

    // 1. Query with spacing variant ("Cable pull down") must find "Cable pulldown"
    let qStep = 0;
    const spacingQuery = await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-fuzzy-1',
      message: 'What level did I do for Cable pull down?',
      generate: async (msgs) => {
        qStep += 1;
        if (qStep === 1) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'table.query',
              input: { table: 'Drills', where: [{ field: 'drill', comparison: 'equals', value: 'Cable pull down' }] }
            }),
            model: 'test'
          };
        }
        const toolMsg = msgs[msgs.length - 1]?.content ?? '';
        expect(toolMsg).toContain('Cable pulldown');
        expect(toolMsg).toContain('"level":"60"');
        return { text: JSON.stringify({ action: 'final', reply: 'Last time you did level 60.', did: ['read'] }), model: 'test' };
      }
    }));
    expect(spacingQuery.reply).toContain('60');

    // 2. Query with phrase variant ("Wire ribbon push down") must find "Ribbon pull down tool" via token overlap
    let qStep2 = 0;
    const phraseQuery = await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-fuzzy-2',
      message: 'What was my last Wire ribbon push down level?',
      generate: async (msgs) => {
        qStep2 += 1;
        if (qStep2 === 1) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'table.query',
              input: { table: 'Drills', where: [{ field: 'drill', comparison: 'equals', value: 'Wire ribbon push down' }] }
            }),
            model: 'test'
          };
        }
        const toolMsg = msgs[msgs.length - 1]?.content ?? '';
        expect(toolMsg).toContain('Ribbon pull down tool');
        expect(toolMsg).toContain('"level":"32"');
        return { text: JSON.stringify({ action: 'final', reply: 'Last time you did level 32.', did: ['read'] }), model: 'test' };
      }
    }));
    expect(phraseQuery.reply).toContain('32');

    // 3. Logging spacing variant "Cable pull down" on a unitless keyed table canonicalizes to existing "Cable pulldown"
    let logStep = 0;
    await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-canon-1',
      message: 'Add Cable pull down level 58 tries 14',
      generate: async () => {
        logStep += 1;
        if (logStep === 1) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'tracker.propose',
              input: { name: 'Drills', values: { drill: 'Cable pull down', level: 58, tries: 14 } }
            }),
            model: 'test'
          };
        }
        return { text: JSON.stringify({ action: 'final', reply: 'Logged Cable pulldown.', did: ['saved'] }), model: 'test' };
      }
    }));
    const latestEntry = pool.entries[pool.entries.length - 1];
    expect(latestEntry?.values.drill).toBe('Cable pulldown');
  });

  it('allows keyless unit-bearing tables in misparsedRowReason and preserves explicitly spoken override numbers during stored scaling', async () => {
    // 1. Keyless table with (on_date, amount, unit) must never treat unit="cup" as an item-name column
    const keylessVolumeFields: TrackerField[] = [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'amount', label: 'Amount', type: 'number', required: true },
      { name: 'unit', label: 'Unit', type: 'text', required: false }
    ];
    expect(
      misparsedRowReason(keylessVolumeFields, 'on_date', 'unit', { on_date: '2026-12-23', amount: 4, unit: 'cup' })
    ).toBeUndefined();

    // 2. Keyed table with stored row ("Notebook", qty=2, unit="count", pages=70, chapters=4):
    // When user explicitly says "Add 2 Notebook pages 110", pages=110 is preserved while chapters=4 still reuses/scales!
    const readingContract: TrackerContract = {
      name: 'Reading log',
      timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'book', label: 'Book', type: 'text', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: false },
        { name: 'unit', label: 'Unit', type: 'text', required: false },
        { name: 'pages', label: 'Pages', type: 'number', required: false },
        { name: 'chapters', label: 'Chapters', type: 'number', required: false }
      ]
    };
    const pool = createMemoryPool();
    const savedTracker = await saveTracker(pool as unknown as Pool, workspace, owner, readingContract);
    await saveEntry(
      pool as unknown as Pool,
      workspace,
      owner,
      owner,
      savedTracker.id,
      { on_date: '2026-12-20', book: 'Notebook', amount: 2, unit: 'count', pages: 70, chapters: 4 },
      '2026-12-20T08:00:00.000Z',
      'UTC',
      'seed-nb-1'
    );

    let step = 0;
    await conversationTurn(makeTurnInput(pool, {
      sessionKey: 'sess-override-1',
      message: 'Add 2 Notebook pages 110',
      generate: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: JSON.stringify({
              action: 'tool',
              tool: 'tracker.propose',
              input: { name: 'Reading log', values: { book: 'Notebook', amount: 2, unit: 'count', pages: 110 } }
            }),
            model: 'test'
          };
        }
        return { text: JSON.stringify({ action: 'final', reply: 'Saved.', did: ['saved'] }), model: 'test' };
      }
    }));

    const saved = pool.entries[pool.entries.length - 1];
    expect(saved?.values.pages).toBe(110);
    expect(saved?.values.chapters).toBe(4);
  });
});
