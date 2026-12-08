import { describe, expect, it } from 'vitest';
import {
  buildEnvelope,
  canonicalJson,
  envelopeDigest,
  parseEnvelope,
  rejectForbiddenClientFields,
  requestDigest,
  FORBIDDEN_CLIENT_FIELDS
} from '../../apps/agent-runtime/src/envelope.js';
import { clientRequestSchema } from '../../apps/agent-runtime/src/contracts.js';

const KEY = '8f1e1a52-2f0a-4f5e-9a2c-6b1c2d3e4f50';
const SOURCE = `sha256:${'a'.repeat(64)}`;
const REQUEST = 'Create a synthetic greeting artifact for the AR1A runtime.';

describe('AR1A envelope and server-derived identity', () => {
  it('accepts only the bounded request and idempotency key from the client', () => {
    expect(clientRequestSchema.safeParse({ request: REQUEST, idempotencyKey: KEY }).success).toBe(true);
  });

  it('rejects every caller-supplied identity and authority field', () => {
    for (const field of FORBIDDEN_CLIENT_FIELDS) {
      const parsed = clientRequestSchema.safeParse({
        request: REQUEST,
        idempotencyKey: KEY,
        [field]: 'spoofed'
      });
      expect(parsed.success, `${field} must be rejected`).toBe(false);
    }
  });

  it('rejects unknown fields', () => {
    expect(
      clientRequestSchema.safeParse({ request: REQUEST, idempotencyKey: KEY, extra: true }).success
    ).toBe(false);
  });

  it('rejects a non-uuid idempotency key', () => {
    expect(clientRequestSchema.safeParse({ request: REQUEST, idempotencyKey: 'nope' }).success).toBe(
      false
    );
  });

  it('rejects a request outside the bounded length', () => {
    expect(clientRequestSchema.safeParse({ request: 'ab', idempotencyKey: KEY }).success).toBe(false);
    expect(
      clientRequestSchema.safeParse({ request: 'x'.repeat(301), idempotencyKey: KEY }).success
    ).toBe(false);
  });

  it('builds a server-derived envelope with a deterministic request digest', () => {
    const now = new Date('2026-11-20T00:00:00.000Z');
    const envelope = buildEnvelope({
      request: REQUEST,
      idempotencyKey: KEY,
      workspace: 'synthetic-a',
      owner: 'demo',
      sourceDigest: SOURCE,
      now,
      jobId: '11111111-1111-4111-8111-111111111111'
    });
    expect(envelope.workspace).toBe('synthetic-a');
    expect(envelope.owner).toBe('demo');
    expect(envelope.requestDigest).toBe(requestDigest(REQUEST));
    expect(envelope.createdAt).toBe('2026-11-20T00:00:00.000Z');
    expect(parseEnvelope(envelope)).toEqual(envelope);
  });

  it('keeps canonical JSON stable regardless of key order', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ z: [3, { b: 2, a: 1 }] })).toBe(
      canonicalJson({ z: [3, { a: 1, b: 2 }] })
    );
  });

  it('changes the envelope digest when any bound field changes', () => {
    const base = buildEnvelope({
      request: REQUEST,
      idempotencyKey: KEY,
      workspace: 'synthetic-a',
      owner: 'demo',
      sourceDigest: SOURCE,
      now: new Date('2026-11-20T00:00:00.000Z'),
      jobId: '11111111-1111-4111-8111-111111111111'
    });
    const tampered = { ...base, owner: 'attacker' };
    expect(envelopeDigest(tampered)).not.toBe(envelopeDigest(base));
  });

  it('rejects a malformed envelope', () => {
    expect(() =>
      parseEnvelope({
        envelopeVersion: 2,
        jobId: 'not-a-uuid',
        workspace: 'synthetic-a',
        owner: 'demo',
        request: REQUEST,
        idempotencyKey: KEY,
        requestDigest: 'sha256:bad',
        sourceDigest: SOURCE,
        createdAt: 'not-a-date'
      })
    ).toThrow();
  });

  it('rejects forbidden fields through the explicit guard', () => {
    expect(() => rejectForbiddenClientFields({ request: REQUEST, idempotencyKey: KEY, status: 'REVIEW_READY' })).toThrow(
      /forbidden/
    );
    expect(() => rejectForbiddenClientFields({ request: REQUEST, idempotencyKey: KEY })).not.toThrow();
  });
});
