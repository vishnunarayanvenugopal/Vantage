import { z } from 'zod';
import type { PageSpec } from './page-spec.js';
import { detectQuantityField, detectUnitField, type TrackerField } from './trackers.js';

/**
 * A2UI v1.0 (Agent-to-UI) Declarative Surface Protocol & Catalog for Vantage.
 *
 * Strictly decouples Agent Intent (flat adjacency-list component descriptions)
 * from Application State (JSON-pointer bound dataModel) and Client Execution
 * (locked catalog + deterministic userAction envelopes).
 *
 * Governance: This file knows shapes, pointers, components, and actions only.
 * It names zero subjects, tables, or domain fields.
 */

export const VANTAGE_A2UI_CATALOG_ID = 'vantage.a2ui@1' as const;

export const jsonPointerRefSchema = z.strictObject({
  '@path': z.string().regex(/^\/[A-Za-z0-9_./-]*$/)
});
export type JsonPointerRef = z.infer<typeof jsonPointerRefSchema>;

export const scalarOrPathSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  jsonPointerRefSchema
]);
export type ScalarOrPath = z.infer<typeof scalarOrPathSchema>;

export const a2uiActionTriggerSchema = z.strictObject({
  name: z.enum([
    'entry.update',
    'entry.scale',
    'entry.remove',
    'pending.confirm',
    'pending.cancel'
  ]),
  context: z.record(z.string(), z.unknown()).default({})
});
export type A2uiActionTrigger = z.infer<typeof a2uiActionTriggerSchema>;

const baseId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const a2uiComponentSchema = z.discriminatedUnion('component', [
  z.strictObject({
    id: baseId,
    component: z.literal('Card'),
    children: z.array(baseId).max(24),
    tone: z.enum(['default', 'subtle', 'accent']).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('Column'),
    children: z.array(baseId).max(32),
    gap: z.enum(['xs', 'sm', 'md']).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('Row'),
    children: z.array(baseId).max(32),
    wrap: z.boolean().optional(),
    align: z.enum(['start', 'center', 'between']).optional(),
    gap: z.enum(['xs', 'sm', 'md']).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('Text'),
    text: scalarOrPathSchema,
    variant: z.enum(['title', 'subtitle', 'body', 'caption']).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('Badge'),
    text: scalarOrPathSchema,
    tone: z.enum(['neutral', 'success', 'warning', 'accent']).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('Divider')
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('MetricPill'),
    label: z.string().min(1).max(80),
    value: scalarOrPathSchema,
    derived: z.boolean().optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('NumberField'),
    label: z.string().min(1).max(80),
    bind: jsonPointerRefSchema,
    min: z.number().optional(),
    step: z.number().optional(),
    role: z.enum(['quantity', 'value']).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('TextField'),
    label: z.string().min(1).max(80),
    bind: jsonPointerRefSchema,
    role: z.enum(['unit', 'value']).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('SelectField'),
    label: z.string().min(1).max(80),
    bind: jsonPointerRefSchema,
    options: z.array(z.string().max(80)).max(60),
    role: z.enum(['unit', 'value']).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('Button'),
    label: z.string().min(1).max(60),
    variant: z.enum(['primary', 'secondary', 'ghost', 'danger']).optional(),
    showWhenDirty: z.boolean().optional(),
    action: a2uiActionTriggerSchema
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('KpiTile'),
    title: z.string().min(1).max(100),
    value: scalarOrPathSchema,
    unit: z.string().max(32).optional(),
    note: z.string().max(160).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('ProgressBar'),
    title: z.string().min(1).max(100),
    value: scalarOrPathSchema,
    target: z.number(),
    comparator: z.enum(['at-least', 'at-most', 'between']).optional(),
    unit: z.string().max(32).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('ChartSurface'),
    title: z.string().min(1).max(100),
    lego: z.string().max(64),
    draw: z.string().max(32),
    rowsPath: jsonPointerRefSchema,
    xField: z.string().max(64).optional(),
    yField: z.string().max(64).optional()
  }),
  z.strictObject({
    id: baseId,
    component: z.literal('DataTable'),
    title: z.string().min(1).max(100),
    columns: z.array(z.strictObject({
      field: z.string().min(1).max(64),
      label: z.string().min(1).max(80)
    })).max(24),
    rowsPath: jsonPointerRefSchema
  })
]);
export type A2uiComponent = z.infer<typeof a2uiComponentSchema>;

export const a2uiSurfaceSchema = z.strictObject({
  surfaceId: z.string().regex(/^[A-Za-z0-9_-]{3,80}$/),
  catalogId: z.literal(VANTAGE_A2UI_CATALOG_ID),
  kind: z.enum(['entry', 'pending', 'page']),
  rootId: baseId,
  components: z.array(a2uiComponentSchema).min(1).max(200),
  dataModel: z.record(z.string(), z.unknown())
});
export type A2uiSurface = z.infer<typeof a2uiSurfaceSchema>;

export const a2uiUserActionRequestSchema = z.strictObject({
  surfaceId: z.string().regex(/^[A-Za-z0-9_-]{3,80}$/),
  action: a2uiActionTriggerSchema,
  dataModel: z.record(z.string(), z.unknown()).optional()
});
export type A2uiUserActionRequest = z.infer<typeof a2uiUserActionRequestSchema>;

export type A2uiWireEnvelope =
  | { type: 'createSurface'; surfaceId: string; catalogId: typeof VANTAGE_A2UI_CATALOG_ID; rootId: string }
  | { type: 'updateComponents'; surfaceId: string; components: A2uiComponent[] }
  | { type: 'updateDataModel'; surfaceId: string; path?: string; value: Record<string, unknown> }
  | { type: 'deleteSurface'; surfaceId: string };

/** RFC 6901 JSON Pointer reader (`/@path`). */
export function readJsonPointer(model: Record<string, unknown>, pointer: string): unknown {
  if (!pointer || pointer === '/') return model;
  if (!pointer.startsWith('/')) return undefined;
  const segments = pointer
    .slice(1)
    .split('/')
    .map(seg => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cursor: unknown = model;
  for (const seg of segments) {
    if (cursor == null || typeof cursor !== 'object') return undefined;
    if (Array.isArray(cursor)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
    } else {
      cursor = (cursor as Record<string, unknown>)[seg];
    }
  }
  return cursor;
}

/** RFC 6901 JSON Pointer immutable writer (`/@path`). */
export function writeJsonPointer(
  model: Record<string, unknown>,
  pointer: string,
  nextValue: unknown
): Record<string, unknown> {
  if (!pointer.startsWith('/') || pointer === '/') {
    return typeof nextValue === 'object' && nextValue !== null && !Array.isArray(nextValue)
      ? { ...(nextValue as Record<string, unknown>) }
      : model;
  }
  const segments = pointer
    .slice(1)
    .split('/')
    .map(seg => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  const clone: Record<string, unknown> = structuredClone(model);
  let cursor: Record<string, unknown> = clone;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const key = segments[i]!;
    const existing = cursor[key];
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  const leaf = segments.at(-1)!;
  cursor[leaf] = nextValue;
  return clone;
}

/** Emit standard A2UI v1.0 streaming wire envelopes from a complete surface. */
export function surfaceToWireEnvelopes(surface: A2uiSurface): A2uiWireEnvelope[] {
  const validated = a2uiSurfaceSchema.parse(surface);
  return [
    {
      type: 'createSurface',
      surfaceId: validated.surfaceId,
      catalogId: validated.catalogId,
      rootId: validated.rootId
    },
    {
      type: 'updateDataModel',
      surfaceId: validated.surfaceId,
      value: validated.dataModel
    },
    {
      type: 'updateComponents',
      surfaceId: validated.surfaceId,
      components: validated.components
    }
  ];
}

const numericFieldTypes = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating']);

export type BuildEntrySurfaceInput = {
  surfaceId?: string;
  trackerId: string;
  trackerName: string;
  timeField: string;
  fields: readonly TrackerField[];
  entryId: string;
  values: Record<string, unknown>;
};

/**
 * Builds an interactive A2UI v1.0 surface for a saved tracker row:
 * - Two-way bound quantity & unit controls with client-side per-unit scaling metadata
 * - Live JSON-pointer bound MetricPills using human field labels
 * - 1-tap Half (0.5x), Double (2x), Save edit, and Undo (remove) action triggers
 */
export function buildEntryA2uiSurface(input: BuildEntrySurfaceInput): A2uiSurface {
  const safeId = (input.surfaceId ?? `entry-${input.entryId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)}`)
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64) || 'entry-surface';
  const keyField = input.fields.find(f => f.type === 'text' && f.name !== input.timeField);
  const unitField = detectUnitField(input.fields, input.timeField, keyField?.name);
  const qtyField = detectQuantityField(input.fields, input.timeField, keyField?.name);

  const rawTitle = keyField && input.values[keyField.name] != null && String(input.values[keyField.name]).trim() !== ''
    ? String(input.values[keyField.name]).trim()
    : input.trackerName;

  const components: A2uiComponent[] = [];
  const cardChildren: string[] = ['hdr'];

  // 1. Header row: primary item label + table badge + live status badge
  components.push(
    { id: 'title', component: 'Text', text: { '@path': '/title' }, variant: 'title' },
    { id: 'tbl_badge', component: 'Badge', text: { '@path': '/trackerName' }, tone: 'neutral' },
    { id: 'status_badge', component: 'Badge', text: { '@path': '/statusText' }, tone: 'success' },
    { id: 'hdr', component: 'Row', children: ['title', 'tbl_badge', 'status_badge'], align: 'between', wrap: true, gap: 'xs' }
  );

  // 2. Interactive two-way quantity + unit controls (if quantity field exists)
  const controlChildren: string[] = [];
  if (qtyField && input.values[qtyField.name] != null && input.values[qtyField.name] !== '') {
    components.push({
      id: 'qty_in',
      component: 'NumberField',
      label: qtyField.label || qtyField.name,
      bind: { '@path': `/values/${qtyField.name}` },
      min: 0,
      step: 0.25,
      role: 'quantity'
    });
    controlChildren.push('qty_in');
  }
  if (unitField && input.values[unitField.name] != null && input.values[unitField.name] !== '') {
    if (unitField.type === 'choice' && unitField.choices?.length) {
      const opts = unitField.choices.includes(String(input.values[unitField.name]))
        ? [...unitField.choices]
        : [String(input.values[unitField.name]), ...unitField.choices];
      components.push({
        id: 'unit_in',
        component: 'SelectField',
        label: unitField.label || unitField.name,
        bind: { '@path': `/values/${unitField.name}` },
        options: opts,
        role: 'unit'
      });
    } else {
      components.push({
        id: 'unit_in',
        component: 'TextField',
        label: unitField.label || unitField.name,
        bind: { '@path': `/values/${unitField.name}` },
        role: 'unit'
      });
    }
    controlChildren.push('unit_in');
  }
  if (controlChildren.length > 0) {
    components.push({
      id: 'save_btn',
      component: 'Button',
      label: 'Save',
      variant: 'primary',
      showWhenDirty: true,
      action: {
        name: 'entry.update',
        context: { trackerId: input.trackerId, entryId: input.entryId }
      }
    });
    controlChildren.push('save_btn');
    components.push({
      id: 'ctrl_row',
      component: 'Row',
      children: controlChildren,
      align: 'center',
      wrap: true,
      gap: 'xs'
    });
    cardChildren.push('ctrl_row');
  }

  // 3. Reactive MetricPills for remaining fields (derived numbers scale live with qty/unit in client!)
  const metricChildren: string[] = [];
  const derivedFields: string[] = [];
  let idx = 0;
  for (const field of input.fields) {
    if (
      field.name === keyField?.name ||
      field.name === qtyField?.name ||
      field.name === unitField?.name ||
      field.name === input.timeField
    ) {
      continue;
    }
    const val = input.values[field.name];
    if (val === undefined || val === null || val === '') continue;
    const isDerivedNum = Boolean(qtyField && unitField && numericFieldTypes.has(field.type) && Number.isFinite(Number(val)));
    if (isDerivedNum) derivedFields.push(field.name);
    const pillId = `m_${idx}`;
    idx += 1;
    components.push({
      id: pillId,
      component: 'MetricPill',
      label: field.label || field.name,
      value: { '@path': `/values/${field.name}` },
      ...(isDerivedNum ? { derived: true } : {})
    });
    metricChildren.push(pillId);
  }
  if (metricChildren.length > 0) {
    components.push({
      id: 'metrics_row',
      component: 'Row',
      children: metricChildren,
      wrap: true,
      gap: 'xs'
    });
    cardChildren.push('metrics_row');
  }

  // 4. 1-tap bidirectional A2UI actions: Half (0.5x), Double (2x), Undo
  const actionChildren: string[] = [];
  if (qtyField && Number(input.values[qtyField.name]) > 0) {
    components.push(
      {
        id: 'half_btn',
        component: 'Button',
        label: '½× Half',
        variant: 'secondary',
        action: {
          name: 'entry.scale',
          context: { trackerId: input.trackerId, entryId: input.entryId, factor: 0.5 }
        }
      },
      {
        id: 'dbl_btn',
        component: 'Button',
        label: '2× Double',
        variant: 'secondary',
        action: {
          name: 'entry.scale',
          context: { trackerId: input.trackerId, entryId: input.entryId, factor: 2 }
        }
      }
    );
    actionChildren.push('half_btn', 'dbl_btn');
  }
  components.push({
    id: 'undo_btn',
    component: 'Button',
    label: 'Undo',
    variant: 'ghost',
    action: {
      name: 'entry.remove',
      context: { trackerId: input.trackerId, entryId: input.entryId }
    }
  });
  actionChildren.push('undo_btn');
  components.push({
    id: 'act_row',
    component: 'Row',
    children: actionChildren,
    align: 'start',
    wrap: true,
    gap: 'xs'
  });
  cardChildren.push('act_row');

  components.push({
    id: 'root',
    component: 'Card',
    children: cardChildren,
    tone: 'default'
  });

  const baseQty = qtyField ? Number(input.values[qtyField.name]) : null;
  const baseUnit = unitField ? String(input.values[unitField.name] ?? '') : '';

  return a2uiSurfaceSchema.parse({
    surfaceId: safeId,
    catalogId: VANTAGE_A2UI_CATALOG_ID,
    kind: 'entry',
    rootId: 'root',
    components,
    dataModel: {
      title: rawTitle,
      trackerId: input.trackerId,
      trackerName: input.trackerName,
      entryId: input.entryId,
      statusText: 'Saved',
      qtyField: qtyField?.name ?? null,
      unitField: unitField?.name ?? null,
      baseQty: Number.isFinite(baseQty) ? baseQty : null,
      baseUnit,
      derivedFields,
      baseValues: structuredClone(input.values),
      values: structuredClone(input.values)
    }
  });
}

/**
 * Builds an interactive A2UI v1.0 confirmation surface when a proposed change awaits confirmation.
 */
export function buildPendingA2uiSurface(input: {
  surfaceId: string;
  title: string;
  summary: string;
}): A2uiSurface {
  const safeId = input.surfaceId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'pending-surface';
  return a2uiSurfaceSchema.parse({
    surfaceId: safeId,
    catalogId: VANTAGE_A2UI_CATALOG_ID,
    kind: 'pending',
    rootId: 'root',
    components: [
      { id: 'hdr_title', component: 'Text', text: { '@path': '/title' }, variant: 'title' },
      { id: 'hdr_badge', component: 'Badge', text: { '@path': '/statusText' }, tone: 'warning' },
      { id: 'hdr', component: 'Row', children: ['hdr_title', 'hdr_badge'], align: 'between', wrap: true, gap: 'xs' },
      { id: 'desc', component: 'Text', text: { '@path': '/summary' }, variant: 'body' },
      {
        id: 'confirm_btn',
        component: 'Button',
        label: '✓ Confirm',
        variant: 'primary',
        action: { name: 'pending.confirm', context: {} }
      },
      {
        id: 'cancel_btn',
        component: 'Button',
        label: 'Cancel',
        variant: 'ghost',
        action: { name: 'pending.cancel', context: {} }
      },
      { id: 'acts', component: 'Row', children: ['confirm_btn', 'cancel_btn'], gap: 'xs', wrap: true },
      { id: 'root', component: 'Card', children: ['hdr', 'desc', 'acts'], tone: 'accent' }
    ],
    dataModel: {
      title: input.title,
      summary: input.summary,
      statusText: 'Needs confirmation'
    }
  });
}

export type QueryResultLike = {
  id: string;
  rows: ReadonlyArray<Record<string, unknown>>;
};

/**
 * PageSpec -> A2UI v1.0 Native Surface Adapter.
 * Converts any Vantage PageSpec + resolved query rows into a platform-neutral A2UI surface
 * so native iOS SwiftUI, Apple Watch, Flutter, or Desk Companion apps can render any
 * Vantage dashboard natively without webviews or backend duplication.
 */
export function pageSpecToA2uiSurface(
  pageSpec: PageSpec,
  queryResults: readonly QueryResultLike[] = [],
  surfaceId = 'page-surface'
): A2uiSurface {
  const safeId = surfaceId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'page-surface';
  const queriesModel: Record<string, unknown> = {};
  const byQuery = new Map<string, ReadonlyArray<Record<string, unknown>>>();
  for (const q of queryResults) {
    queriesModel[q.id] = q.rows;
    byQuery.set(q.id, q.rows);
  }

  const components: A2uiComponent[] = [];
  const childIds: string[] = [];
  const scalarsModel: Record<string, unknown> = {};

  pageSpec.components.forEach((comp, idx) => {
    const cid = `c_${idx}_${comp.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)}`;
    const cAny = comp as Record<string, unknown>;
    const qId = typeof cAny.query === 'string' ? cAny.query : '';
    const rows = qId ? (byQuery.get(qId) ?? []) : [];

    if (comp.draw === 'text') {
      components.push({
        id: cid,
        component: 'Text',
        text: String(cAny.text ?? pageSpec.title),
        variant: idx === 0 ? 'title' : 'body'
      });
      childIds.push(cid);
      return;
    }

    if (comp.draw === 'number') {
      const vf = typeof cAny.valueField === 'string' ? cAny.valueField : 'value';
      const nums = rows.map(r => Number(r[vf])).filter(Number.isFinite);
      const agg = typeof cAny.aggregation === 'string' ? cAny.aggregation : 'latest';
      let computed: number | null = null;
      if (nums.length > 0) {
        if (agg === 'sum') computed = Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
        else if (agg === 'avg' || agg === 'mean') computed = Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100;
        else computed = nums.at(-1) ?? null;
      }
      scalarsModel[cid] = computed;
      components.push({
        id: cid,
        component: 'KpiTile',
        title: String(cAny.title ?? comp.id),
        value: { '@path': `/scalars/${cid}` },
        ...(typeof cAny.unit === 'string' && cAny.unit ? { unit: cAny.unit } : {})
      });
      childIds.push(cid);
      return;
    }

    if (comp.draw === 'goal') {
      const vf = typeof cAny.valueField === 'string' ? cAny.valueField : 'value';
      const nums = rows.map(r => Number(r[vf])).filter(Number.isFinite);
      const current = nums.length > 0 ? Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100 : 0;
      const target = typeof cAny.target === 'number' && Number.isFinite(cAny.target) ? cAny.target : 0;
      scalarsModel[cid] = current;
      const cmp = cAny.goalComparator === 'at-most' || cAny.goalComparator === 'between'
        ? cAny.goalComparator
        : 'at-least';
      components.push({
        id: cid,
        component: 'ProgressBar',
        title: String(cAny.title ?? comp.id),
        value: { '@path': `/scalars/${cid}` },
        target,
        comparator: cmp,
        ...(typeof cAny.unit === 'string' && cAny.unit ? { unit: cAny.unit } : {})
      });
      childIds.push(cid);
      return;
    }

    if (comp.draw === 'table') {
      const rawCols = Array.isArray(cAny.columns) ? cAny.columns : [];
      const columns = rawCols
        .filter((col): col is { field: string; label?: string } => Boolean(col && typeof col === 'object' && typeof (col as { field?: unknown }).field === 'string'))
        .map(col => ({ field: col.field, label: col.label || col.field }));
      const queryKey = qId.replace(/[^A-Za-z0-9_.-]/g, '') || 'default';
      if (!(queryKey in queriesModel)) queriesModel[queryKey] = [];
      components.push({
        id: cid,
        component: 'DataTable',
        title: String(cAny.title ?? pageSpec.title),
        columns,
        rowsPath: { '@path': `/queries/${queryKey}` }
      });
      childIds.push(cid);
      return;
    }

    // Charts & specialized visual Legos (line, bars, scatter, year-grid, matrix, etc.)
    const queryKey = qId.replace(/[^A-Za-z0-9_.-]/g, '') || 'default';
    if (!(queryKey in queriesModel)) queriesModel[queryKey] = [];
    components.push({
      id: cid,
      component: 'ChartSurface',
      title: String(cAny.title ?? pageSpec.title),
      lego: comp.lego,
      draw: comp.draw ?? 'chart',
      rowsPath: { '@path': `/queries/${queryKey}` },
      ...(typeof cAny.xField === 'string' ? { xField: cAny.xField } : {}),
      ...(typeof cAny.yField === 'string' ? { yField: cAny.yField } : {})
    });
    childIds.push(cid);
  });

  if (childIds.length === 0) {
    components.push({ id: 'empty_txt', component: 'Text', text: pageSpec.title, variant: 'title' });
    childIds.push('empty_txt');
  }

  components.push({
    id: 'root',
    component: 'Column',
    children: childIds,
    gap: 'md'
  });

  return a2uiSurfaceSchema.parse({
    surfaceId: safeId,
    catalogId: VANTAGE_A2UI_CATALOG_ID,
    kind: 'page',
    rootId: 'root',
    components,
    dataModel: {
      title: pageSpec.title,
      scalars: scalarsModel,
      queries: queriesModel
    }
  });
}
