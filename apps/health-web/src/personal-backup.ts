import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import {
  buildManifest,
  compareManifests,
  encryptBackup,
  restoreIntoFreshContainer,
  stopRestoreContainer,
  type PersonalManifest
} from './personal-restore.js';

const configPath = resolve(process.env.LIFE_OS_PERSONAL_CONFIG ?? join(homedir(), '.life-os', 'personal-runtime.json'));
const command = process.argv[2] ?? 'status';

if (!existsSync(configPath)) {
  if (command === 'status') {
    console.log(JSON.stringify({ mode: 'personal', configured: false, configPath }, null, 2));
    process.exit(0);
  }
  throw new Error('Personal runtime is not configured. Run pnpm personal:start with LIFE_OS_PERSONAL_PASSWORD set.');
}

const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
  mode: string;
  container: string;
  workspace: string;
  dbOwner?: string;
  dbRuntime?: string;
};
if (config.mode !== 'personal') throw new Error('Backup requires a personal runtime configuration.');

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const backupDir = resolve(process.env.LIFE_OS_PERSONAL_BACKUP_DIR ?? join(homedir(), '.life-os', 'backups'));
mkdirSync(backupDir, { recursive: true, mode: 0o700 });
if ((statSync(backupDir).mode & 0o077) !== 0) throw new Error('Backup directory must be owner-only.');

if (command === 'status') {
  console.log(JSON.stringify({ mode: 'personal', workspace: config.workspace, container: config.container, backupDir }, null, 2));
  process.exit(0);
}

if (command === 'backup') {
  const backupKey = process.env.LIFE_OS_PERSONAL_BACKUP_KEY;
  if (!backupKey) throw new Error('Set LIFE_OS_PERSONAL_BACKUP_KEY (at least 16 characters) to create an encrypted backup.');
  const raw = join(backupDir, `.life-os-${process.pid}.dump`);
  const target = join(backupDir, `${new Date().toISOString().replaceAll(':', '-')}.dump.enc`);
  try {
    docker('exec', config.container, 'pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/life-os-personal.dump', 'postgres');
    docker('cp', `${config.container}:/tmp/life-os-personal.dump`, raw);
    const envelope = encryptBackup(readFileSync(raw), backupKey);
    writeFileSync(target, JSON.stringify(envelope), { mode: 0o600 });
  } finally {
    if (existsSync(raw)) unlinkSync(raw);
    try { docker('exec', config.container, 'rm', '-f', '/tmp/life-os-personal.dump'); } catch { /* container may be unavailable */ }
  }
  const digest = createHash('sha256').update(readFileSync(target)).digest('hex');

  // Record a value-free manifest beside the encrypted backup so a restore can
  // reconcile against the state at backup time. It contains counts and sums
  // only, never record values or the key.
  let manifest: PersonalManifest | null = null;
  if (config.dbOwner) {
    const port = Number(docker('port', config.container, '5432/tcp').split(':').at(-1));
    const pool = new Pool({ connectionString: `postgres://postgres:${config.dbOwner}@127.0.0.1:${port}/postgres`, connectionTimeoutMillis: 1_000 });
    try {
      manifest = await buildManifest(pool);
      writeFileSync(`${target}.manifest.json`, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    } finally {
      await pool.end();
    }
  }
  console.log(JSON.stringify({
    status: 'PASS',
    file: target,
    digest: `sha256:${digest}`,
    manifest: manifest ? `${target}.manifest.json` : null,
    encrypted: true,
    note: 'Backup key is required for restore and is never stored in the repository or the backup.'
  }, null, 2));
  process.exit(0);
}

if (command === 'restore') {
  const source = process.argv[3];
  if (!source) throw new Error('Usage: pnpm personal:backup restore /absolute/path/to/dump.enc');
  const resolved = resolve(source);
  if (!resolved.startsWith(backupDir + '/')) throw new Error('Restore source must be inside the owner-only backup directory.');
  const backupKey = process.env.LIFE_OS_PERSONAL_BACKUP_KEY;
  if (!backupKey) throw new Error('Set LIFE_OS_PERSONAL_BACKUP_KEY to restore.');
  const manifestPath = `${resolved}.manifest.json`;
  const expected = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as PersonalManifest) : null;
  const result = await restoreIntoFreshContainer({ encryptedFile: resolved, key: backupKey });
  try {
    const differences = expected ? compareManifests(expected, result.manifest) : [];
    if (differences.length) throw new Error(`restore reconciliation failed: ${differences.join('; ')}`);
    console.log(JSON.stringify({
      status: 'PASS',
      container: result.container,
      port: result.port,
      manifestDigest: result.manifest.digest,
      reconciled: Boolean(expected),
      differences: differences.length
    }, null, 2));
  } finally {
    stopRestoreContainer(result.container);
  }
  process.exit(0);
}

throw new Error(`Unknown command: ${command}`);
