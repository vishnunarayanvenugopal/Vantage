import { randomUUID } from 'node:crypto';
import type { ActorKind, AgentProfile, Capability, DoneCriterion, LoopState, Work } from '@life-os/voyage-contracts';
import { verifyAuditChain } from './audit-chain.js';
import type { CriterionResult } from './state-machine.js';
import { VoyageError, type AgentRecord, type VoyageStore } from './voyage-store.js';

/**
 * A scripted run of one work through the real rules: the store's access check, escalation, state machine
 * and audit chain. Nothing here calls a model, a network or the file system directly. Every change goes
 * through the same store methods the HTTP routes use.
 *
 * The script: the first write is refused, a person approves one use, the first check fails and the work is
 * kicked back, the re-run reads only, the second check passes, a reviewer approves, and the work is achieved.
 * Work states move only along the table in state-machine.ts. Kick-back comes after the approved write, not
 * straight from the escalation, because the table does not allow that move.
 */

export interface SimStep {
  step: number;
  state: LoopState;
  actor: ActorKind;
  action: string;
  detail: string;
}

export interface SimResult {
  workId: string;
  finalState: LoopState;
  auditValid: boolean;
  trace: SimStep[];
}

/** The verdict a reviewer gives in this scenario. A structured criterion passes when its expected value matches. */
const REVIEW_VERDICT = 'approved';
/** Where the runner writes. The project pool limits writes to this folder. */
const DRAFT_PATH = 'sandbox/draft.md';

type MetricCriterion = Extract<DoneCriterion, { kind: 'metric_threshold' }>;

export function runSimulatedWorkScenario(store: VoyageStore): SimResult {
  const data = store.snapshot();
  const project = data.projects[0];
  if (!project) throw new VoyageError(409, 'there is no project to run in');
  const template = data.works.find(work => work.projectId === project.id && work.criteria.length > 0);
  if (!template) throw new VoyageError(409, 'there is no work with done criteria to run');
  const unsupported = template.criteria.filter(criterion => criterion.kind !== 'metric_threshold' && criterion.kind !== 'structured_verdict');
  if (unsupported.length > 0) throw new VoyageError(409, 'the simulated runner scores metric and verdict criteria only');

  const capabilityById = new Map<string, Capability>(data.capabilities.map(cap => [cap.id, cap]));
  const holds = (agent: AgentRecord | AgentProfile, risk: Capability['risk']) =>
    agent.capabilityIds.some(id => {
      const cap = capabilityById.get(id);
      return cap !== undefined && cap.enabled && cap.risk === risk;
    });
  const runner = data.agents.find(
    (agent): agent is AgentRecord =>
      agent.projectId === project.id && agent.enabled && agent.actor === 'runner' && agent.sandboxMode === 'read_write' && holds(agent, 'write') && holds(agent, 'read')
  );
  if (!runner) throw new VoyageError(409, 'there is no switched-on read-write runner with a read and a write capability');
  const writeCap = runner.capabilityIds.map(id => capabilityById.get(id)).find(cap => cap?.enabled && cap.risk === 'write')!;
  const readCap = runner.capabilityIds.map(id => capabilityById.get(id)).find(cap => cap?.enabled && cap.risk === 'read')!;

  const trace: SimStep[] = [];
  const record = (state: LoopState, actor: ActorKind, action: string, detail: string) => {
    trace.push({ step: trace.length + 1, state, actor, action, detail });
  };

  const workId = `work-sim-${randomUUID().slice(0, 8)}`;
  store.insertWork({
    ...template,
    id: workId,
    title: `${template.title} (simulated run)`,
    state: 'QUEUED',
    loopCount: 0,
    createdAt: store.now().toISOString()
  } satisfies Work);
  record('QUEUED', 'human', 'work queued', template.title);

  const moveTo = (to: LoopState, actor: ActorKind, reason: string) => {
    const work = store.transitionWork(workId, to, actor, reason);
    record(work.state, actor, `moved to ${to}`, reason);
    return work;
  };

  moveTo('RUNNING', 'orchestrator', 'simulated run starts');

  // 1. An ungranted write is refused, and the runner asks for a person's decision.
  const refused = store.checkAccess({ agentId: runner.id, capabilityId: writeCap.id, access: 'write', path: DRAFT_PATH });
  record('RUNNING', 'runner', 'write refused', refused.reason);
  if (refused.allowed || !refused.needsGrant) throw new VoyageError(409, 'the scenario expected the ungranted write to be refused');
  const escalation = store.openEscalation({
    workId,
    agentId: runner.id,
    capabilityId: writeCap.id,
    reason: 'the runner needs a one-time write to save its draft',
    raisedBy: 'runner'
  });
  record('NEEDS_ESCALATION', 'runner', 'escalation raised', escalation.id);

  // 2. A person approves one use. The work resumes.
  const decided = store.resolveEscalation(escalation.id, 'approve_once');
  record(decided.work.state, 'human', 'approved one use', escalation.id);
  const written = store.checkAccess({ agentId: runner.id, capabilityId: writeCap.id, access: 'write', path: DRAFT_PATH });
  if (!written.allowed) throw new VoyageError(409, `the approved write was refused: ${written.reason}`);
  record('RUNNING', 'runner', 'draft written under the one-use grant', written.reason);
  moveTo('VERIFYING', 'runner', 'draft is ready to check');

  // 3. The first check fails, so the work is kicked back and re-run as a read-only pass.
  const firstChecks = measure(template.criteria, 1);
  const failing = firstChecks.filter(result => !result.passed).map(result => result.criterionId);
  if (failing.length > 0) {
    moveTo('KICKED_BACK', 'verifier', `checks failed: ${failing.join(', ')}`);
    moveTo('RUNNING', 'orchestrator', 'kicked back: re-run reads only');
    const read = store.checkAccess({ agentId: runner.id, capabilityId: readCap.id, access: 'read', path: DRAFT_PATH });
    record('RUNNING', 'runner', 'read during re-run', read.reason);
    moveTo('VERIFYING', 'runner', 're-run is ready to check');
  }

  // 4. The second check passes, and a reviewer approves the structured verdict.
  const secondChecks = measure(template.criteria, 2);
  const secondFailing = secondChecks.filter(result => !result.passed);
  if (secondFailing.length > 0) throw new VoyageError(409, `checks still failing: ${secondFailing.map(result => result.criterionId).join(', ')}`);
  moveTo('REVIEWING', 'verifier', 'checks pass; a reviewer must approve');
  record('REVIEWING', 'reviewer', 'verdict given', `${REVIEW_VERDICT}`);

  const results: CriterionResult[] = template.criteria.map(criterion => {
    if (criterion.kind === 'metric_threshold') {
      return { criterionId: criterion.id, passed: compare(observe(criterion, 2), criterion) };
    }
    return { criterionId: criterion.id, passed: criterion.kind === 'structured_verdict' && REVIEW_VERDICT === criterion.expected };
  });
  const achieved = store.finalizeWork(workId, results);
  record(achieved.state, 'finalizer', 'achieved', `${results.length} done criteria passed`);

  return {
    workId,
    finalState: achieved.state,
    auditValid: verifyAuditChain(store.snapshot().audit).ok,
    trace
  };
}

/** Scores every metric criterion for one attempt. Attempt 1 is scripted to miss the target; attempt 2 hits it. */
function measure(criteria: DoneCriterion[], attempt: number): CriterionResult[] {
  return criteria.flatMap(criterion => {
    if (criterion.kind !== 'metric_threshold') return [];
    return [{ criterionId: criterion.id, passed: compare(observe(criterion, attempt), criterion) }];
  });
}

/** The value a check reports. On the first attempt it sits just outside the target, on the second exactly on it. */
function observe(criterion: MetricCriterion, attempt: number): number {
  const passing = attempt > 1;
  if (criterion.comparator === '>=') return passing ? criterion.target : criterion.target - 1;
  return passing ? criterion.target : criterion.target + 1;
}

function compare(value: number, criterion: MetricCriterion): boolean {
  switch (criterion.comparator) {
    case '>=':
      return value >= criterion.target;
    case '<=':
      return value <= criterion.target;
    case '==':
      return value === criterion.target;
  }
}
