#!/usr/bin/env node
/**
 * Per-user isolated folder backup + product telemetry export.
 * Writes one folder per user under /var/backups/vantage-users/<user-folder>/
 * containing setup.json + workspace-data.json, plus _product-telemetry/insights.json,
 * then syncs to:
 *   1. Google Cloud Storage (${GCS_BUCKET}/users/<user-folder>/)
 *   2. Google Drive via rclone (${GDRIVE_REMOTE:-gdrive:Vantage-Backups}/users/<user-folder>/) if configured.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { exportSetup } from '../../apps/health-web/src/setup-export.ts';

const { Pool } = pg;
const OUT_ROOT = '/var/backups/vantage-users';
const GCS_BUCKET = process.env.GCS_BUCKET || '';
const GDRIVE_REMOTE = process.env.GDRIVE_REMOTE || 'gdrive:Vantage-Backups';
function resolveDbUrl() {
  if (process.env.BACKUP_DATABASE_URL) return process.env.BACKUP_DATABASE_URL;
  if (process.env.LIFE_OS_PERSONAL_DATABASE) return process.env.LIFE_OS_PERSONAL_DATABASE;
  if (existsSync('/etc/vantage/vantage.env')) {
    const line = readFileSync('/etc/vantage/vantage.env', 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('LIFE_OS_PERSONAL_DATABASE='));
    if (line) return line.slice('LIFE_OS_PERSONAL_DATABASE='.length).trim();
  }
  return 'postgres://postgres@127.0.0.1:5432/postgres';
}
const DB_URL = resolveDbUrl();

function safeFolder(name) {
  return String(name || 'unknown').toLowerCase().replace(/[^a-z0-9._@-]/g, '_');
}

const pool = new Pool({ connectionString: DB_URL });
try {
  const { rows: owners } = await pool.query('SELECT workspace, owner FROM personal_runtime_owner ORDER BY owner');
  mkdirSync(OUT_ROOT, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().slice(0, 10);

  for (const { workspace, owner } of owners) {
    const folderName = safeFolder(owner);
    const userDir = join(OUT_ROOT, folderName);
    mkdirSync(userDir, { recursive: true, mode: 0o700 });

    const setup = await exportSetup(pool, workspace, owner);
    const [entries, profile, threads, turns, memories] = await Promise.all([
      pool.query('SELECT * FROM tracker_entries WHERE workspace=$1 AND owner=$2 ORDER BY created_at', [workspace, owner]),
      pool.query('SELECT * FROM personal_profile WHERE workspace=$1', [workspace]),
      pool.query('SELECT * FROM conversation_threads WHERE workspace=$1 AND owner=$2 ORDER BY updated_at DESC', [workspace, owner]).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM conversation_turns WHERE workspace=$1 AND owner=$2 ORDER BY id', [workspace, owner]).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM user_memory WHERE workspace=$1 AND owner=$2 ORDER BY created_at', [workspace, owner]).catch(() => ({ rows: [] }))
    ]);

    writeFileSync(join(userDir, 'setup-latest.json'), JSON.stringify(setup, null, 2) + '\n', { mode: 0o600 });
    writeFileSync(
      join(userDir, `workspace-data-${stamp}.json`),
      JSON.stringify({
        exportedAt: new Date().toISOString(),
        workspace,
        owner,
        trackerEntries: entries.rows,
        profile: profile.rows,
        conversationThreads: threads.rows,
        conversationTurns: turns.rows,
        userMemory: memories.rows
      }, null, 2) + '\n',
      { mode: 0o600 }
    );
    console.log(`Backed up user "${owner}" (${workspace}) -> ${userDir} (${entries.rows.length} entries, ${turns.rows.length} chat turns)`);
  }

  // Export product telemetry & interaction logs
  const telemetryDir = join(OUT_ROOT, '_product-telemetry');
  mkdirSync(telemetryDir, { recursive: true, mode: 0o700 });
  const telemetryRows = await pool.query('SELECT * FROM product_telemetry_events ORDER BY id DESC LIMIT 5000').catch(() => ({ rows: [] }));
  const signalsRows = await pool.query('SELECT * FROM conversation_signals ORDER BY created_at DESC LIMIT 2000').catch(() => ({ rows: [] }));
  writeFileSync(
    join(telemetryDir, `telemetry-${stamp}.json`),
    JSON.stringify({
      exportedAt: new Date().toISOString(),
      telemetryEvents: telemetryRows.rows,
      conversationSignals: signalsRows.rows
    }, null, 2) + '\n',
    { mode: 0o600 }
  );

  // 1. Sync per-user folders to GCS
  if (GCS_BUCKET) {
    execFileSync('gcloud', ['storage', 'rsync', '--recursive', OUT_ROOT, `${GCS_BUCKET}/users`], { stdio: 'inherit' });
    console.log(`Synced per-user folders to ${GCS_BUCKET}/users`);
  }

  // 2. Sync per-user folders to Google Drive via rclone (when gdrive remote is configured)
  try {
    const remotes = execFileSync('rclone', ['listremotes'], { encoding: 'utf8' });
    const remotePrefix = GDRIVE_REMOTE.split(':')[0] + ':';
    if (remotes.split(/\r?\n/).includes(remotePrefix)) {
      execFileSync('rclone', ['copy', OUT_ROOT, GDRIVE_REMOTE, '--create-empty-src-dirs'], { stdio: 'inherit' });
      console.log(`Synced per-user folders to Google Drive (${GDRIVE_REMOTE})`);
    } else {
      console.log(`Note: rclone remote "${remotePrefix}" not authorized yet; skipped Google Drive upload (GCS per-user backup succeeded).`);
    }
  } catch {
    // rclone not installed or not configured yet
  }
} finally {
  await pool.end();
}
