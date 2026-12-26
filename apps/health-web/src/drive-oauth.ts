import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Native per-user Google Drive OAuth 2.0 and the Drive v3 calls Vantage needs.
 * Code knows a token, a folder path and a file. It knows no subject.
 * Every secret comes from the environment; none is written here.
 */

export const DEFAULT_OAUTH_SCOPES = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/userinfo.email';
export const OAUTH_CALLBACK_PATH = '/api/v1/drive-vault/oauth/callback';
export const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

function env(name: string): string {
  return process.env[name]?.trim() ?? '';
}

export function isDriveOAuthConfigured(): boolean {
  return Boolean(env('GOOGLE_DRIVE_CLIENT_ID') && env('GOOGLE_DRIVE_CLIENT_SECRET'));
}

export function driveOAuthScopes(): string {
  return env('GOOGLE_DRIVE_OAUTH_SCOPES') || DEFAULT_OAUTH_SCOPES;
}

/** The configured redirect address, or one built from the origin the request came to. */
export function driveRedirectUri(requestOrigin: string): string {
  return env('GOOGLE_DRIVE_REDIRECT_URI') || `${requestOrigin.replace(/\/+$/, '')}${OAUTH_CALLBACK_PATH}`;
}

/* ---------- Secret encryption (AES-256-GCM) ---------- */

function rawKeyMaterial(): string {
  const key = env('VANTAGE_TOKEN_ENCRYPTION_KEY') || env('SESSION_SECRET') || env('AUTH0_CLIENT_SECRET');
  if (!key) throw new Error('No encryption key set. Set VANTAGE_TOKEN_ENCRYPTION_KEY.');
  return key;
}

function encryptionKey(): Buffer {
  const material = rawKeyMaterial();
  if (/^[0-9a-fA-F]{64}$/.test(material)) return Buffer.from(material, 'hex');
  return createHash('sha256').update(material, 'utf8').digest();
}

/** Output is base64url of iv(12) + authTag(16) + ciphertext. */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

export function decryptSecret(ciphertext: string): string {
  const raw = Buffer.from(ciphertext, 'base64url');
  if (raw.length < 29) throw new Error('Invalid ciphertext');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

/* ---------- Signed state ---------- */

export type OAuthStatePayload = { workspaceId: string; owner: string; exp: number; /** Optional free-text tag the caller wants back after sign-in. */ label?: string };

function signState(data: string): string {
  return createHmac('sha256', encryptionKey()).update(`drive-oauth:${data}`).digest('base64url');
}

/** `exp` is an epoch-millisecond deadline. Callers normally pass now + OAUTH_STATE_TTL_MS. */
export function createOAuthState(payload: OAuthStatePayload): string {
  const data = Buffer.from(JSON.stringify({ w: payload.workspaceId, o: payload.owner, e: payload.exp, ...(payload.label ? { l: payload.label.slice(0, 80) } : {}) }), 'utf8').toString('base64url');
  return `${data}.${signState(data)}`;
}

/** Returns the payload when the signature is good and the deadline has not passed, otherwise null. */
export function verifyOAuthState(state: string, now: number = Date.now()): OAuthStatePayload | null {
  const [data, sig, extra] = String(state ?? '').split('.');
  if (!data || !sig || extra !== undefined) return null;
  const expected = Buffer.from(signState(data));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as { w?: unknown; o?: unknown; e?: unknown; l?: unknown };
    if (typeof parsed.w !== 'string' || typeof parsed.o !== 'string' || typeof parsed.e !== 'number') return null;
    if (parsed.e <= now || parsed.e > now + OAUTH_STATE_TTL_MS + 60_000) return null;
    return { workspaceId: parsed.w, owner: parsed.o, exp: parsed.e, ...(typeof parsed.l === 'string' && parsed.l ? { label: parsed.l } : {}) };
  } catch {
    return null;
  }
}

/* ---------- Google OAuth ---------- */

export function buildDriveAuthUrl(opts: { state: string; redirectUri: string; loginHint?: string }): string {
  const params = new URLSearchParams({
    client_id: env('GOOGLE_DRIVE_CLIENT_ID'),
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: driveOAuthScopes(),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state: opts.state
  });
  if (opts.loginHint) params.set('login_hint', opts.loginHint);
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

async function tokenRequest(form: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env('GOOGLE_DRIVE_CLIENT_ID'), client_secret: env('GOOGLE_DRIVE_CLIENT_SECRET'), ...form }),
    signal: AbortSignal.timeout(20_000)
  });
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok || typeof data.access_token !== 'string') {
    throw new Error(`Google token request failed (${res.status}${typeof data.error === 'string' ? `: ${data.error}` : ''})`);
  }
  return data;
}

export async function exchangeCodeForTokens(opts: { code: string; redirectUri: string }): Promise<{ accessToken: string; refreshToken?: string; expiresIn: number; scope?: string }> {
  const data = await tokenRequest({ code: opts.code, redirect_uri: opts.redirectUri, grant_type: 'authorization_code' });
  return {
    accessToken: data.access_token as string,
    ...(typeof data.refresh_token === 'string' ? { refreshToken: data.refresh_token } : {}),
    expiresIn: typeof data.expires_in === 'number' ? data.expires_in : 3600,
    ...(typeof data.scope === 'string' ? { scope: data.scope } : {})
  };
}

export async function refreshAccessToken(refreshToken: string): Promise<{ accessToken: string; expiresIn: number }> {
  const data = await tokenRequest({ refresh_token: refreshToken, grant_type: 'refresh_token' });
  return { accessToken: data.access_token as string, expiresIn: typeof data.expires_in === 'number' ? data.expires_in : 3600 };
}

export async function fetchGoogleUserEmail(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch(USERINFO_ENDPOINT, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const data = await res.json() as { email?: unknown };
    return typeof data.email === 'string' ? data.email : null;
  } catch {
    return null;
  }
}

/* ---------- Drive v3 ---------- */

async function driveJson(accessToken: string, url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${accessToken}`, ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(120_000)
  });
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Drive request failed (${res.status})`);
  return data;
}

function escapeQueryValue(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Creates each missing folder in a nested path under My Drive and returns the last folder's id. */
export async function ensureDriveFolderPath(accessToken: string, folderPath: string): Promise<string> {
  const parts = folderPath.split('/').map(part => part.trim()).filter(Boolean);
  let parent = 'root';
  for (const name of parts) {
    const q = `name='${escapeQueryValue(name)}' and mimeType='${FOLDER_MIME}' and '${parent}' in parents and trashed=false`;
    const found = await driveJson(accessToken, `${DRIVE_API}/files?${new URLSearchParams({ q, fields: 'files(id)', pageSize: '1', spaces: 'drive' })}`);
    const existing = Array.isArray(found.files) ? (found.files[0] as { id?: unknown } | undefined)?.id : undefined;
    if (typeof existing === 'string') { parent = existing; continue; }
    const created = await driveJson(accessToken, `${DRIVE_API}/files?fields=id`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] })
    });
    if (typeof created.id !== 'string') throw new Error('Drive did not return a folder id');
    parent = created.id;
  }
  return parent;
}

export async function uploadFileToDriveOAuth(accessToken: string, opts: { fileName: string; mimeType: string; bytes: Buffer; folderPath: string }): Promise<{ driveFileId: string; webViewLink: string }> {
  const folderId = await ensureDriveFolderPath(accessToken, opts.folderPath);
  const boundary = `vantage-${randomBytes(12).toString('hex')}`;
  const meta = JSON.stringify({ name: opts.fileName, parents: [folderId] });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${opts.mimeType || 'application/octet-stream'}\r\n\r\n`, 'utf8'),
    opts.bytes,
    Buffer.from(`\r\n--${boundary}--`, 'utf8')
  ]);
  const data = await driveJson(accessToken, `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,webViewLink`, {
    method: 'POST',
    headers: { 'content-type': `multipart/related; boundary=${boundary}` },
    body
  });
  if (typeof data.id !== 'string') throw new Error('Drive did not return a file id');
  return { driveFileId: data.id, webViewLink: typeof data.webViewLink === 'string' ? data.webViewLink : '' };
}

export async function downloadFileFromDriveOAuth(accessToken: string, driveFileId: string): Promise<Buffer> {
  const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(driveFileId)}?alt=media`, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(120_000)
  });
  if (!res.ok) throw new Error(`Drive download failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

export type DriveFileMeta = { id: string; name: string; mimeType: string; size?: number; modifiedTime?: string; webViewLink?: string; md5Checksum?: string };

/** Lists the person's non-folder, non-trashed files, newest first. Follows pages until `pageSize` files are gathered. */
export async function listDriveFilesOAuth(accessToken: string, opts: { pageSize?: number; query?: string } = {}): Promise<DriveFileMeta[]> {
  const want = Math.max(1, Math.min(opts.pageSize ?? 100, 1000));
  const q = `trashed = false and mimeType != '${FOLDER_MIME}'${opts.query ? ` and (${opts.query})` : ''}`;
  const out: DriveFileMeta[] = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q,
      pageSize: String(Math.min(want - out.length, 1000)),
      orderBy: 'modifiedTime desc',
      fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,md5Checksum)',
      spaces: 'drive'
    });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await driveJson(accessToken, `${DRIVE_API}/files?${params}`);
    for (const raw of Array.isArray(data.files) ? data.files as Array<Record<string, unknown>> : []) {
      if (typeof raw.id !== 'string' || typeof raw.name !== 'string') continue;
      const size = typeof raw.size === 'string' ? Number(raw.size) : typeof raw.size === 'number' ? raw.size : undefined;
      out.push({
        id: raw.id, name: raw.name, mimeType: typeof raw.mimeType === 'string' ? raw.mimeType : '',
        ...(size !== undefined && Number.isFinite(size) ? { size } : {}),
        ...(typeof raw.modifiedTime === 'string' ? { modifiedTime: raw.modifiedTime } : {}),
        ...(typeof raw.webViewLink === 'string' ? { webViewLink: raw.webViewLink } : {}),
        ...(typeof raw.md5Checksum === 'string' ? { md5Checksum: raw.md5Checksum } : {})
      });
    }
    pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : '';
  } while (pageToken && out.length < want);
  return out.slice(0, want);
}
