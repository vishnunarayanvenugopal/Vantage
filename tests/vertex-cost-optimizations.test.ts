import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticSystemPrefix } from '../apps/health-web/src/conversation-runtime.js';
import { measureId } from '../apps/health-web/src/measures.js';

describe('vertex cost optimizations: explicit context caching, data-list routing, and measure aliases', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'vertex-opt-test-'));
  let mockServer: ReturnType<typeof createServer>;
  let mockBaseUrl = '';
  const createdCaches: Array<{ model: string; textLen: number; ttl: string }> = [];
  const generateRequests: Array<{ modelPath: string; body: Record<string, unknown> }> = [];

  beforeAll(async () => {
    mockServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url || '/';

      if (req.method === 'POST' && url.endsWith('/cachedContents')) {
        const sysParts = ((body.systemInstruction as { parts?: Array<{ text?: string }> } | undefined)?.parts) ?? [];
        createdCaches.push({
          model: String(body.model ?? ''),
          textLen: (sysParts[0]?.text ?? '').length,
          ttl: String(body.ttl ?? '')
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: `projects/test-proj/locations/test-loc/cachedContents/cache-${createdCaches.length}` }));
        return;
      }

      if (req.method === 'POST' && url.includes(':generateContent')) {
        generateRequests.push({ modelPath: url, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"action":"final","reply":"ok","did":["none"]}' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: body.cachedContent ? 80 : 0 }
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(resolve => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => mockServer.close(() => resolve()));
    rmSync(workDir, { recursive: true, force: true });
  });

  function invokeAdapter(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const adapterPath = join(import.meta.dirname, '..', 'tooling', 'vertex-zero-training-adapter.mjs');
      const child = execFile(
        'node',
        [adapterPath],
        {
          env: {
            ...process.env,
            VERTEX_PROJECT: 'test-proj',
            VERTEX_ACCESS_TOKEN: 'synthetic-token',
            VERTEX_API_HOST_OVERRIDE: mockBaseUrl,
            VANTAGE_USAGE_FILE: join(workDir, 'usage.json')
          }
        },
        (err, stdout) => {
          if (err) return reject(err);
          resolve(JSON.parse(String(stdout).trim()) as Record<string, unknown>);
        }
      );
      child.stdin?.write(JSON.stringify(payload));
      child.stdin?.end();
    });
  }

  it('normalizes household & discrete units cleanly without extra model estimation hops', () => {
    expect(measureId('bowl')).toBe('cup');
    expect(measureId('glass')).toBe('cup');
    expect(measureId('katori')).toBe('cup');
    expect(measureId('scoop')).toBe('count');
    expect(measureId('tablet')).toBe('count');
    expect(measureId('capsule')).toBe('count');
    expect(measureId('gms')).toBe('g');
  });

  it('keeps multi-line data logging lists (>360 chars) on Flash while escalating analytical/advisory turns to Pro, and caches the >15k static prefix', async () => {
    const prefix = staticSystemPrefix();
    expect(prefix.length).toBeGreaterThan(15_000);
    const fullSystem = `${prefix}\n<!--DYNAMIC_TURN_CONTEXT-->\nToday is 2026-12-24.\nReading today: 40 pages.`;

    // 1. Long multi-line data list (>400 chars, no question/analysis) stays on Flash AND creates + attaches cachedContent!
    const longDataList = Array.from({ length: 18 }, (_, i) => `Sample reading batch entry ${i + 1} ${10 + i} pages`).join('\n');
    expect(longDataList.length).toBeGreaterThan(360);

    const flashRes = await invokeAdapter({
      model: 'gemini-3-flash-preview',
      messages: [
        { role: 'system', content: fullSystem },
        { role: 'user', content: longDataList }
      ],
      response_format: { type: 'json_object' }
    });

    expect(flashRes.ok).toBe(true);
    expect((flashRes.response as { model: string }).model).toBe('gemini-3-flash-preview');
    expect(createdCaches).toHaveLength(1);
    expect(createdCaches[0]?.textLen).toBe(prefix.length);
    expect(generateRequests[0]?.body.cachedContent).toBe('projects/test-proj/locations/test-loc/cachedContents/cache-1');

    // 2. Analytical/advisory turn still escalates to gemini-3.1-pro-preview for full quality!
    const proRes = await invokeAdapter({
      model: 'gemini-3-flash-preview',
      messages: [
        { role: 'system', content: `${prefix}\n<!--DYNAMIC_TURN_CONTEXT-->\n[ADVISORY_CONVERSATION_MODE]\nToday is 2026-12-24.` },
        { role: 'user', content: 'Analyze my overall progress and trends this week' }
      ],
      response_format: { type: 'json_object' }
    });

    expect(proRes.ok).toBe(true);
    expect((proRes.response as { model: string }).model).toBe('gemini-3.1-pro-preview');
    expect(generateRequests[1]?.modelPath).toContain('gemini-3.1-pro-preview:generateContent');
  });
});
