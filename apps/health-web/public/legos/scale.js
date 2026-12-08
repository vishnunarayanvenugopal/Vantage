/** Pure scale maths. A missing value never becomes a coordinate. */

export function extent(values) {
  let min = null;
  let max = null;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    min = min === null ? value : Math.min(min, value);
    max = max === null ? value : Math.max(max, value);
  }
  if (min === null || max === null) return null;
  return { min, max };
}

export function domain(values, { extra = [], zero = false, yMin = null, yMax = null } = {}) {
  const present = [...values, ...extra].filter(value => Number.isFinite(value));
  if (!present.length && !Number.isFinite(yMin) && !Number.isFinite(yMax)) return null;
  let dataMin = present.length ? Math.min(...present) : (Number.isFinite(yMin) ? yMin : 0);
  let dataMax = present.length ? Math.max(...present) : (Number.isFinite(yMax) ? yMax : 1);
  if (zero && dataMin > 0) dataMin = 0;
  let min = Number.isFinite(yMin) ? yMin : dataMin;
  let max = Number.isFinite(yMax) ? yMax : dataMax;
  if (!(max > min)) {
    const pad = Math.max(Math.abs(max) * 0.01, 0.1);
    return {
      min: Number.isFinite(yMin) ? min : (zero && min >= 0 ? min : min - pad),
      max: Number.isFinite(yMax) ? max : max + pad
    };
  }
  const pad = (max - min) * 0.12;
  if (!Number.isFinite(yMin) && !(zero && min >= 0)) min -= pad;
  if (!Number.isFinite(yMax)) max += pad;
  return { min, max };
}

export function ticks(span, count = 3) {
  if (!span || count < 2 || !(span.max > span.min)) return span ? [span.min] : [];
  const out = [];
  for (let index = 0; index < count; index += 1) out.push(span.min + (span.max - span.min) * index / (count - 1));
  return out;
}

export function xAt(index, count, left, inner) {
  if (count <= 1) return left + inner / 2;
  return left + (index / (count - 1)) * inner;
}

export function yAt(value, span, top, inner) {
  const height = span.max - span.min || 1;
  return top + inner - ((value - span.min) / height) * inner;
}

export function bandSlot(index, count, left, inner, padRatio = 0.18) {
  const slot = inner / Math.max(count, 1);
  const pad = slot * padRatio;
  return { x: left + slot * index + pad, width: Math.max(slot - pad * 2, 1) };
}

export function seriesColour(index) {
  const slot = (Math.abs(index) % 8) + 1;
  return `var(--viz-${slot}, var(--chat-plot))`;
}

export function toneColour(tone) {
  if (tone === 'good') return 'var(--chat-good)';
  if (tone === 'danger') return 'var(--chat-danger)';
  return 'var(--chat-muted, var(--chat-plot))';
}

export function pickIndexes(count, max) {
  if (count <= 0) return [];
  if (count <= max) return Array.from({ length: count }, (_, index) => index);
  const indexes = [];
  for (let step = 0; step < max; step += 1) indexes.push(Math.round(step * (count - 1) / (max - 1)));
  return [...new Set(indexes)];
}
