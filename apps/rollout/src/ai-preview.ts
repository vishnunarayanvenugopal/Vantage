import assert from 'node:assert/strict';
import { chmodSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { contracts, foodEntry } from '@life-os/health-contracts';
import { VerificationSession, type Verification } from '../../builder/src/verification.js';
import { validatePatch } from '../../builder/src/contracts.js';
import { candidateImpact } from '../../builder/src/impact.js';
import { artifactDigest, checkEligibility, sha } from '../../sandbox-runner/src/integrity.js';
import { capture } from '../../../tooling/impact-cli/src/snapshot.js';

const trialRoot = 'evidence/phase-0.4/novel-kilograms';
const trial = trialRoot + '/01-kilograms-lego-r1/attempt-1';
const suite = 'governance/phase-0.4/protected-suite-kilograms.json';
export type CreateFood = z.output<typeof contracts['food.create']['input']>;

export async function preparePreview(root: string, destination: string) {
  const original = JSON.parse(readFileSync(trial + '/verification.json', 'utf8')) as Verification;
  const source = JSON.parse(readFileSync(trial + '.json', 'utf8'));
  const protocol = JSON.parse(readFileSync(trialRoot + '/protocol.json', 'utf8'));
  assert.equal(source.generation.model, 'deepseek/deepseek-v4.1-flash-1017');
  assert.equal(original.trust.publicKey, readFileSync(trialRoot + '/trusted-snapshot/public-key.pem', 'utf8'));
  const originalDigest = artifactDigest(trial + '/candidate');
  checkEligibility(original.envelope, { ...original.trust, candidateDigest: originalDigest, now: original.envelope.payload.createdAt + 1 });

  const patch = validatePatch(source.generation.text);
  assert.equal(patch.action, 'patch');
  const candidateCode = patch.files.find(file => file.path === 'src/food.mjs')!.content;
  const impact = candidateImpact(capture(process.cwd()), candidateCode);
  const session = await VerificationSession.create(root, join(destination, 'trusted-snapshot'), suite);
  const verified = await session.verify(patch, protocol.taskSpecs[0].baseline, impact);
  assert.equal(verified.artifactDigest, originalDigest, 'fresh artifact must match the original AI artifact');
  assert.equal(verified.status, 'VERIFIED_AWAITING_HUMAN_REVIEW');

  function eligibility() {
    const digest = artifactDigest(verified.candidate);
    return checkEligibility(verified.envelope, { ...verified.trust, candidateDigest: digest });
  }
  eligibility();
  assert.throws(() => checkEligibility(verified.envelope, { ...verified.trust, now: verified.envelope.payload.expiresAt }), /expired/);
  assert.throws(() => checkEligibility({ ...verified.envelope, signature: 'Zm9yZ2Vk' }, verified.trust), /untrusted/);
  cpSync(verified.candidate, join(destination, 'candidate'), { recursive: true });
  writeFileSync(join(destination, 'verification.json'), JSON.stringify(verified, null, 2));
  writeFileSync(join(destination, 'impact-report.json'), JSON.stringify(impact, null, 2));
  const executions: { artifactDigest: string; harnessDigest: string; durationMs: number; inspect: unknown }[] = [];
  const harness = join(root, 'harness.mjs');
  const harnessDigest = sha(readFileSync(harness));
  return {
    artifactDigest: originalDigest, impact, executions,
    async calculate(input: CreateFood) {
      eligibility();
      assert.equal(sha(readFileSync(harness)), harnessDigest);
      const run = await session.sandbox.run('candidate', [
        { source: verified.candidate, target: '/candidate' }, { source: harness, target: '/tools/harness.mjs' }
      ], '/tools/harness.mjs', JSON.stringify(input));
      eligibility();
      assert.equal(run.exitCode, 0);
      assert(!run.timedOut && !run.outputExceeded && !run.oomKilled);
      executions.push({ artifactDigest: originalDigest, harnessDigest, durationMs: run.durationMs, inspect: run.inspect });
      const output = JSON.parse(run.stdout);
      assert.equal(output.kind, 'result');
      const entry = foodEntry.parse(output.value);
      assert.equal(entry.id, `candidate-${input.idempotencyKey}`);
      return entry;
    },
    replaceStagedBytesForTest() {
      const path = join(verified.candidate, 'src/food.mjs');
      chmodSync(path, 0o644);
      writeFileSync(path, '/* planted artifact change */\n', { flag: 'a' });
      chmodSync(path, 0o444);
      assert.throws(eligibility, /binding mismatch/);
    }
  };
}
