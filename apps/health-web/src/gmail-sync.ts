import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { archiveToDrive, upsertDocumentArchives } from './drive-vault.js';
import { decryptSecret, encryptSecret, refreshAccessToken } from './drive-oauth.js';
import { parseDocumentForTracker, type DocumentGenerator, type DocumentVisionGenerator } from './statement-import.js';

/**
 * Per-user, read-only Gmail sync driven by stored rules.
 * Code knows a message, an attachment, a search query and an action. It knows no subject:
 * what to look for is each person's own stored rule text.
 * Tokens reuse the Google client in drive-oauth.ts; only the scope and callback path differ.
 */

export const GMAIL_SCOPES = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email';
export const GMAIL_CALLBACK_PATH = '/api/v1/email-sync/oauth/callback';
export const MAX_PROCESSED_IDS = 500;
export const MAX_RULES = 20;
export const MAX_MESSAGES_PER_RUN = 5;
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
};

/** What may leave the server. It never carries the refresh token. */
export type PublicEmailSync = {
  enabled: boolean;
  googleEmail?: string;
  connectedAt?: string;
  lastSyncedAt?: string;
  rules: EmailSyncRule[];
  processedCount: number;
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
    rules: sanitizeRules(mine.rules)
  };
}

/** Drops the token and anything else that must not leave the server. */
export function toPublicEmailSync(stored: StoredEmailSync): PublicEmailSync {
  return {
    enabled: stored.enabled,
    ...(stored.googleEmail ? { googleEmail: stored.googleEmail } : {}),
    ...(stored.connectedAt ? { connectedAt: stored.connectedAt } : {}),
    ...(stored.lastSyncedAt ? { lastSyncedAt: stored.lastSyncedAt } : {}),
    rules: stored.rules,
    processedCount: stored.processedMessageIds.length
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
    scope: GMAIL_SCOPES,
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

/* ---------- Gmail REST v1 (read-only) ---------- */

async function gmailJson(accessToken: string, url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(30_000) });
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Gmail request failed (${res.status})`);
  return data;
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

export async function connectEmailSync(pool: Pool, workspace: string, owner: string, input: { refreshToken: string; googleEmail: string | null }): Promise<PublicEmailSync> {
  const encrypted = encryptSecret(input.refreshToken);
  const saved = await writeStored(pool, workspace, owner, current => ({
    ...current,
    enabled: true,
    encryptedRefreshToken: encrypted,
    ...(input.googleEmail ? { googleEmail: input.googleEmail } : {}),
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
  maxResults?: number;
};

/**
 * Runs every enabled rule once for one person. Skips messages already seen.
 * Never throws for one bad message; the reason goes into `errors`.
 */
export async function runEmailSyncForUser(deps: EmailSyncDeps): Promise<EmailSyncSummary> {
  const { pool, workspace, owner } = deps;
  const summary: EmailSyncSummary = { syncedCount: 0, archivedFiles: [], queuedPreviews: [], errors: [] };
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
  const seen = new Set(stored.processedMessageIds);
  const handled: string[] = [];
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
    for (const messageId of ids) {
      if (seen.has(messageId)) continue;
      try {
        const message = await getGmailMessage(accessToken, messageId);
        seen.add(messageId);
        handled.push(messageId);
        summary.syncedCount += 1;
        if (rule.action === 'notify_only') continue;
        const pdfOnly = rule.action === 'archive_and_parse_pdf';
        const refs = collectAttachments(message.payload).filter(ref => (pdfOnly ? isPdfAttachment(ref) : true));
        for (const ref of refs) {
          if (ref.size > MAX_ATTACHMENT_BYTES) { summary.errors.push(`${ref.fileName}: over 5 MB, skipped`); continue; }
          try {
            const bytes = ref.attachmentId ? await getGmailAttachment(accessToken, messageId, ref.attachmentId) : decodeBase64Url(ref.inlineData ?? '');
            if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES) { summary.errors.push(`${ref.fileName}: empty or over 5 MB, skipped`); continue; }
            const kind = isPdfAttachment(ref) ? 'report' : 'scan';
            const stored1 = await archiveToDrive({ pool, workspace, owner, kind, fileName: ref.fileName, buffer: bytes });
            await upsertDocumentArchives(pool, workspace, owner, [{
              name: ref.fileName,
              mimeType: ref.mimeType,
              folderPath: stored1.remotePath.split('/').slice(0, -1).join('/'),
              remotePath: stored1.remotePath,
              provider: stored1.provider,
              hasLocalCopy: stored1.provider === 'local',
              webViewLink: stored1.provider === 'gdrive' && /^https?:/.test(stored1.fileUrl) ? stored1.fileUrl : '',
              driveFileId: stored1.driveFileId,
              category: kind,
              tags: ['email']
            }]);
            summary.archivedFiles.push(ref.fileName);
            if (pdfOnly && deps.generate) {
              try {
                const preview = await parseDocumentForTracker({
                  pool, workspace, owner,
                  ...(rule.targetTable ? { proposedTableName: rule.targetTable } : {}),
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
                summary.errors.push(`${ref.fileName}: archived, but not read (${error instanceof Error ? error.message : 'parse failed'})`);
              }
            }
          } catch (error) {
            summary.errors.push(`${ref.fileName}: ${error instanceof Error ? error.message : 'could not archive'}`);
          }
        }
      } catch (error) {
        summary.errors.push(`Message ${messageId}: ${error instanceof Error ? error.message : 'could not read'}`);
      }
    }
  }

  await writeStored(pool, workspace, owner, current => ({
    ...current,
    processedMessageIds: mergeProcessedIds(current.processedMessageIds, handled),
    // Keep the old window when every search failed, so nothing is skipped next time.
    ...(listFailed && handled.length === 0 ? {} : { lastSyncedAt: startedAt })
  }));
  return summary;
}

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
