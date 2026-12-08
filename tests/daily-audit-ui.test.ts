import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { describe, expect, it } from 'vitest';

const pub = join(import.meta.dirname, '..', 'apps', 'health-web', 'public');
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function listen(): Promise<{ server: Server; origin: string }> {
  return new Promise(resolve => {
    const server = createServer((req, res) => {
      const clean = (req.url ?? '/').split('?')[0] ?? '/';
      const rel = clean === '/personal-dashboard' || clean === '/' ? 'personal-dashboard.html' : clean.replace(/^\/+/, '');
      try {
        const data = readFileSync(join(pub, rel));
        res.writeHead(200, { 'content-type': mime[extname(rel)] ?? 'application/octet-stream' });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

describe('daily audit notification banner & dedicated review panel', () => {
  it('stays silent when clean, and opens dedicated approval panel without touching chat when inaccurate data is found', async () => {
    let browser: Browser | undefined;
    const { server, origin } = await listen();
    const decisions: unknown[] = [];
    let mode: 'clean' | 'flagged' = 'clean';

    const cleanState = {
      config: { enabled: true, hour: 21, timeZone: 'Asia/Kolkata', lastCheckedDate: '2026-12-06' },
      pendingCount: 0,
      notification: null,
      items: [],
      recentResolved: []
    };

    const flaggedState = {
      config: { enabled: true, hour: 21, timeZone: 'Asia/Kolkata', lastCheckedDate: '2026-12-06' },
      pendingCount: 1,
      notification: {
        id: 'batch-2026-12-06-1',
        message: 'We analysed your recent entries and found inaccurate data — we have prepared corrections for you. Approve these changes?'
      },
      items: [
        {
          id: 'item-reading-1',
          localDate: '2026-12-06',
          kind: 'update_entry',
          status: 'pending',
          confidence: 'high',
          source: 'ai+rules',
          model: 'gemini-2.5-pro',
          trackerId: '11111111-1111-4111-8111-111111111111',
          tableName: 'Reading',
          entryId: '22222222-2222-4222-8222-222222222222',
          reason: 'Logged 2 chapters but minutes remained at 0 instead of scaling from your baseline.',
          evidenceQuote: 'read 2 chapters of Dune today',
          beforeValues: { book: 'Dune', chapters: 2, minutes: 0 },
          proposedValues: { book: 'Dune', chapters: 2, minutes: 40 },
          diffs: [
            { field: 'minutes', label: 'Minutes', unit: 'min', type: 'duration', before: 0, after: 40 }
          ],
          createdAt: '2026-12-06T12:00:00.000Z'
        }
      ],
      recentResolved: []
    };

    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
      await page.route('**/api/**', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === '/api/session') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ authenticated: true, mode: 'personal', username: 'reader', workspace: 'personal-0000000000000001' })
          });
          return;
        }
        if (url.pathname === '/api/v1/personal/daily-audit' && req.method() === 'GET') {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mode === 'clean' ? cleanState : flaggedState) });
          return;
        }
        if (url.pathname === '/api/v1/personal/daily-audit/decide' && req.method() === 'POST') {
          decisions.push(req.postDataJSON());
          mode = 'clean';
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, applied: 1, audit: cleanState }) });
          return;
        }
        if (url.pathname === '/api/trackers') {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{"trackers":[]}' });
          return;
        }
        if (url.pathname === '/api/chat/turns') {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{"turns":[]}' });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"views":[],"builds":[],"notifications":[]}' });
      });

      await page.goto(`${origin}/personal-dashboard#compose`, { waitUntil: 'domcontentloaded' });
      await expect.poll(async () => page.locator('#journal').isVisible()).toBe(true);

      // 1. Silent when clean
      expect(await page.locator('#daily-audit-banner').isVisible()).toBe(false);
      expect(await page.locator('#daily-audit-header-btn').isVisible()).toBe(false);

      // 2. Flagged state surfaces notification banner & header pill, leaving chat untouched
      mode = 'flagged';
      await page.evaluate(`(async () => {
        const mod = await import('/daily-audit-panel.js?v=m30');
        await mod.refreshDailyAudit(true);
      })()`);

      expect(await page.locator('#daily-audit-banner').isVisible()).toBe(true);
      expect(await page.locator('#daily-audit-banner').textContent()).toContain('inaccurate data');
      expect(await page.locator('#daily-audit-header-btn').isVisible()).toBe(true);
      expect((await page.locator('#compose-history').count()) > 0 ? (await page.locator('#compose-history').textContent() ?? '') : '').not.toContain('Dune');

      // 3. Open dedicated review panel, tweak prepared value inline, and approve
      await page.locator('#daily-audit-banner').getByRole('button', { name: /Review & approve/i }).click();
      const dialog = page.locator('#daily-audit-dialog');
      expect(await dialog.isVisible()).toBe(true);
      expect(await dialog.textContent()).toContain('Reading');
      expect(await dialog.textContent()).toContain('read 2 chapters of Dune today');

      const input = dialog.locator('input[data-field="minutes"]');
      expect(await input.inputValue()).toBe('40');
      await input.fill('45');

      await dialog.getByRole('button', { name: /Approve change/i }).click();
      await expect.poll(() => decisions.length).toBe(1);
      expect(decisions[0]).toMatchObject({
        action: 'approve',
        itemId: 'item-reading-1',
        overrideValues: { minutes: 45 }
      });

      // Banner & header badge go silent again once resolved
      await expect.poll(async () => page.locator('#daily-audit-banner').isVisible()).toBe(false);
      expect(await page.locator('#daily-audit-header-btn').isVisible()).toBe(false);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  }, 60_000);
});
