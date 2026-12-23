import { beforeEach, describe, expect, it } from 'vitest';
import { drawRegions } from '../apps/health-web/public/legos/regions.js';
import { validatePageSpec } from '../apps/health-web/src/page-spec.js';

type Listener = (event: FakeEvent) => void;
type FakeEvent = { type: string; target?: FakeElement; key?: string; preventDefault: () => void };

class FakeText {
  nodeType = 3;
  parentElement: FakeElement | null = null;
  textContent: string;
  constructor(text: string) { this.textContent = text; }
}

function toKebab(prop: string): string {
  return prop.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
}
function toCamel(attr: string): string {
  return attr.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

class FakeElement {
  nodeType = 1;
  tagName: string;
  namespaceURI: string;
  parentElement: FakeElement | null = null;
  childrenList: Array<FakeElement | FakeText> = [];
  attrs = new Map<string, string>();
  styles = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  onclick: ((event: FakeEvent) => void) | null = null;
  type = '';
  value = '';
  placeholder = '';
  tabIndex = -1;
  colSpan = 1;
  dataset: Record<string, string | undefined>;
  classList: {
    add: (...names: string[]) => void;
    contains: (name: string) => boolean;
  };
  style: { setProperty: (name: string, val: string) => void };

  constructor(tag: string, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    this.tagName = tag.toLowerCase();
    this.namespaceURI = namespaceURI;
    const attrs = this.attrs;
    const styles = this.styles;
    this.dataset = new Proxy({}, {
      get(_, prop: string) { return attrs.get(`data-${toKebab(prop)}`); },
      set(_, prop: string, val: string) { attrs.set(`data-${toKebab(prop)}`, String(val)); return true; },
      deleteProperty(_, prop: string) { attrs.delete(`data-${toKebab(prop)}`); return true; }
    });
    this.classList = {
      add: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const name of names) if (name) set.add(name);
        this.className = [...set].join(' ');
      },
      contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name)
    };
    this.style = { setProperty: (name: string, val: string) => { styles.set(name, String(val)); } };
  }

  get className(): string { return this.attrs.get('class') ?? ''; }
  set className(val: string) { if (val) this.attrs.set('class', val); else this.attrs.delete('class'); }
  get hidden(): boolean { return this.attrs.has('hidden'); }
  set hidden(val: boolean) { if (val) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
  get children(): FakeElement[] { return this.childrenList.filter((c): c is FakeElement => c instanceof FakeElement); }
  get textContent(): string { return this.childrenList.map(c => c.textContent).join(''); }
  set textContent(val: string) { this.childrenList = val === '' ? [] : [new FakeText(String(val))]; }
  setAttribute(name: string, val: string) { this.attrs.set(name, String(val)); }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force ?? !this.attrs.has(name);
    if (next) this.attrs.set(name, ''); else this.attrs.delete(name);
    return next;
  }
  append(...items: Array<FakeElement | FakeText | string>) {
    for (const item of items) {
      if (typeof item === 'string') {
        const t = new FakeText(item);
        t.parentElement = this;
        this.childrenList.push(t);
      } else {
        if (item.parentElement) item.parentElement.childrenList = item.parentElement.childrenList.filter(x => x !== item);
        item.parentElement = this;
        this.childrenList.push(item);
      }
    }
  }
  replaceChildren(...items: Array<FakeElement | FakeText | string>) {
    this.childrenList = [];
    this.append(...items);
  }
  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  click() {
    const ev: FakeEvent = { type: 'click', target: this, preventDefault: () => {} };
    for (const fn of this.listeners.get('click') ?? []) fn(ev);
    if (typeof this.onclick === 'function') this.onclick(ev);
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      for (const child of el.children) {
        if (matches(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function matches(el: FakeElement, selector: string): boolean {
  let rest = selector.trim();
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(selector)) !== null) {
    if (!el.hasAttribute(m[1]!)) return false;
    if (m[2] !== undefined && el.getAttribute(m[1]!) !== m[2]) return false;
  }
  rest = rest.replace(attrRe, '');
  const clsRe = /\.([a-zA-Z0-9_-]+)/g;
  while ((m = clsRe.exec(rest)) !== null) {
    if (!el.classList.contains(m[1]!)) return false;
  }
  rest = rest.replace(clsRe, '').trim();
  if (rest && el.tagName !== rest.toLowerCase()) return false;
  return true;
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    getElementById: (id: string) => (id === 'day' ? { value: '2026-12-18' } : null)
  };
});

describe('generic region progression, dual charts, and untracked gap discovery', () => {
  const customShelves = JSON.stringify([
    { id: 'Top shelf', d: 'M10,10 L90,10 L90,40 L10,40 Z', aliases: ['east wing'] },
    { id: 'Middle shelf', d: 'M10,50 L90,50 L90,80 L10,80 Z', aliases: ['east wing'] },
    { id: 'Archive bay', d: 'M10,90 L90,90 L90,120 L10,120 Z' }
  ]);

  it('validates new progression options on ui.region-map@1', () => {
    const spec = validatePageSpec({
      schemaVersion: 1,
      title: 'Reading shelves',
      queries: [{ id: 'q', source: 'tables.query@1', params: { name: 'Reading' } }],
      components: [
        {
          id: 'h',
          lego: 'ui.heading@1',
          text: 'Reading shelves',
          placement: { row: 1, column: 1, span: 12, mobileSpan: 12 }
        },
        {
          id: 'map',
          lego: 'ui.region-map@1',
          title: 'Shelf map',
          tracker: 'Reading',
          query: 'q',
          options: {
            regions: customShelves,
            regionField: 'shelf',
            itemField: 'book',
            loadField: 'difficulty',
            loadUnit: 'lvl',
            countField: 'chapters',
            countUnit: 'ch',
            intensityFactor: 0.033333,
            stepTriggerCount: 10,
            stepTriggerSets: 3,
            stepIncrement: 2.5
          },
          placement: { row: 2, column: 1, span: 12, mobileSpan: 12 }
        }
      ]
    });
    expect(spec.components[1]?.options?.loadField).toBe('difficulty');
    expect(spec.components[1]?.options?.intensityFactor).toBe(0.033333);
  });

  it('resolves multi-shape aliases, computes Hold vs Step-up readiness, switches dual chart, and highlights untracked gaps', () => {
    const root = drawRegions(
      {
        unit: 'entries',
        options: {
          regions: customShelves,
          regionField: 'shelf',
          itemField: 'book',
          loadField: 'difficulty',
          loadUnit: 'lvl',
          countField: 'chapters',
          countUnit: 'ch',
          noteField: 'note',
          intensityFactor: 1 / 30,
          stepTriggerCount: 10,
          stepTriggerSets: 3,
          stepIncrement: 2.5,
          regionSuggestions: JSON.stringify({
            'Archive bay': ['History volume I · 3 × 10 ch']
          })
        }
      },
      [
        { on_date: '2026-12-18', shelf: 'East wing', book: 'Atlas', difficulty: 12.5, chapters: 3, note: 'dense section' },
        { on_date: '2026-12-18', shelf: 'East wing', book: 'Atlas', difficulty: 10, chapters: 9 },
        { on_date: '2026-12-18', shelf: 'East wing', book: 'Atlas', difficulty: 10, chapters: 9 },
        { on_date: '2026-12-18', shelf: 'East wing', book: 'Atlas', difficulty: 10, chapters: 6 }
      ]
    ) as unknown as FakeElement;

    // Multi-shape alias 'East wing' lights up both Top shelf and Middle shelf while Archive bay stays band 0
    expect(Number(root.querySelector('[data-shape="Top shelf"]')?.dataset.band)).toBeGreaterThan(0);
    expect(Number(root.querySelector('[data-shape="Middle shelf"]')?.dataset.band)).toBeGreaterThan(0);
    expect(root.querySelector('[data-shape="Archive bay"]')?.dataset.band).toBe('0');

    // Progression inspector auto-opens and computes Hold 10 lvl verdict (9, 9, 6 -> 0/3 at >=10)
    expect(root.querySelector('.region-board')?.dataset.inspected).toBe('true');
    const holdText = root.querySelector('.region-tab-body')?.textContent ?? '';
    expect(holdText).toContain('Hold 10 lvl');
    expect(holdText).toContain('9, 9, 6');
    expect(holdText).toContain('12.5 lvl');
    expect(holdText).toContain('dense section');

    // Switch to dual Load & ch chart
    const tabs = root.querySelectorAll('.region-tab');
    expect(tabs.length).toBe(3);
    tabs[1]!.click();
    expect(root.querySelectorAll('.region-chart-dot').length).toBe(2);

    // Toggle Untracked gaps mode and click Archive bay
    root.querySelector('button[data-mode="untracked"]')?.click();
    expect(root.querySelector('.region-stage')?.dataset.highlight).toBe('untracked');

    root.querySelector('[data-shape="Archive bay"]')?.click();
    const untrackedText = root.querySelector('.region-tab-body')?.textContent ?? '';
    expect(untrackedText).toContain('Archive bay is untracked in this window');
    expect(untrackedText).toContain('History volume I · 3 × 10 ch');

    // Verify Step-up Ready verdict when 3 entries reach >= 10
    const readyRoot = drawRegions(
      {
        unit: 'entries',
        options: {
          regions: customShelves,
          regionField: 'shelf',
          itemField: 'book',
          loadField: 'difficulty',
          loadUnit: 'lvl',
          countField: 'chapters',
          countUnit: 'ch',
          intensityFactor: 1 / 30,
          stepTriggerCount: 10,
          stepTriggerSets: 3,
          stepIncrement: 2.5
        }
      },
      [
        { on_date: '2026-12-18', shelf: 'Top shelf', book: 'Atlas', difficulty: 10, chapters: 10 },
        { on_date: '2026-12-18', shelf: 'Top shelf', book: 'Atlas', difficulty: 10, chapters: 11 },
        { on_date: '2026-12-18', shelf: 'Top shelf', book: 'Atlas', difficulty: 10, chapters: 10 }
      ]
    ) as unknown as FakeElement;
    expect(readyRoot.querySelector('.region-tab-body')?.textContent ?? '').toContain('✓ Step up +2.5 lvl → 12.5 lvl');
  });

  it('normalizes item spacing/hyphens, picks longest specific match without cross-lighting, and surfaces unmapped items', () => {
    const customShelves = JSON.stringify([
      { id: 'Top shelf', d: 'M10,10 L90,10 L90,50 L10,50 Z' },
      { id: 'Middle shelf', d: 'M10,60 L90,60 L90,100 L10,100 Z' },
      { id: 'Archive bay', d: 'M10,110 L90,110 L90,150 L10,150 Z' }
    ]);
    const itemRegions = JSON.stringify({
      'pull-down': ['Top shelf'],
      'narrow pull down': ['Archive bay'],
      'press': ['Top shelf', 'Middle shelf'],
      'angled press': ['Top shelf']
    });

    const root = drawRegions(
      {
        unit: 'entries',
        options: {
          regions: customShelves,
          itemField: 'item',
          itemRegions,
          aggregation: 'count'
        }
      },
      [
        // Spacing variant "narrow pulldown" should match ONLY 'narrow pull down' -> Archive bay (NOT Top shelf via 'pull-down'!)
        { on_date: '2026-12-18', item: 'Narrow pulldown tool' },
        // "angled press" should match ONLY Top shelf (NOT Middle shelf via shorter 'press'!)
        { on_date: '2026-12-18', item: 'Angled press unit' },
        // Unmapped item should be surfaced cleanly in overviewStrip
        { on_date: '2026-12-18', item: 'Mystery gizmo' }
      ]
    ) as unknown as FakeElement;

    expect(Number(root.querySelector('[data-shape="Archive bay"]')?.dataset.band)).toBeGreaterThan(0);
    expect(Number(root.querySelector('[data-shape="Top shelf"]')?.dataset.band)).toBeGreaterThan(0);
    // Middle shelf must stay band 0 (proving longest-match specificity prevented false cross-lighting!)
    expect(root.querySelector('[data-shape="Middle shelf"]')?.dataset.band).toBe('0');
    expect(root.textContent).toContain('Unmapped items (1): Mystery gizmo (1)');
  });
});
