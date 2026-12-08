import type { ConnectorSample } from './connector-sync.js';

/**
 * Isolated statement CSV parser for CDSL / NSDL / Indian broker holdings exports
 * (Zerodha Kite, Groww, CDSL Easi/Easiest CSV).
 * Converts uploaded CSV text into generic ConnectorSample records
 * (`source: "cdsl-portfolio"`) for `syncConnectorSamples()`.
 */

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i += 1; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function toNum(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[₹,\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function findColumn(headers: string[], patterns: RegExp[]): number {
  return headers.findIndex((h) => patterns.some((rx) => rx.test(h)));
}

export function parsePortfolioStatementCsv(
  csvText: string,
  onDate: string,
  timeZone = 'Asia/Kolkata'
): { samples: ConnectorSample[]; holdingsParsed: number } {
  const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) throw new Error('Statement CSV must contain a header row and at least one holding row.');

  const headers = parseCsvLine(lines[0]!).map((h) => h.toLowerCase());
  const qtyCol = findColumn(headers, [/^qty\.?$/, /quantity/, /units/, /balance/]);
  const avgCol = findColumn(headers, [/avg\.?\s*cost/, /buy\s*avg/, /average\s*price/, /cost\s*price/]);
  const ltpCol = findColumn(headers, [/^ltp$/, /last\s*price/, /close\s*price/, /nav/, /market\s*price/]);
  const valCol = findColumn(headers, [/cur\.?\s*val/, /current\s*value/, /market\s*value/, /valuation/]);
  const invCol = findColumn(headers, [/invested/, /buy\s*value/, /cost\s*value/]);
  const pnlCol = findColumn(headers, [/p&l/, /pnl/, /unrealized/, /gain/]);

  let totalValue = 0;
  let totalInvested = 0;
  let totalPnl = 0;
  let hasInvested = false;
  let hasPnl = false;
  let holdingsParsed = 0;

  for (let i = 1; i < lines.length; i += 1) {
    const cols = parseCsvLine(lines[i]!);
    if (cols.length < 2) continue;
    const qty = qtyCol >= 0 ? toNum(cols[qtyCol]) : null;
    const avg = avgCol >= 0 ? toNum(cols[avgCol]) : null;
    const ltp = ltpCol >= 0 ? toNum(cols[ltpCol]) : null;
    const directVal = valCol >= 0 ? toNum(cols[valCol]) : null;
    const directInv = invCol >= 0 ? toNum(cols[invCol]) : null;
    const directPnl = pnlCol >= 0 ? toNum(cols[pnlCol]) : null;

    const val = directVal ?? (qty !== null && ltp !== null ? qty * ltp : null);
    const inv = directInv ?? (qty !== null && avg !== null ? qty * avg : null);
    if (val === null && inv === null) continue;

    holdingsParsed += 1;
    if (val !== null) totalValue += val;
    if (inv !== null) { totalInvested += inv; hasInvested = true; }
    if (directPnl !== null) { totalPnl += directPnl; hasPnl = true; }
  }

  if (holdingsParsed === 0) {
    throw new Error('Could not parse holdings from CSV. Export your holdings CSV from CDSL Easi, Zerodha Kite, or Groww.');
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const computedPnl = hasPnl ? totalPnl : hasInvested ? totalValue - totalInvested : null;
  const samples: ConnectorSample[] = [
    {
      source: 'cdsl-portfolio',
      metricKey: 'portfolio_value',
      onDate,
      value: round2(totalValue),
      unit: 'INR',
      timeZone,
      retryKey: `cdsl-portfolio:portfolio_value:${onDate}`
    },
    {
      source: 'cdsl-portfolio',
      metricKey: 'holdings_count',
      onDate,
      value: holdingsParsed,
      unit: 'count',
      timeZone,
      retryKey: `cdsl-portfolio:holdings_count:${onDate}`
    }
  ];

  if (hasInvested) {
    samples.push({
      source: 'cdsl-portfolio',
      metricKey: 'invested_amount',
      onDate,
      value: round2(totalInvested),
      unit: 'INR',
      timeZone,
      retryKey: `cdsl-portfolio:invested_amount:${onDate}`
    });
  }
  if (computedPnl !== null) {
    samples.push({
      source: 'cdsl-portfolio',
      metricKey: 'unrealized_pnl',
      onDate,
      value: round2(computedPnl),
      unit: 'INR',
      timeZone,
      retryKey: `cdsl-portfolio:unrealized_pnl:${onDate}`
    });
  }

  return { samples, holdingsParsed };
}
