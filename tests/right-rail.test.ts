import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// jsdom is not installed in this repo, so these are structural checks on the shipped files.
const pub = join(import.meta.dirname, '..', 'apps/health-web/public');
const html = readFileSync(join(pub, 'personal-dashboard.html'), 'utf8');
const css = readFileSync(join(pub, 'quick-features.css'), 'utf8');

function sectionRange(source: string, marker: string): [number, number] {
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const open = source.lastIndexOf('<section', start);
  let depth = 0;
  const tag = /<(\/?)section\b/g;
  tag.lastIndex = open;
  for (let m = tag.exec(source); m; m = tag.exec(source)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return [open, tag.lastIndex];
  }
  throw new Error('unbalanced section');
}

describe('right navigation rail', () => {
  const railStart = html.indexOf('id="vantage-rail"');
  const railEnd = html.indexOf('</nav>', railStart);
  const rail = html.slice(railStart, railEnd);

  it('exists outside .conversation-dock', () => {
    expect(railStart).toBeGreaterThan(-1);
    const [dockStart, dockEnd] = sectionRange(html, 'class="conversation-dock"');
    expect(railStart < dockStart || railStart > dockEnd).toBe(true);
  });

  it('holds Dashboards, Trackers, About and Print buttons', () => {
    for (const id of ['rail-boards', 'rail-trackers', 'rail-about', 'dashboard-print']) {
      expect(rail).toContain(`id="${id}"`);
    }
    expect(rail).toMatch(/>Dashboards</);
    expect(rail).toMatch(/>Trackers</);
    expect(rail).toMatch(/id="rail-boards"[^>]*aria-pressed="false"/);
  });

  it('is 4cm wide in CSS', () => {
    expect(css).toMatch(/\.vantage-rail\s*\{[^}]*width:\s*4cm/s);
  });

  it('has no duplicate print button and no old dock pills', () => {
    expect(html.match(/id="dashboard-print"/g)).toHaveLength(1);
    expect(html).not.toMatch(/id="chat-open-/);
    expect(html).not.toContain('qf-place-pill');
    expect(html).not.toContain('class="chat-places');
  });
});
