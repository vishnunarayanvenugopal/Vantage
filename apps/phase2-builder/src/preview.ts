import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { candidateVolatility, syntheticWeightSeries, type SeriesPoint } from './candidates.js';

// Synthetic candidate preview. This is not a production renderer; it is a
// deterministic visual oracle for the Phase 2 evidence package. It renders only
// the candidate's declared weight-series binding and never reads real data.

export function previewHtml(series: readonly SeriesPoint[] = syntheticWeightSeries): string {
  const observed = series.filter((point) => point.weightKg !== null).map((point) => point.weightKg as number);
  const min = Math.min(...observed);
  const max = Math.max(...observed);
  const volatility = candidateVolatility(series);
  const cells = series
    .map((point) => {
      if (point.weightKg === null) {
        return `<div class="cell missing" title="${point.date}: unobserved"><span>${point.date.slice(5)}</span><strong>—</strong></div>`;
      }
      const ratio = max === min ? 0.5 : (point.weightKg - min) / (max - min);
      const lightness = Math.round(88 - ratio * 48);
      return `<div class="cell" style="background:hsl(205 70% ${lightness}%)" title="${point.date}: ${point.weightKg} kg"><span>${point.date.slice(5)}</span><strong>${point.weightKg.toFixed(1)}</strong></div>`;
    })
    .join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Phase 2 candidate preview — weight consistency</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background: #f4f7fb; color: #13212f; }
  main { max-width: 1080px; margin: 0 auto; padding: 32px 24px 48px; }
  header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 24px; }
  h1 { font-size: 1.6rem; margin: 0; letter-spacing: -0.02em; }
  .badge { font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #0b5cab; background: #dcecff; border-radius: 999px; padding: 6px 12px; }
  .grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; margin: 16px 0 24px; }
  .cell { border-radius: 12px; padding: 12px 8px; min-height: 92px; display: flex; flex-direction: column; justify-content: space-between; color: #10212f; border: 1px solid rgba(16,33,47,0.12); }
  .cell span { font-size: 0.72rem; opacity: 0.8; }
  .cell strong { font-size: 1.1rem; }
  .missing { background: repeating-linear-gradient(135deg, #eef2f7 0 8px, #e2e8f0 8px 16px); color: #5b6b7c; }
  .kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
  .kpi { background: #fff; border: 1px solid #dbe4ee; border-radius: 14px; padding: 16px; }
  .kpi p { margin: 0 0 6px; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.06em; color: #5b6b7c; }
  .kpi strong { font-size: 1.5rem; }
  .note { margin-top: 24px; font-size: 0.82rem; color: #5b6b7c; }
  @media (max-width: 620px) {
    main { padding: 20px 14px 32px; }
    .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .kpis { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<main>
  <header>
    <h1>Seven-day weight consistency</h1>
    <span class="badge">candidate preview · synthetic</span>
  </header>
  <section aria-label="Calendar heatmap of observed weight by local day" class="grid">${cells}</section>
  <section class="kpis" aria-label="Weight summary">
    <div class="kpi"><p>Observed volatility</p><strong>${volatility.volatilityKg?.toFixed(2) ?? '—'} kg</strong></div>
    <div class="kpi"><p>Observed days</p><strong>${volatility.observedDays} / ${series.length}</strong></div>
    <div class="kpi"><p>Missing days</p><strong>${series.filter((point) => point.weightKg === null).length}</strong></div>
  </section>
  <p class="note">Missing days remain unobserved and are never treated as zero. The candidate is not registered or active.</p>
</main>
</body>
</html>`;
}

export async function capturePreviewScreenshots(outDir: string): Promise<{ desktop: string; mobile: string }> {
  mkdirSync(outDir, { recursive: true });
  const html = previewHtml();
  const browser = await chromium.launch();
  try {
    const desktop = join(outDir, 'candidate-preview-desktop.png');
    const mobile = join(outDir, 'candidate-preview-375.png');
    const desktopPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await desktopPage.setContent(html);
    await desktopPage.screenshot({ path: desktop, fullPage: true });
    await desktopPage.close();
    const mobilePage = await browser.newPage({ viewport: { width: 375, height: 900 }, deviceScaleFactor: 1 });
    await mobilePage.setContent(html);
    await mobilePage.screenshot({ path: mobile, fullPage: true });
    await mobilePage.close();
    return { desktop, mobile };
  } finally {
    await browser.close();
  }
}
