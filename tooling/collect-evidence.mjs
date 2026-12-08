import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const dir = 'evidence/phase-0.1'; mkdirSync(dir, { recursive: true });
const steps = [
  ['legacy', ['run', 'verify:legacy']], ['build', ['run', 'build']], ['lint', ['run', 'lint']],
  ['typecheck', ['run', 'typecheck']], ['tests', ['run', 'test']], ['demo', ['run', 'demo:health']]
];
const commands = [];
for (const [label, args] of steps) {
  const start = Date.now();
  const result = spawnSync('pnpm', args, { encoding: 'utf8', timeout: 120000 });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const path = label === 'legacy' ? 'evidence/phase-0.0/legacy.log' : `${dir}/${label}.log`;
  writeFileSync(path, output);
  commands.push({ command: `pnpm ${args.join(' ')}`, exitCode: result.status, elapsedMs: Date.now() - start, log: path, error: result.error?.message ?? null });
  console.log(`${label}: exit=${result.status}, log=${path}`);
  if (label === 'demo' && result.status === 0) {
    // Package managers can write script banners. Keep the JSON payload separately.
    const begin = result.stdout.indexOf('{');
    writeFileSync(`${dir}/demo.json`, JSON.stringify(JSON.parse(result.stdout.slice(begin)), null, 2)+'\n');
  }
}
const manifest = spawnSync(process.execPath, ['--import', 'tsx', 'tooling/manifest-report.ts'], { encoding: 'utf8', timeout: 30000 });
if (manifest.status !== 0) throw new Error(manifest.stderr);
writeFileSync(`${dir}/artifacts.json`, manifest.stdout);
function files(path) {
  return readdirSync(path, { withFileTypes: true }).flatMap(e => e.name === 'node_modules' ? [] : e.isDirectory() ? files(join(path, e.name)) : [join(path, e.name)]);
}
const paths = [...['packages', 'apps', 'tests', 'tooling', 'docs'].flatMap(files), 'README.md', 'AGENTS.md', '.env.example', '.gitignore', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'tsconfig.build.json', 'eslint.config.js', 'vitest.config.ts'].sort();
const inventory = paths.map(path => ({ path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }));
const sourceDigest = `sha256:${createHash('sha256').update(JSON.stringify(inventory)).digest('hex')}`;
writeFileSync(`${dir}/source-inventory.json`, JSON.stringify({ sourceDigest, algorithm: 'sha256 of JSON.stringify(sorted path/sha256 records)', files: inventory }, null, 2)+'\n');
const git = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
const versions = { node: process.version, pnpm: spawnSync('pnpm', ['--version'], { encoding: 'utf8' }).stdout.trim(), typescript: spawnSync('pnpm', ['exec', 'tsc', '--version'], { encoding: 'utf8' }).stdout.trim() };
const result = { generatedAt: new Date().toISOString(), scope: 'Phase 0.1 local checks only; human review pending', technicalGate: commands.every(c => c.exitCode === 0) ? 'PASS' : 'FAIL', sourceCommit: git.status === 0 ? git.stdout.trim() : null, sourceDigest, versions, fullSuite: true, commands, manifestInventoryExitCode: manifest.status };
writeFileSync(`${dir}/commands.json`, JSON.stringify(result, null, 2)+'\n');
console.log(`Technical gate: ${result.technicalGate}; ${sourceDigest}`);
if (result.technicalGate !== 'PASS') process.exitCode = 1;
