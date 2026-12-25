import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { listValuationBindings } from './asset-valuation-connector.js';
import { selectTrackerEntries } from './store-adapter.js';
import { readTableSettings } from './table-settings.js';
import { listTrackers, saveEntry, trackerContract, type TrackerField } from './trackers.js';

/**
 * Generic Sinking-Fund Obligation Runway, Consolidated Net-Worth Summary & Quick Transaction Capture Engine.
 * 1. Scans any table pairing a future secondary date column with numeric/currency columns
 *    to calculate upcoming 30d/90d/365d obligations and required monthly/daily set-aside.
 * 2. Aggregates current valuation totals across asset tables + safe valuation bindings.
 * 3. Parses raw quick-capture text (e.g. bank/payment alert lines from iOS Shortcuts) into structured rows.
 * Code knows shapes; data knows subjects.
 */

export type UpcomingObligationItem = {
  entryId: string;
  tableName: string;
  title: string;
  dueDate: string;
  daysAway: number;
  amount: number;
  unit: string;
  requiredPerMonth: number;
  requiredPerDay: number;
};

export type AssetTableSummary = {
  tableName: string;
  rowCount: number;
  totalValue: number;
};

export type SinkingFundRunwayReport = {
  anchorDate: string;
  dueNext30Days: number;
  dueNext90Days: number;
  dueNext365Days: number;
  recommendedMonthlySetAside: number;
  recommendedDailySetAside: number;
  obligations: UpcomingObligationItem[];
  consolidatedAssetTotal: number;
  assetBreakdown: AssetTableSummary[];
};

const numericSet = new Set<string>(['money', 'number']);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function parseNumeric(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[^0-9.-]/g, '');
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function daysBetween(anchorIso: string, futureIso: string): number {
  const a = Date.parse(`${anchorIso.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${futureIso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/**
 * Pure shape-based selection of the periodic payment field when a dated obligation table has multiple numeric columns:
 * excludes duration/term/count fields ('yr', 'yrs', 'years', '%') and, when two large monetary columns coexist
 * (e.g. principal/coverage ceiling vs periodic installment differing by >= 4x median ratio), picks the smaller recurring installment!
 */
function pickPeriodicAmountField(
  fields: readonly TrackerField[],
  timeField: string,
  rows: ReadonlyArray<{ values: Record<string, unknown> }>
): TrackerField | null {
  const candidates = fields.filter(f => {
    if (f.name === timeField || !numericSet.has(f.type)) return false;
    const u = (f.unit ?? '').trim().toLowerCase();
    if (u === '%' || u === 'yr' || u === 'yrs' || u === 'years' || u === 'months' || u === 'days') return false;
    return true;
  });
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0]!;

  const medians: Array<{ field: TrackerField; median: number; count: number }> = [];
  for (const f of candidates) {
    const vals = rows
      .map(r => parseNumeric(r.values?.[f.name]))
      .filter((n): n is number => n !== null && n > 100)
      .sort((a, b) => a - b);
    if (vals.length > 0) {
      medians.push({
        field: f,
        median: vals[Math.floor(vals.length / 2)]!,
        count: vals.length
      });
    }
  }
  if (!medians.length) return candidates[0]!;
  if (medians.length === 1) return medians[0]!.field;

  // Sort ascending by median so periodic obligation precedes multi-multiple coverage ceiling
  medians.sort((a, b) => a.median - b.median);
  return medians[0]!.field;
}

export async function computeSinkingFundAndNetWorth(
  pool: Pool,
  workspace: string,
  owner: string,
  anchorDateInput?: string
): Promise<SinkingFundRunwayReport> {
  const anchorDate =
    anchorDateInput && /^\d{4}-\d{2}-\d{2}$/.test(anchorDateInput)
      ? anchorDateInput
      : new Date().toISOString().slice(0, 10);

  const [trackers, bindings] = await Promise.all([
    listTrackers(pool, workspace, owner),
    listValuationBindings(pool, workspace, owner).catch(() => [])
  ]);

  const obligations: UpcomingObligationItem[] = [];
  const assetBreakdown: AssetTableSummary[] = [];

  for (const tr of trackers) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const secondaryDates = contract.fields.filter(f => f.type === 'date' && f.name !== contract.timeField);
    const settings = await readTableSettings(pool, workspace, owner, tr.id).catch(() => undefined);
    const titleField =
      settings?.labelField ??
      contract.fields.find(f => f.type === 'text' && f.name !== contract.timeField)?.name ??
      null;

    const stored = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 160).catch(
      () => []
    );
    if (!stored.length) continue;

    // 1. Check upcoming dated obligations (rows with future secondary date + periodic numeric amount)
    if (secondaryDates.length > 0) {
      const futureRows = stored.filter(r =>
        secondaryDates.some(df => {
          const d = String(r.values?.[df.name] ?? '').slice(0, 10);
          return /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= anchorDate;
        })
      );
      const amtField = pickPeriodicAmountField(contract.fields, contract.timeField, futureRows);
      if (amtField && futureRows.length > 0) {
        for (const r of futureRows) {
          const amt = parseNumeric(r.values?.[amtField.name]);
          if (amt === null || amt <= 0) continue;
          for (const df of secondaryDates) {
            const due = String(r.values?.[df.name] ?? '').slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || due < anchorDate) continue;
            const daysAway = daysBetween(anchorDate, due);
            if (daysAway > 400) continue;
            const effectiveDays = Math.max(1, daysAway);
            const monthsLeft = Math.max(1, effectiveDays / 30.4375);
            const title =
              (titleField && String(r.values?.[titleField] ?? '').trim()) ||
              `${tr.name} (${due})`;
            obligations.push({
              entryId: r.id,
              tableName: tr.name,
              title,
              dueDate: due,
              daysAway,
              amount: round2(amt),
              unit: amtField.unit ?? '',
              requiredPerMonth: round2(amt / monthsLeft),
              requiredPerDay: round2(amt / effectiveDays)
            });
          }
        }
      }
    }

    // 2. Check asset / holding valuation tables (tables with valuation bindings or current_value / invested columns)
    const tableBindings = bindings.filter(b => b.tableName.toLowerCase() === tr.name.toLowerCase());
    const valueFieldCandidate =
      (tableBindings[0]?.targetValueField
        ? contract.fields.find(f => f.name === tableBindings[0]!.targetValueField)
        : undefined) ??
      contract.fields.find(
        f =>
          f.type === 'money' ||
          (f.type === 'number' && /^(current_value|estimated_value|market_value|invested)$/i.test(f.name))
      );

    if (valueFieldCandidate && secondaryDates.length === 0) {
      let sum = 0;
      let count = 0;
      const seenItemKeys = new Set<string>();
      for (const r of stored) {
        const itemKey = titleField ? String(r.values?.[titleField] ?? r.id).trim().toLowerCase() : r.id;
        if (seenItemKeys.has(itemKey)) continue;
        seenItemKeys.add(itemKey);
        const v = parseNumeric(r.values?.[valueFieldCandidate.name]);
        const fallback =
          v && v > 0
            ? v
            : parseNumeric(r.values?.invested) ?? parseNumeric(r.values?.principal) ?? 0;
        if (fallback > 0) {
          sum += fallback;
          count += 1;
        }
      }
      // Include live valuation binding totals for any row whose stored value is still 0
      if (tableBindings.length > 0) {
        const boundTotal = tableBindings.reduce((acc, b) => acc + (b.lastTotalValue ?? 0), 0);
        if (boundTotal > sum) sum = boundTotal;
      }
      if (sum > 0) {
        assetBreakdown.push({
          tableName: tr.name,
          rowCount: count || tableBindings.length,
          totalValue: round2(sum)
        });
      }
    }
  }

  obligations.sort((a, b) => a.daysAway - b.daysAway);
  assetBreakdown.sort((a, b) => b.totalValue - a.totalValue);

  const dueNext30Days = round2(obligations.filter(o => o.daysAway <= 30).reduce((s, o) => s + o.amount, 0));
  const dueNext90Days = round2(obligations.filter(o => o.daysAway <= 90).reduce((s, o) => s + o.amount, 0));
  const dueNext365Days = round2(obligations.filter(o => o.daysAway <= 365).reduce((s, o) => s + o.amount, 0));
  const recommendedMonthlySetAside = round2(
    obligations.filter(o => o.daysAway <= 365).reduce((s, o) => s + o.requiredPerMonth, 0)
  );
  const recommendedDailySetAside = round2(
    obligations.filter(o => o.daysAway <= 365).reduce((s, o) => s + o.requiredPerDay, 0)
  );
  const consolidatedAssetTotal = round2(assetBreakdown.reduce((s, a) => s + a.totalValue, 0));

  return {
    anchorDate,
    dueNext30Days,
    dueNext90Days,
    dueNext365Days,
    recommendedMonthlySetAside,
    recommendedDailySetAside,
    obligations,
    consolidatedAssetTotal,
    assetBreakdown
  };
}

/**
 * Parse a raw payment / SMS / quick-capture line (e.g. "Rs. 650.00 paid to Shell Petrol via UPI" or "420 Coffee Shop")
 * and append directly to the user's target transaction table (<100ms, ₹0 AI cost).
 */
export function extractQuickCaptureFields(rawText: string): {
  amount: number;
  counterparty: string;
  direction: 'outflow' | 'inflow';
} | null {
  const clean = rawText.replace(/\s+/g, ' ').trim();
  if (!clean) return null;

  const currencyMatch =
    /(?:₹|rs\.?|inr)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i.exec(clean) ??
    /([0-9][0-9,]*(?:\.\d{1,2})?)\s*(?:₹|rs\.?|inr)/i.exec(clean) ??
    /\b([0-9]{2,7}(?:\.\d{1,2})?)\b/.exec(clean);
  if (!currencyMatch) return null;

  const amount = Number(currencyMatch[1]!.replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const isInflow = /\b(credited|received|refund|salary|deposit)\b/i.test(clean) && !/\b(debited|paid|sent)\b/i.test(clean);

  const toMatch =
    /\b(?:to|at|towards|for|vpa)\s+([A-Za-z0-9@._&\s-]{2,48}?)(?:\s+(?:on|via|ref|upi|avl|bal|from)\b|[.,;]|$)/i.exec(
      clean
    );
  let counterparty = toMatch ? toMatch[1]!.trim() : '';
  if (!counterparty) {
    counterparty = clean
      .replace(currencyMatch[0], '')
      .replace(/\b(paid|sent|debited|credited|via|upi|rs\.?|inr)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
  }
  if (!counterparty) counterparty = 'Quick Capture';

  return {
    amount: round2(amount),
    counterparty,
    direction: isInflow ? 'inflow' : 'outflow'
  };
}

export async function recordQuickTransactionCapture(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    text: string;
    tableName?: string | undefined;
    category?: string | undefined;
    timeZone?: string | undefined;
    now?: Date | undefined;
  }
): Promise<{
  ok: boolean;
  entryId: string;
  tableName: string;
  amount: number;
  counterparty: string;
}> {
  const parsed = extractQuickCaptureFields(input.text);
  if (!parsed) {
    throw new Error('Could not find a valid numeric amount in quick-capture text.');
  }

  const trackers = await listTrackers(pool, workspace, owner);
  const tr =
    (input.tableName
      ? trackers.find(t => t.name.toLowerCase() === input.tableName!.trim().toLowerCase())
      : undefined) ??
    trackers.find(t => {
      const hasDesc = t.fields.some(f => f.type === 'text' && f.name !== t.timeField);
      const hasAmt = t.fields.some(f => (f.type === 'money' || f.type === 'number') && f.name === 'amount');
      const hasKind = t.fields.some(f => f.type === 'choice' && Array.isArray(f.choices) && f.choices.includes('expense'));
      return hasDesc && hasAmt && hasKind;
    });
  if (!tr) {
    throw new Error('Specify target tableName for quick-capture.');
  }

  const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
  const tz = input.timeZone || 'Asia/Kolkata';
  const now = input.now ?? new Date();
  const localDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);

  const textFields = contract.fields.filter(f => f.type === 'text' && f.name !== contract.timeField);
  const descField =
    contract.fields.find(f => f.type === 'text' && /desc|name|title|item|merchant/i.test(f.name))?.name ??
    textFields[0]?.name;
  const numField =
    contract.fields.find(f => f.type === 'money' || (f.type === 'number' && f.name !== contract.timeField))?.name;
  if (!numField) throw new Error('Target table has no numeric amount column.');

  const values: Record<string, unknown> = {
    [contract.timeField]: localDate,
    [numField]: parsed.amount,
    ...(descField ? { [descField]: parsed.counterparty } : {})
  };

  // Populate any required choice/text defaults safely so row validation never fails
  for (const f of contract.fields) {
    if (values[f.name] !== undefined || f.name === contract.timeField) continue;
    if (f.type === 'choice' && Array.isArray(f.choices) && f.choices.length > 0) {
      if (parsed.direction === 'inflow' && f.choices.includes('income')) values[f.name] = 'income';
      else if (f.choices.includes('expense')) values[f.name] = 'expense';
      else if (f.choices.includes('posted')) values[f.name] = 'posted';
      else if (f.required) values[f.name] = f.choices[0]!;
    } else if (f.type === 'text' && f.required) {
      values[f.name] = input.category?.trim() || 'General';
    }
  }

  const saved = await saveEntry(
    pool,
    workspace,
    owner,
    owner,
    tr.id,
    values,
    now.toISOString(),
    tz,
    `quick-capture-${now.getTime()}-${randomUUID().slice(0, 8)}`
  );

  return {
    ok: true,
    entryId: saved.id,
    tableName: tr.name,
    amount: parsed.amount,
    counterparty: parsed.counterparty
  };
}
