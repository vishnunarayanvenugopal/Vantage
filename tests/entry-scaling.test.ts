import { describe, expect, it } from 'vitest';
import { isUndoRequest, splitAgreement } from '../apps/health-web/src/assistant-config.js';
import { plainLanguageReply } from '../apps/health-web/src/conversation-runtime.js';
import { misparsedRowReason, scaleDerivedWithQuantity, scaledRowValues, type TrackerField } from '../apps/health-web/src/trackers.js';

/** A table that is not about health or money: a shelf of supplies with a quantity beside a unit. */
const supplies: TrackerField[] = [
  { name: 'on_date', label: 'Date', type: 'date', required: true },
  { name: 'item', label: 'Item', type: 'text', required: true },
  { name: 'qty', label: 'Quantity', type: 'number', required: true },
  { name: 'unit', label: 'Unit', type: 'text', required: true },
  { name: 'cost', label: 'Cost', type: 'number', required: false },
  { name: 'weight_g', label: 'Weight', type: 'number', required: false }
];

/** A table of separate readings, no unit field. */
const readings: TrackerField[] = [
  { name: 'on_date', label: 'Date', type: 'date', required: true },
  { name: 'pages', label: 'Pages', type: 'number', required: true },
  { name: 'minutes', label: 'Minutes', type: 'number', required: false }
];

describe('correcting a quantity', () => {
  const stored = { on_date: '2026-12-03', item: 'paint', qty: 1, unit: 'count', cost: 129, weight_g: 30 };

  it('scales the numbers stored with the quantity when only the quantity changes', () => {
    expect(scaleDerivedWithQuantity(supplies, 'on_date', stored, { qty: 0.5 })).toEqual({ qty: 0.5, cost: 64.5, weight_g: 15 });
  });

  it('keeps a number the person gave themselves', () => {
    expect(scaleDerivedWithQuantity(supplies, 'on_date', stored, { qty: 0.5, cost: 70 })).toEqual({ qty: 0.5, cost: 70, weight_g: 15 });
  });

  it('does not scale when the unit changes', () => {
    const changed = { qty: 2, unit: 'g' };
    expect(scaleDerivedWithQuantity(supplies, 'on_date', stored, changed)).toEqual(changed);
  });

  it('leaves a table with no unit field alone, because its numbers are separate readings', () => {
    const row = { on_date: '2026-12-03', pages: 40, minutes: 50 };
    expect(scaleDerivedWithQuantity(readings, 'on_date', row, { pages: 20 })).toEqual({ pages: 20 });
  });

  it('multiplies every measurement for make it half or double', () => {
    expect(scaledRowValues(supplies, 'on_date', stored, 0.5)).toEqual({ qty: 0.5, cost: 64.5, weight_g: 15 });
    expect(scaledRowValues(readings, 'on_date', { on_date: '2026-12-03', pages: 40, minutes: 50 }, 2)).toEqual({ pages: 80, minutes: 100 });
  });
});

describe('mis-heard rows', () => {
  it('rejects a row whose name is only a unit word', () => {
    expect(misparsedRowReason(supplies, 'on_date', 'item', { item: 'tsp', qty: 1, unit: 'count' })).toMatch(/unit/);
  });

  it('rejects a unit that is a whole phrase or has a number', () => {
    expect(misparsedRowReason(supplies, 'on_date', 'item', { item: 'glue', qty: 1, unit: 'tsp pot of paint' })).toMatch(/single unit/);
    expect(misparsedRowReason(supplies, 'on_date', 'item', { item: 'glue', qty: 1, unit: '3 pots' })).toMatch(/single unit/);
  });

  it('accepts a normal row and a name that is also a count word', () => {
    expect(misparsedRowReason(supplies, 'on_date', 'item', { item: 'paint', qty: 2, unit: 'tbsp' })).toBeUndefined();
    expect(misparsedRowReason(supplies, 'on_date', 'item', { item: 'egg', qty: 2, unit: 'count' })).toBeUndefined();
  });
});

describe('natural words', () => {
  it('reads casual agreement as yes, including a trailing request', () => {
    for (const phrase of ['yes', 'yeah', 'log it', 'do it', 'go ahead', 'save it', 'sounds good']) {
      expect(splitAgreement(phrase)).toEqual({ rest: '' });
    }
    expect(splitAgreement('log it without further approval do it')).toEqual({ rest: '' });
    expect(splitAgreement('log 20 pages')).toBeUndefined();
  });

  it('reads undo as a request only when the whole message is one', () => {
    expect(isUndoRequest('undo')).toBe(true);
    expect(isUndoRequest('Undo that.')).toBe(true);
    expect(isUndoRequest('take that back')).toBe(true);
    expect(isUndoRequest('undo the last chapter notes please')).toBe(false);
  });

  it('replaces internal staging jargon with plain everyday language', () => {
    const samples = [
      "I've staged that change to half. Shall I save it?",
      'Nothing was staged.',
      'Your update is staged for confirmation.'
    ];
    for (const sample of samples) {
      const cleaned = plainLanguageReply(sample);
      expect(cleaned).not.toMatch(/\bstag(?:ed|ing)\b/i);
    }
    expect(plainLanguageReply("I've staged that change to half. Shall I save it?")).toBe(
      'Ready to save that change to half. Shall I save it?'
    );
    expect(plainLanguageReply('Nothing was staged.')).toBe('Nothing changed yet.');
    expect(plainLanguageReply('Your update is staged for confirmation.')).toBe(
      'Your update is ready — just say yes to save.'
    );
  });
});
