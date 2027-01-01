import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs adapter module without type declarations
import { parseDocFetchIntent, pickFetchTarget } from '../tooling/telegram-adapter/doc-fetch-intent.mjs';

describe('parseDocFetchIntent', () => {
  it('reads requests that previously fell through to the chat model', () => {
    expect(parseDocFetchIntent('Send me latest alpha beta')).toMatchObject({ query: 'alpha beta', latest: true });
    expect(parseDocFetchIntent('Give me pdf')).toMatchObject({ query: '', kind: 'pdf', explicitFile: true });
    expect(parseDocFetchIntent('send pdf file of latest alpha')).toMatchObject({ query: 'alpha', latest: true, kind: 'pdf' });
    expect(parseDocFetchIntent('Can you please share the alpha document')).toMatchObject({ query: 'alpha', explicitFile: true });
  });

  it('keeps the original possessive form working', () => {
    expect(parseDocFetchIntent('send me my gamma file')).toMatchObject({ query: 'gamma' });
    expect(parseDocFetchIntent('get the delta copy.')).toMatchObject({ query: 'delta' });
  });

  it('ignores messages that are not file requests', () => {
    expect(parseDocFetchIntent('how was my day')).toBeNull();
    expect(parseDocFetchIntent('send alpha')).toBeNull();
    expect(parseDocFetchIntent('')).toBeNull();
    expect(parseDocFetchIntent('send me the ' + 'x '.repeat(90))).toBeNull();
  });
});

const doc = (archiveId: string, documentDate: string, score: number, extra: Record<string, unknown> = {}) =>
  ({ archiveId, name: `${archiveId}.pdf`, documentDate, score, mimeType: '', ...extra });

describe('pickFetchTarget', () => {
  it('sends the newest relevant match for a latest request', () => {
    const intent = parseDocFetchIntent('send me latest alpha')!;
    const pick = pickFetchTarget([doc('old', '2026-01-01', 5), doc('new', '2026-12-09', 4), doc('weak', '2027-01-01', 1)], intent);
    expect(pick).toMatchObject({ mode: 'send', doc: { archiveId: 'new' } });
  });

  it('sends the first recent file for a bare latest request and lists choices for a bare file request', () => {
    expect(pickFetchTarget([doc('a', '', 0), doc('b', '', 0)], parseDocFetchIntent('send latest file')!)).toMatchObject({ mode: 'send', doc: { archiveId: 'a' } });
    expect(pickFetchTarget([doc('a', '', 0), doc('b', '', 0)], parseDocFetchIntent('give me pdf')!)).toMatchObject({ mode: 'choose' });
  });

  it('prefers pdf files when a pdf was named and falls back when none exist', () => {
    const intent = parseDocFetchIntent('give me pdf')!;
    const mixed = [doc('img', '', 0, { name: 'pic.png', mimeType: 'image/png' }), doc('p', '', 0, { mimeType: 'application/pdf' })];
    expect(pickFetchTarget(mixed, intent)).toMatchObject({ mode: 'choose', docs: [{ archiveId: 'p' }] });
    expect(pickFetchTarget([mixed[0]], intent)).toMatchObject({ mode: 'choose', docs: [{ archiveId: 'img' }] });
  });

  it('reports none when nothing matched, and keeps the dominant-match rule', () => {
    expect(pickFetchTarget([], parseDocFetchIntent('send my alpha file')!)).toEqual({ mode: 'none' });
    expect(pickFetchTarget([doc('x', '', 6), doc('y', '', 2)], parseDocFetchIntent('send my alpha file')!)).toMatchObject({ mode: 'send', doc: { archiveId: 'x' } });
    expect(pickFetchTarget([doc('x', '', 4), doc('y', '', 3)], parseDocFetchIntent('send my alpha file')!)).toMatchObject({ mode: 'choose' });
  });
});
