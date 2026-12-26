import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret } from '../apps/health-web/src/drive-oauth.js';
import {
  buildGmailAuthUrl, buildRuleQuery, collectAttachments, decodeBase64Url, DEFAULT_RULE, gmailRedirectUri,
  isPdfAttachment, MAX_PROCESSED_IDS, mergeProcessedIds, readEmailSyncFrom, sanitizeRule, sanitizeRules, toPublicEmailSync
} from '../apps/health-web/src/gmail-sync.js';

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
  it('asks for read-only mail access only and uses the callback path', () => {
    const url = new URL(buildGmailAuthUrl({ state: 's', redirectUri: gmailRedirectUri('https://example.test/') }));
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email');
    expect(url.searchParams.get('redirect_uri')).toBe('https://example.test/api/v1/email-sync/oauth/callback');
  });
  it('honours an explicit redirect address', () => {
    process.env.GOOGLE_GMAIL_REDIRECT_URI = 'https://x.test/cb';
    expect(gmailRedirectUri('https://ignored.test')).toBe('https://x.test/cb');
  });
});
