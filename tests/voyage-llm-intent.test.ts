import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LLM_MODEL,
  LlmUnavailableError,
  createLlmIntentParser,
  intentFromModelText,
  llmConfigFromEnv,
  llmIntentParserFromEnv
} from '../apps/voyage/src/llm-intent.js';
import { createVoyageServer } from '../apps/voyage/src/server.js';
import { openVoyageStore } from '../apps/voyage/src/voyage-store.js';

/** The hosted-model reader, with fetch mocked. No network, no secret. */

const root = join(import.meta.dirname, '..');
const tools = new Set(['items.list', 'items.add']);
const answer = (text: string, status = 200) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status, headers: { 'content-type': 'application/json' } });

describe('configuration', () => {
  it('is off when nothing is set, so the deterministic gateway stays in charge', () => {
    expect(llmConfigFromEnv({})).toBeUndefined();
    expect(llmIntentParserFromEnv({})).toBeUndefined();
  });

  it('uses the hosted platform when a project is set, and the key endpoint when only a key is set', () => {
    expect(llmConfigFromEnv({ VERTEX_PROJECT: 'p' })).toMatchObject({ model: DEFAULT_LLM_MODEL, mode: { kind: 'token', project: 'p' } });
    expect(llmConfigFromEnv({ GEMINI_API_KEY: 'k', VOYAGE_LLM_MODEL: 'm-1' })).toMatchObject({ model: 'm-1', mode: { kind: 'key' } });
  });
});

describe('reading a model answer', () => {
  it('turns a listed tool into a call and an unlisted tool into nothing', () => {
    expect(intentFromModelText('{"tool":"items.list","args":{"a":1},"reply":""}', tools)).toEqual({ kind: 'call', tool: 'items.list', args: { a: 1 } });
    expect(intentFromModelText('{"tool":"items.drop","args":{},"reply":"I cannot do that."}', tools)).toEqual({ kind: 'noop', message: 'I cannot do that.' });
    expect(() => intentFromModelText('{"tool":"items.drop","args":{},"reply":""}', tools)).toThrow(LlmUnavailableError);
  });

  it('accepts fenced JSON and plain text, and refuses an empty answer', () => {
    expect(intentFromModelText('```json\n{"tool":null,"reply":"Hello."}\n```', tools)).toEqual({ kind: 'noop', message: 'Hello.' });
    expect(intentFromModelText('Just words', tools)).toEqual({ kind: 'noop', message: 'Just words' });
    expect(() => intentFromModelText('  ', tools)).toThrow(LlmUnavailableError);
  });
});

describe('the model call', () => {
  it('posts the message with a key header and returns a plain reply', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answer('{"tool":null,"args":{},"reply":"Hi there."}'));
    const parse = createLlmIntentParser(llmConfigFromEnv({ GEMINI_API_KEY: 'test-key' })!, fetchMock as unknown as typeof fetch);
    expect(await parse('hello', { toolNames: tools })).toEqual({ kind: 'noop', message: 'Hi there.' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toContain(`models/${DEFAULT_LLM_MODEL}:generateContent`);
    expect((init!.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
    expect(JSON.parse(init!.body as string).contents[0].parts[0].text).toBe('hello');
  });

  it('gets a cloud token from the host when none is given, and maps a tool answer to a call', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url.includes('metadata.google.internal')
        ? new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        : answer('{"tool":"items.list","args":{}}')
    );
    const parse = createLlmIntentParser(llmConfigFromEnv({ VERTEX_PROJECT: 'proj' })!, fetchMock as unknown as typeof fetch);
    expect(await parse('show items', { toolNames: tools })).toEqual({ kind: 'call', tool: 'items.list', args: {} });
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toContain('/projects/proj/');
    expect((init!.headers as Record<string, string>).authorization).toBe('Bearer tok');
  });

  it('throws LlmUnavailableError on a non-2xx answer, a network error, or no token', async () => {
    const config = llmConfigFromEnv({ GEMINI_API_KEY: 'k' })!;
    await expect(createLlmIntentParser(config, (async () => answer('x', 500)) as unknown as typeof fetch)('hi')).rejects.toBeInstanceOf(LlmUnavailableError);
    await expect(createLlmIntentParser(config, (async () => { throw new Error('boom'); }) as unknown as typeof fetch)('hi')).rejects.toBeInstanceOf(LlmUnavailableError);
    const noToken = createLlmIntentParser(llmConfigFromEnv({ VERTEX_PROJECT: 'p' })!, (async () => new Response('', { status: 404 })) as unknown as typeof fetch);
    await expect(noToken('hi')).rejects.toBeInstanceOf(LlmUnavailableError);
  });
});

describe('through the gateway', () => {
  let dir = '';
  let server: Server | undefined;

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function chat(fetchImpl: typeof fetch | undefined): Promise<{ status: number; body: { reply?: string; kind?: string } }> {
    dir = mkdtempSync(join(tmpdir(), 'voyage-llm-'));
    const store = openVoyageStore({ filePath: join(dir, 'store.json'), seedPath: join(root, 'apps/voyage/data/voyage-seed.json') });
    const snap = store.snapshot();
    const project = snap.projects[0]!;
    const parse = fetchImpl ? createLlmIntentParser(llmConfigFromEnv({ GEMINI_API_KEY: 'k' })!, fetchImpl) : undefined;
    server = createVoyageServer({ store, publicDir: join(root, 'apps/voyage/public'), ...(parse ? { chat: { parse } } : {}) });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/api/voyage/v1/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: project.teamId, projectId: project.id, channelId: 'c1', userId: 'u1', text: 'what can you do' })
    });
    return { status: res.status, body: (await res.json()) as { reply?: string; kind?: string } };
  }

  it('replies with the model text when a model is plugged in', async () => {
    const out = await chat((async () => answer('{"tool":null,"args":{},"reply":"I can chat."}')) as unknown as typeof fetch);
    expect(out).toEqual({ status: 200, body: { kind: 'noop', reply: 'I can chat.' } });
  });

  it('answers 503 when the model fails, so the caller can fall back', async () => {
    const out = await chat((async () => answer('x', 500)) as unknown as typeof fetch);
    expect(out.status).toBe(503);
  });

  it('keeps the deterministic reply when no model is plugged in', async () => {
    const out = await chat(undefined);
    expect(out.status).toBe(200);
    expect(out.body.kind).toBe('noop');
  });
});
