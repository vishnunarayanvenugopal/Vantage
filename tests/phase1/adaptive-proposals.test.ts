import { describe, expect, it } from 'vitest';
import {
  ProposalConflictError, isProposalExpired, proposalDigest, saveProposal,
  type ProposalStatus
} from '../../apps/health-web/src/adaptive-proposals.js';

const baseProposal = {
  id: '11111111-1111-4111-8111-111111111111',
  workspace: 'synthetic-a',
  owner: 'demo',
  session_key: 'session',
  page_name: 'Weekly weight',
  base_revision: 0,
  page_spec: { title: 'Weekly weight', queries: [] },
  page_spec_digest: proposalDigest({ title: 'Weekly weight', queries: [] }),
  status: 'PROPOSED' as ProposalStatus,
  saved_revision: null,
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  created_at: new Date().toISOString()
};

class FakeClient {
  readonly queries: string[] = [];
  inserts = 0;
  constructor(private readonly proposal: Record<string, unknown>, private readonly latest: number) {}
  async query(sql: string) {
    this.queries.push(sql);
    if (sql.includes('FOR UPDATE')) return { rows: [this.proposal] };
    if (sql.includes('COALESCE(MAX(revision)')) return { rows: [{ revision: this.latest }] };
    if (sql.includes('INSERT INTO adaptive_pages')) { this.inserts += 1; return { rows: [{ revision: this.latest + 1 }] }; }
    return { rows: [] };
  }
  release() { /* pooled connection returned */ }
}

function fakePool(proposal: Record<string, unknown>, latest = 0) {
  const client = new FakeClient(proposal, latest);
  return { client, pool: { connect: async () => client } as never };
}

const allowed = async () => true;
const baseInput = {
  workspace: 'synthetic-a', owner: 'demo', sessionKey: 'session',
  proposalId: baseProposal.id, pageName: 'Weekly weight', expectedRevision: 0, allowed
};

describe('proposal digest', () => {
  it('is stable across key order and changes with content', () => {
    const a = proposalDigest({ title: 'Weekly weight', queries: [{ source: 'health.weight.rolling-average@1' }] });
    const b = proposalDigest({ queries: [{ source: 'health.weight.rolling-average@1' }], title: 'Weekly weight' });
    const c = proposalDigest({ title: 'Monthly weight', queries: [{ source: 'health.weight.rolling-average@1' }] });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});

describe('proposal expiry', () => {
  it('treats only a pending proposal as expirable', () => {
    expect(isProposalExpired({ ...baseProposal, expires_at: new Date(Date.now() - 1).toISOString() })).toBe(true);
    expect(isProposalExpired(baseProposal)).toBe(false);
    expect(isProposalExpired({ ...baseProposal, status: 'SAVED', expires_at: new Date(Date.now() - 1).toISOString() })).toBe(false);
  });
});

describe('proposal save', () => {
  it('saves the server-held PageSpec once', async () => {
    const { client, pool } = fakePool(baseProposal);
    const result = await saveProposal(pool, baseInput);
    expect(result).toEqual({ revision: 1, pageSpec: baseProposal.page_spec, digest: baseProposal.page_spec_digest, repeated: false });
    expect(client.inserts).toBe(1);
  });

  it('rejects an expired proposal without writing a page', async () => {
    const expired = { ...baseProposal, expires_at: new Date(Date.now() - 1000).toISOString() };
    const { client, pool } = fakePool(expired);
    await expect(saveProposal(pool, baseInput)).rejects.toThrow('expired');
    expect(client.inserts).toBe(0);
  });

  it('rejects a stale base revision with a recoverable conflict', async () => {
    const { client, pool } = fakePool(baseProposal, 4);
    await expect(saveProposal(pool, baseInput)).rejects.toBeInstanceOf(ProposalConflictError);
    expect(client.inserts).toBe(0);
  });

  it('rejects a proposal bound to another session', async () => {
    const { client, pool } = fakePool({ ...baseProposal, session_key: 'other' });
    await expect(saveProposal(pool, baseInput)).rejects.toThrow('different session');
    expect(client.inserts).toBe(0);
  });

  it('returns the recorded revision for an already-saved proposal', async () => {
    const saved = { ...baseProposal, status: 'SAVED' as ProposalStatus, saved_revision: 3 };
    const { client, pool } = fakePool(saved);
    const result = await saveProposal(pool, baseInput);
    expect(result).toEqual({ revision: 3, pageSpec: baseProposal.page_spec, digest: baseProposal.page_spec_digest, repeated: true });
    expect(client.inserts).toBe(0);
  });

  it('rejects a proposal whose stored PageSpec differs from its digest', async () => {
    const { client, pool } = fakePool({ ...baseProposal, page_spec: { title: 'changed', queries: [] } });
    await expect(saveProposal(pool, baseInput)).rejects.toThrow('digest mismatch');
    expect(client.inserts).toBe(0);
  });

  it('refuses to save when the registered LEGO is not enabled', async () => {
    const { client, pool } = fakePool(baseProposal);
    await expect(saveProposal(pool, { ...baseInput, allowed: async () => false })).rejects.toThrow('not enabled');
    expect(client.inserts).toBe(0);
  });
});
