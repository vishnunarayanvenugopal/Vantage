import { describe, expect, it } from 'vitest';
import {
  createVerifierKeypair,
  createVerifierSigner
} from '../../apps/agent-runtime/src/signer.js';
import {
  manifestDigest,
  verifyManifest,
  type ManifestBindings
} from '../../apps/agent-runtime/src/manifest.js';
import type { ManifestPayload } from '../../apps/agent-runtime/src/contracts.js';

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const JOB = '11111111-1111-4111-8111-111111111111';

const bindings: ManifestBindings = {
  envelopeDigest: `sha256:${'1'.repeat(64)}`,
  sourceDigest: `sha256:${'2'.repeat(64)}`,
  planDigest: `sha256:${'3'.repeat(64)}`,
  artifactDigest: `sha256:${'4'.repeat(64)}`,
  toolRegistrationDigest: `sha256:${'5'.repeat(64)}`,
  policyDigest: `sha256:${'6'.repeat(64)}`,
  verifierSuiteDigest: `sha256:${'7'.repeat(64)}`,
  environmentDigest: `sha256:${'8'.repeat(64)}`,
  observationDigest: `sha256:${'9'.repeat(64)}`
};

function signed(
  overrides: Partial<ManifestBindings> = {},
  createdAt = NOW - 1000,
  expiresAt = NOW + 60_000
) {
  const keypair = createVerifierKeypair();
  const signer = createVerifierSigner(keypair);
  const payload: ManifestPayload = {
    manifestVersion: 1,
    jobId: JOB,
    ...bindings,
    ...overrides,
    result: 'PASS',
    synthetic: true,
    scope: 'local-synthetic',
    publication: 'absent',
    createdAt,
    expiresAt,
    runnerId: 'runner-ar1a'
  };
  return { keypair, signer, payload, envelope: signer.sign(payload) };
}

describe('AR1A signed artifact/evidence manifest', () => {
  it('verifies a correctly signed manifest', () => {
    const { keypair, payload, envelope } = signed();
    const result = verifyManifest(envelope, keypair.publicKey, bindings, JOB, NOW);
    expect(result.ok).toBe(true);
    expect(result.payload).toEqual(payload);
  });

  it('rejects a wrong signer', () => {
    const { envelope } = signed();
    const other = createVerifierKeypair();
    expect(verifyManifest(envelope, other.publicKey, bindings, JOB, NOW).ok).toBe(false);
  });

  it('rejects each manifest-bound digest class', () => {
    for (const field of Object.keys(bindings) as (keyof ManifestBindings)[]) {
      const { keypair, envelope } = signed({ [field]: `sha256:${'f'.repeat(64)}` });
      const result = verifyManifest(envelope, keypair.publicKey, bindings, JOB, NOW);
      expect(result.ok, `tampered ${field}`).toBe(false);
      expect(result.reason).toContain(`binding mismatch: ${field}`);
    }
  });

  it('rejects a manifest for another job', () => {
    const { keypair, envelope } = signed();
    const result = verifyManifest(envelope, keypair.publicKey, bindings, '22222222-2222-4222-8222-222222222222', NOW);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('binding mismatch: jobId');
  });

  it('rejects an expired manifest', () => {
    const { keypair, envelope } = signed({}, NOW - 120_000, NOW - 60_000);
    const result = verifyManifest(envelope, keypair.publicKey, bindings, JOB, NOW);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('expired');
  });

  it('changes the manifest digest when a bound field changes', () => {
    const { payload, envelope } = signed();
    const changed = { ...payload, artifactDigest: `sha256:${'a'.repeat(64)}` };
    expect(manifestDigest(envelope)).not.toBe(manifestDigest({ ...envelope, payload: changed }));
  });

  it('does not expose signing helpers through the verification module', async () => {
    const manifestModule = await import('../../apps/agent-runtime/src/manifest.js');
    expect('createVerifierKeypair' in manifestModule).toBe(false);
    expect('createVerifierSigner' in manifestModule).toBe(false);
  });
});
