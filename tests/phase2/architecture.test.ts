import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Architecture guard for the Phase 2 trust/runtime correction.
//
// These assertions fail if apps/phase2-builder reintroduces a second authority:
// a job-state store, a lease/slot implementation, a private-key signer, a direct
// REVIEW_READY assignment or an alternative finalization path.

const PHASE2 = join(process.cwd(), 'apps/phase2-builder/src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('phase 2 single-authority architecture', () => {
  it('does not keep a JSON/lease job-state runtime', () => {
    const files = sourceFiles(PHASE2);
    expect(files.some((file) => file.endsWith('/runtime.ts'))).toBe(false);
    for (const file of files) {
      const text = read(file);
      expect(text).not.toMatch(/class BuildJobStore/);
      expect(text).not.toMatch(/jobs\.json/);
      expect(text).not.toMatch(/slot\.json/);
      expect(text).not.toMatch(/function claimSlot/);
      expect(text).not.toMatch(/function heartbeat/);
      expect(text).not.toMatch(/function releaseSlot/);
    }
  });

  it('keeps the private-key signer in the verifier process only', () => {
    const files = sourceFiles(PHASE2);
    for (const file of files) {
      if (file.endsWith('/signer.ts') || file.endsWith('/verifier-process.ts')) continue;
      expect(read(file)).not.toMatch(/from '\.\/signer\.js'/);
    }
  });

  it('delegates REVIEW_READY assignment to the AR1A durable finalizer', () => {
    const files = sourceFiles(PHASE2);
    for (const file of files) {
      // revision.ts is the executable verifier and only attempts a direct
      // update as a negative test that must be rejected by the database role.
      if (file.endsWith('/revision.ts')) continue;
      const text = read(file);
      // Allow reading/asserting the status, but not assigning it.
      expect(text).not.toMatch(/SET\s+status\s*=\s*'REVIEW_READY'/i);
      expect(text).not.toMatch(/status:\s*'REVIEW_READY'/);
      expect(text).not.toMatch(/UPDATE agent_jobs[^`]*REVIEW_READY/i);
    }
    const adapter = read(join(PHASE2, 'ar1a-adapter.ts'));
    expect(adapter).toMatch(/finalizeReviewReady/);
    expect(adapter).not.toMatch(/UPDATE agent_jobs[^`]*REVIEW_READY/i);
  });

  it('delegates verify and demo entry points to the corrected pipeline', () => {
    for (const name of ['verify.ts', 'demo.ts']) {
      const text = read(join(PHASE2, name));
      expect(text).toMatch(/import '\.\/revision\.js'/);
      expect(text).not.toMatch(/BuildJobStore/);
      expect(text).not.toMatch(/from '\.\/runtime\.js'/);
    }
  });
});
