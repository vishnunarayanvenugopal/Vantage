import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

/**
 * Independently testable evaluator for the delegated private-adaptive policy.
 *
 * The evaluator is deliberately small and pure so the same rules can be tested
 * without a database. It denies unknown contracts, writes, egress, secrets,
 * subprocesses, protected paths, stale or replayed evidence, a changed policy
 * and cross-owner use. The web server, model and builder never author a grant.
 */

export type PolicyGrant = {
  id: string;
  workspace: string;
  owner: string;
  version: number;
  allowedRecipes: string[];
  writes: string[];
  egress: string[];
  secrets: string[];
  subprocesses: boolean;
  maxTtlMinutes: number;
  grantedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  nonce: string;
};

export type PolicyEffects = {
  writes: string[];
  egress: string[];
  secrets: string[];
  subprocesses: boolean;
  protectedPaths: string[];
};

export type PolicyCandidate = {
  workspace: string;
  owner: string;
  policyVersion: number;
  recipe: string;
  candidateDigest: string;
  artifactDigest: string;
  manifestDigest: string;
  verifierKeyId: string;
  effects: PolicyEffects;
  evidencePassed: boolean;
  evidenceExpiresAt: string;
  rollbackTarget: string;
};

export type PolicyDecision =
  | { allow: true; reason: 'allowed' }
  | { allow: false; reason: string };

export const protectedPathPatterns = [
  /^governance\//,
  /^apps\/kernel\//,
  /^packages\/kernel-/,
  /^tooling\/protected/,
  /^governance\/phase-3a\/registry\.sql$/,
  /^governance\/phase-3a\/delegated-policy\.sql$/
];

const empty = (value: string[] | undefined) => !value || value.length === 0;

export function evaluatePolicy(
  grant: PolicyGrant | null,
  candidate: PolicyCandidate,
  now = Date.now()
): PolicyDecision {
  if (!grant) return { allow: false, reason: 'no stored owner grant' };
  if (grant.revokedAt) return { allow: false, reason: 'owner grant revoked' };
  if (Date.parse(grant.expiresAt) <= now) return { allow: false, reason: 'owner grant expired' };
  if (grant.workspace !== candidate.workspace || grant.owner !== candidate.owner) {
    return { allow: false, reason: 'cross-owner or cross-workspace use' };
  }
  if (grant.version !== candidate.policyVersion) return { allow: false, reason: 'owner policy changed' };
  if (!grant.allowedRecipes.includes(candidate.recipe)) return { allow: false, reason: 'recipe not in the owner allowlist' };
  if (!candidate.evidencePassed) return { allow: false, reason: 'independent evidence did not pass' };
  if (Date.parse(candidate.evidenceExpiresAt) <= now) return { allow: false, reason: 'evidence expired' };
  if (!empty(candidate.effects.writes)) return { allow: false, reason: 'writes are not allowed' };
  if (!empty(candidate.effects.egress)) return { allow: false, reason: 'egress is not allowed' };
  if (!empty(candidate.effects.secrets)) return { allow: false, reason: 'secrets are not allowed' };
  if (candidate.effects.subprocesses) return { allow: false, reason: 'subprocesses are not allowed' };
  if (candidate.effects.protectedPaths.some(path => protectedPathPatterns.some(pattern => pattern.test(path)))) {
    return { allow: false, reason: 'protected path is not allowed' };
  }
  if (!candidate.rollbackTarget) return { allow: false, reason: 'rollback target is missing' };
  if (!candidate.candidateDigest || !candidate.artifactDigest || !candidate.manifestDigest) {
    return { allow: false, reason: 'candidate evidence binding is incomplete' };
  }
  if (!candidate.verifierKeyId) return { allow: false, reason: 'verifier key is missing' };
  return { allow: true, reason: 'allowed' };
}

export type GrantInput = {
  workspace: string;
  owner: string;
  allowedRecipes: string[];
  maxTtlMinutes?: number;
};

const maxPolicyTtlMinutes = 30 * 24 * 60;

/** Record an owner consent. The server derives workspace and owner from session. */
export async function grantPolicy(pool: Pool, input: GrantInput): Promise<PolicyGrant> {
  const ttl = Math.min(input.maxTtlMinutes ?? 60, maxPolicyTtlMinutes);
  if (ttl < 1) throw new Error('policy ttl must be positive');
  const id = randomUUID();
  const nonce = randomUUID();
  const inserted = await pool.query(
    `INSERT INTO adaptive_owner_policies
       (id, workspace, owner, version, allowed_recipes, writes, egress, secrets, subprocesses, max_ttl_minutes, expires_at, nonce)
     VALUES ($1,$2,$3, COALESCE((SELECT max(version)+1 FROM adaptive_owner_policies WHERE workspace=$2 AND owner=$3), 1),
             $4,'{}','{}','{}',false,$5, now() + make_interval(mins => $5), $6)
     RETURNING *`,
    [id, input.workspace, input.owner, input.allowedRecipes, ttl, nonce]
  );
  return rowToGrant(inserted.rows[0]);
}

export async function loadActivePolicy(pool: Pick<Pool, 'query'>, workspace: string, owner: string): Promise<PolicyGrant | null> {
  const result = await pool.query(
    `SELECT * FROM adaptive_owner_policies
      WHERE workspace=$1 AND owner=$2 AND revoked_at IS NULL AND expires_at > now()
      ORDER BY version DESC LIMIT 1`,
    [workspace, owner]
  );
  return result.rows[0] ? rowToGrant(result.rows[0]) : null;
}

export async function revokePolicy(pool: Pool, id: string, reason: string): Promise<void> {
  await pool.query('SELECT personal_revoke_adaptive_policy($1,$2)', [id, reason]);
}

export type DecisionInput = {
  policy: PolicyGrant;
  candidate: PolicyCandidate;
  ttlMinutes?: number;
};

/** Record a one-use delegated decision. It is consumed at registration. */
export async function recordDecision(pool: Pick<Pool, 'query'>, input: DecisionInput): Promise<string> {
  const verdict = evaluatePolicy(input.policy, input.candidate);
  if (!verdict.allow) throw new Error(`policy denied: ${verdict.reason}`);
  const ttl = Math.min(input.ttlMinutes ?? 60, input.policy.maxTtlMinutes);
  const result = await pool.query(
    'SELECT personal_record_adaptive_decision($1,$2,$3,$4,$5,$6,$7,$8,$9) AS id',
    [
      input.policy.id, input.candidate.recipe, input.candidate.candidateDigest,
      input.candidate.artifactDigest, input.candidate.manifestDigest, input.candidate.verifierKeyId,
      JSON.stringify(input.candidate.effects), input.candidate.rollbackTarget, ttl
    ]
  );
  return String(result.rows[0]!.id);
}

/**
 * Consume a decision exactly once. The database function re-checks owner,
 * expiry, revocation and the trusted workspace under a row lock. It must be
 * called inside the same transaction as the disabled registration so a failed
 * registration rolls the consumption back.
 */
export async function consumeDecision(pool: Pick<Pool, 'query'>, id: string): Promise<boolean> {
  try {
    await pool.query('SELECT personal_consume_adaptive_decision($1)', [id]);
    return true;
  } catch (error) {
    if (String(error).includes('decision already consumed')) return false;
    throw error;
  }
}

function rowToGrant(row: Record<string, unknown>): PolicyGrant {
  return {
    id: String(row.id),
    workspace: String(row.workspace),
    owner: String(row.owner),
    version: Number(row.version),
    allowedRecipes: (row.allowed_recipes as string[]) ?? [],
    writes: (row.writes as string[]) ?? [],
    egress: (row.egress as string[]) ?? [],
    secrets: (row.secrets as string[]) ?? [],
    subprocesses: Boolean(row.subprocesses),
    maxTtlMinutes: Number(row.max_ttl_minutes),
    grantedAt: new Date(String(row.granted_at)).toISOString(),
    expiresAt: new Date(String(row.expires_at)).toISOString(),
    revokedAt: row.revoked_at ? new Date(String(row.revoked_at)).toISOString() : null,
    nonce: String(row.nonce)
  };
}
