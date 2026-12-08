import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';

/**
 * Backup restore rehearsal for the personal runtime.
 *
 * The active personal container is never touched. A restore decrypts the
 * authenticated backup, starts a *fresh* disposable Postgres container, loads
 * the dump into it and reconciles a local manifest. A failure at any step must
 * leave the active container and volume unchanged.
 *
 * No record values or the backup key are ever logged or written to evidence.
 */

export type BackupEnvelope = {
  version: 1;
  algorithm: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
};

export class RestoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreError';
  }
}

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function deriveBackupKey(key: string): Buffer {
  if (key.length < 16) throw new RestoreError('backup key must be at least 16 characters');
  return createHash('sha256').update(key).digest();
}

/** Encrypt a custom-format dump into the authenticated envelope. */
export function encryptBackup(dump: Buffer, key: string): BackupEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveBackupKey(key), iv);
  const ciphertext = Buffer.concat([cipher.update(dump), cipher.final()]);
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64')
  };
}

/** Decrypt and authenticate an AES-256-GCM backup envelope. */
export function decryptBackup(envelope: unknown, key: string): Buffer {
  const parsed = envelope as Partial<BackupEnvelope> | null;
  if (
    !parsed ||
    parsed.version !== 1 ||
    parsed.algorithm !== 'aes-256-gcm' ||
    typeof parsed.iv !== 'string' ||
    typeof parsed.tag !== 'string' ||
    typeof parsed.ciphertext !== 'string'
  ) {
    throw new RestoreError('unrecognised backup envelope');
  }
  let decipher;
  try {
    decipher = createDecipheriv('aes-256-gcm', deriveBackupKey(key), Buffer.from(parsed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
  } catch {
    throw new RestoreError('backup envelope is malformed');
  }
  try {
    return Buffer.concat([decipher.update(Buffer.from(parsed.ciphertext, 'base64')), decipher.final()]);
  } catch {
    throw new RestoreError('backup could not be decrypted: wrong key or corrupted ciphertext');
  }
}

export type PersonalManifest = {
  version: 1;
  schemaVersion: number;
  release: {
    id: string;
    buildVersion: string;
    bundleDigest: string;
    defaultLayoutRevision: number;
    appearanceRevision: number;
    status: string;
  } | null;
  rowCounts: Record<string, number>;
  totals: { weightCount: number; weightSumKg: number; foodCount: number; activeLayouts: number };
  digest: string;
};

const manifestTables = [
  'food_entries',
  'weight_measurements',
  'health_views',
  'health_feature_choices',
  'food_revisions',
  'food_receipts',
  'food_templates',
  'daily_context',
  'health_goals',
  'appearance_preferences',
  'personal_layouts',
  'personal_backup_ledger',
  'personal_profile'
] as const;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Build a deterministic, value-free manifest from a personal database. */
export async function buildManifest(pool: Pick<Pool, 'query'>): Promise<PersonalManifest> {
  const rowCounts: Record<string, number> = {};
  for (const table of manifestTables) {
    try {
      const result = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
      rowCounts[table] = result.rows[0]?.n ?? 0;
    } catch {
      rowCounts[table] = -1;
    }
  }
  const release = await pool.query(
    "SELECT id, build_version, bundle_digest, default_layout_revision, appearance_revision, status FROM personal_release WHERE status='active' LIMIT 1"
  );
  const weight = await pool.query(
    "SELECT count(*)::int AS n, coalesce(sum((entry->>'weightKg')::numeric),0)::float8 AS sum FROM weight_measurements"
  );
  const food = await pool.query('SELECT count(*)::int AS n FROM food_entries');
  const layouts = await pool.query("SELECT count(*)::int AS n FROM personal_layouts WHERE status='active'");
  const body = {
    version: 1 as const,
    schemaVersion: release.rows[0] ? 1 : 0,
    release: release.rows[0]
      ? {
          id: String(release.rows[0].id),
          buildVersion: String(release.rows[0].build_version),
          bundleDigest: String(release.rows[0].bundle_digest),
          defaultLayoutRevision: Number(release.rows[0].default_layout_revision),
          appearanceRevision: Number(release.rows[0].appearance_revision),
          status: String(release.rows[0].status)
        }
      : null,
    rowCounts,
    totals: {
      weightCount: Number(weight.rows[0]?.n ?? 0),
      weightSumKg: Number(weight.rows[0]?.sum ?? 0),
      foodCount: Number(food.rows[0]?.n ?? 0),
      activeLayouts: Number(layouts.rows[0]?.n ?? 0)
    }
  };
  return { ...body, digest: `sha256:${createHash('sha256').update(canonical(body)).digest('hex')}` };
}

/** Compare two manifests and return human-readable differences. */
export function compareManifests(expected: PersonalManifest, actual: PersonalManifest): string[] {
  const differences: string[] = [];
  if (expected.schemaVersion !== actual.schemaVersion) differences.push(`schemaVersion ${expected.schemaVersion} != ${actual.schemaVersion}`);
  if (canonical(expected.release) !== canonical(actual.release)) differences.push('active release pin differs');
  for (const table of Object.keys(expected.rowCounts)) {
    if (expected.rowCounts[table] !== actual.rowCounts[table]) {
      differences.push(`row count ${table} ${expected.rowCounts[table]} != ${actual.rowCounts[table]}`);
    }
  }
  for (const key of Object.keys(expected.totals) as Array<keyof PersonalManifest['totals']>) {
    if (expected.totals[key] !== actual.totals[key]) differences.push(`total ${key} ${expected.totals[key]} != ${actual.totals[key]}`);
  }
  return differences;
}

export type RestoreInput = {
  encryptedFile: string;
  key: string;
  image?: string;
  containerName?: string;
  ownerPassword?: string;
};

export type RestoreResult = {
  container: string;
  port: number;
  manifest: PersonalManifest;
  stopped: boolean;
};

/**
 * Restore into a brand-new disposable container. The caller must not pass the
 * active personal container name; this function refuses to run against it.
 */
export async function restoreIntoFreshContainer(input: RestoreInput): Promise<RestoreResult> {
  const containerName = input.containerName ?? `life-os-restore-${process.pid}-${Date.now()}`;
  if (containerName === 'life-os-personal-db') throw new RestoreError('refusing to restore into the active personal container');
  const image = input.image ?? 'postgres:16-alpine';
  const ownerPassword = input.ownerPassword ?? `restore-${process.pid}-${Date.now()}`;
  const envelope = JSON.parse(readFileSync(input.encryptedFile, 'utf8')) as unknown;
  const dump = decryptBackup(envelope, input.key);
  const work = mkdtempSync(join(tmpdir(), 'life-os-restore-'));
  const dumpPath = join(work, 'restore.dump');
  writeFileSync(dumpPath, dump, { mode: 0o600 });
  let started = false;
  try {
    docker('run', '-d', '--rm', '--name', containerName, '-e', `POSTGRES_PASSWORD=${ownerPassword}`, '-p', '127.0.0.1::5432', image);
    started = true;
    let port = 0;
    for (let attempt = 0; attempt < 80; attempt++) {
      try {
        port = Number(docker('port', containerName, '5432/tcp').split(':').at(-1));
        docker('exec', containerName, 'pg_isready', '-U', 'postgres');
        break;
      } catch {
        if (attempt === 79) throw new RestoreError('restored container did not become ready');
        await delay(250);
      }
    }
    docker('cp', dumpPath, `${containerName}:/tmp/restore.dump`);
    // --no-owner/--no-acl keep the rehearsal independent of role existence in a
    // throwaway container; the data and schema are what we reconcile.
    docker('exec', containerName, 'pg_restore', '-U', 'postgres', '-d', 'postgres', '--no-owner', '--no-acl', '--exit-on-error', '/tmp/restore.dump');
    const pool = new Pool({ connectionString: `postgres://postgres:${ownerPassword}@127.0.0.1:${port}/postgres`, connectionTimeoutMillis: 1_000 });
    try {
      const manifest = await buildManifest(pool);
      return { container: containerName, port, manifest, stopped: false };
    } finally {
      await pool.end();
    }
  } catch (error) {
    if (started) {
      try {
        docker('rm', '-f', containerName);
      } catch {
        /* best effort */
      }
    }
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function stopRestoreContainer(container: string): void {
  if (container === 'life-os-personal-db') throw new RestoreError('refusing to stop the active personal container');
  try {
    docker('rm', '-f', container);
  } catch {
    /* best effort */
  }
}
