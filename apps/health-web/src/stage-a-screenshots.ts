import { chromium } from 'playwright';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const url = readFileSync('/tmp/life-os-stage-a-url.txt', 'utf8').trim();
const directory = 'evidence/adaptive-platform/stage-a-live-orchestration/screenshots';
mkdirSync(directory, { recursive: true });

const browser = await chromium.launch();

async function signIn(username: string, password: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(url);
  await page.fill('#login-form input[name="username"]', username);
  await page.fill('#login-form input[name="password"]', password);
  await page.click('#login-form button');
  await page.waitForSelector('#studio:not([hidden])', { timeout: 30_000 });
  await page.waitForTimeout(2_000);
  return { context, page };
}

type BuildRow = { id: string; status: string; request_text: string; page_revision: string };

async function fetchBuilds(page: Awaited<ReturnType<typeof signIn>>['page']): Promise<BuildRow[]> {
  return page.evaluate(async () => {
    const response = await fetch('/api/adaptive/builds');
    const result = (await response.json()) as { requests: BuildRow[] };
    return result.requests;
  });
}

async function waitForBuild(page: Awaited<ReturnType<typeof signIn>>['page'], requestText: string, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const builds = await fetchBuilds(page);
    const match = builds.find((build) => build.request_text === requestText);
    if (match) return match;
    await page.waitForTimeout(500);
  }
  throw new Error(`build request not found: ${requestText}`);
}

async function waitForStatus(page: Awaited<ReturnType<typeof signIn>>['page'], requestText: string, status: string, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last: BuildRow | null = null;
  while (Date.now() < deadline) {
    const builds = await fetchBuilds(page);
    last = builds.find((build) => build.request_text === requestText) ?? null;
    if (last?.status === status) return last;
    await page.waitForTimeout(500);
  }
  throw new Error(`build request did not reach ${status}: ${last?.status ?? 'missing'}`);
}

const requester = await signIn('demo', 'life-os-demo');
await requester.page.screenshot({ path: `${directory}/requester-desktop.png`, fullPage: true });
await requester.page.setViewportSize({ width: 375, height: 812 });
await requester.page.waitForTimeout(800);
await requester.page.screenshot({ path: `${directory}/requester-375.png`, fullPage: true });
await requester.page.setViewportSize({ width: 1440, height: 900 });

// Submit a fresh request through the real UI form. The separate runner must
// claim and advance it without this script touching the job.
const requestText = 'Show my raw daily weigh-ins beside my seven-day weight average (browser Stage A check)';
await requester.page.fill('#build-request', requestText);
await requester.page.click('#build-form button[type="submit"]');
await requester.page.locator('#build-review:not([hidden])').waitFor({ state: 'visible' });
await requester.page.click('#confirm-build');
const submitted = await waitForBuild(requester.page, requestText);
const advanced = await waitForStatus(requester.page, requestText, 'REVIEW_READY');
await requester.page.click('#refresh-builds');
await requester.page.waitForTimeout(1_000);
const buildText = await requester.page.locator('#build-list').innerText();
await requester.page.screenshot({ path: `${directory}/requester-build-ready.png`, fullPage: true });

// Cancellation path through the UI. Submit a second request, wait for its row,
// then click that row's Cancel button.
const cancelText = 'Show my raw daily weigh-ins beside my seven-day weight average (browser cancel check)';
await requester.page.fill('#build-request', cancelText);
await requester.page.click('#build-form button[type="submit"]');
await requester.page.locator('#build-review:not([hidden])').waitFor({ state: 'visible' });
await requester.page.click('#confirm-build');
const cancelBuild = await waitForBuild(requester.page, cancelText);
const cancelRow = requester.page.locator('#build-list .build-item').filter({ hasText: cancelText });
await cancelRow.waitFor({ state: 'visible', timeout: 8_000 });
await cancelRow.getByRole('button', { name: 'Cancel' }).click();
const cancelled = await waitForStatus(requester.page, cancelText, 'CANCELLED');
const cancelStatus = await requester.page.locator('#status').innerText();
const cancelError = await requester.page.locator('#global-error').textContent();
await requester.page.screenshot({ path: `${directory}/requester-cancelled.png`, fullPage: true });
const finalBuildText = await requester.page.locator('#build-list').innerText();
await requester.context.close();

const peer = await signIn('demo-peer', 'life-os-demo-peer');
await peer.page.screenshot({ path: `${directory}/peer-desktop.png`, fullPage: true });
const peerBuildText = await peer.page.locator('#build-list').innerText();
const peerNotificationText = await peer.page.locator('#notification-list').innerText();
await peer.context.close();

await browser.close();

const evidence = {
  url,
  requester: {
    advanced: advanced.status === 'REVIEW_READY',
    submitted,
    advancedStatus: advanced.status,
    buildText,
    cancelBuild,
    cancelledStatus: cancelled.status,
    cancelStatus,
    cancelError,
    finalBuildText
  },
  peer: { buildText: peerBuildText, notificationText: peerNotificationText },
  screenshots: [
    'requester-desktop.png',
    'requester-375.png',
    'requester-build-ready.png',
    'requester-cancelled.png',
    'peer-desktop.png'
  ]
};
const json = JSON.stringify(evidence, null, 2);
writeFileSync(`${directory}/browser-evidence.json`, `${json}\n`);
process.stdout.write(`${json}\n`);
