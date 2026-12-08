import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { drawLego } from '../apps/health-web/public/legos/draw.js';

class FakeElement {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  className = '';
  title = '';
  type = '';
  scope = '';
  colSpan = 1;
  tabIndex = -1;
  placeholder = '';
  autocomplete = '';
  value = '';
  disabled = false;
  hidden = false;
  parentElement: FakeElement | null = null;
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  private ownText = '';
  private attrs = new Map<string, string>();
  private styles = new Map<string, string>();
  private listeners = new Map<string, Array<(event?: unknown) => void>>();

  classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const name of names) set.add(name);
      this.className = [...set].join(' ');
    },
    contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name)
  };

  style = {
    setProperty: (name: string, val: string) => {
      this.styles.set(name, String(val));
    },
    getPropertyValue: (name: string) => this.styles.get(name) ?? ''
  };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get textContent(): string {
    if (!this.children.length) return this.ownText;
    return this.ownText + this.children.map(child => child.textContent).join('');
  }

  set textContent(val: string) {
    this.children = [];
    this.ownText = val === undefined || val === null ? '' : String(val);
  }

  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val));
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  append(...nodes: Array<FakeElement | string>) {
    for (const item of nodes) {
      if (typeof item === 'string') {
        const span = new FakeElement('#text');
        span.textContent = item;
        span.parentElement = this;
        this.children.push(span);
      } else if (item) {
        item.parentElement = this;
        this.children.push(item);
      }
    }
  }

  replaceChildren(...nodes: Array<FakeElement | string>) {
    this.ownText = '';
    this.children = [];
    this.append(...nodes);
  }

  addEventListener(event: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  dispatch(event: string) {
    for (const fn of this.listeners.get(event) ?? []) fn({ target: this });
  }

  click() {
    if (this.disabled) return;
    this.dispatch('click');
  }

  matches(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed.startsWith('.')) {
      return this.classList.contains(trimmed.slice(1));
    }
    if (trimmed.includes('.')) {
      const [tag, cls] = trimmed.split('.');
      return this.tagName === tag!.toUpperCase() && this.classList.contains(cls!);
    }
    return this.tagName === trimmed.toUpperCase();
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const parts = selector.trim().split(/\s+/);
    if (parts.length > 1) {
      const [first, ...rest] = parts;
      const roots = this.querySelectorAll(first!);
      const subSelector = rest.join(' ');
      const seen = new Set<FakeElement>();
      for (const root of roots) {
        for (const match of root.querySelectorAll(subSelector)) {
          if (!seen.has(match)) {
            seen.add(match);
            found.push(match);
          }
        }
      }
      return found;
    }
    const visit = (el: FakeElement) => {
      for (const child of el.children) {
        if (child.tagName !== '#TEXT' && child.matches(selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function installFakeDom() {
  (globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag)
  };
}

const publicDir = join(import.meta.dirname, '..', 'apps', 'health-web', 'public');

const libraryRows = [
  { on_date: '2026-11-18', title: 'The Pragmatic Carpenter', pages: 42, shelf: 'Workshop' },
  { on_date: '2026-11-12', title: 'Atlas of Lighthouses', pages: 118, shelf: 'Maritime' },
  { on_date: '2026-11-25', title: 'Botanical Ink Recipes', pages: 19, shelf: 'Studio' },
  { on_date: '2026-11-03', title: 'Cloud Chamber Notes', pages: 84, shelf: 'Physics' },
  { on_date: '2026-11-29', title: 'Dune Grass Ecology', pages: 65, shelf: 'Field' },
  { on_date: '2026-11-09', title: ' Origami Bridges', pages: 31, shelf: 'Studio' },
  { on_date: '2026-11-21', title: 'Northern Star Charts', pages: 150, shelf: 'Maritime' },
  { on_date: '2026-11-15', title: 'Ceramic Glaze Chemistry', pages: 96, shelf: 'Workshop' }
];

const readingColumns = [
  { field: 'on_date', label: 'Date', format: 'date' },
  { field: 'title', label: 'Title', format: 'text' },
  { field: 'pages', label: 'Pages', format: 'number' },
  { field: 'shelf', label: 'Shelf', format: 'pill' }
];

describe('modern UI legos, design system tokens & module preloading (0 LLM tokens)', () => {
  beforeEach(() => {
    installFakeDom();
  });

  it('renders instant search filter and sortable headers on >= 6 rows with live X of Y count', () => {
    const snapshot = structuredClone(libraryRows);
    const wrap = drawLego({
      lego: 'ui.table@1',
      title: 'Reading log',
      columns: readingColumns
    }, libraryRows) as unknown as FakeElement;

    expect(wrap.dataset.state).toBe('ready');
    const search = wrap.querySelector('input.lego-table-search');
    const count = wrap.querySelector('.lego-table-count');
    expect(search).not.toBeNull();
    expect(search?.type).toBe('search');
    expect(search?.placeholder).toBe('Filter rows…');
    expect(search?.getAttribute('aria-label')).toBe('Filter rows');
    expect(count?.textContent).toBe('8 of 8');
    expect(wrap.querySelectorAll('tbody tr')).toHaveLength(8);

    // Numeric cells carry tabular-nums alignment
    const firstPagesCell = wrap.querySelector('tbody tr')?.children[2];
    expect(firstPagesCell?.classList.contains('lego-table-num')).toBe(true);
    expect(firstPagesCell?.style.getPropertyValue('font-variant-numeric')).toBe('tabular-nums');

    const headers = wrap.querySelectorAll('thead th');
    expect(headers).toHaveLength(4);
    for (const th of headers) {
      expect(th.getAttribute('aria-sort')).toBe('none');
    }

    // Sort by numeric column (`pages`) ascending then descending
    const pagesBtn = headers[2]!.querySelector('button.lego-table-sort')!;
    pagesBtn.click();
    expect(headers[2]!.getAttribute('aria-sort')).toBe('ascending');
    expect(headers[2]!.querySelector('.lego-table-sort-icon')?.textContent).toBe('↑');
    expect(wrap.querySelectorAll('tbody tr').map(tr => tr.children[2]?.textContent)).toEqual([
      '19', '31', '42', '65', '84', '96', '118', '150'
    ]);

    pagesBtn.click();
    expect(headers[2]!.getAttribute('aria-sort')).toBe('descending');
    expect(headers[2]!.querySelector('.lego-table-sort-icon')?.textContent).toBe('↓');
    expect(wrap.querySelectorAll('tbody tr').map(tr => tr.children[2]?.textContent)).toEqual([
      '150', '118', '96', '84', '65', '42', '31', '19'
    ]);

    // Sort by ISO date column (`on_date`) ascending then descending
    const dateBtn = headers[0]!.querySelector('button.lego-table-sort')!;
    dateBtn.click();
    expect(headers[0]!.getAttribute('aria-sort')).toBe('ascending');
    expect(headers[2]!.getAttribute('aria-sort')).toBe('none');
    expect(wrap.querySelectorAll('tbody tr').map(tr => tr.children[1]?.textContent?.trim())).toEqual([
      'Cloud Chamber Notes',
      'Origami Bridges',
      'Atlas of Lighthouses',
      'Ceramic Glaze Chemistry',
      'The Pragmatic Carpenter',
      'Northern Star Charts',
      'Botanical Ink Recipes',
      'Dune Grass Ecology'
    ]);

    dateBtn.click();
    expect(headers[0]!.getAttribute('aria-sort')).toBe('descending');
    expect(wrap.querySelectorAll('tbody tr')[0]?.children[1]?.textContent?.trim()).toBe('Dune Grass Ecology');

    // Sort by text column (`title`) ascending then descending
    const titleBtn = headers[1]!.querySelector('button.lego-table-sort')!;
    titleBtn.click();
    expect(headers[1]!.getAttribute('aria-sort')).toBe('ascending');
    expect(wrap.querySelectorAll('tbody tr')[0]?.children[1]?.textContent?.trim()).toBe('Atlas of Lighthouses');
    expect(wrap.querySelectorAll('tbody tr').at(-1)?.children[1]?.textContent?.trim()).toBe('The Pragmatic Carpenter');

    titleBtn.click();
    expect(headers[1]!.getAttribute('aria-sort')).toBe('descending');
    expect(wrap.querySelectorAll('tbody tr')[0]?.children[1]?.textContent?.trim()).toBe('The Pragmatic Carpenter');

    // Filter live by shelf ("maritime") while preserving active descending title sort
    search!.value = 'maritime';
    search!.dispatch('input');
    expect(count?.textContent).toBe('2 of 8');
    expect(wrap.querySelectorAll('tbody tr').map(tr => tr.children[1]?.textContent?.trim())).toEqual([
      'Northern Star Charts',
      'Atlas of Lighthouses'
    ]);

    // Calm zero-match empty-filter row
    search!.value = 'nonexistent-shelf';
    search!.dispatch('input');
    expect(count?.textContent).toBe('0 of 8');
    const emptyCell = wrap.querySelector('.lego-table-empty-cell');
    expect(emptyCell?.textContent).toBe('No matching rows for this filter.');
    expect(emptyCell?.getAttribute('colspan')).toBe('4');

    // Clearing filter restores all 8 rows without mutating input array
    search!.value = '';
    search!.dispatch('input');
    expect(count?.textContent).toBe('8 of 8');
    expect(wrap.querySelectorAll('tbody tr')).toHaveLength(8);
    expect(libraryRows).toEqual(snapshot);
  });

  it('keeps compact tables (< 6 rows) free of unnecessary filter chrome while retaining click-to-sort', () => {
    const compactRows = libraryRows.slice(0, 4);
    const wrap = drawLego({
      lego: 'ui.table@1',
      title: 'Short shelf',
      columns: readingColumns
    }, compactRows) as unknown as FakeElement;

    expect(wrap.querySelector('.lego-table-toolbar')).toBeNull();
    expect(wrap.querySelector('input.lego-table-search')).toBeNull();
    expect(wrap.querySelector('.lego-table-count')).toBeNull();
    expect(wrap.querySelectorAll('tbody tr')).toHaveLength(4);
    expect(wrap.querySelectorAll('thead th button.lego-table-sort')).toHaveLength(4);
  });

  it('adds tabular-nums and accessible progressbar ARIA attributes across KPI and progress legos', () => {
    const kpi = drawLego({
      lego: 'ui.kpi@1',
      valueField: 'pages',
      unit: 'pages',
      options: { aggregation: 'sum', delta: 'absolute', deltaGood: 'up' }
    }, libraryRows.slice(0, 3)) as unknown as FakeElement;

    expect(kpi.querySelector('.compose-kpi')?.style.getPropertyValue('font-variant-numeric')).toBe('tabular-nums');
    expect(kpi.querySelector('.kpi-delta')?.style.getPropertyValue('font-variant-numeric')).toBe('tabular-nums');

    const progress = drawLego({
      lego: 'ui.progress@1',
      valueField: 'pages',
      unit: 'pages',
      target: 200
    }, [{ on_date: '2026-11-29', pages: 120 }]) as unknown as FakeElement;

    const track = progress.querySelector('.compose-bar-track')!;
    expect(track.getAttribute('role')).toBe('progressbar');
    expect(track.getAttribute('aria-valuemin')).toBe('0');
    expect(track.getAttribute('aria-valuemax')).toBe('200');
    expect(track.getAttribute('aria-valuenow')).toBe('120');
    expect(progress.querySelector('.compose-kpi')?.style.getPropertyValue('font-variant-numeric')).toBe('tabular-nums');

    const missingProgress = drawLego({
      lego: 'ui.progress@1',
      valueField: 'pages',
      unit: 'pages',
      target: 200
    }, [{ on_date: '2026-11-29', pages: null }]) as unknown as FakeElement;
    expect(missingProgress.dataset.state).toBe('empty');
    expect(missingProgress.querySelector('.compose-bar-track')?.getAttribute('aria-valuenow')).toBeNull();

    const ring = drawLego({
      lego: 'ui.ring@1',
      valueField: 'pages',
      unit: 'pages',
      target: 100
    }, [{ on_date: '2026-11-29', pages: 65 }]) as unknown as FakeElement;
    expect(ring.querySelector('.compose-ring')?.getAttribute('role')).toBe('progressbar');
    expect(ring.querySelector('.compose-ring')?.getAttribute('aria-valuenow')).toBe('65');
    expect(ring.querySelector('.compose-ring')?.getAttribute('aria-valuemax')).toBe('100');

    const countdown = drawLego({
      lego: 'ui.countdown@1',
      valueField: 'pages',
      unit: 'pages',
      target: 300,
      options: { aggregation: 'sum' }
    }, libraryRows.slice(0, 2)) as unknown as FakeElement;
    const countdownBar = countdown.querySelector('.compose-bar-track')!;
    expect(countdownBar.getAttribute('role')).toBe('progressbar');
    expect(countdownBar.getAttribute('aria-valuenow')).toBe('160');
    expect(countdownBar.getAttribute('aria-valuemax')).toBe('300');
  });

  it('preloads critical ES modules in personal-dashboard.html and provides Keychain autocomplete in index.html', () => {
    const dashboardHtml = readFileSync(join(publicDir, 'personal-dashboard.html'), 'utf8');
    const requiredPreloads = [
      '/personal-compose.js?v=m30',
      '/mobile-offline-queue.js',
      '/legos/draw.js',
      '/legos/common.js',
      '/legos/format.js',
      '/legos/table.js',
      '/legos/numbers.js',
      '/legos/line.js',
      '/legos/bars.js'
    ];

    for (const href of requiredPreloads) {
      expect(dashboardHtml).toContain(`<link rel="modulepreload" href="${href}">`);
      const diskPath = join(publicDir, href.split('?')[0]!);
      expect(existsSync(diskPath), `missing preloaded module ${diskPath}`).toBe(true);
    }

    // Preserves versioned stylesheet & entry module tags
    expect(dashboardHtml).toMatch(/href="\/personal-dashboard\.css\?v=m\d+"/);
    expect(dashboardHtml).toMatch(/href="\/personal-compose\.css\?v=m\d+"/);
    expect(dashboardHtml).toMatch(/href="\/personal-chat-chart\.css\?v=m\d+"/);
    expect(dashboardHtml).toMatch(/src="\/personal-dashboard\.js\?v=m\d+"/);

    const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');
    expect(indexHtml).toMatch(/<input[^>]*name="username"[^>]*autocomplete="username"/);
    expect(indexHtml).toMatch(/<input[^>]*name="password"[^>]*autocomplete="current-password"/);

    const stylesCss = readFileSync(join(publicDir, 'styles.css'), 'utf8');
    const trackerCss = readFileSync(join(publicDir, 'tracker-demo.css'), 'utf8');
    const chartCss = readFileSync(join(publicDir, 'personal-chat-chart.css'), 'utf8');
    expect(stylesCss).toContain('prefers-reduced-motion: reduce');
    expect(trackerCss).toContain('prefers-reduced-motion: reduce');
    expect(chartCss).toContain('.lego-table-search');
    expect(chartCss).toContain('tabular-nums');
  });
});
