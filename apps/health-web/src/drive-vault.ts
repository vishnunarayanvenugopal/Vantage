import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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

  const localPath = localArchivePath(workspace, owner, remotePath);
  await mkdir(dirname(localPath), { recursive: true, mode: 0o700 });
  await writeFile(localPath, buffer, { mode: 0o600 });
  return { archived: true, provider: 'local', remotePath, fileUrl: `local:${remotePath}` };
}

/* ---------- Document index: archived and registered files, per person ---------- */

export type DocumentArchive = {
  archiveId: string;
  name: string;
  mimeType: string;
  driveFileId: string;
  webViewLink: string;
  folderPath: string;
  remotePath: string;
  provider: 'gdrive' | 'local' | 'index';
  hasLocalCopy: boolean;
  tags: string[];
  category: string;
  documentDate: string;
  notes: string;
  createdAt: string;
  updatedAt: string;
  /** Legacy fields kept so the statement importer's own reader still sees every record. */
  id?: string;
  fileName?: string;
  storedAt?: string;
  folder?: string;
  rowCount?: number;
};

export type DocumentArchiveInput = {
  archiveId?: string | undefined;
  name?: string | undefined;
  mimeType?: string | undefined;
  driveFileId?: string | undefined;
  webViewLink?: string | undefined;
  folderPath?: string | undefined;
  remotePath?: string | undefined;
  provider?: DocumentArchive['provider'] | undefined;
  hasLocalCopy?: boolean | undefined;
  tags?: string[] | undefined;
  category?: string | undefined;
  documentDate?: string | undefined;
  notes?: string | undefined;
};

export type DocumentSearchHit = Pick<DocumentArchive, 'archiveId' | 'name' | 'mimeType' | 'driveFileId' | 'webViewLink' | 'tags' | 'category' | 'documentDate' | 'hasLocalCopy'> & { score: number };

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    const tag = clean(item, 60);
    if (tag) seen.add(tag);
  }
  return [...seen].slice(0, 30);
}

function readArchives(profile: Record<string, unknown>, owner: string): DocumentArchive[] {
  const byUser = isPlainRecord(profile.documentArchivesByUser) ? profile.documentArchivesByUser : {};
  const list = byUser[owner];
  if (!Array.isArray(list)) return [];
  return list.filter(isPlainRecord).map(raw => {
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const stored = str(raw.storedAt);
    return {
      ...raw,
      archiveId: str(raw.archiveId) || str(raw.id),
      name: str(raw.name) || str(raw.fileName),
      mimeType: str(raw.mimeType),
      driveFileId: str(raw.driveFileId),
      webViewLink: str(raw.webViewLink),
      folderPath: str(raw.folderPath) || str(raw.folder),
      remotePath: str(raw.remotePath),
      provider: raw.provider === 'gdrive' || raw.provider === 'local' ? raw.provider : 'index',
      hasLocalCopy: raw.hasLocalCopy === true,
      tags: cleanTags(raw.tags),
      category: str(raw.category),
      documentDate: str(raw.documentDate),
      notes: str(raw.notes),
      createdAt: str(raw.createdAt) || stored,
      updatedAt: str(raw.updatedAt) || stored
    } as DocumentArchive;
  }).filter(doc => doc.archiveId && doc.name);
}

/** Merges new metadata over an old record; empty new values never erase old ones. */
export function mergeDocumentArchive(existing: DocumentArchive | undefined, input: DocumentArchiveInput, now: string, newId: () => string): DocumentArchive {
  const pick = (next: string, prev: string | undefined) => next || prev || '';
  const tags = cleanTags(input.tags);
  return {
    archiveId: existing?.archiveId ?? (clean(input.archiveId, 120) || newId()),
    name: pick(clean(input.name, 200), existing?.name) || 'file',
    mimeType: pick(clean(input.mimeType, 120), existing?.mimeType),
    driveFileId: pick(clean(input.driveFileId, 200), existing?.driveFileId),
    webViewLink: pick(clean(input.webViewLink, 600), existing?.webViewLink),
    folderPath: pick(clean(input.folderPath, 400), existing?.folderPath),
    remotePath: pick(clean(input.remotePath, 600), existing?.remotePath),
    provider: input.provider ?? existing?.provider ?? 'index',
    hasLocalCopy: input.hasLocalCopy ?? existing?.hasLocalCopy ?? false,
    tags: tags.length ? tags : existing?.tags ?? [],
    category: pick(clean(input.category, 80), existing?.category),
    documentDate: pick(clean(input.documentDate, 40), existing?.documentDate),
    notes: pick(clean(input.notes, 1000), existing?.notes),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(existing?.rowCount !== undefined ? { rowCount: existing.rowCount } : {})
  };
}

/** Adds the legacy fields every record in this list carries. */
function withLegacyFields(doc: DocumentArchive): DocumentArchive {
  return { ...doc, id: doc.archiveId, fileName: doc.name, storedAt: doc.storedAt || doc.createdAt, folder: doc.folder || doc.folderPath, rowCount: doc.rowCount ?? 0 };
}

/** Registers or updates files in this person's index. Matches an old record by archiveId, then by driveFileId. */
export async function upsertDocumentArchives(pool: Pool, workspace: string, owner: string, inputs: DocumentArchiveInput[]): Promise<DocumentArchive[]> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  const profile = isPlainRecord(rows[0]?.value) ? { ...rows[0].value } : {};
  const list = readArchives(profile, owner);
  const now = new Date().toISOString();
  const touched: DocumentArchive[] = [];
  for (const input of inputs) {
    const id = clean(input.archiveId, 120);
    const driveId = clean(input.driveFileId, 200);
    const at = list.findIndex(item => (id && item.archiveId === id) || (driveId && item.driveFileId === driveId));
    const merged = mergeDocumentArchive(at >= 0 ? list[at] : undefined, input, now, () => `doc-${randomUUID()}`);
    const finished = withLegacyFields(at >= 0 ? { ...list[at], ...merged } as DocumentArchive : merged);
    if (at >= 0) list[at] = finished; else list.unshift(finished);
    touched.push(finished);
  }
  const byUser = isPlainRecord(profile.documentArchivesByUser) ? { ...profile.documentArchivesByUser } : {};
  byUser[owner] = list.slice(0, 2000);
  profile.documentArchivesByUser = byUser;
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(profile)]
  );
  return touched;
}

export async function listIndexedDocuments(pool: Pool, workspace: string, owner: string): Promise<DocumentArchive[]> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  const profile = isPlainRecord(rows[0]?.value) ? rows[0].value : {};
  return readArchives(profile, owner);
}

function tokens(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Keyword ranking over name, tags, category, notes, date and folder. Name and tag hits rank highest; a prefix counts as a partial hit. */
export function searchDocumentArchives(list: DocumentArchive[], query: string, limit = 10): DocumentSearchHit[] {
  const words = tokens(query);
  const hits: DocumentSearchHit[] = [];
  for (const doc of list) {
    if (words.length === 0) { hits.push({ ...toHit(doc), score: 0 }); continue; }
    const fields: Array<[string, number]> = [
      [doc.name, 5], [doc.tags.join(' '), 4], [doc.category, 3], [doc.documentDate, 2], [doc.notes, 1.5], [doc.folderPath, 1]
    ];
    let score = 0;
    let matched = 0;
    for (const word of words) {
      let best = 0;
      for (const [text, rank] of fields) {
        const pool = tokens(text);
        if (pool.includes(word)) best = Math.max(best, rank);
        else if (word.length >= 3 && pool.some(t => t.startsWith(word) || (t.length >= 4 && word.startsWith(t)))) best = Math.max(best, rank * 0.6);
        else if (word.length >= 3 && text.toLowerCase().includes(word)) best = Math.max(best, rank * 0.4);
      }
      if (best > 0) matched += 1;
      score += best;
    }
    if (matched === 0) continue;
    score *= matched / words.length;
    hits.push({ ...toHit(doc), score: Math.round(score * 100) / 100 });
  }
  return hits.sort((a, b) => b.score - a.score || b.documentDate.localeCompare(a.documentDate)).slice(0, limit);
}

function toHit(doc: DocumentArchive): Omit<DocumentSearchHit, 'score'> {
  return {
    archiveId: doc.archiveId, name: doc.name, mimeType: doc.mimeType, driveFileId: doc.driveFileId,
    webViewLink: doc.webViewLink, tags: doc.tags, category: doc.category, documentDate: doc.documentDate,
    hasLocalCopy: doc.hasLocalCopy
  };
}

function localArchivePath(workspace: string, owner: string, remotePath: string): string {
  const parts = remotePath.split('/').filter(part => part && part !== '.' && part !== '..');
  return join(lifeOsDir(), 'drive-outbox', pathSegment(workspace), pathSegment(owner), ...parts);
}

/** Reads one indexed file's bytes: the private local copy first, then Drive through this person's own remote. */
export async function readDocumentBytes(pool: Pool, workspace: string, owner: string, doc: DocumentArchive): Promise<Buffer | null> {
  if (doc.remotePath && (doc.hasLocalCopy || doc.provider === 'local')) {
    try { return await readFile(localArchivePath(workspace, owner, doc.remotePath)); } catch { /* try Drive next */ }
  }
  const config = await readDriveVault(pool, workspace, owner);
  if (!config.enabled || !config.rcloneRemote) return null;
  const workDir = await mkdtemp(join(tmpdir(), 'vantage-drive-dl-'));
  try {
    if (doc.driveFileId) {
      await execFileAsync('rclone', ['backend', 'copyid', `${config.rcloneRemote}:`, doc.driveFileId, `${workDir}/`], { timeout: 120_000 });
      const names = await readdir(workDir);
      if (names[0]) return await readFile(join(workDir, names[0]));
    } else if (doc.remotePath && doc.provider === 'gdrive') {
      const target = join(workDir, 'download.bin');
      await execFileAsync('rclone', ['copyto', `${config.rcloneRemote}:${doc.remotePath}`, target], { timeout: 120_000 });
      return await readFile(target);
    }
    return null;
  } catch {
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
