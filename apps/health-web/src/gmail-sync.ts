import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { archiveToDrive, upsertDocumentArchives } from './drive-vault.js';
import { decryptSecret, encryptSecret, refreshAccessToken } from './drive-oauth.js';
import { extractDocumentSummaryAndFacts, findDocumentBySha256, hasIngestItem, recordIngestItem, sha256Hex, upsertDocument, type FactsModel } from './document-knowledge.js';
import { extractPdfText, parseDocumentForTracker, resolvePdfVaultSecrets, type DocumentGenerator, type DocumentVisionGenerator } from './statement-import.js';

/**
 * Per-user, read-only Gmail sync driven by stored rules.
 * Code knows a message, an attachment, a search query and an action. It knows no subject:
 * what to look for is each person's own stored rule text.
 * Tokens reuse the Google client in drive-oauth.ts; only the scope and callback path differ.
 */

const GMAIL_MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const GMAIL_FULL_ACCESS_SCOPE = 'https://mail.google.com/';

/**
 * `gmail.modify` lets a person approve archiving, trashing, reading and starring mail.
 * Trash is recoverable (Gmail keeps it for 30 days). Permanent delete is never used: no code here calls DELETE on a message.
 */
export const GMAIL_OAUTH_SCOPES = `${GMAIL_MODIFY_SCOPE} https://www.googleapis.com/auth/userinfo.email`;
export const GMAIL_SCOPES = GMAIL_OAUTH_SCOPES;
export const GMAIL_CALLBACK_PATH = '/api/v1/email-sync/oauth/callback';
/** Kept for the stored list the UI counts. Dedup no longer uses it: the ingest ledger decides what was handled. */
export const MAX_PROCESSED_IDS = 500;
export const MAX_RULES = 20;
export const MAX_MESSAGES_PER_RUN = 10;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';

export const RULE_ACTIONS = ['archive_and_parse_pdf', 'archive_attachment', 'notify_only'] as const;
export type EmailRuleAction = typeof RULE_ACTIONS[number];

export type EmailSyncRule = {
  id: string;
  label: string;
  query: string;
  action: EmailRuleAction;
  targetTable?: string;
  enabled: boolean;
};

export type StoredEmailSync = {
  enabled: boolean;
  googleEmail?: string;
  encryptedRefreshToken?: string;
  connectedAt?: string;
  lastSyncedAt?: string;
  processedMessageIds: string[];
  rules: EmailSyncRule[];
  /** Scopes Google granted at connect time. Absent on tokens connected before this was recorded. */
  grantedScopes?: string[];
};

/** What may leave the server. It never carries the refresh token. */
export type PublicEmailSync = {
  enabled: boolean;
  googleEmail?: string;
  connectedAt?: string;
  lastSyncedAt?: string;
  rules: EmailSyncRule[];
  processedCount: number;
  /** `null` when the grant was not recorded (legacy token); `true` when modify or full access was granted. */
  canModify: boolean | null;
};

export const DEFAULT_RULE: EmailSyncRule = {
  id: 'default-pdf',
  label: 'Incoming PDF attachments',
  query: 'has:attachment filename:pdf',
  action: 'archive_and_parse_pdf',
  enabled: true
};

export type EmailSyncSummary = {
  syncedCount: number;
  archivedFiles: string[];
  queuedPreviews: Array<{ previewId: string; fileName: string; targetTable: string; newRowCount: number }>;
  errors: string[];
  /** PDFs that need a password. Their messages stay unprocessed so a later sync can retry after a vault key is added. */
  lockedFiles: Array<{ fileName: string; messageId: string }>;
  /** Files whose bytes were already stored for this person (same SHA-256). Nothing was stored again. */
  duplicateFiles: string[];
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '';
}

/* ---------- Pure helpers ---------- */

/** Gmail returns attachment bytes as base64url, sometimes unpadded. */
export function decodeBase64Url(data: string): Buffer {
  return Buffer.from(String(data ?? '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

export function sanitizeRule(raw: unknown): EmailSyncRule | null {
  if (!isPlainRecord(raw)) return null;
  const query = clean(raw.query, 500);
  const action = RULE_ACTIONS.find(a => a === raw.action);
  if (!query || !action) return null;
  const id = clean(raw.id, 60).replace(/[^A-Za-z0-9_-]/g, '') || `rule-${randomUUID().slice(0, 8)}`;
  const label = clean(raw.label, 80) || query.slice(0, 40);
  const targetTable = clean(raw.targetTable, 80);
  return { id, label, query, action, ...(targetTable ? { targetTable } : {}), enabled: raw.enabled !== false };
}

export function sanitizeRules(raw: unknown): EmailSyncRule[] {
  const seen = new Set<string>();
  const out: EmailSyncRule[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const rule = sanitizeRule(item);
    if (!rule || seen.has(rule.id)) continue;
    seen.add(rule.id);
    out.push(rule);
    if (out.length >= MAX_RULES) break;
  }
  return out;
}

/** Keeps the newest ids, drops repeats, caps the list. */
export function mergeProcessedIds(existing: readonly string[], added: readonly string[]): string[] {
  const merged = [...existing, ...added].filter(id => typeof id === 'string' && id !== '');
  return [...new Set(merged)].slice(-MAX_PROCESSED_IDS);
}

export function readEmailSyncFrom(value: unknown, owner: string): StoredEmailSync {
  const byUser = isPlainRecord(value) && isPlainRecord(value.emailSyncByUser) ? value.emailSyncByUser : {};
  const mine = isPlainRecord(byUser[owner]) ? byUser[owner] : {};
  const token = typeof mine.encryptedRefreshToken === 'string' ? mine.encryptedRefreshToken : '';
  return {
    enabled: mine.enabled === true && token !== '',
    ...(typeof mine.googleEmail === 'string' && mine.googleEmail ? { googleEmail: mine.googleEmail } : {}),
    ...(token ? { encryptedRefreshToken: token } : {}),
    ...(typeof mine.connectedAt === 'string' && mine.connectedAt ? { connectedAt: mine.connectedAt } : {}),
    ...(typeof mine.lastSyncedAt === 'string' && mine.lastSyncedAt ? { lastSyncedAt: mine.lastSyncedAt } : {}),
    processedMessageIds: Array.isArray(mine.processedMessageIds) ? mergeProcessedIds([], mine.processedMessageIds.filter((x): x is string => typeof x === 'string')) : [],
    rules: sanitizeRules(mine.rules),
    ...(Array.isArray(mine.grantedScopes) ? { grantedScopes: mine.grantedScopes.filter((s): s is string => typeof s === 'string') } : {})
  };
}

/** Whether the stored grant allows changing mail. `null` when the grant was never recorded. */
export function canModifyFrom(grantedScopes: readonly string[] | undefined): boolean | null {
  if (grantedScopes === undefined) return null;
  return grantedScopes.includes(GMAIL_MODIFY_SCOPE) || grantedScopes.includes(GMAIL_FULL_ACCESS_SCOPE);
}

/** Drops the token and anything else that must not leave the server. */
export function toPublicEmailSync(stored: StoredEmailSync): PublicEmailSync {
  return {
    enabled: stored.enabled,
    ...(stored.googleEmail ? { googleEmail: stored.googleEmail } : {}),
    ...(stored.connectedAt ? { connectedAt: stored.connectedAt } : {}),
    ...(stored.lastSyncedAt ? { lastSyncedAt: stored.lastSyncedAt } : {}),
    rules: stored.rules,
    processedCount: stored.processedMessageIds.length,
    canModify: canModifyFrom(stored.grantedScopes)
  };
}

export function gmailRedirectUri(requestOrigin: string): string {
  return process.env.GOOGLE_GMAIL_REDIRECT_URI?.trim() || `${requestOrigin.replace(/\/+$/, '')}${GMAIL_CALLBACK_PATH}`;
}

export function buildGmailAuthUrl(opts: { state: string; redirectUri: string; loginHint?: string }): string {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() ?? '',
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: GMAIL_OAUTH_SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    state: opts.state
  });
  if (opts.loginHint) params.set('login_hint', opts.loginHint);
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

/** Builds the Gmail search text for one rule. */
export function buildRuleQuery(rule: Pick<EmailSyncRule, 'query'>, lastSyncedAt: string | undefined, nowMs: number = Date.now()): string {
  const last = lastSyncedAt ? Date.parse(lastSyncedAt) : NaN;
  const window = Number.isFinite(last) ? `after:${Math.floor(last / 1000)}` : 'newer_than:7d';
  return `${rule.query} ${window}`.trim();
}

type GmailPart = {
  filename?: string;
  mimeType?: string;
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
};

export type GmailAttachmentRef = { fileName: string; mimeType: string; attachmentId?: string; inlineData?: string; size: number };

/** Walks a message payload and lists the attachments with a file name. */
export function collectAttachments(payload: unknown): GmailAttachmentRef[] {
  const out: GmailAttachmentRef[] = [];
  const walk = (part: unknown) => {
    if (!isPlainRecord(part)) return;
    const p = part as GmailPart;
    const fileName = clean(p.filename, 200);
    if (fileName && (p.body?.attachmentId || p.body?.data)) {
      out.push({
        fileName,
        mimeType: clean(p.mimeType, 120) || 'application/octet-stream',
        ...(p.body.attachmentId ? { attachmentId: p.body.attachmentId } : {}),
        ...(p.body.data ? { inlineData: p.body.data } : {}),
        size: typeof p.body.size === 'number' ? p.body.size : 0
      });
    }
    for (const child of Array.isArray(p.parts) ? p.parts : []) walk(child);
  };
  walk(payload);
  return out;
}

export function isPdfAttachment(ref: Pick<GmailAttachmentRef, 'fileName' | 'mimeType'>): boolean {
  return /pdf/i.test(ref.mimeType) || /\.pdf$/i.test(ref.fileName);
}

/* ---------- Text and time for cards (pure, structural only) ---------- */

/** Bodies are read up to this many bytes. Anything longer is never needed for a two-sentence summary. */
const BODY_CAP_BYTES = 20 * 1024;
const NAMED_ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', amp: '&', apos: "'", nbsp: ' ' };
const ENTITY_PATTERN = /&(#x[0-9a-f]+|#\d+|lt|gt|quot|amp|apos|nbsp);/gi;
const ZERO_WIDTH_PATTERN = /[\u200B-\u200F\u202A-\u202E\uFEFF]/g;

/** One pass, so "&amp;lt;" becomes "&lt;" and not "<". */
function decodeEntities(text: string): string {
  return text.replace(ENTITY_PATTERN, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1]?.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** A readable single line: entities decoded, invisible and control characters removed, whitespace collapsed. */
export function cleanSnippet(raw: string): string {
  return decodeEntities(String(raw ?? ''))
    .replace(ZERO_WIDTH_PATTERN, '')
    .replace(/[\t\n\r\f\v]/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const URL_ONLY_LINE = /^https?:\/\/\S+$/i;
/** A line of three or more dashes or underscores, or the common Outlook divider, ends the message. */
const SEPARATOR_LINE = /^(?:[-_]{3,}|-{2,}\s*Original Message\s*-{2,})$/i;
const REPLY_MARKER_LINE = /^On .+ wrote:$/;

/**
 * The first two sentences of a message, without quoted replies, link-only lines or signatures.
 * Purely structural: no words are looked for in the text.
 */
export function summarizeBody(text: string, max = 280): string {
  const kept: string[] = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (SEPARATOR_LINE.test(line) || REPLY_MARKER_LINE.test(line)) break;
    if (!line || line.startsWith('>') || URL_ONLY_LINE.test(line)) continue;
    kept.push(line);
  }
  const joined = cleanSnippet(kept.join(' '));
  const sentences = joined.match(/[^.!?]+[.!?]+(?=\s|$)/g);
  const summary = sentences && sentences.length >= 2 ? sentences.slice(0, 2).join('').trim() : joined;
  const limit = Math.max(1, Math.floor(max));
  if (summary.length <= limit) return summary;
  const cut = summary.slice(0, limit - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function decodeBodyText(data: string): string {
  return decodeBase64Url(data).subarray(0, BODY_CAP_BYTES).toString('utf8');
}

/** The first non-attachment part of one MIME type, searched depth first. */
function findBodyPart(part: unknown, mimeType: string): GmailPart | undefined {
  if (!isPlainRecord(part)) return undefined;
  const p = part as GmailPart;
  if (!p.filename && (p.mimeType ?? '').toLowerCase() === mimeType && p.body?.data) return p;
  for (const child of Array.isArray(p.parts) ? p.parts : []) {
    const found = findBodyPart(child, mimeType);
    if (found) return found;
  }
  return undefined;
}

/** Plain text of a message. Falls back to HTML with scripts, styles and tags removed. Capped at 20 KB. */
export function extractPlainText(payload: unknown): string {
  const plain = findBodyPart(payload, 'text/plain');
  if (plain?.body?.data) return decodeBodyText(plain.body.data).trim();
  const html = findBodyPart(payload, 'text/html');
  if (!html?.body?.data) return '';
  const markup = decodeBodyText(html.body.data)
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(markup)
    .split('\n')
    .map(line => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_FORMAT = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

/**
 * A short time for a card: `just now`, `12m ago`, `3h ago` (same calendar day), `yesterday`, or `Mon 14 Dec`.
 * The year is added only when it differs from the current year.
 */
export function buildRelative(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms)) return '';
  const diff = now - ms;
  if (diff < MINUTE_MS) return 'just now';
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)}m ago`;
  const then = new Date(ms);
  const today = new Date(now);
  if (then.toDateString() === today.toDateString()) return `${Math.floor(diff / HOUR_MS)}h ago`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (then.toDateString() === yesterday.toDateString()) return 'yesterday';
  const day = DAY_FORMAT.format(then);
  return then.getFullYear() === today.getFullYear() ? day : `${day} ${then.getFullYear()}`;
}

/* ---------- Gmail REST v1 (read-only) ---------- */

export class GmailHttpError extends Error {
  constructor(readonly status: number) {
    super(`Gmail request failed (${status})`);
    this.name = 'GmailHttpError';
  }
}

async function gmailJson(accessToken: string, url: string, init: { method?: string; body?: unknown } = {}): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${accessToken}`, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(30_000)
  });
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new GmailHttpError(res.status);
  return data;
}

/** True when a failure message says the document is protected by a password. */
export function isLockedDocumentError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /password|encrypt|locked/i.test(text);
}

export async function listGmailMessages(accessToken: string, query: string, maxResults: number): Promise<string[]> {
  const params = new URLSearchParams({ q: query, maxResults: String(Math.max(1, Math.min(maxResults, 50))) });
  const data = await gmailJson(accessToken, `${GMAIL_API}/messages?${params}`);
  return (Array.isArray(data.messages) ? data.messages : [])
    .map(m => (isPlainRecord(m) && typeof m.id === 'string' ? m.id : ''))
    .filter(Boolean);
}

export async function getGmailMessage(accessToken: string, messageId: string): Promise<Record<string, unknown>> {
  return gmailJson(accessToken, `${GMAIL_API}/messages/${encodeURIComponent(messageId)}?format=full`);
}

export async function getGmailAttachment(accessToken: string, messageId: string, attachmentId: string): Promise<Buffer> {
  const data = await gmailJson(accessToken, `${GMAIL_API}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`);
  if (typeof data.data !== 'string') throw new Error('Gmail returned no attachment data');
  return decodeBase64Url(data.data);
}

/* ---------- Stored config ---------- */

async function readProfile(pool: Pool, workspace: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  return isPlainRecord(rows[0]?.value) ? { ...rows[0].value } : {};
}

async function writeStored(pool: Pool, workspace: string, owner: string, update: (current: StoredEmailSync) => StoredEmailSync): Promise<StoredEmailSync> {
  const profile = await readProfile(pool, workspace);
  const next = update(readEmailSyncFrom(profile, owner));
  const byUser = isPlainRecord(profile.emailSyncByUser) ? { ...profile.emailSyncByUser } : {};
  byUser[owner] = { ...next, processedMessageIds: mergeProcessedIds([], next.processedMessageIds) };
  profile.emailSyncByUser = byUser;
  await pool.query(
    'INSERT INTO personal_profile(workspace,value) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
    [workspace, JSON.stringify(profile)]
  );
  return next;
}

export async function readEmailSync(pool: Pool, workspace: string, owner: string): Promise<PublicEmailSync> {
  return toPublicEmailSync(readEmailSyncFrom(await readProfile(pool, workspace), owner));
}

export async function connectEmailSync(
  pool: Pool,
  workspace: string,
  owner: string,
  input: { refreshToken: string; googleEmail: string | null; scope?: string | undefined; grantedScopes?: string[] | undefined }
): Promise<PublicEmailSync> {
  const encrypted = encryptSecret(input.refreshToken);
  const granted = input.grantedScopes ?? (input.scope ? input.scope.split(/\s+/).filter(Boolean) : undefined);
  const saved = await writeStored(pool, workspace, owner, current => ({
    ...current,
    enabled: true,
    encryptedRefreshToken: encrypted,
    ...(input.googleEmail ? { googleEmail: input.googleEmail } : {}),
    ...(granted ? { grantedScopes: granted } : {}),
    connectedAt: new Date().toISOString(),
    rules: current.rules.length ? current.rules : [{ ...DEFAULT_RULE }]
  }));
  return toPublicEmailSync(saved);
}

export async function disconnectEmailSync(pool: Pool, workspace: string, owner: string): Promise<PublicEmailSync> {
  const saved = await writeStored(pool, workspace, owner, current => {
    const { encryptedRefreshToken: _token, ...rest } = current;
    return { ...rest, enabled: false };
  });
  return toPublicEmailSync(saved);
}

export type RuleChange =
  | { op: 'upsert'; rule: unknown }
  | { op: 'delete'; id: string };

export async function changeEmailRules(pool: Pool, workspace: string, owner: string, change: RuleChange): Promise<PublicEmailSync> {
  const saved = await writeStored(pool, workspace, owner, current => {
    if (change.op === 'delete') return { ...current, rules: current.rules.filter(r => r.id !== change.id) };
    const rule = sanitizeRule(change.rule);
    if (!rule) throw new Error('A rule needs a search query and a valid action.');
    const at = current.rules.findIndex(r => r.id === rule.id);
    if (at < 0 && current.rules.length >= MAX_RULES) throw new Error(`At most ${MAX_RULES} rules.`);
    const rules = at >= 0 ? current.rules.map((r, i) => (i === at ? rule : r)) : [...current.rules, rule];
    return { ...current, rules };
  });
  return toPublicEmailSync(saved);
}

/* ---------- Sync run ---------- */

export type EmailSyncDeps = {
  pool: Pool;
  workspace: string;
  owner: string;
  timeZone?: string;
  generate?: DocumentGenerator;
  generateWithImages?: DocumentVisionGenerator;
  /** Optional model that writes the summary and facts of a document. Without it, a deterministic baseline is stored. */
  factsModel?: FactsModel;
  maxResults?: number;
};

type AttachmentRef = ReturnType<typeof collectAttachments>[number];

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * The text a document is read from. A PDF is opened the way the tracker reader opens it: without a password first,
 * then with each saved vault key in turn. It is locked only when no key opens it. Plain text is read as text;
 * anything else is found by name only.
 */
async function readAttachmentText(pool: Pool, workspace: string, owner: string, bytes: Buffer, ref: AttachmentRef): Promise<string> {
  if (isPdfAttachment(ref)) {
    try {
      return await extractPdfText(bytes);
    } catch (initialError) {
      for (const secret of await resolvePdfVaultSecrets(pool, workspace, owner, ref.fileName)) {
        try {
          return await extractPdfText(bytes, secret);
        } catch {
          // Try the next saved key.
        }
      }
      throw initialError;
    }
  }
  if (/^text\//i.test(ref.mimeType ?? '')) return bytes.toString('utf8');
  return '';
}

type IngestRun = {
  pool: Pool;
  workspace: string;
  owner: string;
  accessToken: string;
  deps: EmailSyncDeps;
  summary: EmailSyncSummary;
};

/**
 * Handles one attachment end to end and records each step in the ingest ledger.
 * Order: size, ledger 'queued', fetch, SHA-256 duplicate check, text, tracker preview (PDF rules), then archive and index.
 * A locked file stops before anything is stored, so a retry after a key is saved starts clean.
 */
async function ingestAttachment(
  run: IngestRun,
  messageId: string,
  attachmentId: string,
  ref: AttachmentRef,
  pdfOnly: boolean,
  targetTable: string | undefined
): Promise<'locked' | 'failed' | 'done'> {
  const { pool, workspace, owner, accessToken, deps, summary } = run;
  const ledger = { messageId, attachmentId };
  if (ref.size > MAX_ATTACHMENT_BYTES) {
    summary.errors.push(`${ref.fileName}: over 5 MB, skipped`);
    await recordIngestItem(pool, workspace, owner, { ...ledger, status: 'skipped' });
    return 'done';
  }
  await recordIngestItem(pool, workspace, owner, { ...ledger, status: 'queued' });

  let bytes: Buffer;
  try {
    bytes = ref.attachmentId ? await getGmailAttachment(accessToken, messageId, ref.attachmentId) : decodeBase64Url(ref.inlineData ?? '');
  } catch (error) {
    summary.errors.push(`${ref.fileName}: ${messageOf(error, 'could not archive')}`);
    await recordIngestItem(pool, workspace, owner, { ...ledger, status: 'failed', error });
    return 'failed';
  }
  if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES) {
    summary.errors.push(`${ref.fileName}: empty or over 5 MB, skipped`);
    await recordIngestItem(pool, workspace, owner, { ...ledger, status: 'skipped' });
    return 'done';
  }

  const sha256 = sha256Hex(bytes);
  const copy = await findDocumentBySha256(pool, workspace, owner, sha256);
  if (copy) {
    summary.duplicateFiles.push(ref.fileName);
    await recordIngestItem(pool, workspace, owner, { ...ledger, sha256, documentId: copy.documentId, status: 'skipped' });
    return 'done';
  }

  let text = '';
  try {
    text = await readAttachmentText(pool, workspace, owner, bytes, ref);
  } catch (error) {
    if (isLockedDocumentError(error)) {
      summary.lockedFiles.push({ fileName: ref.fileName, messageId });
      await recordIngestItem(pool, workspace, owner, { ...ledger, sha256, status: 'locked', error });
      return 'locked';
    }
    // An unreadable file is still stored and found by its name.
  }

  let parseNote: string | undefined;
  if (pdfOnly && deps.generate) {
    try {
      const preview = await parseDocumentForTracker({
        pool, workspace, owner,
        ...(targetTable ? { proposedTableName: targetTable } : {}),
        autoProposeTable: true,
        fileName: ref.fileName,
        mimeType: ref.mimeType,
        base64: bytes.toString('base64'),
        archive: false,
        ...(deps.timeZone ? { timeZone: deps.timeZone } : {}),
        generate: deps.generate,
        ...(deps.generateWithImages ? { generateWithImages: deps.generateWithImages } : {})
      });
      summary.queuedPreviews.push({ previewId: preview.previewId, fileName: ref.fileName, targetTable: preview.targetTable, newRowCount: preview.newRowCount });
    } catch (error) {
      if (isLockedDocumentError(error)) {
        summary.lockedFiles.push({ fileName: ref.fileName, messageId });
        await recordIngestItem(pool, workspace, owner, { ...ledger, sha256, status: 'locked', error });
        return 'locked';
      }
      parseNote = `${ref.fileName}: archived, but not read (${messageOf(error, 'parse failed')})`;
    }
  }

  try {
    const kind = isPdfAttachment(ref) ? 'report' : 'scan';
    const stored = await archiveToDrive({ pool, workspace, owner, kind, fileName: ref.fileName, buffer: bytes });
    const archived = await upsertDocumentArchives(pool, workspace, owner, [{
      name: ref.fileName,
      mimeType: ref.mimeType,
      folderPath: stored.remotePath.split('/').slice(0, -1).join('/'),
      remotePath: stored.remotePath,
      provider: stored.provider,
      hasLocalCopy: stored.provider === 'local',
      webViewLink: stored.provider === 'gdrive' && /^https?:/.test(stored.fileUrl) ? stored.fileUrl : '',
      driveFileId: stored.driveFileId,
      category: kind,
      tags: ['email']
    }]);
    summary.archivedFiles.push(ref.fileName);
    const facts = await extractDocumentSummaryAndFacts({
      text,
      fileName: ref.fileName,
      mimeType: ref.mimeType,
      ...(deps.factsModel ? { model: deps.factsModel } : {})
    });
    const { documentId } = await upsertDocument(pool, workspace, owner, {
      title: ref.fileName,
      fileName: ref.fileName,
      mimeType: ref.mimeType,
      documentDate: facts.documentDate,
      dueDate: facts.dueDate,
      expiryDate: facts.expiryDate,
      driveFileId: stored.driveFileId,
      webViewLink: stored.provider === 'gdrive' && /^https?:/.test(stored.fileUrl) ? stored.fileUrl : '',
      archiveId: archived?.[0]?.archiveId ?? '',
      sha256,
      summary: facts.summary,
      hints: facts.hints,
      keyFacts: facts.keyFacts,
      bodyExcerpt: facts.bodyExcerpt,
      sourceKind: 'mail',
      sourceRef: messageId
    });
    await recordIngestItem(pool, workspace, owner, { ...ledger, sha256, documentId, status: 'indexed' });
  } catch (error) {
    summary.errors.push(`${ref.fileName}: ${messageOf(error, 'could not archive')}`);
    await recordIngestItem(pool, workspace, owner, { ...ledger, sha256, status: 'failed', error });
    return 'failed';
  }
  if (parseNote) summary.errors.push(parseNote);
  return 'done';
}

/**
 * Runs every enabled rule once for one person. Messages and attachments already finished in the ingest ledger are skipped.
 * One message at a time (concurrency 1), at most MAX_MESSAGES_PER_RUN messages per run.
 * Never throws for one bad message; the reason goes into `errors`.
 */
export async function runEmailSyncForUser(deps: EmailSyncDeps): Promise<EmailSyncSummary> {
  const { pool, workspace, owner } = deps;
  const summary: EmailSyncSummary = { syncedCount: 0, archivedFiles: [], queuedPreviews: [], errors: [], lockedFiles: [], duplicateFiles: [] };
  const stored = readEmailSyncFrom(await readProfile(pool, workspace), owner);
  if (!stored.enabled || !stored.encryptedRefreshToken) {
    summary.errors.push('Gmail is not connected.');
    return summary;
  }
  const startedAt = new Date().toISOString();
  let accessToken: string;
  try {
    accessToken = (await refreshAccessToken(decryptSecret(stored.encryptedRefreshToken))).accessToken;
  } catch (error) {
    summary.errors.push(error instanceof Error ? error.message : 'Could not refresh Google access.');
    return summary;
  }
  const handled: string[] = [];
  // Ids stored before the ledger existed still count as handled, so an upgrade does not archive them a second time.
  // Every message handled from now on is decided by the ledger alone.
  const handledBeforeLedger = new Set(stored.processedMessageIds);
  const limit = Math.max(1, Math.min(deps.maxResults ?? MAX_MESSAGES_PER_RUN, MAX_MESSAGES_PER_RUN));
  let listFailed = false;

  for (const rule of stored.rules.filter(r => r.enabled)) {
    let ids: string[];
    try {
      ids = await listGmailMessages(accessToken, buildRuleQuery(rule, stored.lastSyncedAt), limit);
    } catch (error) {
      listFailed = true;
      summary.errors.push(`${rule.label}: ${error instanceof Error ? error.message : 'search failed'}`);
      continue;
    }
    const run: IngestRun = { pool, workspace, owner, accessToken, deps, summary };
    for (const messageId of ids) {
      if (handledBeforeLedger.has(messageId) || await hasIngestItem(pool, workspace, owner, messageId)) continue;
      try {
        const message = await getGmailMessage(accessToken, messageId);
        summary.syncedCount += 1;
        handled.push(messageId);
        if (rule.action === 'notify_only') {
          await recordIngestItem(pool, workspace, owner, { messageId, status: 'skipped' });
          continue;
        }
        const pdfOnly = rule.action === 'archive_and_parse_pdf';
        const refs = collectAttachments(message.payload).filter(ref => (pdfOnly ? isPdfAttachment(ref) : true));
        let messageLocked = false;
        let messageFailed = false;
        for (const [index, ref] of refs.entries()) {
          const attachmentId = ref.attachmentId || `inline-${index}`;
          if (await hasIngestItem(pool, workspace, owner, messageId, attachmentId)) continue;
          const outcome = await ingestAttachment(run, messageId, attachmentId, ref, pdfOnly, rule.targetTable);
          if (outcome === 'locked') messageLocked = true;
          if (outcome === 'failed') messageFailed = true;
        }
        // The message is final only when nothing in it is waiting for a key or a retry.
        if (!messageLocked && !messageFailed) {
          await recordIngestItem(pool, workspace, owner, { messageId, status: refs.length ? 'indexed' : 'skipped' });
        }
      } catch (error) {
        summary.errors.push(`Message ${messageId}: ${messageOf(error, 'could not read')}`);
      }
    }
  }

  // A message with a locked file is not "handled": it is searched again after a key is saved.
  const lockedIds = new Set(summary.lockedFiles.map(f => f.messageId));
  const done = handled.filter(id => !lockedIds.has(id));
  await writeStored(pool, workspace, owner, current => ({
    ...current,
    processedMessageIds: mergeProcessedIds(current.processedMessageIds, done),
    // Keep the old window when every search failed or a file is still locked, so nothing is skipped next time.
    ...((listFailed && handled.length === 0) || lockedIds.size > 0 ? {} : { lastSyncedAt: startedAt })
  }));
  return summary;
}

/* ---------- Inbox digest and approved archiving ---------- */

export const DIGEST_MAX_MESSAGES = 20;
export const ARCHIVE_MAX_IDS = 50;
const BULK_LABELS = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS']);
const ATTENTION_LABELS = new Set(['IMPORTANT', 'STARRED']);

export type DigestItem = {
  id: string;
  /** The raw From header. */
  from: string;
  /** The name to show: the display name, or the address when there is none. */
  sender: string;
  subject: string;
  date: string;
  snippet: string;
  hasAttachment: boolean;
  isImportant: boolean;
  isStarred: boolean;
};
export type EmailDigest = {
  totalCount: number;
  /** Mail from someone else that is unread, important, starred or carries a file. */
  needsReplyItems: DigestItem[];
  /** Mail from a person that needs nothing from the person. */
  directItems: DigestItem[];
  /** Newsletters and notices. Only these are offered for archiving. */
  bulkItems: DigestItem[];
  archivableMessageIds: string[];
  generatedAt: string;
};
export type DigestOptions = {
  /** The person's own Google address. Mail from it never needs a reply. */
  ownEmail?: string | null | undefined;
  /** Ids of recent inbox messages that carry an attachment. */
  attachmentIds?: ReadonlySet<string> | undefined;
};

function headerValue(message: Record<string, unknown>, name: string): string | undefined {
  const payload = isPlainRecord(message.payload) ? message.payload : {};
  const headers = Array.isArray(payload.headers) ? payload.headers : [];
  for (const h of headers) {
    if (isPlainRecord(h) && typeof h.name === 'string' && h.name.toLowerCase() === name.toLowerCase() && typeof h.value === 'string') return h.value;
  }
  return undefined;
}

/** The bare address in a From header, lower-cased. */
function senderAddress(from: string): string {
  const angled = /<([^>]+)>/.exec(from);
  return (angled?.[1] ?? from).trim().toLowerCase();
}

/** The display name in a From header, or the address when the header has no name. */
function senderName(from: string): string {
  const name = from.replace(/<[^>]*>/g, '').replace(/^["']+|["']+$/g, '').trim();
  return name || from.trim();
}

/**
 * Splits messages into needs-reply, direct and bulk by headers, system labels and the person's own address.
 * Starred or important mail never counts as bulk. Bulk mail has a list-unsubscribe header or a bulk label.
 * Needs reply: not bulk, not from the person, and unread, important, starred or carrying a file.
 */
export function classifyDigestMessages(
  messages: ReadonlyArray<Record<string, unknown>>,
  now: Date = new Date(),
  options: DigestOptions = {}
): EmailDigest {
  const needsReplyItems: DigestItem[] = [];
  const directItems: DigestItem[] = [];
  const bulkItems: DigestItem[] = [];
  const own = options.ownEmail?.trim().toLowerCase() || '';
  for (const message of messages) {
    const id = typeof message.id === 'string' ? message.id : '';
    if (!id) continue;
    const labels = (Array.isArray(message.labelIds) ? message.labelIds : []).filter((l): l is string => typeof l === 'string');
    const from = clean(headerValue(message, 'From'), 120);
    const item: DigestItem = {
      id,
      from,
      sender: clean(senderName(from), 120),
      subject: clean(headerValue(message, 'Subject'), 160),
      date: clean(headerValue(message, 'Date'), 60),
      snippet: clean(message.snippet, 160),
      hasAttachment: options.attachmentIds?.has(id) ?? false,
      isImportant: labels.includes('IMPORTANT'),
      isStarred: labels.includes('STARRED')
    };
    const needsAttention = item.isImportant || item.isStarred;
    const bulk = (headerValue(message, 'List-Unsubscribe') !== undefined || labels.some(l => BULK_LABELS.has(l))) && !needsAttention;
    const fromSelf = own !== '' && senderAddress(from) === own;
    if (bulk) bulkItems.push(item);
    else if (!fromSelf && (labels.includes('UNREAD') || needsAttention || item.hasAttachment)) needsReplyItems.push(item);
    else directItems.push(item);
  }
  return {
    totalCount: needsReplyItems.length + directItems.length + bulkItems.length,
    needsReplyItems,
    directItems,
    bulkItems,
    archivableMessageIds: bulkItems.map(i => i.id),
    generatedAt: now.toISOString()
  };
}

/** Gives a fresh access token for a connected person, or throws. */
export async function gmailAccessTokenForUser(pool: Pool, workspace: string, owner: string): Promise<string> {
  const stored = readEmailSyncFrom(await readProfile(pool, workspace), owner);
  if (!stored.enabled || !stored.encryptedRefreshToken) throw new Error('Gmail is not connected.');
  return (await refreshAccessToken(decryptSecret(stored.encryptedRefreshToken))).accessToken;
}

export async function generateEmailDigestForUser(deps: { pool: Pool; workspace: string; owner: string; accessToken?: string; ownEmail?: string | null }): Promise<EmailDigest> {
  const accessToken = deps.accessToken ?? await gmailAccessTokenForUser(deps.pool, deps.workspace, deps.owner);
  const ids = await listGmailMessages(accessToken, 'in:inbox newer_than:1d', DIGEST_MAX_MESSAGES);
  const messages: Array<Record<string, unknown>> = [];
  for (const id of ids.slice(0, DIGEST_MAX_MESSAGES)) {
    const params = new URLSearchParams({ format: 'metadata' });
    for (const h of ['From', 'Subject', 'Date', 'List-Unsubscribe']) params.append('metadataHeaders', h);
    try {
      messages.push(await gmailJson(accessToken, `${GMAIL_API}/messages/${encodeURIComponent(id)}?${params}`));
    } catch {
      // One unreadable message must not hide the rest.
    }
  }
  // Metadata carries no file parts, so attachments come from one search. A failed search only hides the flag.
  const attachmentIds = new Set(await listGmailMessages(accessToken, 'in:inbox newer_than:1d has:attachment', DIGEST_MAX_MESSAGES).catch(() => [] as string[]));
  const ownEmail = deps.ownEmail !== undefined
    ? deps.ownEmail
    : await readEmailSync(deps.pool, deps.workspace, deps.owner).then(sync => sync.googleEmail ?? null).catch(() => null);
  return classifyDigestMessages(messages, new Date(), { ownEmail, attachmentIds });
}

/** Read-only recent mail for chat. Headers and snippet only; never a body, attachment or token. */
export async function fetchRecentGmailSummariesForUser(opts: {
  pool?: Pool;
  workspaceId: string;
  owner: string;
  query?: string;
  maxResults?: number;
  accessToken?: string;
}): Promise<Array<Pick<DigestItem, 'id' | 'from' | 'subject' | 'date' | 'snippet'>>> {
  const cap = Math.max(1, Math.min(25, Math.round(Number(opts.maxResults ?? 10)) || 10));
  let accessToken = opts.accessToken;
  if (!accessToken) {
    if (!opts.pool) throw new Error('Gmail is not connected.');
    accessToken = await gmailAccessTokenForUser(opts.pool, opts.workspaceId, opts.owner);
  }
  const query = clean(opts.query, 200) || 'in:inbox';
  const ids = await listGmailMessages(accessToken, query, cap);
  const items: Array<Pick<DigestItem, 'id' | 'from' | 'subject' | 'date' | 'snippet'>> = [];
  for (const id of ids.slice(0, cap)) {
    const params = new URLSearchParams({ format: 'metadata' });
    for (const h of ['From', 'Subject', 'Date']) params.append('metadataHeaders', h);
    try {
      const message = await gmailJson(accessToken, `${GMAIL_API}/messages/${encodeURIComponent(id)}?${params}`);
      items.push({
        id,
        from: clean(headerValue(message, 'From'), 200),
        subject: clean(headerValue(message, 'Subject'), 200),
        date: clean(headerValue(message, 'Date'), 80),
        snippet: clean(message.snippet, 240)
      });
    } catch {
      // One unreadable message must not hide the rest.
    }
  }
  return items;
}

/** Removes the inbox label only. Mail is never deleted. */
export async function archiveGmailMessagesForUser(accessToken: string, messageIds: string[]): Promise<number> {
  const ids = [...new Set(messageIds.filter(id => typeof id === 'string' && id !== ''))].slice(0, ARCHIVE_MAX_IDS);
  if (!ids.length) return 0;
  await gmailJson(accessToken, `${GMAIL_API}/messages/batchModify`, { method: 'POST', body: { ids, removeLabelIds: ['INBOX'] } });
  return ids.length;
}

/* ---------- Mail cards and counts (read-only) ---------- */

export const CARD_DEFAULT_LIMIT = 30;
export const CARD_MAX = 50;
export const COUNT_MAX = 50;
/** Gmail requests are sent in parallel chunks of this size. */
const GMAIL_CHUNK = 8;

export type EmailCard = {
  id: string;
  threadId: string;
  sender: string;
  senderAddress: string;
  subject: string;
  receivedAt: string;
  relative: string;
  badge: 'important' | 'starred' | 'unread' | 'read' | 'bulk';
  bulk: boolean;
  hasAttachment: boolean;
  summary: string;
  gmailUrl: string;
};

export type EmailCardsResult = {
  cards: EmailCard[];
  total: number;
  bulkCount: number;
  needsAttentionCount: number;
  generatedAt: string;
};

export type InboxCounts = { needsAttentionCount: number; bulkCount: number; total: number };

/** 1 = needs attention, 2 = read direct mail, 3 = bulk. */
export type CardTier = 1 | 2 | 3;

export type ClassifiedMessage = { item: DigestItem; bulk: boolean; tier: CardTier; labels: string[] };

/**
 * Classifies one message with the same rules as the digest. Bulk is decided only by `classifyDigestMessages`.
 * Tier 1 is mail marked important, starred or unread that is not bulk.
 */
export function classifyOne(message: Record<string, unknown>, ownEmail?: string | null, now: Date = new Date()): ClassifiedMessage | null {
  const id = typeof message.id === 'string' ? message.id : '';
  if (!id) return null;
  const hasFile = collectAttachments(message.payload).length > 0;
  const digest = classifyDigestMessages([message], now, { ownEmail, attachmentIds: hasFile ? new Set([id]) : undefined });
  const bulk = digest.bulkItems.length === 1;
  const item = digest.bulkItems[0] ?? digest.needsReplyItems[0] ?? digest.directItems[0];
  if (!item) return null;
  const labels = (Array.isArray(message.labelIds) ? message.labelIds : []).filter((l): l is string => typeof l === 'string');
  const attention = labels.some(l => ATTENTION_LABELS.has(l) || l === 'UNREAD');
  return { item, bulk, tier: bulk ? 3 : attention ? 1 : 2, labels };
}

export function gmailUrlFor(id: string): string {
  return `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(id)}`;
}

/** Runs a task over items in parallel chunks. A failed item is reported, never thrown. */
async function settleInChunks<T, R>(items: readonly T[], task: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = [];
  for (let i = 0; i < items.length; i += GMAIL_CHUNK) {
    out.push(...await Promise.allSettled(items.slice(i, i + GMAIL_CHUNK).map(task)));
  }
  return out;
}

/** When every request failed with the same Gmail HTTP error, surface it so the route can map it (for example to 403). */
function rethrowIfAllFailed(settled: PromiseSettledResult<unknown>[]): void {
  if (!settled.length || settled.some(r => r.status === 'fulfilled')) return;
  const first = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (first?.reason instanceof GmailHttpError) throw first.reason;
}

function receivedMs(message: Record<string, unknown>, dateHeader: string): number {
  const internal = Number(message.internalDate);
  if (Number.isFinite(internal) && internal > 0) return internal;
  const header = Date.parse(dateHeader);
  return Number.isFinite(header) ? header : 0;
}

/** Newest inbox mail as cards, sorted into tiers. Bodies are only read here, never stored. */
export async function generateEmailCardsForUser(deps: {
  pool: Pool;
  workspace: string;
  owner: string;
  accessToken?: string;
  limit?: number;
  query?: string;
  now?: Date;
}): Promise<EmailCardsResult> {
  const accessToken = deps.accessToken ?? await gmailAccessTokenForUser(deps.pool, deps.workspace, deps.owner);
  const limit = Math.min(Math.max(Math.round(Number(deps.limit ?? CARD_DEFAULT_LIMIT)) || 1, 1), CARD_MAX);
  const query = clean(deps.query, 200) || 'in:inbox';
  const now = deps.now ?? new Date();
  const ids = await listGmailMessages(accessToken, query, limit);
  const settled = await settleInChunks(ids, id => getGmailMessage(accessToken, id));
  rethrowIfAllFailed(settled);
  const rows: Array<{ card: EmailCard; tier: CardTier; ms: number }> = [];
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    const message = result.value;
    const classified = classifyOne(message, undefined, now);
    if (!classified) continue;
    const { item, bulk, tier, labels } = classified;
    const ms = receivedMs(message, item.date);
    const badge: EmailCard['badge'] = bulk ? 'bulk'
      : labels.includes('IMPORTANT') ? 'important'
        : labels.includes('STARRED') ? 'starred'
          : labels.includes('UNREAD') ? 'unread'
            : 'read';
    const summary = summarizeBody(extractPlainText(message.payload)) || cleanSnippet(String(message.snippet ?? ''));
    rows.push({
      tier,
      ms,
      card: {
        id: item.id,
        threadId: typeof message.threadId === 'string' ? message.threadId : '',
        sender: item.sender,
        senderAddress: senderAddress(item.from),
        subject: item.subject,
        receivedAt: new Date(ms).toISOString(),
        relative: buildRelative(ms, now.getTime()),
        badge,
        bulk,
        hasAttachment: item.hasAttachment,
        summary,
        gmailUrl: gmailUrlFor(item.id)
      }
    });
  }
  rows.sort((a, b) => a.tier - b.tier || b.ms - a.ms);
  const cards = rows.map(r => r.card);
  return {
    cards,
    total: cards.length,
    bulkCount: rows.filter(r => r.tier === 3).length,
    needsAttentionCount: rows.filter(r => r.tier === 1).length,
    generatedAt: now.toISOString()
  };
}

/** Counts for the morning and evening briefs, over the newest inbox mail. Metadata only: no body is read. */
export async function countInbox(deps: { pool: Pool; workspace: string; owner: string; accessToken?: string; now?: Date }): Promise<InboxCounts> {
  const accessToken = deps.accessToken ?? await gmailAccessTokenForUser(deps.pool, deps.workspace, deps.owner);
  const now = deps.now ?? new Date();
  const ids = await listGmailMessages(accessToken, 'in:inbox', COUNT_MAX);
  const settled = await settleInChunks(ids, async id => {
    const params = new URLSearchParams({ format: 'metadata' });
    for (const h of ['From', 'List-Unsubscribe']) params.append('metadataHeaders', h);
    return gmailJson(accessToken, `${GMAIL_API}/messages/${encodeURIComponent(id)}?${params}`);
  });
  rethrowIfAllFailed(settled);
  const counts: InboxCounts = { needsAttentionCount: 0, bulkCount: 0, total: 0 };
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    const classified = classifyOne(result.value, undefined, now);
    if (!classified) continue;
    counts.total += 1;
    if (classified.tier === 3) counts.bulkCount += 1;
    else if (classified.tier === 1) counts.needsAttentionCount += 1;
  }
  return counts;
}

/* ---------- Approved changes to one message ---------- */

/**
 * The one place that changes a message. Every write helper below goes through here.
 * Trash is recoverable for 30 days. DELETE /messages/{id} (permanent delete) is NEVER used anywhere in Vantage.
 */
async function modifyGmailMessage(
  accessToken: string,
  messageId: string,
  action: 'modify' | 'trash' | 'untrash',
  labels: { add?: string[]; remove?: string[] } = {}
): Promise<void> {
  const base = `${GMAIL_API}/messages/${encodeURIComponent(messageId)}`;
  if (action === 'modify') {
    await gmailJson(accessToken, `${base}/modify`, { method: 'POST', body: { addLabelIds: labels.add ?? [], removeLabelIds: labels.remove ?? [] } });
    return;
  }
  await gmailJson(accessToken, `${base}/${action}`, { method: 'POST' });
}

/** Removes the inbox label. The mail stays in All Mail. */
export function archiveGmailMessage(accessToken: string, messageId: string): Promise<void> {
  return modifyGmailMessage(accessToken, messageId, 'modify', { remove: ['INBOX'] });
}

export function unarchiveGmailMessage(accessToken: string, messageId: string): Promise<void> {
  return modifyGmailMessage(accessToken, messageId, 'modify', { add: ['INBOX'] });
}

/** Moves to Trash (recoverable). Never a permanent delete. */
export function trashGmailMessage(accessToken: string, messageId: string): Promise<void> {
  return modifyGmailMessage(accessToken, messageId, 'trash');
}

export function untrashGmailMessage(accessToken: string, messageId: string): Promise<void> {
  return modifyGmailMessage(accessToken, messageId, 'untrash');
}

export function markGmailRead(accessToken: string, messageId: string, read: boolean): Promise<void> {
  return modifyGmailMessage(accessToken, messageId, 'modify', read ? { remove: ['UNREAD'] } : { add: ['UNREAD'] });
}

export function starGmailMessage(accessToken: string, messageId: string, starred: boolean): Promise<void> {
  return modifyGmailMessage(accessToken, messageId, 'modify', starred ? { add: ['STARRED'] } : { remove: ['STARRED'] });
}

export const MESSAGE_ACTIONS = ['archive', 'trash', 'read', 'unread', 'star', 'unstar', 'undo_archive', 'undo_trash'] as const;
export type MessageAction = typeof MESSAGE_ACTIONS[number];

export async function applyGmailMessageAction(accessToken: string, messageId: string, action: MessageAction): Promise<void> {
  switch (action) {
    case 'archive': return archiveGmailMessage(accessToken, messageId);
    case 'undo_archive': return unarchiveGmailMessage(accessToken, messageId);
    case 'trash': return trashGmailMessage(accessToken, messageId);
    case 'undo_trash': return untrashGmailMessage(accessToken, messageId);
    case 'read': return markGmailRead(accessToken, messageId, true);
    case 'unread': return markGmailRead(accessToken, messageId, false);
    case 'star': return starGmailMessage(accessToken, messageId, true);
    case 'unstar': return starGmailMessage(accessToken, messageId, false);
  }
}

/** Request bodies for the two personal-mode routes. Shared with the server so tests check the same rules. */
export const emailCardsRequestSchema = z.strictObject({
  limit: z.number().int().min(1).max(CARD_MAX).optional(),
  query: z.string().trim().max(200).optional()
});

export const emailMessageActionSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  action: z.enum(MESSAGE_ACTIONS)
});

/** Background poller. Runs for every connected person; one failure never stops the others. */
export function startEmailSyncPoller(opts: {
  pool: Pool;
  intervalMs?: number;
  depsFor: (workspace: string, owner: string) => Omit<EmailSyncDeps, 'pool' | 'workspace' | 'owner'>;
  onError?: (error: unknown) => void;
}): () => void {
  const timer = setInterval(async () => {
    try {
      const { rows } = await opts.pool.query<{ workspace: string; value: unknown }>('SELECT workspace, value FROM personal_profile');
      for (const row of rows) {
        const byUser = isPlainRecord(row.value) && isPlainRecord(row.value.emailSyncByUser) ? row.value.emailSyncByUser : {};
        for (const owner of Object.keys(byUser)) {
          if (!readEmailSyncFrom(row.value, owner).enabled) continue;
          await runEmailSyncForUser({ pool: opts.pool, workspace: row.workspace, owner, ...opts.depsFor(row.workspace, owner) }).catch(opts.onError);
        }
      }
    } catch (error) {
      opts.onError?.(error);
    }
  }, opts.intervalMs ?? 30 * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
