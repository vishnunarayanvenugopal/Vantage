// Set LIFE_OS_RECOVERY_DEMO_ORIGIN to the URL printed by a fresh disposable demo.
/* global document */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { URL, URLSearchParams } from 'node:url';
import { chromium } from 'playwright';

const origin = process.env.LIFE_OS_RECOVERY_DEMO_ORIGIN;
assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:[0-9]+$/);
assert.notEqual(new URL(origin).port, '4180', 'Use the disposable demo');
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  assert.equal((await context.request.post(origin + '/api/login', {
    headers: { origin }, data: { username: 'owner', password: 'personal-demo-pass' }
  })).status(), 200);
  const page = await context.newPage();
  await page.goto(origin + '/personal-dashboard#compose');
  const stage = page.locator('#compose-stage');
  const canvas = () => page.evaluate(() => ({
    title: document.querySelector('#compose-title').textContent,
    meta: document.querySelector('#compose-meta').textContent,
    cards: document.querySelector('#compose-grid').innerHTML,
    range: document.querySelector('#compose-controls [aria-pressed="true"]')?.textContent,
  }));
  async function send(text) {
    const history = page.locator('#compose-history > li');
    const count = await history.count();
    await page.locator('#compose-request').fill(text);
    await page.locator('#compose-request').press('Enter');
    await history.nth(count + 1).waitFor({ state: 'attached' });
    return history.last().textContent();
  }
  const failData = route => route.fulfill({ status: 503, json: { error: 'Synthetic journal outage' } });
  const phrase = 'Build a weight and energy dashboard for the last seven days';
  await page.route('**/api/adaptive/data', failData);
  await send(phrase);
  assert.equal(await stage.textContent(), 'Preview unavailable');
  assert.equal(await page.locator('#compose-empty').isVisible(), true);
  assert.equal(await page.locator('#compose-preview').isVisible(), false);
  assert.equal(await page.locator('#compose-grid > *').count(), 0);
  console.log('PASS first load failure clears skeletons and restores the empty canvas');

  await page.unroute('**/api/adaptive/data', failData);
  await send(phrase);
  assert.equal(await stage.textContent(), 'Preview ready');
  const previous = await canvas();
  assert.equal(previous.range, '7 days');
  await page.route('**/api/adaptive/data', failData);
  await send('Show my weight as a table for the last thirty days');
  assert.equal(await stage.textContent(), 'Previous view kept');
  assert.deepEqual(await canvas(), previous);
  await page.locator('#compose-controls [data-range="14"]').click();
  await page.waitForFunction(() => document.querySelector('#compose-control-note').textContent === 'Synthetic journal outage');
  assert.deepEqual(await canvas(), previous);
  console.log('PASS failed replacement and range loads preserve cards, title, and active range');
  const directory = 'output/playwright/compose-recovery';
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: directory + '/previous-view-kept.png' });

  await page.unroute('**/api/adaptive/data', failData);
  assert.match(await send('Save this view as Recovery check'), /Saved/);
  const views = await (await context.request.get(origin + '/api/adaptive/views?detail=pageSpec')).json();
  const saved = views.views.find(view => view.name === 'Recovery check');
  assert.equal(saved.pageSpec.title, previous.title);
  assert.ok(saved.pageSpec.queries.some(query => query.params.days === 7));
  console.log('PASS save renews the invalidated token for the visible seven-day view');
  await page.locator('#compose-controls [data-range="14"]').click();
  await page.waitForFunction(() => document.querySelector('[data-range="14"]').getAttribute('aria-pressed') === 'true');
  console.log('PASS retry loads the fourteen-day view');

  const requests = [];
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  assert.match(await send('I want to log my weight today is it already logged or what'), /recorded weight is .* kg/);
  assert.match(await send('i could see today weight already logged so why you dont know tell me todays weight'), /recorded weight is .* kg/);
  assert.ok(requests.includes('/api/personal/weight-history'));
  assert.ok(!requests.some(path => ['/api/adaptive/plan', '/api/adaptive/chat', '/api/weight'].includes(path)));
  assert.equal(await page.locator('#entry-dialog').isVisible(), false);
  console.log('PASS both reported weight questions use journal reads without a model or write');

  await send('clear the canvas');
  requests.length = 0;
  assert.match(await send('i need more graphs'), /What should the graphs show/);
  assert.ok(!requests.includes('/api/adaptive/chat'));
  await send('show last 7 day weight charts');
  assert.equal(await stage.textContent(), 'Preview ready');
  const cards = page.locator('#compose-grid > *');
  const before = await cards.count();
  requests.length = 0;
  assert.match(await send('i need more graphs'), /added a weigh-in coverage chart/);
  const coverage = page.locator('[data-component="weight-weigh-in-coverage"]');
  assert.equal(await cards.count(), before + 1);
  assert.equal(await coverage.locator('.compose-trend-point').count(), 7);
  assert.ok(requests.includes('/api/adaptive/replan'));
  assert.ok(!requests.some(path => ['/api/adaptive/chat', '/api/adaptive/plan', '/api/weight'].includes(path)));
  assert.match(await send('show me more charts'), /What else would you like to compare/);
  assert.equal(await cards.count(), before + 1);
  await page.screenshot({ path: directory + '/follow-up-coverage.png' });
  console.log('PASS contextual chart follow-ups clarify when blank, add coverage in context, and avoid duplicate charts');

  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  const yesterdayValue = new Date(today + 'T00:00:00Z');
  yesterdayValue.setUTCDate(yesterdayValue.getUTCDate() - 1);
  const yesterday = yesterdayValue.toISOString().slice(0, 10);
  const weights = async () => (await (await context.request.get(origin + '/api/personal/weight-history?' +
    new URLSearchParams({ date: today, zone: 'Asia/Kolkata' }))).json()).entries;
  const meals = async date => (await (await context.request.get(origin + '/api/day?' +
    new URLSearchParams({ date, zone: 'Asia/Kolkata' }))).json()).meals;

  const weightBefore = (await weights()).length;
  assert.match(await send('log my weight today'), /What was your weight today/);
  assert.match(await send('82.4'), /going to save 82.4 kg.*today/);
  assert.equal(await page.locator('#entry-dialog').isVisible(), false);
  await page.screenshot({ path: directory + '/chat-weight-confirmation.png' });
  assert.match(await send('no'), /cancelled.*Nothing was saved/);
  assert.equal((await weights()).length, weightBefore);
  assert.match(await send('log my weight today as 82.4 kg'), /going to save 82.4 kg.*today/);
  assert.match(await send('actually yesterday'), /going to save 82.4 kg.*yesterday/);
  assert.match(await send('yes'), /Saved 82.4 kg.*yesterday/);
  const weightAfter = await weights();
  assert.equal(weightAfter.length, weightBefore + 1);
  assert.ok(weightAfter.some(entry => entry.localDate === yesterday && entry.weightKg === 82.4));
  assert.equal(await page.locator('#entry-dialog').isVisible(), false);
  console.log('PASS weight logging asks in chat, cancels with zero writes, accepts correction, and saves once after yes');

  const foodBefore = (await meals(today)).length;
  assert.match(await send('I had chicken today'), /How much chicken/);
  assert.match(await send('150 g'), /raw or cooked/);
  assert.match(await send('raw'), /going to save 150 g raw chicken/);
  assert.equal(await page.locator('#entry-dialog').isVisible(), false);
  await page.screenshot({ path: directory + '/chat-food-confirmation.png' });
  assert.match(await send('yes'), /Saved 150 g raw chicken/);
  const foodAfter = await meals(today);
  assert.equal(foodAfter.length, foodBefore + 1);
  assert.ok(foodAfter.some(entry => entry.snapshot.reference.name === 'chicken' &&
    entry.snapshot.quantity.amount === 150 && entry.snapshot.quantity.preparation === 'raw'));
  assert.match(await send('yes'), /not sure|what|help|records/i);
  assert.equal((await meals(today)).length, foodBefore + 1);
  console.log('PASS food logging collects amount and preparation in chat, shows no modal, and requires one explicit confirmation');
} finally {
  await browser.close();
}
