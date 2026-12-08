import { X509Certificate, createHash, createVerify, randomInt } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import type { Pool } from 'pg';
import { z } from 'zod';
import { measureById, measureId } from './measures.js';

/**
 * Amazon Alexa Custom Skill HTTPS bridge & 6-digit voice pairing.
 * Code knows shapes and transport protocols; stored data knows subjects.
 */

export type AlexaLinkedAccount = {
  workspace: string;
  username: string;
};

type PairRecord = {
  workspace: string;
  username: string;
  expiresAt: number;
};

type AlexaDeviceEntry = {
  userIdHash: string;
  personIdHash?: string | undefined;
  username: string;
  linkedAt: string;
};

export type AlexaOutboundStored = {
  bridgeUrl: string;
  apiKey: string;
  device?: string | undefined;
  announceLimits: boolean;
  announceChime: boolean;
  updatedAt: string;
};

export type AlexaOutboundPublicStatus = {
  configured: boolean;
  bridgeUrl: string;
  hasApiKey: boolean;
  device: string;
  announceLimits: boolean;
  announceChime: boolean;
};

export type AlexaEchoSpeaker = {
  name: string;
  serialNumber: string;
  deviceFamily: string;
  online: boolean;
};

export const alexaOutboundPatchSchema = z.strictObject({
  bridgeUrl: z.string().trim().max(300),
  apiKey: z.string().trim().max(240).optional(),
  device: z.string().trim().max(120).optional(),
  announceLimits: z.boolean().optional(),
  announceChime: z.boolean().optional()
});
export type AlexaOutboundPatch = z.infer<typeof alexaOutboundPatchSchema>;

function isBlockedIpLiteral(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  const family = isIP(clean);
  if (family === 4) {
    const parts = clean.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    if (clean === '::1' || clean === '::' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

export function validAlexaBridgeUrl(rawUrl: string, allowLoopback = process.env.NODE_ENV !== 'production'): URL | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1';
  if (parsed.protocol === 'http:') {
    if (!allowLoopback || !isLoopback) return null;
  } else if (parsed.protocol !== 'https:') {
    return null;
  }
  if (!isLoopback && (host.endsWith('.local') || host.endsWith('.internal') || isBlockedIpLiteral(host))) {
    return null;
  }
  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed;
}

function resolveStoredOutbound(root: Record<string, unknown>, username: string): AlexaOutboundStored | null {
  const alexa = root.alexa && typeof root.alexa === 'object' ? (root.alexa as Record<string, unknown>) : {};
  const byUser = alexa.outboundByUser && typeof alexa.outboundByUser === 'object'
    ? (alexa.outboundByUser as Record<string, unknown>)
    : {};
  const raw = byUser[username];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const bridgeUrl = typeof rec.bridgeUrl === 'string' ? rec.bridgeUrl : '';
    const apiKey = typeof rec.apiKey === 'string' ? rec.apiKey : '';
    if (bridgeUrl || apiKey) {
      return {
        bridgeUrl,
        apiKey,
        device: typeof rec.device === 'string' && rec.device.trim() ? rec.device.trim() : undefined,
        announceLimits: Boolean(rec.announceLimits),
        announceChime: Boolean(rec.announceChime),
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString()
      };
    }
  }
  const envUrl = process.env.VANTAGE_ALEXA_BRIDGE_URL?.trim() ?? '';
  const envKey = process.env.VANTAGE_ALEXA_BRIDGE_KEY?.trim() ?? '';
  if (envUrl && envKey) {
    return {
      bridgeUrl: envUrl,
      apiKey: envKey,
      device: process.env.VANTAGE_ALEXA_DEVICE?.trim() || undefined,
      announceLimits: true,
      announceChime: false,
      updatedAt: new Date(0).toISOString()
    };
  }
  return null;
}

const PAIR_TTL_MS = 10 * 60 * 1000;
const MAX_TIMESTAMP_SKEW_MS = 150 * 1000;
const CERT_CACHE_TTL_MS = 60 * 60 * 1000;

const pairCodes = new Map<string, PairRecord>();
const certCache = new Map<string, { pem: string; expiresAt: number }>();

function hashAlexaUserId(userId: string): string {
  return createHash('sha256').update(userId).digest('hex');
}

function pruneExpiredPairCodes(now = Date.now()) {
  for (const [code, rec] of pairCodes) {
    if (rec.expiresAt <= now) pairCodes.delete(code);
  }
}

export function createAlexaPairCode(workspace: string, username: string, now = Date.now()): {
  code: string;
  spacedCode: string;
  expiresInSeconds: number;
} {
  pruneExpiredPairCodes(now);
  for (const [existingCode, rec] of pairCodes) {
    if (rec.workspace === workspace && rec.username === username) {
      pairCodes.delete(existingCode);
    }
  }
  let code = '';
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = String(randomInt(100_000, 1_000_000));
    if (!pairCodes.has(candidate)) {
      code = candidate;
      break;
    }
  }
  if (!code) code = String(randomInt(100_000, 1_000_000));
  pairCodes.set(code, { workspace, username, expiresAt: now + PAIR_TTL_MS });
  return {
    code,
    spacedCode: code.split('').join(' '),
    expiresInSeconds: Math.round(PAIR_TTL_MS / 1000)
  };
}

export async function readAlexaStatus(pool: Pool, workspace: string, username: string): Promise<{
  connected: boolean;
  deviceCount: number;
  linkedAt: string | null;
  outbound: AlexaOutboundPublicStatus;
}> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  const root = rows[0]?.value && typeof rows[0].value === 'object' ? (rows[0].value as Record<string, unknown>) : {};
  const alexa = root.alexa && typeof root.alexa === 'object' ? (root.alexa as Record<string, unknown>) : {};
  const devices = Array.isArray(alexa.devices) ? (alexa.devices as AlexaDeviceEntry[]) : [];
  const mine = devices.filter(d => d && typeof d === 'object' && d.username === username);
  const outbound = resolveStoredOutbound(root, username);
  const validBridge = outbound ? validAlexaBridgeUrl(outbound.bridgeUrl) : null;
  return {
    connected: mine.length > 0,
    deviceCount: mine.length,
    linkedAt: mine.at(-1)?.linkedAt ?? null,
    outbound: {
      configured: Boolean(validBridge && outbound?.apiKey),
      bridgeUrl: outbound?.bridgeUrl ?? '',
      hasApiKey: Boolean(outbound?.apiKey),
      device: outbound?.device ?? '',
      announceLimits: Boolean(outbound?.announceLimits),
      announceChime: Boolean(outbound?.announceChime)
    }
  };
}

export async function saveAlexaOutboundSettings(
  pool: Pool,
  workspace: string,
  username: string,
  patch: AlexaOutboundPatch
): Promise<AlexaOutboundPublicStatus> {
  const rawUrl = patch.bridgeUrl.trim();
  let normalizedUrl = '';
  if (rawUrl) {
    const validated = validAlexaBridgeUrl(rawUrl);
    if (!validated) {
      throw new Error('Bridge URL must be an https:// address (or http://localhost in local development).');
    }
    normalizedUrl = `${validated.origin}${validated.pathname === '/' ? '' : validated.pathname}`;
  }

  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  const existing = rows[0]?.value && typeof rows[0].value === 'object' && !Array.isArray(rows[0].value)
    ? { ...(rows[0].value as Record<string, unknown>) }
    : {};
  const alexaObj = existing.alexa && typeof existing.alexa === 'object' && !Array.isArray(existing.alexa)
    ? { ...(existing.alexa as Record<string, unknown>) }
    : {};
  const prevByUser = alexaObj.outboundByUser && typeof alexaObj.outboundByUser === 'object' && !Array.isArray(alexaObj.outboundByUser)
    ? { ...(alexaObj.outboundByUser as Record<string, unknown>) }
    : {};
  const prevUser = prevByUser[username] && typeof prevByUser[username] === 'object' && !Array.isArray(prevByUser[username])
    ? (prevByUser[username] as Record<string, unknown>)
    : {};

  const envUrl = process.env.VANTAGE_ALEXA_BRIDGE_URL?.trim() ?? '';
  const envKey = process.env.VANTAGE_ALEXA_BRIDGE_KEY?.trim() ?? '';
  const prevApiKey = typeof prevUser.apiKey === 'string' && prevUser.apiKey.length > 0
    ? prevUser.apiKey
    : (normalizedUrl && envUrl && normalizedUrl === envUrl ? envKey : '');
  const nextApiKey = patch.apiKey !== undefined && patch.apiKey.length > 0 ? patch.apiKey : prevApiKey;
  const nextDevice = patch.device !== undefined ? patch.device.trim() : (typeof prevUser.device === 'string' ? prevUser.device : '');
  const announceLimits = patch.announceLimits !== undefined ? patch.announceLimits : Boolean(prevUser.announceLimits);
  const announceChime = patch.announceChime !== undefined ? patch.announceChime : Boolean(prevUser.announceChime);

  const stored: AlexaOutboundStored = {
    bridgeUrl: normalizedUrl,
    apiKey: normalizedUrl ? nextApiKey : '',
    ...(nextDevice ? { device: nextDevice } : {}),
    announceLimits,
    announceChime,
    updatedAt: new Date().toISOString()
  };

  const nextValue = {
    ...existing,
    alexa: {
      ...alexaObj,
      outboundByUser: {
        ...prevByUser,
        [username]: stored
      }
    }
  };

  await pool.query(
    `INSERT INTO personal_profile (workspace, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (workspace)
     DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [workspace, JSON.stringify(nextValue)]
  );

  return {
    configured: Boolean(normalizedUrl && stored.apiKey),
    bridgeUrl: stored.bridgeUrl,
    hasApiKey: Boolean(stored.apiKey),
    device: stored.device ?? '',
    announceLimits: stored.announceLimits,
    announceChime: stored.announceChime
  };
}

async function loadValidatedOutbound(pool: Pool, workspace: string, username: string): Promise<{
  baseUrl: string;
  apiKey: string;
  device?: string | undefined;
  announceLimits: boolean;
  announceChime: boolean;
} | null> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  const root = rows[0]?.value && typeof rows[0].value === 'object' ? (rows[0].value as Record<string, unknown>) : {};
  const stored = resolveStoredOutbound(root, username);
  if (!stored || !stored.apiKey) return null;
  const parsed = validAlexaBridgeUrl(stored.bridgeUrl);
  if (!parsed) return null;
  return {
    baseUrl: `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`,
    apiKey: stored.apiKey,
    device: stored.device,
    announceLimits: stored.announceLimits,
    announceChime: stored.announceChime
  };
}

export async function listAlexaOutboundDevices(
  pool: Pool,
  workspace: string,
  username: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ready: boolean; devices: AlexaEchoSpeaker[] }> {
  const cfg = await loadValidatedOutbound(pool, workspace, username);
  if (!cfg) {
    throw new Error('Save your Alexa bridge URL and API key first.');
  }
  const response = await fetchImpl(`${cfg.baseUrl}/api/devices`, {
    method: 'GET',
    headers: { 'x-api-key': cfg.apiKey },
    signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) {
    throw new Error(`Alexa bridge returned HTTP ${response.status}.`);
  }
  const payload = (await response.json()) as { ready?: unknown; devices?: unknown[] };
  const rawList = Array.isArray(payload.devices) ? payload.devices : [];
  const speakers: AlexaEchoSpeaker[] = rawList
    .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
    .filter(d => String(d.deviceFamily ?? '') !== 'VOX')
    .map(d => ({
      name: String(d.name ?? ''),
      serialNumber: String(d.serialNumber ?? ''),
      deviceFamily: String(d.deviceFamily ?? ''),
      online: Boolean(d.online)
    }))
    .filter(d => d.name.length > 0);
  return {
    ready: Boolean(payload.ready),
    devices: speakers
  };
}

export async function sendAlexaOutboundSpeech(
  pool: Pool,
  workspace: string,
  username: string,
  input: { text: string; device?: string | undefined; announce?: boolean | undefined },
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; device: string; text: string }> {
  const cfg = await loadValidatedOutbound(pool, workspace, username);
  if (!cfg) {
    throw new Error('Alexa outbound speaker is not configured yet.');
  }
  const spoken = cleanSpeechText(input.text);
  if (!spoken) {
    throw new Error('Provide non-empty text to speak.');
  }
  const targetDevice = input.device?.trim() || cfg.device;
  const announce = input.announce !== undefined ? input.announce : cfg.announceChime;
  const response = await fetchImpl(`${cfg.baseUrl}/api/speak`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': cfg.apiKey
    },
    body: JSON.stringify({
      text: spoken,
      ...(targetDevice ? { device: targetDevice } : {}),
      announce
    }),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as { error?: unknown };
    throw new Error(typeof errBody.error === 'string' ? errBody.error : `Bridge HTTP ${response.status}`);
  }
  const result = (await response.json()) as { device?: unknown; text?: unknown };
  return {
    ok: true,
    device: typeof result.device === 'string' ? result.device : (targetDevice ?? 'Echo'),
    text: typeof result.text === 'string' ? result.text : spoken
  };
}

export function formatDeterministicLimitSpeech(input: {
  table: string;
  label: string;
  total: number;
  limit: number;
  relation: 'over' | 'under' | 'met';
}): string {
  return cleanSpeechText(
    `Vantage notice for ${input.table}. ${input.label} is ${input.total}, ${input.relation} your limit of ${input.limit}.`
  );
}

export async function announceAlexaLimitIfEnabled(
  pool: Pool,
  workspace: string,
  username: string,
  input: {
    table: string;
    label: string;
    total: number;
    limit: number;
    relation: 'over' | 'under' | 'met';
  },
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  const cfg = await loadValidatedOutbound(pool, workspace, username);
  if (!cfg || !cfg.announceLimits) return false;
  const text = formatDeterministicLimitSpeech(input);
  await sendAlexaOutboundSpeech(pool, workspace, username, { text }, fetchImpl);
  return true;
}

export async function linkAlexaDevice(
  pool: Pool,
  workspace: string,
  username: string,
  alexaUserId: string,
  alexaPersonId?: string
): Promise<void> {
  const userIdHash = hashAlexaUserId(alexaUserId);
  const personIdHash = alexaPersonId ? hashAlexaUserId(alexaPersonId) : undefined;
  if (personIdHash) {
    await clearPersonVoiceFromOtherWorkspaces(pool, workspace, userIdHash, personIdHash);
  }
  const linkedAt = new Date().toISOString();
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  const existing = rows[0]?.value && typeof rows[0].value === 'object' && !Array.isArray(rows[0].value)
    ? { ...(rows[0].value as Record<string, unknown>) }
    : {};
  const alexaObj = existing.alexa && typeof existing.alexa === 'object' && !Array.isArray(existing.alexa)
    ? { ...(existing.alexa as Record<string, unknown>) }
    : {};
  const prevDevices = Array.isArray(alexaObj.devices) ? (alexaObj.devices as AlexaDeviceEntry[]) : [];
  const prevMatch = prevDevices.find(item => item && item.userIdHash === userIdHash);
  const resolvedPersonHash = personIdHash ?? prevMatch?.personIdHash;
  const filtered = prevDevices.filter(item => item && item.userIdHash !== userIdHash).slice(-9);
  filtered.push({ userIdHash, ...(resolvedPersonHash ? { personIdHash: resolvedPersonHash } : {}), username, linkedAt });
  const nextValue = {
    ...existing,
    alexa: {
      ...alexaObj,
      devices: filtered
    }
  };
  await pool.query(
    `INSERT INTO personal_profile (workspace, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (workspace)
     DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [workspace, JSON.stringify(nextValue)]
  );
}

async function clearPersonVoiceFromOtherWorkspaces(
  pool: Pool,
  keepWorkspace: string,
  userIdHash: string,
  personIdHash: string
): Promise<void> {
  const { rows } = await pool.query<{ workspace: string; value: unknown }>(
    `SELECT workspace, value
       FROM personal_profile
      WHERE value->'alexa'->'devices' @> $1::jsonb
      LIMIT 10`,
    [JSON.stringify([{ userIdHash }])]
  );
  for (const row of rows) {
    if (row.workspace === keepWorkspace) continue;
    const existing = row.value && typeof row.value === 'object' && !Array.isArray(row.value)
      ? { ...(row.value as Record<string, unknown>) }
      : null;
    if (!existing) continue;
    const alexaObj = existing.alexa && typeof existing.alexa === 'object' && !Array.isArray(existing.alexa)
      ? { ...(existing.alexa as Record<string, unknown>) }
      : null;
    if (!alexaObj || !Array.isArray(alexaObj.devices)) continue;
    let changed = false;
    const updatedDevices = (alexaObj.devices as AlexaDeviceEntry[]).map(dev => {
      if (dev && dev.userIdHash === userIdHash && dev.personIdHash === personIdHash) {
        changed = true;
        const { personIdHash: _removed, ...rest } = dev;
        return rest;
      }
      return dev;
    });
    if (changed) {
      await pool.query(
        'UPDATE personal_profile SET value = $2::jsonb, updated_at = now() WHERE workspace = $1',
        [row.workspace, JSON.stringify({ ...existing, alexa: { ...alexaObj, devices: updatedDevices } })]
      );
    }
  }
}

export async function bindAlexaPersonVoiceId(
  pool: Pool,
  workspace: string,
  alexaUserId: string,
  alexaPersonId?: string
): Promise<boolean> {
  if (!workspace || !alexaUserId || !alexaPersonId) return false;
  const userIdHash = hashAlexaUserId(alexaUserId);
  const personIdHash = hashAlexaUserId(alexaPersonId);
  await clearPersonVoiceFromOtherWorkspaces(pool, workspace, userIdHash, personIdHash);
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  const existing = rows[0]?.value && typeof rows[0].value === 'object' && !Array.isArray(rows[0].value)
    ? { ...(rows[0].value as Record<string, unknown>) }
    : null;
  if (!existing) return false;
  const alexaObj = existing.alexa && typeof existing.alexa === 'object' && !Array.isArray(existing.alexa)
    ? { ...(existing.alexa as Record<string, unknown>) }
    : null;
  if (!alexaObj || !Array.isArray(alexaObj.devices)) return false;
  let updated = false;
  const nextDevices = (alexaObj.devices as AlexaDeviceEntry[]).map(dev => {
    if (dev && dev.userIdHash === userIdHash) {
      if (dev.personIdHash === personIdHash) return dev;
      updated = true;
      return { ...dev, personIdHash };
    }
    return dev;
  });
  if (updated) {
    await pool.query(
      'UPDATE personal_profile SET value = $2::jsonb, updated_at = now() WHERE workspace = $1',
      [workspace, JSON.stringify({ ...existing, alexa: { ...alexaObj, devices: nextDevices } })]
    );
  }
  return updated;
}

export async function unlinkAlexaDevices(pool: Pool, workspace: string, username: string): Promise<void> {
  const { rows } = await pool.query<{ value: unknown }>(
    'SELECT value FROM personal_profile WHERE workspace = $1 LIMIT 1',
    [workspace]
  );
  if (!rows[0]?.value || typeof rows[0].value !== 'object') return;
  const existing = { ...(rows[0].value as Record<string, unknown>) };
  const alexaObj = existing.alexa && typeof existing.alexa === 'object' && !Array.isArray(existing.alexa)
    ? { ...(existing.alexa as Record<string, unknown>) }
    : {};
  const prevDevices = Array.isArray(alexaObj.devices) ? (alexaObj.devices as AlexaDeviceEntry[]) : [];
  const remaining = prevDevices.filter(item => item && item.username !== username);
  const prevByUser = alexaObj.outboundByUser && typeof alexaObj.outboundByUser === 'object' && !Array.isArray(alexaObj.outboundByUser)
    ? { ...(alexaObj.outboundByUser as Record<string, unknown>) }
    : {};
  delete prevByUser[username];
  const nextValue = {
    ...existing,
    alexa: {
      ...alexaObj,
      devices: remaining,
      outboundByUser: prevByUser
    }
  };
  await pool.query(
    'UPDATE personal_profile SET value = $2::jsonb, updated_at = now() WHERE workspace = $1',
    [workspace, JSON.stringify(nextValue)]
  );
}

const activeEchoWorkspaceByUserHash = new Map<string, string>();

export function setActiveAlexaWorkspace(alexaUserId: string, workspace: string): void {
  if (!alexaUserId || !workspace) return;
  activeEchoWorkspaceByUserHash.set(hashAlexaUserId(alexaUserId), workspace);
}

export function spokenAccountLabel(username: string): string {
  return (username.split('@')[0] ?? username).replace(/[._-]+/g, ' ').trim() || username;
}

export async function findAllLinkedAlexaAccounts(
  pool: Pool,
  alexaUserId: string
): Promise<Array<AlexaLinkedAccount & { personIdHash?: string | undefined; linkedAt: string }>> {
  if (!alexaUserId) return [];
  const userIdHash = hashAlexaUserId(alexaUserId);
  const { rows } = await pool.query<{ workspace: string; value: unknown }>(
    `SELECT workspace, value
       FROM personal_profile
      WHERE value->'alexa'->'devices' @> $1::jsonb
      LIMIT 10`,
    [JSON.stringify([{ userIdHash }])]
  );
  const results: Array<AlexaLinkedAccount & { personIdHash?: string | undefined; linkedAt: string }> = [];
  for (const match of rows) {
    const root = match.value && typeof match.value === 'object' ? (match.value as Record<string, unknown>) : {};
    const alexaObj = root.alexa && typeof root.alexa === 'object' ? (root.alexa as Record<string, unknown>) : {};
    const devices = Array.isArray(alexaObj.devices) ? (alexaObj.devices as AlexaDeviceEntry[]) : [];
    const dev = devices.find(item => item && item.userIdHash === userIdHash);
    if (dev?.username) {
      results.push({
        workspace: match.workspace,
        username: dev.username,
        personIdHash: dev.personIdHash,
        linkedAt: dev.linkedAt ?? ''
      });
    }
  }
  results.sort((a, b) => b.linkedAt.localeCompare(a.linkedAt));
  return results;
}

export type ResolvedAlexaAccount = {
  account: AlexaLinkedAccount;
  matchedBy: 'voice' | 'active' | 'default';
  householdCount: number;
};

export async function resolveLinkedAlexaAccount(
  pool: Pool,
  alexaUserId: string,
  alexaPersonId?: string
): Promise<ResolvedAlexaAccount | null> {
  const accounts = await findAllLinkedAlexaAccounts(pool, alexaUserId);
  if (!accounts.length) return null;
  if (alexaPersonId) {
    const pHash = hashAlexaUserId(alexaPersonId);
    const byVoice = accounts.find(item => item.personIdHash === pHash);
    if (byVoice) {
      setActiveAlexaWorkspace(alexaUserId, byVoice.workspace);
      return {
        account: { workspace: byVoice.workspace, username: byVoice.username },
        matchedBy: 'voice',
        householdCount: accounts.length
      };
    }
  }
  const preferredWs = activeEchoWorkspaceByUserHash.get(hashAlexaUserId(alexaUserId));
  if (preferredWs) {
    const byActive = accounts.find(item => item.workspace === preferredWs);
    if (byActive) {
      return {
        account: { workspace: byActive.workspace, username: byActive.username },
        matchedBy: 'active',
        householdCount: accounts.length
      };
    }
  }
  const first = accounts[0]!;
  return {
    account: { workspace: first.workspace, username: first.username },
    matchedBy: 'default',
    householdCount: accounts.length
  };
}

export async function findLinkedAlexaAccount(
  pool: Pool,
  alexaUserId: string,
  alexaPersonId?: string
): Promise<AlexaLinkedAccount | null> {
  const resolved = await resolveLinkedAlexaAccount(pool, alexaUserId, alexaPersonId);
  return resolved ? resolved.account : null;
}

const seenAlexaSessions = new Map<string, { workspace: string; seenAt: number }>();
const SESSION_TRACK_TTL_MS = 30 * 60 * 1000;

export function trackAlexaSessionSpeaker(
  sessionId: string | undefined,
  workspace: string,
  isNewFlag?: boolean,
  now = Date.now()
): { shouldConfirmName: boolean; speakerChanged: boolean } {
  for (const [id, entry] of seenAlexaSessions) {
    if (now - entry.seenAt > SESSION_TRACK_TTL_MS) seenAlexaSessions.delete(id);
  }
  if (!sessionId) {
    return { shouldConfirmName: true, speakerChanged: false };
  }
  const prev = seenAlexaSessions.get(sessionId);
  seenAlexaSessions.set(sessionId, { workspace, seenAt: now });
  if (!prev || isNewFlag === true) {
    return { shouldConfirmName: true, speakerChanged: false };
  }
  if (prev.workspace !== workspace) {
    return { shouldConfirmName: true, speakerChanged: true };
  }
  return { shouldConfirmName: false, speakerChanged: false };
}

export function prefixAlexaSpeakerConfirmation(
  speech: string,
  username: string,
  style: 'hi' | 'for' = 'hi'
): string {
  const label = spokenAccountLabel(username);
  const trimmed = speech.trim();
  if (!trimmed || !label) return trimmed;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`^(?:hi|hello|for|switched to|active profile is|vantage is ready for)\\s+${escaped}\\b`, 'i').test(trimmed)) {
    return trimmed;
  }
  return style === 'for' ? `For ${label}: ${trimmed}` : `Hi ${label} — ${trimmed}`;
}

export function normalizeSpokenPhonetics(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/sh/g, 's')
    .replace(/sw/g, 's')
    .replace(/ee+/g, 'i')
    .replace(/oo+/g, 'u')
    .replace(/bh/g, 'b')
    .replace(/ph/g, 'f');
}

function boundedLevenshtein(a: string, b: string, maxDistance: number): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        (prev[j] ?? maxDistance + 1) + 1,
        (curr[j - 1] ?? maxDistance + 1) + 1,
        (prev[j - 1] ?? maxDistance + 1) + cost
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    [prev, curr] = [curr, prev];
  }
  return prev[n] ?? maxDistance + 1;
}

export function matchAccountBySpokenName(
  spoken: string,
  accounts: ReadonlyArray<AlexaLinkedAccount>,
  minPrefixLength = 3
): AlexaLinkedAccount | null {
  const stripped = spoken
    .trim()
    .replace(/^[,.;:!?—-]+|[,.;:!?—-]+$/g, '')
    .replace(/['’]s$/i, '')
    .trim();
  const isMultiWord = /\s/.test(stripped);
  const rawNeedle = stripped.toLowerCase().replace(/[^a-z0-9]/g, '');
  const phonNeedle = normalizeSpokenPhonetics(stripped);
  if (rawNeedle.length < 3 || phonNeedle.length < 3) return null;

  let bestAccount: AlexaLinkedAccount | null = null;
  let bestScore = Infinity;
  let tied = false;

  for (const acc of accounts) {
    const localPart = acc.username.split('@')[0] ?? acc.username;
    const rawBase = localPart.toLowerCase().replace(/[^a-z0-9]/g, '');
    const phonBase = normalizeSpokenPhonetics(localPart);
    if (!rawBase || !phonBase) continue;

    let score = Infinity;
    if (rawBase === rawNeedle) {
      score = 0;
    } else if (
      (rawNeedle.length >= minPrefixLength && rawBase.startsWith(rawNeedle)) ||
      (!isMultiWord && rawBase.length >= minPrefixLength && rawNeedle.startsWith(rawBase))
    ) {
      score = 1;
    } else if (phonBase === phonNeedle) {
      score = 2;
    } else if (
      (phonNeedle.length >= minPrefixLength && phonBase.startsWith(phonNeedle)) ||
      (!isMultiWord && phonBase.length >= minPrefixLength && phonNeedle.startsWith(phonBase))
    ) {
      score = 3;
    } else if (phonNeedle.length >= 5 && phonBase.length >= 5 && phonNeedle[0] === phonBase[0]) {
      const candidateStems = new Set<string>();
      if (!isMultiWord || phonBase.length >= phonNeedle.length - 2) {
        candidateStems.add(phonBase);
        for (let len = 5; len <= phonBase.length; len += 1) {
          candidateStems.add(phonBase.slice(0, len));
        }
      }
      let minDist = 3;
      for (const stem of candidateStems) {
        const d = boundedLevenshtein(phonNeedle, stem, 2);
        if (d < minDist) minDist = d;
      }
      if (minDist <= 2) {
        score = 3 + minDist;
      }
    }

    if (score < bestScore) {
      bestScore = score;
      bestAccount = { workspace: acc.workspace, username: acc.username };
      tied = false;
    } else if (score === bestScore && score < Infinity && bestAccount && bestAccount.workspace !== acc.workspace) {
      tied = true;
    }
  }

  if (!bestAccount || bestScore === Infinity) return null;
  if (tied && bestScore >= 4) return null;
  return bestAccount;
}

function matchLeadingAccountTokens(
  text: string,
  accounts: ReadonlyArray<AlexaLinkedAccount>,
  options: { requirePossessive?: boolean; minPrefixLength?: number } = {}
): { account: AlexaLinkedAccount; nameText: string; rest: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const twoWord = /^(\S+\s+\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (twoWord?.[1]) {
    const candRaw = twoWord[1].replace(/[,.;:!?—-]+$/g, '');
    const hasPoss = /['’]s$/i.test(candRaw);
    if (!options.requirePossessive || hasPoss) {
      const found = matchAccountBySpokenName(candRaw, accounts, options.minPrefixLength);
      if (found) {
        return {
          account: found,
          nameText: candRaw,
          rest: (twoWord[2] ?? '').replace(/^[,.;:!?—-\s]+/, '').trim()
        };
      }
    }
  }
  const oneWord = /^(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (oneWord?.[1]) {
    const candRaw = oneWord[1].replace(/[,.;:!?—-]+$/g, '');
    const hasPoss = /['’]s$/i.test(candRaw);
    if (!options.requirePossessive || hasPoss) {
      const found = matchAccountBySpokenName(candRaw, accounts, options.minPrefixLength);
      if (found) {
        return {
          account: found,
          nameText: candRaw,
          rest: (oneWord[2] ?? '').replace(/^[,.;:!?—-\s]+/, '').trim()
        };
      }
    }
  }
  return null;
}

export type AlexaHouseholdDirective =
  | { kind: 'whoami' }
  | { kind: 'switch'; account: AlexaLinkedAccount }
  | { kind: 'switch-and-run'; account: AlexaLinkedAccount; rest: string }
  | { kind: 'switch-not-found'; asked: string }
  | { kind: 'single-account-only'; active: AlexaLinkedAccount; asked: string; matchesActive: boolean }
  | { kind: 'scoped'; account: AlexaLinkedAccount; rest: string };

export function matchAlexaHouseholdDirective(
  utterance: string,
  accounts: ReadonlyArray<AlexaLinkedAccount>
): AlexaHouseholdDirective | null {
  const clean = utterance.trim();
  if (!clean) return null;
  const switchClean = clean
    .replace(/^(?:(?:log|record|ask|please|hey\s+vantage|vantage|can\s+you|could\s+you)\s+)+(?=(?:switch|change|open|use|this\s+is|i\s+am|i['’]m|who\s+am\s+i|who\s+is|which\s+account|which\s+profile|whose\s+account|whose\s+profile)\b)/i, '')
    .trim();

  if (/^(?:who\s+am\s+i|who\s+is\s+active|which\s+account|which\s+profile|whose\s+account|whose\s+profile)(?:\s+is\s+(?:this|active|now)|\s+now)?\??$/i.test(switchClean)) {
    return { kind: 'whoami' };
  }

  const singleOrNotFound = (askedRaw: string, found: AlexaLinkedAccount | null): AlexaHouseholdDirective => {
    const asked = askedRaw.replace(/^[,.;:!?—-]+|[,.;:!?—-]+$/g, '').trim();
    if (accounts.length < 2) {
      const only = accounts[0];
      if (!only) return { kind: 'switch-not-found', asked };
      return {
        kind: 'single-account-only',
        active: { workspace: only.workspace, username: only.username },
        asked,
        matchesActive: Boolean(found && found.workspace === only.workspace)
      };
    }
    return found ? { kind: 'switch', account: found } : { kind: 'switch-not-found', asked };
  };

  // 0. Negated correction switch: "this is not <X>, this is <Y>" / "not <X>, i am <Y>"
  const negatedSwitch = /^(?:no[\s,]+)?(?:this\s+is\s+not|i\s+am\s+not|i['’]m\s+not)\s+.+?\b(?:this\s+is|i\s+am|i['’]m|switch\s+to)\s+([a-z0-9._\s-]{2,40})[.!?]*$/i.exec(clean);
  if (negatedSwitch?.[1]) {
    const askedNeg = negatedSwitch[1].trim();
    const foundNeg = matchAccountBySpokenName(askedNeg, accounts);
    return singleOrNotFound(askedNeg, foundNeg);
  }

  // 1. Explicit switch / switch-and-run introducers: "switch to ...", "change to ...", "to <name> profile" (when Alexa strips "switch"), "profile to <name>", "open/use ... profile", "this is ...", "i am ..."
  const switchIntro = /^(switch(?:\s+account|\s+profile|\s+user)?\s+to|change(?:\s+account|\s+profile|\s+user)?\s+to|(?:account|profile|user)\s+to|to|open|use|this\s+is|i\s+am|i['’]m)\s+([\s\S]+)$/i.exec(switchClean);
  if (switchIntro?.[1] && switchIntro[2]) {
    const introKind = switchIntro[1].toLowerCase();
    const afterIntro = switchIntro[2].trim();
    const lead = matchLeadingAccountTokens(afterIntro, accounts);
    if (lead) {
      const strippedTail = lead.rest
        .replace(/^(?:(?:['’]s\s+)?(?:profile|account)\b[\s,.;:!?—-]*)?/i, '')
        .replace(/^(?:here\b[\s,.;:!?—-]*)?/i, '')
        .trim();
      const nonPunctTail = strippedTail.replace(/^[.!?]+|[.!?]+$/g, '').trim();
      if (!nonPunctTail) {
        return singleOrNotFound(lead.nameText, lead.account);
      }
      const commandRest = strippedTail.replace(/^and\b[\s,.;:!?—-]*/i, '').trim();
      if (commandRest) {
        if (accounts.length < 2) {
          return singleOrNotFound(lead.nameText, lead.account);
        }
        return { kind: 'switch-and-run', account: lead.account, rest: commandRest };
      }
    } else {
      const isExplicitVerb = introKind.startsWith('switch') || introKind.startsWith('change') || introKind.endsWith(' to') || introKind === 'to';
      const cleanedAsked = afterIntro
        .replace(/\s+here[.!?]*$/i, '')
        .replace(/(?:['’]s)?\s+(?:profile|account)[.!?]*$/i, '')
        .replace(/[.!?]+$/g, '')
        .trim();
      if (isExplicitVerb) {
        const beforeAnd = cleanedAsked.split(/\s+and\s+/i)[0]?.trim() ?? cleanedAsked;
        if (beforeAnd && beforeAnd.length <= 40 && beforeAnd.split(/\s+/).length <= 4) {
          return singleOrNotFound(beforeAnd, null);
        }
      } else if (
        cleanedAsked &&
        cleanedAsked.length <= 40 &&
        cleanedAsked.split(/\s+/).length <= 2 &&
        !/^(?:a|an|the|my|our|so|very|not|too|done|ready|good|fine|okay|ok)\b/i.test(cleanedAsked)
      ) {
        if (introKind.startsWith('this') || accounts.length < 2) {
          return singleOrNotFound(cleanedAsked, null);
        }
      }
    }
  }

  // 2. Compound "as <Name> <rest>"
  const asIntro = /^as\s+([\s\S]+)$/i.exec(clean);
  if (asIntro?.[1] && accounts.length >= 2) {
    const lead = matchLeadingAccountTokens(asIntro[1], accounts);
    if (lead && lead.rest) {
      const commandRest = lead.rest.replace(/^and\b[\s,.;:!?—-]*/i, '').trim();
      if (commandRest) {
        return { kind: 'switch-and-run', account: lead.account, rest: commandRest };
      }
    }
  }

  // 3. "<Name> here" (standalone switch) or "<Name> here <rest>" (compound switch-and-run)
  const leadHere = matchLeadingAccountTokens(clean, accounts);
  if (leadHere && /^here(?:\b|$)/i.test(leadHere.rest)) {
    const afterHere = leadHere.rest
      .replace(/^here\b[\s,.;:!?—-]*/i, '')
      .replace(/^and\b[\s,.;:!?—-]*/i, '')
      .trim();
    if (!afterHere.replace(/[.!?]+$/g, '').trim()) {
      return singleOrNotFound(leadHere.nameText, leadHere.account);
    }
    if (accounts.length >= 2) {
      return { kind: 'switch-and-run', account: leadHere.account, rest: afterHere };
    }
  }

  // 4. Standalone "<Name>'s profile" / "<Name>'s account"
  const standaloneProfileMatch = /^([a-z0-9'’._\s-]{2,40}?)(?:['’]s)?\s+(?:profile|account)[.!?]*$/i.exec(clean);
  if (standaloneProfileMatch?.[1]) {
    const candidate = standaloneProfileMatch[1].trim();
    const found = matchAccountBySpokenName(candidate, accounts);
    if (found) {
      return singleOrNotFound(candidate, found);
    }
  }

  if (accounts.length < 2) {
    return null;
  }

  // 4b. Bare household member name (e.g. "Member A", "Member B", or "log Member B" when Alexa stripped "switch to")
  const bareCandidate = clean.replace(/^(?:log|show|ask)\s+/i, '').replace(/[.!?]+$/g, '').trim();
  if (bareCandidate && bareCandidate.split(/\s+/).length <= 2) {
    const foundBare = matchAccountBySpokenName(bareCandidate, accounts);
    if (foundBare) {
      return { kind: 'switch', account: foundBare };
    }
  }

  // 5. Scoped prefix: "for <Name> <rest>", "<intentVerb> for <Name> <rest>", "on <Name>'s profile <rest>", "in <Name>'s account <rest>"
  const forPrefix = /^for\s+([\s\S]+)$/i.exec(clean);
  if (forPrefix?.[1]) {
    const lead = matchLeadingAccountTokens(forPrefix[1], accounts);
    if (lead && lead.rest) {
      return { kind: 'scoped', account: lead.account, rest: lead.rest };
    }
  }

  const verbForPrefix = /^(log|show|what|how|when|where|explain)\s+for\s+([\s\S]+)$/i.exec(clean);
  if (verbForPrefix?.[1] && verbForPrefix[2]) {
    const lead = matchLeadingAccountTokens(verbForPrefix[2], accounts);
    if (lead && lead.rest) {
      return { kind: 'scoped', account: lead.account, rest: `${verbForPrefix[1]} ${lead.rest}`.trim() };
    }
  }

  const onInPrefix = /^(?:on|in)\s+([\s\S]+)$/i.exec(clean);
  if (onInPrefix?.[1]) {
    const lead = matchLeadingAccountTokens(onInPrefix[1], accounts);
    if (lead && /^(?:profile|account)\b/i.test(lead.rest)) {
      const restAfter = lead.rest.replace(/^(?:profile|account)\b[\s,.;:!?—-]*/i, '').trim();
      if (restAfter) {
        return { kind: 'scoped', account: lead.account, rest: restAfter };
      }
    }
  }

  // 6. Scoped trailing suffix: "<rest> on <Name>'s profile", "<rest> in <Name>'s account", "<rest> for <Name> [today/yesterday/now]"
  const withoutEndPunct = clean.replace(/([.!?]+)$/, '');
  const endPunct = clean.slice(withoutEndPunct.length);
  const temporalTailMatch = /^([\s\S]+?)(\s+(?:today|yesterday|tonight|now|this\s+(?:morning|afternoon|evening|week|month)))?$/i.exec(withoutEndPunct);
  const coreBody = temporalTailMatch?.[1]?.trim() ?? withoutEndPunct.trim();
  const temporalTail = temporalTailMatch?.[2] ?? '';

  const onInSuffixTwo = /^([\s\S]+)\s+(?:on|in)\s+(\S+\s+\S+)\s+(?:profile|account)$/i.exec(coreBody);
  if (onInSuffixTwo?.[1] && onInSuffixTwo[2]) {
    const found = matchAccountBySpokenName(onInSuffixTwo[2], accounts);
    if (found) {
      return { kind: 'scoped', account: found, rest: `${onInSuffixTwo[1].trim()}${temporalTail}${endPunct}`.trim() };
    }
  }
  const onInSuffixOne = /^([\s\S]+)\s+(?:on|in)\s+(\S+)\s+(?:profile|account)$/i.exec(coreBody);
  if (onInSuffixOne?.[1] && onInSuffixOne[2]) {
    const found = matchAccountBySpokenName(onInSuffixOne[2], accounts);
    if (found) {
      return { kind: 'scoped', account: found, rest: `${onInSuffixOne[1].trim()}${temporalTail}${endPunct}`.trim() };
    }
  }

  const forSuffixTwo = /^([\s\S]+)\s+for\s+(\S+\s+\S+)$/i.exec(coreBody);
  if (forSuffixTwo?.[1] && forSuffixTwo[2]) {
    const found = matchAccountBySpokenName(forSuffixTwo[2], accounts);
    if (found) {
      return { kind: 'scoped', account: found, rest: `${forSuffixTwo[1].trim()}${temporalTail}${endPunct}`.trim() };
    }
  }
  const forSuffixOne = /^([\s\S]+)\s+for\s+(\S+)$/i.exec(coreBody);
  if (forSuffixOne?.[1] && forSuffixOne[2]) {
    const found = matchAccountBySpokenName(forSuffixOne[2], accounts);
    if (found) {
      return { kind: 'scoped', account: found, rest: `${forSuffixOne[1].trim()}${temporalTail}${endPunct}`.trim() };
    }
  }

  // 7. Leading possessive "<Name>'s <rest>" (rest >= 2 words)
  const leadPoss = matchLeadingAccountTokens(clean, accounts, { requirePossessive: true });
  if (leadPoss && leadPoss.rest.split(/\s+/).filter(Boolean).length >= 2) {
    return { kind: 'scoped', account: leadPoss.account, rest: leadPoss.rest };
  }

  // 8. Leading name "<Name> <rest>" (first 1-2 words match an account and rest >= 2 words)
  if (!/^(?:what|who|how|why|when|where|explain|log|show|yes|no|undo|link|pair)\b/i.test(clean)) {
    const leadBare = matchLeadingAccountTokens(clean, accounts, { minPrefixLength: 4 });
    if (leadBare && leadBare.rest.split(/\s+/).filter(Boolean).length >= 2) {
      return { kind: 'scoped', account: leadBare.account, rest: leadBare.rest };
    }
  }

  return null;
}

export async function consumeAlexaPairCode(
  pool: Pool,
  rawDigits: string,
  alexaUserId: string,
  now = Date.now(),
  alexaPersonId?: string
): Promise<AlexaLinkedAccount | null> {
  pruneExpiredPairCodes(now);
  const code = rawDigits.replace(/\D+/g, '');
  if (code.length !== 6) return null;
  const record = pairCodes.get(code);
  if (!record || record.expiresAt <= now) return null;
  pairCodes.delete(code);
  await linkAlexaDevice(pool, record.workspace, record.username, alexaUserId, alexaPersonId);
  setActiveAlexaWorkspace(alexaUserId, record.workspace);
  return { workspace: record.workspace, username: record.username };
}

export function extractSpokenDigits(text: string): string | null {
  const wordToDigit: Record<string, string> = {
    zero: '0', oh: '0',
    one: '1', two: '2', three: '3', four: '4', five: '5',
    six: '6', seven: '7', eight: '8', nine: '9'
  };
  const normalized = text
    .toLowerCase()
    .replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, m => wordToDigit[m] ?? m);
  const digits = normalized.replace(/\D+/g, '');
  return digits.length === 6 ? digits : null;
}

export function validAlexaCertUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.port && parsed.port !== '443') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 's3.amazonaws.com' && host !== 's3.dualstack.us-east-1.amazonaws.com') return null;
  // Normalize dot-segments via URL pathname
  if (!parsed.pathname.startsWith('/echo.api/')) return null;
  return parsed;
}

async function fetchAlexaCertPem(certUrl: URL): Promise<string> {
  const key = certUrl.toString();
  const now = Date.now();
  const cached = certCache.get(key);
  if (cached && cached.expiresAt > now) return cached.pem;
  const response = await fetch(key, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error('Unable to fetch Alexa signing certificate');
  const pem = await response.text();
  certCache.set(key, { pem, expiresAt: now + CERT_CACHE_TTL_MS });
  return pem;
}

export async function verifyAlexaHttpSignature(
  headers: IncomingHttpHeaders,
  rawBody: Buffer,
  options: { skipSignatureForTests?: boolean } = {}
): Promise<boolean> {
  if (options.skipSignatureForTests) return true;
  const certUrlHeader = typeof headers.signaturecertchainurl === 'string' ? headers.signaturecertchainurl : '';
  const sig256 = typeof headers['signature-256'] === 'string' ? headers['signature-256'] : '';
  const sig1 = typeof headers.signature === 'string' ? headers.signature : '';
  const certUrl = validAlexaCertUrl(certUrlHeader);
  if (!certUrl || (!sig256 && !sig1)) return false;

  try {
    const pem = await fetchAlexaCertPem(certUrl);
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    if (!blocks?.length) return false;
    const leaf = new X509Certificate(blocks[0]!);
    const now = Date.now();
    const validFrom = Date.parse(leaf.validFrom);
    const validTo = Date.parse(leaf.validTo);
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) return false;
    const san = leaf.subjectAltName ?? '';
    if (!san.includes('DNS:echo-api.amazon.com')) return false;

    if (sig256) {
      const verifier = createVerify('RSA-SHA256');
      verifier.update(rawBody);
      verifier.end();
      return verifier.verify(leaf.publicKey, Buffer.from(sig256, 'base64'));
    }
    const verifier = createVerify('RSA-SHA1');
    verifier.update(rawBody);
    verifier.end();
    return verifier.verify(leaf.publicKey, Buffer.from(sig1, 'base64'));
  } catch {
    return false;
  }
}

export function cleanSpeechText(raw: string): string {
  return raw
    .replace(/[*_`#~>|]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

function escapeSsml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const NATURAL_SIGNOFF_ALWAYS_RE =
  /^(?:(?:ok|okay|alright|cool|great|fine|well)[\s,]+)?(?:that'?s\s+it|thats\s+it|that\s+is\s+it|that'?s\s+all|thats\s+all|that\s+is\s+all|that'?ll\s+be\s+all|that\s+will\s+be\s+all|that'?s\s+everything|all\s+done|i'?m\s+done|im\s+done|we'?re\s+done|done(?:\s+for\s+now)?|bye|bye[\s-]*bye|goodbye|good\s+night|see\s+you(?:\s+later)?|see\s+ya|talk\s+(?:to\s+you\s+)?(?:soon|later)|catch\s+you\s+later|nothing|nothing\s+else|no\s+nothing(?:\s+else)?|no\s+more|no\s+thanks|no\s+thank\s+you|nope[\s,]+(?:that'?s\s+it|that'?s\s+all|thanks)|nah[\s,]+(?:that'?s\s+it|that'?s\s+all|thanks)|all\s+good|i'?m\s+good|im\s+good|good\s+for\s+now|thank\s+you(?:\s+so\s+much|\s+very\s+much)?(?:\s*,?\s*bye)?|thanks(?:\s+a\s+lot|\s+so\s+much)?(?:\s*,?\s*bye)?)(?:[\s,]+(?:thanks|thank\s+you|bye|goodbye))?[.!?,\s]*$/i;

const NATURAL_SIGNOFF_WHEN_IDLE_RE =
  /^(?:no|nope|nah|stop|cancel|exit|quit|close|hang\s+up|never\s+mind|forget\s+it|(?:ok|okay|alright)[\s,]+(?:bye|stop|done))[.!?,\s]*$/i;

export const DEFAULT_ALEXA_SIGNOFF_SPEECH = 'Got it, talk soon!';

/**
 * Returns true when the spoken utterance is a natural human conversation ending
 * (such as "bye", "ok that's it", "that's all", "done", "no thanks", or bare "no" when no proposal is waiting).
 */
export function isAlexaSignOffUtterance(raw: string, hasPendingProposal = false): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (NATURAL_SIGNOFF_ALWAYS_RE.test(trimmed)) return true;
  if (!hasPendingProposal && NATURAL_SIGNOFF_WHEN_IDLE_RE.test(trimmed)) return true;
  return false;
}

const FRAGMENT_TTL_MS = 90 * 1000;
const CONTINUATION_TTL_MS = 2 * 60 * 1000;

type AlexaSessionTurnBuffer = {
  heldFragment?: { text: string; expiresAt: number } | undefined;
  lastLogAt?: number | undefined;
};

const sessionTurnBuffers = new Map<string, AlexaSessionTurnBuffer>();

const BARE_LOG_OPENER_RE = /^(?:log|record|add|save|i\s+had|i\s+did|please\s+log|please\s+add)\s*[,.!?]*$/i;
const TRAILING_CONNECTOR_RE = /\b(?:and|with|plus|also|along\s+with|as\s+well\s+as)\s*[,.!?]*$/i;
const LEADING_CONTINUATION_RE = /^(?:and|also|plus|with|along\s+with|as\s+well\s+as)\s+([\s\S]+)$/i;
const FRESH_COMMAND_RE = /^(?:log|record|add|save|i\s+had|i\s+did|what|how|show|check|tell|open|undo|switch)\b/i;
const SPOKEN_NUMBER_WORDS = new Set([
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'half', 'quarter', 'a', 'an'
]);

function isKnownNonCountUnit(word: string): boolean {
  const id = measureId(word);
  if (!id) return false;
  const known = measureById(id);
  return Boolean(known && known.family !== 'count');
}

function looksCutOffMidQuantity(text: string): boolean {
  const clean = text.replace(/[,.!?]+$/g, '').trim();
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const last = tokens.at(-1)!.toLowerCase();
  const prev = tokens.length >= 2 ? tokens.at(-2)!.toLowerCase() : '';
  const startsWithActionOrConnector =
    /^(?:log|record|add|save|i\s+had|and|plus|also|with)\b/i.test(clean);
  if (!startsWithActionOrConnector) return false;
  // e.g. "log 2", "log 150", "log two", "log 2 items and 100"
  if ((/^\d+(?:\.\d+)?$/.test(last) || SPOKEN_NUMBER_WORDS.has(last)) && tokens.length <= 3) {
    return true;
  }
  if ((/^\d+(?:\.\d+)?$/.test(last) || SPOKEN_NUMBER_WORDS.has(last)) && /^(?:and|plus|with|also)$/i.test(prev)) {
    return true;
  }
  // e.g. "log 150 grams", "add 2 cups", "and 1 tsp" with a real mass/volume unit and no item noun yet
  if (
    tokens.length >= 2 &&
    isKnownNonCountUnit(last) &&
    (/^\d+(?:\.\d+)?$/.test(prev) || SPOKEN_NUMBER_WORDS.has(prev)) &&
    (tokens.length <= 3 || (tokens.length >= 4 && /^(?:and|plus|with|also)$/i.test(tokens.at(-3)!)))
  ) {
    return true;
  }
  return false;
}

export function isIncompleteAlexaUtterance(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (NATURAL_SIGNOFF_ALWAYS_RE.test(trimmed) || NATURAL_SIGNOFF_WHEN_IDLE_RE.test(trimmed)) return false;
  if (/^(?:yes|yeah|yep|confirm|no|nope|undo)\b/i.test(trimmed)) return false;
  if (BARE_LOG_OPENER_RE.test(trimmed)) return true;
  if (TRAILING_CONNECTOR_RE.test(trimmed)) return true;
  if (looksCutOffMidQuantity(trimmed)) return true;
  return false;
}

/**
 * Buffers mid-sentence Echo endpoint cutoffs ("log 2 items and..." -> waits -> stitches next phrase)
 * and normalizes pause continuations ("and 1 cup..." -> "log 1 cup...") so multi-item voice logging never breaks.
 */
export function prepareAlexaConversationalTurn(
  sessionKey: string,
  rawUtterance: string,
  now = Date.now()
): { kind: 'hold'; prompt: string; held: string } | { kind: 'ready'; message: string; stitched: boolean } {
  const state = sessionTurnBuffers.get(sessionKey) ?? {};
  const activeHeld = state.heldFragment && state.heldFragment.expiresAt > now ? state.heldFragment.text : '';
  const trimmed = rawUtterance.trim();

  if (activeHeld && /^(?:cancel|never\s+mind|forget\s+it|clear|start\s+over)\b/i.test(trimmed)) {
    sessionTurnBuffers.set(sessionKey, { ...(state.lastLogAt ? { lastLogAt: state.lastLogAt } : {}) });
    return { kind: 'ready', message: trimmed, stitched: false };
  }

  // If the speaker starts a brand-new command ("log ..."), replace the held fragment instead of duplicating it.
  const restartsCommand = Boolean(activeHeld) && FRESH_COMMAND_RE.test(trimmed);
  let combined = activeHeld && !restartsCommand
    ? `${activeHeld.replace(/[,.!?]+$/g, '').trim()} ${trimmed}`.replace(/\s+/g, ' ').trim()
    : trimmed;

  if (isIncompleteAlexaUtterance(combined)) {
    sessionTurnBuffers.set(sessionKey, {
      ...state,
      heldFragment: { text: combined, expiresAt: now + FRAGMENT_TTL_MS }
    });
    return {
      kind: 'hold',
      prompt: 'Go ahead, I am listening.',
      held: combined
    };
  }

  let stitched = Boolean(activeHeld && !restartsCommand);
  const contMatch = !activeHeld ? LEADING_CONTINUATION_RE.exec(combined) : null;
  if (contMatch?.[1] && state.lastLogAt && now - state.lastLogAt <= CONTINUATION_TTL_MS) {
    const tail = contMatch[1].trim();
    if (!/^(?:what|how|why|when|where|show|open|check)\b/i.test(tail)) {
      combined = /^(?:log|record|add|save)\b/i.test(tail) ? tail : `log ${tail}`;
      stitched = true;
    }
  }

  const isLogTurn = /^(?:log|record|add|save|i\s+had|i\s+did)\b/i.test(combined);
  sessionTurnBuffers.set(sessionKey, {
    ...(isLogTurn
      ? { lastLogAt: now }
      : state.lastLogAt && now - state.lastLogAt <= CONTINUATION_TTL_MS
        ? { lastLogAt: state.lastLogAt }
        : {})
  });

  return { kind: 'ready', message: combined, stitched };
}

export function clearAlexaSessionTurnBuffer(sessionKey: string): void {
  sessionTurnBuffers.delete(sessionKey);
}

export function buildAlexaSpeechResponse(speech: string, shouldEndSession: boolean, reprompt?: string) {
  const cleaned = cleanSpeechText(speech) || 'Done.';
  const cleanedReprompt = reprompt ? cleanSpeechText(reprompt) : '';
  return {
    version: '1.0',
    response: {
      outputSpeech: {
        type: 'PlainText',
        text: cleaned
      },
      ...(cleanedReprompt && !shouldEndSession
        ? {
            reprompt: {
              outputSpeech: {
                type: 'SSML',
                ssml: `<speak><break time="2500ms"/>${escapeSsml(cleanedReprompt)}</speak>`
              }
            }
          }
        : {}),
      shouldEndSession
    }
  };
}

export async function sendAlexaProgressiveResponse(
  apiEndpoint: string | undefined,
  apiAccessToken: string | undefined,
  requestId: string | undefined,
  speech = 'Checking your workspace.'
): Promise<void> {
  if (!apiEndpoint || !apiAccessToken || !requestId) return;
  try {
    const endpoint = new URL(apiEndpoint);
    if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.amazonalexa.com')) return;
    await fetch(`${endpoint.origin}/v1/directives`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiAccessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        header: { requestId },
        directive: {
          type: 'VoicePlayer.Speak',
          speech
        }
      }),
      signal: AbortSignal.timeout(2000)
    });
  } catch {
    // Non-fatal progressive hint
  }
}

export type AlexaSkillEnvelope = {
  session?: {
    new?: boolean;
    sessionId?: string;
    user?: { userId?: string; accessToken?: string };
    application?: { applicationId?: string };
  };
  context?: {
    System?: {
      apiEndpoint?: string;
      apiAccessToken?: string;
      user?: { userId?: string; accessToken?: string };
      person?: { personId?: string; accessToken?: string };
      application?: { applicationId?: string };
    };
  };
  request?: {
    type?: string;
    requestId?: string;
    timestamp?: string;
    locale?: string;
    intent?: {
      name?: string;
      slots?: Record<string, { name?: string; value?: string }>;
    };
  };
};

export function validateAlexaEnvelopeTimestampAndSkill(envelope: AlexaSkillEnvelope, now = Date.now()): string | null {
  const ts = envelope.request?.timestamp ? Date.parse(envelope.request.timestamp) : NaN;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > MAX_TIMESTAMP_SKEW_MS) {
    return 'Stale or missing Alexa timestamp';
  }
  const expectedSkillId = process.env.VANTAGE_ALEXA_SKILL_ID?.trim();
  if (expectedSkillId) {
    const appId =
      envelope.session?.application?.applicationId ??
      envelope.context?.System?.application?.applicationId ??
      '';
    if (appId !== expectedSkillId) return 'Skill ID mismatch';
  }
  return null;
}
