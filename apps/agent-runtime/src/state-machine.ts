import { JOB_STATES, type JobStatus } from './contracts.js';
import { isActor } from './envelope.js';

// Executable transition authority. The table is the authority for ordinary
// stages. REVIEW_READY is deliberately not reachable through this generic
// transition function: it requires the dedicated evidence finalizer in
// finalize.ts. The boolean evidenceValid option has been removed.

export interface Transition {
  from: JobStatus;
  to: JobStatus;
  actors: readonly string[];
}

export const TERMINAL_STATES: readonly JobStatus[] = [
  'REVIEW_READY',
  'CLARIFY',
  'NEEDS_REVIEW',
  'FAILED',
  'CANCELLED'
];

export const TRANSITIONS: readonly Transition[] = [
  { from: 'RECEIVED', to: 'QUEUED', actors: ['request'] },
  { from: 'RECEIVED', to: 'CLARIFY', actors: ['request'] },
  { from: 'RECEIVED', to: 'NEEDS_REVIEW', actors: ['request'] },
  { from: 'QUEUED', to: 'PLANNING', actors: ['planner'] },
  { from: 'QUEUED', to: 'CANCELLED', actors: ['planner', 'recovery'] },
  { from: 'PLANNING', to: 'BUILDING', actors: ['planner'] },
  { from: 'PLANNING', to: 'CLARIFY', actors: ['planner'] },
  { from: 'PLANNING', to: 'FAILED', actors: ['planner', 'recovery'] },
  { from: 'PLANNING', to: 'CANCELLED', actors: ['planner', 'recovery'] },
  { from: 'BUILDING', to: 'VERIFYING', actors: ['builder'] },
  { from: 'BUILDING', to: 'FAILED', actors: ['builder', 'recovery'] },
  { from: 'BUILDING', to: 'CANCELLED', actors: ['builder', 'recovery'] },
  { from: 'VERIFYING', to: 'REVIEW_READY', actors: ['finalizer'] },
  { from: 'VERIFYING', to: 'FAILED', actors: ['verifier', 'recovery'] },
  { from: 'VERIFYING', to: 'CANCELLED', actors: ['verifier', 'recovery'] }
];

export interface TransitionResult {
  ok: boolean;
  reason?: string;
}

export function isJobStatus(value: string): value is JobStatus {
  return (JOB_STATES as readonly string[]).includes(value);
}

export function isTerminal(state: JobStatus): boolean {
  return TERMINAL_STATES.includes(state);
}

export function nextStates(from: JobStatus): JobStatus[] {
  return TRANSITIONS.filter((transition) => transition.from === from).map((transition) => transition.to);
}

export function authorizeTransition(
  from: string,
  to: string,
  actor: string
): TransitionResult {
  if (!isJobStatus(from)) return { ok: false, reason: `unknown source state: ${from}` };
  if (!isJobStatus(to)) return { ok: false, reason: `unknown target state: ${to}` };
  if (!isActor(actor)) return { ok: false, reason: `unknown actor: ${actor}` };
  if (isTerminal(from)) return { ok: false, reason: `terminal state cannot transition: ${from}` };
  if (to === 'REVIEW_READY') {
    return {
      ok: false,
      reason: 'REVIEW_READY requires the dedicated finalizer, not a generic transition'
    };
  }
  const transition = TRANSITIONS.find((candidate) => candidate.from === from && candidate.to === to);
  if (!transition) return { ok: false, reason: `no transition from ${from} to ${to}` };
  if (!transition.actors.includes(actor)) {
    return { ok: false, reason: `actor ${actor} not authorized for ${from} -> ${to}` };
  }
  return { ok: true };
}

export function assertTransition(from: string, to: string, actor: string): void {
  const result = authorizeTransition(from, to, actor);
  if (!result.ok) throw new Error(result.reason ?? 'unauthorized transition');
}
