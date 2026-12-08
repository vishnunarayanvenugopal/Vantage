import { describe, expect, it } from 'vitest';
import { listPages } from '../../apps/health-web/src/adaptive-data.js';

describe('saved pages', () => {
  it('lists the five pages from pages.json', () => {
    const pages = listPages();
    expect(pages.map(page => page.title)).toEqual(['Today', 'Week', 'Money', 'Career', 'Chat review']);
    expect(pages.every(page => page.legos.length > 0 && page.legos.every(lego => lego.includes('@')))).toBe(true);
  });
});
