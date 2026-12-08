import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const source = join(process.cwd(), 'life-os-codex-handoff/legacy/phase0-skeleton');
function digest(dir) {
  const hash = createHash('sha256');
  function walk(path) {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) walk(file);
      else hash.update(relative(dir, file)).update(readFileSync(file));
    }
  }
  walk(dir); return hash.digest('hex');
}
const before = digest(source);
const temp = mkdtempSync(join(tmpdir(), 'life-os-legacy-'));
try {
  cpSync(source, temp, { recursive: true });
  const compiler = join(process.cwd(), 'node_modules/.bin');
  for (const task of ['verify', 'demo']) {
    const result = spawnSync('npm', ['run', task], { cwd: temp, env: { ...process.env, PATH: `${compiler}:${process.env.PATH}` }, encoding: 'utf8' });
    process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '');
    if (result.status !== 0) throw new Error(`legacy ${task} failed: ${result.status}`);
  }
  if (digest(source) !== before) throw new Error('historical reference changed');
  console.log(`Legacy unchanged: sha256:${before}`);
} finally { rmSync(temp, { recursive: true, force: true }); }
