import { describe, expect, it } from 'vitest';
import {
  AuditEvent,
  Capability,
  CapabilityPool,
  CapabilityToolSchema,
  Constraint,
  DoneCriterion,
  LoopState,
  SandboxGrant,
  Work,
  type ActorKind,
  type Capability as CapabilityT,
  type CapabilityPool as PoolT,
  type LoopPolicy,
  type Work as WorkT
} from '@life-os/voyage-contracts';
import { authorize, compileGrant } from '../apps/voyage/src/policy-compiler.js';
import { finalizeAchieved, transitionWork } from '../apps/voyage/src/state-machine.js';
import { GENESIS_HASH, appendAudit, canonicalJson, hashBody, verifyAuditChain } from '../apps/voyage/src/audit-chain.js';

/** Fixtures use a table that is not about health or money, per governance rule 11. */
const ISSUED = '2026-12-28T09:00:00.000Z';
const issued = new Date(ISSUED);
const at = (seconds: number) => new Date(issued.getTime() + seconds * 1000);

function cap(id: string, risk: CapabilityT['risk'], overrides: Partial<CapabilityT> = {}): CapabilityT {
  return {
    id,
    version: '1.0.0',
    name: id,
    kind: 'builtin_tool',
    risk,
    description: `${id} capability`,
    enabled: true,
    status: 'online',
    secretKeys: [],
    config: {},
    ...overrides
  };
}

function pool(id: string, scope: PoolT['scope'], entries: Array<[string, Parameters<typeof Constraint.parse>[0]]>): PoolT {
  return { id, scope, entries: entries.map(([capabilityId, ceiling]) => ({ capabilityId, ceiling: Constraint.parse(ceiling) })) };
}

const reader = cap('reader.files', 'read');
const writer = cap('writer.files', 'write');
const mailer = cap('sender.mail', 'external');
const wiper = cap('wiper.disk', 'destructive');

function compile(overrides: {
  teamPool?: PoolT;
  projectPool?: PoolT;
  requested?: Array<{ capability: CapabilityT; constraint?: Parameters<typeof Constraint.parse>[0] }>;
  sandboxMode?: 'read_only' | 'read_write';
}) {
  const everything = pool('team-all', 'team', [['reader.files', {}], ['writer.files', {}], ['sender.mail', {}], ['wiper.disk', {}]]);
  return compileGrant({
    grantId: 'grant-1',
    workId: 'work-1',
    teamPool: overrides.teamPool ?? everything,
    projectPool: overrides.projectPool ?? everything,
    requestedEntries: (overrides.requested ?? [{ capability: reader }]).map(item => ({
      capability: item.capability,
      ...(item.constraint !== undefined ? { constraint: Constraint.parse(item.constraint) } : {})
    })),
    sandboxMode: overrides.sandboxMode ?? 'read_write',
    issuedAt: ISSUED
  });
}

function grantOrThrow(result: ReturnType<typeof compileGrant>) {
  if (!result.ok) throw new Error(`expected a grant, got: ${result.reason}`);
  return result.grant;
}

describe('contract schemas', () => {
  it('accepts a complete capability and refuses an unknown key', () => {
    expect(Capability.safeParse(cap('reader.files', 'read')).success).toBe(true);
    expect(Capability.safeParse({ ...cap('reader.files', 'read'), surprise: true }).success).toBe(false);
  });

  it('accepts only the five capability kinds, four risks and three statuses', () => {
    expect(Capability.safeParse({ ...cap('a', 'read'), kind: 'remote_shell' }).success).toBe(false);
    expect(Capability.safeParse({ ...cap('a', 'read'), risk: 'maybe' }).success).toBe(false);
    expect(Capability.safeParse({ ...cap('a', 'read'), status: 'sleeping' }).success).toBe(false);
    for (const kind of ['builtin_tool', 'mcp_server', 'mcp_tool', 'command', 'local_daemon']) {
      expect(Capability.safeParse({ ...cap('a', 'read'), kind }).success).toBe(true);
    }
  });

  it('takes a capability\'s tools as data: a name, a method, a route, an access and an optional scope argument', () => {
    const tool = { name: 'repo.status', method: 'GET', route: '/status', access: 'read' };
    expect(Capability.safeParse({ ...cap('reader.files', 'read'), tools: [tool, { ...tool, name: 'repo.commit', method: 'POST', access: 'write', scopeArg: 'branch' }] }).success).toBe(true);
    expect(CapabilityToolSchema.safeParse({ ...tool, method: 'TRACE' }).success).toBe(false);
    expect(CapabilityToolSchema.safeParse({ ...tool, access: 'admin' }).success).toBe(false);
    expect(CapabilityToolSchema.safeParse({ ...tool, handler: 'x' }).success).toBe(false);
    expect(CapabilityToolSchema.safeParse({ ...tool, name: '' }).success).toBe(false);
  });

  it('refuses an unknown key in a constraint', () => {
    expect(Constraint.safeParse({ maxUses: 2, bogus: 1 }).success).toBe(false);
    expect(Constraint.safeParse({ maxUses: -1 }).success).toBe(false);
  });

  it('accepts each done-criterion kind and refuses an unknown one', () => {
    const samples = [
      { id: 'c1', kind: 'command_exit', command: 'run-check', expectExit: 0 },
      { id: 'c2', kind: 'structured_verdict', verdictKey: 'outcome', expected: 'pass' },
      { id: 'c3', kind: 'metric_threshold', metric: 'rows', comparator: '>=', target: 3 },
      { id: 'c4', kind: 'diff_scope', allowPaths: ['src/'] },
      { id: 'c5', kind: 'artifact_exists', path: 'out/report.txt' }
    ];
    for (const sample of samples) expect(DoneCriterion.safeParse(sample).success).toBe(true);
    expect(DoneCriterion.safeParse({ id: 'c6', kind: 'vibes' }).success).toBe(false);
    expect(DoneCriterion.safeParse({ id: 'c7', kind: 'metric_threshold', metric: 'rows', comparator: '!=', target: 3 }).success).toBe(false);
  });

  it('lists exactly the eight loop states', () => {
    expect(LoopState.options).toEqual(['QUEUED', 'RUNNING', 'VERIFYING', 'REVIEWING', 'NEEDS_ESCALATION', 'KICKED_BACK', 'ACHIEVED', 'HALTED']);
  });

  it('refuses a work whose state is not a loop state', () => {
    const work = {
      id: 'w', projectId: 'p', title: 't', state: 'DONE', loopPolicy: { maxLoops: 1, kickOnFailure: true, requireReviewerApproval: false },
      loopCount: 0, criteria: [], steps: [], createdAt: ISSUED
    };
    expect(Work.safeParse(work).success).toBe(false);
  });

  it('keeps a pool to team or project scope', () => {
    expect(CapabilityPool.safeParse({ id: 'x', scope: 'org', entries: [] }).success).toBe(false);
  });
});

describe('compileGrant: strict narrowing', () => {
  it('issues a grant when the capability is in both pools', () => {
    const result = compile({});
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(SandboxGrant.safeParse(result.grant).success).toBe(true);
      expect(result.grant.entries).toEqual([{ capabilityId: 'reader.files', risk: 'read', constraint: {}, uses: 0 }]);
    }
  });

  it('refuses a capability that is missing from the team pool', () => {
    const result = compile({ teamPool: pool('t', 'team', [['writer.files', {}]]) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/team pool/);
  });

  it('refuses a capability that is missing from the project pool', () => {
    const result = compile({ projectPool: pool('p', 'project', [['writer.files', {}]]) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/project pool/);
  });

  it('refuses a disabled capability', () => {
    const result = compile({ requested: [{ capability: cap('reader.files', 'read', { enabled: false }) }] });
    expect(result.ok).toBe(false);
  });

  it('refuses an empty request, a duplicate request and a bad issue time', () => {
    expect(compile({ requested: [] }).ok).toBe(false);
    expect(compile({ requested: [{ capability: reader }, { capability: reader }] }).ok).toBe(false);
    const bad = compileGrant({
      grantId: 'g', workId: 'w', teamPool: pool('t', 'team', [['reader.files', {}]]), projectPool: pool('p', 'project', [['reader.files', {}]]),
      requestedEntries: [{ capability: reader }], sandboxMode: 'read_write', issuedAt: 'yesterday'
    });
    expect(bad.ok).toBe(false);
  });

  it('read_only refuses write, external and destructive capabilities and accepts read', () => {
    for (const denied of [writer, mailer, wiper]) {
      const result = compile({ sandboxMode: 'read_only', requested: [{ capability: denied }] });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(/read-only sandbox/);
    }
    expect(compile({ sandboxMode: 'read_only', requested: [{ capability: reader }] }).ok).toBe(true);
  });

  it('read_write accepts a write capability', () => {
    expect(compile({ requested: [{ capability: writer }] }).ok).toBe(true);
  });

  it('clamps ttlSec and maxUses to the smallest of team, project and requested', () => {
    const result = compile({
      teamPool: pool('t', 'team', [['reader.files', { ttlSec: 600, maxUses: 10 }]]),
      projectPool: pool('p', 'project', [['reader.files', { ttlSec: 300 }]]),
      requested: [{ capability: reader, constraint: { ttlSec: 900, maxUses: 3 } }]
    });
    const grant = grantOrThrow(result);
    expect(grant.entries[0]!.constraint).toEqual({ ttlSec: 300, maxUses: 3 });
  });

  it('a ceiling with no limit does not widen a limit set by another source', () => {
    const result = compile({
      teamPool: pool('t', 'team', [['reader.files', {}]]),
      projectPool: pool('p', 'project', [['reader.files', { maxUses: 4 }]]),
      requested: [{ capability: reader }]
    });
    expect(grantOrThrow(result).entries[0]!.constraint).toEqual({ maxUses: 4 });
  });

  it('keeps only the allowed paths that every source allows', () => {
    const result = compile({
      teamPool: pool('t', 'team', [['reader.files', { allowPaths: ['src/', 'docs/'] }]]),
      projectPool: pool('p', 'project', [['reader.files', { allowPaths: ['src/'] }]]),
      requested: [{ capability: reader, constraint: { allowPaths: ['src/', 'other/'] } }]
    });
    expect(grantOrThrow(result).entries[0]!.constraint.allowPaths).toEqual(['src/']);
  });

  it('unions deny-paths, so a deny at any level stays in force', () => {
    const result = compile({
      teamPool: pool('t', 'team', [['reader.files', { denyPaths: ['secret/'] }]]),
      projectPool: pool('p', 'project', [['reader.files', { denyPaths: ['tmp/'] }]]),
      requested: [{ capability: reader, constraint: { denyPaths: ['cache/'] } }]
    });
    expect(grantOrThrow(result).entries[0]!.constraint.denyPaths?.sort()).toEqual(['cache/', 'secret/', 'tmp/']);
  });

  it('intersects allowed tables without regard to case and keeps the first spelling', () => {
    const result = compile({
      teamPool: pool('t', 'team', [['reader.files', { allowTables: ['Reading', 'Shelf'] }]]),
      projectPool: pool('p', 'project', [['reader.files', { allowTables: ['reading'] }]]),
      requested: [{ capability: reader }]
    });
    expect(grantOrThrow(result).entries[0]!.constraint.allowTables).toEqual(['Reading']);
  });
});

describe('authorize', () => {
  const base = () => grantOrThrow(compile({ requested: [{ capability: reader }] }));

  it('allows a read the grant covers, and says why', () => {
    expect(authorize(base(), { capabilityId: 'reader.files', access: 'read' }, at(0))).toEqual({
      allowed: true,
      reason: 'allowed by the grant'
    });
  });

  it('denies a capability that is not in the grant', () => {
    const decision = authorize(base(), { capabilityId: 'wiper.disk', access: 'read' }, at(0));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/not in this grant/);
  });

  it('expires at ttlSec measured from issuedAt', () => {
    const grant = grantOrThrow(compile({ requested: [{ capability: reader, constraint: { ttlSec: 60 } }] }));
    expect(authorize(grant, { capabilityId: 'reader.files', access: 'read' }, at(59.999)).allowed).toBe(true);
    const late = authorize(grant, { capabilityId: 'reader.files', access: 'read' }, at(60));
    expect(late.allowed).toBe(false);
    expect(late.reason).toMatch(/expired/);
  });

  it('never expires a grant with no ttlSec', () => {
    expect(authorize(base(), { capabilityId: 'reader.files', access: 'read' }, at(10 * 365 * 24 * 3600)).allowed).toBe(true);
  });

  it('fails closed when the grant time or the clock is not a valid time', () => {
    const broken = { ...base(), issuedAt: 'not a time' };
    expect(authorize(broken, { capabilityId: 'reader.files', access: 'read' }, at(0)).allowed).toBe(false);
    expect(authorize(base(), { capabilityId: 'reader.files', access: 'read' }, new Date('nope')).allowed).toBe(false);
  });

  it('stops at maxUses: allowed while uses are below the limit, denied at the limit', () => {
    const grant = grantOrThrow(compile({ requested: [{ capability: reader, constraint: { maxUses: 3 } }] }));
    const withUses = (uses: number) => ({ ...grant, entries: grant.entries.map(entry => ({ ...entry, uses })) });
    expect(authorize(withUses(2), { capabilityId: 'reader.files', access: 'read' }, at(0)).allowed).toBe(true);
    const spent = authorize(withUses(3), { capabilityId: 'reader.files', access: 'read' }, at(0));
    expect(spent.allowed).toBe(false);
    expect(spent.reason).toMatch(/use limit/);
  });

  it('denies a write on a read-only grant, even for a write-risk capability', () => {
    const grant = { ...grantOrThrow(compile({ requested: [{ capability: reader }] })), sandboxMode: 'read_only' as const };
    const decision = authorize(grant, { capabilityId: 'reader.files', access: 'write' }, at(0));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/read-only/);
  });

  it('allows a write on a read-write grant for a write capability, and denies it for a read capability', () => {
    const grant = grantOrThrow(compile({ requested: [{ capability: writer }, { capability: reader }] }));
    expect(authorize(grant, { capabilityId: 'writer.files', access: 'write', path: 'notes/a.txt' }, at(0)).allowed).toBe(true);
    expect(authorize(grant, { capabilityId: 'reader.files', access: 'write', path: 'notes/a.txt' }, at(0)).allowed).toBe(false);
  });

  it('rejects path traversal with ..', () => {
    const grant = grantOrThrow(compile({ requested: [{ capability: reader }] }));
    for (const path of ['../secret.txt', 'src/../../secret.txt', 'src/..', '..', 'src\\..\\x']) {
      const decision = authorize(grant, { capabilityId: 'reader.files', access: 'read', path }, at(0));
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toMatch(/traversal/);
    }
  });

  it('refuses an absolute path and an empty path', () => {
    const grant = base();
    expect(authorize(grant, { capabilityId: 'reader.files', access: 'read', path: '/etc/hosts' }, at(0)).allowed).toBe(false);
    expect(authorize(grant, { capabilityId: 'reader.files', access: 'read', path: '' }, at(0)).allowed).toBe(false);
  });

  it('does not mistake a file name with two dots inside it for traversal', () => {
    expect(authorize(base(), { capabilityId: 'reader.files', access: 'read', path: 'notes/a..b.txt' }, at(0)).allowed).toBe(true);
  });

  it('lets denyPaths beat allowPaths', () => {
    const grant = grantOrThrow(compile({
      requested: [{ capability: reader, constraint: { allowPaths: ['src/'], denyPaths: ['src/private/'] } }]
    }));
    const check = (path: string) => authorize(grant, { capabilityId: 'reader.files', access: 'read', path }, at(0)).allowed;
    expect(check('src/public/a.ts')).toBe(true);
    expect(check('src/private/key.ts')).toBe(false);
    expect(check('src/private')).toBe(false);
  });

  it('matches path segments whole, so a sibling with a shared prefix is not allowed', () => {
    const grant = grantOrThrow(compile({ requested: [{ capability: reader, constraint: { allowPaths: ['src'] } }] }));
    const check = (path: string) => authorize(grant, { capabilityId: 'reader.files', access: 'read', path }, at(0)).allowed;
    expect(check('src/a.ts')).toBe(true);
    expect(check('srcbin/a.ts')).toBe(false);
  });

  it('denies a path outside allowPaths, and denies a missing path when allowPaths is set', () => {
    const grant = grantOrThrow(compile({ requested: [{ capability: reader, constraint: { allowPaths: ['src/'] } }] }));
    expect(authorize(grant, { capabilityId: 'reader.files', access: 'read', path: 'docs/a.md' }, at(0)).allowed).toBe(false);
    const missing = authorize(grant, { capabilityId: 'reader.files', access: 'read' }, at(0));
    expect(missing.allowed).toBe(false);
    expect(missing.reason).toMatch(/path is required/);
  });

  it('enforces allowTables case-insensitively', () => {
    const grant = grantOrThrow(compile({ requested: [{ capability: reader, constraint: { allowTables: ['Reading'] } }] }));
    const check = (table?: string) => authorize(grant, {
      capabilityId: 'reader.files', access: 'read', ...(table !== undefined ? { table } : {})
    }, at(0));
    expect(check('Reading').allowed).toBe(true);
    expect(check('reading').allowed).toBe(true);
    expect(check('READING').allowed).toBe(true);
    expect(check('Shelf').allowed).toBe(false);
    expect(check().reason).toMatch(/table is required/);
  });

  it('does not change the grant it is given', () => {
    const grant = grantOrThrow(compile({ requested: [{ capability: reader, constraint: { maxUses: 1 } }] }));
    const before = JSON.stringify(grant);
    authorize(grant, { capabilityId: 'reader.files', access: 'read' }, at(0));
    expect(JSON.stringify(grant)).toBe(before);
  });
});

const policy = (overrides: Partial<LoopPolicy> = {}): LoopPolicy => ({
  maxLoops: 2, kickOnFailure: true, requireReviewerApproval: false, ...overrides
});

function work(state: WorkT['state'], overrides: { policy?: Partial<LoopPolicy>; loopCount?: number; criteria?: unknown[] } = {}): WorkT {
  return Work.parse({
    id: 'work-1',
    projectId: 'project-1',
    title: 'Read the shelf',
    state,
    loopPolicy: policy(overrides.policy),
    loopCount: overrides.loopCount ?? 0,
    criteria: overrides.criteria ?? [{ id: 'c1', kind: 'artifact_exists', path: 'out/report.txt' }],
    steps: [],
    createdAt: ISSUED
  });
}

describe('state machine: transitionWork', () => {
  it('moves along a legal edge for an allowed actor, and returns a record of the move', () => {
    const start = work('QUEUED');
    const result = transitionWork(start, 'RUNNING', 'orchestrator', 'start the work');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.work.state).toBe('RUNNING');
      expect(result.transition).toEqual({ from: 'QUEUED', to: 'RUNNING', actor: 'orchestrator', reason: 'start the work' });
    }
    expect(start.state).toBe('QUEUED');
  });

  it('refuses a move that is not in the table', () => {
    const result = transitionWork(work('QUEUED'), 'VERIFYING', 'runner', 'skip ahead');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/not allowed/);
  });

  it('refuses an actor who may not make that move', () => {
    const runnerHalts = transitionWork(work('RUNNING'), 'HALTED', 'runner', 'stop');
    expect(runnerHalts.ok).toBe(false);
    const verifierReviews = transitionWork(work('VERIFYING', { policy: { requireReviewerApproval: true } }), 'REVIEWING', 'runner', 'review');
    expect(verifierReviews.ok).toBe(false);
    if (!verifierReviews.ok) expect(verifierReviews.reason).toMatch(/may not/);
  });

  it('refuses an unknown actor', () => {
    const result = transitionWork(work('QUEUED'), 'RUNNING', 'stranger' as ActorKind, 'start');
    expect(result.ok).toBe(false);
  });

  it('refuses an empty reason and a move to the same state', () => {
    expect(transitionWork(work('QUEUED'), 'RUNNING', 'orchestrator', '   ').ok).toBe(false);
    const same = transitionWork(work('QUEUED'), 'QUEUED', 'orchestrator', 'again');
    expect(same.ok).toBe(false);
  });

  it('never reaches ACHIEVED through transitionWork, from any state', () => {
    for (const state of LoopState.options) {
      const result = transitionWork(work(state), 'ACHIEVED', 'finalizer', 'done');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(/finalizeAchieved/);
      expect(transitionWork(work(state), 'ACHIEVED', 'orchestrator', 'done').ok).toBe(false);
    }
  });

  it('keeps HALTED and ACHIEVED as ends: no move leaves them', () => {
    for (const actor of ['human', 'orchestrator', 'runner'] as const) {
      for (const next of LoopState.options) {
        expect(transitionWork(work('HALTED'), next, actor, 'reopen').ok).toBe(false);
      }
    }
    expect(transitionWork(work('ACHIEVED'), 'RUNNING', 'human', 'reopen').ok).toBe(false);
  });

  it('lets only a human resume work that needs escalation', () => {
    expect(transitionWork(work('NEEDS_ESCALATION'), 'RUNNING', 'orchestrator', 'resume').ok).toBe(false);
    expect(transitionWork(work('NEEDS_ESCALATION'), 'RUNNING', 'human', 'resume').ok).toBe(true);
    expect(transitionWork(work('NEEDS_ESCALATION'), 'HALTED', 'human', 'stop').ok).toBe(true);
  });

  it('moves to REVIEWING only when the policy requires reviewer approval', () => {
    const off = transitionWork(work('VERIFYING'), 'REVIEWING', 'verifier', 'review');
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.reason).toMatch(/does not require reviewer approval/);
    expect(transitionWork(work('VERIFYING', { policy: { requireReviewerApproval: true } }), 'REVIEWING', 'verifier', 'review').ok).toBe(true);
  });

  it('kicks back on a verifier failure only when the policy allows kick-back', () => {
    const off = transitionWork(work('VERIFYING', { policy: { kickOnFailure: false } }), 'KICKED_BACK', 'verifier', 'failed');
    expect(off.ok).toBe(false);
    expect(transitionWork(work('VERIFYING'), 'KICKED_BACK', 'verifier', 'failed').ok).toBe(true);
    expect(transitionWork(work('VERIFYING', { policy: { kickOnFailure: false } }), 'NEEDS_ESCALATION', 'verifier', 'failed').ok).toBe(true);
  });

  it('lets a reviewer send work back', () => {
    expect(transitionWork(work('REVIEWING', { policy: { requireReviewerApproval: true } }), 'KICKED_BACK', 'reviewer', 'not good enough').ok).toBe(true);
    expect(transitionWork(work('REVIEWING', { policy: { requireReviewerApproval: true } }), 'KICKED_BACK', 'verifier', 'x').ok).toBe(false);
  });

  it('counts each kick-back re-run and stops at maxLoops', () => {
    const first = transitionWork(work('KICKED_BACK', { loopCount: 0 }), 'RUNNING', 'orchestrator', 'try again');
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.work.loopCount).toBe(1);
    const second = transitionWork(work('KICKED_BACK', { loopCount: 1 }), 'RUNNING', 'orchestrator', 'try again');
    expect(second.ok).toBe(true);
    const spent = transitionWork(work('KICKED_BACK', { loopCount: 2 }), 'RUNNING', 'orchestrator', 'try again');
    expect(spent.ok).toBe(false);
    if (!spent.ok) expect(spent.reason).toMatch(/loop limit/);
    expect(transitionWork(work('KICKED_BACK', { loopCount: 2 }), 'NEEDS_ESCALATION', 'orchestrator', 'out of loops').ok).toBe(true);
  });

  it('runs a whole reviewed loop: queued, run, verify, review, kicked back, run, verify, review', () => {
    const policyOn = { requireReviewerApproval: true, maxLoops: 1 };
    let current = work('QUEUED', { policy: policyOn });
    const steps: Array<[LoopState, ActorKind, string]> = [
      ['RUNNING', 'orchestrator', 'start'],
      ['VERIFYING', 'runner', 'ran'],
      ['REVIEWING', 'verifier', 'checked'],
      ['KICKED_BACK', 'reviewer', 'needs work'],
      ['RUNNING', 'orchestrator', 're-run'],
      ['VERIFYING', 'runner', 'ran again'],
      ['REVIEWING', 'verifier', 'checked again']
    ];
    for (const [next, actor, reason] of steps) {
      const result = transitionWork(current, next, actor, reason);
      expect(result.ok, `${next} by ${actor}`).toBe(true);
      if (result.ok) current = result.work;
    }
    expect(current.state).toBe('REVIEWING');
    expect(current.loopCount).toBe(1);
  });
});

describe('finalizeAchieved: the only route to ACHIEVED', () => {
  const passing = (w: WorkT) => w.criteria.map(criterion => ({ criterionId: criterion.id, passed: true }));
  const two = [
    { id: 'c1', kind: 'artifact_exists', path: 'out/report.txt' },
    { id: 'c2', kind: 'metric_threshold', metric: 'pages', comparator: '>=', target: 10 }
  ];

  it('achieves work from VERIFYING when every criterion passed and reviewer approval is not required', () => {
    const start = work('VERIFYING', { criteria: two });
    const result = finalizeAchieved(start, passing(start));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.work.state).toBe('ACHIEVED');
      expect(result.transition).toEqual({ from: 'VERIFYING', to: 'ACHIEVED', actor: 'finalizer', reason: 'all 2 done criteria passed' });
    }
    expect(start.state).toBe('VERIFYING');
  });

  it('achieves work from REVIEWING when reviewer approval is required', () => {
    const start = work('REVIEWING', { policy: { requireReviewerApproval: true }, criteria: two });
    expect(finalizeAchieved(start, passing(start)).ok).toBe(true);
  });

  it('refuses from VERIFYING when reviewer approval is required', () => {
    const start = work('VERIFYING', { policy: { requireReviewerApproval: true }, criteria: two });
    const result = finalizeAchieved(start, passing(start));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/reviewer approval/);
  });

  it('refuses when any one criterion failed, and names it', () => {
    const start = work('VERIFYING', { criteria: two });
    const result = finalizeAchieved(start, [{ criterionId: 'c1', passed: true }, { criterionId: 'c2', passed: false }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/c2 did not pass/);
  });

  it('refuses when a criterion has no result', () => {
    const start = work('VERIFYING', { criteria: two });
    const result = finalizeAchieved(start, [{ criterionId: 'c1', passed: true }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/c2 has no result/);
  });

  it('refuses a result for an unknown criterion, and a criterion with two results', () => {
    const start = work('VERIFYING', { criteria: two });
    expect(finalizeAchieved(start, [...passing(start), { criterionId: 'c9', passed: true }]).ok).toBe(false);
    expect(finalizeAchieved(start, [...passing(start), { criterionId: 'c1', passed: true }]).ok).toBe(false);
  });

  it('refuses work that has no done criteria, however its results look', () => {
    const start = work('VERIFYING', { criteria: [] });
    expect(finalizeAchieved(start, []).ok).toBe(false);
  });

  it('refuses from any state other than VERIFYING or REVIEWING', () => {
    for (const state of ['QUEUED', 'RUNNING', 'NEEDS_ESCALATION', 'KICKED_BACK', 'HALTED', 'ACHIEVED'] as const) {
      const start = work(state, { criteria: two });
      expect(finalizeAchieved(start, passing(start)).ok).toBe(false);
    }
  });

  it('after achieving, no transition leaves ACHIEVED', () => {
    const start = work('VERIFYING', { criteria: two });
    const done = finalizeAchieved(start, passing(start));
    if (!done.ok) throw new Error('expected achieved');
    expect(transitionWork(done.work, 'RUNNING', 'human', 'again').ok).toBe(false);
    expect(finalizeAchieved(done.work, passing(start)).ok).toBe(false);
  });
});

describe('audit chain', () => {
  const stamp = (n: number) => `2026-12-28T09:00:0${n}.000Z`;

  function chain(count: number) {
    let entries: ReturnType<typeof appendAudit> = [];
    for (let n = 0; n < count; n++) {
      entries = appendAudit(entries, { at: stamp(n), actor: 'orchestrator', action: `step-${n}`, workId: 'work-1', payload: { n, label: 'x' } });
    }
    return entries;
  }

  it('verifies an empty chain', () => {
    expect(verifyAuditChain([])).toEqual({ ok: true });
  });

  it('links the first entry to the genesis hash and each entry to the one before it', () => {
    const entries = chain(3);
    expect(entries[0]!.prevHash).toBe(GENESIS_HASH);
    expect(entries[1]!.prevHash).toBe(entries[0]!.hash);
    expect(entries[2]!.prevHash).toBe(entries[1]!.hash);
    expect(entries.map(entry => entry.index)).toEqual([0, 1, 2]);
    for (const entry of entries) {
      expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(AuditEvent.safeParse(entry).success).toBe(true);
    }
  });

  it('is append-only: appending returns a new array and leaves the old one as it was', () => {
    const before = chain(2);
    const snapshot = JSON.stringify(before);
    const after = appendAudit(before, { at: stamp(5), actor: 'human', action: 'stop', payload: {} });
    expect(after).toHaveLength(3);
    expect(before).toHaveLength(2);
    expect(JSON.stringify(before)).toBe(snapshot);
  });

  it('verifies a clean chain', () => {
    expect(verifyAuditChain(chain(5))).toEqual({ ok: true });
  });

  it('reports the index of an edited payload', () => {
    const entries = chain(4);
    const edited = entries.map((entry, index) => index === 1 ? { ...entry, payload: { n: 1, label: 'changed' } } : entry);
    expect(verifyAuditChain(edited)).toEqual({ ok: false, brokenIndex: 1 });
  });

  it('reports the index of an edited action or time, and of a changed work id', () => {
    const entries = chain(3);
    expect(verifyAuditChain(entries.map((entry, index) => index === 2 ? { ...entry, action: 'other' } : entry))).toEqual({ ok: false, brokenIndex: 2 });
    expect(verifyAuditChain(entries.map((entry, index) => index === 0 ? { ...entry, at: stamp(9) } : entry))).toEqual({ ok: false, brokenIndex: 0 });
    expect(verifyAuditChain(entries.map((entry, index) => index === 1 ? { ...entry, workId: 'work-2' } : entry))).toEqual({ ok: false, brokenIndex: 1 });
  });

  it('catches an entry that was rehashed in place, because the next entry still links to the old hash', () => {
    const entries = chain(3);
    const bodyOf = (entry: (typeof entries)[number]) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'hash'));
    // Same position and same link as the original, with a new payload, hashed correctly.
    const forgedBody = { ...bodyOf(entries[1]!), payload: { n: 1, label: 'forged' } } as Omit<AuditEvent, 'hash'>;
    const forged = entries.map((entry, index) => index === 1 ? { ...forgedBody, hash: hashBody(forgedBody) } : entry);
    expect(verifyAuditChain(forged)).toEqual({ ok: false, brokenIndex: 2 });
  });

  it('reports a removed entry where the next one no longer lines up', () => {
    const entries = chain(3);
    expect(verifyAuditChain([entries[0]!, entries[2]!])).toEqual({ ok: false, brokenIndex: 1 });
  });

  it('reports a reordered pair', () => {
    const entries = chain(3);
    expect(verifyAuditChain([entries[1]!, entries[0]!, entries[2]!])).toEqual({ ok: false, brokenIndex: 0 });
  });

  it('reports a broken first link when the genesis hash is replaced', () => {
    const entries = chain(2);
    expect(verifyAuditChain([{ ...entries[0]!, prevHash: '1'.repeat(64) }, entries[1]!])).toEqual({ ok: false, brokenIndex: 0 });
  });

  it('gives the same canonical text whatever order the keys were written in', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}');
    expect(canonicalJson({ a: 1, skipped: undefined })).toBe('{"a":1}');
  });

  it('refuses values JSON cannot carry exactly', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(TypeError);
  });
});
