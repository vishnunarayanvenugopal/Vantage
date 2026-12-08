import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const url = process.env.LIFE_OS_PERSONAL_DEMO_URL ?? 'http://127.0.0.1:4183/personal-dashboard';
const username = process.env.LIFE_OS_PERSONAL_DEMO_USER ?? 'owner';
const password = process.env.LIFE_OS_PERSONAL_DEMO_PASSWORD ?? 'personal-demo-pass';
const directory = process.env.LIFE_OS_PERSONAL_SCREENSHOT_DIR ?? 'output/playwright/personal-adaptive';
mkdirSync(directory, { recursive: true });

const browser = await chromium.launch();
const results: Record<string, unknown> = { url, screenshots: [] as string[] };
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(new URL(url).origin);
  await page.waitForSelector('#login-form', { timeout: 30_000 });
  await page.fill('#login-form input[name="username"]', username);
  await page.fill('#login-form input[name="password"]', password);
  await page.click('#login-form button');
  await page.waitForSelector('#journal:not([hidden])', { timeout: 30_000 });
  await page.waitForTimeout(1_000);

  await page.waitForSelector('#page-compose:not([hidden])', { timeout: 10_000 });
  const send = async (text: string) => {
    await page.fill('#compose-request', text);
    await page.click('#compose-form button[type="submit"]');
  };
  await page.fill('#compose-request', 'Show my weekly weight trend and last month spending by category');
  await page.click('#compose-form button[type="submit"]');
  await page.waitForSelector('#compose-preview:not([hidden])', { timeout: 120_000 });
  await page.waitForFunction(() => document.querySelectorAll('#compose-grid .compose-card').length > 0, { timeout: 30_000 });
  await page.waitForTimeout(800);
  results.composeStatus = await page.locator('#compose-status').innerText();
  results.composeMeta = await page.locator('#compose-meta').innerText();
  results.composeCards = await page.locator('#compose-grid .compose-card').count();
  results.composeTitle = await page.locator('#compose-title').innerText();
  await page.screenshot({ path: `${directory}/compose-desktop.png`, fullPage: true });
  (results.screenshots as string[]).push('compose-desktop.png');

  await send('Save this view');
  await page.locator('#compose-history').getByText('What would you like to call this view?').waitFor();
  await send('Weekly review');
  await page.locator('#compose-history').getByText(/Saved “Weekly review”/).waitFor();
  results.saveStatus = await page.locator('#compose-status').innerText();
  await send('List saved views');
  results.savedDrafts = await page.locator('#compose-history').getByText(/Your saved views are .*Weekly review/).innerText({ timeout: 15_000 });
  await page.screenshot({ path: `${directory}/compose-saved-desktop.png`, fullPage: true });
  (results.screenshots as string[]).push('compose-saved-desktop.png');

  await send('Use Weekly review as my dashboard');
  await page.locator('#compose-history').getByText(/as your standard dashboard/).waitFor();
  await send('Open standard dashboard');
  await page.waitForSelector('#active-personal-view:not([hidden])', { timeout: 15_000 });
  results.activeTitle = await page.locator('#active-personal-title').innerText();
  results.activeCards = await page.locator('#active-personal-grid .compose-card').count();
  await page.screenshot({ path: `${directory}/active-dashboard-desktop.png`, fullPage: true });
  (results.screenshots as string[]).push('active-dashboard-desktop.png');
  await page.click('#active-personal-standard');
  await page.waitForSelector('#standard-dashboard-overview:not([hidden])', { timeout: 15_000 });
  results.standardRestored = await page.locator('#active-personal-view').isHidden();
  await page.click('a[data-page="compose"]');

  const additivePlan = page.waitForResponse(response => response.url().endsWith('/api/adaptive/plan'), { timeout: 120_000 });
  await send('Add a weight trend to this dashboard');
  await additivePlan;
  await page.locator('#compose-history li').last().filter({ hasText: /on the canvas/ }).waitFor({ timeout: 30_000 });
  results.additiveCards = await page.locator('#compose-grid .compose-card').count();
  results.additiveTitle = await page.locator('#compose-title').innerText();
  await page.screenshot({ path: `${directory}/compose-additive-desktop.png`, fullPage: true });
  (results.screenshots as string[]).push('compose-additive-desktop.png');

  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${directory}/compose-375.png`, fullPage: true });
  (results.screenshots as string[]).push('compose-375.png');

  await context.close();
  results.status = 'PASS';
} catch (error) {
  results.status = 'FAIL';
  results.error = String(error);
} finally {
  await browser.close();
  writeFileSync(`${directory}/results.json`, JSON.stringify(results, null, 2) + '\n');
  process.stdout.write(JSON.stringify(results, null, 2) + '\n');
}
if (results.status !== 'PASS') process.exitCode = 1;
