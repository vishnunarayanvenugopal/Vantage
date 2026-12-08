import type { Pool } from 'pg';
import type { Job } from './contracts.js';
import { buildEnvelope, parseClientRequest } from './envelope.js';
import { createJob, getJob } from './store.js';
import { ar1aSourceDigest } from './synthetic.js';

// The trusted request boundary. The workspace and owner come from the server
// session, never from the client body. The client supplies only the request text
// and an idempotency key. Status, actor, workspace, owner, capabilities, budget,
// approval and evidence fields are rejected by the strict schema.

export interface TrustedSession {
  workspace: string;
  owner: string;
}

export interface SubmitResult {
  ok: boolean;
  job?: Job;
  reason?: string;
  conflict?: boolean;
}

export function classifySyntheticRequest(request: string): 'QUEUED' | 'CLARIFY' | 'NEEDS_REVIEW' {
  const normalized = request.trim();
  if (normalized === 'Create a synthetic greeting artifact for the AR1A runtime.') return 'QUEUED';
  if (
    /(delete|drop|truncate|grant|permission|secret|credential|production|deploy|publish|approve|rollback)/i.test(
      normalized
    )
  ) {
    return 'NEEDS_REVIEW';
  }
  return 'CLARIFY';
}

export async function submitRequest(
  pool: Pool,
  session: TrustedSession,
  input: unknown,
  options: { sourceDigest?: string } = {}
): Promise<SubmitResult> {
  const clientRequest = parseClientRequest(input);
  const envelope = buildEnvelope({
    workspace: session.workspace,
    owner: session.owner,
    request: clientRequest.request,
    idempotencyKey: clientRequest.idempotencyKey,
    sourceDigest: options.sourceDigest ?? ar1aSourceDigest()
  });
  const created = await createJob(pool, envelope, 'synthetic');
  if (created.conflict) {
    return {
      ok: false,
      conflict: true,
      reason: 'idempotency key reused with a different request'
    };
  }
  const job = created.job;
  if (job.status !== 'RECEIVED') return { ok: true, job };
  const classification = classifySyntheticRequest(job.request);
  if (classification !== 'QUEUED') {
    const transition = await transitionToClassification(pool, job, classification);
    if (!transition.ok || !transition.job) {
      return { ok: false, reason: transition.reason ?? 'request transition failed' };
    }
    return { ok: true, job: transition.job };
  }
  // The web role has no generic UPDATE on agent_jobs. The narrow SECURITY
  // DEFINER function performs only RECEIVED -> QUEUED and writes the matching
  // event. A direct web UPDATE is rejected by the database.
  try {
    await pool.query('SELECT ar1a_accept_request($1)', [job.id]);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const accepted = await getJob(pool, session.workspace, session.owner, job.id);
  if (!accepted) return { ok: false, reason: 'accepted job disappeared' };
  return { ok: true, job: accepted };
}

async function transitionToClassification(
  pool: Pool,
  job: Job,
  classification: 'CLARIFY' | 'NEEDS_REVIEW'
): Promise<{ ok: boolean; job?: Job; reason?: string }> {
  const message =
    classification === 'CLARIFY' ? 'request needs clarification' : 'request needs human review';
  const result = await pool.query('SELECT ar1a_classify_request($1, $2, $3)', [
    job.id,
    classification,
    message
  ]);
  if (result.rowCount === 0) return { ok: false, reason: 'classification transition failed' };
  const updated = await getJob(pool, job.workspace, job.owner, job.id);
  if (!updated) return { ok: false, reason: 'classified job disappeared' };
  return { ok: true, job: updated };
}
