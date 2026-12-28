import type { ActorKind, LoopState, Work } from '@life-os/voyage-contracts';

/**
 * Work state machine. Pure. Every move is in the table below; anything not listed is refused.
 * ACHIEVED is never a target of transitionWork. It is reached only through finalizeAchieved,
 * and only when every done criterion has a passing result.
 */

export interface TransitionRecord {
  from: LoopState;
  to: LoopState;
  actor: ActorKind;
  reason: string;
}

export type TransitionResult = { ok: true; work: Work; transition: TransitionRecord } | { ok: false; reason: string };

interface Rule {
  actors: readonly ActorKind[];
  /** Returns a refusal reason, or undefined when the move may go ahead. */
  guard?: (work: Work) => string | undefined;
  /** Applied to the returned work. Only the kick-back re-run changes it. */
  effect?: (work: Work) => Work;
}

const loopsLeft = (work: Work): string | undefined =>
  work.loopCount < work.loopPolicy.maxLoops ? undefined : 'the loop limit for this work is reached';

const countRerun = (work: Work): Work => ({ ...work, loopCount: work.loopCount + 1 });

const TABLE: Record<LoopState, Partial<Record<LoopState, Rule>>> = {
  QUEUED: {
    RUNNING: { actors: ['orchestrator'] },
    HALTED: { actors: ['human', 'orchestrator'] }
  },
  RUNNING: {
    VERIFYING: { actors: ['runner'] },
    NEEDS_ESCALATION: { actors: ['runner', 'orchestrator'] },
    HALTED: { actors: ['human', 'orchestrator'] }
  },
  VERIFYING: {
    REVIEWING: {
      actors: ['verifier'],
      guard: work => work.loopPolicy.requireReviewerApproval ? undefined : 'this work does not require reviewer approval'
    },
    KICKED_BACK: {
      actors: ['verifier'],
      guard: work => work.loopPolicy.kickOnFailure ? undefined : 'kick-back is off for this work; escalate instead'
    },
    NEEDS_ESCALATION: { actors: ['verifier', 'orchestrator'] },
    HALTED: { actors: ['human', 'orchestrator'] }
  },
  REVIEWING: {
    KICKED_BACK: { actors: ['reviewer'] },
    NEEDS_ESCALATION: { actors: ['reviewer', 'orchestrator'] },
    HALTED: { actors: ['human', 'orchestrator'] }
  },
  KICKED_BACK: {
    RUNNING: { actors: ['orchestrator'], guard: loopsLeft, effect: countRerun },
    NEEDS_ESCALATION: { actors: ['orchestrator'] },
    HALTED: { actors: ['human', 'orchestrator'] }
  },
  NEEDS_ESCALATION: {
    RUNNING: { actors: ['human'] },
    HALTED: { actors: ['human'] }
  },
  HALTED: {},
  ACHIEVED: {}
};

export function transitionWork(work: Work, nextState: LoopState, actor: ActorKind, reason: string): TransitionResult {
  if (reason.trim().length === 0) return { ok: false, reason: 'a reason is required for every transition' };
  if (nextState === 'ACHIEVED') {
    return { ok: false, reason: 'ACHIEVED is reached only through finalizeAchieved' };
  }
  if (nextState === work.state) return { ok: false, reason: `work is already ${work.state}` };

  const rule = TABLE[work.state][nextState];
  if (!rule) return { ok: false, reason: `transition ${work.state} to ${nextState} is not allowed` };
  if (!rule.actors.includes(actor)) {
    return { ok: false, reason: `actor ${actor} may not move work from ${work.state} to ${nextState}` };
  }
  const refusal = rule.guard?.(work);
  if (refusal) return { ok: false, reason: refusal };

  const moved = rule.effect ? rule.effect(work) : work;
  return {
    ok: true,
    work: { ...moved, state: nextState },
    transition: { from: work.state, to: nextState, actor, reason }
  };
}

export interface CriterionResult {
  criterionId: string;
  passed: boolean;
}

/**
 * The only route to ACHIEVED. Refuses unless the work has at least one done criterion, every criterion
 * has exactly one result, and every result passed. When reviewer approval is required, the work must be
 * in REVIEWING; a reviewer's rejection moves it to KICKED_BACK instead, so it cannot be finalized from there.
 */
export function finalizeAchieved(work: Work, criteriaResults: CriterionResult[]): TransitionResult {
  if (work.criteria.length === 0) return { ok: false, reason: 'work has no done criteria, so it cannot be achieved' };
  if (work.state !== 'VERIFYING' && work.state !== 'REVIEWING') {
    return { ok: false, reason: `work in ${work.state} cannot be finalized` };
  }
  if (work.state === 'VERIFYING' && work.loopPolicy.requireReviewerApproval) {
    return { ok: false, reason: 'reviewer approval is required before this work can be finalized' };
  }

  const known = new Set(work.criteria.map(criterion => criterion.id));
  const resultFor = new Map<string, boolean>();
  for (const result of criteriaResults) {
    if (!known.has(result.criterionId)) return { ok: false, reason: `result for unknown criterion ${result.criterionId}` };
    if (resultFor.has(result.criterionId)) return { ok: false, reason: `criterion ${result.criterionId} has two results` };
    resultFor.set(result.criterionId, result.passed);
  }
  for (const id of known) {
    if (!resultFor.has(id)) return { ok: false, reason: `criterion ${id} has no result` };
    if (resultFor.get(id) !== true) return { ok: false, reason: `criterion ${id} did not pass` };
  }

  const from = work.state;
  return {
    ok: true,
    work: { ...work, state: 'ACHIEVED' },
    transition: {
      from,
      to: 'ACHIEVED',
      actor: 'finalizer',
      reason: `all ${known.size} done criteria passed`
    }
  };
}
