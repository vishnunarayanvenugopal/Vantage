/**
 * Opt-in delegation of `POST /api/chat` to the Voyage assistant. Off unless VOYAGE_ASSISTANT_URL is set.
 *
 * Fail-open: any network error, timeout, non-2xx answer or unexpected body returns null, and the caller
 * carries on with the local chat exactly as it would without this seam. Nothing here stores anything.
 */

export const VOYAGE_DELEGATION_TIMEOUT_MS = 10_000;
const CHANNEL_ID = 'web-chat';

export interface VoyageChatPayload {
  teamId: string;
  projectId: string;
  channelId: string;
  userId: string;
  text: string;
}

export interface DelegatedReply {
  reply: string;
  kind: string;
}

/** The Voyage base address, or undefined when the variable is unset or blank. */
export function voyageAssistantUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.VOYAGE_ASSISTANT_URL?.trim();
  return value ? value.replace(/\/+$/, '') : undefined;
}

/**
 * Builds the Voyage request from a parsed chat body. Returns undefined when the request cannot be delegated:
 * streamed or voice turns need the local stream, and a missing team or project means nothing can be scoped.
 */
export function voyageChatPayload(raw: unknown, username: string, env: NodeJS.ProcessEnv = process.env): VoyageChatPayload | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const body = raw as { message?: unknown; stream?: unknown; voice?: unknown };
  if (body.stream === true || body.voice === true) return undefined;
  if (typeof body.message !== 'string' || body.message.trim() === '') return undefined;
  const teamId = env.VOYAGE_TEAM_ID?.trim();
  const projectId = env.VOYAGE_PROJECT_ID?.trim();
  if (!teamId || !projectId) return undefined;
  return { teamId, projectId, channelId: CHANNEL_ID, userId: username, text: body.message };
}

/**
 * Posts one message to the Voyage gateway. Returns the reply on a 2xx answer that carries a reply string,
 * otherwise null. Never throws.
 */
export async function delegateToVoyage(
  url: string | undefined,
  payload: VoyageChatPayload,
  fetchImpl: typeof fetch = fetch
): Promise<DelegatedReply | null> {
  if (!url) return null;
  try {
    const response = await fetchImpl(`${url.replace(/\/+$/, '')}/api/voyage/v1/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(VOYAGE_DELEGATION_TIMEOUT_MS)
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { reply?: unknown; kind?: unknown };
    if (typeof data.reply !== 'string') return null;
    return { reply: data.reply, kind: typeof data.kind === 'string' ? data.kind : 'unknown' };
  } catch {
    return null;
  }
}
