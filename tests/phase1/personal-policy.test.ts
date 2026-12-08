import { describe, expect, it } from 'vitest';
import { evaluatePolicy, type PolicyCandidate, type PolicyGrant } from '../../apps/health-web/src/personal-policy.js';

const now = Date.parse('2026-11-23T12:00:00Z');
const baseGrant: PolicyGrant = {
  id: 'policy-1',
  workspace: 'personal-a',
  owner: 'owner',
  version: 1,
  allowedRecipes: ['raw-weight', 'finance-concentration'],
  writes: [],
  egress: [],
  secrets: [],
  subprocesses: false,
  maxTtlMinutes: 60,
  grantedAt: new Date(now - 60_000).toISOString(),
  expiresAt: new Date(now + 3_600_000).toISOString(),
  revokedAt: null,
  nonce: 'nonce'
};

const baseCandidate: PolicyCandidate = {
  workspace: 'personal-a',
  owner: 'owner',
  policyVersion: 1,
  recipe: 'raw-weight',
  candidateDigest: 'sha256:candidate',
  artifactDigest: 'sha256:artifact',
  manifestDigest: 'sha256:manifest',
  verifierKeyId: 'verifier-1',
  effects: { writes: [], egress: [], secrets: [], subprocesses: false, protectedPaths: [] },
  evidencePassed: true,
  evidenceExpiresAt: new Date(now + 1_800_000).toISOString(),
  rollbackTarget: 'release-1'
};

const candidate = (patch: Partial<PolicyCandidate> = {}, effects: Partial<PolicyCandidate['effects']> = {}): PolicyCandidate => ({
  ...baseCandidate,
  ...patch,
  effects: { ...baseCandidate.effects, ...effects }
});

describe('delegated policy evaluator', () => {
  it('allows a read-only candidate inside the stored grant', () => {
    expect(evaluatePolicy(baseGrant, baseCandidate, now)).toEqual({ allow: true, reason: 'allowed' });
  });

  it('denies when no owner grant exists', () => {
    expect(evaluatePolicy(null, baseCandidate, now)).toMatchObject({ allow: false, reason: 'no stored owner grant' });
  });

  it('denies a revoked grant', () => {
    expect(evaluatePolicy({ ...baseGrant, revokedAt: new Date(now).toISOString() }, baseCandidate, now))
      .toMatchObject({ allow: false, reason: 'owner grant revoked' });
  });

  it('denies an expired grant', () => {
    expect(evaluatePolicy({ ...baseGrant, expiresAt: new Date(now - 1).toISOString() }, baseCandidate, now))
      .toMatchObject({ allow: false, reason: 'owner grant expired' });
  });

  it('denies cross-owner use', () => {
    expect(evaluatePolicy(baseGrant, candidate({ owner: 'someone-else' }), now))
      .toMatchObject({ allow: false, reason: 'cross-owner or cross-workspace use' });
  });

  it('denies a changed policy version', () => {
    expect(evaluatePolicy(baseGrant, candidate({ policyVersion: 2 }), now))
      .toMatchObject({ allow: false, reason: 'owner policy changed' });
  });

  it('denies an unknown recipe', () => {
    expect(evaluatePolicy(baseGrant, candidate({ recipe: 'arbitrary-shell' }), now))
      .toMatchObject({ allow: false, reason: 'recipe not in the owner allowlist' });
  });

  it('denies failed evidence', () => {
    expect(evaluatePolicy(baseGrant, candidate({ evidencePassed: false }), now))
      .toMatchObject({ allow: false, reason: 'independent evidence did not pass' });
  });

  it('denies stale evidence', () => {
    expect(evaluatePolicy(baseGrant, candidate({ evidenceExpiresAt: new Date(now - 1).toISOString() }), now))
      .toMatchObject({ allow: false, reason: 'evidence expired' });
  });

  it.each([
    ['writes', { writes: ['health.weight'] }, 'writes are not allowed'],
    ['egress', { egress: ['https://example.com'] }, 'egress is not allowed'],
    ['secrets', { secrets: ['DATABASE_URL'] }, 'secrets are not allowed'],
    ['subprocesses', { subprocesses: true }, 'subprocesses are not allowed'],
    ['protected paths', { protectedPaths: ['governance/phase-3a/registry.sql'] }, 'protected path is not allowed']
  ])('denies %s', (_name, effects, reason) => {
    expect(evaluatePolicy(baseGrant, candidate({}, effects as Partial<PolicyCandidate['effects']>), now))
      .toMatchObject({ allow: false, reason });
  });

  it('denies a missing rollback target', () => {
    expect(evaluatePolicy(baseGrant, candidate({ rollbackTarget: '' }), now))
      .toMatchObject({ allow: false, reason: 'rollback target is missing' });
  });

  it('denies an incomplete evidence binding', () => {
    expect(evaluatePolicy(baseGrant, candidate({ manifestDigest: '' }), now))
      .toMatchObject({ allow: false, reason: 'candidate evidence binding is incomplete' });
  });
});
