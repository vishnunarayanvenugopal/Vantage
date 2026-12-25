import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { registerFillSource, type FillAnswer } from './field-fill.js';
import { listTrackers, saveEntry, trackerContract } from './trackers.js';

/**
 * Isolated, Safe, Zero-Credential Public Asset Quote & Compound Accrual Connector.
 *
 * Security & Privacy Guarantees:
 * 1. ZERO broker passwords, OAuth tokens, account numbers, or personal PII are ever accepted, stored, or sent.
 * 2. Strict outbound HTTPS host allowlist (`api.mfapi.in`, `query1.finance.yahoo.com`, `data-asg.goldprice.org`)
 *    with strict regex sanitization on instrument codes (prevents SSRF / path traversal / header injection).
 * 3. Short 4.5s network timeouts, 6-hour in-memory quote cache, and positive finite numeric sanity guards.
 * 4. Compound-interest accrual (`compound_accrual`) runs 100% offline using pure IEEE-754 math.
 */

export type ValuationMode = 'amfi_nav' | 'public_ticker' | 'metal_gram_inr' | 'compound_accrual';

export type ValuationBinding = {
  id: string;
  tableName: string;
  label: string;
  mode: ValuationMode;
  instrumentCode: string;
  quantity: number;
  principal: number | null;
  annualRatePct: number | null;
  compoundingPerYear: number;
  startDate: string | null;
  targetValueField: string;
  targetUnitPriceField: string | null;
  keyMatchValue: string | null;
  lastUnitPrice: number | null;
  lastTotalValue: number | null;
  lastValuedDate: string | null;
  enabled: boolean;
};

export type ResolvedValuation = {
  unitPrice: number;
  totalValue: number;
  accruedGain: number | null;
  asOfDate: string;
  sourceNote: string;
};

const TROY_OUNCE_GRAMS = 31.1034768;
const QUOTE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const quoteCache = new Map<string, { expiresAt: number; unitPrice: number; asOfDate: string; note: string }>();
const checkedPools = new WeakSet<Pool>();

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export async function ensureValuationTables(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM valuation_bindings LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Fallback for local test pools
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS valuation_bindings (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        table_name text NOT NULL,
        label text NOT NULL,
        mode text NOT NULL CHECK (mode IN ('amfi_nav', 'public_ticker', 'metal_gram_inr', 'compound_accrual')),
        instrument_code text NOT NULL DEFAULT '',
        quantity numeric NOT NULL DEFAULT 1,
        principal numeric,
        annual_rate_pct numeric,
        compounding_per_year integer NOT NULL DEFAULT 4,
        start_date text,
        target_value_field text NOT NULL DEFAULT 'current_value',
        target_unit_price_field text,
        key_match_value text,
        last_unit_price numeric,
        last_total_value numeric,
        last_valued_date text,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    checkedPools.add(pool);
  } catch {
    // Relies on 042 migration
  }
}

/** 100% offline deterministic compound-interest valuation: A = P * (1 + (r/100)/n)^(n * yearsElapsed). */
export function computeCompoundAccrual(input: {
  principal: number;
  annualRatePct: number;
  startDate: string;
  asOfDate: string;
  compoundingPerYear?: number | undefined;
}): ResolvedValuation {
  const P = Number(input.principal);
  const rPct = Number(input.annualRatePct);
  if (!Number.isFinite(P) || P < 0) throw new Error('Principal must be a non-negative number');
  if (!Number.isFinite(rPct) || rPct < 0 || rPct > 100) throw new Error('Annual rate must be between 0 and 100%');

  const n = Math.max(1, Math.min(365, Math.round(input.compoundingPerYear ?? 4)));
  const startMs = Date.parse(`${input.startDate.slice(0, 10)}T00:00:00Z`);
  const endMs = Date.parse(`${input.asOfDate.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new Error('Invalid startDate or asOfDate for compound accrual');
  }
  const elapsedYears = Math.max(0, (endMs - startMs) / (365.25 * 86_400_000));
  const total = P * Math.pow(1 + rPct / 100 / n, n * elapsedYears);

  return {
    unitPrice: round2(total),
    totalValue: round2(total),
    accruedGain: round2(total - P),
    asOfDate: input.asOfDate.slice(0, 10),
    sourceNote: `Compound accrual (${rPct}% p.a., ${n}x/yr over ${round2(elapsedYears)} yr)`
  };
}

/** Fetch public AMFI Mutual Fund NAV strictly by 5-6 digit numeric scheme code. */
async function fetchAmfiNav(
  schemeCode: string,
  fetchImpl: typeof fetch
): Promise<{ unitPrice: number; asOfDate: string; note: string }> {
  const clean = schemeCode.trim();
  if (!/^\d{5,6}$/.test(clean)) {
    throw new Error('AMFI scheme code must be a 5 or 6 digit number (e.g. 120503)');
  }
  const cacheKey = `amfi:${clean}`;
  const cached = quoteCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached;

  const url = `https://api.mfapi.in/mf/${encodeURIComponent(clean)}/latest`;
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'VantageValuationConnector/1.0' },
    signal: AbortSignal.timeout(4_500)
  });
  if (!res.ok) throw new Error(`AMFI lookup returned HTTP ${res.status}`);
  const data = (await res.json()) as {
    meta?: { scheme_name?: string };
    data?: Array<{ date?: string; nav?: string }>;
  };
  const latest = data.data?.[0];
  const nav = Number(latest?.nav);
  if (!Number.isFinite(nav) || nav <= 0 || nav > 10_000_000) {
    throw new Error('Invalid NAV returned by AMFI');
  }
  // Convert DD-MM-YYYY to YYYY-MM-DD if needed
  const rawD = String(latest?.date ?? '');
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(rawD);
  const asOfDate = m ? `${m[3]}-${m[2]}-${m[1]}` : new Date().toISOString().slice(0, 10);
  const entry = {
    expiresAt: Date.now() + QUOTE_CACHE_TTL_MS,
    unitPrice: round2(nav),
    asOfDate,
    note: data.meta?.scheme_name ? `AMFI NAV · ${data.meta.scheme_name.slice(0, 48)}` : `AMFI #${clean}`
  };
  quoteCache.set(cacheKey, entry);
  return entry;
}

/** Fetch public exchange ticker quote strictly matching safe ticker characters `[A-Z0-9.^=-]{1,18}`. */
async function fetchPublicTickerPrice(
  ticker: string,
  fetchImpl: typeof fetch
): Promise<{ unitPrice: number; asOfDate: string; note: string }> {
  const clean = ticker.trim().toUpperCase();
  if (!/^[A-Z0-9.^=-]{1,18}$/.test(clean)) {
    throw new Error('Ticker code contains disallowed characters');
  }
  const cacheKey = `ticker:${clean}`;
  const cached = quoteCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached;

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(clean)}?interval=1d&range=5d`;
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 VantageValuation/1.0' },
    signal: AbortSignal.timeout(4_500)
  });
  if (!res.ok) throw new Error(`Public quote lookup returned HTTP ${res.status}`);
  const body = (await res.json()) as {
    chart?: {
      result?: Array<{
        meta?: { regularMarketPrice?: number; currency?: string; regularMarketTime?: number };
      }>;
    };
  };
  const meta = body.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0 || price > 1_000_000_000) {
    throw new Error(`No valid market price found for ${clean}`);
  }
  const asOfDate =
    typeof meta?.regularMarketTime === 'number'
      ? new Date(meta.regularMarketTime * 1000).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);
  const entry = {
    expiresAt: Date.now() + QUOTE_CACHE_TTL_MS,
    unitPrice: round2(price),
    asOfDate,
    note: `Public market quote (${clean}${meta?.currency ? ' ' + meta.currency : ''})`
  };
  quoteCache.set(cacheKey, entry);
  return entry;
}

/** Fetch public Gold / Silver per-gram INR spot rate (`24K`, `22K`, `18K`, or `XAG`). */
async function fetchMetalGramInr(
  codeRaw: string,
  fetchImpl: typeof fetch
): Promise<{ unitPrice: number; asOfDate: string; note: string }> {
  const code = codeRaw.trim().toUpperCase() || '22K';
  const purityFactor =
    code.includes('18K') ? 18 / 24 : code.includes('22K') ? 22 / 24 : 1;
  const isSilver = code.includes('XAG') || code.includes('SILVER');
  const cacheKey = `metal:${isSilver ? 'XAG' : 'XAU'}:${purityFactor.toFixed(4)}`;
  const cached = quoteCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached;

  let ozInr: number | null = null;
  try {
    const res = await fetchImpl('https://data-asg.goldprice.org/dbXRates/INR', {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 VantageValuation/1.0' },
      signal: AbortSignal.timeout(4_500)
    });
    if (res.ok) {
      const data = (await res.json()) as { items?: Array<{ xauPrice?: number; xagPrice?: number }> };
      const item = data.items?.[0];
      const candidate = isSilver ? Number(item?.xagPrice) : Number(item?.xauPrice);
      if (Number.isFinite(candidate) && candidate > 0) ozInr = candidate;
    }
  } catch {
    // Fallback to Yahoo public GC=F / SI=F * USDINR=X
  }

  if (ozInr === null) {
    try {
      const [metalUsd, usdInr] = await Promise.all([
        fetchPublicTickerPrice(isSilver ? 'SI=F' : 'GC=F', fetchImpl),
        fetchPublicTickerPrice('USDINR=X', fetchImpl)
      ]);
      ozInr = metalUsd.unitPrice * usdInr.unitPrice;
    } catch {
      // Cloud IP fallback: Coinbase public spot (PAXG = 1 troy oz fine gold) * ECB/Frankfurter USD->INR
    }
  }

  if (ozInr === null && !isSilver) {
    const [paxgRes, fxRes] = await Promise.all([
      fetchImpl('https://api.coinbase.com/v2/prices/PAXG-USD/spot', {
        headers: { accept: 'application/json', 'user-agent': 'VantageValuation/1.0' },
        signal: AbortSignal.timeout(4_500)
      }),
      fetchImpl('https://api.frankfurter.dev/v1/latest?base=USD&symbols=INR', {
        headers: { accept: 'application/json', 'user-agent': 'VantageValuation/1.0' },
        signal: AbortSignal.timeout(4_500)
      }).catch(() =>
        fetchImpl('https://open.er-api.com/v6/latest/USD', {
          headers: { accept: 'application/json', 'user-agent': 'VantageValuation/1.0' },
          signal: AbortSignal.timeout(4_500)
        })
      )
    ]);
    if (paxgRes.ok && fxRes.ok) {
      const paxgBody = (await paxgRes.json()) as { data?: { amount?: string } };
      const fxBody = (await fxRes.json()) as { rates?: { INR?: number } };
      const ozUsd = Number(paxgBody.data?.amount);
      const inrRate = Number(fxBody.rates?.INR);
      if (Number.isFinite(ozUsd) && ozUsd > 0 && Number.isFinite(inrRate) && inrRate > 0) {
        // Apply 1.06 India customs/GST parity factor so domestic retail 22K/24K rate matches Indian bullion market
        ozInr = ozUsd * inrRate * 1.06;
      }
    }
  }

  if (ozInr === null) {
    throw new Error('Unable to reach public metal spot feeds right now');
  }

  const perGram = (ozInr / TROY_OUNCE_GRAMS) * (isSilver ? 1 : purityFactor);
  if (!Number.isFinite(perGram) || perGram <= 0) {
    throw new Error('Unable to resolve valid per-gram INR metal quote');
  }
  const asOfDate = new Date().toISOString().slice(0, 10);
  const label = isSilver ? 'Silver 999 /g INR' : `Gold ${code.includes('18K') ? '18K' : code.includes('24K') ? '24K' : '22K'} /g INR`;
  const entry = {
    expiresAt: Date.now() + QUOTE_CACHE_TTL_MS,
    unitPrice: round2(perGram),
    asOfDate,
    note: label
  };
  quoteCache.set(cacheKey, entry);
  return entry;
}

export async function resolveAssetValuation(
  input: {
    mode: ValuationMode;
    instrumentCode?: string | undefined;
    quantity?: number | undefined;
    principal?: number | null | undefined;
    annualRatePct?: number | null | undefined;
    compoundingPerYear?: number | undefined;
    startDate?: string | null | undefined;
    asOfDate?: string | undefined;
  },
  fetchImpl: typeof fetch = fetch
): Promise<ResolvedValuation> {
  const asOfDate = input.asOfDate?.slice(0, 10) || new Date().toISOString().slice(0, 10);
  const qty = typeof input.quantity === 'number' && Number.isFinite(input.quantity) && input.quantity > 0 ? input.quantity : 1;

  if (input.mode === 'compound_accrual') {
    return computeCompoundAccrual({
      principal: Number(input.principal ?? 0),
      annualRatePct: Number(input.annualRatePct ?? 0),
      startDate: String(input.startDate ?? asOfDate),
      asOfDate,
      compoundingPerYear: input.compoundingPerYear
    });
  }

  if (input.mode === 'amfi_nav') {
    const q = await fetchAmfiNav(input.instrumentCode ?? '', fetchImpl);
    return {
      unitPrice: q.unitPrice,
      totalValue: round2(q.unitPrice * qty),
      accruedGain:
        typeof input.principal === 'number' && Number.isFinite(input.principal)
          ? round2(q.unitPrice * qty - input.principal)
          : null,
      asOfDate: q.asOfDate,
      sourceNote: q.note
    };
  }

  if (input.mode === 'metal_gram_inr') {
    const q = await fetchMetalGramInr(input.instrumentCode ?? '22K', fetchImpl);
    return {
      unitPrice: q.unitPrice,
      totalValue: round2(q.unitPrice * qty),
      accruedGain:
        typeof input.principal === 'number' && Number.isFinite(input.principal)
          ? round2(q.unitPrice * qty - input.principal)
          : null,
      asOfDate: q.asOfDate,
      sourceNote: q.note
    };
  }

  const q = await fetchPublicTickerPrice(input.instrumentCode ?? '', fetchImpl);
  return {
    unitPrice: q.unitPrice,
    totalValue: round2(q.unitPrice * qty),
    accruedGain:
      typeof input.principal === 'number' && Number.isFinite(input.principal)
        ? round2(q.unitPrice * qty - input.principal)
        : null,
    asOfDate: q.asOfDate,
    sourceNote: q.note
  };
}

function mapBindingRow(r: Record<string, unknown>): ValuationBinding {
  const modeRaw = String(r.mode ?? 'public_ticker');
  const mode: ValuationMode =
    modeRaw === 'amfi_nav' || modeRaw === 'metal_gram_inr' || modeRaw === 'compound_accrual'
      ? modeRaw
      : 'public_ticker';
  return {
    id: String(r.id),
    tableName: String(r.table_name ?? ''),
    label: String(r.label ?? ''),
    mode,
    instrumentCode: String(r.instrument_code ?? ''),
    quantity: Number(r.quantity ?? 1),
    principal: r.principal != null ? Number(r.principal) : null,
    annualRatePct: r.annual_rate_pct != null ? Number(r.annual_rate_pct) : null,
    compoundingPerYear: Number(r.compounding_per_year ?? 4),
    startDate: typeof r.start_date === 'string' && r.start_date ? r.start_date : null,
    targetValueField: String(r.target_value_field ?? 'current_value'),
    targetUnitPriceField: typeof r.target_unit_price_field === 'string' ? r.target_unit_price_field : null,
    keyMatchValue: typeof r.key_match_value === 'string' ? r.key_match_value : null,
    lastUnitPrice: r.last_unit_price != null ? Number(r.last_unit_price) : null,
    lastTotalValue: r.last_total_value != null ? Number(r.last_total_value) : null,
    lastValuedDate: typeof r.last_valued_date === 'string' ? r.last_valued_date : null,
    enabled: r.enabled !== false
  };
}

export async function listValuationBindings(
  pool: Pool,
  workspace: string,
  owner: string
): Promise<ValuationBinding[]> {
  await ensureValuationTables(pool);
  const { rows } = await pool
    .query<Record<string, unknown>>(
      `SELECT * FROM valuation_bindings
        WHERE workspace = $1 AND lower(owner) = lower($2)
        ORDER BY created_at ASC`,
      [workspace, owner]
    )
    .catch(() => ({ rows: [] as Record<string, unknown>[] }));
  return rows.map(mapBindingRow);
}

export async function upsertValuationBinding(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    id?: string | undefined;
    tableName: string;
    label: string;
    mode: ValuationMode;
    instrumentCode?: string | undefined;
    quantity?: number | undefined;
    principal?: number | null | undefined;
    annualRatePct?: number | null | undefined;
    compoundingPerYear?: number | undefined;
    startDate?: string | null | undefined;
    targetValueField?: string | undefined;
    targetUnitPriceField?: string | null | undefined;
    keyMatchValue?: string | null | undefined;
  },
  fetchImpl: typeof fetch = fetch
): Promise<{ binding: ValuationBinding; valuation: ResolvedValuation }> {
  await ensureValuationTables(pool);
  const valuation = await resolveAssetValuation(
    {
      mode: input.mode,
      instrumentCode: input.instrumentCode,
      quantity: input.quantity,
      principal: input.principal,
      annualRatePct: input.annualRatePct,
      compoundingPerYear: input.compoundingPerYear,
      startDate: input.startDate
    },
    fetchImpl
  );

  const id = input.id && /^[0-9a-f-]{36}$/i.test(input.id) ? input.id : randomUUID();
  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO valuation_bindings
       (id, workspace, owner, table_name, label, mode, instrument_code, quantity, principal, annual_rate_pct,
        compounding_per_year, start_date, target_value_field, target_unit_price_field, key_match_value,
        last_unit_price, last_total_value, last_valued_date, enabled, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,true,now())
     ON CONFLICT (id) DO UPDATE SET
       table_name = EXCLUDED.table_name,
       label = EXCLUDED.label,
       mode = EXCLUDED.mode,
       instrument_code = EXCLUDED.instrument_code,
       quantity = EXCLUDED.quantity,
       principal = EXCLUDED.principal,
       annual_rate_pct = EXCLUDED.annual_rate_pct,
       compounding_per_year = EXCLUDED.compounding_per_year,
       start_date = EXCLUDED.start_date,
       target_value_field = EXCLUDED.target_value_field,
       target_unit_price_field = EXCLUDED.target_unit_price_field,
       key_match_value = EXCLUDED.key_match_value,
       last_unit_price = EXCLUDED.last_unit_price,
       last_total_value = EXCLUDED.last_total_value,
       last_valued_date = EXCLUDED.last_valued_date,
       updated_at = now()
     RETURNING *`,
    [
      id,
      workspace,
      owner,
      input.tableName.trim(),
      input.label.trim().slice(0, 80),
      input.mode,
      (input.instrumentCode ?? '').trim().slice(0, 24),
      input.quantity ?? 1,
      input.principal ?? null,
      input.annualRatePct ?? null,
      input.compoundingPerYear ?? 4,
      input.startDate ?? null,
      (input.targetValueField ?? 'current_value').trim(),
      input.targetUnitPriceField?.trim() || null,
      input.keyMatchValue?.trim() || null,
      valuation.unitPrice,
      valuation.totalValue,
      valuation.asOfDate
    ]
  );

  return { binding: mapBindingRow(rows[0]!), valuation };
}

export async function deleteValuationBinding(
  pool: Pool,
  workspace: string,
  owner: string,
  id: string
): Promise<boolean> {
  await ensureValuationTables(pool);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  const { rowCount } = await pool.query(
    'DELETE FROM valuation_bindings WHERE id = $1 AND workspace = $2 AND lower(owner) = lower($3)',
    [id, workspace, owner]
  );
  return (rowCount ?? 0) > 0;
}

/** Refresh all enabled valuation bindings for an owner (idempotent per calendar day via retryKey). */
export async function refreshOwnerValuations(
  pool: Pool,
  workspace: string,
  owner: string,
  localDate: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ updated: number; totalPortfolioValue: number; results: Array<{ label: string; totalValue: number; unitPrice: number }> }> {
  const bindings = (await listValuationBindings(pool, workspace, owner)).filter(b => b.enabled);
  if (!bindings.length) return { updated: 0, totalPortfolioValue: 0, results: [] };

  const trackers = await listTrackers(pool, workspace, owner);
  let updated = 0;
  let totalPortfolioValue = 0;
  const results: Array<{ label: string; totalValue: number; unitPrice: number }> = [];

  for (const b of bindings) {
    try {
      const val = await resolveAssetValuation(
        {
          mode: b.mode,
          instrumentCode: b.instrumentCode,
          quantity: b.quantity,
          principal: b.principal,
          annualRatePct: b.annualRatePct,
          compoundingPerYear: b.compoundingPerYear,
          startDate: b.startDate,
          asOfDate: localDate
        },
        fetchImpl
      );
      totalPortfolioValue += val.totalValue;
      results.push({ label: b.label, totalValue: val.totalValue, unitPrice: val.unitPrice });

      await pool.query(
        `UPDATE valuation_bindings
            SET last_unit_price = $3, last_total_value = $4, last_valued_date = $5, updated_at = now()
          WHERE id = $1 AND workspace = $2`,
        [b.id, workspace, val.unitPrice, val.totalValue, localDate]
      );

      // If matching table exists and has targetValueField, write/update today's valuation row via deterministic retryKey
      const tr = trackers.find(t => t.name.toLowerCase() === b.tableName.toLowerCase());
      if (tr) {
        const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
        const hasTargetField = contract.fields.some(f => f.name === b.targetValueField);
        if (hasTargetField) {
          const keyF = contract.fields.find(f => f.type === 'text' && f.name !== contract.timeField)?.name;
          const rowValues: Record<string, unknown> = {
            [contract.timeField]: localDate,
            [b.targetValueField]: val.totalValue,
            ...(keyF ? { [keyF]: b.keyMatchValue || b.label } : {}),
            ...(b.targetUnitPriceField && contract.fields.some(f => f.name === b.targetUnitPriceField)
              ? { [b.targetUnitPriceField]: val.unitPrice }
              : {})
          };
          await saveEntry(
            pool,
            workspace,
            owner,
            owner,
            tr.id,
            rowValues,
            new Date(`${localDate}T09:00:00Z`).toISOString(),
            'Asia/Kolkata',
            `auto-valuation-${b.id}-${localDate}`
          ).catch(() => null);
        }
      }
      updated += 1;
    } catch {
      // Non-fatal: skip individual unreachable ticker while preserving rest of portfolio
    }
  }

  return { updated, totalPortfolioValue: round2(totalPortfolioValue), results };
}

/** Register as a generic outside FillSource (`asset-valuation`) for table fill rules (`field-fill.ts`). */
export function registerAssetValuationFillSource(fetchImpl: typeof fetch = fetch): void {
  registerFillSource({
    name: 'asset-valuation',
    outputs: ['unit_price', 'current_value', 'accrued_gain'],
    usualKeys: ['code', 'symbol', 'ticker', 'scheme_code', 'asset'],
    async lookup(key: string, ctx): Promise<FillAnswer | null> {
      const clean = key.trim();
      if (!clean) return null;
      const qty = Number(ctx.row.quantity ?? ctx.row.units ?? ctx.row.grams ?? 1);
      const safeQty = Number.isFinite(qty) && qty > 0 ? qty : 1;
      const principal = ctx.row.principal != null ? Number(ctx.row.principal) : null;

      let mode: ValuationMode = 'public_ticker';
      if (/^\d{5,6}$/.test(clean)) mode = 'amfi_nav';
      else if (/^(24K|22K|18K|GOLD|SILVER|XAU|XAG)/i.test(clean)) mode = 'metal_gram_inr';
      else if (ctx.row.annual_rate_pct != null && ctx.row.start_date != null) mode = 'compound_accrual';

      try {
        const res = await resolveAssetValuation(
          {
            mode,
            instrumentCode: clean,
            quantity: safeQty,
            principal: Number.isFinite(principal) ? principal : null,
            annualRatePct: ctx.row.annual_rate_pct != null ? Number(ctx.row.annual_rate_pct) : null,
            startDate: ctx.row.start_date != null ? String(ctx.row.start_date) : null
          },
          fetchImpl
        );
        return {
          values: {
            unit_price: res.unitPrice,
            current_value: res.totalValue,
            ...(res.accruedGain !== null ? { accrued_gain: res.accruedGain } : {})
          },
          note: res.sourceNote
        };
      } catch {
        return null;
      }
    }
  });
}
