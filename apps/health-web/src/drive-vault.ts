import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { lifeOsDir } from './blocks.js';

/**
 * Per-user Drive storage for archived documents and scans.
 * Code knows a user, a remote name, a folder and a file. It knows no subject.
 * Each person's remote is read only from that person's own stored record and is never shared.
 */

const execFileAsync = promisify(execFile);

export const DEFAULT_DRIVE_ROOT = 'AppData/Vantage';
export const REPORTS_FOLDER = 'Reports-PDF';
export const SCANS_FOLDER = 'Scans-and-Imaging';

export type DriveArchiveKind = 'report' | 'scan';

export type DriveVaultConfig = {
  enabled: boolean;
  rcloneRemote: string;
  rootFolder: string;
  updatedAt: string;
};

export type DriveArchiveResult = {
  archived: boolean;
  provider: 'gdrive' | 'local';
  remotePath: string;
  fileUrl: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** An rclone remote name such as "mydrive". A trailing colon is accepted and dropped. */
export function normalizeRemoteName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim().replace(/:$/, '') : '';
  if (!text) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(text)) throw new Error('Drive remote name may only use letters, digits, dot, dash and underscore.');
  return text;
}

/** A folder path made only of safe segments, with no empty part and no parent step. */
export function normalizeRootFolder(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const parts = text.split(/[\\/]+/).map(part => part.trim()).filter(Boolean);
  if (parts.length === 0) return DEFAULT_DRIVE_ROOT;
  const safe = parts.map(part => part.replace(/[^A-Za-z0-9 _.-]/g, '_').replace(/^\.+/, '_')).filter(Boolean);
  return safe.slice(0, 6).join('/') || DEFAULT_DRIVE_ROOT;
}

export function safeArchiveName(raw: string): string {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^A-Za-z0-9 ._()-]/g, '_').replace(/^\.+/, '_').trim().slice(0, 120);
  return cleaned || 'file';
}

/** Where one archived file goes: <root>/Reports-PDF/YYYY-MM/<name> for a report, <root>/Scans-and-Imaging/YYYY-MM/<name> for a scan. */
export function buildDriveArchivePath(rootFolder: string, kind: DriveArchiveKind, filename: string, now: Date = new Date()): string {
  const root = normalizeRootFolder(rootFolder);
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const folder = kind === 'scan' ? SCANS_FOLDER : REPORTS_FOLDER;
  return `${root}/${folder}/${month}/${safeArchiveName(filename)}`;
}

function emptyConfig(): DriveVaultConfig {
  return { enabled: false, rcloneRemote: '', rootFolder: DEFAULT_DRIVE_ROOT, updatedAt: '' };
}

function readConfigFrom(value: unknown, owner: string): DriveVaultConfig {
  const record = isPlainRecord(value) ? value : {};
  const byUser = isPlainRecord(record.driveVault) ? record.driveVault : {};
  const mine = isPlainRecord(byUser[owner]) ? byUser[owner] : null;
  if (!mine) return emptyConfig();
  let remote = '';
  try { remote = normalizeRemoteName(mine.rcloneRemote); } catch { remote = ''; }
  return {
    enabled: mine.enabled === true && remote !== '',
    rcloneRemote: remote,
    rootFolder: normalizeRootFolder(mine.rootFolder),
    updatedAt: typeof mine.updatedAt === 'string' ? mine.updatedAt : ''
  };
}

/** Reads this person's Drive settings from personal_profile.value.driveVault[owner]. */
export async function readDriveVault(pool: Pool, workspace: string, owner: string): Promise<DriveVaultConfig> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  return readConfigFrom(rows[0]?.value, owner);
}

export type DriveVaultPatch = { enabled?: boolean | undefined; rcloneRemote?: string | undefined; rootFolder?: string | undefined };

/** Saves this person's Drive settings, leaving every other person's and every other profile key untouched. */
export async function saveDriveVault(pool: Pool, workspace: string, owner: string, patch: DriveVaultPatch): Promise<DriveVaultConfig> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  const profile = isPlainRecord(rows[0]?.value) ? { ...rows[0].value } : {};
  const current = readConfigFrom(profile, owner);
  const remote = patch.rcloneRemote !== undefined ? normalizeRemoteName(patch.rcloneRemote) : current.rcloneRemote;
  const enabled = patch.enabled ?? (patch.rcloneRemote !== undefined ? remote !== '' : current.enabled);
  const next: DriveVaultConfig = {
    enabled: enabled && remote !== '',
    rcloneRemote: remote,
    rootFolder: patch.rootFolder !== undefined ? normalizeRootFolder(patch.rootFolder) : current.rootFolder,
    updatedAt: new Date().toISOString()
  };
  const byUser = isPlainRecord(profile.driveVault) ? { ...profile.driveVault } : {};
  byUser[owner] = next;
  profile.driveVault = byUser;
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(profile)]
  );
  return next;
}

function pathSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._@-]/g, '_').replace(/^\.+/, '_') || 'x';
}

export type ArchiveToDriveInput = {
  pool: Pool;
  workspace: string;
  owner: string;
  kind: DriveArchiveKind;
  fileName: string;
  buffer: Buffer;
  now?: Date;
};

/**
 * Archives one file for one person. Uses that person's rclone remote when it is set up.
 * With no remote, or when the upload fails, keeps a private local copy so nothing is lost.
 */
export async function archiveToDrive(input: ArchiveToDriveInput): Promise<DriveArchiveResult> {
  const { pool, workspace, owner, kind, fileName, buffer } = input;
  const config = await readDriveVault(pool, workspace, owner);
  const remotePath = buildDriveArchivePath(config.rootFolder, kind, fileName, input.now ?? new Date());

  if (config.enabled && config.rcloneRemote) {
    const workDir = await mkdtemp(join(tmpdir(), 'vantage-drive-'));
    try {
      const localCopy = join(workDir, 'upload.bin');
      await writeFile(localCopy, buffer, { mode: 0o600 });
      const target = `${config.rcloneRemote}:${remotePath}`;
      await execFileAsync('rclone', ['copyto', localCopy, target], { timeout: 120_000 });
      let fileUrl = `${config.rcloneRemote}:${remotePath}`;
      try {
        const { stdout } = await execFileAsync('rclone', ['link', target], { timeout: 30_000 });
        const link = stdout.trim().split(/\r?\n/)[0]?.trim();
        if (link) fileUrl = link;
      } catch {
        // The upload worked; a share link is a bonus. Keep the remote path as the reference.
      }
      return { archived: true, provider: 'gdrive', remotePath, fileUrl };
    } catch {
      // Fall through to the local archive below.
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const localPath = join(lifeOsDir(), 'drive-outbox', pathSegment(workspace), pathSegment(owner), ...remotePath.split('/'));
  await mkdir(dirname(localPath), { recursive: true, mode: 0o700 });
  await writeFile(localPath, buffer, { mode: 0o600 });
  return { archived: true, provider: 'local', remotePath, fileUrl: `local:${remotePath}` };
}
