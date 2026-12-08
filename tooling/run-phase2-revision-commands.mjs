import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Required-command runner for the Phase 2 trust/runtime correction.
//
// It executes each command in the handoff's section 15, captures complete
// stdout/stderr, records the actual exit code and writes the log under
// evidence/adaptive-platform/phase-2-revision/commands/. It never invents a
// result: a command that exits non-zero is recorded as non-zero and the summary
// names it. Known historical failures are annotated, not hidden.

const ROOT = process.cwd();
const OUT = join(ROOT, 'evidence/adaptive-platform/phase-2-revision/commands');
mkdirSync(OUT, { recursive: true });

const commands = [
  { id: 'build', command: 'pnpm', args: ['build'], required: true },
  { id: 'lint', command: 'pnpm', args: ['lint'], required: true },
  { id: 'typecheck', command: 'pnpm', args: ['typecheck'], required: true },
  { id: 'test', command: 'pnpm', args: ['test'], required: true },
  { id: 'demo-health', command: 'pnpm', args: ['demo:health'], required: true },
  { id: 'verify-web', command: 'pnpm', args: ['verify:web'], required: true },
  { id: 'verify-evolution', command: 'pnpm', args: ['verify:evolution'], required: true },
  { id: 'verify-agent-runtime', command: 'pnpm', args: ['verify:agent-runtime'], required: true },
  { id: 'demo-agent-runtime', command: 'pnpm', args: ['demo:agent-runtime'], required: true },
  { id: 'verify-phase2-builder', command: 'pnpm', args: ['verify:phase2-builder'], required: true },
  { id: 'demo-phase2-builder', command: 'pnpm', args: ['demo:phase2-builder'], required: true },
  { id: 'evidence', command: 'pnpm', args: ['evidence'], required: true },
  { id: 'ar0-1-consistency', command: 'node', args: ['--import', 'tsx', 'tooling/ar0-1/consistency-check.ts'], required: true },
  { id: 'ar0-1-negative', command: 'node', args: ['--import', 'tsx', 'tooling/ar0-1/negative-checks.ts'], required: true },
  { id: 'ar0-1-split-evidence', command: 'node', args: ['--import', 'tsx', 'tooling/ar0-1/split-evidence-check.ts'], required: true },
  { id: 'verify-phase2-revision', command: 'pnpm', args: ['verify:phase2-revision'], required: true }
];

// Historical/known non-zero commands whose failure is documented in the
// correction report rather than treated as a regression.
const knownHistorical = new Set(['evidence']);

function run(command, args) {
  return new Promise((resolve) => {
    const startedAt = new Date().toISOString();
    const child = spawn(command, args, {
      cwd: ROOT,
      env: { ...process.env, CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      const text = String(chunk);
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderr += text;
      process.stderr.write(text);
    });
    child.on('close', (code, signal) => {
      resolve({
        startedAt,
        completedAt: new Date().toISOString(),
        exitCode: code,
        signal,
        stdout,
        stderr
      });
    });
  });
}

const summary = [];
for (const entry of commands) {
  process.stdout.write(`\n=== ${entry.id}: ${entry.command} ${entry.args.join(' ')} ===\n`);
  const result = await run(entry.command, entry.args);
  const log = `$ ${entry.command} ${entry.args.join(' ')}\n` +
    `startedAt: ${result.startedAt}\n` +
    `completedAt: ${result.completedAt}\n` +
    `exitCode: ${result.exitCode}\n` +
    `signal: ${result.signal ?? 'none'}\n\n` +
    `--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`;
  writeFileSync(join(OUT, `${entry.id}.log`), log);
  summary.push({
    id: entry.id,
    command: `${entry.command} ${entry.args.join(' ')}`,
    exitCode: result.exitCode,
    signal: result.signal,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    knownHistorical: knownHistorical.has(entry.id),
    log: `commands/${entry.id}.log`
  });
}

const failed = summary.filter((item) => item.exitCode !== 0);
const unexpected = failed.filter((item) => !item.knownHistorical);
writeFileSync(
  join(OUT, 'commands.json'),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      total: summary.length,
      failed: failed.length,
      unexpectedFailures: unexpected.length,
      commands: summary
    },
    null,
    2
  )
);

process.stdout.write(`\n=== commands summary ===\n`);
for (const item of summary) {
  process.stdout.write(`${item.exitCode === 0 ? 'OK  ' : 'FAIL'} ${item.id} exit=${item.exitCode}${item.knownHistorical ? ' (known historical)' : ''}\n`);
}
process.stdout.write(`\n${failed.length} non-zero command(s), ${unexpected.length} unexpected.\n`);
process.exitCode = unexpected.length === 0 ? 0 : 1;
