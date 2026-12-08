import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';

const url = readFileSync('/tmp/raw-weight-demo-url.txt', 'utf8').trim();
const directory = 'evidence/adaptive-platform/raw-weight-end-to-end/screenshots';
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

const requester = await signIn('demo', 'life-os-demo');
await requester.page.screenshot({ path: `${directory}/requester-desktop.png`, fullPage: true });
await requester.page.setViewportSize({ width: 375, height: 812 });
await requester.page.waitForTimeout(800);
await requester.page.screenshot({ path: `${directory}/requester-375.png`, fullPage: true });
const requesterNotification = await requester.page.locator('#notification-list').innerText();
const requesterBuilds = await requester.page.locator('#build-list').innerText();
await requester.page.setViewportSize({ width: 1440, height: 900 });
await requester.page.getByRole('button', { name: 'Compare current and enhanced dashboards' }).click();
await requester.page.getByRole('heading', { name: 'Raw daily weigh-ins', exact: true }).waitFor();
await requester.page.screenshot({ path: `${directory}/requester-comparison.png`, fullPage: true });

// Exercise the explicit owner opt-in in the browser.
const optIn = requester.page.getByRole('button', { name: 'Opt in to this registered LEGO' });
const optInAvailable = (await optIn.count()) > 0;
let optInStatus = 'no opt-in button';
if (optInAvailable) {
  await optIn.first().click();
  await requester.page.waitForTimeout(1500);
  optInStatus = await requester.page.locator('#status').innerText();
}
await requester.page.setViewportSize({ width: 1440, height: 900 });
await requester.page.waitForTimeout(400);
await requester.page.screenshot({ path: `${directory}/requester-opted-in.png`, fullPage: true });
await requester.context.close();

const peer = await signIn('demo-peer', 'life-os-demo-peer');
await peer.page.screenshot({ path: `${directory}/peer-desktop.png`, fullPage: true });
const peerNotification = await peer.page.locator('#notification-list').innerText();
const peerBuilds = await peer.page.locator('#build-list').innerText();
await peer.context.close();

await browser.close();

process.stdout.write(`${JSON.stringify({
  url,
  requester: { notification: requesterNotification, builds: requesterBuilds, optInAvailable, optInStatus },
  peer: { notification: peerNotification, builds: peerBuilds },
  screenshots: [
    `${directory}/requester-desktop.png`,
    `${directory}/requester-375.png`,
    `${directory}/requester-comparison.png`,
    `${directory}/requester-opted-in.png`,
    `${directory}/peer-desktop.png`
  ]
}, null, 2)}\n`);
