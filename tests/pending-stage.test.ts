import { describe, expect, it } from 'vitest';
import type { Pending } from '../apps/health-web/src/conversation-pending.js';
import { pendingKey, pendingTable, saveOrder, stageDecision, type WaitingRow } from '../apps/health-web/src/pending-stage.js';

const rows = (name: string, id: string): Pending => ({ kind: 'tracker-batch', trackerId: id, name, entries: [] });
const column = (name: string): Pending => ({ kind: 'tracker-revise', name, remove: 'notes' });
const create = (name: string): Pending => ({ kind: 'tracker-create', contract: { name, timeField: 'on_date', fields: [] } });
const setup = (table: string): Pending => ({ kind: 'table-setup', table, goals: [], dropGoals: [], preview: { text: '', count: 0, examples: [] } });
const record: Pending = { kind: 'record-add', name: 'n', value: 1, note: '' };
const profile: Pending = { kind: 'profile-value', name: 'n', value: 1 };
const waiting = (pending: Pending): WaitingRow => ({ pending, tableKey: pendingKey(pending) });

describe('which changes may wait together', () => {
  it('gives rows the key of their table and other changes the key of the table name', () => {
    expect(pendingKey(rows('Shelf log', 'abc'))).toBe('rows:abc');
    expect(pendingKey(column('Shelf Log'))).toBe('table:shelf log');
    expect(pendingKey(record)).toBe('workspace');
    expect(pendingTable(create('Garden'))).toBe('garden');
    expect(pendingTable(profile)).toBeUndefined();
  });

  it('lets changes to different tables wait side by side', () => {
    expect(stageDecision([waiting(create('Garden'))], rows('Shelf log', 'abc'))).toEqual({ allowed: true, replaces: [] });
    expect(stageDecision([waiting(column('Garden'))], setup('Shelf log'))).toEqual({ allowed: true, replaces: [] });
  });

  it('lets new rows wait next to another change to the same table', () => {
    expect(stageDecision([waiting(column('Shelf log'))], rows('Shelf log', 'abc'))).toEqual({ allowed: true, replaces: [] });
    expect(stageDecision([waiting(rows('Shelf log', 'abc'))], column('Shelf log'))).toEqual({ allowed: true, replaces: [] });
  });

  it('refuses a second, different change to the same table and says which one is waiting', () => {
    const decision = stageDecision([waiting(column('Shelf log'))], setup('shelf LOG'));
    expect(decision.allowed).toBe(false);
    expect(decision).toMatchObject({ waiting: expect.stringMatching(/already waiting \(tracker-revise\).*It was kept/) });
  });

  it('lets the same kind of change to the same table replace the one that is waiting', () => {
    expect(stageDecision([waiting(setup('Shelf log'))], setup('Shelf log'))).toEqual({ allowed: true, replaces: [] });
    const old: WaitingRow = { pending: setup('Shelf log'), tableKey: 'workspace' };
    expect(stageDecision([old], setup('Shelf log'))).toEqual({ allowed: true, replaces: ['workspace'] });
  });

  it('keeps one place for changes that belong to no table', () => {
    expect(stageDecision([waiting(record)], profile).allowed).toBe(false);
    expect(stageDecision([waiting(record)], record)).toEqual({ allowed: true, replaces: [] });
    expect(stageDecision([waiting(rows('Shelf log', 'abc'))], profile)).toEqual({ allowed: true, replaces: [] });
  });

  it('saves changes to a table before new rows', () => {
    const order = saveOrder([waiting(rows('A', '1')), waiting(column('A')), waiting(rows('B', '2')), waiting(create('C'))]);
    expect(order.map(row => row.pending.kind)).toEqual(['tracker-create', 'tracker-revise', 'tracker-batch', 'tracker-batch']);
  });
});
