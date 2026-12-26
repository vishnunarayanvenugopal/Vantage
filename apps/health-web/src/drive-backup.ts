import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { uploadFileToDriveOAuth } from './drive-oauth.js';
import { DEFAULT_DRIVE_ROOT, normalizeRootFolder, readDriveVaultForBackup, recordDriveBackup } from './drive-vault.js';

/**
 * Full per-user backup to the person's own Drive.
 * Code knows a workspace, an owner, tables found in the database, rows and a file. It knows no subject.
 * Tables are discovered from the database catalogue, so a new table is covered without a code change
 * and a missing optional table never breaks the export.
 */

export const BACKUP_SCHEMA_VERSION = 2;
export const BACKUP_SUBFOLDER = 'Backups';

/** Tables that hold the runtime's own identity or login hashes, not the person's data. */
const INFRASTRUCTURE_TABLES = new Set(['device_logins', 'runtime_identity', 'personal_release', 'personal_runtime_owner']);
/** The column that ties a row to a workspace, in the order it is looked for. */
const WORKSPACE_COLUMNS = ['workspace', 'owner_workspace', 'workspace_id'];
/** Any stored key that starts with this holds a credential sealed with the server's key. It never leaves the server. */
const SECRET_KEY = /^encrypted/i;

export type BackupBundle = {
  schemaVersion: 2;
  exportedAt: string;
  workspaceId: string;
  owner: string;
  tableCounts: Record<string, number>;
  totalRows: number;
  sha256: string;
  tables: Record<string, unknown[]>;
};

export type BackupExport = {
  fileName: string;
  folderPath: string;
  jsonBuffer: Buffer;
  bytes: number;
  totalRows: number;
  tableCounts: Record<string, number>;
  sha256: string;
};

export type BackupRunResult = Omit<BackupExport, 'jsonBuffer'> & { driveFileId: string; webViewLink: string };

/** Returns a copy with every sealed credential removed, at any depth. Everything else is kept as is. */
export function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => redactSecrets(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) continue;
      out[key] = redactSecrets(inner);
    }
    return out as T;
  }
  return value;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Every base table in the public schema that has a workspace column, with that column's name. */
async function discoverTables(pool: Pool): Promise<Array<{ table: string; column: string }>> {
  const { rows } = await pool.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name
      WHERE c.table_schema='public' AND t.table_type='BASE TABLE' AND c.column_name = ANY($1::text[])
      ORDER BY c.table_name`,
    [WORKSPACE_COLUMNS]
  );
  const byTable = new Map<string, string>();
  for (const row of rows) {
    if (INFRASTRUCTURE_TABLES.has(row.table_name)) continue;
    const have = byTable.get(row.table_name);
    if (!have || WORKSPACE_COLUMNS.indexOf(row.column_name) < WORKSPACE_COLUMNS.indexOf(have)) byTable.set(row.table_name, row.column_name);
  }
  return [...byTable].map(([table, column]) => ({ table, column }));
}

function monthOf(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** The digest covers the whole bundle with the sha256 field set to an empty string. */
export function bundleDigest(bundle: Omit<BackupBundle, 'sha256'> & { sha256?: string }): string {
  return createHash('sha256').update(JSON.stringify({ ...bundle, sha256: '' })).digest('hex');
}

/** True when the bundle's stored digest matches its content. */
export function verifyBackupBundle(bundle: BackupBundle): boolean {
  return bundle.schemaVersion === BACKUP_SCHEMA_VERSION && bundle.sha256 === bundleDigest(bundle);
}

/** Builds the bundle from rows already read. Kept apart from the database so it can be checked alone. */
export function buildBackupBundle(input: { workspaceId: string; owner: string; tables: Record<string, unknown[]>; now?: Date }): BackupBundle {
  const tables: Record<string, unknown[]> = {};
  const tableCounts: Record<string, number> = {};
  let totalRows = 0;
  for (const name of Object.keys(input.tables).sort()) {
    const rows = redactSecrets(input.tables[name] ?? []);
    tables[name] = rows;
    tableCounts[name] = rows.length;
    totalRows += rows.length;
  }
  const bundle: BackupBundle = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: (input.now ?? new Date()).toISOString(),
    workspaceId: input.workspaceId,
    owner: input.owner,
    tableCounts,
    totalRows,
    sha256: '',
    tables
  };
  bundle.sha256 = bundleDigest(bundle);
  return bundle;
}

export function backupLocation(rootFolder: string | undefined, now: Date = new Date()): { fileName: string; folderPath: string } {
  const root = normalizeRootFolder(rootFolder ?? DEFAULT_DRIVE_ROOT);
  return { fileName: `vantage-backup-${utcDay(now)}.json`, folderPath: `${root}/${BACKUP_SUBFOLDER}/${monthOf(now)}` };
}

/** Reads every workspace table as JSON rows. A table that cannot be read is skipped and named in no way that stops the export. */
export async function readWorkspaceTables(pool: Pool, workspaceId: string): Promise<Record<string, unknown[]>> {
  const tables: Record<string, unknown[]> = {};
  let found: Array<{ table: string; column: string }> = [];
  try { found = await discoverTables(pool); } catch { found = []; }
  for (const { table, column } of found) {
    try {
      const { rows } = await pool.query<{ row: unknown }>(`SELECT to_jsonb(t) AS row FROM ${quoteIdent(table)} t WHERE ${quoteIdent(column)}=$1`, [workspaceId]);
      tables[table] = rows.map(item => item.row);
    } catch {
      // An unreadable optional table must never stop the backup.
    }
  }
  return tables;
}

export async function exportFullUserWorkspaceBackup(
  pool: Pool,
  input: { workspaceId: string; owner: string; rootFolder?: string; now?: Date }
): Promise<BackupExport> {
  const now = input.now ?? new Date();
  const tables = await readWorkspaceTables(pool, input.workspaceId);
  const bundle = buildBackupBundle({ workspaceId: input.workspaceId, owner: input.owner, tables, now });
  const jsonBuffer = Buffer.from(JSON.stringify(bundle), 'utf8');
  return {
    ...backupLocation(input.rootFolder, now),
    jsonBuffer,
    bytes: jsonBuffer.length,
    totalRows: bundle.totalRows,
    tableCounts: bundle.tableCounts,
    sha256: bundle.sha256
  };
}

export async function runDriveBackupForUser(pool: Pool, input: { workspaceId: string; owner: string }): Promise<BackupRunResult> {
  const vault = await readDriveVaultForBackup(pool, input.workspaceId, input.owner);
  if (!vault) throw new Error('Connect Google Drive first. Backups need an enabled Drive sign-in.');
  const now = new Date();
  const exported = await exportFullUserWorkspaceBackup(pool, { ...input, rootFolder: vault.config.rootFolder, now });
  const uploaded = await uploadFileToDriveOAuth(vault.accessToken, {
    fileName: exported.fileName,
    mimeType: 'application/json',
    bytes: exported.jsonBuffer,
    folderPath: exported.folderPath
  });
  await recordDriveBackup(pool, input.workspaceId, input.owner, {
    lastBackupAt: now.toISOString(),
    lastBackupDate: utcDay(now),
    lastBackupFileId: uploaded.driveFileId,
    lastBackupWebViewLink: uploaded.webViewLink,
    lastBackupBytes: exported.bytes,
    lastBackupRowCount: exported.totalRows
  });
  const { jsonBuffer: _buffer, ...summary } = exported;
  return { ...summary, driveFileId: uploaded.driveFileId, webViewLink: uploaded.webViewLink };
}

/** Everyone in this database whose Drive sign-in is on and who has no backup yet for the given UTC day. */
export async function listUsersDueForBackup(pool: Pool, today: string): Promise<Array<{ workspaceId: string; owner: string }>> {
  const { rows } = await pool.query<{ workspace: string; value: unknown }>('SELECT workspace, value FROM personal_profile');
  const due: Array<{ workspaceId: string; owner: string }> = [];
  for (const row of rows) {
    const value = row.value && typeof row.value === 'object' ? (row.value as Record<string, unknown>) : {};
    const vaults = value.driveVault && typeof value.driveVault === 'object' ? (value.driveVault as Record<string, unknown>) : {};
    for (const [owner, raw] of Object.entries(vaults)) {
      const vault = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (vault.enabled === true && vault.mode === 'oauth' && vault.lastBackupDate !== today) due.push({ workspaceId: row.workspace, owner });
    }
  }
  return due;
}

/** One pass: each due person is backed up on their own, so one failure never blocks another. */
export async function runDueBackups(pool: Pool, today: string = utcDay()): Promise<{ attempted: number; succeeded: number; failed: number }> {
  let due: Array<{ workspaceId: string; owner: string }> = [];
  try { due = await listUsersDueForBackup(pool, today); } catch { return { attempted: 0, succeeded: 0, failed: 0 }; }
  let succeeded = 0;
  let failed = 0;
  for (const user of due) {
    try {
      await runDriveBackupForUser(pool, user);
      succeeded += 1;
    } catch (error) {
      failed += 1;
      console.error('Daily Drive backup failed for one user', error instanceof Error ? error.message : '');
    }
  }
  return { attempted: due.length, succeeded, failed };
}

const inFlight = new Set<Pool>();

/** Checks every hour, and shortly after start, and backs up anyone who has not been backed up today (UTC). */
export function startDailyDriveBackupScheduler(pool: Pool): () => void {
  const tick = () => {
    if (inFlight.has(pool)) return;
    inFlight.add(pool);
    void runDueBackups(pool).catch(() => null).finally(() => inFlight.delete(pool));
  };
  const first = setTimeout(tick, 60_000);
  const timer = setInterval(tick, 60 * 60 * 1000);
  first.unref();
  timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
