import { scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createComposerAgent, createConversationAgent } from '../apps/health-web/src/composer-agent.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import type { PageSpec } from '../apps/health-web/src/page-spec.js';
import { personalActivate, personalSave } from '../apps/health-web/src/personal-adaptive.js';
import { startWeb } from '../apps/health-web/src/server.js';
import { saveGoal } from '../apps/health-web/src/table-goals.js';

const home = mkdtempSync(join(tmpdir(), 'responsive-dashboards-mobile-'));
const workspace = 'personal-00000000000000e8';
const username = 'athlete';
const password = 'synthetic-responsive-pass-123';
const salt = '00112233445566778899aabbccddeeff';

const accounts = [{
  username,
  workspace,
  salt,
  digest: scryptSync(password, salt, 64).toString('hex')
}];

const viewports = [
  { name: 'iPhone SE', width: 375, height: 667, isMobile: true },
  { name: 'iPhone 15 Pro', width: 393, height: 852, isMobile: true },
  { name: 'Tablet / Narrow Split', width: 768, height: 1024, isMobile: false },
  { name: 'Desktop', width: 1280, height: 800, isMobile: false }
] as const;

function shiftDay(day: string, offset: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

const todayIso = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
}).format(new Date());

const studioContract = {
  name: 'StudioMetrics',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date' as const, required: true },
    { name: 'intake_units', label: 'Intake units', type: 'number' as const, unit: 'u', required: false },
    { name: 'output_units', label: 'Output units', type: 'number' as const, unit: 'u', required: false },
    { name: 'balance_delta', label: 'Balance delta', type: 'number' as const, unit: 'u', required: false },
    { name: 'macro_alpha', label: 'Macro alpha', type: 'number' as const, unit: 'g', required: false },
    { name: 'macro_beta', label: 'Macro beta', type: 'number' as const, unit: 'g', required: false },
    { name: 'macro_gamma', label: 'Macro gamma', type: 'number' as const, unit: 'g', required: false },
    { name: 'macro_delta', label: 'Macro delta', type: 'number' as const, unit: 'g', required: false },
    { name: 'readiness', label: 'Readiness', type: 'number' as const, unit: 'pts', required: false },
    { name: 'session_note', label: 'Session note', type: 'text' as const, required: false }
  ]
};

const muscleContract = {
  name: 'MuscleSessions',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date' as const, required: true },
    { name: 'muscle', label: 'Muscle', type: 'text' as const, required: true },
    { name: 'exercise', label: 'Exercise', type: 'text' as const, required: false },
    { name: 'sets', label: 'Sets', type: 'count' as const, required: false },
    { name: 'reps', label: 'Reps', type: 'count' as const, required: false },
    { name: 'load_kg', label: 'Load', type: 'number' as const, unit: 'kg', required: false },
    { name: 'rpe', label: 'Effort', type: 'number' as const, required: false },
    { name: 'involvement', label: 'Involvement', type: 'text' as const, required: false }
  ]
};

const boardContract = {
  name: 'StudioBoard',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date' as const, required: true },
    { name: 'task_name', label: 'Task', type: 'text' as const, required: true },
    { name: 'horizon', label: 'Horizon', type: 'text' as const, required: true },
    { name: 'lane', label: 'Lane', type: 'text' as const, required: true },
    { name: 'minutes', label: 'Minutes', type: 'duration' as const, unit: 'min', required: false },
    { name: 'status', label: 'Status', type: 'text' as const, required: false },
    { name: 'note', label: 'Note', type: 'text' as const, required: false }
  ]
};

function summarySpecJson(input: {
  primary: string;
  role: string;
  direction?: 'fill' | 'cap' | 'range';
  size?: 'lead' | 'stat';
  progressField?: string;
}): string {
  return JSON.stringify({
    primary: input.primary,
    role: input.role,
    ...(input.direction ? { direction: input.direction } : {}),
    ...(input.size ? { size: input.size } : {}),
    ...(input.progressField ? { progressField: { table: 'StudioMetrics', field: input.progressField } } : {}),
    secondaries: [
      {
        calculation: input.primary,
        label: 'Remaining',
        variant: 'remaining',
        ...(input.progressField ? { againstField: { table: 'StudioMetrics', field: input.progressField } } : {})
      }
    ]
  });
}

function buildFortyOneCardDashboardSpec(): PageSpec {
  const place = (row: number, column: number, span: 12 | 6 | 4 | 3) => ({
    row,
    column,
    span,
    mobileSpan: 12 as const
  });

  // Intentionally construct components with out-of-order `row: 2` (after `row: 7`)
  // and `row: 5` (at index 40, the very end) matching the saved Physique dashboard topology.
  const rawComponents = [
    // Row 1 (1 component -> total 1)
    { id: 'page-title', lego: 'ui.heading@1', text: 'Synthetic Physique Topology Board', placement: place(1, 1, 12) },

    // Row 3 (1 component -> total 2)
    { id: 'sec-balance', lego: 'ui.heading@1', text: 'Daily Energy & Balance', placement: place(3, 1, 12) },

    // Row 4: 4 quarter span-3 metric-summary cards (4 components -> total 6)
    {
      id: 'ms-r4-c1',
      lego: 'ui.metric-summary@1',
      title: 'Intake units',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Intake units', role: 'calorie', direction: 'cap', progressField: 'intake_units' }),
      placement: place(4, 1, 3)
    },
    {
      id: 'ms-r4-c2',
      lego: 'ui.metric-summary@1',
      title: 'Balance delta',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Balance delta', role: 'deficit', direction: 'range', progressField: 'balance_delta' }),
      placement: place(4, 4, 3)
    },
    {
      id: 'ms-r4-c3',
      lego: 'ui.metric-summary@1',
      title: 'Output units',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Output units', role: 'energy', direction: 'fill', progressField: 'output_units' }),
      options: { accent: 'active' },
      placement: place(4, 7, 3)
    },
    {
      id: 'ms-r4-c4',
      lego: 'ui.metric-summary@1',
      title: 'Readiness',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Readiness', role: 'macro', direction: 'fill', progressField: 'readiness' }),
      placement: place(4, 10, 3)
    },

    // Row 6: 4 quarter span-3 metric-summary cards (4 components -> total 10)
    {
      id: 'ms-r6-c1',
      lego: 'ui.metric-summary@1',
      title: 'Alpha target',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro alpha', role: 'macro', direction: 'fill', progressField: 'macro_alpha' }),
      options: { accent: 'protein' },
      placement: place(6, 1, 3)
    },
    {
      id: 'ms-r6-c2',
      lego: 'ui.metric-summary@1',
      title: 'Beta target',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro beta', role: 'macro', direction: 'cap', progressField: 'macro_beta' }),
      options: { accent: 'carbs' },
      placement: place(6, 4, 3)
    },
    {
      id: 'ms-r6-c3',
      lego: 'ui.metric-summary@1',
      title: 'Gamma target',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro gamma', role: 'macro', direction: 'cap', progressField: 'macro_gamma' }),
      options: { accent: 'fat' },
      placement: place(6, 7, 3)
    },
    {
      id: 'ms-r6-c4',
      lego: 'ui.metric-summary@1',
      title: 'Delta target',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro delta', role: 'macro', direction: 'fill', progressField: 'macro_delta' }),
      options: { accent: 'fiber' },
      placement: place(6, 10, 3)
    },

    // Row 7: 3 third span-4 metric-summary cards (3 components -> total 13)
    {
      id: 'ms-r7-c1',
      lego: 'ui.metric-summary@1',
      title: 'Alpha block',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro alpha', role: 'macro', direction: 'fill', progressField: 'macro_alpha' }),
      placement: place(7, 1, 4)
    },
    {
      id: 'ms-r7-c2',
      lego: 'ui.metric-summary@1',
      title: 'Beta block',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro beta', role: 'macro', direction: 'cap', progressField: 'macro_beta' }),
      placement: place(7, 5, 4)
    },
    {
      id: 'ms-r7-c3',
      lego: 'ui.metric-summary@1',
      title: 'Readiness block',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Readiness', role: 'macro', direction: 'fill', progressField: 'readiness' }),
      placement: place(7, 9, 4)
    },

    // OUT-OF-ORDER Row 2: 2 half span-6 line charts placed AFTER Row 7! (2 components -> total 15)
    {
      id: 'chart-r2-c1',
      lego: 'ui.line-chart@1',
      title: 'Intake trend (7d)',
      query: 'q-intake-series',
      xField: 'localDate',
      yField: 'value',
      unit: 'u',
      placement: place(2, 1, 6)
    },
    {
      id: 'chart-r2-c2',
      lego: 'ui.line-chart@1',
      title: 'Output trend (7d)',
      query: 'q-output-series',
      xField: 'localDate',
      yField: 'value',
      unit: 'u',
      placement: place(2, 7, 6)
    },

    // Row 8: section banner (1 component -> total 16)
    { id: 'sec-stat-tiles', lego: 'ui.heading@1', text: 'Compact Stat Tiles', placement: place(8, 1, 12) },

    // Row 9: 4 quarter span-3 stat metric-summary cards (4 components -> total 20)
    {
      id: 'stat-r9-c1',
      lego: 'ui.metric-summary@1',
      title: 'Stat Alpha',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro alpha', role: 'stat', size: 'stat', progressField: 'macro_alpha' }),
      placement: place(9, 1, 3)
    },
    {
      id: 'stat-r9-c2',
      lego: 'ui.metric-summary@1',
      title: 'Stat Beta',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro beta', role: 'stat', size: 'stat', progressField: 'macro_beta' }),
      placement: place(9, 4, 3)
    },
    {
      id: 'stat-r9-c3',
      lego: 'ui.metric-summary@1',
      title: 'Stat Gamma',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro gamma', role: 'stat', size: 'stat', progressField: 'macro_gamma' }),
      placement: place(9, 7, 3)
    },
    {
      id: 'stat-r9-c4',
      lego: 'ui.metric-summary@1',
      title: 'Stat Delta',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Macro delta', role: 'stat', size: 'stat', progressField: 'macro_delta' }),
      placement: place(9, 10, 3)
    },

    // Row 10: 4 quarter span-3 stat metric-summary cards (4 components -> total 24)
    {
      id: 'stat-r10-c1',
      lego: 'ui.metric-summary@1',
      title: 'Intake latest',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Intake units', role: 'stat', size: 'stat', progressField: 'intake_units' }),
      placement: place(10, 1, 3)
    },
    {
      id: 'stat-r10-c2',
      lego: 'ui.metric-summary@1',
      title: 'Output latest',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Output units', role: 'stat', size: 'stat', progressField: 'output_units' }),
      placement: place(10, 4, 3)
    },
    {
      id: 'stat-r10-c3',
      lego: 'ui.metric-summary@1',
      title: 'Balance latest',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Balance delta', role: 'stat', size: 'stat', progressField: 'balance_delta' }),
      placement: place(10, 7, 3)
    },
    {
      id: 'stat-r10-c4',
      lego: 'ui.metric-summary@1',
      title: 'Readiness latest',
      table: 'StudioMetrics',
      summarySpec: summarySpecJson({ primary: 'Readiness', role: 'stat', size: 'stat', progressField: 'readiness' }),
      placement: place(10, 10, 3)
    },

    // Row 11: 3 third span-4 KPI cards (3 components -> total 27)
    {
      id: 'kpi-r11-c1',
      lego: 'ui.kpi@1',
      title: 'Average intake',
      query: 'q-studio-rows',
      valueField: 'intake_units',
      aggregation: 'average',
      unit: 'u',
      placement: place(11, 1, 4)
    },
    {
      id: 'kpi-r11-c2',
      lego: 'ui.kpi@1',
      title: 'Average output',
      query: 'q-studio-rows',
      valueField: 'output_units',
      aggregation: 'average',
      unit: 'u',
      placement: place(11, 5, 4)
    },
    {
      id: 'kpi-r11-c3',
      lego: 'ui.kpi@1',
      title: 'Average readiness',
      query: 'q-studio-rows',
      valueField: 'readiness',
      aggregation: 'average',
      unit: 'pts',
      placement: place(11, 9, 4)
    },

    // Row 12: 2 half span-6 line charts (2 components -> total 29)
    {
      id: 'chart-r12-c1',
      lego: 'ui.line-chart@1',
      title: 'Alpha series (7d)',
      query: 'q-alpha-series',
      xField: 'localDate',
      yField: 'value',
      unit: 'g',
      placement: place(12, 1, 6)
    },
    {
      id: 'chart-r12-c2',
      lego: 'ui.line-chart@1',
      title: 'Readiness series (7d)',
      query: 'q-readiness-series',
      xField: 'localDate',
      yField: 'value',
      unit: 'pts',
      placement: place(12, 7, 6)
    },

    // Row 13: section banner (1 component -> total 30)
    { id: 'sec-rolling', lego: 'ui.heading@1', text: 'Window Totals & Extremes', placement: place(13, 1, 12) },

    // Row 14: 4 quarter span-3 KPI cards (4 components -> total 34)
    {
      id: 'kpi-r14-c1',
      lego: 'ui.kpi@1',
      title: 'Total alpha',
      query: 'q-studio-rows',
      valueField: 'macro_alpha',
      aggregation: 'sum',
      unit: 'g',
      placement: place(14, 1, 3)
    },
    {
      id: 'kpi-r14-c2',
      lego: 'ui.kpi@1',
      title: 'Total beta',
      query: 'q-studio-rows',
      valueField: 'macro_beta',
      aggregation: 'sum',
      unit: 'g',
      placement: place(14, 4, 3)
    },
    {
      id: 'kpi-r14-c3',
      lego: 'ui.kpi@1',
      title: 'Total gamma',
      query: 'q-studio-rows',
      valueField: 'macro_gamma',
      aggregation: 'sum',
      unit: 'g',
      placement: place(14, 7, 3)
    },
    {
      id: 'kpi-r14-c4',
      lego: 'ui.kpi@1',
      title: 'Total delta',
      query: 'q-studio-rows',
      valueField: 'macro_delta',
      aggregation: 'sum',
      unit: 'g',
      placement: place(14, 10, 3)
    },

    // Row 15: 3 third span-4 KPI cards (3 components -> total 37)
    {
      id: 'kpi-r15-c1',
      lego: 'ui.kpi@1',
      title: 'Peak readiness',
      query: 'q-studio-rows',
      valueField: 'readiness',
      aggregation: 'max',
      unit: 'pts',
      placement: place(15, 1, 4)
    },
    {
      id: 'kpi-r15-c2',
      lego: 'ui.kpi@1',
      title: 'Peak output',
      query: 'q-studio-rows',
      valueField: 'output_units',
      aggregation: 'max',
      unit: 'u',
      placement: place(15, 5, 4)
    },
    {
      id: 'kpi-r15-c3',
      lego: 'ui.kpi@1',
      title: 'Recorded days',
      query: 'q-studio-rows',
      valueField: 'readiness',
      aggregation: 'count',
      unit: 'd',
      placement: place(15, 9, 4)
    },

    // Row 16: section banner (1 component -> total 38)
    { id: 'sec-sheets', lego: 'ui.heading@1', text: 'Detailed Session Sheets', placement: place(16, 1, 12) },

    // Row 17: full-width table (1 component -> total 39)
    {
      id: 'table-r17',
      lego: 'ui.table@1',
      title: 'Daily balance sheet',
      query: 'q-studio-rows',
      columns: [
        { field: 'on_date', label: 'Date', format: 'date' },
        { field: 'intake_units', label: 'Intake', format: 'number' },
        { field: 'output_units', label: 'Output', format: 'number' },
        { field: 'balance_delta', label: 'Delta', format: 'number' },
        { field: 'readiness', label: 'Readiness', format: 'number' },
        { field: 'session_note', label: 'Note', format: 'text' }
      ],
      placement: place(17, 1, 12)
    },

    // Row 18: full-width table (1 component -> total 40)
    {
      id: 'table-r18',
      lego: 'ui.table@1',
      title: 'Macro breakdown sheet',
      query: 'q-studio-rows',
      columns: [
        { field: 'on_date', label: 'Date', format: 'date' },
        { field: 'macro_alpha', label: 'Alpha', format: 'number' },
        { field: 'macro_beta', label: 'Beta', format: 'number' },
        { field: 'macro_gamma', label: 'Gamma', format: 'number' },
        { field: 'macro_delta', label: 'Delta', format: 'number' }
      ],
      placement: place(18, 1, 12)
    },

    // OUT-OF-ORDER Row 5 at index 40 (the 41st component!)
    { id: 'sec-macros-r5', lego: 'ui.heading@1', text: 'Macro Targets & Allocation', placement: place(5, 1, 12) }
  ];

  return {
    schemaVersion: 1,
    title: 'Synthetic Physique Topology Board',
    queries: [
      { id: 'q-intake-series', source: 'health.tracker.series@1', params: { name: 'StudioMetrics', field: 'intake_units', days: 7 } },
      { id: 'q-output-series', source: 'health.tracker.series@1', params: { name: 'StudioMetrics', field: 'output_units', days: 7 } },
      { id: 'q-alpha-series', source: 'health.tracker.series@1', params: { name: 'StudioMetrics', field: 'macro_alpha', days: 7 } },
      { id: 'q-readiness-series', source: 'health.tracker.series@1', params: { name: 'StudioMetrics', field: 'readiness', days: 7 } },
      { id: 'q-studio-rows', source: 'tables.query@1', params: { name: 'StudioMetrics', request: JSON.stringify({ limit: 14 }), days: 14 } }
    ],
    components: rawComponents as unknown as PageSpec['components']
  };
}

function buildInteractiveLegosSpec(): PageSpec {
  const place = (row: number) => ({ row, column: 1, span: 12, mobileSpan: 12 as const });
  return {
    schemaVersion: 1,
    title: 'Interactive Legos Board',
    queries: [
      { id: 'q-board', source: 'tables.query@1', params: { name: 'StudioBoard', request: JSON.stringify({ limit: 20 }), days: 30 } },
      { id: 'q-muscles', source: 'tables.query@1', params: { name: 'MuscleSessions', request: JSON.stringify({ limit: 50 }), days: 30 } }
    ],
    components: [
      { id: 'legos-heading', lego: 'ui.heading@1', text: 'Spotlight, Matrix & Muscle Map', placement: place(1) },
      {
        id: 'legos-focus',
        lego: 'ui.focus-now@1',
        draw: 'focus-now',
        title: 'Next Up Spotlight',
        query: 'q-board',
        labelField: 'task_name',
        groupField: 'lane',
        durationField: 'minutes',
        statusField: 'status',
        noteField: 'note',
        placement: place(2)
      },
      {
        id: 'legos-matrix',
        lego: 'ui.matrix@1',
        draw: 'matrix',
        title: 'Horizon vs Lane Matrix',
        query: 'q-board',
        rowField: 'horizon',
        columnField: 'lane',
        labelField: 'task_name',
        statusField: 'status',
        options: { axisOrder: 'Now, Next, Later ; Core, Craft, Mobility' },
        placement: place(3)
      },
      {
        id: 'legos-regions',
        lego: 'ui.region-map@1',
        draw: 'regions',
        title: 'Training Coverage Map',
        tracker: 'MuscleSessions',
        query: 'q-muscles',
        placement: place(4)
      }
    ] as unknown as PageSpec['components']
  };
}

type CardBoxMetrics = {
  id: string;
  row: number;
  span: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

type BoardInspection = {
  viewportWidth: number;
  scrollWidth: number;
  bodyScrollWidth: number;
  cardCount: number;
  overlappingPairs: Array<{ a: string; b: string; area: number }>;
  rowOrderViolations: Array<{ earlierRow: number; laterRow: number; earlierBottom: number; laterTop: number }>;
  overflowingCards: Array<{ id: string; left: number; right: number; viewportWidth: number }>;
  cards: CardBoxMetrics[];
};

async function inspectGrid(page: Page, gridSelector: string): Promise<BoardInspection> {
  return page.evaluate(selector => {
    const grid = document.querySelector(selector);
    if (!grid) {
      throw new Error(`Grid not found: ${selector}`);
    }
    const cards: CardBoxMetrics[] = [...grid.querySelectorAll(':scope > .compose-card')]
      .filter((el): el is HTMLElement => {
        const style = window.getComputedStyle(el);
        return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden';
      })
      .map(el => {
        const rect = el.getBoundingClientRect();
        return {
          id: el.dataset.component ?? '',
          row: Number(el.dataset.row ?? 0),
          span: Number(el.dataset.span ?? 12),
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height
        };
      })
      .filter(box => box.width > 0 && box.height > 0);

    const overlappingPairs: Array<{ a: string; b: string; area: number }> = [];
    for (let i = 0; i < cards.length; i += 1) {
      for (let j = i + 1; j < cards.length; j += 1) {
        const a = cards[i]!;
        const b = cards[j]!;
        const xOverlap = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const yOverlap = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        // Sub-half-pixel tolerance only for fractional device pixel rounding; actual overlaps are thousands of sq px.
        const area = xOverlap > 0.5 && yOverlap > 0.5 ? Math.round(xOverlap * yOverlap) : 0;
        if (area > 0) {
          overlappingPairs.push({ a: a.id, b: b.id, area });
        }
      }
    }

    const byRow = new Map<number, CardBoxMetrics[]>();
    for (const card of cards) {
      if (card.row > 0) {
        const list = byRow.get(card.row) ?? [];
        list.push(card);
        byRow.set(card.row, list);
      }
    }
    const sortedRows = [...byRow.keys()].sort((x, y) => x - y);
    const rowOrderViolations: Array<{ earlierRow: number; laterRow: number; earlierBottom: number; laterTop: number }> = [];
    for (let idx = 0; idx < sortedRows.length - 1; idx += 1) {
      const earlierRow = sortedRows[idx]!;
      const laterRow = sortedRows[idx + 1]!;
      const earlierCards = byRow.get(earlierRow)!;
      const laterCards = byRow.get(laterRow)!;
      const earlierBottom = Math.max(...earlierCards.map(c => c.bottom));
      const laterTop = Math.min(...laterCards.map(c => c.top));
      if (laterTop < earlierBottom - 1) {
        rowOrderViolations.push({
          earlierRow,
          laterRow,
          earlierBottom: Math.round(earlierBottom),
          laterTop: Math.round(laterTop)
        });
      }
    }

    const viewportWidth = window.innerWidth;
    const overflowingCards = cards
      .filter(card => card.left < -1 || card.right > viewportWidth + 1)
      .map(card => ({
        id: card.id,
        left: Math.round(card.left),
        right: Math.round(card.right),
        viewportWidth
      }));

    return {
      viewportWidth,
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      cardCount: cards.length,
      overlappingPairs,
      rowOrderViolations,
      overflowingCards,
      cards
    };
  }, gridSelector);
}

let db: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let ownerPool: Pool | undefined;
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
let browser: Browser | null = null;
let fortyOneRevision = 0;
let legosRevision = 0;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  db = await startLocalDatabase(undefined, 'personal');
  ownerPool = new Pool({ connectionString: db.ownerUrl });
  await ownerPool.query(
    "UPDATE runtime_identity SET workspace = $1 WHERE role_name = 'health_personal_runtime'",
    [workspace]
  );
  await ownerPool.query('UPDATE personal_release SET workspace = $1', [workspace]);
  await ownerPool.query(
    'INSERT INTO personal_runtime_owner (workspace, owner) VALUES ($1, $2) ON CONFLICT (workspace) DO UPDATE SET owner = EXCLUDED.owner',
    [workspace, username]
  );

  web = await startWeb(
    db.personalUrl!(),
    accounts,
    0,
    undefined,
    undefined,
    'personal',
    createComposerAgent(null),
    createConversationAgent(null)
  );

  const loginRes = await fetch(`${web.url}/api/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const { token } = await loginRes.json() as { token: string };
  const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const createTracker = async (contract: unknown): Promise<string> => {
    const res = await fetch(`${web!.url}/api/trackers`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ contract })
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  };

  const addRow = async (trackerId: string, values: Record<string, unknown>) => {
    const res = await fetch(`${web!.url}/api/trackers/rows`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ trackerId, values })
    });
    expect(res.status).toBe(200);
  };

  const studioId = await createTracker(studioContract);
  const muscleId = await createTracker(muscleContract);
  const boardId = await createTracker(boardContract);

  for (let offset = -4; offset <= 0; offset += 1) {
    const d = shiftDay(todayIso, offset);
    const step = offset + 5;
    await addRow(studioId, {
      on_date: d,
      intake_units: 1850 + step * 35,
      output_units: 2250 + step * 40,
      balance_delta: 400 + step * 5,
      macro_alpha: 155 + step * 4,
      macro_beta: 190 + step * 6,
      macro_gamma: 58 + step * 2,
      macro_delta: 32 + step,
      readiness: 82 + step * 2,
      session_note: `Window checkpoint ${step}`
    });
  }

  for (const goal of [
    { field: 'intake_units', comparator: 'at-most', value: 2100, period: 'day' },
    { field: 'output_units', comparator: 'at-least', value: 2300, period: 'day' },
    { field: 'balance_delta', comparator: 'between', value: 350, valueHigh: 550, period: 'day' },
    { field: 'macro_alpha', comparator: 'at-least', value: 165, period: 'day' },
    { field: 'macro_beta', comparator: 'at-most', value: 220, period: 'day' },
    { field: 'macro_gamma', comparator: 'at-most', value: 70, period: 'day' },
    { field: 'macro_delta', comparator: 'at-least', value: 34, period: 'day' },
    { field: 'readiness', comparator: 'at-least', value: 85, period: 'day' }
  ] as const) {
    await saveGoal(ownerPool, {
      workspace,
      owner: username,
      table: studioId,
      ...goal
    });
  }

  for (const entry of [
    { on_date: shiftDay(todayIso, -3), muscle: 'Upper chest', exercise: 'Incline Press', sets: 4, reps: 8, load_kg: 75, rpe: 8, involvement: 'direct' },
    { on_date: shiftDay(todayIso, -2), muscle: 'Lats', exercise: 'Weighted Pull-up', sets: 4, reps: 6, load_kg: 90, rpe: 8.5, involvement: 'direct' },
    { on_date: shiftDay(todayIso, -1), muscle: 'Quadriceps', exercise: 'Front Squat', sets: 4, reps: 6, load_kg: 105, rpe: 8, involvement: 'direct' },
    { on_date: todayIso, muscle: 'Side delts', exercise: 'Cable Raise', sets: 4, reps: 14, load_kg: 14, rpe: 8, involvement: 'direct' }
  ]) {
    await addRow(muscleId, entry);
  }

  for (const item of [
    { on_date: todayIso, task_name: 'Mobility warm-up sequence', horizon: 'Now', lane: 'Mobility', minutes: 15, status: 'Ready', note: 'Thoracic + hip openers' },
    { on_date: todayIso, task_name: 'Progressive overload review', horizon: 'Now', lane: 'Core', minutes: 25, status: 'Active', note: 'Check 14-day curves' },
    { on_date: todayIso, task_name: 'Tempo cadence drill', horizon: 'Next', lane: 'Craft', minutes: 20, status: 'Queued', note: 'Controlled eccentric' },
    { on_date: todayIso, task_name: 'Deload block planning', horizon: 'Later', lane: 'Core', minutes: 30, status: 'Planned', note: 'Next mesocycle' }
  ]) {
    await addRow(boardId, item);
  }

  const fortyOneSpec = buildFortyOneCardDashboardSpec();
  expect(fortyOneSpec.components).toHaveLength(41);
  const savedFortyOne = await personalSave(ownerPool, {
    workspace,
    username,
    name: 'Synthetic Physique Topology Board',
    pageSpec: fortyOneSpec,
    expectedRevision: 0
  });
  expect(savedFortyOne.ok).toBe(true);
  if (savedFortyOne.ok) fortyOneRevision = savedFortyOne.revision;

  const legosSpec = buildInteractiveLegosSpec();
  const savedLegos = await personalSave(ownerPool, {
    workspace,
    username,
    name: 'Interactive Legos Board',
    pageSpec: legosSpec,
    expectedRevision: 0
  });
  expect(savedLegos.ok).toBe(true);
  if (savedLegos.ok) legosRevision = savedLegos.revision;

  await personalActivate(ownerPool, workspace, username, fortyOneRevision);

  browser = await chromium.launch({ headless: true });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await web?.close();
  await ownerPool?.end();
  await db?.close();
  rmSync(home, { recursive: true, force: true });
}, 60_000);

function baseUrl(): string {
  if (!web) throw new Error('web server not started');
  return web.url;
}

async function loginPage(page: Page) {
  const loginRes = await page.request.post(`${baseUrl()}/api/login`, {
    headers: { origin: baseUrl(), 'content-type': 'application/json' },
    data: { username, password }
  });
  expect(loginRes.status()).toBe(200);
}

describe('Responsive Multi-Card Dashboards, Mobile Pages & Smooth Streaming (0 LLM Tokens)', () => {
  for (const device of viewports) {
    it(`renders 41-card Physique-topology board with ZERO overlap and exact row order on ${device.name} (${device.width}x${device.height})`, async () => {
      expect(browser).not.toBeNull();
      await personalActivate(ownerPool!, workspace, username, fortyOneRevision);

      const context = await browser!.newContext({
        viewport: { width: device.width, height: device.height },
        isMobile: device.isMobile,
        hasTouch: device.isMobile
      });
      try {
        const page = await context.newPage();
        await loginPage(page);

        // 1. Check #page-dashboard (#active-personal-grid)
        await page.goto(`${baseUrl()}/personal-dashboard#page-dashboard`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#active-personal-view:not([hidden]) #active-personal-grid > .compose-card', { timeout: 15_000 });
        await expect.poll(() => page.locator('#active-personal-grid > .compose-card').count()).toBe(41);

        const activeMetrics = await inspectGrid(page, '#active-personal-grid');
        expect(activeMetrics.cardCount).toBe(41);
        expect(activeMetrics.overlappingPairs, `${device.name} #active-personal-grid overlaps`).toEqual([]);
        expect(activeMetrics.rowOrderViolations, `${device.name} #active-personal-grid row Y order`).toEqual([]);
        expect(activeMetrics.overflowingCards, `${device.name} #active-personal-grid card X bounds`).toEqual([]);
        expect(activeMetrics.scrollWidth, `${device.name} #page-dashboard scrollWidth`).toBeLessThanOrEqual(device.width);

        const row4Cards = activeMetrics.cards.filter(c => c.row === 4);
        expect(row4Cards).toHaveLength(4);
        if (device.width <= 520) {
          // Phone: every card stacks cleanly 1-per-row
          const distinctTops = new Set(row4Cards.map(c => Math.round(c.top)));
          expect(distinctTops.size).toBe(4);
        } else if (device.width <= 860) {
          // Tablet: 4 quarter cards flow 2-per-row across 2 visual rows, while charts span full width
          const distinctTops = new Set(row4Cards.map(c => Math.round(c.top)));
          expect(distinctTops.size).toBe(2);
          const row2Charts = activeMetrics.cards.filter(c => c.row === 2);
          expect(row2Charts).toHaveLength(2);
          expect(Math.round(row2Charts[0]!.top)).toBeLessThan(Math.round(row2Charts[1]!.top));
        } else {
          // Desktop: 4 quarter cards sit on the same row
          const distinctTops = new Set(row4Cards.map(c => Math.round(c.top)));
          expect(distinctTops.size).toBe(1);
        }

        // 2. Check #compose split-view (#chat-view-grid inside #chat-place)
        await page.goto(`${baseUrl()}/personal-dashboard#boards`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#board-list button', { timeout: 10_000 });
        await page.locator('#board-list button', { hasText: 'Synthetic Physique Topology Board' }).click();
        await page.waitForSelector('#chat-place:not([hidden]) #chat-view-grid > .compose-card', { timeout: 15_000 });
        await expect.poll(() => page.locator('#chat-view-grid > .compose-card').count()).toBe(41);

        const chatGridMetrics = await inspectGrid(page, '#chat-view-grid');
        expect(chatGridMetrics.cardCount).toBe(41);
        expect(chatGridMetrics.overlappingPairs, `${device.name} #chat-view-grid overlaps`).toEqual([]);
        expect(chatGridMetrics.rowOrderViolations, `${device.name} #chat-view-grid row Y order`).toEqual([]);
        expect(chatGridMetrics.overflowingCards, `${device.name} #chat-view-grid card X bounds`).toEqual([]);
        expect(chatGridMetrics.scrollWidth, `${device.name} #compose chat-view-grid scrollWidth`).toBeLessThanOrEqual(device.width);
      } finally {
        await context.close();
      }
    }, 60_000);

    it(`renders ui.region-map@1, ui.focus-now@1, and ui.matrix@1 responsively with zero overlap on ${device.name} (${device.width}x${device.height})`, async () => {
      expect(browser).not.toBeNull();
      await personalActivate(ownerPool!, workspace, username, legosRevision);

      const context = await browser!.newContext({
        viewport: { width: device.width, height: device.height },
        isMobile: device.isMobile,
        hasTouch: device.isMobile
      });
      try {
        const page = await context.newPage();
        await loginPage(page);

        await page.goto(`${baseUrl()}/personal-dashboard#page-dashboard`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#active-personal-grid .focus-now-card', { timeout: 15_000 });
        await page.waitForSelector('#active-personal-grid .matrix-board', { timeout: 15_000 });
        await page.waitForSelector('#active-personal-grid .region-svg', { timeout: 15_000 });

        const metrics = await inspectGrid(page, '#active-personal-grid');
        expect(metrics.cardCount).toBe(4);
        expect(metrics.overlappingPairs, `${device.name} legos board overlaps`).toEqual([]);
        expect(metrics.rowOrderViolations, `${device.name} legos board row Y order`).toEqual([]);
        expect(metrics.overflowingCards, `${device.name} legos board card X bounds`).toEqual([]);
        expect(metrics.scrollWidth, `${device.name} legos board scrollWidth`).toBeLessThanOrEqual(device.width);
      } finally {
        await context.close();
      }
    }, 60_000);

    it(`loads all navigation pages with zero horizontal overflow on ${device.name} (${device.width}x${device.height})`, async () => {
      expect(browser).not.toBeNull();
      await personalActivate(ownerPool!, workspace, username, fortyOneRevision);

      const context = await browser!.newContext({
        viewport: { width: device.width, height: device.height },
        isMobile: device.isMobile,
        hasTouch: device.isMobile
      });
      try {
        const page = await context.newPage();
        await loginPage(page);

        const hashes = [
          '#boards',
          '#page-dashboard',
          '#trackers',
          '#compose'
        ];

        for (const hash of hashes) {
          await page.goto(`${baseUrl()}/personal-dashboard${hash}`, { waitUntil: 'networkidle' });
          await page.waitForSelector('main#journal:not([hidden])', { timeout: 10_000 });

          if (hash === '#page-dashboard') {
            await page.waitForSelector('#active-personal-grid > .compose-card', { timeout: 15_000 });
          } else if (hash === '#trackers') {
            await page.waitForSelector('#tracker-list button', { timeout: 10_000 });
          }

          const pageCheck = await page.evaluate(() => {
            const chatPlaces = document.querySelector('#vantage-rail');
            const placesRect = chatPlaces && !chatPlaces.closest('[hidden]')
              ? chatPlaces.getBoundingClientRect()
              : null;
            return {
              scrollWidth: document.documentElement.scrollWidth,
              bodyScrollWidth: document.body.scrollWidth,
              innerWidth: window.innerWidth,
              placesRight: placesRect ? Math.floor(placesRect.right) : null
            };
          });

          expect(pageCheck.scrollWidth, `${device.name} ${hash} html scrollWidth`).toBeLessThanOrEqual(device.width);
          expect(pageCheck.bodyScrollWidth, `${device.name} ${hash} body scrollWidth`).toBeLessThanOrEqual(device.width);
          if (hash === '#compose' && pageCheck.placesRight !== null) {
            expect(pageCheck.placesRight, `${device.name} #compose right rail edge`).toBeLessThanOrEqual(device.width);
          }

          if (hash === '#trackers') {
            await page.locator('#tracker-list button', { hasText: 'StudioMetrics' }).click();
            await page.waitForSelector('#tracker-sheet:not([hidden])', { timeout: 10_000 });
            const sheetWidth = await page.evaluate(() => document.documentElement.scrollWidth);
            expect(sheetWidth, `${device.name} #trackers open sheet scrollWidth`).toBeLessThanOrEqual(device.width);
          }
        }
      } finally {
        await context.close();
      }
    }, 90_000);
  }

  it('streams progressive markdown tables and lists smoothly via rAF + fillMessage without raw pipe flash', async () => {
    expect(browser).not.toBeNull();
    const context = await browser!.newContext({
      viewport: { width: 375, height: 667 },
      isMobile: true,
      hasTouch: true
    });
    try {
      const page = await context.newPage();
      await loginPage(page);
      await page.goto(`${baseUrl()}/personal-dashboard#compose`, { waitUntil: 'networkidle' });
      await page.waitForSelector('#compose-form', { timeout: 10_000 });

      let releaseDone!: () => void;
      const doneGate = new Promise<void>(resolve => { releaseDone = resolve; });

      await page.route('**/api/chat', async route => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        const partial = [
          '**Daily snapshot**',
          '- Alpha on track',
          '| Day | Units |',
          '| --- | --- |',
          '| Mon | 1920'
        ].join('\n');
        const full = [
          '**Daily snapshot**',
          '- Alpha on track',
          '| Day | Units |',
          '| --- | --- |',
          '| Mon | 1920 |',
          '| Tue | 2010 |'
        ].join('\n');

        // Stream partial tokens first, then wait briefly before completing?
        // Note: Playwright route.fulfill sends a complete response body, so to observe mid-stream DOM state
        // we intercept window.fetch inside the page to stream ReadableStream chunks on demand!
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: [
            `data: ${JSON.stringify({ type: 'token', text: partial })}\n\n`,
            `data: ${JSON.stringify({ type: 'done', turn: { reply: full } })}\n\n`
          ].join('')
        });
        releaseDone();
      });

      // Install a controlled streaming fetch wrapper for /api/chat so we can inspect mid-stream DOM state!
      await page.evaluate(() => {
        const originalFetch = window.fetch.bind(window);
        (window as unknown as { __finishStream?: () => void }).__finishStream = undefined;
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (!url.endsWith('/api/chat')) return originalFetch(input, init);
          const encoder = new TextEncoder();
          const partial = [
            '**Daily snapshot**',
            '- Alpha on track',
            '| Day | Units |',
            '| --- | --- |',
            '| Mon | 1920'
          ].join('\n');
          const full = [
            '**Daily snapshot**',
            '- Alpha on track',
            '| Day | Units |',
            '| --- | --- |',
            '| Mon | 1920 |',
            '| Tue | 2010 |'
          ].join('\n');
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'token', text: partial })}\n\n`));
              (window as unknown as { __finishStream: () => void }).__finishStream = () => {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'token', text: full })}\n\n`));
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', turn: { reply: full } })}\n\n`));
                controller.close();
              };
            }
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
          });
        };
      });
      void doneGate;

      await page.fill('#compose-request', 'Show snapshot');
      await page.click('#compose-form button[type="submit"]');

      // Mid-stream assertion: data-streaming="true" is active AND formatted strong/ul/table already rendered!
      await page.waitForFunction(() => {
        const node = document.querySelector('#compose-history .conversation-reply:last-child .conversation-text') as HTMLElement | null;
        return Boolean(
          node
          && node.dataset.streaming === 'true'
          && node.querySelector('strong')?.textContent === 'Daily snapshot'
          && node.querySelector('ul li')?.textContent === 'Alpha on track'
          && node.querySelector('table.conversation-table')
        );
      }, undefined, { timeout: 10_000 });

      const midScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(midScrollWidth).toBeLessThanOrEqual(375);

      // Finish stream and assert data-streaming is cleared and final table rows are rendered cleanly.
      await page.evaluate(() => {
        (window as unknown as { __finishStream?: () => void }).__finishStream?.();
      });

      await page.waitForFunction(() => {
        const node = document.querySelector('#compose-history .conversation-reply:last-child .conversation-text') as HTMLElement | null;
        return Boolean(
          node
          && !node.dataset.streaming
          && node.querySelectorAll('table.conversation-table tr').length === 3
        );
      }, undefined, { timeout: 10_000 });

      const finalScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(finalScrollWidth).toBeLessThanOrEqual(375);
    } finally {
      await context.close();
    }
  }, 60_000);
});
