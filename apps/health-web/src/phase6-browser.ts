import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const url = process.argv[2];
if (!url?.startsWith('http://127.0.0.1:')) throw new Error('Pass the local --serve URL as the first argument');
const dir = 'evidence/adaptive-platform/phase-6-builder-breadth/screenshots';
mkdirSync(dir, { recursive: true });
const browser = await chromium.launch();
const evidence: Record<string, unknown> = { url, screenshots: [] };
try {
  for (const [account, password, width, filename] of [
    ['demo', 'life-os-demo', 1440, 'build-ready-desktop.png'],
    ['demo', 'life-os-demo', 375, 'build-ready-mobile-375.png'],
    ['demo-peer', 'life-os-demo-peer', 1440, 'peer-builds-empty.png']
  ] as const) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    await page.goto(url);
    await page.fill('#login-form input[name="username"]', account);
    await page.fill('#login-form input[name="password"]', password);
    await page.click('#login-form button');
    await page.locator('#studio:not([hidden])').waitFor({ state: 'visible' });
    await page.click('#refresh-builds');
    if (account === 'demo') await page.locator('#build-list').getByText('spending concentration', { exact: false }).first().waitFor({ state: 'visible', timeout: 10_000 });
    else await page.waitForTimeout(500);
    const buildText = await page.locator('#build-list').innerText();
    if (account === 'demo' && (!buildText.includes('spending concentration') || !buildText.includes('REVIEW_READY')))
      throw new Error(`finance candidate build not visible as REVIEW_READY: ${buildText.slice(0, 300)}`);
    if (account === 'demo-peer' && buildText.includes('spending concentration'))
      throw new Error('peer can see requester finance build');
    await page.screenshot({ path: `${dir}/${filename}`, fullPage: true });
    if (account === 'demo' && width === 1440) {
      await page.locator('#build-panel').screenshot({ path: `${dir}/build-ready-panel.png` });
      (evidence.screenshots as string[]).push('build-ready-panel.png');
      await page.fill('#request', 'Show spending concentration and top category share');
      await page.click('#compose');
      await page.locator('#plan-review:not([hidden])').waitFor({ state: 'visible', timeout: 15_000 });
      const gapText = await page.locator('#plan-gaps').innerText();
      const planText = await page.locator('#plan-summary').innerText();
      if (!gapText.includes('spending concentration')) throw new Error(`finance gap missing from chat: ${gapText}`);
      if (!planText.includes('ui.bar-chart@1')) throw new Error(`available Finance chart missing from immediate preview: ${planText}`);
      await page.locator('.chat-card').screenshot({ path: `${dir}/chat-finance-gap.png` });
      evidence.chatGap = gapText;
      evidence.chatPlan = planText;
      (evidence.screenshots as string[]).push('chat-finance-gap.png');
      await page.click('#confirm-plan');
      await page.locator('#dashboard').getByText('Recorded spending by category').first().waitFor({ state: 'visible', timeout: 15_000 });
      await page.locator('.preview-shell').screenshot({ path: `${dir}/available-finance-preview.png` });
      (evidence.screenshots as string[]).push('available-finance-preview.png');
    }
    evidence[`${account}-${width}`] = { financeVisible: buildText.includes('spending concentration'), reviewReady: buildText.includes('REVIEW_READY') };
    (evidence.screenshots as string[]).push(filename);
    await context.close();
  }
} finally { await browser.close(); }
writeFileSync(`${dir}/browser-evidence.json`, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence));
