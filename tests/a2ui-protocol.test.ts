import { describe, expect, it } from 'vitest';
import {
  a2uiSurfaceSchema,
  buildEntryA2uiSurface,
  buildPendingA2uiSurface,
  pageSpecToA2uiSurface,
  readJsonPointer,
  surfaceToWireEnvelopes,
  writeJsonPointer
} from '../apps/health-web/src/a2ui-protocol.js';
import { readPointer, scaleFactor, writePointer } from '../apps/health-web/public/a2ui-render.js';
import type { TrackerField } from '../apps/health-web/src/trackers.js';

const fields: TrackerField[] = [
  { name: 'on_date', label: 'Date', type: 'date', required: true },
  { name: 'item', label: 'Item', type: 'text', required: true },
  { name: 'amount', label: 'Amount', type: 'number', required: true },
  { name: 'unit', label: 'Unit', type: 'text', required: true },
  { name: 'metric_a', label: 'Metric A', type: 'number', required: false },
  { name: 'metric_b', label: 'Metric B', type: 'number', required: false }
];
const values = { on_date: '2026-12-04', item: 'Sample', amount: 250, unit: 'ml', metric_a: 162.75, metric_b: 25 };

describe('A2UI protocol', () => {
  it('reads and writes RFC 6901 JSON pointers without touching the original', () => {
    const model = { values: { a: 1 }, 'x/y': { z: 2 } };
    expect(readJsonPointer(model, '/values/a')).toBe(1);
    expect(readJsonPointer(model, '/x~1y/z')).toBe(2);
    expect(readJsonPointer(model, '/missing/deep')).toBeUndefined();
    const next = writeJsonPointer(model, '/values/a', 5);
    expect(next.values).toEqual({ a: 5 });
    expect(model.values).toEqual({ a: 1 });
    // the browser renderer follows the same pointer rules
    const live = { values: { a: 1 } };
    writePointer(live, '/values/a', 9);
    expect(readPointer(live, '/values/a')).toBe(9);
  });

  it('builds a valid entry surface with editable amount, unit, live metrics, and 1-tap actions', () => {
    const surface = buildEntryA2uiSurface({
      trackerId: '11111111-1111-4111-8111-111111111111',
      trackerName: 'Log',
      timeField: 'on_date',
      fields,
      entryId: '22222222-2222-4222-8222-222222222222',
      values
    });
    expect(a2uiSurfaceSchema.safeParse(surface).success).toBe(true);
    const kinds = surface.components.map(component => component.component);
    expect(kinds).toContain('NumberField');
    expect(kinds).toContain('TextField');
    expect(kinds).toContain('MetricPill');
    const actions = surface.components.flatMap(component => (component.component === 'Button' ? [component.action.name] : []));
    expect(actions).toEqual(expect.arrayContaining(['entry.update', 'entry.scale', 'entry.remove']));
    expect(surface.dataModel.derivedFields).toEqual(['metric_a', 'metric_b']);
    expect(surface.dataModel.baseQty).toBe(250);
  });

  it('scales derived numbers live inside one measure family and refuses unrelated units', () => {
    const model = { baseQty: 250, baseUnit: 'ml' };
    expect(scaleFactor(model, 125, 'ml')).toBe(0.5);
    expect(scaleFactor(model, 0.5, 'l')).toBe(2);
    expect(scaleFactor(model, 100, 'g')).toBeUndefined();
  });

  it('adapts any PageSpec into a native surface and streams the three wire envelopes', () => {
    const surface = pageSpecToA2uiSurface({
      title: 'Overview',
      queries: [{ id: 'rows', source: 'tables.query@1', params: {} }],
      components: [
        { id: 'h', lego: 'ui.heading@1', draw: 'text', text: 'Overview', placement: { row: 1, column: 1, span: 12, size: 'full', mobileSpan: 12 } },
        { id: 'k', lego: 'ui.kpi@1', draw: 'number', query: 'rows', title: 'Total', valueField: 'amount', aggregation: 'sum', placement: { row: 2, column: 1, span: 6, size: 'half', mobileSpan: 12 } }
      ],
      schemaVersion: 1
    } as never, [{ id: 'rows', rows: [{ amount: 2 }, { amount: 3 }] }], 'page-overview');
    expect(surface.dataModel.scalars).toEqual({ c_1_k: 5 });
    const envelopes = surfaceToWireEnvelopes(surface);
    expect(envelopes.map(item => item.type)).toEqual(['createSurface', 'updateDataModel', 'updateComponents']);
  });

  it('rejects components outside the locked catalog', () => {
    const bad = {
      surfaceId: 'bad-surface', catalogId: 'vantage.a2ui@1', kind: 'entry', rootId: 'root',
      components: [{ id: 'root', component: 'Iframe', src: 'https://example.com' }], dataModel: {}
    };
    expect(a2uiSurfaceSchema.safeParse(bad).success).toBe(false);
  });

  it('builds a confirmation surface that routes yes and no through chat', () => {
    const surface = buildPendingA2uiSurface({ surfaceId: 'pending-1', title: 'table add', summary: 'Add a row' });
    const actions = surface.components.flatMap(component => (component.component === 'Button' ? [component.action.name] : []));
    expect(actions).toEqual(['pending.confirm', 'pending.cancel']);
  });
});
