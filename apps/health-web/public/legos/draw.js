/** Chooses a picture and returns its contents, or null when this folder does not know it. */

import { mountChartFollow } from './chart-follow.js';
import { node } from './dom.js';
import { drawBars } from './bars.js';
import { drawCalendar } from './calendar.js';
import { drawColumns } from './columns.js';
import { drawDots } from './dots.js';
import { drawTrend } from './line.js';
import { drawNumber } from './number.js';
import { drawProgress, drawRing } from './progress.js';
import { drawScatter } from './scatter.js';
import { drawTable } from './table.js';
import { drawCallout, drawDivider, drawEmpty, drawSentence, drawTags } from './words.js';
import { drawCountdown, drawHero, drawPair, drawRange, drawStatRow, drawStreak, drawTop } from './numbers.js';
import { drawBullet, drawChecklist, drawGauge, drawPace, drawRings, drawSteps, drawWaffle } from './progress-extra.js';
import { drawDonut, drawFunnel, drawSankey, drawSegmented, drawSunburst, drawTreemap } from './share.js';
import { drawYearGrid } from './year-grid.js';
import { drawCards, drawKeyValue, drawList } from './rows.js';
import { drawSection, drawSplit, drawStrip, drawTabs } from './layout.js';
import { drawAsks, drawChoice, drawQuickAdd, drawRating, drawSlider, drawStepper, drawTimer, drawToggle } from './input.js';
import { drawBand, drawBump, drawCandle, drawCombo, drawDumbbell, drawLollipop, drawSlope } from './trends-extra.js';
import { drawDiverging, drawPareto, drawRadar, drawRadialBars, drawWaterfall } from './compare.js';
import { drawBox, drawDotStrip, drawHistogram } from './spread.js';
import { drawDayClock, drawGantt, drawHeatGrid, drawPivot, drawTimeline, drawWeekHours } from './grid.js';
import { drawRoute } from './map.js';
import { drawBeforeAfter } from './media.js';
import { drawRegions } from './regions.js';
import { drawMatrix } from './matrix.js';
import { drawFocusNow } from './focus-now.js';
import { drawForecast } from './forecast.js';

const pictures = new Set([
  'line', 'area', 'bars', 'columns', 'sparkline', 'number', 'table', 'calendar', 'dots', 'scatter', 'progress',
  'callout', 'sentence', 'tags', 'divider', 'empty',
  'hero', 'pair', 'stat-row', 'range', 'top', 'countdown', 'streak',
  'rings', 'gauge', 'bullet', 'pace', 'steps', 'checklist', 'waffle',
  'donut', 'segmented',
  'year-grid',
  'list', 'cards', 'key-value',
  'section',
  'quick-add', 'asks',
  'combo', 'band', 'slope', 'diverging', 'lollipop', 'dumbbell', 'waterfall', 'radar', 'treemap', 'funnel',
  'histogram', 'box', 'heat-grid', 'week-hours', 'timeline', 'pivot',
  'tabs', 'split', 'strip',
  'stepper', 'slider', 'toggle', 'rating', 'choice', 'timer',
  'bump', 'candle', 'pareto', 'radial-bars', 'sunburst', 'sankey',
  'day-clock', 'gantt', 'route', 'before-after', 'dot-strip', 'regions', 'matrix', 'focus-now', 'forecast'
]);

const layout = new Set(['section', 'tabs', 'split', 'strip']);

const byLego = {
  'ui.line-chart@1': 'line',
  'ui.week-line@1': 'line',
  'ui.area@1': 'area',
  'ui.scatter@1': 'scatter',
  'ui.bar-chart@1': 'bars',
  'ui.share-bars@1': 'bars',
  'ui.stacked-bar@1': 'bars',
  'ui.ranked-bars@1': 'bars',
  'ui.kpi@1': 'number',
  'ui.latest@1': 'number',
  'ui.total@1': 'number',
  'ui.count@1': 'number',
  'ui.table@1': 'table',
  'ui.list@1': 'table',
  'ui.calendar@1': 'calendar',
  'ui.heatmap@1': 'calendar',
  'ui.dots@1': 'dots',
  'ui.ring@1': 'ring',
  'ui.donut@1': 'ring',
  'ui.callout-info@1': 'callout',
  'ui.callout-good@1': 'callout',
  'ui.callout-warn@1': 'callout',
  'ui.callout-danger@1': 'callout',
  'ui.tip@1': 'callout',
  'ui.quote@1': 'callout',
  'ui.missing-note@1': 'callout',
  'ui.insight@1': 'sentence',
  'ui.insight-small@1': 'sentence',
  'ui.insight-average@1': 'sentence',
  'ui.food-insight@1': 'sentence',
  'ui.spend-insight@1': 'sentence',
  'ui.weight-insight@1': 'sentence',
  'ui.tags@1': 'tags',
  'ui.tag-counts@1': 'tags',
  'ui.divider@1': 'divider',
  'ui.empty-state@1': 'empty',
  'ui.big-number@1': 'hero',
  'ui.hero-trend@1': 'hero',
  'ui.weight-hero@1': 'hero',
  'ui.pair@1': 'pair',
  'ui.pair-change@1': 'pair',
  'ui.weight-change@1': 'pair',
  'ui.holdings-total@1': 'pair',
  'ui.stat-row@1': 'stat-row',
  'ui.stat-row-average@1': 'stat-row',
  'ui.food-macro-row@1': 'stat-row',
  'ui.range@1': 'range',
  'ui.weight-range@1': 'range',
  'ui.tracker-range@1': 'range',
  'ui.top-item@1': 'top',
  'ui.bottom-item@1': 'top',
  'ui.spend-top-category@1': 'top',
  'ui.countdown@1': 'countdown',
  'ui.remaining@1': 'countdown',
  'ui.food-energy-left@1': 'countdown',
  'ui.budget-left@1': 'countdown',
  'ui.streak@1': 'streak',
  'ui.streak-week@1': 'streak',
  'ui.food-logging-streak@1': 'streak',
  'ui.weight-streak@1': 'streak',
  'ui.tracker-streak@1': 'streak',
  'ui.rings@1': 'rings',
  'ui.food-goal-rings@1': 'rings',
  'ui.trackers-rings@1': 'rings',
  'ui.gauge@1': 'gauge',
  'ui.gauge-zones@1': 'gauge',
  'ui.money-saved-rate@1': 'gauge',
  'ui.bullet@1': 'bullet',
  'ui.bullet-zones@1': 'bullet',
  'ui.bullet-list@1': 'bullet',
  'ui.food-energy-budget@1': 'bullet',
  'ui.weight-goal-bar@1': 'bullet',
  'ui.budget-bars@1': 'bullet',
  'ui.pace@1': 'pace',
  'ui.tracker-pace@1': 'pace',
  'ui.budget-pace@1': 'pace',
  'ui.milestones@1': 'steps',
  'ui.checklist@1': 'checklist',
  'ui.trackers-checklist@1': 'checklist',
  'ui.career-next@1': 'checklist',
  'ui.waffle@1': 'waffle',
  'ui.icon-count@1': 'waffle',
  'ui.waffle-share@1': 'waffle',
  'ui.tracker-icon-count@1': 'waffle',
  'ui.share-donut@1': 'donut',
  'ui.pie@1': 'donut',
  'ui.donut-top@1': 'donut',
  'ui.donut-money@1': 'donut',
  'ui.donut-compact@1': 'donut',
  'ui.food-macro-donut@1': 'donut',
  'ui.spend-donut@1': 'donut',
  'ui.holdings-split@1': 'donut',
  'ui.chat-outcomes@1': 'donut',
  'ui.segmented-bar@1': 'segmented',
  'ui.segmented-compact@1': 'segmented',
  'ui.food-macro-bar@1': 'segmented',
  'ui.spend-bar@1': 'segmented',
  'ui.career-status-bar@1': 'segmented',
  'ui.year-grid@1': 'year-grid',
  'ui.year-grid-done@1': 'year-grid',
  'ui.food-energy-year@1': 'year-grid',
  'ui.weight-year@1': 'year-grid',
  'ui.tracker-year@1': 'year-grid',
  'ui.career-effort-year@1': 'year-grid',
  'ui.week-hours@1': 'week-hours',
  'ui.food-hours@1': 'week-hours',
  'ui.chat-hours@1': 'week-hours',
  'ui.timeline@1': 'timeline',
  'ui.timeline-vertical@1': 'timeline',
  'ui.timeline-grouped@1': 'timeline',
  'ui.food-day-timeline@1': 'timeline',
  'ui.tracker-day-timeline@1': 'timeline',
  'ui.career-timeline@1': 'timeline',
  'ui.ranked-list@1': 'list',
  'ui.value-list@1': 'list',
  'ui.icon-list@1': 'list',
  'ui.photo-list@1': 'list',
  'ui.time-list@1': 'list',
  'ui.food-today-list@1': 'list',
  'ui.food-frequent@1': 'list',
  'ui.transactions-payees@1': 'list',
  'ui.transactions-largest@1': 'list',
  'ui.records-list@1': 'list',
  'ui.chat-learnings@1': 'list',
  'ui.cards@1': 'cards',
  'ui.cards-wide@1': 'cards',
  'ui.cards-small@1': 'cards',
  'ui.food-stored-cards@1': 'cards',
  'ui.career-cards@1': 'cards',
  'ui.records-cards@1': 'cards',
  'ui.key-value@1': 'key-value',
  'ui.section@1': 'section',
  'ui.section-folded@1': 'section',
  'ui.tile-grid@1': 'section',
  'ui.tabs@1': 'tabs',
  'ui.split@1': 'split',
  'ui.split-wide@1': 'split',
  'ui.tile-strip@1': 'strip',
  'ui.quick-add@1': 'quick-add',
  'ui.quick-add-money@1': 'quick-add',
  'ui.tracker-quick-add@1': 'quick-add',
  'ui.asks@1': 'asks',
  'ui.food-quick-add@1': 'asks',
  'ui.stepper@1': 'stepper',
  'ui.stepper-fine@1': 'stepper',
  'ui.weight-quick-log@1': 'stepper',
  'ui.tracker-stepper@1': 'stepper',
  'ui.slider@1': 'slider',
  'ui.check-in@1': 'toggle',
  'ui.tracker-check-in@1': 'toggle',
  'ui.rating-stars@1': 'rating',
  'ui.rating-faces@1': 'rating',
  'ui.rating-ten@1': 'rating',
  'ui.tracker-rating@1': 'rating',
  'ui.choice@1': 'choice',
  'ui.timer@1': 'timer',
  'ui.tracker-timer@1': 'timer',
  'ui.combo@1': 'combo',
  'ui.food-energy-weight@1': 'combo',
  'ui.band@1': 'band',
  'ui.weight-week-band@1': 'band',
  'ui.slope@1': 'slope',
  'ui.spend-slope@1': 'slope',
  'ui.diverging@1': 'diverging',
  'ui.over-under@1': 'diverging',
  'ui.two-sided@1': 'diverging',
  'ui.money-in-out@1': 'diverging',
  'ui.budget-over-under@1': 'diverging',
  'ui.holdings-gain@1': 'diverging',
  'ui.lollipop@1': 'lollipop',
  'ui.dot-plot@1': 'lollipop',
  'ui.dumbbell@1': 'dumbbell',
  'ui.holdings-invested-value@1': 'dumbbell',
  'ui.waterfall@1': 'waterfall',
  'ui.money-waterfall@1': 'waterfall',
  'ui.radar@1': 'radar',
  'ui.radar-compare@1': 'radar',
  'ui.trackers-radar@1': 'radar',
  'ui.career-balance@1': 'radar',
  'ui.treemap@1': 'treemap',
  'ui.treemap-nested@1': 'treemap',
  'ui.food-energy-treemap@1': 'treemap',
  'ui.spend-treemap@1': 'treemap',
  'ui.holdings-buckets@1': 'treemap',
  'ui.funnel@1': 'funnel',
  'ui.career-pipeline@1': 'funnel',
  'ui.histogram@1': 'histogram',
  'ui.histogram-average@1': 'histogram',
  'ui.histogram-fine@1': 'histogram',
  'ui.food-energy-spread@1': 'histogram',
  'ui.tracker-spread@1': 'histogram',
  'ui.transactions-spread@1': 'histogram',
  'ui.chat-reply-spread@1': 'histogram',
  'ui.box@1': 'box',
  'ui.box-groups@1': 'box',
  'ui.heat-grid@1': 'heat-grid',
  'ui.heat-grid-values@1': 'heat-grid',
  'ui.trackers-grid@1': 'heat-grid',
  'ui.pivot@1': 'pivot',
  'ui.pivot-heat@1': 'pivot',
  'ui.bump@1': 'bump',
  'ui.candles@1': 'candle',
  'ui.pareto@1': 'pareto',
  'ui.spend-pareto@1': 'pareto',
  'ui.radial-bars@1': 'radial-bars',
  'ui.sunburst@1': 'sunburst',
  'ui.flow@1': 'sankey',
  'ui.money-flow@1': 'sankey',
  'ui.day-clock@1': 'day-clock',
  'ui.food-meal-clock@1': 'day-clock',
  'ui.gantt@1': 'gantt',
  'ui.route@1': 'route',
  'ui.before-after@1': 'before-after',
  'ui.dot-strip@1': 'dot-strip',
  'ui.region-map@1': 'regions',
  'ui.matrix@1': 'matrix',
  'ui.focus-now@1': 'focus-now',
  'ui.goal-forecast@1': 'forecast'
};

export function pictureOf(component) {
  if (!component || typeof component !== 'object') return null;
  const draw = component.draw;
  const lego = component.lego;
  if (draw === 'recipe' || draw === 'goal' || draw === 'text' || draw === 'form' || draw === 'places' || draw === 'photos') return null;
  if (lego === 'ui.goal@1') return null;
  if (lego === 'ui.raw-weight-line-chart@1') return 'raw-line';
  if (lego === 'ui.progress@1') return draw === 'ring' ? 'ring' : 'progress';
  if (draw === 'ring' || lego === 'ui.ring@1' || lego === 'ui.donut@1') return 'ring';
  if (typeof draw === 'string' && pictures.has(draw)) return draw;
  return byLego[lego] ?? null;
}

function rawObservedSpec(component, rows) {
  const sample = rows.find(row => row && typeof row === 'object') || {};
  const keys = Object.keys(sample);
  const xField = component.xField
    || keys.find(key => /^\d{4}-\d{2}-\d{2}/.test(String(sample[key] ?? '')))
    || 'localDate';
  const yField = component.yField
    || keys.find(key => key !== xField && key !== 'observed' && typeof sample[key] === 'number')
    || 'value';
  const masked = rows.map(row => {
    if (!row || typeof row !== 'object') return { [xField]: '', [yField]: null };
    return row.observed === false ? { ...row, [yField]: null } : { ...row };
  });
  return { component: { ...component, xField, yField, draw: 'line' }, rows: masked };
}

export function drawLego(component, rows, meta = {}) {
  if (meta?.loading === true) {
    const note = node('p', 'compose-note', 'Loading…');
    note.dataset.state = 'loading';
    return note;
  }
  const picture = pictureOf(component);
  if (!picture) return null;
  if (layout.has(picture) && (meta?.depth ?? 0) >= 2) return null;
  const safe = Array.isArray(rows) ? rows : [];
  if (picture === 'raw-line') {
    const resolved = rawObservedSpec(component, safe);
    return drawTrend(resolved.component, resolved.rows, 'line', meta);
  }
  if (picture === 'line' || picture === 'area') {
    const drawn = drawTrend(component, safe, picture, meta);
    mountChartFollow(drawn, meta);
    return drawn;
  }
  if (picture === 'sparkline') return drawTrend(component, safe, 'spark', meta);
  if (picture === 'bars') {
    const drawn = drawBars(component, safe, meta);
    mountChartFollow(drawn, meta);
    return drawn;
  }
  if (picture === 'columns') return drawColumns(component, safe, meta);
  if (picture === 'number') return drawNumber(component, safe);
  if (picture === 'table') return drawTable(component, safe);
  if (picture === 'progress') return drawProgress(component, safe);
  if (picture === 'ring') return drawRing(component, safe);
  if (picture === 'calendar') return drawCalendar(component, safe);
  if (picture === 'dots') return drawDots(component, safe);
  if (picture === 'scatter') return drawScatter(component, safe);
  if (picture === 'callout') return drawCallout(component, safe);
  if (picture === 'sentence') return drawSentence(component, safe);
  if (picture === 'tags') return drawTags(component, safe);
  if (picture === 'divider') return drawDivider(component);
  if (picture === 'empty') return drawEmpty(component);
  if (picture === 'hero') return drawHero(component, safe);
  if (picture === 'pair') return drawPair(component, safe);
  if (picture === 'stat-row') return drawStatRow(component, safe);
  if (picture === 'range') return drawRange(component, safe);
  if (picture === 'top') return drawTop(component, safe);
  if (picture === 'countdown') return drawCountdown(component, safe);
  if (picture === 'streak') return drawStreak(component, safe);
  if (picture === 'rings') return drawRings(component, safe);
  if (picture === 'gauge') return drawGauge(component, safe);
  if (picture === 'bullet') return drawBullet(component, safe);
  if (picture === 'pace') return drawPace(component, safe);
  if (picture === 'steps') return drawSteps(component, safe);
  if (picture === 'checklist') return drawChecklist(component, safe);
  if (picture === 'waffle') return drawWaffle(component, safe);
  if (picture === 'donut') return drawDonut(component, safe, meta);
  if (picture === 'segmented') return drawSegmented(component, safe);
  if (picture === 'treemap') return drawTreemap(component, safe);
  if (picture === 'funnel') return drawFunnel(component, safe);
  if (picture === 'year-grid') return drawYearGrid(component, safe);
  if (picture === 'list') return drawList(component, safe);
  if (picture === 'cards') return drawCards(component, safe);
  if (picture === 'key-value') return drawKeyValue(component, safe);
  if (picture === 'section') return drawSection(component, safe, drawLego, meta);
  if (picture === 'tabs') return drawTabs(component, safe, drawLego, meta);
  if (picture === 'split') return drawSplit(component, safe, drawLego, meta);
  if (picture === 'strip') return drawStrip(component, safe, drawLego, meta);
  if (picture === 'quick-add') return drawQuickAdd(component, safe);
  if (picture === 'asks') return drawAsks(component);
  if (picture === 'stepper') return drawStepper(component, safe);
  if (picture === 'slider') return drawSlider(component);
  if (picture === 'toggle') return drawToggle(component);
  if (picture === 'rating') return drawRating(component);
  if (picture === 'choice') return drawChoice(component, safe);
  if (picture === 'timer') return drawTimer(component);
  if (picture === 'combo') return drawCombo(component, safe);
  if (picture === 'band') return drawBand(component, safe);
  if (picture === 'slope') return drawSlope(component, safe);
  if (picture === 'diverging') return drawDiverging(component, safe);
  if (picture === 'lollipop') return drawLollipop(component, safe);
  if (picture === 'dumbbell') return drawDumbbell(component, safe);
  if (picture === 'waterfall') return drawWaterfall(component, safe);
  if (picture === 'radar') return drawRadar(component, safe);
  if (picture === 'histogram') return drawHistogram(component, safe);
  if (picture === 'box') return drawBox(component, safe);
  if (picture === 'heat-grid') return drawHeatGrid(component, safe);
  if (picture === 'week-hours') return drawWeekHours(component, safe);
  if (picture === 'timeline') return drawTimeline(component, safe);
  if (picture === 'pivot') return drawPivot(component, safe);
  if (picture === 'bump') return drawBump(component, safe);
  if (picture === 'candle') return drawCandle(component, safe);
  if (picture === 'pareto') return drawPareto(component, safe);
  if (picture === 'radial-bars') return drawRadialBars(component, safe);
  if (picture === 'sunburst') return drawSunburst(component, safe);
  if (picture === 'sankey') return drawSankey(component, safe);
  if (picture === 'day-clock') return drawDayClock(component, safe);
  if (picture === 'gantt') return drawGantt(component, safe);
  if (picture === 'route') return drawRoute(component, safe);
  if (picture === 'before-after') return drawBeforeAfter(component);
  if (picture === 'dot-strip') return drawDotStrip(component, safe);
  if (picture === 'regions') return drawRegions(component, safe);
  if (picture === 'matrix') return drawMatrix(component, safe);
  if (picture === 'focus-now') return drawFocusNow(component, safe);
  if (picture === 'forecast') return drawForecast(component, safe);
  return null;
}
