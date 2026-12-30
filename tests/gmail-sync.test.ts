import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptSecret, encryptSecret } from '../apps/health-web/src/drive-oauth.js';
import { parseDocumentForTracker } from '../apps/health-web/src/statement-import.js';
import {
  archiveGmailMessagesForUser, buildGmailAuthUrl, classifyDigestMessages, generateEmailDigestForUser, runEmailSyncForUser, buildRuleQuery, collectAttachments, decodeBase64Url, DEFAULT_RULE, gmailRedirectUri,
  isPdfAttachment, MAX_PROCESSED_IDS, mergeProcessedIds, readEmailSyncFrom, sanitizeRule, sanitizeRules, toPublicEmailSync
} from '../apps/health-web/src/gmail-sync.js';

vi.mock('../apps/health-web/src/drive-oauth.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/health-web/src/drive-oauth.js')>()),
  refreshAccessToken: vi.fn(async () => ({ accessToken: 'at', expiresIn: 3600 }))
}));
vi.mock('../apps/health-web/src/drive-vault.js', () => ({
  archiveToDrive: vi.fn(async () => ({ remotePath: 'a/b.pdf', provider: 'local', fileUrl: '', driveFileId: '' })),
  upsertDocumentArchives: vi.fn(async () => undefined)
}));
vi.mock('../apps/health-web/src/statement-import.js', () => ({ parseDocumentForTracker: vi.fn() }));

const saved = { ...process.env };
beforeEach(() => {
  process.env.VANTAGE_TOKEN_ENCRYPTION_KEY = 'test-secret-for-unit-tests';
  process.env.GOOGLE_DRIVE_CLIENT_ID = 'client-id-example';
  delete process.env.GOOGLE_GMAIL_REDIRECT_URI;
});
afterEach(() => { process.env = { ...saved }; });

describe('attachment decoding', () => {
  it('decodes unpadded base64url with - and _ characters', () => {
    const bytes = Buffer.from([0xfb, 0xff, 0xfe, 0x25, 0x50, 0x44, 0x46]);
    const encoded = bytes.toString('base64url');
    expect(encoded).toMatch(/[-_]/);
    expect(decodeBase64Url(encoded).equals(bytes)).toBe(true);
  });
  it('finds nested attachments and recognises documents by type or name', () => {
    const refs = collectAttachments({ parts: [{ mimeType: 'text/plain', body: { data: 'aGk' } }, { parts: [{ filename: 'a.PDF', mimeType: 'application/octet-stream', body: { attachmentId: 'x1', size: 10 } }, { filename: 'b.png', mimeType: 'image/png', body: { attachmentId: 'x2' } }] }] });
    expect(refs.map(r => r.fileName)).toEqual(['a.PDF', 'b.png']);
    expect(refs.filter(isPdfAttachment).map(r => r.fileName)).toEqual(['a.PDF']);
  });
});

describe('rules and redaction', () => {
  it('the default rule is generic and valid', () => {
    expect(sanitizeRule(DEFAULT_RULE)).toEqual(DEFAULT_RULE);
  });
  it('rejects bad actions and empty queries, drops duplicate ids', () => {
    expect(sanitizeRule({ query: 'x', action: 'delete_mail' })).toBeNull();
    expect(sanitizeRule({ query: ' ', action: 'notify_only' })).toBeNull();
    expect(sanitizeRules([{ id: 'a', query: 'q', action: 'notify_only' }, { id: 'a', query: 'r', action: 'notify_only' }])).toHaveLength(1);
  });
  it('never leaks the refresh token in the public shape', () => {
    const token = encryptSecret('refresh-secret');
    const stored = readEmailSyncFrom({ emailSyncByUser: { me: { enabled: true, encryptedRefreshToken: token, googleEmail: 'a@b.c', processedMessageIds: ['1', '2'], rules: [DEFAULT_RULE] } } }, 'me');
    expect(decryptSecret(stored.encryptedRefreshToken!)).toBe('refresh-secret');
    const open = toPublicEmailSync(stored);
    expect(JSON.stringify(open)).not.toContain(token);
    expect(JSON.stringify(open)).not.toContain('encryptedRefreshToken');
    expect(open.processedCount).toBe(2);
  });
  it('is off without a token and keeps users apart', () => {
    const value = { emailSyncByUser: { me: { enabled: true, rules: [] } } };
    expect(readEmailSyncFrom(value, 'me').enabled).toBe(false);
    expect(readEmailSyncFrom(value, 'other').rules).toEqual([]);
  });
});

describe('deduplication and queries', () => {
  it('keeps the newest 500 ids without repeats', () => {
    const old = Array.from({ length: 498 }, (_, i) => `m${i}`);
    const merged = mergeProcessedIds(old, ['m0', 'n1', 'n2', 'n3']);
    expect(merged).toHaveLength(MAX_PROCESSED_IDS);
    expect(new Set(merged).size).toBe(merged.length);
    expect(merged.slice(-3)).toEqual(['n1', 'n2', 'n3']);
  });
  it('searches the last week on first sync and after the last sync later', () => {
    expect(buildRuleQuery(DEFAULT_RULE, undefined)).toBe('has:attachment filename:pdf newer_than:7d');
    expect(buildRuleQuery(DEFAULT_RULE, '2026-01-01T00:00:00.000Z')).toBe(`has:attachment filename:pdf after:${Date.parse('2026-01-01T00:00:00.000Z') / 1000}`);
  });
});

describe('oauth url', () => {
  it('asks for mail-modify access (archive only) and uses the callback path', () => {
    const url = new URL(buildGmailAuthUrl({ state: 's', redirectUri: gmailRedirectUri('https://example.test/') }));
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/userinfo.email');
    expect(url.searchParams.get('redirect_uri')).toBe('https://example.test/api/v1/email-sync/oauth/callback');
  });
  it('honours an explicit redirect address', () => {
    process.env.GOOGLE_GMAIL_REDIRECT_URI = 'https://x.test/cb';
    expect(gmailRedirectUri('https://ignored.test')).toBe('https://x.test/cb');
  });
});

function fakePool(initial: Record<string, unknown>) {
  let value = initial;
  return {
    get value() { return value; },
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (/^SELECT/i.test(sql)) return { rows: [{ value }] };
      value = JSON.parse(String(params?.[1]));
      return { rows: [] };
    })
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('locked document detection', () => {
  it('reports a password-protected file and leaves its message unprocessed', async () => {
    const pool = fakePool({ emailSyncByUser: { me: { enabled: true, encryptedRefreshToken: encryptSecret('r'), rules: [DEFAULT_RULE], processedMessageIds: [] } } });
    const pdfBytes = Buffer.from('%PDF-locked');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/attachments/')) return jsonResponse({ data: pdfBytes.toString('base64url') });
      if (url.includes('/messages/m1')) return jsonResponse({ payload: { parts: [{ filename: 'pages.pdf', mimeType: 'application/pdf', body: { attachmentId: 'a1', size: pdfBytes.length } }] } });
      return jsonResponse({ messages: [{ id: 'm1' }] });
    }));
    vi.mocked(parseDocumentForTracker).mockRejectedValueOnce(new Error('PDF text extraction failed (check password or export as CSV).'));
    const summary = await runEmailSyncForUser({ pool: pool as never, workspace: 'w', owner: 'me', generate: (async () => '') as never });
    vi.unstubAllGlobals();
    expect(summary.lockedFiles).toEqual([{ fileName: 'pages.pdf', messageId: 'm1' }]);
    expect(summary.errors).toEqual([]);
    const stored = (pool.value.emailSyncByUser as Record<string, { processedMessageIds: string[] }>).me;
    expect(stored?.processedMessageIds).not.toContain('m1');
  });
});

describe('inbox digest', () => {
  const msg = (id: string, labelIds: string[], headers: Record<string, string> = {}) => ({
    id, labelIds, snippet: `snip ${id}`,
    payload: { headers: Object.entries({ From: `s${id}@x.test`, Subject: `subj ${id}`, Date: 'Mon', ...headers }).map(([name, value]) => ({ name, value })) }
  });
  it('separates direct mail from bulk mail and only offers bulk mail for archiving', () => {
    const digest = classifyDigestMessages([
      msg('d1', ['INBOX']),
      msg('b1', ['INBOX'], { 'List-Unsubscribe': '<mailto:u@x.test>' }),
      msg('b2', ['INBOX', 'CATEGORY_UPDATES']),
      msg('b3', ['INBOX', 'CATEGORY_FORUMS']),
      msg('s1', ['INBOX', 'STARRED', 'CATEGORY_UPDATES'], { 'List-Unsubscribe': '<x>' }),
      msg('i1', ['INBOX', 'IMPORTANT'])
    ], new Date('2026-01-01T00:00:00Z'));
    expect(digest.needsReplyItems.map(i => i.id)).toEqual(['s1', 'i1']);
    expect(digest.directItems.map(i => i.id)).toEqual(['d1']);
    expect(digest.bulkItems.map(i => i.id)).toEqual(['b1', 'b2', 'b3']);
    expect(digest.archivableMessageIds).toEqual(['b1', 'b2', 'b3']);
    expect(digest.totalCount).toBe(6);
    expect(digest.generatedAt).toBe('2026-01-01T00:00:00.000Z');
  });
  it('fetches metadata for recent inbox mail and archives by removing the inbox label only', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, ...(init ? { init } : {}) });
      if (url.includes('/messages/batchModify')) return jsonResponse({});
      if (url.includes('/messages/x1')) return jsonResponse(msg('x1', ['INBOX', 'CATEGORY_UPDATES']));
      return jsonResponse({ messages: [{ id: 'x1' }] });
    }));
    const digest = await generateEmailDigestForUser({ pool: {} as never, workspace: 'w', owner: 'me', accessToken: 'at' });
    expect(new URL(calls[0]!.url).searchParams.get('q')).toBe('in:inbox newer_than:1d');
    expect(calls[1]!.url).toContain('format=metadata');
    expect(digest.archivableMessageIds).toEqual(['x1']);
    expect(await archiveGmailMessagesForUser('at', ['x1', 'x1'])).toBe(1);
    vi.unstubAllGlobals();
    const last = calls[calls.length - 1]!;
    expect(last.init?.method).toBe('POST');
    expect(JSON.parse(String(last.init?.body))).toEqual({ ids: ['x1'], removeLabelIds: ['INBOX'] });
  });
});
