import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptSecret, encryptSecret } from '../apps/health-web/src/drive-oauth.js';
import { parseDocumentForTracker } from '../apps/health-web/src/statement-import.js';
import {
  archiveGmailMessagesForUser, buildGmailAuthUrl, classifyDigestMessages, generateEmailDigestForUser, runEmailSyncForUser, buildRuleQuery, collectAttachments, decodeBase64Url, DEFAULT_RULE, gmailRedirectUri,
  isPdfAttachment, MAX_PROCESSED_IDS, mergeProcessedIds, readEmailSyncFrom, sanitizeRule, sanitizeRules, toPublicEmailSync,
  archiveGmailMessage, unarchiveGmailMessage, trashGmailMessage, untrashGmailMessage, markGmailRead, starGmailMessage, applyGmailMessageAction, MESSAGE_ACTIONS,
  GmailHttpError, cleanSnippet, summarizeBody, extractPlainText, buildRelative, classifyOne, generateEmailCardsForUser, countInbox, canModifyFrom,
  connectEmailSync, readEmailSync, emailCardsRequestSchema, emailMessageActionSchema
} from '../apps/health-web/src/gmail-sync.js';

vi.mock('../apps/health-web/src/drive-oauth.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/health-web/src/drive-oauth.js')>()),
  refreshAccessToken: vi.fn(async () => ({ accessToken: 'at', expiresIn: 3600 }))
}));
vi.mock('../apps/health-web/src/drive-vault.js', () => ({
  archiveToDrive: vi.fn(async () => ({ remotePath: 'a/b.pdf', provider: 'local', fileUrl: '', driveFileId: '' })),
  upsertDocumentArchives: vi.fn(async () => undefined)
}));
vi.mock('../apps/health-web/src/statement-import.js', () => ({ parseDocumentForTracker: vi.fn(), extractPdfText: vi.fn(async () => '') }));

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
      // The ingest ledger and the documents table are covered in tests/document-knowledge.test.ts. Here they hold no rows.
      if (/\b(ingest_items|documents)\b/.test(sql)) return { rows: [] };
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

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

describe('text cleaning', () => {
  it('decodes named and numeric entities once, without double decoding', () => {
    expect(cleanSnippet('Tom &amp; Jerry &lt;3 &quot;hi&quot; &#39;yo&#39;')).toBe('Tom & Jerry <3 "hi" \'yo\'');
    expect(cleanSnippet('&#8217;s and &#x2019;t')).toBe('\u2019s and \u2019t');
    expect(cleanSnippet('&amp;lt; stays literal')).toBe('&lt; stays literal');
    expect(cleanSnippet('&#xZZ; and &#99999999; stay as written')).toBe('&#xZZ; and &#99999999; stay as written');
  });
  it('strips zero-width and control characters and collapses whitespace', () => {
    expect(cleanSnippet('a\u200Bb\uFEFFc\u202Ad\u0007e')).toBe('abcde');
    expect(cleanSnippet('  one\t\ttwo\r\n\nthree   ')).toBe('one two three');
    expect(cleanSnippet('x\u00a0\u00a0y')).toBe('x y');
  });
  it('keeps the first two sentences, drops quoted lines, link-only lines and everything after a signature', () => {
    expect(summarizeBody('Hello there. Lunch at noon?\n> quoted reply\nhttps://example.test/page\nThird sentence here.')).toBe('Hello there. Lunch at noon?');
    expect(summarizeBody('Please review the plan.\n\n---\nSent from my phone. Bye.')).toBe('Please review the plan.');
    expect(summarizeBody('Thanks for this.\n___\nSignature line.')).toBe('Thanks for this.');
    expect(summarizeBody('Thanks for this.\nOn Mon, 1 Jan 2027 at 09:00, Alex <a@x.test> wrote:\n> old\nOld body.')).toBe('Thanks for this.');
    expect(summarizeBody('Tom &amp; Jerry.')).toBe('Tom & Jerry.');
    expect(summarizeBody('   \n\n  ')).toBe('');
  });
  it('truncates at the limit with an ellipsis and never goes past it', () => {
    const long = summarizeBody('word '.repeat(100));
    expect(long.length).toBeLessThanOrEqual(280);
    expect(long.endsWith('…')).toBe(true);
    expect(summarizeBody('a'.repeat(300))).toBe(`${'a'.repeat(279)}…`);
    expect(summarizeBody('a'.repeat(300), 40)).toHaveLength(40);
  });
});

describe('plain text from a message', () => {
  it('prefers the plain-text part over HTML', () => {
    const payload = { mimeType: 'multipart/alternative', parts: [
      { mimeType: 'text/html', body: { data: b64('<p>Markup</p>') } },
      { mimeType: 'text/plain', body: { data: b64('Plain wins') } }
    ] };
    expect(extractPlainText(payload)).toBe('Plain wins');
  });
  it('falls back to HTML and removes scripts, styles and tags', () => {
    const html = '<html><style>p{color:red}</style><p>Hi <b>there</b> &amp; welcome</p><script>var x=1</script><br>Line two</html>';
    const text = extractPlainText({ mimeType: 'text/html', body: { data: b64(html) } });
    expect(text).toBe('Hi there & welcome\n\nLine two');
    expect(text).not.toContain('<');
    expect(text).not.toContain('var x');
    expect(text).not.toContain('color:red');
  });
  it('skips attachments and caps the body at 20 KB', () => {
    const payload = { parts: [
      { filename: 'notes.txt', mimeType: 'text/plain', body: { attachmentId: 'x1' } },
      { mimeType: 'text/plain', body: { data: b64('a'.repeat(30_000)) } }
    ] };
    expect(extractPlainText(payload)).toHaveLength(20 * 1024);
    expect(extractPlainText({ parts: [{ filename: 'only.txt', mimeType: 'text/plain', body: { attachmentId: 'x' } }] })).toBe('');
  });
});

describe('relative times', () => {
  const now = new Date(2026, 11, 20, 12, 0).getTime();
  it('reads as a short phrase for the moment, the hour, the day and older mail', () => {
    expect(buildRelative(now - 30_000, now)).toBe('just now');
    expect(buildRelative(now + 60_000, now)).toBe('just now');
    expect(buildRelative(now - 12 * 60_000, now)).toBe('12m ago');
    expect(buildRelative(new Date(2026, 11, 20, 9, 0).getTime(), now)).toBe('3h ago');
    expect(buildRelative(new Date(2026, 11, 19, 20, 0).getTime(), now)).toBe('yesterday');
    expect(buildRelative(new Date(2026, 11, 14, 10, 0).getTime(), now)).toBe('Mon 14 Dec');
  });
  it('adds the year only when it is not the current year', () => {
    expect(buildRelative(new Date(2025, 11, 14, 10, 0).getTime(), now)).toMatch(/^\w{3} 14 Dec 2025$/);
  });
});

/* A Gmail-shaped full message. Bulk mail carries the List-Unsubscribe header. */
function fullMessage(id: string, opts: { labels: string[]; at: number; bulk?: boolean; from?: string; body?: string }) {
  const headers = [
    { name: 'From', value: opts.from ?? `Person ${id} <p${id}@x.test>` },
    { name: 'Subject', value: `subject ${id}` },
    { name: 'Date', value: 'Mon, 14 Dec 2026 10:00:00 +0000' },
    ...(opts.bulk ? [{ name: 'List-Unsubscribe', value: '<mailto:u@x.test>' }] : [])
  ];
  return {
    id, threadId: `thread-${id}`, labelIds: opts.labels, internalDate: String(opts.at), snippet: `snippet ${id}`,
    payload: { mimeType: 'multipart/alternative', headers, parts: [{ mimeType: 'text/plain', body: { data: b64(opts.body ?? `Body of ${id}. Second line.`) } }] }
  };
}

/** A fake Gmail: the list returns ids, and each message is served from the fixtures or fails with a status. */
function fakeGmail(ids: string[], messages: Record<string, unknown>, failures: Record<string, number> = {}) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (/\/messages\?/.test(url)) return jsonResponse({ messages: ids.map(id => ({ id })) });
    const id = /\/messages\/([^/?]+)/.exec(url)?.[1] ?? '';
    if (failures[id]) return jsonResponse({}, failures[id]);
    if (messages[id]) return jsonResponse(messages[id]);
    return jsonResponse({});
  }));
  return calls;
}

const T = new Date(2026, 11, 20, 12, 0);
const hoursAgo = (h: number) => T.getTime() - h * 3_600_000;

describe('mail cards', () => {
  const messages = {
    a: fullMessage('a', { labels: ['INBOX', 'UNREAD'], at: hoursAgo(1) }),
    b: fullMessage('b', { labels: ['INBOX'], at: hoursAgo(2) }),
    c: fullMessage('c', { labels: ['INBOX', 'UNREAD'], at: hoursAgo(0.5), bulk: true }),
    d: fullMessage('d', { labels: ['INBOX', 'STARRED'], at: hoursAgo(5) }),
    e: fullMessage('e', { labels: ['INBOX', 'CATEGORY_UPDATES'], at: hoursAgo(0.1), bulk: true }),
    f: fullMessage('f', { labels: ['INBOX', 'IMPORTANT', 'UNREAD'], at: hoursAgo(3) })
  };
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];

  it('sorts needs-attention first, then read direct mail, then bulk, newest first in each tier', async () => {
    fakeGmail(ids, messages);
    const result = await generateEmailCardsForUser({ pool: {} as never, workspace: 'w', owner: 'me', accessToken: 'at', now: T });
    expect(result.cards.map(c => c.id)).toEqual(['a', 'f', 'd', 'b', 'e', 'c']);
    expect(result.cards.map(c => c.badge)).toEqual(['unread', 'important', 'starred', 'read', 'bulk', 'bulk']);
    expect(result.cards.map(c => c.bulk)).toEqual([false, false, false, false, true, true]);
    expect(result.needsAttentionCount).toBe(3);
    expect(result.bulkCount).toBe(2);
    expect(result.total).toBe(6);
    expect(result.generatedAt).toBe(T.toISOString());
  });
  it('builds each card from headers, body and the Gmail link', async () => {
    fakeGmail(['a'], messages);
    const [card] = (await generateEmailCardsForUser({ pool: {} as never, workspace: 'w', owner: 'me', accessToken: 'at', now: T })).cards;
    expect(card).toEqual({
      id: 'a', threadId: 'thread-a', sender: 'Person a', senderAddress: 'pa@x.test', subject: 'subject a',
      receivedAt: new Date(hoursAgo(1)).toISOString(), relative: '1h ago', badge: 'unread', bulk: false,
      hasAttachment: false, summary: 'Body of a. Second line.', gmailUrl: 'https://mail.google.com/mail/u/0/#inbox/a'
    });
  });
  it('drops one card when its read fails, and asks Gmail for the limit only', async () => {
    const calls = fakeGmail(ids, messages, { b: 500 });
    const result = await generateEmailCardsForUser({ pool: {} as never, workspace: 'w', owner: 'me', accessToken: 'at', limit: 6, now: T });
    expect(result.cards.map(c => c.id)).not.toContain('b');
    expect(result.total).toBe(5);
    const list = calls.find(c => /\/messages\?/.test(c.url))!;
    expect(new URL(list.url).searchParams.get('q')).toBe('in:inbox');
    expect(new URL(list.url).searchParams.get('maxResults')).toBe('6');
    expect(calls.filter(c => /\/messages\/[^/?]+\?format=full/.test(c.url))).toHaveLength(6);
  });
  it('reports a missing Gmail permission as 403 when every read is refused', async () => {
    fakeGmail(['a', 'b'], {}, { a: 403, b: 403 });
    await expect(generateEmailCardsForUser({ pool: {} as never, workspace: 'w', owner: 'me', accessToken: 'at', now: T })).rejects.toMatchObject({ status: 403 });
  });
  it('counts the inbox for briefs from metadata only', async () => {
    const calls = fakeGmail(['a', 'c', 'e'], {
      a: { ...messages.a, payload: { headers: [{ name: 'From', value: 'Pa <pa@x.test>' }] } },
      c: { ...messages.c, payload: { headers: [{ name: 'From', value: 'News <n@x.test>' }, { name: 'List-Unsubscribe', value: '<x>' }] } },
      e: { ...messages.e, payload: { headers: [{ name: 'From', value: 'Bulk <b@x.test>' }] } }
    });
    const counts = await countInbox({ pool: {} as never, workspace: 'w', owner: 'me', accessToken: 'at', now: T });
    expect(counts).toEqual({ needsAttentionCount: 1, bulkCount: 2, total: 3 });
    const metadata = calls.filter(c => /\/messages\/[^/?]+\?format=metadata/.test(c.url));
    expect(metadata).toHaveLength(3);
    expect(metadata[0]!.url).toContain('metadataHeaders=From');
    expect(metadata[0]!.url).toContain('metadataHeaders=List-Unsubscribe');
  });
  it('classifies one message with the digest rules', () => {
    expect(classifyOne(messages.c, undefined, T)).toMatchObject({ bulk: true, tier: 3 });
    expect(classifyOne(messages.f, undefined, T)).toMatchObject({ bulk: false, tier: 1 });
    expect(classifyOne(messages.b, undefined, T)).toMatchObject({ bulk: false, tier: 2 });
    expect(classifyOne({ labelIds: ['INBOX'] }, undefined, T)).toBeNull();
  });
});

describe('message changes', () => {
  it('sends each change to the right endpoint with the right labels', async () => {
    const calls = fakeGmail([], {});
    await archiveGmailMessage('at', 'm1');
    await unarchiveGmailMessage('at', 'm1');
    await trashGmailMessage('at', 'm1');
    await untrashGmailMessage('at', 'm1');
    await markGmailRead('at', 'm1', true);
    await markGmailRead('at', 'm1', false);
    await starGmailMessage('at', 'm1', true);
    await starGmailMessage('at', 'm1', false);
    vi.unstubAllGlobals();
    const base = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/m1';
    expect(calls).toEqual([
      { url: `${base}/modify`, method: 'POST', body: { addLabelIds: [], removeLabelIds: ['INBOX'] } },
      { url: `${base}/modify`, method: 'POST', body: { addLabelIds: ['INBOX'], removeLabelIds: [] } },
      { url: `${base}/trash`, method: 'POST' },
      { url: `${base}/untrash`, method: 'POST' },
      { url: `${base}/modify`, method: 'POST', body: { addLabelIds: [], removeLabelIds: ['UNREAD'] } },
      { url: `${base}/modify`, method: 'POST', body: { addLabelIds: ['UNREAD'], removeLabelIds: [] } },
      { url: `${base}/modify`, method: 'POST', body: { addLabelIds: ['STARRED'], removeLabelIds: [] } },
      { url: `${base}/modify`, method: 'POST', body: { addLabelIds: [], removeLabelIds: ['STARRED'] } }
    ]);
  });
  it('maps every action the route accepts, and never calls a permanent delete', async () => {
    const calls = fakeGmail([], {});
    for (const action of MESSAGE_ACTIONS) await applyGmailMessageAction('at', 'm2', action);
    vi.unstubAllGlobals();
    expect(calls).toHaveLength(MESSAGE_ACTIONS.length);
    // In MESSAGE_ACTIONS order: archive, trash, read, unread, star, unstar, undo_archive, undo_trash.
    expect(calls.map(c => c.url.split('/messages/m2')[1])).toEqual(['/modify', '/trash', '/modify', '/modify', '/modify', '/modify', '/modify', '/untrash']);
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
    expect(calls.some(c => /\/messages\/m2$/.test(c.url))).toBe(false);
  });
  it('surfaces a refused change as GmailHttpError with its status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({}, 403)));
    const error = await archiveGmailMessage('at', 'm3').catch(e => e);
    vi.unstubAllGlobals();
    expect(error).toBeInstanceOf(GmailHttpError);
    expect((error as GmailHttpError).status).toBe(403);
  });
});

describe('granted scopes', () => {
  const modify = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/userinfo.email';
  it('records the granted scope on connect and reports canModify', async () => {
    const pool = fakePool({});
    const connected = await connectEmailSync(pool as never, 'w', 'me', { refreshToken: 'refresh-abc-123', googleEmail: 'a@b.c', scope: modify });
    expect(connected.canModify).toBe(true);
    expect((pool.value.emailSyncByUser as Record<string, { grantedScopes?: string[] }>).me?.grantedScopes).toEqual(modify.split(' '));
    const text = JSON.stringify(connected);
    expect(text).not.toContain('refresh-abc-123');
    expect(text).not.toContain('encryptedRefreshToken');
    const readOnly = await connectEmailSync(pool as never, 'w', 'me', { refreshToken: 'refresh-abc-123', googleEmail: 'a@b.c', scope: 'https://www.googleapis.com/auth/userinfo.email' });
    expect(readOnly.canModify).toBe(false);
    const full = await connectEmailSync(pool as never, 'w', 'me', { refreshToken: 'refresh-abc-123', googleEmail: 'a@b.c', grantedScopes: ['https://mail.google.com/'] });
    expect(full.canModify).toBe(true);
    expect((await readEmailSync(pool as never, 'w', 'me')).canModify).toBe(true);
  });
  it('reports canModify as null for a legacy token with no recorded grant', async () => {
    const pool = fakePool({ emailSyncByUser: { me: { enabled: true, encryptedRefreshToken: encryptSecret('r'), rules: [], processedMessageIds: [] } } });
    expect((await readEmailSync(pool as never, 'w', 'me')).canModify).toBeNull();
    expect(canModifyFrom(undefined)).toBeNull();
    expect(canModifyFrom([])).toBe(false);
    expect(canModifyFrom(['https://www.googleapis.com/auth/gmail.modify'])).toBe(true);
  });
});

describe('personal-mode request bodies', () => {
  it('accepts the card options and rejects anything else', () => {
    expect(emailCardsRequestSchema.safeParse({}).success).toBe(true);
    expect(emailCardsRequestSchema.safeParse({ limit: 50, query: 'in:inbox from:x' }).success).toBe(true);
    expect(emailCardsRequestSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(emailCardsRequestSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(emailCardsRequestSchema.safeParse({ query: 'q'.repeat(201) }).success).toBe(false);
    expect(emailCardsRequestSchema.safeParse({ limit: 5, extra: true }).success).toBe(false);
  });
  it('accepts one plain id and a known action only', () => {
    expect(emailMessageActionSchema.safeParse({ id: '18f3a2b9c0d1e2f3', action: 'archive' }).success).toBe(true);
    expect(emailMessageActionSchema.safeParse({ id: '18f3', action: 'delete' }).success).toBe(false);
    expect(emailMessageActionSchema.safeParse({ id: '18f3', action: 'DELETE' }).success).toBe(false);
    expect(emailMessageActionSchema.safeParse({ id: 'x/../y', action: 'read' }).success).toBe(false);
    expect(emailMessageActionSchema.safeParse({ id: '', action: 'read' }).success).toBe(false);
    expect(emailMessageActionSchema.safeParse({ id: '18f3', action: 'read', extra: 1 }).success).toBe(false);
  });
});
