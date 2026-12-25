import { randomBytes } from 'node:crypto';

/**
 * Bidirectional Zero-Password QR Scan-to-Login & Authenticated Website Launch Bridge.
 * 1. Browser -> Phone/Telegram: Browser renders a self-contained ISO/IEC 18004 SVG QR code
 *    (zero third-party image beacons). Scanning with iPhone Camera or the Messaging Mini App
 *    approves the challenge in 1 tap and signs the browser straight in.
 * 2. Telegram -> Browser: Scanning or sending any workspace URL produces a single-use
 *    authenticated launch URL that opens that exact page already signed in.
 * Code knows auth tokens, QR geometry, and URLs; data knows subjects.
 */

export type QrChallengeStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';

export type QrLoginChallenge = {
  challengeId: string;
  qrUrl: string;
  rawCode: string;
  svg: string;
  nextPath: string;
  userAgentHint: string;
  status: QrChallengeStatus;
  approvedBy?: { username: string; workspace: string } | undefined;
  createdAt: number;
  expiresAt: number;
};

const QR_TTL_MS = 3 * 60 * 1000;
const MAX_CHALLENGES = 400;
const qrChallenges = new Map<string, QrLoginChallenge>();

function pruneChallenges(now = Date.now()): void {
  for (const [k, item] of qrChallenges) {
    if (now >= item.expiresAt + 30_000) {
      qrChallenges.delete(k);
    }
  }
  if (qrChallenges.size > MAX_CHALLENGES) {
    const oldest = [...qrChallenges.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt).slice(0, 100);
    for (const [k] of oldest) qrChallenges.delete(k);
  }
}

export function sanitizeNextPath(raw: unknown): string {
  if (typeof raw !== 'string') return '/personal-dashboard';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || /[\r\n\\]/.test(trimmed)) {
    return '/personal-dashboard';
  }
  return trimmed.slice(0, 240);
}

/** Extract a QR login challengeId from any scanned string (`qrl_<hex>`, `https://t.me/...?start=qrl_<hex>`, `vantage-qr:<hex>`). */
export function extractQrChallengeId(rawScanned: string): string | null {
  const s = String(rawScanned || '').trim();
  if (!s) return null;
  const m1 = /(?:^|[?&=:/])qrl_([a-f0-9]{24,40})(?:$|[&#\s])/i.exec(s);
  if (m1) return m1[1]!.toLowerCase();
  const m2 = /^vantage-qr-login:([a-f0-9]{24,40})$/i.exec(s);
  if (m2) return m2[1]!.toLowerCase();
  return null;
}

/** If a scanned QR or pasted URL points to a Vantage path, extract its relative target path so we can launch it with session! */
export function extractVantageRelativePathFromUrl(rawText: string, allowedOrigins: readonly string[]): string | null {
  const s = String(rawText || '').trim();
  if (!/^https?:\/\//i.test(s)) return null;
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return null;
  }
  const normalizedOrigins = allowedOrigins
    .map(o => {
      try {
        return new URL(o).host.toLowerCase();
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  if (normalizedOrigins.length > 0 && !normalizedOrigins.includes(parsed.host.toLowerCase())) {
    return null;
  }
  const rel = `${parsed.pathname || '/app'}${parsed.search || ''}${parsed.hash || ''}`;
  return sanitizeNextPath(rel === '/' || rel === '/login' ? '/app#compose' : rel);
}

// ---------------------------------------------------------------------------
// Self-contained ISO/IEC 18004 QR Code Byte-Mode Encoder (Versions 1–6, ECC-L)
// Zero external packages or network calls.
// ---------------------------------------------------------------------------

type VersionSpec = {
  version: number;
  size: number;
  dataCodewords: number;
  ecCodewords: number;
  alignment: number[];
};

const VERSION_SPECS_L: readonly VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecCodewords: 7, alignment: [] },
  { version: 2, size: 25, dataCodewords: 34, ecCodewords: 10, alignment: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecCodewords: 15, alignment: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecCodewords: 20, alignment: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, ecCodewords: 26, alignment: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, ecCodewords: 36, alignment: [6, 34] } // 2 blocks of (68, 18) handled below
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j]! ^= gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function formatBitsL(maskPattern: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = Buffer.from(text, 'utf8');
  // Byte mode overhead: 4-bit mode (0100) + 8-bit length = 12 bits -> max bytes = dataCodewords - 2
  const spec = VERSION_SPECS_L.find(s => bytes.length + 2 <= s.dataCodewords);
  if (!spec) {
    throw new Error('QR payload exceeds supported compact length (max 134 bytes)');
  }

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const capacityBits = spec.dataCodewords * 8;
  const term = Math.min(4, capacityBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(spec.dataCodewords);
  for (let i = 0; i < bits.length / 8; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | bits[i * 8 + b]!;
    }
    dataBytes[i] = byte;
  }
  const pads = [0xec, 0x11];
  for (let i = bits.length / 8, p = 0; i < spec.dataCodewords; i += 1, p += 1) {
    dataBytes[i] = pads[p % 2]!;
  }

  let finalCodewords: Uint8Array;
  if (spec.version === 6) {
    // Version 6-L uses 2 interleaved blocks of (68 data, 18 ec)
    const b1 = dataBytes.subarray(0, 68);
    const b2 = dataBytes.subarray(68, 136);
    const e1 = rsRemainder(b1, 18);
    const e2 = rsRemainder(b2, 18);
    finalCodewords = new Uint8Array(136 + 36);
    let idx = 0;
    for (let i = 0; i < 68; i += 1) {
      finalCodewords[idx++] = b1[i]!;
      finalCodewords[idx++] = b2[i]!;
    }
    for (let i = 0; i < 18; i += 1) {
      finalCodewords[idx++] = e1[i]!;
      finalCodewords[idx++] = e2[i]!;
    }
  } else {
    const ec = rsRemainder(dataBytes, spec.ecCodewords);
    finalCodewords = new Uint8Array(spec.dataCodewords + spec.ecCodewords);
    finalCodewords.set(dataBytes, 0);
    finalCodewords.set(ec, spec.dataCodewords);
  }

  const n = spec.size;
  const modules: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const isFunc: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    modules[r]![c] = dark;
    isFunc[r]![c] = true;
  };

  const drawFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const rr = topR + dr;
        const cc = leftC + dc;
        if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(rr, cc, inOuter && (onBorder || inCore));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  if (spec.alignment.length >= 2) {
    for (const ar of spec.alignment) {
      for (const ac of spec.alignment) {
        if ((ar === 6 && ac === 6) || (ar === 6 && ac === n - 7) || (ar === n - 7 && ac === 6)) continue;
        for (let dr = -2; dr <= 2; dr += 1) {
          for (let dc = -2; dc <= 2; dc += 1) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(ar + dr, ac + dc, dist !== 1);
          }
        }
      }
    }
  }

  // Dark module & reserve format info slots
  setFunc(4 * spec.version + 9, 8, true);
  for (let i = 0; i <= 8; i += 1) {
    if (!isFunc[8]![i]) setFunc(8, i, false);
    if (!isFunc[i]![8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    if (!isFunc[8]![n - 1 - i]) setFunc(8, n - 1 - i, false);
    if (!isFunc[n - 1 - i]![8]) setFunc(n - 1 - i, 8, false);
  }

  // Place data bits in upward/downward 2-column zig-zag
  let bitIdx = 0;
  const totalBits = finalCodewords.length * 8;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    for (let vert = 0; vert < n; vert += 1) {
      const r = upward ? n - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunc[r]![c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((finalCodewords[bitIdx >> 3]! >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        // Apply Mask Pattern 0: (r + c) % 2 === 0
        if ((r + c) % 2 === 0) dark = !dark;
        modules[r]![c] = dark;
      }
    }
    upward = !upward;
  }

  // Write Format Information bits for ECC-L + Mask 0 (ISO/IEC 18004 Fig. 25)
  const fmt = formatBitsL(0);
  const fBit = (i: number) => ((fmt >> i) & 1) === 1;
  // Top-left vertical (column 8): bits 0..7
  for (let i = 0; i <= 5; i += 1) setFunc(i, 8, fBit(i));
  setFunc(7, 8, fBit(6));
  setFunc(8, 8, fBit(7));
  // Top-left horizontal (row 8): bits 8..14
  setFunc(8, 7, fBit(8));
  for (let i = 9; i <= 14; i += 1) setFunc(8, 14 - i, fBit(i));

  // Top-right horizontal (row 8): bits 0..7
  for (let i = 0; i <= 7; i += 1) setFunc(8, n - 1 - i, fBit(i));
  // Bottom-left vertical (column 8): bits 8..14 + fixed dark module at (n - 8, 8)
  setFunc(n - 8, 8, true);
  for (let i = 8; i <= 14; i += 1) setFunc(n - 15 + i, 8, fBit(i));

  return modules;
}

export function renderQrSvg(text: string, quietZone = 3): string {
  const mat = encodeQrMatrix(text);
  const n = mat.length;
  const total = n + quietZone * 2;
  let path = '';
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (mat[r]![c]) {
        path += `M${c + quietZone},${r + quietZone}h1v1h-1z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Scan QR to sign in"><rect width="${total}" height="${total}" fill="#ffffff" rx="2"/><path d="${path}" fill="#0f172a"/></svg>`;
}

export function createQrLoginChallenge(options: {
  botUsername?: string | undefined;
  publicOrigin: string;
  nextPath?: string | undefined;
  userAgent?: string | undefined;
  now?: number | undefined;
}): QrLoginChallenge {
  const now = options.now ?? Date.now();
  pruneChallenges(now);
  const challengeId = randomBytes(16).toString('hex');
  const cleanBot = (options.botUsername ?? process.env.VANTAGE_TELEGRAM_BOT_USERNAME ?? 'Vantage360bot')
    .trim()
    .replace(/^@/, '');
  const qrUrl = cleanBot
    ? `https://t.me/${cleanBot}?start=qrl_${challengeId}`
    : `${options.publicOrigin.replace(/\/+$/, '')}/?qrl=${challengeId}`;
  const rawCode = `vantage-qr-login:${challengeId}`;
  const svg = renderQrSvg(qrUrl);
  const challenge: QrLoginChallenge = {
    challengeId,
    qrUrl,
    rawCode,
    svg,
    nextPath: sanitizeNextPath(options.nextPath),
    userAgentHint: String(options.userAgent || 'Browser').slice(0, 120),
    status: 'pending',
    createdAt: now,
    expiresAt: now + QR_TTL_MS
  };
  qrChallenges.set(challengeId, challenge);
  return challenge;
}

export function inspectQrLoginChallenge(challengeId: string, now = Date.now()): QrLoginChallenge | null {
  const found = qrChallenges.get(challengeId.trim().toLowerCase());
  if (!found) return null;
  if (now >= found.expiresAt && found.status === 'pending') {
    found.status = 'expired';
  }
  return found;
}

export function approveQrLoginChallenge(
  challengeId: string,
  account: { username: string; workspace: string },
  now = Date.now()
): { ok: boolean; error?: string; challenge?: QrLoginChallenge } {
  const found = inspectQrLoginChallenge(challengeId, now);
  if (!found) return { ok: false, error: 'QR login code expired or not found. Refresh the QR code on the browser.' };
  if (found.status === 'expired') return { ok: false, error: 'QR login code expired. Refresh the QR code on the browser.' };
  if (found.status === 'consumed') return { ok: false, error: 'This QR login code has already been used.' };
  if (found.status === 'denied') return { ok: false, error: 'This QR login code was cancelled.' };
  found.status = 'approved';
  found.approvedBy = { username: account.username, workspace: account.workspace };
  return { ok: true, challenge: found };
}

export function denyQrLoginChallenge(challengeId: string, now = Date.now()): boolean {
  const found = inspectQrLoginChallenge(challengeId, now);
  if (!found || found.status !== 'pending') return false;
  found.status = 'denied';
  return true;
}

/** Called by the polling browser once approved — atomically transitions `approved` -> `consumed` so it is strictly single-use. */
export function consumeApprovedQrLoginChallenge(
  challengeId: string,
  now = Date.now()
): { status: QrChallengeStatus; approvedBy?: { username: string; workspace: string }; nextPath?: string } {
  const found = inspectQrLoginChallenge(challengeId, now);
  if (!found) return { status: 'expired' };
  if (found.status === 'approved' && found.approvedBy) {
    found.status = 'consumed';
    return {
      status: 'approved',
      approvedBy: found.approvedBy,
      nextPath: found.nextPath
    };
  }
  return { status: found.status };
}
