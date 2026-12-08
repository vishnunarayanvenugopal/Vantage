import { describe, expect, it } from 'vitest';
import {
  TERMINAL_STATES,
  TRANSITIONS,
  authorizeTransition,
  nextStates
} from '../../apps/agent-runtime/src/state-machine.js';

describe('AR1A state machine', () => {
  it('allows the ordinary forward path', () => {
    expect(authorizeTransition('QUEUED', 'PLANNING', 'planner').ok).toBe(true);
    expect(authorizeTransition('PLANNING', 'BUILDING', 'planner').ok).toBe(true);
    expect(authorizeTransition('BUILDING', 'VERIFYING', 'builder').ok).toBe(true);
  });

  it('rejects a generic VERIFYING -> REVIEW_READY transition', () => {
    const result = authorizeTransition('VERIFYING', 'REVIEW_READY', 'verifier');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/dedicated finalizer/i);
  });

  it('rejects unknown actors, unknown states and skipped stages', () => {
    expect(authorizeTransition('QUEUED', 'PLANNING', 'robot').ok).toBe(false);
    expect(authorizeTransition('QUEUED', 'NOPE', 'planner').ok).toBe(false);
    expect(authorizeTransition('QUEUED', 'VERIFYING', 'planner').ok).toBe(false);
  });

  it('rejects transitions from terminal states', () => {
    for (const terminal of TERMINAL_STATES) {
      expect(authorizeTransition(terminal, 'PLANNING', 'planner').ok).toBe(false);
    }
  });

  it('lists the next stages for each state', () => {
    expect(nextStates('RECEIVED')).toContain('QUEUED');
    expect(nextStates('BUILDING')).toContain('VERIFYING');
    expect(nextStates('REVIEW_READY')).toEqual([]);
  });

  it('declares REVIEW_READY as a terminal state', () => {
    expect(TERMINAL_STATES).toContain('REVIEW_READY');
    expect(TRANSITIONS.some((transition) => transition.to === 'REVIEW_READY')).toBe(true);
  });
});
