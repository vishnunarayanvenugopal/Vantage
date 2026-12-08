import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
const directory = 'evidence/phase-1/completion';
mkdirSync(directory, { recursive: true });
const commands = ['build', 'lint', 'typecheck', 'test', 'demo:health', 'verify:legacy', 'verify:web', 'verify:health-journal'];
const results = [];
for (const command of commands) {
    console.log('Running pnpm ' + command);
    const started = Date.now();
    const result = spawnSync('pnpm', [command], { encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
    writeFileSync(directory + '/' + command.replaceAll(':', '-') + '.log', (result.stdout ?? '') + (result.stderr ?? ''));
    results.push({ command: 'pnpm ' + command, exitCode: result.status, elapsedMs: Date.now() - started });
    if (result.status !== 0)
        break;
}
const status = results.length === commands.length && results.every(r => r.exitCode === 0) ? 'PASS' : 'FAIL';
writeFileSync(directory + '/checks.json', JSON.stringify({ status, results }, null, 2) + '\n');
console.log(JSON.stringify({ status, results }, null, 2));
if (status !== 'PASS')
    process.exitCode = 1;
