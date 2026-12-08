import { describe, expect, it } from 'vitest';
import { claimInstruction, claimMismatches, replyClaimsStoredRow, traceFacts, traceSentence, unknownToolUnanswered, withChartShape, type ClaimTrace } from '../apps/health-web/src/turn-claim.js';

const read: ClaimTrace = { name: 'table.query', ok: true, effect: 'read', table: 'Shelf log' };
const staged: ClaimTrace = { name: 'tracker.propose', ok: true, effect: 'staged', table: 'Shelf log' };
const saved: ClaimTrace = { name: 'change.confirm', ok: true, effect: 'saved' };

describe('the claim of a final action against the tool trace', () => {
  it('accepts a final action that makes no claim', () => {
    expect(claimMismatches({}, [])).toEqual([]);
    expect(claimMismatches({ did: ['none'] }, [read, staged])).toEqual([]);
  });

  it('accepts each claim the trace backs', () => {
    expect(claimMismatches({ did: ['read'], tables: ['shelf LOG'] }, [read])).toEqual([]);
    expect(claimMismatches({ did: ['staged'] }, [staged])).toEqual([]);
    expect(claimMismatches({ did: ['read', 'saved'] }, [read, saved])).toEqual([]);
  });

  it('names a read, a staged change or a save that no tool did', () => {
    expect(claimMismatches({ did: ['read'] }, []).map(item => item.action)).toEqual(['read']);
    expect(claimMismatches({ did: ['staged'] }, [read]).map(item => item.action)).toEqual(['staged']);
    expect(claimMismatches({ did: ['saved'] }, [staged]).map(item => item.action)).toEqual(['saved']);
    expect(claimInstruction(claimMismatches({ did: ['saved'] }, [staged]))).toMatch(/says "saved", but nothing was saved/);
  });

  it('does not count a call that failed', () => {
    expect(claimMismatches({ did: ['read'] }, [{ ...read, ok: false }]).map(item => item.action)).toEqual(['read']);
    expect(traceFacts([{ ...staged, ok: false }]).staged).toBe(false);
  });

  it('names a table that was claimed but not read', () => {
    const found = claimMismatches({ did: ['read'], tables: ['Garden'] }, [read]);
    expect(found).toHaveLength(1);
    expect(found[0]?.reason).toMatch(/Garden was read, but the read tools of this turn read shelf log/);
  });

  it('notices a reply that says a row is already stored', () => {
    expect(replyClaimsStoredRow('You already logged that at 2 earlier today.')).toBe(true);
    expect(replyClaimsStoredRow("I don't want to add a duplicate.")).toBe(true);
    expect(replyClaimsStoredRow('Saved on the table. Undo removes this.')).toBe(false);
  });

  it('says in plain sentences what the tools did', () => {
    expect(traceSentence([])).toBe('Nothing was read, staged or saved in this turn. Ask me again and I will do it.');
    expect(traceSentence([read])).toBe('I read Shelf log. Nothing was saved.');
    expect(traceSentence([staged])).toBe('A change is waiting for your yes. It is not saved yet.');
    expect(traceSentence([saved])).toBe('A change was saved.');
  });

  it('lists the tables of the trace once, for the chat summary', () => {
    expect(traceFacts([read, staged, { name: 'table.query', effect: 'read', table: 'Garden' }]).tables).toEqual(['Shelf log', 'Garden']);
  });
});

describe('a name that is not a tool', () => {
  const unknown: ClaimTrace = { name: 'anything.at.all', ok: false, unknown: true };

  it('is unanswered whatever the name was, until a real tool succeeds after it', () => {
    expect(unknownToolUnanswered([])).toBe(false);
    expect(unknownToolUnanswered([unknown])).toBe(true);
    expect(unknownToolUnanswered([read, unknown])).toBe(true);
    expect(unknownToolUnanswered([unknown, { ...staged, ok: false }])).toBe(true);
    expect(unknownToolUnanswered([unknown, staged])).toBe(false);
  });
});

describe('the chart shape a final action asks for', () => {
  const page = { title: 'x', components: [{ lego: 'ui.line-chart@1' }, { lego: 'ui.table@1' }] };

  it('swaps a line for bars and leaves the page it was given alone', () => {
    const next = withChartShape(page, 'bar');
    expect(next?.components.map(item => item.lego)).toEqual(['ui.bar-chart@1', 'ui.table@1']);
    expect(page.components[0]?.lego).toBe('ui.line-chart@1');
  });

  it('changes nothing when no shape is asked for or the page already has it', () => {
    expect(withChartShape(page, undefined)).toBeUndefined();
    expect(withChartShape(page, 'line')).toBeUndefined();
  });
});
