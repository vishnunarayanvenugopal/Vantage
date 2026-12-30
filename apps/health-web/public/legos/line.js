/** Line and area charts, also the axis-free sparkline. */

import { finish, node, svgNode, titled } from './dom.js';
import { emptyCopy, formatValue, shortPeriod } from './format.js';
import { appendReference, appendXLabels, appendYAxis, chartBox, chartSvg, legend, round } from './frame.js';
import { seriesColour, xAt, yAt, domain } from './scale.js';
import { coverageState, lineRuns, numericValue, optionChoice, referenceLevel, seriesFrom } from './stats.js';

const EMPTY = 'No observations in this period.';

function curvePath(points, curve) {
  if (!points.length) return '';
  const move = `M ${round(points[0].x)} ${round(points[0].y)}`;
  if (points.length === 1) return move;
  if (curve === 'step') {
    let path = move;
    for (let index = 1; index < points.length; index += 1) {
      path += ` H ${round(points[index].x)} V ${round(points[index].y)}`;
    }
    return path;
  }
  if (curve === 'smooth' && points.length > 2) {
    let path = move;
    for (let index = 0; index < points.length - 1; index += 1) {
      const p0 = points[Math.max(0, index - 1)];
      const p1 = points[index];
      const p2 = points[index + 1];
      const p3 = points[Math.min(points.length - 1, index + 2)];
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      path += ` C ${round(c1x)} ${round(c1y)}, ${round(c2x)} ${round(c2y)}, ${round(p2.x)} ${round(p2.y)}`;
    }
    return path;
  }
  let path = move;
  for (let index = 1; index < points.length; index += 1) path += ` L ${round(points[index].x)} ${round(points[index].y)}`;
  return path;
}

function lastPresent(values) {
  for (let index = values.length - 1; index >= 0; index -= 1) if (values[index] !== null) return index;
  return -1;
}

function wantsPoint(index, value, values, mode) {
  if (mode === 'none') return false;
  if (mode === 'all') return true;
  const present = values.filter(item => item !== null);
  if (!present.length) return false;
  if (mode === 'last') return index === lastPresent(values);
  if (mode === 'extremes') return value === Math.min(...present) || value === Math.max(...present);
  return true;
}

function wantsLabel(index, value, values, mode) {
  if (mode === 'none') return false;
  return wantsPoint(index, value, values, mode === 'all' ? 'all' : mode);
}

function bindMarkers(markers) {
  if (!markers.length) return;
  const focusAt = index => {
    const next = Math.max(0, Math.min(markers.length - 1, index));
    markers.forEach((marker, markerIndex) => marker.setAttribute('tabindex', markerIndex === next ? '0' : '-1'));
    markers[next].focus();
  };
  markers.forEach((marker, index) => {
    marker.setAttribute('tabindex', index === 0 ? '0' : '-1');
    marker.addEventListener('keydown', event => {
      const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? index + 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? index - 1
          : event.key === 'Home' ? 0
            : event.key === 'End' ? markers.length - 1
              : null;
      if (next === null) return;
      event.preventDefault();
      focusAt(next);
    });
  });
}

function previousValues(rows, component) {
  const options = component.options ?? {};
  const compare = options.compare === 'previous-period' || options.reference === 'previous';
  if (!compare) return null;
  const safe = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
  if (!safe.some(row => Object.prototype.hasOwnProperty.call(row, 'previous'))) return null;
  if (component.seriesField || (Array.isArray(component.yFields) && component.yFields.length)) return null;
  const values = safe.map(row => numericValue(row.previous));
  return values.some(value => value !== null) ? values : null;
}

let gradSeq = 0;

/**
 * True when a value is on the good side of a goal band. A `between` goal is good inside [low, high] (both ends
 * included) and bad outside it. Without a band, a between goal has no good side to judge, so it reads as
 * at-least, the same as before. Returns null when there is no band to test against.
 */
export function betweenFavorable(value, low, high) {
  if (!Number.isFinite(value) || !Number.isFinite(low) || !Number.isFinite(high)) return null;
  return value >= low && value <= high;
}

function favorableAt(comparator, band, a, b) {
  if (comparator === 'between') {
    const inside = band ? betweenFavorable(a.value, band.low, band.high) : null;
    return inside ?? a.value >= b.value;
  }
  return comparator === 'at-most' ? a.value <= b.value : a.value >= b.value;
}

function appendBetweenShade(svg, dotsA, dotsB, comparator, band = null) {
  if (!dotsA.length || dotsA.length !== dotsB.length) return;
  const favorable = (a, b) => favorableAt(comparator, band, a, b);
  for (let i = 0; i < dotsA.length - 1; i += 1) {
    const a0 = dotsA[i], a1 = dotsA[i + 1];
    const b0 = dotsB[i], b1 = dotsB[i + 1];
    const good0 = favorable(a0, b0);
    const good1 = favorable(a1, b1);
    const fillColour = good0 => good0 ? 'var(--chat-good, #16a34a)' : 'var(--chat-danger, #dc2626)';
    if (good0 === good1) {
      svg.append(svgNode('polygon', {
        points: `${round(a0.x)},${round(a0.y)} ${round(a1.x)},${round(a1.y)} ${round(b1.x)},${round(b1.y)} ${round(b0.x)},${round(b0.y)}`,
        fill: fillColour(good0),
        'fill-opacity': '0.2',
        stroke: 'none',
        'aria-hidden': 'true'
      }));
    } else {
      let t = 0.5;
      if (comparator === 'between' && band) {
        // The colour changes where series A crosses the nearer band edge it passes.
        const edge = (good0 ? a1.value > band.high : a0.value > band.high) ? band.high : band.low;
        const span = a1.value - a0.value;
        t = Math.abs(span) > 1e-9 ? Math.max(0, Math.min(1, (edge - a0.value) / span)) : 0.5;
      } else {
        const d0 = a0.value - b0.value;
        const d1 = a1.value - b1.value;
        const denom = d0 - d1;
        t = Math.abs(denom) > 1e-9 ? Math.max(0, Math.min(1, d0 / denom)) : 0.5;
      }
      const crossX = a0.x + (a1.x - a0.x) * t;
      const crossY = a0.y + (a1.y - a0.y) * t;
      svg.append(
        svgNode('polygon', {
          points: `${round(a0.x)},${round(a0.y)} ${round(crossX)},${round(crossY)} ${round(b0.x)},${round(b0.y)}`,
          fill: fillColour(good0),
          'fill-opacity': '0.2',
          stroke: 'none',
          'aria-hidden': 'true'
        }),
        svgNode('polygon', {
          points: `${round(crossX)},${round(crossY)} ${round(a1.x)},${round(a1.y)} ${round(b1.x)},${round(b1.y)}`,
          fill: fillColour(good1),
          'fill-opacity': '0.2',
          stroke: 'none',
          'aria-hidden': 'true'
        })
      );
    }
  }
}

export function drawTrend(component, rows, mode = 'line', meta = {}) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const spark = mode === 'spark';
  const area = mode === 'area';
  const labelsMap = meta?.labels && typeof meta.labels === 'object' ? meta.labels : {};
  const labelFor = name => labelsMap[name] || name;
  const plotted = seriesFrom(rows, component);
  const previous = previousValues(rows, component);
  const series = plotted.series.filter(entry => entry.values.some(value => value !== null));
  const present = series.reduce((count, entry) => count + entry.values.filter(value => value !== null).length, 0);
  const total = plotted.series.reduce((count, entry) => count + entry.values.length, 0);
  const wrap = node('div', spark ? 'compose-trend compose-spark' : 'compose-trend');
  if (!present) {
    wrap.append(node('p', 'compose-empty-state', emptyCopy(component, EMPTY)));
    return finish(wrap, 'empty', animate);
  }
  const curve = optionChoice(options, 'curve', ['straight', 'smooth', 'step'], 'straight');
  const missing = optionChoice(options, 'missing', ['gap', 'connect', 'mark'], 'gap');
  const points = optionChoice(options, 'points', ['none', 'all', 'last', 'extremes'], plotted.labels.length > 24 ? 'last' : 'all');
  const labels = optionChoice(options, 'labels', ['none', 'all', 'last', 'extremes'], 'none');
  const fill = area
    ? (options.fill === 'solid' ? 'solid' : 'soft')
    : optionChoice(options, 'fill', ['none', 'soft', 'solid', 'between'], spark ? 'none' : 'soft');
  const box = spark ? { width: 540, height: 56 } : chartBox(component);
  const width = box.width;
  const height = box.height;
  const left = spark ? 4 : 42;
  const right = spark ? 4 : 14;
  const top = spark ? 6 : 16;
  const bottom = spark ? 6 : 32;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const count = plotted.labels.length;
  const flat = series.flatMap(entry => entry.values);
  const referenceKind = optionChoice(options, 'reference', ['none', 'target', 'average', 'median', 'previous'], 'none');
  const level = referenceKind === 'previous' ? null : referenceLevel(referenceKind, flat, component.target);
  const zero = options.yStart === 'zero' || (options.yStart !== 'data' && options.zeroBaseline === true);
  const yMin = Number.isFinite(Number(options.yMin)) ? Number(options.yMin) : null;
  const yMax = Number.isFinite(Number(options.yMax)) ? Number(options.yMax) : null;
  const extras = [];
  if (level !== null) extras.push(level);
  if (previous) extras.push(...previous.filter(value => value !== null));
  const span = domain(flat, { extra: extras, zero, yMin, yMax });
  const svg = chartSvg(width, height, component.title || (area ? 'Area' : 'Line'));
  const hideY = spark || options.yAxis === 'hidden';
  const hideX = spark || options.xAxis === 'hidden';
  appendYAxis(svg, {
    span, top, inner: innerH, left, plotRight: width - right, hidden: hideY,
    grid: optionChoice(options, 'grid', ['none', 'horizontal', 'both'], 'horizontal')
  });
  if (!hideX && options.grid === 'both') {
    for (const index of [0, Math.floor((count - 1) / 2), count - 1]) {
      if (index < 0) continue;
      const x = xAt(index, count, left, innerW);
      svg.append(svgNode('line', { x1: x, y1: top, x2: x, y2: top + innerH, class: 'compose-chart-guide' }));
    }
  }
  const baseline = top + innerH;
  if (options.band === 'min-max' && !spark) {
    const stats = series.flatMap(entry => entry.values).filter(value => value !== null);
    if (stats.length) {
      const band = svgNode('rect', {
        x: left,
        y: round(yAt(Math.max(...stats), span, top, innerH)),
        width: innerW,
        height: Math.max(1, round(yAt(Math.min(...stats), span, top, innerH) - yAt(Math.max(...stats), span, top, innerH))),
        fill: 'var(--viz-1, var(--chat-plot))',
        'fill-opacity': '0.12'
      });
      titled(band, 'Recorded range');
      band.setAttribute('aria-hidden', 'true');
      svg.append(band);
    }
  }
  if (options.band === 'target-range' && !spark) {
    const low = numericValue(component.targetLow);
    const high = numericValue(component.targetHigh);
    if (low !== null && high !== null) {
      const yHigh = yAt(Math.max(low, high), span, top, innerH);
      const yLow = yAt(Math.min(low, high), span, top, innerH);
      const band = svgNode('rect', {
        x: left, y: round(yHigh), width: innerW, height: Math.max(1, round(yLow - yHigh)),
        fill: 'var(--chat-accent, var(--chat-plot))', 'fill-opacity': '0.12'
      });
      titled(band, 'Target range');
      band.setAttribute('aria-hidden', 'true');
      svg.append(band);
    }
  }
  const markers = [];
  const summary = spark ? null : node('div', 'compose-trend-summary');
  const readout = spark ? null : node('span', 'compose-trend-value');
  const date = spark ? null : node('span', 'compose-trend-date');
  if (summary) {
    summary.setAttribute('role', 'status');
    summary.setAttribute('aria-live', 'polite');
    summary.append(readout, date);
  }
  const inspectIndex = index => {
    if (!readout || index < 0 || index >= count) return;
    if (series.length > 1) {
      const parts = series
        .map(entry => entry.values[index] !== null ? `${labelFor(entry.name)}: ${formatValue(entry.values[index], component.unit)}` : null)
        .filter(Boolean);
      if (series.length === 2 && series[0].values[index] !== null && series[1].values[index] !== null) {
        const diff = series[0].values[index] - series[1].values[index];
        const sign = diff > 0 ? '+' : '';
        parts.push(`Δ ${sign}${formatValue(Math.round(diff * 10) / 10, component.unit)}`);
      }
      readout.textContent = parts.join(' · ');
    } else {
      const val = series[0].values[index];
      readout.textContent = val !== null ? formatValue(val, component.unit) : '—';
    }
    date.textContent = shortPeriod(plotted.labels[index]);
  };
  const inspect = point => {
    if (!readout) return;
    if (series.length > 1 && Number.isInteger(point.index)) {
      inspectIndex(point.index);
      return;
    }
    readout.textContent = formatValue(point.value, component.unit);
    date.textContent = point.date;
  };
  let defsNode = null;
  const defs = () => {
    if (!defsNode) {
      defsNode = svgNode('defs', {});
      svg.append(defsNode);
    }
    return defsNode;
  };
  if (fill === 'between' && series.length >= 2 && !spark) {
    const a = series[0].values;
    const b = series[1].values;
    let segStart = null;
    for (let i = 0; i <= count; i += 1) {
      const bothOk = i < count && a[i] !== null && b[i] !== null;
      if (bothOk) {
        if (segStart === null) segStart = i;
      } else if (segStart !== null) {
        const idx = Array.from({ length: i - segStart }, (_, k) => segStart + k);
        if (idx.length > 1) {
          const toDots = vals => idx.map(k => ({ index: k, value: vals[k], x: xAt(k, count, left, innerW), y: yAt(vals[k], span, top, innerH) }));
          const band = { low: numericValue(component.targetLow), high: numericValue(component.targetHigh) };
          const bandOk = band.low !== null && band.high !== null ? band : null;
          appendBetweenShade(svg, toDots(a), toDots(b), component.goalComparator, bandOk);
        }
        segStart = null;
      }
    }
  }
  const paintSeries = (values, colour, { dashed = false, name = '' } = {}) => {
    const runs = lineRuns(values, missing === 'connect' ? 'connect' : 'gap');
    const displayName = labelFor(name);
    const pointLabel = index => {
      const prefix = series.length > 1 && displayName ? `${displayName} · ` : '';
      return `${prefix}${shortPeriod(plotted.labels[index])}: ${formatValue(values[index], component.unit)}`;
    };
    for (const run of runs) {
      const dots = run.map((index, position) => ({
        index,
        value: values[index],
        x: xAt(index, count, left, innerW),
        y: yAt(values[index], span, top, innerH),
        date: shortPeriod(plotted.labels[index]),
        last: position === run.length - 1 && index === lastPresent(values)
      }));
      const d = curvePath(dots, curve);
      if (fill !== 'none' && fill !== 'between' && dots.length > 1 && !dashed) {
        let fillRef = colour;
        let fillOpacity = fill === 'solid' ? '0.45' : '0.22';
        if (fill === 'soft' && series.length === 1) {
          const gid = `vantage-area-g-${++gradSeq}`;
          const grad = svgNode('linearGradient', { id: gid, x1: '0', y1: '0', x2: '0', y2: '1' });
          grad.append(
            svgNode('stop', { offset: '0%', 'stop-color': colour, 'stop-opacity': '0.32' }),
            svgNode('stop', { offset: '100%', 'stop-color': colour, 'stop-opacity': '0.02' })
          );
          defs().append(grad);
          fillRef = `url(#${gid})`;
          fillOpacity = '1';
        }
        const shade = svgNode('path', {
          d: `${d} L ${round(dots.at(-1).x)} ${round(baseline)} L ${round(dots[0].x)} ${round(baseline)} Z`,
          fill: fillRef,
          'fill-opacity': fillOpacity,
          stroke: 'none',
          'aria-hidden': 'true'
        });
        svg.append(shade);
      }
      if (dots.length > 1) {
        const path = svgNode('path', {
          d,
          fill: 'none',
          stroke: colour,
          'stroke-width': spark ? '1.75' : '2.4',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'vector-effect': 'non-scaling-stroke',
          ...(dashed ? { 'stroke-dasharray': '5 4' } : {})
        });
        const pathLabel = name ? `${name}: ${pointLabel(dots.at(-1).index)}` : pointLabel(dots.at(-1).index);
        titled(path, pathLabel);
        if (points === 'none') {
          path.setAttribute('role', 'img');
          path.setAttribute('aria-label', pathLabel);
        }
        svg.append(path);
      }
      for (const dot of dots) {
        if (!wantsPoint(dot.index, dot.value, values, points)) continue;
        const label = pointLabel(dot.index);
        const marker = svgNode('circle', {
          cx: round(dot.x),
          cy: round(dot.y),
          r: spark ? 2 : dot.last ? 5 : 3.5,
          role: 'img',
          'aria-label': label,
          class: 'compose-trend-point'
        });
        marker.style.setProperty('fill', colour);
        titled(marker, label);
        marker.addEventListener('focus', () => inspect(dot));
        marker.addEventListener('pointerenter', () => inspect(dot));
        const pick = () => {
          for (const other of markers) other.classList.remove('is-picked');
          marker.classList.add('is-picked');
          inspect(dot);
          wrap.dispatchEvent(new CustomEvent('chart-pick', { detail: { day: plotted.labels[dot.index] } }));
        };
        marker.addEventListener('pointerdown', event => {
          event.stopPropagation();
          pick();
        });
        marker.addEventListener('click', event => {
          event.stopPropagation();
          pick();
        });
        svg.append(marker);
        markers.push(marker);
        if (wantsLabel(dot.index, dot.value, values, labels) && !spark) {
          const text = svgNode('text', {
            x: round(dot.x),
            y: round(dot.y - 8),
            'text-anchor': 'middle',
            class: 'compose-axis-label'
          });
          text.textContent = formatValue(dot.value, component.unit);
          svg.append(text);
        }
      }
    }
  };
  series.forEach((entry, index) => paintSeries(entry.values, seriesColour(index), { name: entry.name }));
  if (missing === 'mark') {
    plotted.labels.forEach((label, index) => {
      if (plotted.series.some(entry => entry.values[index] !== null)) return;
      const x = xAt(index, count, left, innerW);
      const tick = svgNode('line', {
        x1: round(x), y1: round(baseline - 7), x2: round(x), y2: round(baseline),
        stroke: 'var(--chat-muted, var(--chat-plot))', 'stroke-width': '1.5'
      });
      const text = `${shortPeriod(label)}: missing`;
      titled(tick, text);
      tick.setAttribute('role', 'img');
      tick.setAttribute('aria-label', text);
      svg.append(tick);
    });
  }
  if (previous) paintSeries(previous, 'var(--chat-muted, var(--chat-plot))', { dashed: true, name: 'Previous' });
  if (level !== null) {
    const name = referenceKind === 'target' ? 'Target' : referenceKind === 'median' ? 'Median' : 'Average';
    appendReference(svg, {
      value: level, span, top, inner: innerH, left, plotRight: width - right,
      label: `${name} ${formatValue(level, component.unit)}`
    });
  }
  appendXLabels(svg, plotted.labels, {
    positions: Array.from({ length: count }, (_, index) => xAt(index, count, left, innerW)),
    y: height - 8,
    hidden: hideX,
    maxLabels: spark ? 0 : 6
  });
  bindMarkers(markers);
  const latestIndex = lastPresent(series[0].values);
  const resetInspect = () => {
    if (latestIndex >= 0) inspectIndex(latestIndex);
  };
  resetInspect();
  if (!spark && count > 1) {
    const crosshair = svgNode('line', {
      x1: left, y1: top, x2: left, y2: top + innerH,
      stroke: 'var(--chat-muted, #94a3b8)', 'stroke-width': '1', 'stroke-dasharray': '3 3',
      opacity: '0', class: 'compose-crosshair', 'pointer-events': 'none'
    });
    svg.append(crosshair);
    svg.addEventListener('pointermove', event => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const sx = ((event.clientX - rect.left) / rect.width) * width;
      const clamped = Math.max(left, Math.min(left + innerW, sx));
      const idx = Math.max(0, Math.min(count - 1, Math.round(((clamped - left) / Math.max(innerW, 1)) * (count - 1))));
      const cx = round(xAt(idx, count, left, innerW));
      crosshair.setAttribute('x1', cx);
      crosshair.setAttribute('x2', cx);
      crosshair.setAttribute('opacity', '0.7');
      inspectIndex(idx);
    });
    svg.addEventListener('pointerleave', () => {
      crosshair.setAttribute('opacity', '0');
      resetInspect();
    });
  }
  const missingCount = total - present;
  const note = `${present} observation${present === 1 ? '' : 's'}${missingCount ? ` · ${missingCount} missing` : ''}`;
  if (summary) wrap.append(summary);
  wrap.append(svg);
  const key = [];
  if (series.length > 1) series.forEach((entry, index) => key.push({ name: labelFor(entry.name), colour: seriesColour(index) }));
  if (previous) key.push({ name: 'Previous', colour: 'var(--chat-muted, var(--chat-plot))', dashed: true });
  if (level !== null) {
    const name = referenceKind === 'target' ? 'Target' : referenceKind === 'median' ? 'Median' : 'Average';
    key.push({ name: `${name} ${formatValue(level, component.unit)}`, colour: 'var(--chat-muted, var(--chat-plot))', dashed: true });
  }
  const keyNode = legend(key);
  if (keyNode && !spark) wrap.append(keyNode);
  if (!spark || missingCount) wrap.append(node('p', 'compose-note', spark ? `${missingCount} missing` : note));
  if (spark) svg.setAttribute('aria-label', `${component.title || 'Sparkline'}. ${note}`);
  return finish(wrap, coverageState(total, present), animate);
}
