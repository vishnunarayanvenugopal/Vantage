import { describe, expect, it, vi } from 'vitest';
import {
  VOYAGE_DELEGATION_TIMEOUT_MS,
  delegateToVoyage,
  voyageAssistantUrl,
  voyageChatPayload,
  type VoyageChatPayload
} from '../apps/health-web/src/voyage-seam.js';

/**
 * The opt-in seam in front of POST /api/chat. Unset, it must do nothing at all. Set, a failure of any kind must
 * fall back to the local chat by returning null, never by throwing.
 */

const payload: VoyageChatPayload = {
  teamId: 'team-a',
  projectId: 'project-a',
  channelId: 'web-chat',
  userId: 'user-1',
  text: 'list my tables'
};

const jsonAnswer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('VOYAGE_ASSISTANT_URL unset: the local path is untouched', () => {
  it('reads no address when the variable is unset, empty or blank', () => {
    expect(voyageAssistantUrl({})).toBeUndefined();
    expect(voyageAssistantUrl({ VOYAGE_ASSISTANT_URL: '' })).toBeUndefined();
    expect(voyageAssistantUrl({ VOYAGE_ASSISTANT_URL: '   ' })).toBeUndefined();
  });

  it('never calls fetch when there is no address, even if one is handed in directly', async () => {
    const fetchSpy = vi.fn(async () => jsonAnswer({ reply: 'should not be used' }));
    expect(await delegateToVoyage(undefined, payload, fetchSpy as unknown as typeof fetch)).toBeNull();
    expect(await delegateToVoyage('', payload, fetchSpy as unknown as typeof fetch)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('builds no payload when the team or project is not configured', () => {
    expect(voyageChatPayload({ message: 'hello' }, 'user-1', {})).toBeUndefined();
    expect(voyageChatPayload({ message: 'hello' }, 'user-1', { VOYAGE_TEAM_ID: 'team-a' })).toBeUndefined();
  });
});

describe('a set address delegates, and falls back cleanly on any failure', () => {
  const env = { VOYAGE_TEAM_ID: 'team-a', VOYAGE_PROJECT_ID: 'project-a' };

  it('builds a payload only for a plain text turn', () => {
    expect(voyageChatPayload({ message: 'list my tables' }, 'user-1', env)).toEqual({
      teamId: 'team-a',
      projectId: 'project-a',
      channelId: 'web-chat',
      userId: 'user-1',
      text: 'list my tables'
    });
    expect(voyageChatPayload({ message: 'hi', stream: true }, 'user-1', env)).toBeUndefined();
    expect(voyageChatPayload({ message: 'hi', voice: true }, 'user-1', env)).toBeUndefined();
    expect(voyageChatPayload({ message: '   ' }, 'user-1', env)).toBeUndefined();
    expect(voyageChatPayload('not an object', 'user-1', env)).toBeUndefined();
  });

  it('posts to the gateway path with a timeout signal and maps a 2xx reply', async () => {
    const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => jsonAnswer({ kind: 'read', reply: 'Here it is.' }));
    const result = await delegateToVoyage('http://127.0.0.1:4707/', payload, fetchStub as unknown as typeof fetch);
    expect(result).toEqual({ reply: 'Here it is.', kind: 'read' });
    const [url, init] = fetchStub.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:4707/api/voyage/v1/chat');
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(VOYAGE_DELEGATION_TIMEOUT_MS).toBe(10_000);
  });

  it('falls back to null when the network call throws', async () => {
    const fetchStub = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await delegateToVoyage('http://127.0.0.1:4707', payload, fetchStub as unknown as typeof fetch)).toBeNull();
  });

  it('falls back to null on a timeout', async () => {
    const fetchStub = vi.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    expect(await delegateToVoyage('http://127.0.0.1:4707', payload, fetchStub as unknown as typeof fetch)).toBeNull();
  });

  it('falls back to null on a non-2xx answer, even when it carries a reply', async () => {
    for (const status of [400, 404, 409, 500, 503]) {
      const fetchStub = vi.fn(async () => jsonAnswer({ reply: 'ignored' }, status));
      expect(await delegateToVoyage('http://127.0.0.1:4707', payload, fetchStub as unknown as typeof fetch)).toBeNull();
    }
  });

  it('falls back to null when a 2xx body is not JSON or has no reply text', async () => {
    const notJson = vi.fn(async () => new Response('<html>', { status: 200 }));
    expect(await delegateToVoyage('http://127.0.0.1:4707', payload, notJson as unknown as typeof fetch)).toBeNull();
    const noReply = vi.fn(async () => jsonAnswer({ kind: 'read', reply: 42 }));
    expect(await delegateToVoyage('http://127.0.0.1:4707', payload, noReply as unknown as typeof fetch)).toBeNull();
  });
});
