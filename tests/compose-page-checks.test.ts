import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'apps/health-web/public');
const silent = 'I didn’t get a reply just then. Ask me again in a moment. Nothing was changed.';

const types: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml'
};

const pageHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Compose page check</title>
  <link rel="stylesheet" href="/tracker-demo.css">
  <link rel="stylesheet" href="/personal-dashboard.css">
  <link rel="stylesheet" href="/personal-compose.css">
</head>
<body data-chat-preset="calm">
  <main id="journal" class="conversation-canvas">
    <section id="page-compose" class="page">
      <div class="compose-layout">
        <section class="panel compose-panel">
          <div id="compose-empty" hidden>
          </div>
          <section class="conversation-dock" aria-label="Vantage conversation">
            <div class="compose-heading">
              <button id="compose-thread-open" type="button" aria-label="Open chats"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16"/></svg></button>
              <button id="compose-thread-heading" type="button">New chat</button>
              <p id="compose-thread-summary" hidden></p>
            </div>
            <p id="compose-model-banner" class="conversation-banner" role="status" hidden>The model did not answer, and the journal was not changed.</p>
            <div id="compose-history-controls" hidden>
              <button id="compose-earlier" type="button" hidden>Earlier</button>
              <button id="compose-history-toggle" type="button" aria-controls="compose-history" aria-expanded="true" aria-label="Collapse chat history">History</button>
            </div>
            <ol id="compose-history" tabindex="0" aria-label="Conversation history" role="log" aria-live="polite"></ol>
            <div id="compose-reply-live" class="conversation-live" aria-live="polite"></div>
            <form id="compose-form" class="compose-form">
              <label for="compose-request" class="conversation-label">Message Vantage</label>
              <textarea id="compose-request" name="request" maxlength="4000" placeholder="Ask Vantage…" required></textarea>
              <button type="submit" class="compose-icon-button" aria-label="Send">Send</button>
              <button id="compose-mic" type="button" class="quiet compose-icon-button" aria-label="Start mic">Mic</button>
            </form>
            <p id="compose-reply-playback" class="compose-reply-playback" role="status" hidden></p>
            <div id="compose-voice" hidden>
              <button id="compose-mic-center" type="button">Pause</button>
              <p id="compose-transcript"></p>
              <button id="compose-speech-stop" type="button" hidden>Stop speaking</button>
              <button id="compose-mic-stop" type="button">End voice chat</button>
            </div>
            <p id="compose-speech-status" role="status"></p>
          </section>
          <p id="compose-stage" class="compose-stage" hidden></p>
          <p id="compose-status" class="notice" role="status"></p>
          <button id="compose-reply-stop" type="button" hidden>Stop speaking</button>
          <div id="compose-builds" hidden></div>
        </section>
      </div>
    </section>
  </main>
  <script type="module">
    import { initCompose } from '/personal-compose.js';
    initCompose();
  </script>
</body>
</html>`;

const panelHtml = pageHtml.replace(
  '<div class="compose-layout">',
  `<div class="compose-layout">
        <aside id="compose-threads" class="compose-threads" aria-label="Chats">
          <button type="button" class="compose-thread-scrim" hidden aria-label="Close chats"></button>
          <div class="compose-thread-toolbar">
            <button id="compose-thread-collapse" type="button" class="compose-thread-icon" aria-expanded="true" aria-controls="compose-thread-panel" aria-label="Collapse chats">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M15 6 9 12l6 6"/></svg>
            </button>
            <button id="compose-thread-new" type="button" aria-label="New chat">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>
              <span>New chat</span>
            </button>
          </div>
          <div id="compose-thread-panel" class="compose-thread-panel">
            <label class="compose-thread-search">
              <span class="compose-thread-search-label">Search chats</span>
              <input id="compose-thread-search" type="search" placeholder="Search chats" autocomplete="off">
            </label>
            <p id="compose-thread-note" class="compose-thread-note" role="status"></p>
            <ol id="compose-thread-list" aria-label="Chats"></ol>
            <details id="compose-thread-archived" class="compose-thread-archived">
              <summary>Archived</summary>
              <ol id="compose-thread-archived-list" aria-label="Archived chats"></ol>
            </details>
          </div>
        </aside>`
);

function replyFor(message: string) {
  if (message === 'silent' || message === 'silent again') {
    return { reply: silent };
  }
  if (message === 'one change') return { reply: 'Ready to save.', pending: { summary: '82 kg today' } };
  if (message === 'two changes') {
    return { reply: 'Two changes are waiting.', pending: [{ summary: 'Breakfast' }, { summary: '82 kg today' }] };
  }
  if (message === 'save meal') return { reply: 'Saved 82 kg.' };
  if (message === 'undo that') return { reply: 'Undone.' };
  if (message === 'which ones') return { reply: 'Which charts?', clarify: { options: ['Weight', 'Steps', 'Sleep'], multiple: true } };
  if (message === 'which one') return { reply: 'Which chart?', clarify: { options: ['Weight', 'Steps', 'Sleep', 'Mood'] } };
  return { reply: 'Noted.' };
}

function sse(turn: { reply: string; pending?: unknown }) {
  return `data: ${JSON.stringify({ type: 'done', turn })}\n\n`;
}

async function listen() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/page-check.html' || url.pathname === '/panel-check.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(url.pathname === '/panel-check.html' ? panelHtml : pageHtml);
      return;
    }
    const relative = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.(\/|\\|$))+/, '');
    const file = join(root, relative);
    if (file !== root && !file.startsWith(root + sep)) {
      response.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(file);
      response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('page check server has no port');
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function send(page: Page, message: string, expected: string) {
  await page.locator('#compose-request').fill(message);
  await page.locator('#compose-form button[type="submit"]').click();
  await page.waitForFunction(needle => {
    const rows = [...document.querySelectorAll('#compose-history .conversation-reply .conversation-text')];
    return rows.some(row => row.textContent?.includes(needle));
  }, expected);
}

describe('compose page without the personal server', () => {
  it('shows one model banner, waiting cards, undo, and a polite reply region', async () => {
    let browser: Browser | undefined;
    const { server, origin } = await listen();
    const posted: string[] = [];
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('**/api/**', async route => {
        const url = route.request().url();
        if (url.includes('/api/chat/turns')) {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{"turns":[]}' });
          return;
        }
        if (url.includes('/api/adaptive/private-builds')) {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{"builds":[],"notifications":[]}' });
          return;
        }
        if (url.includes('/api/chat') && route.request().method() === 'POST') {
          const body = route.request().postDataJSON() as { message?: string };
          const message = body.message ?? '';
          posted.push(message);
          await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(replyFor(message)) });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      await page.goto(`${origin}/page-check.html`, { waitUntil: 'networkidle' });
      await expect.poll(async () => page.locator('#compose-request').getAttribute('maxlength')).toBe('4000');
      await expect.poll(async () => page.locator('#compose-history').getAttribute('aria-live')).toBe('polite');
      await expect.poll(async () => page.locator('#compose-reply-live').getAttribute('aria-live')).toBe('polite');

      await send(page, 'silent', 'Ask me again');
      await send(page, 'silent again', 'Ask me again');
      await expect.poll(async () => page.locator('.conversation-banner').count()).toBe(1);
      await expect.poll(async () => page.locator('#compose-model-banner').isVisible()).toBe(true);
      const desktopBanner = await page.evaluate(measure) as Edges;
      expect(desktopBanner.scrollWidth).toBeLessThanOrEqual(desktopBanner.width + 1);
      expect(desktopBanner.bannerRight).toBeLessThanOrEqual(1280);
      await page.screenshot({ path: '/tmp/piece-page-desktop-banner.png' });
      await page.setViewportSize({ width: 390, height: 844 });
      const phoneBanner = await page.evaluate(measure) as Edges;
      expect(phoneBanner.width).toBe(390);
      expect(phoneBanner.scrollWidth).toBeLessThanOrEqual(391);
      expect(phoneBanner.bannerRight).toBeLessThanOrEqual(390);
      expect(phoneBanner.dockRight).toBeLessThanOrEqual(390);
      await page.screenshot({ path: '/tmp/piece-page-phone-banner.png' });
      await page.setViewportSize({ width: 1280, height: 800 });

      const beforeOne = await page.locator('#compose-history .conversation-reply').count();
      await send(page, 'one change', 'Ready to save');
      const single = page.locator('#compose-history .conversation-reply').nth(beforeOne);
      await expect.poll(async () => single.locator('.conversation-pending').count()).toBe(1);
      await expect.poll(async () => single.locator('.conversation-pending button').allTextContents()).toEqual(['Yes', 'No']);

      const beforeTwo = await page.locator('#compose-history .conversation-reply').count();
      await send(page, 'two changes', 'Two changes');
      const several = page.locator('#compose-history .conversation-reply').nth(beforeTwo);
      await expect.poll(async () => several.locator('.conversation-pending').count()).toBe(2);
      await expect.poll(async () => several.locator('.conversation-pending p').allTextContents()).toEqual(['Breakfast', '82 kg today']);

      await page.locator('#compose-history').evaluate(log => log.classList.remove('is-focus'));
      const desktopCards = await page.evaluate(measure) as Edges;
      expect(desktopCards.cardRight).toBeLessThanOrEqual(1280);
      await page.setViewportSize({ width: 390, height: 844 });
      await several.locator('.conversation-pending').last().scrollIntoViewIfNeeded();
      const phoneCards = await page.evaluate(measure) as Edges;
      expect(phoneCards.cardRight).toBeLessThanOrEqual(390);
      expect(phoneCards.dockRight).toBeLessThanOrEqual(390);
      await page.screenshot({ path: '/tmp/piece-page-phone-cards.png' });
      await page.setViewportSize({ width: 1280, height: 800 });
      await send(page, 'save meal', 'Saved 82 kg.');
      await expect.poll(async () => page.locator('#compose-model-banner').isVisible()).toBe(false);
      await expect.poll(async () => page.locator('.conversation-undo').count()).toBe(1);
      await page.waitForFunction(expected => document.querySelector('#compose-reply-live')?.textContent === expected, 'Saved 82 kg.');
      await page.locator('#compose-history').evaluate(log => log.classList.remove('is-focus'));

      const beforeUndo = posted.length;
      await page.locator('.conversation-undo').click();
      await expect.poll(() => posted.filter(message => message === 'undo that').length).toBe(1);
      expect(posted.length).toBe(beforeUndo + 1);

      const desktopUndo = await page.evaluate(measure) as Edges;
      expect(desktopUndo.scrollWidth).toBeLessThanOrEqual(desktopUndo.width + 1);
      await page.screenshot({ path: '/tmp/piece-page-desktop-undo.png' });
      await page.setViewportSize({ width: 390, height: 844 });
      const phoneUndo = await page.evaluate(measure) as Edges;
      expect(phoneUndo.width).toBe(390);
      expect(phoneUndo.scrollWidth).toBeLessThanOrEqual(391);
      expect(phoneUndo.dockRight).toBeLessThanOrEqual(390);
      await page.screenshot({ path: '/tmp/piece-page-phone-undo.png' });
      await page.setViewportSize({ width: 1280, height: 800 });
      await send(page, 'which one', 'Which chart');
      const chips = page.locator('#compose-history .conversation-reply').last().locator('.conversation-clarify button');
      await expect.poll(async () => chips.allTextContents()).toEqual(['Weight', 'Steps', 'Sleep', 'Mood']);
      const beforeChip = posted.length;
      await chips.first().click();
      await expect.poll(() => posted.filter(message => message === 'Weight').length).toBe(1);
      expect(posted.length).toBe(beforeChip + 1);
      await send(page, 'which ones', 'Which charts');
      const many = page.locator('#compose-history .conversation-reply').last().locator('.conversation-clarify button');
      await expect.poll(async () => many.allTextContents()).toEqual(['Weight', 'Steps', 'Sleep', 'Send']);
      expect(await many.last().isDisabled()).toBe(true);
      await many.nth(0).click();
      await many.nth(2).click();
      expect(await many.nth(0).getAttribute('aria-pressed')).toBe('true');
      await many.last().click();
      await expect.poll(() => posted.filter(message => message === 'Weight, Sleep').length).toBe(1);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it('ships the chat panel controls', async () => {
    const html = await readFile(join(root, 'personal-dashboard.html'), 'utf8');
    expect(html).toContain('id="compose-thread-collapse"');
    expect(html).toContain('id="compose-thread-search"');
    expect(html).toContain('id="compose-thread-new"');
    expect(html).toContain('class="compose-thread-scrim"');
    expect(html).toContain('id="compose-thread-archived"');
    expect(html).toContain('>Archived</summary>');
    expect(html).toContain('id="compose-thread-open"');
    expect(html).toContain('id="compose-thread-heading"');
    expect(html).toContain('id="compose-thread-summary"');
    const source = await readFile(join(root, 'personal-compose.js'), 'utf8');
    const css = await readFile(join(root, 'personal-compose.css'), 'utf8');
    expect(source).toContain('No chats yet');
    expect(source).toContain('Waiting for an answer');
    expect(source).toContain('Delete this chat? Its messages are removed.');
    expect(source).toContain('life-os.chat-panel');
    expect(source).toContain("aria-label', 'Chat actions'");
    expect(source).toContain("'PATCH'");
    expect(source).toContain("'DELETE'");
    expect(source).toContain('choices.length === 6');
    expect(css).toContain('#page-compose.voice-mode #compose-threads');
    expect(css).toContain('#compose-history > li.is-arriving');
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*#compose-history > li\.is-arriving \{ animation: none; \}/);
  });

  it('groups chats and renames, pins, archives, and deletes them', async () => {
    let browser: Browser | undefined;
    const { server, origin } = await listen();
    const threads = [
      { id: '11111111-1111-4111-8111-111111111111', title: 'Pinned weight', summary: 'Morning weight', pinned: true, archivedAt: null as string | null, updatedAt: new Date().toISOString(), hasPending: true },
      { id: '22222222-2222-4222-8222-222222222222', title: 'Today meals', summary: 'Lunch', pinned: false, archivedAt: null as string | null, updatedAt: new Date().toISOString(), hasPending: false },
      { id: '33333333-3333-4333-8333-333333333333', title: 'Last week run', summary: 'Easy jog', pinned: false, archivedAt: null as string | null, updatedAt: new Date(Date.now() - 3 * 86400000).toISOString(), hasPending: false },
      { id: '44444444-4444-4444-8444-444444444444', title: 'Old budget', summary: 'Rent', pinned: false, archivedAt: null as string | null, updatedAt: new Date(Date.now() - 40 * 86400000).toISOString(), hasPending: false },
      { id: '55555555-5555-4555-8555-555555555555', title: 'Stored away', summary: 'Old note', pinned: false, archivedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), hasPending: false }
    ];
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.addInitScript(() => localStorage.removeItem('life-os.chat-panel'));
      await page.route('**/api/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        const method = request.method();
        if (url.pathname === '/api/chat/threads' && method === 'GET') {
          const archived = url.searchParams.get('archived') === '1';
          const rows = threads.filter(thread => archived ? thread.archivedAt : !thread.archivedAt);
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ threads: rows }) });
          return;
        }
        if (url.pathname === '/api/chat/threads' && method === 'POST') {
          const thread = { id: crypto.randomUUID(), title: 'New chat', summary: '', pinned: false, archivedAt: null, updatedAt: new Date().toISOString(), hasPending: false };
          threads.unshift(thread);
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(thread) });
          return;
        }
        const match = /^\/api\/chat\/threads\/([^/]+)$/.exec(url.pathname);
        if (match && (method === 'PATCH' || method === 'DELETE')) {
          const thread = threads.find(item => item.id === decodeURIComponent(match[1] ?? ''));
          if (!thread) {
            await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'That chat is not here.' }) });
            return;
          }
          if (method === 'DELETE') {
            threads.splice(threads.indexOf(thread), 1);
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
            return;
          }
          const body = request.postDataJSON() as { title?: string; pinned?: boolean; archived?: boolean };
          if (body.title !== undefined) thread.title = body.title;
          if (body.pinned !== undefined) thread.pinned = body.pinned;
          if (body.archived === true) thread.archivedAt = new Date().toISOString();
          if (body.archived === false) thread.archivedAt = null;
          thread.updatedAt = new Date().toISOString();
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(thread) });
          return;
        }
        if (url.pathname === '/api/chat/turns' || url.pathname === '/api/adaptive/private-builds') {
          const body = url.pathname.endsWith('turns') ? '{"turns":[]}' : '{"builds":[],"notifications":[]}';
          await route.fulfill({ status: 200, contentType: 'application/json', body });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      await page.goto(`${origin}/panel-check.html`, { waitUntil: 'networkidle' });
      const titles = () => page.locator('.compose-thread-group-label').allTextContents();
      const listText = () => page.locator('#compose-thread-list').textContent();
      await expect.poll(() => page.locator('#compose-thread-list button.compose-thread').count()).toBe(4);
      await expect.poll(titles).toEqual(['Pinned', 'Today', 'Last 7 days', 'Earlier']);
      await expect.poll(() => page.locator('button.compose-thread', { hasText: 'Pinned weight' }).locator('.compose-thread-dot').getAttribute('aria-label')).toBe('Waiting for an answer');
      await expect.poll(() => page.locator('button.compose-thread.is-current').getAttribute('aria-current')).toBe('true');
      await page.locator('#compose-thread-list button.compose-thread', { hasText: 'Pinned weight' }).click();
      await expect.poll(() => page.locator('#compose-thread-heading').textContent()).toBe('Pinned weight');
      // The summary line was removed on purpose: the heading sits in a fixed top bar and the line stays empty and hidden.
      await expect.poll(() => page.locator('#compose-thread-summary').textContent()).toBe('');
      await expect.poll(() => page.locator('#compose-thread-summary').isHidden()).toBe(true);

      expect((await page.locator('#compose-threads').boundingBox())?.x).toBe(0);
      await page.locator('#compose-thread-search').fill('budget');
      await expect.poll(titles).toEqual(['Earlier']);
      await page.locator('#compose-thread-search').fill('');
      await expect.poll(titles).toEqual(['Pinned', 'Today', 'Last 7 days', 'Earlier']);

      await page.locator('#compose-thread-new').click();
      await expect.poll(() => page.locator('#compose-thread-list button.compose-thread').count()).toBe(5);
      await page.locator('#compose-thread-list button.compose-thread', { hasText: 'Pinned weight' }).focus();
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => page.evaluate(() => document.activeElement?.textContent ?? '')).toContain('New chat');
      await page.keyboard.press('Enter');
      await expect.poll(() => page.locator('button.compose-thread.is-current').textContent()).toContain('New chat');
      await expect.poll(() => page.locator('#compose-thread-heading').textContent()).toBe('New chat');
      await expect.poll(() => page.locator('#compose-thread-summary').isHidden()).toBe(true);
      await page.locator('#compose-thread-heading').click();
      const headingInput = page.locator('.compose-thread-heading-input');
      await headingInput.fill('Renamed chat');
      await headingInput.press('Escape');
      await expect.poll(() => page.locator('#compose-thread-heading').textContent()).toBe('New chat');
      await expect.poll(() => page.locator('.compose-thread-heading-input').count()).toBe(0);
      await page.locator('#compose-thread-heading').click();
      await page.locator('.compose-thread-heading-input').fill('Renamed chat');
      await page.locator('.compose-thread-heading-input').press('Enter');
      await expect.poll(() => page.locator('#compose-thread-heading').textContent()).toBe('Renamed chat');
      await expect.poll(() => page.locator('#compose-thread-list .compose-thread-title', { hasText: 'Renamed chat' }).count()).toBe(1);

      const meals = page.locator('#compose-thread-list .compose-thread-row', { hasText: 'Today meals' });
      await meals.locator('[aria-label="Chat actions"]').click();
      await expect.poll(() => meals.locator('.compose-thread-menu').isVisible()).toBe(true);
      await meals.locator('.compose-thread-menu button').first().press('Escape');
      await expect.poll(() => meals.locator('.compose-thread-menu').isVisible()).toBe(false);
      await meals.locator('[aria-label="Chat actions"]').click();
      await meals.getByRole('menuitem', { name: 'Rename' }).click();
      const rename = page.locator('.compose-thread-rename');
      await rename.fill('Nope');
      await rename.press('Escape');
      await expect.poll(() => page.locator('.compose-thread-title', { hasText: 'Today meals' }).count()).toBe(1);
      await meals.locator('[aria-label="Chat actions"]').click();
      await meals.getByRole('menuitem', { name: 'Rename' }).click();
      await page.locator('.compose-thread-rename').fill('Lunch notes');
      await page.locator('.compose-thread-rename').press('Enter');
      await expect.poll(() => page.locator('.compose-thread-title', { hasText: 'Lunch notes' }).count()).toBe(1);

      const lunch = page.locator('#compose-thread-list .compose-thread-row', { hasText: 'Lunch notes' });
      await lunch.locator('[aria-label="Chat actions"]').click();
      await lunch.getByRole('menuitem', { name: 'Pin' }).click();
      await expect.poll(() => page.locator('[aria-label="Pinned"] .compose-thread-title').allTextContents()).toContain('Lunch notes');

      const run = page.locator('#compose-thread-list .compose-thread-row', { hasText: 'Last week run' });
      await run.locator('[aria-label="Chat actions"]').click();
      await run.getByRole('menuitem', { name: 'Archive' }).click();
      await expect.poll(async () => (await listText()) ?? '').not.toContain('Last week run');
      await page.locator('#compose-thread-archived summary').click();
      await expect.poll(() => page.locator('#compose-thread-archived-list').textContent()).toContain('Last week run');
      await expect.poll(() => page.locator('#compose-thread-archived-list').textContent()).toContain('Stored away');

      await page.locator('#compose-thread-archived-list .compose-thread-row', { hasText: 'Stored away' }).getByRole('button', { name: 'Unarchive' }).click();
      await expect.poll(listText).toContain('Stored away');

      const deleted = new Promise<string>(resolve => {
        page.once('dialog', dialog => {
          resolve(dialog.message());
          void dialog.accept();
        });
      });
      await page.locator('#compose-thread-archived-list .compose-thread-row', { hasText: 'Last week run' }).getByRole('button', { name: 'Delete' }).click();
      expect(await deleted).toBe('Delete this chat? Its messages are removed.');
      await expect.poll(async () => (await page.locator('#compose-thread-archived-list').textContent()) ?? '').not.toContain('Last week run');

      await page.locator('#compose-thread-collapse').click();
      await expect.poll(() => page.locator('#compose-threads').getAttribute('class')).toContain('is-collapsed');
      await expect.poll(() => page.evaluate(() => localStorage.getItem('life-os.chat-panel'))).toBe('closed');
      await expect.poll(() => page.locator('#compose-thread-collapse').getAttribute('aria-label')).toBe('Expand chats');
      await page.locator('#compose-thread-new').click();
      await expect.poll(() => page.locator('#compose-thread-list button.compose-thread', { hasText: 'New chat' }).count()).toBeGreaterThan(0);

      await page.evaluate(() => localStorage.removeItem('life-os.chat-panel'));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload({ waitUntil: 'networkidle' });
      await expect.poll(() => page.locator('#compose-threads').getAttribute('class')).toContain('is-collapsed');
      await page.locator('#compose-thread-open').click();
      await expect.poll(() => page.locator('.compose-thread-scrim').isVisible()).toBe(true);
      await page.locator('.compose-thread-scrim').click({ position: { x: 370, y: 420 } });
      await expect.poll(() => page.locator('#compose-threads').getAttribute('class')).toContain('is-collapsed');
      await expect.poll(() => page.evaluate(() => localStorage.getItem('life-os.chat-panel'))).toBe('closed');
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it('shows a change preview and undoes an applied change', async () => {
    let browser: Browser | undefined;
    const { server, origin } = await listen();
    const examples = Array.from({ length: 7 }, (_, index) => (
      index === 0
        ? { before: { label: 'Old row', amount: 1 }, after: null }
        : { before: { label: 'Row', amount: index }, after: { label: 'Row', amount: index + 1 } }
    ));
    const undoPosts: string[] = [];
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('**/api/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === '/api/table/undo' && request.method() === 'POST') {
          undoPosts.push(request.postData() ?? '');
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
          return;
        }
        if (url.pathname === '/api/chat/turns' || url.pathname === '/api/adaptive/private-builds') {
          const body = url.pathname.endsWith('turns') ? '{"turns":[]}' : '{"builds":[],"notifications":[]}';
          await route.fulfill({ status: 200, contentType: 'application/json', body });
          return;
        }
        if (url.pathname === '/api/chat' && request.method() === 'POST') {
          const message = (request.postDataJSON() as { message?: string }).message ?? '';
          const turn = message === 'preview change'
            ? {
              reply: 'Here is the change.',
              pending: { summary: 'Seven rows', preview: { text: 'These rows will change', count: 7, examples } }
            }
            : { reply: 'Applied.', undo: { id: 'change-1' } };
          await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(turn) });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      await page.goto(`${origin}/page-check.html`, { waitUntil: 'networkidle' });
      await send(page, 'preview change', 'Here is the change');
      const card = page.locator('#compose-history .conversation-reply').last().locator('.conversation-pending');
      await expect.poll(async () => card.locator('.conversation-pending-table tbody tr').count()).toBe(5);
      await expect.poll(async () => card.locator('.conversation-pending-more').textContent()).toBe('and 2 more');
      await expect.poll(async () => card.locator('.conversation-pending-badge').textContent()).toBe('Removed');
      await expect.poll(async () => card.locator('button').allTextContents()).toEqual(['Yes', 'No']);
      await send(page, 'apply it', 'Applied.');
      const undo = page.locator('#compose-history .conversation-reply').last().locator('.conversation-undo-change');
      await expect.poll(async () => undo.textContent()).toBe('Undo');
      await undo.click();
      await expect.poll(() => undoPosts.length).toBe(1);
      expect(undoPosts[0]).toBe('{}');
      await expect.poll(async () => undo.textContent()).toBe('Undone');
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it('draws charts with readable text, few labels and no dot clutter on desktop and phone', async () => {
    let browser: Browser | undefined;
    const { server, origin } = await listen();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.route('**/api/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
      await page.goto(`${origin}/page-check.html`, { waitUntil: 'networkidle' });
      await page.addStyleTag({ url: `${origin}/personal-chat-chart.css` });
      const probe = `(async () => {
        const { drawTrend } = await import('/legos/line.js');
        document.getElementById('probe')?.remove();
        const holder = document.createElement('div');
        holder.id = 'probe';
        holder.style.cssText = 'width:min(100%, 900px);margin:0';
        const rows = Array.from({ length: 40 }, (_, index) => ({ localDate: '2026-11-' + String(1 + (index % 28)).padStart(2, '0'), value: 5000 + index * 130 }));
        holder.append(drawTrend({ placement: { span: 12 }, xField: 'localDate', yField: 'value', options: {} }, rows, 'line'));
        document.body.append(holder);
        await new Promise(resolve => setTimeout(resolve, 150));
        const svg = holder.querySelector('svg');
        const label = holder.querySelector('.compose-axis-label');
        return {
          fontPx: Number.parseFloat(getComputedStyle(label).fontSize) * (svg.getBoundingClientRect().width / svg.viewBox.baseVal.width),
          dots: holder.querySelectorAll('.compose-trend-point').length,
          height: svg.getBoundingClientRect().height,
          xLabels: [...holder.querySelectorAll('.compose-axis-label')].filter(item => /[A-Za-z]{3} \\d|\\d{2}-\\d{2}/.test(item.textContent ?? '')).length,
          yText: [...holder.querySelectorAll('.compose-axis-label')].map(item => item.textContent).join(' ')
        };
      })()`;
      const draw = () => page.evaluate(probe) as Promise<{ fontPx: number; dots: number; height: number; xLabels: number; yText: string }>;
      const wide = await draw();
      await page.setViewportSize({ width: 390, height: 780 });
      const phone = await draw();
      for (const shot of [wide, phone]) {
        expect(shot.fontPx).toBeGreaterThan(9);
        expect(shot.fontPx).toBeLessThan(15);
        expect(shot.dots).toBeLessThanOrEqual(2);
        expect(shot.height).toBeLessThanOrEqual(260);
        expect(shot.yText).not.toMatch(/\d,\d{3}\.\d/);
      }
      expect(phone.xLabels).toBeLessThanOrEqual(4);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it('answers option and Yes buttons inside the same card without adding new chat bubbles', async () => {
    let browser: Browser | undefined;
    const { server, origin } = await listen();
    const sent: Array<{ message: string; stream?: boolean }> = [];
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.route('**/api/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === '/api/chat' && request.method() === 'POST') {
          const body = request.postDataJSON() as { message: string; stream?: boolean };
          sent.push(body);
          const turn = body.message === 'which one' ? { reply: 'Which chart?', clarify: { options: ['Weight', 'Steps'] } }
            : body.message === 'one change' ? { reply: 'Ready to save.', pending: { summary: '82 kg today' } }
              : body.message === 'Steps' ? { reply: 'Here are your steps.', clarify: { options: ['Last 7 days', 'Last 30 days'] } }
                : body.message === 'Last 7 days' ? { reply: 'Seven days shown.' }
                  : body.message === 'yes' ? { reply: 'Saved 82 kg.' } : { reply: 'Noted.' };
          if (body.stream) await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(turn) });
          else await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(turn) });
          return;
        }
        if (url.pathname === '/api/chat/turns' || url.pathname === '/api/adaptive/private-builds') {
          const text = url.pathname.endsWith('turns') ? '{"turns":[]}' : '{"builds":[],"notifications":[]}';
          await route.fulfill({ status: 200, contentType: 'application/json', body: text });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      await page.goto(`${origin}/page-check.html`, { waitUntil: 'networkidle' });
      const replies = page.locator('#compose-history .conversation-reply');
      const users = page.locator('#compose-history .conversation-user');

      await send(page, 'which one', 'Which chart?');
      const replyCount = await replies.count();
      const userCount = await users.count();
      const clarify = replies.last().locator('.conversation-clarify').first();
      await clarify.getByRole('button', { name: 'Steps' }).click();
      await expect.poll(async () => clarify.locator('.conversation-card-reply').textContent()).toContain('Here are your steps.');
      // the same card now offers the next options, and answering them updates it again
      await clarify.getByRole('button', { name: 'Last 7 days' }).click();
      await expect.poll(async () => clarify.locator('.conversation-card-reply').first().textContent()).toBeTruthy();
      await expect.poll(async () => clarify.textContent()).toContain('Seven days shown.');
      expect(await replies.count()).toBe(replyCount);
      expect(await users.count()).toBe(userCount);

      await send(page, 'one change', 'Ready to save.');
      const card = replies.last().locator('.conversation-pending').first();
      const afterPendingCount = await replies.count();
      await card.getByRole('button', { name: 'Yes' }).click();
      await expect.poll(async () => card.textContent()).toContain('Saved 82 kg.');
      expect(await card.getByRole('button', { name: 'Yes' }).count()).toBe(0);
      expect(await replies.count()).toBe(afterPendingCount);
      expect(sent.filter(item => item.message === 'yes' && item.stream).length).toBe(0);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it('sizes in-chat visuals from the screen height so they never crowd the conversation', async () => {
    let browser: Browser | undefined;
    const { server, origin } = await listen();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.route('**/api/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"turns":[],"builds":[],"notifications":[]}' }));
      await page.goto(`${origin}/page-check.html`, { waitUntil: 'networkidle' });
      await page.addStyleTag({ url: `${origin}/personal-chat-chart.css` });
      await page.evaluate(() => {
        const host = document.createElement('div');
        host.className = 'chat-chart-host';
        host.id = 'size-host';
        host.innerHTML = '<div class="chat-chart"><svg viewBox="0 0 10 10"></svg><div style="height:2000px"></div></div>';
        document.body.append(host);
        const stage = document.getElementById('compose-preview');
        if (stage) { stage.hidden = false; stage.innerHTML = '<div style="height:3000px"></div>'; }
      });
      const measure = () => page.evaluate(() => ({
        svg: document.querySelector('#size-host svg')!.getBoundingClientRect().height,
        host: document.getElementById('size-host')!.getBoundingClientRect().height,
        stage: document.getElementById('compose-preview')?.getBoundingClientRect().height ?? 0,
        view: window.innerHeight
      }));
      const tall = await measure();
      await page.setViewportSize({ width: 1280, height: 420 });
      const short = await measure();
      await page.setViewportSize({ width: 390, height: 780 });
      const phone = await measure();
      expect(tall.host).toBeLessThanOrEqual(tall.view * 0.42 + 1);
      expect(tall.stage).toBeLessThanOrEqual(tall.view * 0.58 + 1);
      expect(short.svg).toBeLessThan(tall.svg);
      expect(short.host).toBeLessThanOrEqual(short.view * 0.3 + 1);
      expect(short.stage).toBeLessThanOrEqual(short.view * 0.4 + 1);
      expect(phone.host).toBeLessThanOrEqual(phone.view * 0.36 + 1);
      expect(phone.stage).toBeLessThanOrEqual(phone.view * 0.52 + 1);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it('draws an interactive A2UI card for a saved row, rescales live, and posts Half to the server', async () => {
    let browser: Browser | undefined;
    const { server, origin } = await listen();
    const actions: Array<{ action: { name: string; context: Record<string, unknown> } }> = [];
    const surfaceFor = (amount: number, kcal: number) => ({
      surfaceId: 'entry-test', catalogId: 'vantage.a2ui@1', kind: 'entry', rootId: 'root',
      components: [
        { id: 'title', component: 'Text', text: { '@path': '/title' }, variant: 'title' },
        { id: 'hdr', component: 'Row', children: ['title'] },
        { id: 'qty_in', component: 'NumberField', label: 'Amount', bind: { '@path': '/values/amount' }, role: 'quantity' },
        { id: 'unit_in', component: 'TextField', label: 'Unit', bind: { '@path': '/values/unit' }, role: 'unit' },
        { id: 'save_btn', component: 'Button', label: 'Save', variant: 'primary', showWhenDirty: true,
          action: { name: 'entry.update', context: { trackerId: 't', entryId: 'e' } } },
        { id: 'ctrl', component: 'Row', children: ['qty_in', 'unit_in', 'save_btn'] },
        { id: 'm_0', component: 'MetricPill', label: 'Energy', value: { '@path': '/values/kcal' }, derived: true },
        { id: 'half_btn', component: 'Button', label: '½× Half', variant: 'secondary',
          action: { name: 'entry.scale', context: { trackerId: 't', entryId: 'e', factor: 0.5 } } },
        { id: 'undo_btn', component: 'Button', label: 'Undo', variant: 'ghost',
          action: { name: 'entry.remove', context: { trackerId: 't', entryId: 'e' } } },
        { id: 'acts', component: 'Row', children: ['half_btn', 'undo_btn'] },
        { id: 'root', component: 'Card', children: ['hdr', 'ctrl', 'm_0', 'acts'] }
      ],
      dataModel: {
        title: 'Sample', qtyField: 'amount', unitField: 'unit', baseQty: amount, baseUnit: 'ml',
        derivedFields: ['kcal'], baseValues: { amount, unit: 'ml', kcal }, values: { amount, unit: 'ml', kcal }
      }
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const pageErrors: string[] = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      await page.route('**/api/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === '/api/v1/a2ui/action' && request.method() === 'POST') {
          actions.push(request.postDataJSON());
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, surface: surfaceFor(125, 80) }) });
          return;
        }
        if (url.pathname === '/api/chat/turns' || url.pathname === '/api/adaptive/private-builds') {
          const body = url.pathname.endsWith('turns') ? '{"turns":[]}' : '{"builds":[],"notifications":[]}';
          await route.fulfill({ status: 200, contentType: 'application/json', body });
          return;
        }
        if (url.pathname === '/api/chat' && request.method() === 'POST') {
          const turn = {
            reply: 'Saved on Log. Undo removes this.\n| Field | Value |\n| --- | --- |\n| amount | 250 |',
            a2ui: [surfaceFor(250, 160)]
          };
          await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(turn) });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      await page.goto(`${origin}/page-check.html`, { waitUntil: 'networkidle' });
      await send(page, 'add sample', 'Saved on Log');
      const card = page.locator('#compose-history .conversation-reply').last().locator('.a2ui-surface');
      await expect.poll(async () => card.count()).toBe(1);
      expect(await page.locator('#compose-history .conversation-reply').last().locator('.conversation-table').count()).toBe(0);
      const save = card.getByRole('button', { name: 'Save' });
      expect(await save.isHidden()).toBe(true);
      await card.getByLabel('Amount').fill('125');
      await expect.poll(async () => card.locator('.a2ui-pill-value').textContent()).toBe('80');
      expect(await save.isVisible()).toBe(true);
      await card.getByRole('button', { name: '½× Half' }).click();
      await expect.poll(() => actions.length).toBe(1);
      expect(actions[0]!.action.name).toBe('entry.scale');
      expect(actions[0]!.action.context.factor).toBe(0.5);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);
});

type Edges = {
  width: number;
  scrollWidth: number;
  bannerRight: number | null;
  undoRight: number | null;
  cardRight: number | null;
  dockRight: number | null;
};

const measure = `(() => {
  const edge = (selector) => {
    const element = document.querySelector(selector);
    if (!element) return null;
    const style = getComputedStyle(element);
    if (element.hidden || style.display === 'none') return null;
    return Math.ceil(element.getBoundingClientRect().right);
  };
  return {
    width: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    bannerRight: edge('#compose-model-banner'),
    undoRight: edge('.conversation-undo'),
    cardRight: edge('.conversation-pending'),
    dockRight: edge('.conversation-dock')
  };
})()`;
