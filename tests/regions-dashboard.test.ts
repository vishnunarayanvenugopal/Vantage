import { beforeEach, describe, expect, it } from 'vitest';
import { drawRegions } from '../apps/health-web/public/legos/regions.js';
import { validatePageSpec } from '../apps/health-web/src/page-spec.js';

type Listener = (event: FakeEvent) => void;

type FakeEvent = {
  type: string;
  target?: FakeElement;
  key?: string;
  preventDefault: () => void;
};

class FakeText {
  nodeType = 3;
  parentElement: FakeElement | null = null;
  textContent: string;
  constructor(text: string) {
    this.textContent = text;
  }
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
  title = '';
  tabIndex = -1;
  colSpan = 1;
  dataset: Record<string, string | undefined>;
  classList: {
    add: (...names: string[]) => void;
    remove: (...names: string[]) => void;
    contains: (name: string) => boolean;
    toggle: (name: string, force?: boolean) => boolean;
  };
  style: {
    setProperty: (name: string, val: string) => void;
    getPropertyValue: (name: string) => string;
  };

  constructor(tag: string, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    this.tagName = tag.toLowerCase();
    this.namespaceURI = namespaceURI;
    const attrs = this.attrs;
    const styles = this.styles;
    this.dataset = new Proxy({}, {
      get(_, prop: string) {
        return attrs.get(`data-${toKebab(prop)}`);
      },
      set(_, prop: string, val: string) {
        attrs.set(`data-${toKebab(prop)}`, String(val));
        return true;
      },
      deleteProperty(_, prop: string) {
        attrs.delete(`data-${toKebab(prop)}`);
        return true;
      },
      ownKeys() {
        return [...attrs.keys()]
          .filter(key => key.startsWith('data-'))
          .map(key => toCamel(key.slice(5)));
      },
      getOwnPropertyDescriptor(_, prop: string) {
        const key = `data-${toKebab(prop)}`;
        if (!attrs.has(key)) return undefined;
        return { configurable: true, enumerable: true, value: attrs.get(key) };
      }
    });

    this.classList = {
      add: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const name of names) if (name) set.add(name);
        this.className = [...set].join(' ');
      },
      remove: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.delete(name);
        this.className = [...set].join(' ');
      },
      contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
      toggle: (name: string, force?: boolean) => {
        const has = this.classList.contains(name);
        const next = force ?? !has;
        if (next) this.classList.add(name);
        else this.classList.remove(name);
        return next;
      }
    };

    this.style = {
      setProperty: (name: string, val: string) => { styles.set(name, String(val)); },
      getPropertyValue: (name: string) => styles.get(name) ?? ''
    };
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }

  set className(val: string) {
    if (val) this.attrs.set('class', val);
    else this.attrs.delete('class');
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  set id(val: string) {
    if (val) this.attrs.set('id', val);
    else this.attrs.delete('id');
  }

  get hidden(): boolean {
    return this.attrs.has('hidden');
  }

  set hidden(val: boolean) {
    if (val) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
  }

  get children(): FakeElement[] {
    return this.childrenList.filter((child): child is FakeElement => child instanceof FakeElement);
  }

  get textContent(): string {
    return this.childrenList.map(child => child.textContent).join('');
  }

  set textContent(val: string) {
    this.childrenList = val === '' ? [] : [new FakeText(String(val))];
  }

  set innerHTML(markup: string) {
    this.childrenList = [];
    parseMarkupInto(this, markup);
  }

  get innerHTML(): string {
    return this.textContent;
  }

  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force ?? !this.attrs.has(name);
    if (next) this.attrs.set(name, '');
    else this.attrs.delete(name);
    return next;
  }

  append(...items: Array<FakeElement | FakeText | string>) {
    for (const item of items) {
      if (typeof item === 'string') {
        const textNode = new FakeText(item);
        textNode.parentElement = this;
        this.childrenList.push(textNode);
      } else {
        if (item.parentElement) {
          item.parentElement.childrenList = item.parentElement.childrenList.filter(existing => existing !== item);
        }
        item.parentElement = this;
        this.childrenList.push(item);
      }
    }
  }

  replaceChildren(...items: Array<FakeElement | FakeText | string>) {
    for (const child of this.childrenList) child.parentElement = null;
    this.childrenList = [];
    this.append(...items);
  }

  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(partial: { type: string; key?: string; target?: FakeElement }) {
    const event: FakeEvent = {
      type: partial.type,
      target: partial.target ?? this,
      ...(partial.key !== undefined ? { key: partial.key } : {}),
      preventDefault: () => {}
    };
    for (const fn of this.listeners.get(partial.type) ?? []) fn(event);
    if (partial.type === 'click' && typeof this.onclick === 'function') this.onclick(event);
  }

  click() {
    this.dispatchEvent({ type: 'click', target: this });
  }

  closest(selector: string): FakeElement | null {
    const walk = (node: FakeElement | null): FakeElement | null => {
      if (!node) return null;
      return matchesSelector(node, selector) ? node : walk(node.parentElement);
    };
    return walk(this);
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const branches = selector.split(',').map(part => part.trim()).filter(Boolean);
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      for (const child of el.children) {
        if (branches.some(branch => matchesChain(child, branch))) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function matchesSimple(el: FakeElement, token: string): boolean {
  let rest = token.trim();
  const attrPattern = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = attrPattern.exec(token)) !== null) {
    const attrName = attrMatch[1]!;
    const attrVal = attrMatch[2];
    if (!el.hasAttribute(attrName)) return false;
    if (attrVal !== undefined && el.getAttribute(attrName) !== attrVal) return false;
  }
  rest = rest.replace(attrPattern, '');

  const idPattern = /#([a-zA-Z0-9_-]+)/g;
  let idMatch: RegExpExecArray | null;
  while ((idMatch = idPattern.exec(rest)) !== null) {
    if (el.id !== idMatch[1]) return false;
  }
  rest = rest.replace(idPattern, '');

  const classPattern = /\.([a-zA-Z0-9_-]+)/g;
  let classMatch: RegExpExecArray | null;
  while ((classMatch = classPattern.exec(rest)) !== null) {
    if (!el.classList.contains(classMatch[1]!)) return false;
  }
  rest = rest.replace(classPattern, '').trim();

  if (rest && rest !== '*' && el.tagName !== rest.toLowerCase()) return false;
  return true;
}

function matchesChain(el: FakeElement, chain: string): boolean {
  const parts = chain.trim().match(/(?:\[[^\]]*\]|\S)+/g) ?? [];
  if (!parts.length) return false;
  if (!matchesSimple(el, parts[parts.length - 1]!)) return false;
  let idx = parts.length - 2;
  let ancestor = el.parentElement;
  while (idx >= 0 && ancestor) {
    if (matchesSimple(ancestor, parts[idx]!)) idx -= 1;
    ancestor = ancestor.parentElement;
  }
  return idx < 0;
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  return selector.split(',').some(branch => matchesChain(el, branch));
}

function parseMarkupInto(parent: FakeElement, markup: string) {
  const stack: FakeElement[] = [parent];
  const tagRe = /<\/?([a-zA-Z0-9:_-]+)([^>]*?)(\/?)>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(markup)) !== null) {
    const textBefore = markup.slice(lastIndex, match.index);
    if (textBefore.trim()) stack[stack.length - 1]!.append(textBefore);
    lastIndex = tagRe.lastIndex;

    const full = match[0];
    const tag = match[1]!;
    const attrText = match[2] ?? '';
    const selfClosing = match[3] === '/';

    if (full.startsWith('</')) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    const ns = tag === 'svg' || stack[stack.length - 1]!.namespaceURI === 'http://www.w3.org/2000/svg'
      ? 'http://www.w3.org/2000/svg'
      : 'http://www.w3.org/1999/xhtml';
    const element = new FakeElement(tag, ns);
    const attrRe = /([a-zA-Z0-9:_-]+)\s*=\s*"([^"]*)"/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrText)) !== null) {
      element.setAttribute(am[1]!, am[2]!);
    }
    stack[stack.length - 1]!.append(element);
    if (!selfClosing) stack.push(element);
  }
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    getElementById: (id: string) => (id === 'day' ? { value: '2026-11-28' } : null)
  };
});

describe('regions bodybuilding dashboard', () => {
  it('validates muscleTargets alongside weeklyTarget on ui.region-map@1', () => {
    const spec = validatePageSpec({
      schemaVersion: 1,
      title: 'Training coverage',
      queries: [{ id: 'sets', source: 'tables.query@1', params: { name: 'Lifts' } }],
      components: [
        { id: 'h', lego: 'ui.heading@1', text: 'Training coverage', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
        {
          id: 'map',
          lego: 'ui.region-map@1',
          title: 'Muscle map',
          tracker: 'Lifts',
          query: 'sets',
          options: { weeklyTarget: 10, muscleTargets: { Lats: 20, 'Middle chest': 12 } },
          placement: { row: 2, column: 1, span: 12, mobileSpan: 12 }
        }
      ]
    });
    expect(spec.components[1]?.options).toEqual({
      weeklyTarget: 10,
      muscleTargets: { Lats: 20, 'Middle chest': 12 }
    });
  });

  it('auto-selects highest-exposure muscle and applies muscleTargets consistently to SVG data-band and table', () => {
    const root = drawRegions(
      {
        options: {
          weeklyTarget: 10,
          muscleTargets: { 'Middle chest': 20 }
        }
      },
      [
        // Middle chest: 6 effective sets. With weeklyTarget=10 -> ratio 0.6 -> band 3,
        // but with muscleTargets['Middle chest']=20 -> ratio 0.3 -> band 2 (Moderate)!
        ...Array.from({ length: 6 }, () => ({
          on_date: '2026-11-28',
          muscle: 'Middle chest',
          exercise: 'Bench press',
          load: 80,
          reps: 8
        })),
        // Lats: 3 effective sets against fallback weeklyTarget=10 -> ratio 0.3 -> band 2
        ...Array.from({ length: 3 }, () => ({
          on_date: '2026-11-27',
          muscle: 'Lats',
          exercise: 'Barbell row',
          load: 70,
          reps: 10
        }))
      ]
    ) as unknown as FakeElement;

    // Highest exposure is Middle chest (6 > 3), so it should be auto-selected on initial load
    const inspectorHeading = root.querySelector('.region-muscle-head h3');
    expect(inspectorHeading?.textContent).toBe('Middle chest');

    const chestPaths = root.querySelectorAll('[data-shape="Middle chest"]');
    expect(chestPaths.length).toBeGreaterThan(0);
    for (const path of chestPaths) {
      expect(path.dataset.selected).toBe('true');
      expect(path.dataset.band).toBe('2');
    }

    // Check distribution table row for Middle chest matches SVG band="2"
    const chestRow = root.querySelector('.region-dist-row[data-muscle="Middle chest"]');
    expect(chestRow?.getAttribute('aria-selected')).toBe('true');
    const chestTablePill = chestRow?.querySelector('.region-pill');
    expect(chestTablePill?.dataset.band).toBe('2');
    expect(chestTablePill?.textContent).toBe('Moderate');
  });

  it('clicking a distribution table row selects the muscle on the SVG and updates the Muscle inspector tab', () => {
    const root = drawRegions(
      { options: { weeklyTarget: 10 } },
      [
        { on_date: '2026-11-28', muscle: 'Middle chest', exercise: 'Bench press', load: 80, reps: 8 },
        { on_date: '2026-11-28', muscle: 'Middle chest', exercise: 'Bench press', load: 80, reps: 8 },
        { on_date: '2026-11-27', muscle: 'Lats', exercise: 'Lat pulldown', load: 65, reps: 10 }
      ]
    ) as unknown as FakeElement;

    // Switch to Strength tab first to confirm clicking a table row switches back to Muscle tab
    root.querySelector('button[data-tab="strength"]')?.click();
    expect(root.querySelector('button[data-tab="strength"]')?.getAttribute('aria-selected')).toBe('true');

    const latsRow = root.querySelector('.region-dist-row[data-muscle="Lats"]');
    expect(latsRow).not.toBeNull();
    latsRow!.click();

    expect(root.querySelector('button[data-tab="muscle"]')?.getAttribute('aria-selected')).toBe('true');
    expect(root.querySelector('.region-muscle-head h3')?.textContent).toBe('Lats');

    const latsPaths = root.querySelectorAll('[data-shape="Lats"]');
    expect(latsPaths.length).toBeGreaterThan(0);
    expect(latsPaths.every(path => path.dataset.selected === 'true')).toBe(true);
    expect(root.querySelectorAll('[data-shape="Middle chest"]').every(path => path.dataset.selected === 'false')).toBe(true);
    expect(root.querySelector('.region-dist-row[data-muscle="Lats"]')?.getAttribute('aria-selected')).toBe('true');
  });

  it('displays reps (BW) instead of a dash for bodyweight-only sets in both inspector and distribution table', () => {
    const root = drawRegions(
      { options: { weeklyTarget: 10 } },
      [
        { on_date: '2026-11-28', muscle: 'Lats', exercise: 'Pull-up', load: 0, reps: 12 },
        { on_date: '2026-11-28', muscle: 'Lats', exercise: 'Pull-up', reps: 12 }
      ]
    ) as unknown as FakeElement;

    // Selected muscle inspector (auto-selected Lats)
    expect(root.querySelector('.region-muscle-head h3')?.textContent).toBe('Lats');
    expect(root.querySelector('.region-tab-body')?.textContent).toContain('24 reps (BW)');

    // Training distribution row for Lats
    const latsRow = root.querySelector('.region-dist-row[data-muscle="Lats"]');
    expect(latsRow?.textContent).toContain('24 reps (BW)');
  });

  it('switches across Muscle, Strength, and Balance & sessions tabs and includes collapsible methodology notes', () => {
    const root = drawRegions(
      { options: { weeklyTarget: 10 } },
      [
        { on_date: '2026-11-24', muscle: 'Middle chest', exercise: 'Bench press', load: 77.5, reps: 8, rpe: 8 },
        { on_date: '2026-11-28', muscle: 'Middle chest', exercise: 'Bench press', load: 80, reps: 8, rpe: 8.5 },
        { on_date: '2026-11-28', muscle: 'Middle chest', exercise: 'Bench press', load: 80, reps: 8, rpe: 9 },
        { on_date: '2026-11-27', muscle: 'Lats', exercise: 'Row', load: 70, reps: 10, rpe: 8 }
      ]
    ) as unknown as FakeElement;

    // Inline heat legend bar under figure
    expect(root.querySelectorAll('.region-heat-bar .region-swatch')).toHaveLength(5);

    // Tab 2: Strength with SVG progression line + vs prior session delta
    root.querySelector('button[data-tab="strength"]')?.click();
    const strengthText = root.querySelector('.region-tab-body')?.textContent ?? '';
    expect(strengthText).toContain('80 × 8');
    expect(strengthText).toContain('+2.5 load');
    expect(strengthText).toContain('vs 2026-11-24');
    const chartSvg = root.querySelector('.region-chart-svg');
    expect(chartSvg).not.toBeNull();
    expect(chartSvg?.querySelectorAll('circle.region-chart-dot')).toHaveLength(2);

    // Tab 3: Balance & sessions with balance pairs, recovery context, and duplicate warning
    root.querySelector('button[data-tab="balance"]')?.click();
    const balanceText = root.querySelector('.region-tab-body')?.textContent ?? '';
    expect(balanceText).toContain('Front vs Back');
    expect(balanceText).toContain('Push vs Pull');
    expect(balanceText).toContain('Upper vs Lower');
    expect(balanceText).toContain('Quads vs Hamstrings & Glutes');
    expect(balanceText).toContain('Recovery context');
    expect(balanceText).toContain('Recent sessions');
    expect(balanceText).toContain('Bench press 80×8 (×2)');

    // Collapsible methodology & attribution <details>
    const details = root.querySelector('details.region-notes');
    expect(details).not.toBeNull();
    expect(details?.querySelector('summary')?.textContent).toBe('How volume, heat bands & strength estimates work');
    expect(details?.textContent).toContain('OpenStax');
    expect(details?.textContent).toContain('Days since a session are calendar time, not a recovery score');
  });

  it('shows 4 KPI cards, live status banner, unilateral Left/Right split, and preserves selection across period changes', () => {
    const root = drawRegions(
      { options: { weeklyTarget: 10 } },
      [
        { on_date: '2026-11-28', muscle: 'Biceps', side: 'left', exercise: 'Curl', load: 16, reps: 10 },
        { on_date: '2026-11-28', muscle: 'Biceps', side: 'right', exercise: 'Curl', load: 16, reps: 10 },
        { on_date: '2026-11-10', muscle: 'Triceps', exercise: 'Pushdown', load: 25, reps: 12 }
      ]
    ) as unknown as FakeElement;

    const kpis = root.querySelectorAll('.region-card');
    expect(kpis).toHaveLength(4);
    expect(kpis[0]?.textContent).toContain('1 / 18');

    // Live status pill above figure reflects selected muscle
    expect(root.querySelector('.region-hover')?.textContent).toContain('Biceps · 1 / 10 effective sets');
    // Left / Right unilateral split rendered in Muscle tab
    expect(root.querySelector('.region-tab-body')?.textContent).toContain('Left 1');
    expect(root.querySelector('.region-tab-body')?.textContent).toContain('Right 1');

    // Select Calves (0 sets), then switch to 30 days: selection stays Calves while Triceps joins trained count
    root.querySelector('.region-dist-row[data-muscle="Calves"]')?.click();
    expect(root.querySelector('.region-muscle-head h3')?.textContent).toBe('Calves');

    root.querySelector('button[data-range="30"]')?.click();
    expect(root.querySelector('.region-muscle-head h3')?.textContent).toBe('Calves');
    expect(root.querySelectorAll('.region-card')[0]?.textContent).toContain('2 / 18');
  });

  it('keeps untrained figure completely unselected when empty, infers muscles + effort words, and opens inspector on click', () => {
    const emptyRoot = drawRegions({ options: { weeklyTarget: 4 } }, []) as unknown as FakeElement;
    expect(emptyRoot.querySelector('.region-stage')?.dataset.highlight).toBe('heatmap');
    expect(emptyRoot.querySelector('.region-board')?.dataset.inspected).toBe('false');
    expect(emptyRoot.querySelector('.region-hover')?.textContent).toContain('No muscles trained in this period');
    expect(emptyRoot.querySelectorAll('[data-shape]').every(p => p.dataset.selected === 'false' && p.dataset.band === '0')).toBe(true);

    const trainedRoot = drawRegions(
      { options: { weeklyTarget: 4 } },
      [
        { on_date: '2026-11-26', exercise: 'Bench press', effectiveness: 'trained until burn', load: 60 },
        { on_date: '2026-11-28', exercise: 'Bench press', effectiveness: 'fully tired', load: 65 }
      ]
    ) as unknown as FakeElement;
    // Diagram-first by default until clicked
    expect(trainedRoot.querySelector('.region-board')?.dataset.inspected).toBe('false');
    // Bench press inferred Middle chest + Front delts + Triceps with high effort
    const chestBand = Number(trainedRoot.querySelector('[data-shape="Middle chest"]')?.dataset.band ?? 0);
    expect(chestBand).toBeGreaterThanOrEqual(3);
    // Untrained Lats remains band 0
    expect(trainedRoot.querySelector('[data-shape="Lats"]')?.dataset.band).toBe('0');
    // Overall progress chart rendered for 2+ dates
    expect(trainedRoot.querySelector('.region-overview-strip .region-chart-svg')).not.toBeNull();
    // Clicking a muscle opens inspector details
    trainedRoot.querySelector('[data-shape="Middle chest"]')?.onclick?.({ type: 'click', preventDefault: () => {} });
    expect(trainedRoot.querySelector('.region-board')?.dataset.inspected).toBe('true');
  });
});
