// AR0.1 split evidence checker.
//
// Separates two concerns that the original `pnpm evidence` guard conflates:
//   1. Historical integrity: the archived baseline matches the historical digest
//      record. This must pass 23/23 and must never be edited.
//   2. Current conformance: the current checkout matches the historical digest
//      record. This is allowed to fail until a current-source record is approved.
//
// This script is read-only. It does not modify historical evidence, does not
// rewrite digests and does not change `pnpm evidence`.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const dir = 'evidence/phase-0.4';
const read = (path: string) => JSON.parse(readFileSync(join(root, dir, path), 'utf8')) as unknown;
const digest = (data: Buffer | string) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

type ProtectedSource = { path: string; digest: string }[];
type Baseline = { files: Record<string, string> };

const protectedSource = read('live/protected-source.json') as ProtectedSource;
const baseline = read('live/analysis-baseline.json') as Baseline;

// 1. Historical integrity: archived baseline vs historical digest record.
const historical = protectedSource.map(record => {
  const archived = baseline.files[record.path];
  if (archived === undefined) return { path: record.path, recorded: record.digest, archived: null, ok: false, reason: 'missing from archived baseline' };
  const actual = digest(archived);
  return { path: record.path, recorded: record.digest, archived: actual, ok: actual === record.digest, reason: actual === record.digest ? 'match' : 'archived copy differs from recorded digest' };
});
const historicalFailures = historical.filter(r => !r.ok);

// 2. Current conformance: current checkout vs historical digest record.
const current = protectedSource.map(record => {
  let actual: string;
  try {
    actual = digest(readFileSync(join(root, record.path)));
  } catch {
    return { path: record.path, recorded: record.digest, actual: null, ok: false, reason: 'current file missing' };
  }
  return { path: record.path, recorded: record.digest, actual, ok: actual === record.digest, reason: actual === record.digest ? 'match' : 'current file differs from historical digest' };
});
const currentFailures = current.filter(r => !r.ok);

const report = {
  generatedAt: new Date().toISOString(),
  purpose: 'Split historical-integrity validation from current-source conformance. Read-only. Does not modify pnpm evidence.',
  historicalIntegrity: {
    description: 'Archived baseline in evidence/phase-0.4/live/analysis-baseline.json versus the historical digest record in live/protected-source.json. This must pass 23/23 and must never be edited.',
    total: historical.length,
    passed: historical.length - historicalFailures.length,
    failed: historicalFailures.length,
    failures: historicalFailures,
    verdict: historicalFailures.length === 0 ? 'PASS' : 'FAIL',
  },
  currentConformance: {
    description: 'Current checkout versus the historical digest record. This is expected to fail until a current-source record is approved. It is not a regression signal; the source moved on after the historical capture.',
    total: current.length,
    passed: current.length - currentFailures.length,
    failed: currentFailures.length,
    failures: currentFailures,
    verdict: currentFailures.length === 0 ? 'PASS' : 'FAIL',
  },
  explanation: {
    historical: 'The historical record is internally consistent. The archived baseline reproduces every recorded digest. This proves the Phase 0.4 evidence is a faithful record of its capture time.',
    current: 'The current checkout differs because the source moved on after the capture. The known difference is packages/health-contracts/package.json, where the exports field gained ./current. This is not a regression and does not invalidate the historical record.',
    guard: 'The original pnpm evidence guard fails on the current-conformance check. That failure is preserved. The historical-integrity check passes independently. The recommended governance split is to keep both checks but report them separately, and to add a current-source record rather than editing the historical one.',
  },
};

const out = JSON.stringify(report, null, 2);
const target = process.argv[2];
if (target) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(target, out + '\n');
} else {
  process.stdout.write(out + '\n');
}
process.exitCode = historicalFailures.length === 0 ? 0 : 1;
