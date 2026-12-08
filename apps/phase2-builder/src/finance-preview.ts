import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { syntheticSpendRows } from './finance-candidates.js';
import { goldenSpendConcentration } from './verifier.js';

// A visual oracle for the verified candidate contracts, using synthetic rows.
// This file is not installed into the stable dashboard or a public renderer.
const groups = goldenSpendConcentration(syntheticSpendRows);
const money = (amount: number, currency: string) => new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(amount / 100);
const cards = groups.map(group => {
  const bars = group.categories.map(category => {
    const share = group.concentrationBaseMinorUnits ? Math.max(0, category.minorUnits) / group.concentrationBaseMinorUnits : 0;
    return `<tr><th scope="row">${category.category}</th><td>${money(category.minorUnits, group.currency)}</td><td>${(share * 100).toFixed(1)}%</td><td><span class="track"><span class="fill" style="width:${(share * 100).toFixed(1)}%"></span></span></td></tr>`;
  }).join('');
  return `<section class="card" aria-label="${group.currency} spending concentration">
    <div class="card-head"><div><p class="eyebrow">${group.currency} · monthly net recorded spend</p><h2>${money(group.totalMinorUnits, group.currency)}</h2></div><span class="pill">${group.categories.length} categories</span></div>
    <div class="insight"><span>Largest positive category</span><strong>${group.topCategory ?? 'No recorded spend'}</strong><em>${group.topShare === null ? '—' : `${(group.topShare * 100).toFixed(1)}%`} of positive ${group.currency} category totals</em></div>
    <table><caption>Recorded spend by category in ${group.currency}</caption><thead><tr><th scope="col">Category</th><th scope="col">Amount</th><th scope="col">Share</th><th scope="col">Comparison</th></tr></thead><tbody>${bars}</tbody></table>
  </section>`;
}).join('');

export const financePreviewHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Life OS · Finance LEGO candidate</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f3f6f3;color:#132c28;font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif}main{max-width:1180px;margin:auto;padding:42px 28px 60px}.top{display:flex;align-items:center;justify-content:space-between;gap:16px;border-bottom:1px solid #cddbd4;padding-bottom:22px}.brand{font-size:13px;letter-spacing:.12em;font-weight:800;color:#126349}.badge{border:1px solid #b8d8c6;background:#e7f5e9;color:#126349;padding:8px 12px;border-radius:999px;font-size:12px;font-weight:700}.intro{margin:36px 0 26px}.intro h1{font-size:clamp(28px,4vw,44px);letter-spacing:-.045em;line-height:1.12;margin:0 0 10px}.intro p{color:#546b63;margin:0;line-height:1.5;max-width:660px}.grid{display:grid;grid-template-columns:2fr 1fr;gap:18px}.card{background:#fff;border:1px solid #dce6df;border-radius:22px;padding:24px;box-shadow:0 8px 30px #183e2610}.card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.eyebrow{text-transform:uppercase;letter-spacing:.1em;color:#668078;font-size:11px;font-weight:800;margin:0 0 10px}.card h2{font-size:34px;letter-spacing:-.04em;margin:0}.pill{font-size:11px;color:#175640;background:#e5f4eb;padding:8px 10px;border-radius:999px;white-space:nowrap}.insight{background:#edfaf0;border:1px solid #d4eddc;border-radius:16px;margin:22px 0;padding:16px;display:grid;gap:3px}.insight span{font-size:12px;color:#577b65}.insight strong{font-size:19px}.insight em{font-style:normal;color:#206448;font-size:13px}table{border-collapse:collapse;width:100%;font-size:13px}caption{text-align:left;font-weight:700;margin-bottom:10px}th,td{text-align:left;padding:11px 8px;border-bottom:1px solid #e7eee9}thead th{font-size:11px;color:#688076;text-transform:uppercase;letter-spacing:.07em}tbody th{font-weight:600}.track{display:block;background:#e6eee8;border-radius:99px;width:100%;height:9px;min-width:40px}.fill{display:block;height:9px;background:linear-gradient(90deg,#38a978,#0b604b);border-radius:99px}.note{color:#60766d;font-size:12px;line-height:1.5;margin-top:24px}@media(max-width:750px){main{padding:22px 14px 42px}.grid{grid-template-columns:1fr}.top{align-items:flex-start}.brand{font-size:11px}.badge{font-size:10px}.card{padding:17px}.card h2{font-size:29px}th,td{padding:9px 4px}table{font-size:11px}}
</style></head><body><main><header class="top"><div class="brand">LIFE OS / CANDIDATE LAB</div><div class="badge">SIGNED EVIDENCE · REVIEW ONLY</div></header><div class="intro"><h1>Where recorded spending concentrates</h1><p>Category totals stay in their original currency. A larger share shows concentration, not whether a purchase was good or bad.</p></div><div class="grid">${cards}</div><p class="note">Synthetic monthly category rows. No transaction import, live market feed, account balance, publication or personal activation. This visual is a candidate preview.</p></main></body></html>`;

export async function captureFinancePreview(dir: string) {
  mkdirSync(dir, { recursive: true });
  const htmlPath = resolve(dir, 'finance-concentration-preview.html');
  writeFileSync(htmlPath, financePreviewHtml);
  const browser = await chromium.launch();
  try {
    for (const [name, width, height] of [['desktop', 1440, 900], ['mobile-375', 375, 900]] as const) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      await page.goto(`file://${htmlPath}`);
      await page.screenshot({ path: resolve(dir, `finance-concentration-${name}.png`), fullPage: true });
      await page.close();
    }
  } finally { await browser.close(); }
  return { htmlPath, groups: groups.length, screenshots: ['finance-concentration-desktop.png', 'finance-concentration-mobile-375.png'] };
}

if (process.argv[1]?.endsWith('finance-preview.ts')) {
  const dir = process.argv[2] ?? 'evidence/adaptive-platform/phase-6-builder-breadth/screenshots';
  console.log(JSON.stringify(await captureFinancePreview(dir)));
}
