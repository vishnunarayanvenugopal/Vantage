import type { Intent, IntentParser } from './chat-gateway.js';

/**
 * A plug-in reader for the words the gateway does not recognise, backed by a hosted language model over plain
 * `fetch`. It knows mechanics only: send the message and the declared tool names, read back either a tool call
 * or a plain reply. It never invents a tool: a name the agent does not declare becomes a plain reply.
 *
 * Environment (all optional; nothing set means no model and the gateway keeps its deterministic behaviour):
 *   VOYAGE_LLM_MODEL      model id (default below)
 *   VOYAGE_LLM_TIMEOUT_MS request timeout (default 8000)
 *   VERTEX_PROJECT        use the hosted platform with a cloud access token (VERTEX_ACCESS_TOKEN, or the host's metadata server)
 *   GEMINI_API_KEY        use the public key-based endpoint instead
 *
 * Message text is sent to the model and is never stored or logged here.
 */

export const DEFAULT_LLM_MODEL = 'gemini-3-flash-preview';
export const DEFAULT_LLM_TIMEOUT_MS = 8_000;
const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

/** Thrown when the model cannot answer. The gateway turns it into a 503 so a caller can fall back. */
export class LlmUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}

type FetchLike = typeof fetch;

interface Auth {
  endpoint: string;
  headers: Record<string, string>;
}

export interface LlmConfig {
  model: string;
  timeoutMs: number;
  mode: { kind: 'token'; project: string; accessToken?: string } | { kind: 'key'; apiKey: string };
}

/** Reads the configuration, or undefined when no model is configured. */
export function llmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig | undefined {
  const model = env.VOYAGE_LLM_MODEL?.trim() || DEFAULT_LLM_MODEL;
  const timeout = Number(env.VOYAGE_LLM_TIMEOUT_MS);
  const timeoutMs = Number.isInteger(timeout) && timeout >= 500 && timeout <= 30_000 ? timeout : DEFAULT_LLM_TIMEOUT_MS;
  const project = (env.VERTEX_PROJECT ?? '').trim();
  if (project) {
    const accessToken = (env.VERTEX_ACCESS_TOKEN ?? '').trim();
    return { model, timeoutMs, mode: { kind: 'token', project, ...(accessToken ? { accessToken } : {}) } };
  }
  const apiKey = (env.GEMINI_API_KEY ?? '').trim();
  if (apiKey) return { model, timeoutMs, mode: { kind: 'key', apiKey } };
  return undefined;
}

async function metadataToken(fetchImpl: FetchLike): Promise<string> {
  try {
    const res = await fetchImpl(METADATA_TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(1_500) });
    if (res.ok) {
      const data = (await res.json()) as { access_token?: unknown };
      if (typeof data.access_token === 'string' && data.access_token.trim()) return data.access_token.trim();
    }
  } catch {
    // fall through
  }
  throw new LlmUnavailableError('no access token');
}

async function authFor(config: LlmConfig, fetchImpl: FetchLike): Promise<Auth> {
  const model = encodeURIComponent(config.model);
  if (config.mode.kind === 'key') {
    return {
      endpoint: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      headers: { 'x-goog-api-key': config.mode.apiKey }
    };
  }
  const token = config.mode.accessToken ?? (await metadataToken(fetchImpl));
  return {
    endpoint: `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(config.mode.project)}/locations/global/publishers/google/models/${model}:generateContent`,
    headers: { authorization: `Bearer ${token}` }
  };
}

function systemPrompt(toolNames: readonly string[]): string {
  const tools = toolNames.length ? toolNames.join(', ') : '(none)';
  return [
    'You are a concise assistant in a chat. Reply in plain text, a few sentences at most.',
    `Tools you may ask the system to call: ${tools}.`,
    'Answer with one JSON object only: {"tool": string or null, "args": object, "reply": string}.',
    'Set "tool" to one listed tool name only when the message clearly asks for what that tool does, and put its arguments in "args".',
    'Otherwise set "tool" to null and put your answer in "reply". Never invent a tool name. Never claim an action happened.'
  ].join('\n');
}

/** Reads the model's JSON answer into an intent. Anything unreadable, or any unlisted tool, becomes a plain reply or an error. */
export function intentFromModelText(raw: string, toolNames: ReadonlySet<string>): Intent {
  const text = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text ? { kind: 'noop', message: text.slice(0, 2000) } : unavailable();
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return unavailable();
  const { tool, args, reply } = value as { tool?: unknown; args?: unknown; reply?: unknown };
  if (typeof tool === 'string' && toolNames.has(tool)) {
    const safeArgs = typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    return { kind: 'call', tool, args: safeArgs };
  }
  if (typeof reply === 'string' && reply.trim()) return { kind: 'noop', message: reply.trim().slice(0, 2000) };
  return unavailable();
}

function unavailable(): never {
  throw new LlmUnavailableError('unreadable model answer');
}

/** Builds the plug-in parser. Failures throw LlmUnavailableError; nothing is guessed on a failure. */
export function createLlmIntentParser(config: LlmConfig, fetchImpl: FetchLike = fetch): IntentParser {
  return async (text, context) => {
    const toolNames = context?.toolNames ?? new Set<string>();
    try {
      const auth = await authFor(config, fetchImpl);
      const res = await fetchImpl(auth.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth.headers },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt([...toolNames]) }] },
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 512,
            responseMimeType: 'application/json',
            ...(/^gemini-3/i.test(config.model) ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } } : { thinkingConfig: { thinkingBudget: 0 } })
          }
        }),
        signal: AbortSignal.timeout(config.timeoutMs)
      });
      if (!res.ok) throw new LlmUnavailableError(`model answered ${res.status}`);
      const body = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> };
      const answer = (body.candidates?.[0]?.content?.parts ?? []).map(part => (typeof part.text === 'string' ? part.text : '')).join('');
      return intentFromModelText(answer, toolNames);
    } catch (error) {
      if (error instanceof LlmUnavailableError) throw error;
      throw new LlmUnavailableError('model call failed');
    }
  };
}

/** The parser for this environment, or undefined when no model is configured. */
export function llmIntentParserFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: FetchLike = fetch): IntentParser | undefined {
  const config = llmConfigFromEnv(env);
  return config ? createLlmIntentParser(config, fetchImpl) : undefined;
}
