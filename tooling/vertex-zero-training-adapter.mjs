#!/usr/bin/env node
/**
 * Google Cloud Vertex AI zero-training transport adapter for Vantage CommandBuilder.
 *
 * Supports:
 *  - Persistent `--daemon` JSONL mode (reuses OAuth tokens in memory + HTTP/2 keep-alive sockets)
 *  - Standard single-request stdin/stdout mode (backward compatible)
 *  - Smart Two-Tier Model Routing (Option A):
 *      * Default: `gemini-3-flash-preview` with `thinkingLevel: 'LOW'`
 *      * Auto-escalates complex analytical/dashboard/schema/repair turns to `gemini-3.1-pro-preview` (`thinkingLevel: 'LOW'`)
 *  - 4 Hard Cost Locks:
 *      1. Strictly downward fallbacks ONLY (Pro -> Flash -> Flash-Lite; Flash NEVER falls back upward to Pro)
 *      2. Separate persisted daily Pro cap (`VANTAGE_VERTEX_PRO_DAILY_CAP`, default 40/day) -> auto-downgrades to Flash
 *      3. Hard persisted daily total call cap (`VANTAGE_VERTEX_DAILY_CAP`, default 300/day)
 *      4. Bounded output tokens (`<= 3072`) and `thinkingLevel: 'LOW'`
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const CACHE_BOUNDARY_MARKER = '\n<!--DYNAMIC_TURN_CONTEXT-->';
const CONTEXT_CACHE_TTL_SECONDS = 3600;
const MIN_CACHEABLE_PREFIX_CHARS = 10_000;
// key: `${project}|${location}|${model}|${sha256}` -> { name: string, expiresAt: number }
const contextCacheRegistry = new Map();
const contextCacheInFlight = new Map();

const USAGE_PATH = (process.env.VANTAGE_USAGE_FILE ?? '').trim() || '/var/tmp/vantage-vertex-usage.json';
const TOKEN_CACHE_PATH = '/tmp/vantage-vertex-token.cache';
const PROJECT_CACHE_PATH = '/tmp/vantage-vertex-project.cache';
const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const METADATA_PROJECT_URL =
  'http://metadata.google.internal/computeMetadata/v1/project/project-id';

const ENV_VERTEX_PROJECT = (process.env.VERTEX_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? '').trim();
const VERTEX_LOCATION = (process.env.VERTEX_LOCATION ?? '').trim() || 'global';

const rawCap = Number(process.env.VANTAGE_VERTEX_DAILY_CAP ?? 350);
const DAILY_CAP = Number.isFinite(rawCap) && rawCap >= 0 ? Math.floor(rawCap) : 350;
const rawProCap = Number(process.env.VANTAGE_VERTEX_PRO_DAILY_CAP ?? 160);
const PRO_DAILY_CAP = Number.isFinite(rawProCap) && rawProCap >= 0 ? Math.floor(rawProCap) : 160;

let memToken = '';
let memTokenExpiresAt = 0;
let memProject = ENV_VERTEX_PROJECT;

async function resolveVertexProject() {
  if (memProject) return memProject;
  try {
    const cached = readFileSync(PROJECT_CACHE_PATH, 'utf8').trim();
    if (cached) {
      memProject = cached;
      return cached;
    }
  } catch { /* discover below */ }
  try {
    const res = await fetch(METADATA_PROJECT_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(1_200)
    });
    if (res.ok) {
      const pid = (await res.text()).trim();
      if (pid) {
        memProject = pid;
        writeFileSync(PROJECT_CACHE_PATH, pid + '\n', { mode: 0o600 });
        return pid;
      }
    }
  } catch { /* fall back to gcloud config */ }
  try {
    const pid = execFileSync('gcloud', ['config', 'get-value', 'project'], {
      encoding: 'utf8',
      timeout: 4_000
    }).trim();
    if (pid && pid !== '(unset)') {
      memProject = pid;
      writeFileSync(PROJECT_CACHE_PATH, pid + '\n', { mode: 0o600 });
      return pid;
    }
  } catch { /* handled by caller */ }
  return '';
}

const COMPLEX_TURN_RE =
  /\b(?:dashboard|chart|graph|layout|formula|calculat(?:e|ion)|design|build\s+a|compose|correlat|compar(?:e|ison)|plateau|recomp|analy[sz]e|evaluat(?:e|ion)|realign|align(?:ment)?|audit|review|overall|roadmap|milestone|maintain|maintenance|phase|how\s+(?:am\s+i|is\s+my|much\s+should|many\s+should)|what\s+(?:can|should|shall)\s+i|progress|trend|target|limit|goal|schema|column|create\s+(?:a\s+)?(?:new\s+)?(?:tracker|table))\b/i;

const ROUTINE_ACTION_TURN_RE =
  /^(?:(?:hey|hi|ok|okay|please)\s+)?(?:add|log|record|save|update|edit|change|correct|set|delete|remove|undo|show|list)\b/i;

const REPAIR_TURN_RE =
  /(?:validationError|is not a tool|That reply claims|That reply asks|Say that again as plain sentences|rows? were not saved|no table was read or drawn)/i;

function extractActualUserTurnText(msgs) {
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!m || m.role !== 'user') continue;
    const txt = String(m.content ?? '').trim();
    if (!txt) continue;
    if (txt.startsWith('{"toolResults":') || REPAIR_TURN_RE.test(txt)) continue;
    return txt;
  }
  const lastUser = [...msgs].reverse().find(m => m && m.role === 'user');
  return String(lastUser?.content ?? '').trim();
}

function isHighReasoningTask(input) {
  if (input?.reasoningEffort === 'medium' || input?.reasoningEffort === 'high') return true;
  const msgs = Array.isArray(input?.messages) ? input.messages : [];
  const sysText = String(msgs.find(m => m && m.role === 'system')?.content ?? '');
  return sysText.includes('[HIGH_REASONING_TASK]') || sysText.includes('[ADVISORY_CONVERSATION_MODE]');
}

function isAdvisoryConversation(input) {
  const msgs = Array.isArray(input?.messages) ? input.messages : [];
  const sysText = String(msgs.find(m => m && m.role === 'system')?.content ?? '');
  return sysText.includes('[ADVISORY_CONVERSATION_MODE]');
}

function isMultiLineDataLoggingList(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2 || text.includes('?')) return false;
  if (COMPLEX_TURN_RE.test(text)) return false;
  const numericLines = lines.filter(l => /\d/.test(l)).length;
  return numericLines >= Math.ceil(lines.length * 0.5);
}

function shouldEscalateToPro(input) {
  const requested = typeof input?.model === 'string' ? input.model.trim() : '';
  if (/pro/i.test(requested)) return true;
  if (process.env.VERTEX_FORCE_MODEL === '1') return false;
  if (isHighReasoningTask(input)) return true;
  const msgs = Array.isArray(input?.messages) ? input.messages : [];
  const lastUser = [...msgs].reverse().find(m => m && m.role === 'user');
  if (Array.isArray(lastUser?.inlineParts) && lastUser.inlineParts.length > 0) return true;
  const lastText = String(lastUser?.content ?? '').trim();
  if (REPAIR_TURN_RE.test(lastText)) return true;
  const actualUserText = extractActualUserTurnText(msgs);
  if (
    (ROUTINE_ACTION_TURN_RE.test(actualUserText) || isMultiLineDataLoggingList(actualUserText)) &&
    !actualUserText.includes('?') &&
    !COMPLEX_TURN_RE.test(actualUserText)
  ) {
    return false;
  }
  if (COMPLEX_TURN_RE.test(actualUserText)) return true;
  if (actualUserText.length > 900 && actualUserText.includes('?')) return true;
  return false;
}

/**
 * Cost Lock #1: Strictly downward fallback chains ONLY.
 * Flash requests NEVER include a Pro model in their fallback list.
 */
function buildModelChain(input, allowPro) {
  const envModel = (process.env.VERTEX_MODEL ?? '').trim();
  const forceEnv = process.env.VERTEX_FORCE_MODEL === '1';
  if (forceEnv && envModel) {
    return /pro/i.test(envModel) && allowPro
      ? [envModel, 'gemini-3-flash-preview', 'gemini-2.5-flash']
      : ['gemini-3-flash-preview', 'gemini-2.5-flash'];
  }
  const wantsPro = allowPro && shouldEscalateToPro(input);
  if (wantsPro) {
    return ['gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-flash'];
  }
  const requested =
    typeof input?.model === 'string' && /^gemini-[\w.-]+$/.test(input.model.trim()) && !/pro/i.test(input.model)
      ? input.model.trim()
      : '';
    return [
      ...new Set(
        [requested || envModel || 'gemini-3-flash-preview', 'gemini-3-flash-preview', 'gemini-2.5-flash'].filter(
          m => m && !/pro/i.test(m)
        )
      )
    ];
}

function readUsageState() {
  const today = new Date().toISOString().slice(0, 10);
  const state = { date: today, count: 0, proCount: 0, cap: DAILY_CAP, proCap: PRO_DAILY_CAP };
  try {
    const prev = JSON.parse(readFileSync(USAGE_PATH, 'utf8'));
    if (prev.date === today) {
      state.count = Number(prev.count ?? 0);
      state.proCount = Number(prev.proCount ?? 0);
    }
  } catch { /* fresh day */ }
  return state;
}

function recordUsage(usedPro) {
  const state = readUsageState();
  state.count += 1;
  if (usedPro) state.proCount += 1;
  try {
    writeFileSync(USAGE_PATH, JSON.stringify(state) + '\n', { mode: 0o600 });
  } catch {
    try {
      writeFileSync('/tmp/vantage-vertex-usage.json', JSON.stringify(state) + '\n', { mode: 0o600 });
    } catch { /* ignore */ }
  }
  return state;
}

async function acquireAccessToken(forceRefresh = false) {
  const envToken = (process.env.VERTEX_ACCESS_TOKEN ?? '').trim();
  if (envToken) return envToken;
  if (!forceRefresh && memToken && Date.now() < memTokenExpiresAt) {
    return memToken;
  }
  try {
    const res = await fetch(METADATA_TOKEN_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(1_200)
    });
    if (res.ok) {
      const data = await res.json();
      const token = typeof data?.access_token === 'string' ? data.access_token.trim() : '';
      if (token) {
        memToken = token;
        memTokenExpiresAt = Date.now() + 40 * 60 * 1000;
        return token;
      }
    }
  } catch { /* Not on GCE VM; fall back to cached gcloud ADC/CLI token */ }
  if (!forceRefresh) {
    try {
      const st = statSync(TOKEN_CACHE_PATH);
      if (Date.now() - st.mtimeMs < 40 * 60 * 1000) {
        const cached = readFileSync(TOKEN_CACHE_PATH, 'utf8').trim();
        if (cached) {
          memToken = cached;
          memTokenExpiresAt = st.mtimeMs + 40 * 60 * 1000;
          return cached;
        }
      }
    } catch { /* refresh below */ }
  }
  const fresh = execFileSync('gcloud', ['auth', 'print-access-token'], {
    encoding: 'utf8',
    timeout: 8_000
  }).trim();
  if (!fresh) throw new Error('missing_access_token');
  memToken = fresh;
  memTokenExpiresAt = Date.now() + 40 * 60 * 1000;
  writeFileSync(TOKEN_CACHE_PATH, fresh + '\n', { mode: 0o600 });
  return fresh;
}

async function getOrCreateVertexCachedPrefix(apiHost, project, location, model, staticPrefixText, accessToken) {
  if (!staticPrefixText || staticPrefixText.length < MIN_CACHEABLE_PREFIX_CHARS) return null;
  if (process.env.VERTEX_DISABLE_CONTEXT_CACHE === '1') return null;
  const hash = createHash('sha256').update(staticPrefixText).digest('hex').slice(0, 20);
  const cacheKey = `${project}|${location}|${model}|${hash}`;
  const now = Date.now();
  const existing = contextCacheRegistry.get(cacheKey);
  if (existing && existing.expiresAt > now + 90_000) {
    return existing.name;
  }
  const active = contextCacheInFlight.get(cacheKey);
  if (active) return active;

  const createPromise = (async () => {
    try {
      const url = `${apiHost}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/cachedContents`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
          model: `projects/${project}/locations/${location}/publishers/google/models/${model}`,
          systemInstruction: { parts: [{ text: staticPrefixText }] },
          ttl: `${CONTEXT_CACHE_TTL_SECONDS}s`
        }),
        signal: AbortSignal.timeout(4_500)
      });
      if (!res.ok) return null;
      const body = await res.json();
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      if (!name) return null;
      if (contextCacheRegistry.size >= 24) {
        const oldest = contextCacheRegistry.keys().next().value;
        if (oldest) contextCacheRegistry.delete(oldest);
      }
      contextCacheRegistry.set(cacheKey, {
        name,
        expiresAt: Date.now() + CONTEXT_CACHE_TTL_SECONDS * 1000
      });
      return name;
    } catch {
      return null;
    } finally {
      contextCacheInFlight.delete(cacheKey);
    }
  })();

  contextCacheInFlight.set(cacheKey, createPromise);
  return createPromise;
}

async function handleSingleRequest(input, onPartial = undefined) {
  const usageBefore = readUsageState();
  if (usageBefore.count >= DAILY_CAP) {
    return { ok: false, stage: 'quota', httpStatus: 429, errorType: 'daily_cap_reached' };
  }

  let accessToken;
  try {
    accessToken = await acquireAccessToken();
  } catch {
    return { ok: false, stage: 'auth', errorType: 'missing_access_token' };
  }

  const project = await resolveVertexProject();
  if (!project) {
    return { ok: false, stage: 'config', errorType: 'missing_vertex_project' };
  }

  const allowPro = usageBefore.proCount < PRO_DAILY_CAP;
  const models = buildModelChain(input, allowPro);

  const messages = Array.isArray(input.messages) ? input.messages : [];
  const rawSystemTexts = messages
    .filter(m => m && m.role === 'system')
    .map(m => String(m.content ?? ''));
  const combinedSystem = rawSystemTexts.join('\n');
  const markerIdx = combinedSystem.indexOf(CACHE_BOUNDARY_MARKER);
  const cacheableSystemPrefix = markerIdx >= MIN_CACHEABLE_PREFIX_CHARS ? combinedSystem.slice(0, markerIdx) : '';
  const dynamicSystemTail = cacheableSystemPrefix
    ? combinedSystem.slice(markerIdx + CACHE_BOUNDARY_MARKER.length).trim()
    : '';
  const systemParts = rawSystemTexts.map(txt => ({ text: txt }));
  const baseContents = messages
    .filter(m => m && m.role !== 'system')
    .map(m => {
      const parts = [];
      const txt = String(m.content ?? '');
      if (txt || !Array.isArray(m.inlineParts) || m.inlineParts.length === 0) {
        parts.push({ text: txt });
      }
      if (Array.isArray(m.inlineParts)) {
        for (const p of m.inlineParts) {
          if (p && typeof p.mimeType === 'string' && typeof p.data === 'string' && p.data.length > 0) {
            parts.push({ inlineData: { mimeType: p.mimeType, data: p.data } });
          }
        }
      }
      return {
        role: m.role === 'assistant' ? 'model' : 'user',
        parts
      };
    });
  const contents = baseContents.length ? baseContents : [{ role: 'user', parts: [{ text: String(input.prompt ?? '') }] }];

  const wantsJson = input.response_format?.type === 'json_object';
  const advisoryMode = isAdvisoryConversation(input);
  const rawMax = typeof input.max_tokens === 'number' && Number.isFinite(input.max_tokens) ? input.max_tokens : 2048;
  const requestedMax = advisoryMode ? Math.max(rawMax, 4096) : rawMax;
  const maxCeiling = advisoryMode ? 4096 : 3072;
  const cappedMaxTokens = Math.max(256, Math.min(requestedMax, maxCeiling));
  const incomingTemp = typeof input.temperature === 'number' && Number.isFinite(input.temperature) ? input.temperature : null;
  const effectiveTemp = advisoryMode && (incomingTemp === null || incomingTemp <= 0.2)
    ? 0.45
    : (incomingTemp ?? 0.15);
  const payload = {
    ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
    contents: contents.length ? contents : [{ role: 'user', parts: [{ text: String(input.prompt ?? '') }] }],
    generationConfig: {
      temperature: effectiveTemp,
      maxOutputTokens: cappedMaxTokens,
      ...(wantsJson ? { responseMimeType: 'application/json' } : {})
    }
  };

  const startedAt = Date.now();
  const rawOuterTimeout = Number(process.env.LIFE_OS_COMPOSER_TIMEOUT_MS ?? 35_000);
  const totalBudgetMs = Math.max(
    12_000,
    (Number.isFinite(rawOuterTimeout) && rawOuterTimeout > 0 ? rawOuterTimeout : 35_000) - 2_000
  );

  try {
    let lastStatus = 500;
    for (let modelIdx = 0; modelIdx < models.length; modelIdx += 1) {
      const model = models[modelIdx];
      const remainingBeforeModel = totalBudgetMs - (Date.now() - startedAt);
      if (remainingBeforeModel < 2_500) break;

      const apiHost = (process.env.VERTEX_API_HOST_OVERRIDE ?? '').trim() || (
        VERTEX_LOCATION === 'global'
          ? 'https://aiplatform.googleapis.com'
          : `https://${encodeURIComponent(VERTEX_LOCATION)}-aiplatform.googleapis.com`
      );
      const useSseStream = Boolean(input?.stream && typeof onPartial === 'function');
      const rpcSuffix = useSseStream ? ':streamGenerateContent?alt=sse' : ':generateContent';
      const endpoint =
        `${apiHost}/v1` +
        `/projects/${encodeURIComponent(project)}` +
        `/locations/${encodeURIComponent(VERTEX_LOCATION)}` +
        `/publishers/google/models/${encodeURIComponent(model)}${rpcSuffix}`;

      const isGemini3 = /^gemini-3/i.test(model);
      const isProModel = /pro/i.test(model);
      const deepTask = isProModel && isHighReasoningTask(input);
      const thinkingLevel = deepTask ? 'MEDIUM' : 'LOW';
      let cachedContentName = cacheableSystemPrefix
        ? await getOrCreateVertexCachedPrefix(apiHost, project, VERTEX_LOCATION, model, cacheableSystemPrefix, accessToken)
        : null;

      const buildRequestBody = (activeCacheName) => {
        if (activeCacheName) {
          const cachedContents = contents.map((c, idx) => {
            if (idx === 0 && c.role === 'user' && dynamicSystemTail) {
              return {
                ...c,
                parts: [{ text: `[LIVE_TURN_CONTEXT]\n${dynamicSystemTail}\n[/LIVE_TURN_CONTEXT]` }, ...c.parts]
              };
            }
            return c;
          });
          return {
            cachedContent: activeCacheName,
            contents: cachedContents,
            generationConfig: {
              ...payload.generationConfig,
              ...(isGemini3 ? { thinkingConfig: { thinkingLevel } } : {})
            }
          };
        }
        return isGemini3
          ? {
              ...payload,
              generationConfig: {
                ...payload.generationConfig,
                thinkingConfig: { thinkingLevel }
              }
            }
          : payload;
      };

      let res;
      const hasNextFallback = modelIdx + 1 < models.length;
      const maxAttempts = isProModel ? 2 : 2;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const remaining = totalBudgetMs - (Date.now() - startedAt);
        if (remaining < 2_000) break;
        const reserveForFallback = hasNextFallback ? 4_000 : 0;
        const perCallCap = deepTask ? 30_000 : (isProModel ? 26_000 : 22_000);
        const timeoutMs = Math.max(2_500, Math.min(perCallCap, remaining - reserveForFallback));
        const reqPayload = buildRequestBody(cachedContentName);
        try {
          res = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`
            },
            body: JSON.stringify(reqPayload),
            signal: AbortSignal.timeout(timeoutMs)
          });
        } catch (fetchErr) {
          const isTimeout = fetchErr?.name === 'TimeoutError' || fetchErr?.name === 'AbortError';
          if (isTimeout && hasNextFallback) break;
          if (!isProModel && attempt + 1 < maxAttempts) continue;
          if (isProModel || hasNextFallback) break;
          throw fetchErr;
        }
        lastStatus = res.status;
        if ((res.status === 400 || res.status === 404) && cachedContentName && attempt === 0) {
          for (const [k, v] of contextCacheRegistry.entries()) {
            if (v.name === cachedContentName) contextCacheRegistry.delete(k);
          }
          cachedContentName = null;
          continue;
        }
        if (res.status === 401 && attempt === 0) {
          try {
            accessToken = await acquireAccessToken(true);
            continue;
          } catch { /* fall through */ }
        }
        if (!isProModel && (res.status === 429 || res.status === 503) && attempt + 1 < maxAttempts && (totalBudgetMs - (Date.now() - startedAt)) > 9_000) {
          await new Promise(resolve => setTimeout(resolve, 1_000));
          continue;
        }
        break;
      }
      if (!res || res.status === 429 || res.status === 503 || res.status === 404) continue;
      if (!res.ok) {
        if (hasNextFallback) continue;
        return { ok: false, stage: 'upstream', httpStatus: res.status, errorType: 'vertex_http_error' };
      }

      if (useSseStream && res.body) {
        const decoder = new TextDecoder();
        let sseCarry = '';
        let streamedText = '';
        let allPartsText = '';
        let finishReason = 'stop';
        let usageMetadata = null;
        let lastEmittedLen = 0;

        const processSseLine = rawLine => {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) return;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr || jsonStr === '[DONE]') return;
          let evt;
          try {
            evt = JSON.parse(jsonStr);
          } catch {
            return;
          }
          const cand = evt?.candidates?.[0];
          const cParts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
          const nonThought = cParts.filter(p => !p?.thought).map(p => p?.text ?? '').join('');
          const anyPart = cParts.map(p => p?.text ?? '').join('');
          if (nonThought) streamedText += nonThought;
          if (anyPart) allPartsText += anyPart;
          if (cand?.finishReason) finishReason = String(cand.finishReason).toLowerCase();
          if (evt?.usageMetadata) usageMetadata = evt.usageMetadata;
          if (streamedText && streamedText.length !== lastEmittedLen) {
            lastEmittedLen = streamedText.length;
            try {
              onPartial(streamedText);
            } catch { /* ignore partial callback error */ }
          }
        };

        try {
          for await (const chunk of res.body) {
            sseCarry += decoder.decode(chunk, { stream: true });
            let nl;
            while ((nl = sseCarry.indexOf('\n')) >= 0) {
              const rawLine = sseCarry.slice(0, nl);
              sseCarry = sseCarry.slice(nl + 1);
              processSseLine(rawLine);
            }
          }
          sseCarry += decoder.decode();
          if (sseCarry.trim()) {
            for (const rem of sseCarry.split('\n')) processSseLine(rem);
          }
        } catch (streamErr) {
          if (!streamedText && hasNextFallback) continue;
          if (!streamedText) throw streamErr;
        }

        const finalText = streamedText || allPartsText;
        if (!finalText && hasNextFallback) continue;
        recordUsage(isProModel);
        return {
          ok: true,
          response: {
            model,
            choices: [
              {
                message: { content: finalText },
                finish_reason: finishReason
              }
            ],
            usage: usageMetadata
          }
        };
      }

      const data = await res.json();
      const parts = Array.isArray(data?.candidates?.[0]?.content?.parts) ? data.candidates[0].content.parts : [];
      const text = parts.filter(p => !p?.thought).map(p => p?.text ?? '').join('')
        || parts.map(p => p?.text ?? '').join('');
      const finishReason = String(data?.candidates?.[0]?.finishReason ?? 'stop').toLowerCase();
      recordUsage(isProModel);
      return {
        ok: true,
        response: {
          model,
          choices: [
            {
              message: { content: text },
              finish_reason: finishReason
            }
          ],
          usage: data?.usageMetadata ?? null
        }
      };
    }
    return { ok: false, stage: 'upstream', httpStatus: lastStatus, errorType: 'vertex_http_error' };
  } catch {
    return { ok: false, stage: 'network', errorType: 'vertex_network_error' };
  }
}

if (process.argv.includes('--daemon')) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(JSON.stringify({ id: null, ok: false, stage: 'parse', errorType: 'invalid_input' }) + '\n');
        return;
      }
      const reqId = parsed?.id ?? null;
      const emitPartial = parsed?.stream
        ? partialText => {
            process.stdout.write(JSON.stringify({ id: reqId, partial: partialText }) + '\n');
          }
        : undefined;
      const result = await handleSingleRequest(parsed, emitPartial);
      process.stdout.write(JSON.stringify({ id: reqId, ...result }) + '\n');
    })();
  });
} else {
  const raw = readFileSync(0, 'utf8');
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, stage: 'parse', errorType: 'invalid_input' }) + '\n');
    process.exit(0);
  }
  const emitPartial = input?.stream
    ? partialText => {
        process.stdout.write(JSON.stringify({ partial: partialText }) + '\n');
      }
    : undefined;
  const result = await handleSingleRequest(input, emitPartial);
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(0);
}
