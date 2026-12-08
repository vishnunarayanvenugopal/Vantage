import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const source = (path: string) => readFileSync(join(root, 'apps/agent-runtime/src', path), 'utf8');

const workerFacing = [
  'worker.ts',
  'request.ts',
  'store.ts',
  'tools.ts',
  'synthetic.ts',
  'manifest.ts',
  'state-machine.ts',
  'cancellation.ts',
  'lease.ts'
];

describe('AR1A verifier key custody', () => {
  it('keeps key creation and signing out of worker-facing modules', () => {
    for (const file of workerFacing) {
      const text = source(file);
      expect(text, `${file} must not import signer.js`).not.toMatch(/from '\.\/signer\.js'/);
      expect(text, `${file} must not create a keypair`).not.toMatch(/createVerifierKeypair/);
      expect(text, `${file} must not create a signer`).not.toMatch(/createVerifierSigner/);
      expect(text, `${file} must not call sign(`).not.toMatch(/[^a-zA-Z]sign\(/);
    }
  });

  it('keeps the private key in the separate verifier process', () => {
    const verifier = source('verifier-process.ts');
    expect(verifier).toMatch(/from '\.\/signer\.js'/);
    expect(verifier).toMatch(/createVerifierKeypair/);
    expect(verifier).toMatch(/createVerifierSigner/);
    const worker = source('worker.ts');
    expect(worker).not.toMatch(/keypair/i);
    expect(worker).not.toMatch(/privateKey/i);
  });

  it('defines a strict versioned verifier protocol', async () => {
    const protocol = await import('../../apps/agent-runtime/src/verifier-protocol.js');
    expect(protocol.VERIFIER_PROTOCOL_VERSION).toBe(1);
    expect(protocol.VERIFIER_MAX_REQUEST_BYTES).toBeGreaterThan(0);
    expect(() =>
      protocol.parseVerifierRequest({
        protocolVersion: 1,
        requestId: 'not-a-uuid',
        extra: true
      })
    ).toThrow();
  });

  it('does not expose signer helpers from the verification module', async () => {
    const manifest = await import('../../apps/agent-runtime/src/manifest.js');
    expect('createVerifierKeypair' in manifest).toBe(false);
    expect('createVerifierSigner' in manifest).toBe(false);
  });
});
