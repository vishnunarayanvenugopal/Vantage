import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import type { Message } from '../../builder/src/contracts.js';
import { lifeOsDir } from './blocks.js';
import { upsertDocumentArchives } from './drive-vault.js';
import { readPrivacyPreferences } from './privacy-settings.js';
import {
  listTrackers,
  parseEntryValues,
  saveEntry,
  saveTracker,
  trackerContract,
  type TrackerContract,
  type TrackerField
} from './trackers.js';

const execFileAsync = promisify(execFile);
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const MAX_ARCHIVE_RECORDS = 50;
const MAX_VAULT_RULES = 20;
const MAX_DIGEST_CHARS = 12_000;
export const MAX_CHUNK_CHARS = 10_000;
export const MAX_CHUNKS = 8;
const MAX_SCAN_PAGES = 6;
const SCANNED_TEXT_THRESHOLD = 60;
const IMAGE_MIME_PATTERN = /^image\/(png|jpe?g|webp)$/i;
const DEFAULT_PROPOSED_TABLE = 'Imported Reports';
const NUMERIC_TYPES = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating']);

export type DocumentGenerator = (
  messages: readonly Message[],
  seed: number
) => Promise<{ text: string } | string>;

export type DocumentImage = { mimeType: string; data: string };

/** A multimodal generator: one instruction text plus inline images in, JSON text out. */
export type DocumentVisionGenerator = (prompt: string, images: readonly DocumentImage[]) => Promise<{ text: string } | string>;

/** Stores the original file for one person and returns where it went. Supplied by the caller. */
export type DocumentFileArchiver = (file: {
  fileName: string;
  mimeType: string;
  buffer: Buffer;
  kind: 'report' | 'scan';
}) => Promise<{ fileUrl: string; archiveId?: string; webViewLink?: string } | null>;

export type DocumentArchiveRecord = {
  id: string;
  fileName: string;
  storedAt: string;
  folder: string;
  rowCount: number;
};

export type PdfUnlockRuleSummary = {
  id: string;
  label: string;
  matchPattern: string;
  createdAt: string;
};

type StoredPdfUnlockRule = PdfUnlockRuleSummary & {
  iv: string;
  tag: string;
  cipher: string;
};

export type ParseDocumentInput = {
  pool: Pool;
  workspace: string;
  owner: string;
  trackerId?: string;
  /** When no table is named: use a matching long-format table, or propose one to create on commit. */
  autoProposeTable?: boolean;
  proposedTableName?: string;
  fileName: string;
  mimeType?: string;
  base64: string;
  password?: string;
  archive?: boolean;
  timeZone?: string;
  generate?: DocumentGenerator;
  generateWithImages?: DocumentVisionGenerator;
};

export type ParseDocumentResult = {
  previewId: string;
  fileName: string;
  targetTable: string;
  trackerId: string;
  totalParsed: number;
  newRowCount: number;
  duplicateCount: number;
  skippedInvalid: number;
  sampleRows: Record<string, unknown>[];
  insights: string[];
  archiveFolder: string | null;
  pageCount: number;
  chunkCount: number;
  truncated: boolean;
  flaggedCount: number;
  /** True when the table does not exist yet and is created on commit. */
  proposedTable: boolean;
  /** 'report' for a document, 'scan' for an image. Decides the archive folder. */
  fileKind: 'report' | 'scan';
};

export type CommitDocumentPreviewInput = {
  pool: Pool;
  workspace: string;
  owner: string;
  previewId: string;
  archiveFile?: DocumentFileArchiver;
};

export type CommitDocumentPreviewResult = {
  ok: true;
  imported: number;
  skippedDuplicates: number;
  tableName: string;
  trackerId: string;
  createdTable: boolean;
  fileUrl: string | null;
  archiveProvider?: string;
  fileName: string;
  /** A browser link to the stored original, when one exists. */
  driveWebViewLink: string | null;
};

type PreparedRow = {
  values: Record<string, unknown>;
  occurredAt: string;
  retryKey: string;
};

type PendingPreview = {
  previewId: string;
  workspace: string;
  owner: string;
  trackerId: string;
  tableName: string;
  proposedContract: TrackerContract | null;
  timeZone: string;
  rows: PreparedRow[];
  duplicateCount: number;
  fileName: string;
  mimeType: string;
  fileKind: 'report' | 'scan';
  buffer: Buffer;
  expiresAt: number;
  flaggedCount: number;
};

const pendingPreviews = new Map<string, PendingPreview>();

export type PendingDocumentPreview = { previewId: string; fileName: string; tableName: string; totalParsed: number; flaggedCount: number };

/** Active (not expired) previews waiting to be saved for one person, newest first. */
export function listPendingDocumentPreviewsForUser(workspace: string, owner: string): PendingDocumentPreview[] {
  pruneExpiredPreviews();
  const found: PendingPreview[] = [];
  for (const item of pendingPreviews.values()) {
    if (item.workspace === workspace && item.owner === owner) found.push(item);
  }
  return found
    .sort((a, b) => b.expiresAt - a.expiresAt)
    .map(item => ({
      previewId: item.previewId,
      fileName: item.fileName,
      tableName: item.tableName,
      totalParsed: item.rows.length + item.duplicateCount,
      flaggedCount: item.flaggedCount
    }));
}

function previewMapKey(workspace: string, owner: string, previewId: string) {
  return `${workspace}\0${owner}\0${previewId}`;
}

function pruneExpiredPreviews(now = Date.now()) {
  for (const [key, item] of pendingPreviews) {
    if (item.expiresAt <= now) pendingPreviews.delete(key);
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return cleaned || fallback;
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw || 'document.csv');
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+/, '').slice(0, 120);
  return cleaned || 'document.dat';
}

function parseRfc4180(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows;
}

function detectDelimiter(text: string): string {
  const sampleLines = text.split(/\r?\n/).slice(0, 20).filter(line => line.trim().length > 0);
  let tabScore = 0;
  let commaScore = 0;
  for (const line of sampleLines) {
    const tabs = (line.match(/\t/g) ?? []).length;
    const commas = (line.match(/,/g) ?? []).length;
    if (tabs >= 2) tabScore += tabs;
    if (commas >= 2) commaScore += commas;
  }
  return tabScore > commaScore ? '\t' : ',';
}

/**
 * RFC-4180 CSV/TSV parser that handles quoted commas, escaped quotes, CRLF,
 * and skips leading preamble/metadata lines by locating the first row with >= 3 non-empty columns.
 */
export function parseDelimitedText(text: string): { headers: string[]; rows: Record<string, string>[] } {
  const clean = text.replace(/^\uFEFF/, '');
  if (!clean.trim()) return { headers: [], rows: [] };

  const delimiter = detectDelimiter(clean);
  const matrix = parseRfc4180(clean, delimiter);

  let headerIndex = matrix.findIndex(r => r.filter(c => c.length > 0).length >= 3);
  if (headerIndex === -1) {
    headerIndex = matrix.findIndex(r => r.filter(c => c.length > 0).length >= 2);
  }
  if (headerIndex === -1) {
    headerIndex = matrix.findIndex(r => r.filter(c => c.length > 0).length >= 1);
  }
  if (headerIndex === -1) return { headers: [], rows: [] };

  const rawHeaders = matrix[headerIndex]!;
  const seen = new Map<string, number>();
  const headers = rawHeaders.map((h, idx) => {
    const base = h.trim() || `column_${idx + 1}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_${count + 1}`;
  });

  const rows: Record<string, string>[] = [];
  for (let i = headerIndex + 1; i < matrix.length; i += 1) {
    const cells = matrix[i]!;
    if (cells.every(c => c.length === 0)) continue;
    const record: Record<string, string> = {};
    for (let col = 0; col < headers.length; col += 1) {
      record[headers[col]!] = cells[col] ?? '';
    }
    rows.push(record);
  }

  return { headers, rows };
}

/**
 * Extracts text from a PDF buffer using `pdftotext -layout` with an optional in-memory password.
 * Temp files are created with 0600 permissions and always removed in `finally`.
 */
export async function extractPdfText(pdfBuffer: Buffer, password?: string): Promise<string> {
  const workDir = await mkdtemp(join(tmpdir(), 'vantage-doc-'));
  const tmpPdfPath = join(workDir, 'input.pdf');
  try {
    await writeFile(tmpPdfPath, pdfBuffer, { mode: 0o600 });
    const args = ['-layout', ...(password ? ['-upw', password] : []), tmpPdfPath, '-'];
    const { stdout } = await execFileAsync('pdftotext', args, {
      timeout: 15_000,
      maxBuffer: 4_000_000
    });
    return stdout;
  } catch {
    throw new Error('PDF text extraction failed (check password or export as CSV).');
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Pages 1..max rendered to PNG at 150 dpi with pdftoppm. Returns [] when pdftoppm is not installed or fails. */
export async function renderPdfPages(pdfBuffer: Buffer, password?: string, maxPages = MAX_SCAN_PAGES): Promise<DocumentImage[]> {
  const workDir = await mkdtemp(join(tmpdir(), 'vantage-doc-img-'));
  try {
    await writeFile(join(workDir, 'input.pdf'), pdfBuffer, { mode: 0o600 });
    const args = ['-png', '-r', '150', '-f', '1', '-l', String(maxPages), ...(password ? ['-upw', password] : []), join(workDir, 'input.pdf'), join(workDir, 'page')];
    await execFileAsync('pdftoppm', args, { timeout: 60_000, maxBuffer: 4_000_000 });
    const names = (await readdir(workDir)).filter(name => /^page-\d+\.png$/.test(name)).sort();
    const images: DocumentImage[] = [];
    for (const name of names.slice(0, maxPages)) {
      images.push({ mimeType: 'image/png', data: (await readFile(join(workDir, name))).toString('base64') });
    }
    return images;
  } catch {
    return [];
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Total pages according to pdfinfo, or 0 when it is unavailable. */
async function pdfInfoPageCount(pdfBuffer: Buffer, password?: string): Promise<number> {
  const workDir = await mkdtemp(join(tmpdir(), 'vantage-doc-info-'));
  try {
    const path = join(workDir, 'input.pdf');
    await writeFile(path, pdfBuffer, { mode: 0o600 });
    const { stdout } = await execFileAsync('pdfinfo', [...(password ? ['-upw', password] : []), path], { timeout: 10_000 });
    const match = /^Pages:\s+(\d+)/m.exec(stdout);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function numberOrNull(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/,/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** 'low' or 'high' when the value falls outside the numeric reference limits, 'normal' when inside, '' when it cannot be judged. */
export function computeNumericRangeFlag(value: unknown, refLow: unknown, refHigh: unknown): 'low' | 'high' | 'normal' | '' {
  const v = numberOrNull(value);
  const low = numberOrNull(refLow);
  const high = numberOrNull(refHigh);
  if (v === null || (low === null && high === null)) return '';
  if (low !== null && v < low) return 'low';
  if (high !== null && v > high) return 'high';
  return 'normal';
}

/** Fills a blank flag from numeric limits on the same row. Only acts when the row's table has those three columns. */
function applyRangeFlag(contract: TrackerContract, row: Record<string, unknown>): void {
  const names = new Set(contract.fields.map(field => field.name));
  if (!names.has('flag') || !names.has('value') || !names.has('ref_low') || !names.has('ref_high')) return;
  const current = row.flag;
  if (typeof current === 'string' ? current.trim() !== '' : current !== undefined && current !== null) return;
  const flag = computeNumericRangeFlag(row.value, row.ref_low, row.ref_high);
  if (flag) row.flag = flag;
}

function isFlagged(row: Record<string, unknown>): boolean {
  if (typeof row.flag !== 'string') return false;
  return /^(H|L|HH|LL|LOW|HIGH|ABNORMAL|CRITICAL|OUT\b.*)$/.test(normalizeFlag(row.flag));
}

/** A flag as stored on a row: trimmed, upper case, trailing star marks removed. */
export function normalizeFlag(raw: string): string {
  return raw.trim().replace(/\*+$/, '').trim().toUpperCase();
}

/** How many rows carry a flag that marks them out of range. */
export function countFlaggedRows(rows: Array<{ values: Record<string, unknown> }>): number {
  return rows.filter(r => isFlagged(r.values)).length;
}

/**
 * Splits extracted text into page-aware chunks of at most `maxChars`. Pages (form-feed separated) are packed together;
 * a page longer than a chunk is cut on line breaks. Anything past `maxChunks` is dropped and reported as truncated.
 */
export function splitIntoChunks(
  text: string,
  maxChars = MAX_CHUNK_CHARS,
  maxChunks = MAX_CHUNKS
): { chunks: string[]; pageCount: number; truncated: boolean } {
  const pages = text.split('\f').map(page => page.replace(/\s+$/, '')).filter(page => page.trim().length > 0);
  const pieces: string[] = [];
  pages.forEach((page, index) => {
    const header = `--- page ${index + 1} ---\n`;
    const room = Math.max(200, maxChars - header.length);
    if (header.length + page.length <= maxChars) {
      pieces.push(header + page);
      return;
    }
    let current = '';
    const flush = () => { if (current) pieces.push(header + current); current = ''; };
    for (const line of page.split('\n')) {
      for (let i = 0; i < Math.max(line.length, 1); i += room) {
        const part = line.slice(i, i + room);
        if (current && current.length + part.length + 1 > room) flush();
        current += (current ? '\n' : '') + part;
      }
    }
    flush();
  });
  const chunks: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (current && current.length + piece.length + 1 > maxChars) {
      chunks.push(current);
      current = '';
    }
    current += (current ? '\n' : '') + piece;
  }
  if (current) chunks.push(current);
  const truncated = chunks.length > maxChunks;
  return { chunks: chunks.slice(0, maxChunks), pageCount: pages.length, truncated };
}

/** Merges rows extracted from several chunks, dropping exact repeats (such as a header row printed on every page). */
export function mergeExtractedRows(lists: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>): Record<string, unknown>[] {
  const seen = new Set<string>();
  const merged: Record<string, unknown>[] = [];
  for (const list of lists) {
    for (const row of list) {
      const normal: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) normal[key] = typeof value === 'string' ? value.trim() : value;
      const key = canonicalJson(normal);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
    }
  }
  return merged;
}

const LONG_FORMAT_FIELDS: TrackerField[] = [
  { name: 'on_date', label: 'Date', type: 'date', required: true },
  { name: 'parameter', label: 'Parameter', type: 'text', required: true },
  { name: 'value', label: 'Value', type: 'number', required: false },
  { name: 'unit', label: 'Unit', type: 'text', required: false },
  { name: 'ref_low', label: 'Reference low', type: 'number', required: false },
  { name: 'ref_high', label: 'Reference high', type: 'number', required: false },
  { name: 'flag', label: 'Flag', type: 'text', required: false },
  { name: 'file_url', label: 'File link', type: 'text', required: false },
  { name: 'notes', label: 'Notes', type: 'text', required: false }
];

function proposeLongFormatContract(name: string | undefined): TrackerContract {
  const title = (name?.trim() || DEFAULT_PROPOSED_TABLE).slice(0, 40).trim() || DEFAULT_PROPOSED_TABLE;
  return trackerContract.parse({ name: title, timeField: 'on_date', fields: LONG_FORMAT_FIELDS });
}

/** A stored table that already has the long-format shape: a date, a parameter and a value. */
function findLongFormatTracker<T extends { name: string; timeField: string; fields: TrackerField[] }>(trackers: readonly T[], wanted?: string): T | undefined {
  const fits = trackers.filter(t => {
    const names = new Set(t.fields.map(f => f.name));
    return names.has('parameter') && names.has('value') && names.has(t.timeField);
  });
  if (wanted) {
    const named = fits.find(t => t.name.toLowerCase() === wanted.trim().toLowerCase());
    if (named) return named;
  }
  return fits[0];
}

function rowRetryKey(trackerKey: string, values: Record<string, unknown>): string {
  return 'doc-' + createHash('sha256').update(trackerKey + canonicalJson(values)).digest('hex').slice(0, 24);
}

function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function mapHeadersToFields(headers: string[], fields: readonly TrackerField[]): Map<string, TrackerField> {
  const mapping = new Map<string, TrackerField>();
  const usedFields = new Set<string>();

  const normHeaders = headers.map(h => ({ raw: h, norm: normalizeKey(h) }));
  const normFields = fields.map(f => ({
    field: f,
    nameNorm: normalizeKey(f.name),
    labelNorm: normalizeKey(f.label)
  }));

  // Pass 1: exact normalized match on name or label
  for (const h of normHeaders) {
    if (!h.norm) continue;
    const match = normFields.find(
      f => !usedFields.has(f.field.name) && (f.nameNorm === h.norm || f.labelNorm === h.norm)
    );
    if (match) {
      mapping.set(h.raw, match.field);
      usedFields.add(match.field.name);
    }
  }

  // Pass 2: substring match on name or label
  for (const h of normHeaders) {
    if (mapping.has(h.raw) || !h.norm) continue;
    const match = normFields.find(
      f =>
        !usedFields.has(f.field.name) &&
        (h.norm.includes(f.nameNorm) ||
          f.nameNorm.includes(h.norm) ||
          h.norm.includes(f.labelNorm) ||
          f.labelNorm.includes(h.norm))
    );
    if (match) {
      mapping.set(h.raw, match.field);
      usedFields.add(match.field.name);
    }
  }

  return mapping;
}

const MONTH_MAP: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
};

function coerceDateString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(trimmed);
  if (iso) {
    return `${iso[1]}-${iso[2]!.padStart(2, '0')}-${iso[3]!.padStart(2, '0')}`;
  }

  const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/.exec(trimmed);
  if (dmy) {
    const year = dmy[3]!.length === 2 ? `20${dmy[3]}` : dmy[3]!;
    const a = Number(dmy[1]);
    const b = Number(dmy[2]);
    const day = a > 12 ? a : b > 12 ? b : a;
    const month = a > 12 ? b : b > 12 ? a : b;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  const dMonY = /^(\d{1,2})[\s-]([a-zA-Z]{3,9})[\s-](\d{2,4})$/.exec(trimmed);
  if (dMonY) {
    const month = MONTH_MAP[dMonY[2]!.slice(0, 3).toLowerCase()];
    if (month) {
      const year = dMonY[3]!.length === 2 ? `20${dMonY[3]}` : dMonY[3]!;
      return `${year}-${month}-${dMonY[1]!.padStart(2, '0')}`;
    }
  }

  return trimmed;
}

function coerceFieldValue(field: TrackerField, raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string' && raw.trim() === '') return undefined;

  if (field.type === 'date') {
    return coerceDateString(raw);
  }
  if (NUMERIC_TYPES.has(field.type)) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
    if (typeof raw === 'string') {
      const cleaned = raw.replace(/[,\s]/g, '').replace(/^[^0-9.+-]+/, '').replace(/[^0-9.+-]+$/, '');
      if (!cleaned) return undefined;
      const num = Number(cleaned);
      return Number.isFinite(num) ? num : undefined;
    }
    return undefined;
  }
  if (field.type === 'choice' && typeof raw === 'string' && field.choices?.length) {
    const trimmed = raw.trim().toLowerCase();
    const exact = field.choices.find(c => c.toLowerCase() === trimmed);
    if (exact) return exact;
    const partial = field.choices.find(
      c => c.toLowerCase().includes(trimmed) || trimmed.includes(c.toLowerCase())
    );
    if (partial) return partial;
    const fallback = field.choices.find(c => c.toLowerCase() === 'other');
    return fallback ?? raw.trim();
  }
  return typeof raw === 'string' ? raw.trim() : raw;
}

function mapRawRowsDeterministically(
  rawRows: Record<string, unknown>[],
  contract: TrackerContract
): { mappedRows: Record<string, unknown>[]; unmappedChoices: boolean } {
  const headers = rawRows.length > 0 ? Object.keys(rawRows[0]!) : [];
  const headerMap = mapHeadersToFields(headers, contract.fields);
  const mappedRows: Record<string, unknown>[] = [];
  let unmappedChoices = false;

  for (const rawRow of rawRows) {
    const next: Record<string, unknown> = {};
    for (const [header, field] of headerMap) {
      const val = coerceFieldValue(field, rawRow[header]);
      if (val !== undefined) next[field.name] = val;
    }
    for (const field of contract.fields) {
      if (field.type === 'choice' && next[field.name] === undefined) {
        unmappedChoices = true;
      }
    }
    if (Object.keys(next).length > 0) mappedRows.push(next);
  }

  return { mappedRows, unmappedChoices };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const stripped = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  try {
    const parsed = JSON.parse(stripped);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(stripped.slice(start, end + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function extractionMessages(contract: TrackerContract, digest: string): { system: string; user: string } {
  const schemaSummary = contract.fields.map(f => ({
    name: f.name,
    label: f.label,
    type: f.type,
    required: f.required,
    ...(f.choices ? { choices: f.choices } : {})
  }));
  return {
    system:
      'You extract structured rows from a user document into a target table schema. ' +
      'Return ONLY a single JSON object with keys "rows" (array of row objects matching the schema field names) ' +
      'and "insights" (array of 1 to 4 concise factual observations about the document). ' +
      'Format date fields as YYYY-MM-DD, numeric fields as finite JSON numbers, and choice fields strictly from the allowed choices. ' +
      'When the document prints limits or a flag beside a value, fill the matching schema fields. ' +
      'Extract every row you can see; do not stop early.',
    user: JSON.stringify({
      table: contract.name,
      fields: schemaSummary,
      ...(digest ? { document: digest.slice(0, MAX_DIGEST_CHARS) } : {})
    })
  };
}

function readExtraction(response: { text: string } | string): { rows: Record<string, unknown>[]; insights: string[] } {
  const text = typeof response === 'string' ? response : response.text;
  const parsed = extractJsonObject(text);
  if (!parsed) return { rows: [], insights: [] };
  const rows = Array.isArray(parsed.rows)
    ? parsed.rows.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r))
    : [];
  const insights = Array.isArray(parsed.insights)
    ? parsed.insights.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 6)
    : [];
  return { rows, insights };
}

async function analyzeWithGenerator(
  generate: DocumentGenerator,
  contract: TrackerContract,
  digest: string
): Promise<{ rows: Record<string, unknown>[]; insights: string[] }> {
  const { system, user } = extractionMessages(contract, digest);
  const messages: Message[] = [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
  return readExtraction(await generate(messages, 41));
}

async function analyzeWithVision(
  vision: DocumentVisionGenerator,
  contract: TrackerContract,
  images: readonly DocumentImage[]
): Promise<{ rows: Record<string, unknown>[]; insights: string[] }> {
  const { system, user } = extractionMessages(contract, '');
  return readExtraction(await vision(`${system}\n\n${user}\n\nThe document is in the attached page images, in order.`, images));
}

function rowOccurredAt(contract: TrackerContract, parsed: Record<string, unknown>): string {
  const timeVal = parsed[contract.timeField];
  if (typeof timeVal === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(timeVal)) return `${timeVal}T12:00:00.000Z`;
    if (!Number.isNaN(Date.parse(timeVal))) return new Date(timeVal).toISOString();
  }
  return new Date().toISOString();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function saveArchiveRecord(
  pool: Pool,
  workspace: string,
  owner: string,
  record: DocumentArchiveRecord
): Promise<void> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace=$1',
    [workspace]
  );
  const existingValue = isPlainRecord(rows[0]?.value) ? { ...rows[0].value } : {};
  const byUser = isPlainRecord(existingValue.documentArchivesByUser)
    ? { ...existingValue.documentArchivesByUser }
    : {};
  const currentList = Array.isArray(byUser[owner]) ? (byUser[owner] as DocumentArchiveRecord[]) : [];
  const nextList = [record, ...currentList].slice(0, MAX_ARCHIVE_RECORDS);
  byUser[owner] = nextList;
  existingValue.documentArchivesByUser = byUser;

  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(existingValue)]
  );
}

/**
 * Parses an uploaded CSV, TSV, JSON, or PDF document against a target stored table.
 * Returns a preview without mutating `tracker_entries`.
 */
export async function parseDocumentForTracker(input: ParseDocumentInput): Promise<ParseDocumentResult> {
  pruneExpiredPreviews();
  const { pool, workspace, owner, fileName, mimeType, base64, password, archive, generate, generateWithImages } = input;
  const timeZone = input.timeZone || 'UTC';

  const trackers = await listTrackers(pool, workspace, owner);
  let trackerId = input.trackerId?.trim() ?? '';
  let proposedContract: TrackerContract | null = null;
  let tracker = trackerId ? trackers.find(t => t.id === trackerId) : undefined;
  if (trackerId && !tracker) throw new Error('Target table not found.');
  if (!trackerId) {
    if (!input.autoProposeTable) throw new Error('Target table not found.');
    tracker = findLongFormatTracker(trackers, input.proposedTableName);
    if (tracker) trackerId = tracker.id;
    else proposedContract = proposeLongFormatContract(input.proposedTableName);
  }
  const contract = proposedContract ?? trackerContract.parse({
    name: tracker!.name,
    timeField: tracker!.timeField,
    fields: tracker!.fields
  });
  const keyBase = trackerId || `new:${contract.name}`;

  const cleanBase64 = base64.replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(cleanBase64, 'base64');
  if (buffer.length === 0) throw new Error('Uploaded document is empty.');

  const lowerName = fileName.toLowerCase();
  const isPdf =
    mimeType?.toLowerCase().includes('pdf') ||
    lowerName.endsWith('.pdf') ||
    buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  const isJson = mimeType?.toLowerCase().includes('json') || lowerName.endsWith('.json');
  const declaredMime = (mimeType ?? '').toLowerCase().split(';')[0]!.trim();
  const imageMime = IMAGE_MIME_PATTERN.test(declaredMime)
    ? declaredMime.replace('image/jpg', 'image/jpeg')
    : /\.(jpe?g)$/.test(lowerName) ? 'image/jpeg' : /\.png$/.test(lowerName) ? 'image/png' : /\.webp$/.test(lowerName) ? 'image/webp' : '';
  const isImage = !isPdf && imageMime !== '';

  let candidateRows: Record<string, unknown>[] = [];
  let insights: string[] = [];
  let pageCount = 1;
  let chunkCount = 1;
  let truncated = false;

  if (isImage) {
    if (!generateWithImages) throw new Error('Image extraction is unavailable right now.');
    const aiResult = await analyzeWithVision(generateWithImages, contract, [{ mimeType: imageMime, data: buffer.toString('base64') }]);
    candidateRows = aiResult.rows;
    insights = aiResult.insights;
  } else if (isPdf) {
    let pdfText = '';
    let usedPassword = '';
    const manualPassword = password?.trim() ? password : '';
    if (manualPassword) {
      pdfText = await extractPdfText(buffer, manualPassword);
      usedPassword = manualPassword;
    } else {
      try {
        pdfText = await extractPdfText(buffer);
      } catch (initialError) {
        const vaultSecrets = await resolvePdfVaultSecrets(pool, workspace, owner, fileName);
        let unlocked = false;
        for (const secret of vaultSecrets) {
          try {
            pdfText = await extractPdfText(buffer, secret);
            usedPassword = secret;
            unlocked = true;
            break;
          } catch {
            // Try next saved key
          }
        }
        if (!unlocked) {
          throw initialError;
        }
      }
    }
    if (pdfText.replace(/\s+/g, ' ').trim().length < SCANNED_TEXT_THRESHOLD) {
      // Scanned or image-only PDF: render pages and let the multimodal generator read them.
      if (!generateWithImages) throw new Error('PDF contains no extractable text (try exporting as CSV).');
      const images = await renderPdfPages(buffer, usedPassword || undefined);
      if (images.length === 0) throw new Error('PDF contains no extractable text and its pages could not be rendered (try exporting as CSV).');
      const total = await pdfInfoPageCount(buffer, usedPassword || undefined);
      pageCount = Math.max(total, images.length);
      truncated = pageCount > images.length;
      const aiResult = await analyzeWithVision(generateWithImages, contract, images);
      candidateRows = aiResult.rows;
      insights = aiResult.insights;
    } else {
      if (!generate) {
        throw new Error('AI extraction is unavailable for PDF documents; please upload a CSV.');
      }
      const split = splitIntoChunks(pdfText);
      pageCount = split.pageCount;
      chunkCount = split.chunks.length;
      truncated = split.truncated;
      const lists: Record<string, unknown>[][] = [];
      const allInsights: string[] = [];
      for (const chunk of split.chunks) {
        const result = await analyzeWithGenerator(generate, contract, chunk);
        lists.push(result.rows);
        for (const note of result.insights) if (!allInsights.includes(note)) allInsights.push(note);
      }
      candidateRows = mergeExtractedRows(lists);
      insights = allInsights.slice(0, 6);
    }
  } else if (isJson) {
    const text = buffer.toString('utf8');
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(text);
    } catch {
      throw new Error('Invalid JSON document.');
    }
    const rawArray = Array.isArray(rawJson)
      ? rawJson
      : isPlainRecord(rawJson) && Array.isArray(rawJson.rows)
        ? rawJson.rows
        : isPlainRecord(rawJson) && Array.isArray(rawJson.data)
          ? rawJson.data
          : [];
    const rawObjects = rawArray.filter(isPlainRecord);
    const { mappedRows, unmappedChoices } = mapRawRowsDeterministically(rawObjects, contract);
    candidateRows = mappedRows;
    if (generate && (candidateRows.length === 0 || unmappedChoices)) {
      const aiResult = await analyzeWithGenerator(generate, contract, text);
      if (aiResult.rows.length > 0) candidateRows = aiResult.rows;
      insights = aiResult.insights;
    }
  } else {
    const text = buffer.toString('utf8');
    const { rows: delimitedRows } = parseDelimitedText(text);
    const { mappedRows, unmappedChoices } = mapRawRowsDeterministically(delimitedRows, contract);
    candidateRows = mappedRows;
    if (generate && (candidateRows.length === 0 || unmappedChoices)) {
      const aiResult = await analyzeWithGenerator(generate, contract, text);
      if (aiResult.rows.length > 0) candidateRows = aiResult.rows;
      insights = aiResult.insights;
    }
  }

  const validRows: PreparedRow[] = [];
  let skippedInvalid = 0;

  for (const row of candidateRows) {
    const coerced: Record<string, unknown> = {};
    for (const field of contract.fields) {
      if (row[field.name] !== undefined) {
        const val = coerceFieldValue(field, row[field.name]);
        if (val !== undefined) coerced[field.name] = val;
      }
    }
    try {
      applyRangeFlag(contract, coerced);
      const parsed = parseEntryValues(contract, coerced);
      const retryKey = rowRetryKey(keyBase, parsed);
      validRows.push({
        values: parsed,
        occurredAt: rowOccurredAt(contract, parsed),
        retryKey
      });
    } catch {
      skippedInvalid += 1;
    }
  }

  const existingKeys = new Set<string>();
  if (validRows.length > 0 && trackerId) {
    const allKeys = [...new Set(validRows.map(r => r.retryKey))];
    const { rows: existing } = await pool.query<{ retry_key: string }>(
      'SELECT retry_key FROM tracker_entries WHERE workspace=$1 AND owner=$2 AND retry_key = ANY($3::text[])',
      [workspace, owner, allKeys]
    );
    for (const item of existing) {
      if (typeof item.retry_key === 'string') existingKeys.add(item.retry_key);
    }
  }

  const seenInUpload = new Set<string>();
  const newRows: PreparedRow[] = [];
  let duplicateCount = 0;

  for (const row of validRows) {
    if (existingKeys.has(row.retryKey) || seenInUpload.has(row.retryKey)) {
      duplicateCount += 1;
    } else {
      seenInUpload.add(row.retryKey);
      newRows.push(row);
    }
  }

  let archiveFolder: string | null = null;
  if (archive) {
    const privacy = await readPrivacyPreferences(pool, workspace);
    const folderName = sanitizeSegment(privacy.byoDriveFolder || 'Vantage-Statements', 'Vantage-Statements');
    const archiveDir = join(lifeOsDir(), 'archives', sanitizeSegment(workspace, 'workspace'), folderName);
    await mkdir(archiveDir, { recursive: true, mode: 0o700 });
    const archiveId = randomUUID();
    const safeName = sanitizeFileName(fileName);
    await writeFile(join(archiveDir, `${archiveId}-${safeName}`), buffer, { mode: 0o600 });
    await saveArchiveRecord(pool, workspace, owner, {
      id: archiveId,
      fileName: safeName,
      storedAt: new Date().toISOString(),
      folder: folderName,
      rowCount: validRows.length
    });
    archiveFolder = folderName;
  }

  const previewId = randomUUID();
  pendingPreviews.set(previewMapKey(workspace, owner, previewId), {
    previewId,
    workspace,
    owner,
    trackerId,
    tableName: contract.name,
    proposedContract,
    timeZone,
    rows: newRows,
    duplicateCount,
    fileName,
    mimeType: isPdf ? 'application/pdf' : imageMime || declaredMime || 'application/octet-stream',
    fileKind: isImage ? 'scan' : 'report',
    buffer,
    expiresAt: Date.now() + PREVIEW_TTL_MS,
    flaggedCount: countFlaggedRows(newRows)
  });

  return {
    previewId,
    fileName,
    targetTable: contract.name,
    trackerId,
    totalParsed: validRows.length,
    newRowCount: newRows.length,
    duplicateCount,
    skippedInvalid,
    sampleRows: newRows.slice(0, 25).map(r => r.values),
    insights,
    archiveFolder,
    pageCount,
    chunkCount,
    truncated,
    flaggedCount: countFlaggedRows(newRows),
    proposedTable: proposedContract !== null,
    fileKind: isImage ? 'scan' : 'report'
  };
}

/**
 * Commits a previously previewed document import into `tracker_entries`.
 */
export async function commitDocumentPreview(
  input: CommitDocumentPreviewInput
): Promise<CommitDocumentPreviewResult> {
  pruneExpiredPreviews();
  const { pool, workspace, owner, previewId } = input;
  const key = previewMapKey(workspace, owner, previewId);
  const preview = pendingPreviews.get(key);
  if (!preview || preview.workspace !== workspace || preview.owner !== owner) {
    throw new Error('Import preview not found or expired. Please upload the document again.');
  }

  let trackerId = preview.trackerId;
  let createdTable = false;
  let contract: TrackerContract | null = preview.proposedContract;
  if (!trackerId) {
    // The table was only proposed. Reuse one that appeared since, otherwise create it now.
    const trackers = await listTrackers(pool, workspace, owner);
    const same = trackers.find(t => t.name.toLowerCase() === preview.tableName.toLowerCase());
    if (same) {
      trackerId = same.id;
      contract = trackerContract.parse({ name: same.name, timeField: same.timeField, fields: same.fields });
    } else {
      if (!contract) throw new Error('Import preview is missing its table.');
      trackerId = (await saveTracker(pool, workspace, owner, contract)).id;
      createdTable = true;
    }
  } else {
    const trackers = await listTrackers(pool, workspace, owner);
    const found = trackers.find(t => t.id === trackerId);
    if (!found) throw new Error('Target table not found.');
    contract = trackerContract.parse({ name: found.name, timeField: found.timeField, fields: found.fields });
  }

  let fileUrl: string | null = null;
  let archiveProvider: string | undefined;
  let archiveId = '';
  let webViewLink = '';
  if (input.archiveFile && preview.rows.length > 0) {
    try {
      const stored = await input.archiveFile({
        fileName: preview.fileName,
        mimeType: preview.mimeType,
        buffer: preview.buffer,
        kind: preview.fileKind
      });
      if (stored?.fileUrl) {
        fileUrl = stored.fileUrl;
        archiveId = stored.archiveId ?? '';
        webViewLink = stored.webViewLink ?? '';
        archiveProvider = fileUrl.startsWith('local:') ? 'local' : 'gdrive';
      }
    } catch {
      // Archiving never blocks saving the rows.
    }
  }
  const linkField = contract?.fields.some(f => f.name === 'file_url' && f.type === 'text') === true;

  let imported = 0;
  for (const row of preview.rows) {
    const values = fileUrl && linkField && !row.values.file_url ? { ...row.values, file_url: fileUrl } : row.values;
    await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      trackerId,
      values,
      row.occurredAt,
      preview.timeZone,
      preview.trackerId ? row.retryKey : rowRetryKey(trackerId, row.values)
    );
    imported += 1;
  }

  pendingPreviews.delete(key);
  if (archiveId) {
    // The stored original is now tied to saved rows. Never blocks the save.
    await upsertDocumentArchives(pool, workspace, owner, [{ archiveId, status: 'committed', rowCount: imported }]).catch(() => []);
  }
  return {
    fileName: preview.fileName,
    driveWebViewLink: webViewLink || (fileUrl && /^https?:/.test(fileUrl) ? fileUrl : null),
    ok: true,
    imported,
    skippedDuplicates: preview.duplicateCount,
    tableName: preview.tableName,
    trackerId,
    createdTable,
    fileUrl,
    ...(archiveProvider ? { archiveProvider } : {})
  };
}

/**
 * Lists archived document metadata for the user along with their configured isolated folder name.
 */
export async function listDocumentArchives(
  pool: Pool,
  workspace: string,
  owner: string
): Promise<{ folder: string; archives: DocumentArchiveRecord[] }> {
  const privacy = await readPrivacyPreferences(pool, workspace);
  const folder = sanitizeSegment(privacy.byoDriveFolder || 'Vantage-Statements', 'Vantage-Statements');
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace=$1',
    [workspace]
  );
  const record = isPlainRecord(rows[0]?.value) ? rows[0].value : {};
  const byUser = isPlainRecord(record.documentArchivesByUser) ? record.documentArchivesByUser : {};
  const rawList = Array.isArray(byUser[owner]) ? byUser[owner] : [];
  const archives: DocumentArchiveRecord[] = rawList
    .filter(isPlainRecord)
    .map(item => ({
      id: typeof item.id === 'string' ? item.id : '',
      fileName: typeof item.fileName === 'string' ? item.fileName : '',
      storedAt: typeof item.storedAt === 'string' ? item.storedAt : '',
      folder: typeof item.folder === 'string' ? item.folder : folder,
      rowCount: typeof item.rowCount === 'number' ? item.rowCount : 0
    }))
    .filter(item => item.id && item.fileName);

  return { folder, archives };
}

async function loadVaultKey(): Promise<Buffer> {
  const envKey = process.env.LIFE_OS_BACKUP_KEY?.trim();
  if (envKey) {
    return createHash('sha256').update(envKey, 'utf8').digest();
  }
  const dir = lifeOsDir();
  const keyPath = join(dir, 'vault.key');
  try {
    const existing = await readFile(keyPath);
    if (existing.length === 32) return existing;
    if (existing.length > 0) return createHash('sha256').update(existing).digest();
  } catch {
    // Key file does not exist yet
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const generated = randomBytes(32);
  await writeFile(keyPath, generated, { mode: 0o600 });
  return generated;
}

function encryptVaultSecret(secret: string, key: Buffer): { iv: string; tag: string; cipher: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    cipher: encrypted.toString('base64')
  };
}

function decryptVaultSecret(entry: StoredPdfUnlockRule, key: Buffer): string | null {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(entry.cipher, 'base64')),
      decipher.final()
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

function parseStoredVaultRules(rawList: unknown): StoredPdfUnlockRule[] {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter(isPlainRecord)
    .map(item => ({
      id: typeof item.id === 'string' ? item.id : '',
      label: typeof item.label === 'string' ? item.label : '',
      matchPattern: typeof item.matchPattern === 'string' ? item.matchPattern : '',
      iv: typeof item.iv === 'string' ? item.iv : '',
      tag: typeof item.tag === 'string' ? item.tag : '',
      cipher: typeof item.cipher === 'string' ? item.cipher : '',
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : ''
    }))
    .filter(item => item.id && item.label && item.iv && item.tag && item.cipher);
}

function toRuleSummary(rule: StoredPdfUnlockRule): PdfUnlockRuleSummary {
  return {
    id: rule.id,
    label: rule.label,
    matchPattern: rule.matchPattern,
    createdAt: rule.createdAt
  };
}

/**
 * Encrypts and stores a PDF unlock rule for the user under `personal_profile.value.pdfUnlockVaultByUser[owner]`.
 */
export async function savePdfUnlockRule(
  pool: Pool,
  workspace: string,
  owner: string,
  input: { label: string; matchPattern?: string; secret: string }
): Promise<PdfUnlockRuleSummary> {
  const label = input.label.trim().slice(0, 80);
  const matchPattern = (input.matchPattern ?? '').trim().slice(0, 80);
  const secret = input.secret;
  if (!label) throw new Error('A label is required.');
  if (!secret || !secret.trim()) throw new Error('A password is required.');

  const key = await loadVaultKey();
  const encrypted = encryptVaultSecret(secret, key);
  const entry: StoredPdfUnlockRule = {
    id: randomUUID(),
    label,
    matchPattern,
    iv: encrypted.iv,
    tag: encrypted.tag,
    cipher: encrypted.cipher,
    createdAt: new Date().toISOString()
  };

  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace=$1',
    [workspace]
  );
  const existingValue = isPlainRecord(rows[0]?.value) ? { ...rows[0].value } : {};
  const byUser = isPlainRecord(existingValue.pdfUnlockVaultByUser)
    ? { ...existingValue.pdfUnlockVaultByUser }
    : {};
  const currentList = parseStoredVaultRules(byUser[owner]);
  byUser[owner] = [entry, ...currentList].slice(0, MAX_VAULT_RULES);
  existingValue.pdfUnlockVaultByUser = byUser;

  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(existingValue)]
  );

  return toRuleSummary(entry);
}

/**
 * Lists saved PDF unlock rules for the user without exposing plaintext or ciphertext.
 */
export async function listPdfUnlockRules(
  pool: Pool,
  workspace: string,
  owner: string
): Promise<PdfUnlockRuleSummary[]> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace=$1',
    [workspace]
  );
  const record = isPlainRecord(rows[0]?.value) ? rows[0].value : {};
  const byUser = isPlainRecord(record.pdfUnlockVaultByUser) ? record.pdfUnlockVaultByUser : {};
  return parseStoredVaultRules(byUser[owner]).map(toRuleSummary);
}

/**
 * Deletes a saved PDF unlock rule by ID and returns the remaining summaries.
 */
export async function deletePdfUnlockRule(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string
): Promise<PdfUnlockRuleSummary[]> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace=$1',
    [workspace]
  );
  const existingValue = isPlainRecord(rows[0]?.value) ? { ...rows[0].value } : {};
  const byUser = isPlainRecord(existingValue.pdfUnlockVaultByUser)
    ? { ...existingValue.pdfUnlockVaultByUser }
    : {};
  const currentList = parseStoredVaultRules(byUser[owner]);
  const nextList = currentList.filter(item => item.id !== id);
  byUser[owner] = nextList;
  existingValue.pdfUnlockVaultByUser = byUser;

  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(existingValue)]
  );

  return nextList.map(toRuleSummary);
}

/**
 * Decrypts saved PDF unlock secrets in memory, prioritizing rules whose `matchPattern`
 * matches `fileName` case-insensitively before falling back to remaining rules.
 */
export async function resolvePdfVaultSecrets(
  pool: Pool,
  workspace: string,
  owner: string,
  fileName: string
): Promise<string[]> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace=$1',
    [workspace]
  );
  const record = isPlainRecord(rows[0]?.value) ? rows[0].value : {};
  const byUser = isPlainRecord(record.pdfUnlockVaultByUser) ? record.pdfUnlockVaultByUser : {};
  const rules = parseStoredVaultRules(byUser[owner]);
  if (rules.length === 0) return [];

  const lowerName = fileName.toLowerCase();
  const matched: StoredPdfUnlockRule[] = [];
  const remaining: StoredPdfUnlockRule[] = [];
  for (const rule of rules) {
    if (rule.matchPattern && lowerName.includes(rule.matchPattern.toLowerCase())) {
      matched.push(rule);
    } else {
      remaining.push(rule);
    }
  }

  const key = await loadVaultKey();
  const secrets: string[] = [];
  const seen = new Set<string>();
  for (const rule of [...matched, ...remaining]) {
    const plain = decryptVaultSecret(rule, key);
    if (plain && !seen.has(plain)) {
      seen.add(plain);
      secrets.push(plain);
    }
  }
  return secrets;
}
