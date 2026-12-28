import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { computeForecastFromSeries, linearTrend } from '../apps/health-web/src/goal-forecast.js';
import { findCorrelationsFromSeries, pearsonCorrelation } from '../apps/health-web/src/cross-correlations.js';
import { computeCompoundAccrual, resolveAssetValuation } from '../apps/health-web/src/asset-valuation-connector.js';
import { tableSettings } from '../apps/health-web/src/table-settings.js';
import { drawLego } from '../apps/health-web/public/legos/draw.js';

class MinimalDomNode {
  tagName: string;
  namespaceURI: string;
  className = '';
  title = '';
  dataset: Record<string, string> = {};
  children: MinimalDomNode[] = [];
  attrs = new Map<string, string>();
  private ownText = '';
  classList = { add: () => {} };

  constructor(tag: string, ns = 'http://www.w3.org/1999/xhtml') {
    this.tagName = tag;
    this.namespaceURI = ns;
  }
  set textContent(v: string) {
    this.ownText = String(v ?? '');
    this.children = [];
  }
  get textContent(): string {
    return this.ownText + this.children.map(c => c.textContent).join('');
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  append(...items: MinimalDomNode[]) {
    this.children.push(...items);
  }
  querySelector(tag: string): MinimalDomNode | null {
    for (const c of this.children) {
      if (c.tagName.toLowerCase() === tag.toLowerCase()) return c;
      const found = c.querySelector(tag);
      if (found) return found;
    }
    return null;
  }
}

beforeEach(() => {
  (globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new MinimalDomNode(tag),
    createElementNS: (ns: string, tag: string) => new MinimalDomNode(tag, ns)
  };
});

describe('platform intelligence & generic capabilities', () => {
  it('computes exact Goal Trajectory & ETA dates for upward and downward numeric targets', () => {
    // Reading backlog burndown: 500 pages unread -> target <= 100 pages unread, dropping 10 pages/day
    const downward = computeForecastFromSeries({
      tableName: 'Reading Queue',
      label: 'Unread Pages',
      fieldOrFormula: 'unread_pages',
      unit: 'pages',
      comparator: 'at-most',
      period: 'day',
      targetValue: 100,
      anchorDate: '2026-12-25',
      points: [
        // Seven days, so the trend is confident enough for an ETA (see MIN_TREND_DAYS in goal-forecast.ts).
        { day: '2026-12-13', value: 320 },
        { day: '2026-12-15', value: 300 },
        { day: '2026-12-17', value: 280 },
        { day: '2026-12-19', value: 260 },
        { day: '2026-12-21', value: 240 },
        { day: '2026-12-23', value: 220 },
        { day: '2026-12-25', value: 200 }
      ]
    });

    expect(downward).not.toBeNull();
    expect(downward!.status).toBe('on_track');
    expect(downward!.velocityPerWeek).toBeCloseTo(-70, 1);
    expect(downward!.daysRemaining).toBe(10);
    expect(downward!.etaDate).toBe('2027-01-04');

    // Already met target
    const achieved = computeForecastFromSeries({
      tableName: 'Reading',
      label: 'Chapters Completed',
      fieldOrFormula: 'chapters',
      unit: 'ch',
      comparator: 'at-least',
      period: 'all',
      targetValue: 20,
      anchorDate: '2026-12-25',
      points: [
        { day: '2026-12-20', value: 18 },
        { day: '2026-12-25', value: 22 }
      ]
    });
    expect(achieved!.status).toBe('achieved');
    expect(achieved!.daysRemaining).toBe(0);
    expect(linearTrend(downward!.points)!.rSquared).toBeGreaterThan(0.99);
  });

  it('draws the ui.goal-forecast@1 browser Lego block with projection cone and ETA label', () => {
    const el = drawLego(
      {
        id: 'fc-reading',
        lego: 'ui.goal-forecast@1',
        xField: 'on_date',
        yField: 'pages_left',
        target: 50,
        unit: 'pages'
      },
      [
        { on_date: '2026-12-18', pages_left: 190 },
        { on_date: '2026-12-20', pages_left: 170 },
        { on_date: '2026-12-22', pages_left: 150 },
        { on_date: '2026-12-24', pages_left: 130 },
        { on_date: '2026-12-25', pages_left: 120 }
      ]
    );
    expect(el).not.toBeNull();
    expect(el!.dataset.state).toBe('ready');
    expect(el!.textContent).toContain('ETA:');
    expect(el!.querySelector('svg')).not.toBeNull();
    expect(el!.querySelector('polygon')).not.toBeNull();
  });

  it('discovers statistically significant 1-day lag correlations across distinct tables', () => {
    // Table A: Evening Study (minutes) -> Table B: Next-day Quiz Score (points)
    const studyByDay = new Map<string, number>();
    const quizByDay = new Map<string, number>();
    const days = [
      '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14',
      '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'
    ];
    const studyMins = [25, 65, 30, 70, 20, 75, 35, 80, 25, 60];
    for (let i = 0; i < studyMins.length; i += 1) {
      studyByDay.set(days[i]!, studyMins[i]!);
      // Next-day quiz score strongly driven by previous evening's study minutes
      quizByDay.set(days[i + 1]!, 50 + studyMins[i]! * 0.5);
    }

    const corrs = findCorrelationsFromSeries([
      {
        tableId: 't1',
        tableName: 'Study Log',
        fieldName: 'minutes',
        fieldLabel: 'Minutes',
        unit: 'min',
        aggregateMode: 'sum',
        byDay: studyByDay,
        deltaByDay: new Map()
      },
      {
        tableId: 't2',
        tableName: 'Quiz Scores',
        fieldName: 'points',
        fieldLabel: 'Points',
        unit: 'pts',
        aggregateMode: 'latest',
        byDay: quizByDay,
        deltaByDay: new Map()
      }
    ]);

    expect(corrs.length).toBeGreaterThan(0);
    expect(corrs[0]!.lagDays).toBe(1);
    expect(corrs[0]!.r).toBeGreaterThan(0.95);
    expect(corrs[0]!.outcomeWhenHigh).toBeGreaterThan(corrs[0]!.outcomeWhenLow);
    expect(pearsonCorrelation([1, 2, 3, 4, 5, 6], [2, 4, 6, 8, 10, 12])!.r).toBeCloseTo(1, 4);
  });

  it('computes safe deterministic compound accrual & enforces strict input sanitization on quotes', async () => {
    const accrual = computeCompoundAccrual({
      principal: 100_000,
      annualRatePct: 8,
      compoundingPerYear: 4,
      startDate: '2025-12-25',
      asOfDate: '2026-12-25'
    });
    // 100,000 * (1 + 0.02)^4 ~= 108,243.22
    expect(accrual.totalValue).toBeGreaterThan(108_200);
    expect(accrual.totalValue).toBeLessThan(108_300);
    expect(accrual.accruedGain).toBeCloseTo(accrual.totalValue - 100_000, 1);

    // Rejects SSRF / invalid characters on public ticker & AMFI codes before touching network
    await expect(
      resolveAssetValuation({ mode: 'amfi_nav', instrumentCode: '../../etc/passwd' })
    ).rejects.toThrow(/5 or 6 digit/);
    await expect(
      resolveAssetValuation({ mode: 'public_ticker', instrumentCode: 'http://169.254.169.254' })
    ).rejects.toThrow(/disallowed/);
  });

  it('validates per-table sessionRunner and dateAlerts settings cleanly and keeps new generic files subject-free', () => {
    const parsed = tableSettings.parse({
      labelField: 'shelf',
      blocks: [],
      calculations: [],
      sessionRunner: {
        enabled: true,
        groupField: 'shelf',
        sequenceField: 'round_no',
        timerSeconds: 75,
        progression: {
          checkField: 'pages',
          minCount: 3,
          threshold: 12,
          incrementField: 'chapter_level',
          incrementBy: 1
        }
      },
      dateAlerts: [{ field: 'due_on', leadDays: [30, 7, 1, 0], enabled: true }]
    });
    expect(parsed.sessionRunner?.timerSeconds).toBe(75);
    expect(parsed.dateAlerts?.[0]?.field).toBe('due_on');

    // Verify zero subject words exist in any of our newly added generic modules
    const banned = /\b(kcal|protein|nutrient|meal|food|weight|spend|budget|calorie)s?\b/i;
    for (const rel of [
      'apps/health-web/src/goal-forecast.ts',
      'apps/health-web/src/quick-presets.ts',
      'apps/health-web/src/session-runner.ts',
      'apps/health-web/src/cross-correlations.ts',
      'apps/health-web/src/date-watchdog.ts',
      'apps/health-web/src/family-care.ts',
      'apps/health-web/public/legos/forecast.js'
    ]) {
      const txt = readFileSync(join(import.meta.dirname, '..', rel), 'utf8');
      expect(banned.test(txt), `Unexpected subject word in ${rel}`).toBe(false);
    }
  });
});
