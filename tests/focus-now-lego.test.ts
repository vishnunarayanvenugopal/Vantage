import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drawLego } from '../apps/health-web/public/legos/draw.js';
import { drawFocusNow } from '../apps/health-web/public/legos/focus-now.js';
import { drawMatrix } from '../apps/health-web/public/legos/matrix.js';

class FakeElement {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  className = '';
  title = '';
  type = '';
  placeholder = '';
  value = '';
  disabled = false;
  hidden = false;
  open = false;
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
    setProperty: (name: string, val: string) => { this.styles.set(name, val); },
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

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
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

const workshopRows = [
  {
    id: 'row-1',
    _zone: 'UTC',
    on_date: '2026-12-01',
    task_title: 'Plane the oak tabletop edge',
    shelf: 'Woodwork',
    minutes: 45,
    stage: 'Ready',
    repair_note: 'Clamp the board and make two test passes.'
  },
  {
    id: 'row-2',
    on_date: '2026-12-02',
    task_title: 'Stitch linen spine signatures',
    shelf: 'Bookbinding',
    minutes: 25,
    stage: 'Queued',
    repair_note: ''
  },
  {
    id: 'row-3',
    on_date: '2026-12-03',
    task_title: 'Wax brass hinge pins',
    shelf: 'Woodwork',
    minutes: 15,
    stage: 'Done',
    repair_note: 'Beeswax block in top drawer.'
  }
];

describe('ui.focus-now@1 spotlight lego', () => {
  beforeEach(() => {
    installFakeDom();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('spotlights one item at a time, tucks the rest in a closed queue, and rotates on Not now without mutating rows', () => {
    const snapshot = structuredClone(workshopRows);
    const drawn = drawLego({
      lego: 'ui.focus-now@1',
      labelField: 'task_title',
      groupField: 'shelf',
      durationField: 'minutes',
      noteField: 'repair_note',
      options: { subtitle: 'Open the bench and begin.' }
    }, workshopRows) as unknown as FakeElement;

    expect(drawn).not.toBeNull();
    expect(drawn.dataset.state).toBe('ready');
    expect(drawn.querySelector('.focus-now-title')?.textContent).toBe('Plane the oak tabletop edge');
    expect(drawn.querySelector('.focus-now-pill')?.textContent).toBe('Woodwork');
    expect(drawn.querySelector('.focus-now-duration')?.textContent).toBe('45 min');
    expect(drawn.querySelector('.focus-now-subtitle')?.textContent).toBe('Clamp the board and make two test passes.');

    const queue = drawn.querySelector('.focus-now-queue')!;
    expect(queue.open).toBe(false);
    expect(queue.querySelector('summary')?.textContent).toBe('Later in queue (2)');
    expect(queue.querySelectorAll('.focus-now-queue-name').map(el => el.textContent)).toEqual([
      'Stitch linen spine signatures',
      'Wax brass hinge pins'
    ]);

    drawn.querySelector('.focus-now-skip')!.click();
    expect(drawn.querySelector('.focus-now-title')?.textContent).toBe('Stitch linen spine signatures');
    expect(drawn.querySelector('.focus-now-pill')?.textContent).toBe('Bookbinding');
    expect(drawn.querySelector('.focus-now-duration')?.textContent).toBe('25 min');
    // Falls back to options.subtitle when row noteField is blank
    expect(drawn.querySelector('.focus-now-subtitle')?.textContent).toBe('Open the bench and begin.');

    drawn.querySelector('.focus-now-skip')!.click();
    expect(drawn.querySelector('.focus-now-title')?.textContent).toBe('Wax brass hinge pins');

    drawn.querySelector('.focus-now-skip')!.click();
    expect(drawn.querySelector('.focus-now-title')?.textContent).toBe('Plane the oak tabletop edge');
    expect(workshopRows).toEqual(snapshot);
  });

  it('runs a frictionless 2-minute countdown with start, pause, resume, and complete states', () => {
    const drawn = drawFocusNow({
      labelField: 'task_title',
      groupField: 'shelf',
      durationField: 'minutes'
    }, [workshopRows[0]!]) as unknown as FakeElement;

    expect(drawn.querySelector('.focus-now-skip')).toBeNull();
    expect(drawn.querySelector('.focus-now-queue')).toBeNull();

    const startBtn = drawn.querySelector('.focus-now-start')!;
    expect(startBtn.textContent).toBe('▶ 2-min start');
    expect(startBtn.getAttribute('aria-pressed')).toBe('false');

    startBtn.click();
    expect(startBtn.textContent).toBe('⏸ 2:00');
    expect(startBtn.getAttribute('aria-pressed')).toBe('true');

    vi.advanceTimersByTime(35_000);
    expect(startBtn.textContent).toBe('⏸ 1:25');

    startBtn.click();
    expect(startBtn.textContent).toBe('▶ Resume 1:25');
    expect(startBtn.getAttribute('aria-pressed')).toBe('false');

    vi.advanceTimersByTime(15_000);
    expect(startBtn.textContent).toBe('▶ Resume 1:25');

    startBtn.click();
    vi.advanceTimersByTime(85_000);
    expect(startBtn.textContent).toBe('✓ Started — keep going');
    expect(startBtn.dataset.timerState).toBe('done');
  });

  it('renders a calm empty state when there are no active rows', () => {
    const empty = drawFocusNow({
      labelField: 'task_title',
      options: { emptyText: 'Bench is clear for today.' }
    }, []) as unknown as FakeElement;
    expect(empty.dataset.state).toBe('empty');
    expect(empty.querySelector('.focus-now-empty')?.textContent).toBe('Bench is clear for today.');
  });
});

describe('ui.matrix@1 row filter pills and humanized detail drawer', () => {
  beforeEach(() => {
    installFakeDom();
  });

  it('renders All + row group pills, filters rows on tap, and humanizes detail fields', () => {
    const matrix = drawMatrix({
      rowField: 'shelf',
      columnField: 'stage',
      labelField: 'task_title',
      statusField: 'stage',
      options: { axisOrder: '; Ready, Queued, Done' }
    }, workshopRows) as unknown as FakeElement;

    const pills = matrix.querySelectorAll('.matrix-pill');
    expect(pills.map(pill => pill.textContent)).toEqual(['All', 'Woodwork', 'Bookbinding']);
    expect(pills[0]?.getAttribute('aria-pressed')).toBe('true');

    // Header line + 2 row group lines
    expect(matrix.querySelectorAll('.matrix-line')).toHaveLength(3);

    // Tap "Woodwork" pill -> focuses board on Woodwork only
    pills[1]!.click();
    const updatedPills = matrix.querySelectorAll('.matrix-pill');
    expect(updatedPills[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(updatedPills[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(matrix.querySelectorAll('.matrix-line')).toHaveLength(2);
    expect(matrix.querySelectorAll('.matrix-card').map(card => card.querySelector('strong')?.textContent)).toEqual([
      'Plane the oak tabletop edge',
      'Wax brass hinge pins'
    ]);

    // Tap a card -> detail drawer opens with humanized labels and hides internal/empty fields
    const detail = matrix.querySelector('.matrix-detail')!;
    expect(detail.hidden).toBe(true);
    matrix.querySelector('.matrix-card')!.click();
    expect(detail.hidden).toBe(false);
    expect(detail.querySelector('h3')?.textContent).toBe('Plane the oak tabletop edge');
    expect(detail.querySelector('.matrix-status-pill')?.textContent).toBe('Ready');

    const labels = detail.querySelectorAll('dt').map(dt => dt.textContent);
    expect(labels).toContain('on date');
    expect(labels).toContain('repair note');
    expect(labels).not.toContain('id');
    expect(labels).not.toContain('_zone');
    expect(labels).not.toContain('on_date');

    // Tap "All" pill -> restores both row groups
    matrix.querySelectorAll('.matrix-pill')[0]!.click();
    expect(matrix.querySelectorAll('.matrix-line')).toHaveLength(3);
  });
});
