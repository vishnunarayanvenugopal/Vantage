import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { selectTrackerEntries } from './store-adapter.js';
import { evaluateGoal, listGoals, resolveEffectiveGoals, tableGoal, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { readTableSettings } from './table-settings.js';
import {
  detectQuantityField,
  detectUnitField,
  listTrackers,
  saveEntry,
  trackerContract,
  type TrackerContract
} from './trackers.js';

/**
 * Generic One-Tap "Quick Log" Preset Chips Engine (₹0 AI cost, <150ms direct DB write).
 * Supports both user-pinned single/multi-row preset bundles AND auto-discovered frequent entries
 * from any table's history without naming any subject, table, or field.
 * Code knows shapes; data knows subjects.
 */

export type QuickLogPreset = {
  id: string;
  kind: 'pinned' | 'frequent';
  tableName: string;
  trackerId: string;
  label: string;
  subtitle: string;
  rowsPayload: Array<Record<string, unknown>>;
  pinned: boolean;
  useCount: number;
};

const checkedPools = new WeakSet<Pool>();

export async function ensureQuickPresetTables(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM quick_log_presets LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Fallback for unmigrated local test pools
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS quick_log_presets (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        table_name text NOT NULL,
        label text NOT NULL,
        rows_payload jsonb NOT NULL DEFAULT '[]'::jsonb,
        pinned boolean NOT NULL DEFAULT true,
        use_count integer NOT NULL DEFAULT 0,
        last_used_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    checkedPools.add(pool);
  } catch {
    // Relies on 042 migration in personal runtime
  }
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function stripTemporalFields(
  values: Record<string, unknown>,
  contract: TrackerContract
): Record<string, unknown> {
  const temporalNames = new Set(
    contract.fields
      .filter(f => f.name === contract.timeField || f.type === 'time')
      .map(f => f.name)
  );
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (temporalNames.has(k)) continue;
    if (v === undefined || v === null || v === '') continue;
    clean[k] = v;
  }
  return clean;
}

function summarizeTemplateRows(
  rowsPayload: ReadonlyArray<Record<string, unknown>>,
  contract: TrackerContract,
  keyField: string | null,
  qtyField: string | null,
  unitField: string | null
): { label: string; subtitle: string } {
  if (!rowsPayload.length) return { label: contract.name, subtitle: '' };
  const first = rowsPayload[0]!;

  const formatSingleLabel = (row: Record<string, unknown>): string => {
    const keyVal = keyField && row[keyField] != null ? String(row[keyField]).trim() : '';
    const qtyVal = qtyField && row[qtyField] != null ? row[qtyField] : null;
    const unitVal = unitField && row[unitField] != null ? String(row[unitField]).trim() : '';
    if (keyVal) {
      if (qtyVal !== null && qtyVal !== '') {
        return `${keyVal} (${qtyVal}${unitVal ? ' ' + unitVal : ''})`;
      }
      return keyVal;
    }
    const firstNumField = contract.fields.find(
      f => f.name !== contract.timeField && typeof row[f.name] === 'number'
    );
    if (firstNumField) {
      return `${firstNumField.label}: ${row[firstNumField.name]}${firstNumField.unit ? ' ' + firstNumField.unit : ''}`;
    }
    return contract.name;
  };

  const label =
    rowsPayload.length === 1
      ? formatSingleLabel(first)
      : `${rowsPayload.slice(0, 2).map(formatSingleLabel).join(' + ')}${
          rowsPayload.length > 2 ? ` +${rowsPayload.length - 2}` : ''
        }`;

  // Summarize up to 3 numeric totals across the bundle
  const numericFields = contract.fields
    .filter(
      f =>
        f.name !== contract.timeField &&
        f.name !== qtyField &&
        ['number', 'count', 'money', 'percent', 'duration'].includes(f.type)
    )
    .slice(0, 3);

  const parts: string[] = [];
  for (const nf of numericFields) {
    let sum = 0;
    let count = 0;
    for (const r of rowsPayload) {
      const n = Number(r[nf.name]);
      if (Number.isFinite(n)) {
        sum += n;
        count += 1;
      }
    }
    if (count > 0) {
      parts.push(`${nf.label} ${round2(sum)}${nf.unit ? ' ' + nf.unit : ''}`);
    }
  }
  return { label: label.slice(0, 64), subtitle: parts.join(' · ').slice(0, 80) };
}

/** List pinned presets merged with auto-discovered frequent 1-tap items across tables. */
export async function listQuickPresets(
  pool: Pool,
  workspace: string,
  owner: string,
  options?: { tableName?: string | undefined; limit?: number | undefined }
): Promise<QuickLogPreset[]> {
  await ensureQuickPresetTables(pool);
  const maxItems = Math.max(1, Math.min(30, options?.limit ?? 14));
  const filterTable = options?.tableName?.trim().toLowerCase() || '';

  const trackers = await listTrackers(pool, workspace, owner);
  const trackerByName = new Map(trackers.map(t => [t.name.toLowerCase(), t]));

  // 1. Load user-pinned presets
  const pinnedRows = await pool
    .query<Record<string, unknown>>(
      `SELECT * FROM quick_log_presets
        WHERE workspace = $1 AND lower(owner) = lower($2)
        ORDER BY pinned DESC, use_count DESC, created_at DESC
        LIMIT 30`,
      [workspace, owner]
    )
    .then(r => r.rows)
    .catch(() => [] as Record<string, unknown>[]);

  const out: QuickLogPreset[] = [];
  const seenSignatures = new Set<string>();

  for (const row of pinnedRows) {
    const tName = String(row.table_name ?? '');
    if (filterTable && tName.toLowerCase() !== filterTable) continue;
    const tr = trackerByName.get(tName.toLowerCase());
    if (!tr) continue;
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const settings = await readTableSettings(pool, workspace, owner, tr.id).catch(() => undefined);
    const unitF = detectUnitField(contract.fields, contract.timeField, settings?.labelField)?.name ?? null;
    const keyF =
      settings?.labelField ??
      contract.fields.find(f => f.type === 'text' && f.name !== contract.timeField && f.name !== unitF)?.name ??
      null;
    const qtyF = detectQuantityField(contract.fields, contract.timeField, keyF ?? undefined)?.name ?? null;

    const rawPayload = Array.isArray(row.rows_payload)
      ? (row.rows_payload as Array<Record<string, unknown>>)
      : [];
    const cleanedRows = rawPayload.map(r => stripTemporalFields(r, contract)).filter(r => Object.keys(r).length > 0);
    if (!cleanedRows.length) continue;

    const autoSummary = summarizeTemplateRows(cleanedRows, contract, keyF, qtyF, unitF);
    const sig = `${tr.name.toLowerCase()}|${JSON.stringify(cleanedRows)}`;
    seenSignatures.add(sig);

    out.push({
      id: String(row.id),
      kind: 'pinned',
      tableName: tr.name,
      trackerId: tr.id,
      label: String(row.label ?? '').trim() || autoSummary.label,
      subtitle: autoSummary.subtitle,
      rowsPayload: cleanedRows,
      pinned: Boolean(row.pinned),
      useCount: Number(row.use_count ?? 0)
    });
  }

  // 2. Auto-discover top recurring entries across tables with keyField (e.g., daily staples/habits)
  for (const tr of trackers) {
    if (out.length >= maxItems) break;
    if (filterTable && tr.name.toLowerCase() !== filterTable) continue;
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const settings = await readTableSettings(pool, workspace, owner, tr.id).catch(() => undefined);
    const unitF = detectUnitField(contract.fields, contract.timeField, settings?.labelField)?.name ?? null;
    const keyF =
      settings?.labelField ??
      contract.fields.find(f => f.type === 'text' && f.name !== contract.timeField && f.name !== unitF)?.name ??
      null;
    if (!keyF) continue;
    const qtyF = detectQuantityField(contract.fields, contract.timeField, keyF)?.name ?? null;

    const recent = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 160).catch(
      () => []
    );
    if (recent.length < 2) continue;

    const buckets = new Map<
      string,
      { count: number; days: Set<string>; template: Record<string, unknown> }
    >();
    for (const entry of recent) {
      const keyVal = String(entry.values?.[keyF] ?? '').trim();
      if (!keyVal) continue;
      const qtyVal = qtyF && entry.values?.[qtyF] != null ? String(entry.values[qtyF]) : '';
      const unitVal = unitF && entry.values?.[unitF] != null ? String(entry.values[unitF]).trim().toLowerCase() : '';
      const groupKey = `${keyVal.toLowerCase()}|${qtyVal}|${unitVal}`;
      const day = String(entry.values?.[contract.timeField] ?? '').slice(0, 10);
      const existing = buckets.get(groupKey);
      if (existing) {
        existing.count += 1;
        if (day) existing.days.add(day);
      } else {
        const clean = stripTemporalFields(entry.values, contract);
        if (Object.keys(clean).length > 0) {
          buckets.set(groupKey, {
            count: 1,
            days: new Set(day ? [day] : []),
            template: clean
          });
        }
      }
    }

    const ranked = [...buckets.entries()]
      .filter(([, b]) => b.count >= 2 && b.days.size >= 2)
      .sort((a, b) => b[1].days.size - a[1].days.size || b[1].count - a[1].count)
      .slice(0, filterTable ? 10 : 4);

    for (const [groupKey, b] of ranked) {
      if (out.length >= maxItems) break;
      const sig = `${tr.name.toLowerCase()}|${JSON.stringify([b.template])}`;
      if (seenSignatures.has(sig)) continue;
      seenSignatures.add(sig);

      const digest = createHash('sha1')
        .update(`${tr.id}|${groupKey}`)
        .digest('hex')
        .slice(0, 16);
      const summary = summarizeTemplateRows([b.template], contract, keyF, qtyF, unitF);
      out.push({
        id: `freq_${digest}`,
        kind: 'frequent',
        tableName: tr.name,
        trackerId: tr.id,
        label: summary.label,
        subtitle: summary.subtitle,
        rowsPayload: [b.template],
        pinned: false,
        useCount: b.count
      });
    }
  }

  return out.slice(0, maxItems);
}

/** Pin a single-row or multi-row preset bundle explicitly. */
export async function saveQuickPreset(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    tableName: string;
    label?: string | undefined;
    rowsPayload: Array<Record<string, unknown>>;
  }
): Promise<QuickLogPreset> {
  await ensureQuickPresetTables(pool);
  const trackers = await listTrackers(pool, workspace, owner);
  const tr = trackers.find(t => t.name.toLowerCase() === input.tableName.trim().toLowerCase());
  if (!tr) throw new Error(`No table named "${input.tableName}"`);

  const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
  const settings = await readTableSettings(pool, workspace, owner, tr.id).catch(() => undefined);
  const unitF = detectUnitField(contract.fields, contract.timeField, settings?.labelField)?.name ?? null;
  const keyF =
    settings?.labelField ??
    contract.fields.find(f => f.type === 'text' && f.name !== contract.timeField && f.name !== unitF)?.name ??
    null;
  const qtyF = detectQuantityField(contract.fields, contract.timeField, keyF ?? undefined)?.name ?? null;
  const cleaned = input.rowsPayload
    .map(r => stripTemporalFields(r, contract))
    .filter(r => Object.keys(r).length > 0)
    .slice(0, 15);
  if (!cleaned.length) throw new Error('Preset requires at least one non-empty row template');

  const autoSummary = summarizeTemplateRows(cleaned, contract, keyF, qtyF, unitF);
  const finalLabel = (input.label?.trim() || autoSummary.label).slice(0, 64);
  const id = randomUUID();

  await pool.query(
    `INSERT INTO quick_log_presets (id, workspace, owner, table_name, label, rows_payload, pinned, use_count)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, true, 0)`,
    [id, workspace, owner, tr.name, finalLabel, JSON.stringify(cleaned)]
  );

  return {
    id,
    kind: 'pinned',
    tableName: tr.name,
    trackerId: tr.id,
    label: finalLabel,
    subtitle: autoSummary.subtitle,
    rowsPayload: cleaned,
    pinned: true,
    useCount: 0
  };
}

export async function deleteQuickPreset(
  pool: Pool,
  workspace: string,
  owner: string,
  presetId: string
): Promise<boolean> {
  await ensureQuickPresetTables(pool);
  if (!/^[0-9a-f-]{36}$/i.test(presetId)) return false;
  const { rowCount } = await pool.query(
    'DELETE FROM quick_log_presets WHERE id = $1 AND workspace = $2 AND lower(owner) = lower($3)',
    [presetId, workspace, owner]
  );
  return (rowCount ?? 0) > 0;
}

/** Execute a 1-tap preset chip directly into Postgres (<100ms, ₹0 AI token cost) and return updated goals. */
export async function executeQuickPreset(
  pool: Pool,
  workspace: string,
  owner: string,
  presetId: string,
  options?: { timeZone?: string | undefined; now?: Date | undefined }
): Promise<{
  ok: boolean;
  preset: QuickLogPreset;
  insertedCount: number;
  entryIds: string[];
  localDate: string;
  localTime: string;
  goals: Array<{ label: string; actual: number; target: number; valueHigh: number | null; unit: string; comparator: string }>;
}> {
  await ensureQuickPresetTables(pool);
  const allPresets = await listQuickPresets(pool, workspace, owner, { limit: 30 });
  const preset = allPresets.find(p => p.id === presetId);
  if (!preset) {
    throw new Error('Quick-log preset not found or expired');
  }

  const trackers = await listTrackers(pool, workspace, owner);
  const tr = trackers.find(t => t.id === preset.trackerId || t.name.toLowerCase() === preset.tableName.toLowerCase());
  if (!tr) throw new Error(`Table "${preset.tableName}" not found`);

  const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
  const tz = options?.timeZone || 'Asia/Kolkata';
  const now = options?.now ?? new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);
  const part = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  const localDate = `${part('year')}-${part('month')}-${part('day')}`;
  const rawHour = part('hour') === '24' ? '00' : part('hour');
  const localTime = `${rawHour}:${part('minute')}`;

  const timeFieldSecondary = contract.fields.find(f => f.type === 'time')?.name ?? null;
  const entryIds: string[] = [];

  for (let idx = 0; idx < preset.rowsPayload.length; idx += 1) {
    const template = preset.rowsPayload[idx]!;
    const values: Record<string, unknown> = {
      ...template,
      [contract.timeField]: localDate,
      ...(timeFieldSecondary ? { [timeFieldSecondary]: localTime } : {})
    };
    const retryKey = `quicklog-${preset.id}-${now.getTime()}-${idx}-${randomUUID().slice(0, 8)}`;
    const saved = await saveEntry(
      pool,
      workspace,
      owner,
      owner,
      tr.id,
      values,
      now.toISOString(),
      tz,
      retryKey
    );
    entryIds.push(saved.id);
  }

  if (preset.kind === 'pinned' && /^[0-9a-f-]{36}$/i.test(preset.id)) {
    await pool
      .query(
        `UPDATE quick_log_presets
            SET use_count = use_count + 1, last_used_at = now(), updated_at = now()
          WHERE id = $1 AND workspace = $2`,
        [preset.id, workspace]
      )
      .catch(() => null);
  }

  // Evaluate updated daily goals for instant feedback bar
  const storedGoals = await listGoals(pool, workspace, owner, tr.id).catch(() => [] as TableGoal[]);
  const combinedGoals = resolveEffectiveGoals(storedGoals, contract).filter(g => g.field && g.period === 'day');
  const recentRows = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 120).catch(
    () => []
  );
  const tableRows: TableRow[] = recentRows.map(e => ({
    id: e.id,
    at: e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt),
    values: e.values
  }));

  const evaluatedGoals: Array<{
    label: string;
    actual: number;
    target: number;
    valueHigh: number | null;
    unit: string;
    comparator: string;
  }> = [];

  for (const g of combinedGoals.slice(0, 5)) {
    if (!g.field) continue;
    const fObj = contract.fields.find(f => f.name === g.field);
    if (!fObj) continue;
    const parsedGoal = tableGoal.safeParse({
      ...g,
      id: (g as { id?: string }).id ?? '00000000-0000-4000-8000-000000000001',
      workspace,
      owner,
      table: tr.id,
      createdAt: `${localDate}T00:00:00.000Z`
    });
    if (!parsedGoal.success) continue;
    const ev = evaluateGoal(contract, tableRows, parsedGoal.data, localDate);
    if (ev.actual !== null) {
      evaluatedGoals.push({
        label: fObj.label || fObj.name,
        actual: round2(ev.actual),
        target: g.value,
        valueHigh: g.valueHigh ?? null,
        unit: fObj.unit ?? '',
        comparator: g.comparator
      });
    }
  }

  return {
    ok: true,
    preset,
    insertedCount: entryIds.length,
    entryIds,
    localDate,
    localTime,
    goals: evaluatedGoals
  };
}
