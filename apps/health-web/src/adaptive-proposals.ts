import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { sha256 } from '../../phase2-builder/src/contracts.js';

/**
 * Durable, owner-scoped proposal records for the chat journey.
 *
 * A proposal is the server-held record of the exact PageSpec the user approved
 * in the preview. The browser never supplies a PageSpec at save time: it only
 * references the proposal id. Proposal content is immutable; a clarification
 * creates a new proposal and supersedes the previous one.
 */

export const proposalLifetimeMs = 15 * 60 * 1000;

export type ProposalStatus = 'PROPOSED' | 'SAVED' | 'DISMISSED' | 'SUPERSEDED' | 'EXPIRED';

export interface ProposalRow {
  id: string;
  workspace: string;
  owner: string;
  session_key: string;
  page_name: string;
  base_revision: string | number;
  request_text: string;
  page_spec: unknown;
  page_spec_digest: string;
  status: ProposalStatus;
  saved_revision: string | number | null;
  expires_at: string;
  created_at: string;
  decided_at: string | null;
}

export function proposalDigest(pageSpec: unknown): string {
  return sha256(pageSpec);
}

export function isProposalExpired(row: Pick<ProposalRow, 'status' | 'expires_at'>, now = Date.now()): boolean {
  return row.status === 'PROPOSED' && new Date(row.expires_at).getTime() <= now;
}

export interface CreateProposalInput {
  workspace: string;
  owner: string;
  sessionKey: string;
  pageName: string;
  baseRevision: number;
  requestText: string;
  pageSpec: unknown;
}

/**
 * Creates a proposal and supersedes any other open proposal for the same
 * owner and named view. A changed requirement therefore invalidates the older
 * approval challenge instead of silently replacing it.
 */
export async function createProposal(pool: Pool, input: CreateProposalInput): Promise<ProposalRow> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      [JSON.stringify([input.workspace, input.owner, input.pageName, 'adaptive-proposal'])]
    );
    const digest = proposalDigest(input.pageSpec);
    // A clarification changes the approved PageSpec, so the older open proposal
    // is invalidated. Two tabs with the same PageSpec keep their own proposal and
    // the save-time base-revision check resolves the race.
    await client.query(
      `UPDATE adaptive_proposals SET status='SUPERSEDED', decided_at=now()
        WHERE workspace=$1 AND owner=$2 AND page_name=$3 AND status='PROPOSED'
          AND page_spec_digest <> $4`,
      [input.workspace, input.owner, input.pageName, digest]
    );
    const inserted = await client.query(
      `INSERT INTO adaptive_proposals
        (id, workspace, owner, session_key, page_name, base_revision, request_text,
         page_spec, page_spec_digest, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PROPOSED', now() + ($10 || ' milliseconds')::interval)
       RETURNING *`,
      [
        randomUUID(), input.workspace, input.owner, input.sessionKey, input.pageName,
        input.baseRevision, input.requestText, JSON.stringify(input.pageSpec),
        digest, String(proposalLifetimeMs)
      ]
    );
    await client.query('COMMIT');
    return inserted.rows[0] as ProposalRow;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getProposal(
  pool: Pool, workspace: string, owner: string, proposalId: string
): Promise<ProposalRow | null> {
  const { rows } = await pool.query(
    'SELECT * FROM adaptive_proposals WHERE id=$1 AND workspace=$2 AND owner=$3',
    [proposalId, workspace, owner]
  );
  return (rows[0] as ProposalRow | undefined) ?? null;
}

export async function dismissProposal(
  pool: Pool, workspace: string, owner: string, proposalId: string
): Promise<ProposalRow> {
  const { rows } = await pool.query(
    `UPDATE adaptive_proposals SET status='DISMISSED', decided_at=now()
      WHERE id=$1 AND workspace=$2 AND owner=$3 AND status='PROPOSED'
      RETURNING *`,
    [proposalId, workspace, owner]
  );
  if (!rows[0]) {
    const existing = await getProposal(pool, workspace, owner, proposalId);
    if (!existing) throw new Error('proposal not found');
    throw new Error(`proposal is ${existing.status.toLowerCase()} and cannot be dismissed`);
  }
  return rows[0] as ProposalRow;
}

export interface SaveProposalInput {
  workspace: string;
  owner: string;
  sessionKey: string;
  proposalId: string;
  pageName: string;
  expectedRevision: number;
  /** Trusted registry/LEGO access check, evaluated inside the save transaction. */
  allowed: (pageSpec: unknown) => Promise<boolean>;
}

export interface SavedProposal {
  revision: number;
  pageSpec: unknown;
  digest: string;
  repeated: boolean;
}

export class ProposalConflictError extends Error {
  readonly currentRevision: number;
  constructor(message: string, currentRevision: number) {
    super(message);
    this.name = 'ProposalConflictError';
    this.currentRevision = currentRevision;
  }
}

/**
 * Saves the server-held PageSpec for an approved proposal in one transaction:
 * ownership, session binding, expiry, base revision, catalogue access and
 * one-use status are all checked before a revision is written. A repeated
 * submit returns the same saved revision instead of writing a new one.
 */
export async function saveProposal(pool: Pool, input: SaveProposalInput): Promise<SavedProposal> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      [JSON.stringify([input.workspace, input.owner, input.pageName, 'adaptive'])]
    );
    const found = await client.query(
      `SELECT * FROM adaptive_proposals
        WHERE id=$1 AND workspace=$2 AND owner=$3 FOR UPDATE`,
      [input.proposalId, input.workspace, input.owner]
    );
    const proposal = found.rows[0] as ProposalRow | undefined;
    if (!proposal) { await client.query('ROLLBACK'); throw new Error('proposal not found'); }
    if (proposal.session_key !== input.sessionKey) {
      await client.query('ROLLBACK');
      throw new Error('proposal belongs to a different session');
    }
    if (proposal.page_name !== input.pageName) {
      await client.query('ROLLBACK');
      throw new Error('proposal does not match this named view');
    }
    if (proposalDigest(proposal.page_spec) !== proposal.page_spec_digest) {
      await client.query('ROLLBACK');
      throw new Error('proposal digest mismatch');
    }
    if (proposal.status === 'SAVED') {
      await client.query('COMMIT');
      return {
        revision: Number(proposal.saved_revision), pageSpec: proposal.page_spec,
        digest: proposal.page_spec_digest, repeated: true
      };
    }
    if (proposal.status !== 'PROPOSED') {
      await client.query('ROLLBACK');
      throw new Error(`proposal is ${proposal.status.toLowerCase()} and cannot be saved`);
    }
    if (isProposalExpired(proposal)) {
      await client.query(`UPDATE adaptive_proposals SET status='EXPIRED', decided_at=now() WHERE id=$1`, [proposal.id]);
      await client.query('COMMIT');
      throw new Error('proposal expired; review the preview again');
    }
    if (Number(proposal.base_revision) !== input.expectedRevision) {
      const latest = await client.query(
        'SELECT COALESCE(MAX(revision),0)::int AS revision FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3',
        [input.workspace, input.owner, input.pageName]
      );
      await client.query('ROLLBACK');
      throw new ProposalConflictError('proposal base revision changed; reload before saving', Number(latest.rows[0]?.revision ?? 0));
    }
    const latest = await client.query(
      'SELECT COALESCE(MAX(revision),0)::int AS revision FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3',
      [input.workspace, input.owner, input.pageName]
    );
    if (Number(latest.rows[0]?.revision ?? 0) !== input.expectedRevision) {
      await client.query('ROLLBACK');
      throw new ProposalConflictError('another tab saved this view; reload before saving', Number(latest.rows[0]?.revision ?? 0));
    }
    if (!(await input.allowed(proposal.page_spec))) {
      await client.query('ROLLBACK');
      throw new Error('the approved proposal requires a registered LEGO this account has not enabled');
    }
    const saved = await client.query(
      'INSERT INTO adaptive_pages(workspace,username,page_name,page_spec) VALUES($1,$2,$3,$4) RETURNING revision',
      [input.workspace, input.owner, input.pageName, JSON.stringify(proposal.page_spec)]
    );
    const revision = Number(saved.rows[0]!.revision);
    await client.query(
      `UPDATE adaptive_proposals SET status='SAVED', saved_revision=$2, decided_at=now() WHERE id=$1`,
      [proposal.id, revision]
    );
    await client.query('COMMIT');
    return { revision, pageSpec: proposal.page_spec, digest: proposal.page_spec_digest, repeated: false };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw error;
  } finally {
    client.release();
  }
}

export interface SavedViewSummary {
  name: string;
  revision: number;
  savedAt: string;
}

export async function listSavedViews(
  pool: Pool, workspace: string, owner: string
): Promise<SavedViewSummary[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (page_name) page_name AS name, revision, created_at AS saved_at
       FROM adaptive_pages WHERE workspace=$1 AND username=$2
      ORDER BY page_name, revision DESC`,
    [workspace, owner]
  );
  return rows.map(row => ({ name: row.name, revision: Number(row.revision), savedAt: row.created_at }));
}
