import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { startLocalDatabase } from './local-db.js';
import {
  buildManifest,
  compareManifests,
  encryptBackup,
  restoreIntoFreshContainer,
  stopRestoreContainer
} from './personal-restore.js';

/**
 * Backup/restore rehearsal for the personal runtime.
 *
 * Proves that an encrypted personal backup restores into a fresh disposable
 * database and reconciles exactly, while a wrong key, corrupted ciphertext or
 * incomplete dump fails closed and leaves the active container unchanged.
 * Synthetic rows only. No record values or key appear in evidence.
 */

const checks: string[] = [];
const backupKey = 'synthetic-restore-key-0123456789';
const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const db = await startLocalDatabase(undefined, 'personal');
const owner = new Pool({ connectionString: db.ownerUrl });
const work = mkdtempSync(join(tmpdir(), 'life-os-restore-verify-'));
let restored: Awaited<ReturnType<typeof restoreIntoFreshContainer>> | undefined;

try {
  await owner.query("UPDATE runtime_identity SET workspace='synthetic-personal' WHERE role_name='health_personal_runtime'");
  await owner.query("UPDATE personal_release SET build_version='synthetic-restore', bundle_digest='sha256:synthetic-restore' WHERE id='synthetic-release'");
  await owner.query(
    "INSERT INTO food_entries (workspace,retry_key,fingerprint,entry) VALUES ('synthetic-personal','restore-food','f1',$1)",
    [JSON.stringify({ text: 'synthetic milk', nutrients: { energyKcal: 300 } })]
  );
  await owner.query(
    "INSERT INTO weight_measurements (workspace,retry_key,fingerprint,entry,owner) VALUES ('synthetic-personal','restore-weight','f2',$1,'owner')",
    [JSON.stringify({ weightKg: 80.4 })]
  );
  await owner.query(
    "INSERT INTO personal_layouts (workspace,username,layout_name,description,status) VALUES ('synthetic-personal','owner','Primary',$1,'active')",
    [JSON.stringify({ schemaVersion: 1 })]
  );
  checks.push('synthetic personal rows seeded in a disposable source container');

  const before = await buildManifest(owner);
  checks.push(`source manifest built (${before.totals.weightCount} weight rows, ${before.totals.foodCount} food rows)`);

  const dumpPath = join(work, 'source.dump');
  docker('exec', db.id, 'pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/source.dump', 'postgres');
  docker('cp', `${db.id}:/tmp/source.dump`, dumpPath);
  const encryptedPath = join(work, 'backup.dump.enc');
  writeFileSync(encryptedPath, JSON.stringify(encryptBackup(readFileSync(dumpPath), backupKey)), { mode: 0o600 });
  checks.push('encrypted backup created');

  restored = await restoreIntoFreshContainer({ encryptedFile: encryptedPath, key: backupKey });
  assert.deepEqual(compareManifests(before, restored.manifest), []);
  checks.push('restore into a fresh disposable database reconciles exactly');
  stopRestoreContainer(restored.container);
  restored = undefined;

  await assert.rejects(
    async () => restoreIntoFreshContainer({ encryptedFile: encryptedPath, key: 'wrong-key-000000000000' }),
    /could not be decrypted/
  );
  checks.push('wrong key fails closed');

  const corrupted = JSON.parse(readFileSync(encryptedPath, 'utf8')) as { ciphertext: string };
  const bytes = Buffer.from(corrupted.ciphertext, 'base64');
  bytes[0] = bytes[0]! ^ 0xff;
  corrupted.ciphertext = bytes.toString('base64');
  const corruptedPath = join(work, 'corrupted.dump.enc');
  writeFileSync(corruptedPath, JSON.stringify(corrupted), { mode: 0o600 });
  await assert.rejects(
    async () => restoreIntoFreshContainer({ encryptedFile: corruptedPath, key: backupKey }),
    /could not be decrypted/
  );
  checks.push('corrupted ciphertext fails closed');

  const truncated = Buffer.from(readFileSync(dumpPath)).subarray(0, 200);
  const truncatedPath = join(work, 'truncated.dump.enc');
  writeFileSync(truncatedPath, JSON.stringify(encryptBackup(truncated, backupKey)), { mode: 0o600 });
  await assert.rejects(
    async () => restoreIntoFreshContainer({ encryptedFile: truncatedPath, key: backupKey }),
    /pg_restore|restore/i
  );
  checks.push('incomplete dump fails closed');

  const after = await buildManifest(owner);
  assert.deepEqual(compareManifests(before, after), []);
  checks.push('active personal container unchanged by every failed restore');

  mkdirSync('evidence/adaptive-platform/personal-adaptive-end-to-end', { recursive: true });
  writeFileSync(
    'evidence/adaptive-platform/personal-adaptive-end-to-end/restore-results.json',
    JSON.stringify({ status: 'PASS', checks, manifestDigest: before.digest, synthetic: true }, null, 2) + '\n'
  );
  console.log(JSON.stringify({ status: 'PASS', checks }, null, 2));
} finally {
  if (restored) stopRestoreContainer(restored.container);
  await owner.end();
  await db.close();
  rmSync(work, { recursive: true, force: true });
}
