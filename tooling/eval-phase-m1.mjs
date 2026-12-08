import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratchDir = mkdtempSync(join(tmpdir(), 'eval-phase-m1-'));

const zeroTokenEnv = {
  ...process.env,
  OPENAI_API_KEY: '',
  ANTHROPIC_API_KEY: '',
  GEMINI_API_KEY: '',
  GOOGLE_API_KEY: '',
  LIFE_OS_MODEL_COMMAND: ''
};

const gates = [
  {
    id: 'no-subject-guard',
    target: 'tests/no-subject-in-generic-code.test.ts',
    kind: 'vitest'
  },
  {
    id: 'body-building-dashboard',
    target: 'tests/regions-dashboard.test.ts',
    kind: 'vitest'
  },
  {
    id: 'calm-life-ui-legos',
    target: 'tests/focus-now-lego.test.ts',
    kind: 'vitest'
  },
  {
    id: 'modern-ui-legos-perf',
    target: 'tests/modern-ui-legos-perf.test.ts',
    kind: 'vitest'
  },
  {
    id: 'life-compass-page-spec',
    target: 'tests/ambition-page.test.ts',
    kind: 'vitest'
  },
  {
    id: 'mobile-auth-security-compliance',
    target: 'tests/phase-m1-mobile-auth.test.ts',
    kind: 'vitest'
  },
  {
    id: 'mobile-viewport-offline',
    target: 'tests/phase-m1-mobile-viewport.test.ts',
    kind: 'vitest'
  },
  {
    id: 'responsive-dashboards-no-overlap',
    target: 'tests/responsive-dashboards-mobile.test.ts',
    kind: 'vitest'
  },
  {
    id: 'chat-harness-streaming-cache',
    target: 'tests/chat-harness-streaming-cache.test.ts',
    kind: 'vitest'
  },
  {
    id: 'scripted-conversation-split',
    target: 'tests/split-across.test.ts',
    kind: 'vitest'
  },
  {
    id: 'scripted-turn-claims',
    target: 'tests/turn-claim.test.ts',
    kind: 'vitest'
  }
];

function runGate(gate) {
  const started = Date.now();
  if (gate.kind === 'vitest') {
    const jsonOut = join(scratchDir, `${gate.id}.json`);
    const result = spawnSync(
      'corepack',
      ['pnpm', 'exec', 'vitest', 'run', gate.target, '--reporter=default', '--reporter=json', `--outputFile=${jsonOut}`],
      { cwd: rootDir, env: zeroTokenEnv, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }
    );
    const elapsedMs = Date.now() - started;
    let testCount = 0;
    let passedCount = 0;
    if (existsSync(jsonOut)) {
      try {
        const parsed = JSON.parse(readFileSync(jsonOut, 'utf8'));
        testCount = Number(parsed.numTotalTests ?? 0);
        passedCount = Number(parsed.numPassedTests ?? 0);
      } catch {
        /* fallback to exit status */
      }
    }
    const passed = result.status === 0 && testCount > 0 && passedCount === testCount;
    if (!passed) {
      console.error(`\n[${gate.id}] FAILED:\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
    }
    return {
      gate: gate.id,
      target: gate.target,
      status: passed ? 'PASS' : 'FAIL',
      testCount: passedCount,
      elapsedMs,
      llmTokensUsed: 0
    };
  }

  const result = spawnSync(
    'corepack',
    ['pnpm', 'verify:conversation'],
    { cwd: rootDir, env: zeroTokenEnv, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }
  );
  const elapsedMs = Date.now() - started;
  let checkCount = 0;
  const stdout = result.stdout ?? '';
  const match = /\{\s*"status"\s*:\s*"PASS"[\s\S]*\}/.exec(stdout);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      checkCount = Number(parsed.count ?? (Array.isArray(parsed.checks) ? parsed.checks.length : 0));
    } catch {
      /* fallback */
    }
  }
  const passed = result.status === 0 && checkCount > 0;
  if (!passed) {
    console.error(`\n[${gate.id}] FAILED:\n${stdout}\n${result.stderr ?? ''}`);
  }
  return {
    gate: gate.id,
    target: gate.target,
    status: passed ? 'PASS' : 'FAIL',
    testCount: checkCount,
    elapsedMs,
    llmTokensUsed: 0
  };
}

try {
  const results = [];
  for (const gate of gates) {
    results.push(runGate(gate));
  }

  const allPassed = results.every(item => item.status === 'PASS');
  const totalTests = results.reduce((sum, item) => sum + item.testCount, 0);
  const totalElapsedMs = results.reduce((sum, item) => sum + item.elapsedMs, 0);

  const summary = {
    phase: 'Phase M1 — Mobile-Ready Web, Auth & App Store Compliance',
    overallStatus: allPassed ? 'PASS' : 'FAIL',
    gatesPassed: `${results.filter(item => item.status === 'PASS').length}/${results.length}`,
    totalTests,
    totalElapsedMs,
    llmTokensUsed: 0,
    gates: results
  };

  console.log('# Phase M1 Zero-Token Release Gate Scorecard\n');
  console.log('| Gate | Target | Status | Checks / Tests | Elapsed (ms) | LLM Tokens |');
  console.log('|---|---|---|---:|---:|---:|');
  for (const row of results) {
    console.log(`| \`${row.gate}\` | \`${row.target}\` | **${row.status}** | ${row.testCount} | ${row.elapsedMs} | ${row.llmTokensUsed} |`);
  }
  console.log(`| **Total** | **${results.length} sequential gates** | **${summary.overallStatus}** | **${totalTests}** | **${totalElapsedMs}** | **0** |\n`);
  console.log('```json');
  console.log(JSON.stringify(summary, null, 2));
  console.log('```');

  if (!allPassed) process.exitCode = 1;
} finally {
  rmSync(scratchDir, { recursive: true, force: true });
}
