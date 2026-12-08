import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { buildManifest, compareManifests, restoreIntoFreshContainer, stopRestoreContainer } from '../apps/health-web/src/personal-restore.js';

// Explicit operator operation. No migration runs when the personal web server
// starts. The same encrypted backup is restored and checked before --apply can
// change the active database schema. Domain rows are compared with an HMAC;
// their values never enter logs or evidence files.
const apply = process.argv.includes('--apply');
const stateDir = join(homedir(), '.life-os');
const config = JSON.parse(readFileSync(join(stateDir, 'personal-runtime.json'), 'utf8')) as {
  mode: string; container: string; volume: string; dbOwner: string; username: string; workspace: string;
};
if (config.mode !== 'personal' || config.container !== 'life-os-personal-db' ||
    config.volume !== 'life-os-personal-data' || !config.dbOwner || !config.username || !config.workspace)
  throw new Error('The active personal profile is not configured as expected.');

const keyDir = join(stateDir, 'keys');
const keyPath = join(keyDir, 'personal-backup.key');
mkdirSync(keyDir, { recursive: true, mode: 0o700 });
if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(48).toString('base64url') + '\n', { mode: 0o600 });
chmodSync(keyPath, 0o600);
const key = readFileSync(keyPath, 'utf8').trim();
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000 }).trim();
const mounted = docker('inspect', '--format', '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}', config.container);
if (mounted !== config.volume) throw new Error('The active personal volume does not match the profile.');
const binding = /^127\.0\.0\.1:(\d+)$/.exec(docker('port', config.container, '5432/tcp'));
if (!binding) throw new Error('The active personal database is not loopback bound.');
const active = new Pool({ connectionString: `postgres://postgres:${config.dbOwner}@127.0.0.1:${binding[1]}/postgres`, connectionTimeoutMillis: 2000 });

const domainTables = [
  'food_entries', 'weight_measurements', 'health_views', 'health_feature_choices',
  'food_revisions', 'food_receipts', 'food_templates', 'daily_context',
  'health_goals', 'appearance_preferences', 'personal_profile', 'personal_journals',
  'personal_layouts'
] as const;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(k => `${JSON.stringify(k)}:${canonical(object[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
async function domainHmac(db: Pick<Pool, 'query'>): Promise<string> {
  const hmac = createHmac('sha256', key);
  for (const table of domainTables) {
    const { rows } = await db.query(`SELECT to_jsonb(t) AS row FROM ${table} t`);
    hmac.update(table).update('\0');
    for (const row of rows.map(item => canonical(item.row)).sort()) hmac.update(row).update('\n');
  }
  return `hmac-sha256:${hmac.digest('hex')}`;
}

const migration = [
  readFileSync('governance/personal-stable/002-personal-adaptive-control.sql', 'utf8'),
  readFileSync('governance/phase-3a/delegated-policy.sql', 'utf8'),
  readFileSync('governance/personal-stable/003-personal-private-legos.sql', 'utf8')
];
async function bindOwner(client: Pick<Pool, 'query'>) {
  await client.query(`INSERT INTO personal_runtime_owner(workspace,owner) VALUES($1,$2)
    ON CONFLICT(workspace) DO UPDATE SET owner=EXCLUDED.owner`, [config.workspace, config.username]);
}
let restoredContainer: string | undefined;
try {
  const before = await buildManifest(active);
  const beforeDomain = await domainHmac(active);
  const backupOutput = execFileSync(process.execPath,
    ['--import', 'tsx', 'apps/health-web/src/personal-backup.ts', 'backup'],
    { encoding: 'utf8', env: { ...process.env, LIFE_OS_PERSONAL_BACKUP_KEY: key }, timeout: 180_000 });
  const backup = JSON.parse(backupOutput) as { file: string; manifest: string; digest: string; status: string };
  assert.equal(backup.status, 'PASS');
  assert.ok(backup.file && backup.manifest);
  const expected = JSON.parse(readFileSync(backup.manifest, 'utf8'));
  assert.deepEqual(compareManifests(before, expected), [], 'the database changed while the backup was being made');
  assert.equal(await domainHmac(active), beforeDomain, 'domain rows changed while the backup was being made');

  const restorePassword = randomBytes(32).toString('base64url');
  const restored = await restoreIntoFreshContainer({ encryptedFile: backup.file, key, ownerPassword: restorePassword });
  restoredContainer = restored.container;
  assert.deepEqual(compareManifests(expected, restored.manifest), [], 'the restored backup does not reconcile');
  const clone = new Pool({ connectionString: `postgres://postgres:${restorePassword}@127.0.0.1:${restored.port}/postgres`, connectionTimeoutMillis: 2000 });
  try {
    assert.equal(await domainHmac(clone), beforeDomain, 'restored domain rows do not match the active database');
    const client = await clone.connect();
    try {
      await client.query('BEGIN');
      // pg_dump omits cluster roles. Recreate the runtime role only inside the
      // disposable restore rehearsal so GRANT statements exercise the schema.
      await client.query(`DO $$ BEGIN CREATE ROLE health_personal_runtime NOLOGIN;
        EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
      for (const sql of migration) await client.query(sql);
      await bindOwner(client);
      assert.equal(await domainHmac(client), beforeDomain, 'migration changed a domain row on the restored clone');
      assert.deepEqual(compareManifests(expected, await buildManifest(client)), [], 'migration changed the restored manifest');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  } finally {
    await clone.end();
  }

  if (apply) {
    assert.equal(await domainHmac(active), beforeDomain, 'domain rows changed before migration');
    const client = await active.connect();
    try {
      await client.query('BEGIN');
      for (const sql of migration) await client.query(sql);
      await bindOwner(client);
      assert.equal(await domainHmac(client), beforeDomain, 'migration changed a domain row');
      assert.deepEqual(compareManifests(before, await buildManifest(client)), [], 'migration changed the personal manifest');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    assert.equal(await domainHmac(active), beforeDomain, 'domain rows changed after migration');
    const tables = await active.query("SELECT to_regclass('personal_adaptive_control') IS NOT NULL AS control, to_regclass('adaptive_owner_policies') IS NOT NULL AS policies");
    assert.equal(tables.rows[0]?.control, true);
    assert.equal(tables.rows[0]?.policies, true);
  }

  const result = {
    status: 'PASS', operation: apply ? 'apply' : 'preflight',
    backupFile: backup.file, backupDigest: backup.digest,
    restoreReconciled: true, cloneMigrationRehearsed: true,
    activeMigrationApplied: apply, domainRowsUnchanged: true,
    domainHmac: beforeDomain, manifestDigest: before.digest,
    keyLocation: keyPath
  };
  const evidenceDir = 'evidence/adaptive-platform/personal-adaptive-end-to-end';
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(join(evidenceDir, `active-migration-${apply ? 'apply' : 'preflight'}.json`), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally {
  if (restoredContainer) stopRestoreContainer(restoredContainer);
  await active.end();
}
