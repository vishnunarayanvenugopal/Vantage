/** Media pictures: two photos with a divider to drag across. */

import { finish, node, paint } from './dom.js';
import { emptyView, safeImageSource } from './common.js';

export function drawBeforeAfter(component) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const first = safeImageSource(component.firstImage);
  const second = safeImageSource(component.secondImage);
  if (!first || !second) return emptyView(component, 'Two images are needed.', animate);
  const wrap = node('div', 'compose-before-after');
  paint(wrap, {
    position: 'relative',
    overflow: 'hidden',
    'border-radius': '0.65rem',
    'aspect-ratio': '16 / 9',
    background: 'var(--chat-track)'
  });
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', component.title || 'Before and after');
  const base = node('img');
  base.src = first;
  base.alt = 'Before';
  base.loading = 'lazy';
  paint(base, { position: 'absolute', inset: '0', width: '100%', height: '100%', 'object-fit': 'cover' });
  const top = node('img');
  top.src = second;
  top.alt = 'After';
  top.loading = 'lazy';
  paint(top, { position: 'absolute', inset: '0', width: '100%', height: '100%', 'object-fit': 'cover', 'clip-path': 'inset(0 0 0 50%)' });
  const divider = node('div');
  paint(divider, {
    position: 'absolute',
    top: '0',
    bottom: '0',
    left: '50%',
    width: '2px',
    background: 'var(--chat-on-fill, #fff)',
    'box-shadow': '0 0 0 1px color-mix(in srgb, var(--chat-ink, #000) 20%, transparent)',
    'pointer-events': 'none',
    'z-index': '1'
  });
  const handle = node('span');
  paint(handle, {
    position: 'absolute',
    top: '50%',
    left: '50%',
    width: '1.6rem',
    height: '1.6rem',
    'border-radius': '999px',
    background: 'var(--chat-card, #fff)',
    'box-shadow': '0 1px 4px color-mix(in srgb, var(--chat-ink, #000) 30%, transparent)',
    transform: 'translate(-50%, -50%)'
  });
  divider.append(handle);
  const range = node('input');
  range.type = 'range';
  range.min = '0';
  range.max = '100';
  range.step = '1';
  range.value = '50';
  range.setAttribute('aria-label', `${component.title || 'Before and after'} divider`);
  paint(range, { position: 'absolute', inset: '0', width: '100%', height: '100%', opacity: '0', cursor: 'ew-resize', 'z-index': '2' });
  range.addEventListener('input', () => {
    const value = Math.max(0, Math.min(100, Number(range.value) || 0));
    paint(top, { 'clip-path': `inset(0 0 0 ${value}%)` });
    paint(divider, { left: `${value}%` });
  });
  const before = node('span', 'compose-note', 'Before');
  paint(before, {
    position: 'absolute', left: '0.5rem', bottom: '0.5rem', 'z-index': '1',
    padding: '0.1rem 0.4rem', 'border-radius': '999px',
    background: 'color-mix(in srgb, var(--chat-card, #fff) 78%, transparent)',
    color: 'var(--chat-ink, currentColor)'
  });
  const after = node('span', 'compose-note', 'After');
  paint(after, {
    position: 'absolute', right: '0.5rem', bottom: '0.5rem', 'z-index': '1',
    padding: '0.1rem 0.4rem', 'border-radius': '999px',
    background: 'color-mix(in srgb, var(--chat-card, #fff) 78%, transparent)',
    color: 'var(--chat-ink, currentColor)'
  });
  wrap.append(base, top, divider, range, before, after);
  return finish(wrap, 'ready', animate);
}
