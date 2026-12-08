import { describe, expect, it } from 'vitest';
import { callsForThisStep } from '../apps/health-web/src/conversation-runtime.js';

const add = (tool: string) => ({ tool });

describe('row adds in one turn', () => {
  it('keeps a mixed step at the short limit', () => {
    const calls = ['table.query', 'page.show', 'web.lookup', 'web.read', 'formula.run'].map(add);
    const step = callsForThisStep(calls, 4);
    expect(step.run.map(call => call.tool)).toEqual(['table.query', 'page.show', 'web.lookup', 'web.read']);
    expect(step.held.map(call => call.tool)).toEqual(['formula.run']);
  });

  it('accepts twelve row adds on any table name', () => {
    const calls = Array.from({ length: 12 }, () => add('tracker.propose'));
    const step = callsForThisStep(calls, 4);
    expect(step.run).toHaveLength(12);
    expect(step.held).toHaveLength(0);
  });

  it('accepts forty row adds on any table name', () => {
    const calls = Array.from({ length: 40 }, () => add('tracker.propose'));
    const step = callsForThisStep(calls, 4);
    expect(step.run).toHaveLength(40);
    expect(step.held).toHaveLength(0);
  });

  it('treats entry.propose and record.add as the same row-add step', () => {
    const calls = [add('entry.propose'), add('tracker.propose'), add('record.add'), add('tracker.propose'), add('entry.propose')];
    const step = callsForThisStep(calls, 4);
    expect(step.run).toHaveLength(5);
    expect(step.held).toHaveLength(0);
  });

  it('holds row adds past forty', () => {
    const calls = Array.from({ length: 41 }, () => add('tracker.propose'));
    const step = callsForThisStep(calls, 4);
    expect(step.run).toHaveLength(40);
    expect(step.held).toHaveLength(1);
  });

  it('does not raise the limit when a row add is mixed with another tool', () => {
    const calls = [add('tracker.propose'), add('tracker.propose'), add('tracker.propose'), add('tracker.propose'), add('table.query')];
    const step = callsForThisStep(calls, 4);
    expect(step.run).toHaveLength(4);
    expect(step.held.map(call => call.tool)).toEqual(['table.query']);
  });
});
