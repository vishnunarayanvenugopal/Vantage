import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CommandBuilder } from '../../apps/builder/src/command-provider.js';

const transportPath = fileURLToPath(new URL('../../apps/health-web/src/composer-transport.mjs', import.meta.url));

function runTransport(payload: unknown, pathValue: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [transportPath], {
      env: { ...process.env, PATH: pathValue },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe('model transport', () => {
  it('includes stderr when the child exits non-zero and keeps the prompt off argv', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'life-os-transport-'));
    const recordPath = join(dir, 'record.json');
    const script = join(dir, 'child.mjs');
    await writeFile(script, `
import { writeFileSync } from 'node:fs';
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ argv: process.argv, stdin: raw }));
process.stderr.write('upstream said unauthorized 401\\n');
process.exit(3);
`);
    try {
      const builder = new CommandBuilder([process.execPath, script], 'demo-model', 5_000);
      await expect(builder.generate([{ role: 'user', content: 'secret-line' }], 1)).rejects.toThrow(/unauthorized 401/);
      const record = JSON.parse(await readFile(recordPath, 'utf8')) as { argv: string[]; stdin: string };
      expect(record.argv.join('\n')).not.toContain('secret-line');
      expect(record.stdin).toContain('secret-line');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes the prompt to opencode as a file path, not as an argument', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'life-os-opencode-'));
    const bin = join(dir, 'bin');
    const recordPath = join(dir, 'argv.json');
    await mkdir(bin);
    await writeFile(join(bin, 'opencode'), `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const fileFlag = argv.indexOf('--file');
const filePath = fileFlag >= 0 ? argv[fileFlag + 1] : '';
const fileText = filePath ? readFileSync(filePath, 'utf8') : '';
writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ argv, fileHasSecret: fileText.includes('secret-line') }));
process.stderr.write('session note\\nunauthorized 401\\n');
process.exit(1);
`, { mode: 0o755 });
    try {
      const result = await runTransport({
        model: 'provider/test-model',
        messages: [{ role: 'user', content: 'secret-line' }]
      }, `${bin}${delimiter}${process.env.PATH ?? ''}`);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('unauthorized 401');
      expect(result.stderr).not.toContain('secret-line');
      expect(result.stdout).not.toContain('secret-line');
      const record = JSON.parse(await readFile(recordPath, 'utf8')) as { argv: string[]; fileHasSecret: boolean };
      expect(record.argv.join('\n')).not.toContain('secret-line');
      expect(record.argv).toContain('--file');
      expect(record.argv).toContain('json');
      expect(record.fileHasSecret).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
