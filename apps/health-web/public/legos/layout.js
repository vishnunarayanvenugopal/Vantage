/** Layout pictures: a section, tabs, a split, and a sideways strip. Children are components. */
/* global document */

import { finish, node, paint } from './dom.js';
import { emptyCopy } from './format.js';
import { attachFootnote, emptyView, gridStyle, safeRows, textOf } from './common.js';
import { optionChoice } from './stats.js';

let tabCounter = 0;

function childRows(child, rows) {
  if (Array.isArray(child?.rows)) return safeRows(child.rows);
  if (Array.isArray(child?.data)) return safeRows(child.data);
  return safeRows(rows);
}

function childList(component) {
  return Array.isArray(component?.children) ? component.children.filter(child => child && typeof child === 'object') : [];
}

function renderChild(render, child, rows, meta) {
  if (!child || !render) return null;
  if (child.nodeType) return child;
  const next = { ...(meta || {}), depth: (meta?.depth ?? 0) + 1 };
  return render(child, childRows(child, rows), next);
}

export function drawSection(component, rows, render, meta) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const children = childList(component);
  const title = textOf(component, 'title', 'subtitle');
  const container = node(children.length ? (options.collapsed === true ? 'details' : 'section') : 'section', 'compose-section');
  if (options.collapsed === true && children.length) {
    const summary = node('summary', '', title || 'Section');
    paint(summary, { cursor: 'pointer', 'font-weight': '700', 'font-size': '1rem', padding: '0.2rem 0' });
    container.append(summary);
  } else if (title) {
    container.append(node('h3', '', title));
  }
  if (!children.length) {
    container.append(node('p', 'compose-empty-state', emptyCopy(component, 'Nothing in this section yet.')));
    return finish(attachFootnote(container, component), 'empty', animate);
  }
  const columns = Number(optionChoice(options, 'columns', ['2', '3', '4'], '3'));
  const grid = node('div');
  paint(grid, gridStyle(columns));
  let drawn = 0;
  for (const child of children) {
    const element = renderChild(render, child, rows, meta);
    if (!element) continue;
    const cell = node('div');
    paint(cell, { 'min-width': '0' });
    cell.append(element);
    grid.append(cell);
    drawn += 1;
  }
  container.append(grid);
  return finish(attachFootnote(container, component), drawn === children.length ? 'ready' : drawn ? 'partial' : 'empty', animate);
}

function groupTitle(child, index) {
  return textOf(child, 'title') || (typeof child.draw === 'string' ? child.draw : `Group ${index + 1}`);
}

export function drawTabs(component, rows, render, meta) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const children = childList(component);
  if (!children.length) return emptyView(component, 'No tabs to show.', animate);
  const wrap = node('div', 'compose-tabs');
  const tabs = node('div', 'compose-tab-list');
  paint(tabs, { display: 'flex', gap: '0.3rem', 'flex-wrap': 'wrap', 'margin-bottom': '0.5rem' });
  tabs.setAttribute('role', 'tablist');
  const panels = node('div');
  const id = `compose-tab-${tabCounter += 1}`;
  const buttons = [];
  children.forEach((child, index) => {
    const button = node('button', '', groupTitle(child, index));
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
    paint(button, {
      border: '1px solid var(--chat-border)',
      'border-radius': '999px',
      background: index === 0 ? 'var(--viz-1, var(--chat-plot))' : 'transparent',
      color: index === 0 ? 'var(--chat-on-fill, #fff)' : 'inherit',
      'font-size': '0.8rem',
      padding: '0.15rem 0.65rem'
    });
    const panel = node('div');
    panel.id = `${id}-${index}`;
    panel.setAttribute('role', 'tabpanel');
    panel.hidden = index !== 0;
    const content = child.children ? { ...child, draw: child.draw || 'section', title: '' } : child;
    const element = renderChild(render, content, rows, meta);
    if (element) panel.append(element);
    else panel.append(node('p', 'compose-empty-state', emptyCopy(component, 'Nothing in this tab yet.')));
    button.setAttribute('aria-controls', panel.id);
    button.addEventListener('click', () => {
      children.forEach((_, other) => {
        const selected = other === index;
        const target = buttons[other];
        target?.setAttribute('aria-selected', selected ? 'true' : 'false');
        if (target) paint(target, { background: selected ? 'var(--viz-1, var(--chat-plot))' : 'transparent', color: selected ? 'var(--chat-on-fill, #fff)' : 'inherit' });
        const otherPanel = document.getElementById(`${id}-${other}`);
        if (otherPanel) otherPanel.hidden = !selected;
      });
    });
    buttons.push(button);
    tabs.append(button);
    panels.append(panel);
  });
  wrap.append(tabs, panels);
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawSplit(component, rows, render, meta) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const children = childList(component);
  if (!children.length) return emptyView(component, 'Nothing to split yet.', animate);
  const ratio = optionChoice(options, 'ratio', ['half', 'one-third', 'two-thirds'], 'half');
  const first = ratio === 'one-third' ? 1 : ratio === 'two-thirds' ? 2 : 1;
  const second = ratio === 'one-third' ? 2 : ratio === 'two-thirds' ? 1 : 1;
  const wrap = node('div', 'compose-split');
  paint(wrap, { display: 'flex', 'flex-wrap': 'wrap', gap: '0.8rem', 'align-items': 'flex-start' });
  children.slice(0, 2).forEach((child, index) => {
    const side = node('div');
    paint(side, { flex: `${index === 0 ? first : second} 1 16rem`, 'min-width': '0' });
    const element = renderChild(render, child, rows, meta);
    if (element) side.append(element);
    wrap.append(side);
  });
  return finish(attachFootnote(wrap, component), 'ready', animate);
}

export function drawStrip(component, rows, render, meta) {
  const options = component.options ?? {};
  const animate = options.animate !== false;
  const children = childList(component);
  if (!children.length) return emptyView(component, 'Nothing in this strip yet.', animate);
  const wrap = node('div', 'compose-strip');
  paint(wrap, { display: 'flex', gap: '0.55rem', 'overflow-x': 'auto', 'padding-bottom': '0.25rem', 'scroll-snap-type': 'x proximity' });
  let drawn = 0;
  for (const child of children) {
    const cell = node('div');
    paint(cell, { flex: '0 0 10.5rem', 'min-width': '0', 'scroll-snap-align': 'start' });
    const element = renderChild(render, child, rows, meta);
    if (!element) continue;
    cell.append(element);
    wrap.append(cell);
    drawn += 1;
  }
  if (!drawn) return emptyView(component, 'Nothing in this strip yet.', animate);
  return finish(attachFootnote(wrap, component), drawn === children.length ? 'ready' : 'partial', animate);
}

export function childCount(component) {
  return childList(component).length;
}

export function layoutColumns(component) {
  return Number(optionChoice(component?.options ?? {}, 'columns', ['2', '3', '4'], '3'));
}

export function sectionTitle(component) {
  return textOf(component, 'title', 'subtitle') || 'Section';
}

export function tabTitle(component, index) {
  return groupTitle(component, index);
}

export function splitRatio(component) {
  return optionChoice(component?.options ?? {}, 'ratio', ['half', 'one-third', 'two-thirds'], 'half');
}
