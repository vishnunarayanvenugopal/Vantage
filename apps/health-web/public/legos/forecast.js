/**
 * Pure-math Goal Forecast & Exact ETA Trajectory Lego (`ui.goal-forecast@1` / `draw: "forecast"`).
 * Draws historical series, target horizon line, projected trajectory + confidence cone, and exact ETA badge.
 * Code knows shapes; data knows subjects.
 */

import { finish, node, svgNode, titled } from './dom.js';
import { emptyCopy, formatValue } from './format.js';

const EMPTY = 'Need at least two dated observations and a numeric target to project an arrival date.';

function toDayEpoch(iso) {
  const s = String(iso ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / 86400000) : null;
}

function fromDayEpoch(days) {
  return new Date(Math.round(days) * 86400000).toISOString().slice(0, 10);
}

function shortDateLabel(iso) {
  const ms = Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return String(iso);
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function olsSlope(pts) {
  if (pts.length < 2) return null;
  const t0 = pts[0].t;
  const n = pts.length;
  const span = pts[n - 1].t - t0;
  if (span <= 0) return null;
  let sumX = 0;
  let sumY = 0;
  for (const p of pts) {
    sumX += p.t - t0;
    sumY += p.v;
  }
  const mx = sumX / n;
  const my = sumY / n;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    const dx = p.t - t0 - mx;
    const dy = p.v - my;
    num += dx * dy;
    den += dx * dx;
  }
  if (den <= 1e-9) return null;
  return num / den;
}

export function drawForecast(component, rows) {
  const wrap = node('div', 'compose-forecast');
  const safe = Array.isArray(rows) ? rows.filter(r => r && typeof r === 'object') : [];
  const sample = safe[0] || {};
  const keys = Object.keys(sample);

  const xField =
    component.xField ||
    keys.find(k => /^\d{4}-\d{2}-\d{2}/.test(String(sample[k] ?? ''))) ||
    'day';
  const yField =
    component.yField ||
    component.valueField ||
    keys.find(k => k !== xField && typeof sample[k] === 'number') ||
    'value';

  const unit = component.unit ?? component.options?.unit ?? '';
  const rawTarget = component.target ?? component.options?.target ?? sample.target;
  const target = typeof rawTarget === 'number' ? rawTarget : Number(rawTarget);
  const rawHigh = component.targetHigh ?? component.options?.targetHigh ?? sample.targetHigh;
  const targetHigh = rawHigh !== undefined && rawHigh !== null && rawHigh !== '' ? Number(rawHigh) : null;
  const comparator = component.comparator ?? component.options?.comparator ?? 'at-most';

  // Aggregate by calendar day (latest row in input order or average)
  const byDay = new Map();
  for (const r of safe) {
    const dayStr = String(r[xField] ?? '').slice(0, 10);
    const t = toDayEpoch(dayStr);
    const v = Number(r[yField]);
    if (t === null || !Number.isFinite(v)) continue;
    byDay.set(dayStr, { day: dayStr, t, v });
  }

  const pts = [...byDay.values()].sort((a, b) => a.t - b.t);
  if (pts.length < 2 || !Number.isFinite(target)) {
    const msg = node('p', 'compose-empty', emptyCopy(component, EMPTY));
    wrap.append(msg);
    return finish(wrap, 'empty');
  }

  const latest = pts[pts.length - 1];
  const pts14 = pts.filter(p => p.t >= latest.t - 14);
  const pts28 = pts.filter(p => p.t >= latest.t - 28);
  const s14 = olsSlope(pts14);
  const s28 = olsSlope(pts28);
  const sAll = olsSlope(pts);

  const slopeDay =
    s14 !== null && pts14.length >= 4
      ? s28 !== null && pts28.length >= 6
        ? s14 * 0.6 + s28 * 0.4
        : s14
      : s28 ?? sAll ?? 0;

  let activeTarget = target;
  let satisfied = false;
  let direction = 'none';
  if (comparator === 'between' && targetHigh !== null && Number.isFinite(targetHigh)) {
    if (latest.v >= target && latest.v <= targetHigh) satisfied = true;
    else if (latest.v > targetHigh) {
      activeTarget = targetHigh;
      direction = 'down';
    } else {
      activeTarget = target;
      direction = 'up';
    }
  } else if (comparator === 'at-least' || (comparator !== 'at-most' && target > latest.v)) {
    if (latest.v >= target) satisfied = true;
    else direction = 'up';
  } else {
    if (latest.v <= target) satisfied = true;
    else direction = 'down';
  }

  const movingToward =
    !satisfied &&
    ((direction === 'down' && slopeDay < -1e-4) || (direction === 'up' && slopeDay > 1e-4));

  const rem = satisfied ? 0 : Math.abs(activeTarget - latest.v);
  const daysLeft = satisfied
    ? 0
    : movingToward
      ? Math.min(1460, Math.ceil(rem / Math.abs(slopeDay)))
      : null;
  const etaIso = satisfied ? latest.day : daysLeft !== null ? fromDayEpoch(latest.t + daysLeft) : null;
  const pacePerWeek = Math.round(slopeDay * 7 * 100) / 100;

  // Header summary strip
  const header = node('div', 'compose-forecast-head');
  const currentText = formatValue(Math.round(latest.v * 100) / 100, unit);
  const targetText =
    comparator === 'between' && targetHigh !== null && Number.isFinite(targetHigh)
      ? `${formatValue(target, unit)} – ${formatValue(targetHigh, unit)}`
      : `${direction === 'up' || comparator === 'at-least' ? '≥' : '≤'} ${formatValue(activeTarget, unit)}`;
  const paceSign = pacePerWeek > 0 ? '+' : '';
  const paceText = `${paceSign}${formatValue(pacePerWeek, unit)}/wk`;
  const etaBadgeText = satisfied
    ? 'Target Achieved ✓'
    : etaIso
      ? `ETA: ${shortDateLabel(etaIso)} (${daysLeft}d)`
      : 'Hold steady / adjust pace for ETA';

  const summaryLine = node(
    'p',
    'compose-note',
    `Now ${currentText}  ·  Target ${targetText}  ·  Pace ${paceText}  ·  ${etaBadgeText}`
  );
  header.append(summaryLine);
  wrap.append(header);

  // SVG Trajectory + Projection Cone
  const W = 640;
  const H = 210;
  const padL = 44;
  const padR = 24;
  const padT = 18;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const histWindow = pts.slice(-30);
  const startT = histWindow[0].t;
  const horizonDays = satisfied ? 0 : daysLeft !== null ? Math.min(180, Math.max(14, daysLeft)) : 21;
  const endT = Math.max(startT + 1, latest.t + horizonDays);

  const projEndVal = latest.v + slopeDay * horizonDays;
  const fastEndVal = latest.v + slopeDay * 1.2 * horizonDays;
  const slowEndVal = latest.v + slopeDay * 0.8 * horizonDays;

  const allVals = [
    ...histWindow.map(p => p.v),
    activeTarget,
    ...(horizonDays > 0 ? [projEndVal, fastEndVal, slowEndVal] : [])
  ];
  let minV = Math.min(...allVals);
  let maxV = Math.max(...allVals);
  if (Math.abs(maxV - minV) < 1e-6) {
    minV -= 1;
    maxV += 1;
  } else {
    const padV = (maxV - minV) * 0.12;
    minV -= padV;
    maxV += padV;
  }

  const xOf = t => padL + ((t - startT) / (endT - startT)) * plotW;
  const yOf = v => padT + (1 - (v - minV) / (maxV - minV)) * plotH;

  const svg = svgNode('svg', {
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': `Goal trajectory forecast: ${etaBadgeText}`
  });

  // Target horizontal reference line
  const ty = Math.round(yOf(activeTarget) * 10) / 10;
  svg.append(
    svgNode('line', {
      x1: String(padL),
      y1: String(ty),
      x2: String(W - padR),
      y2: String(ty),
      stroke: '#22c55e',
      'stroke-width': '1.5',
      'stroke-dasharray': '5 4',
      opacity: '0.85'
    })
  );

  // Projection confidence cone + dashed forecast line
  if (horizonDays > 0) {
    const lx = Math.round(xOf(latest.t) * 10) / 10;
    const ly = Math.round(yOf(latest.v) * 10) / 10;
    const ex = Math.round(xOf(endT) * 10) / 10;
    const eyFast = Math.round(yOf(fastEndVal) * 10) / 10;
    const eySlow = Math.round(yOf(slowEndVal) * 10) / 10;
    const eyMid = Math.round(yOf(movingToward && daysLeft <= horizonDays ? activeTarget : projEndVal) * 10) / 10;
    const exMid = Math.round(xOf(movingToward && daysLeft <= horizonDays ? latest.t + daysLeft : endT) * 10) / 10;

    svg.append(
      svgNode('polygon', {
        points: `${lx},${ly} ${ex},${eyFast} ${ex},${eySlow}`,
        fill: movingToward ? '#22c55e' : '#38bdf8',
        opacity: '0.14'
      })
    );
    svg.append(
      svgNode('line', {
        x1: String(lx),
        y1: String(ly),
        x2: String(exMid),
        y2: String(eyMid),
        stroke: movingToward ? '#22c55e' : '#f59e0b',
        'stroke-width': '2.2',
        'stroke-dasharray': '6 4'
      })
    );
    if (movingToward && daysLeft <= horizonDays) {
      svg.append(
        titled(
          svgNode('circle', {
            cx: String(exMid),
            cy: String(eyMid),
            r: '5',
            fill: '#22c55e'
          }),
          etaBadgeText
        )
      );
    }
  }

  // Historical line path
  let d = '';
  histWindow.forEach((p, idx) => {
    const px = Math.round(xOf(p.t) * 10) / 10;
    const py = Math.round(yOf(p.v) * 10) / 10;
    d += `${idx === 0 ? 'M' : ' L'} ${px} ${py}`;
  });
  svg.append(
    svgNode('path', {
      d,
      fill: 'none',
      stroke: '#38bdf8',
      'stroke-width': '2.6',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    })
  );

  // Latest marker
  svg.append(
    titled(
      svgNode('circle', {
        cx: String(Math.round(xOf(latest.t) * 10) / 10),
        cy: String(Math.round(yOf(latest.v) * 10) / 10),
        r: '4.5',
        fill: '#38bdf8'
      }),
      `${latest.day}: ${currentText}`
    )
  );

  // Minimal X-axis labels (start, today, ETA/horizon)
  const lblStart = svgNode('text', { x: String(padL), y: String(H - 8), fill: '#94a3b8', 'font-size': '11' });
  lblStart.textContent = histWindow[0].day.slice(5);
  svg.append(lblStart);

  const lblToday = svgNode('text', {
    x: String(Math.round(xOf(latest.t))),
    y: String(H - 8),
    fill: '#e2e8f0',
    'font-size': '11',
    'text-anchor': 'middle'
  });
  lblToday.textContent = 'Today';
  svg.append(lblToday);

  if (etaIso && horizonDays > 0) {
    const lblEta = svgNode('text', {
      x: String(W - padR),
      y: String(H - 8),
      fill: '#22c55e',
      'font-size': '11',
      'text-anchor': 'end'
    });
    lblEta.textContent = shortDateLabel(etaIso);
    svg.append(lblEta);
  }

  wrap.append(svg);
  return finish(wrap, 'ready');
}
