#!/usr/bin/env node
/**
 * Google Cloud Vertex AI (asia-south1 Mumbai) zero-training transport adapter
 * for Vantage CommandBuilder.
 *
 * Acquires an OAuth access token from VERTEX_ACCESS_TOKEN or the GCE metadata
 * server, enforces a configurable daily request cap (default 500/day) in
 * /tmp/vantage-vertex-usage.json, and calls the Vertex AI generateContent API
 * with zero data training and regional residency.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';

const USAGE_PATH = '/tmp/vantage-vertex-usage.json';
const TOKEN_CACHE_PATH = '/tmp/vantage-vertex-token.cache';
const PROJECT_CACHE_PATH = '/tmp/vantage-vertex-project.cache';
const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const METADATA_PROJECT_URL =
  'http://metadata.google.internal/computeMetadata/v1/project/project-id';

const ENV_VERTEX_PROJECT = (process.env.VERTEX_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? '').trim();
const VERTEX_LOCATION = (process.env.VERTEX_LOCATION ?? '').trim() || 'global';

async function resolveVertexProject() {
  if (ENV_VERTEX_PROJECT) return ENV_VERTEX_PROJECT;
  try {
    const cached = readFileSync(PROJECT_CACHE_PATH, 'utf8').trim();
    if (cached) return cached;
  } catch { /* discover below */ }
  try {
    const res = await fetch(METADATA_PROJECT_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(1_200)
    });
    if (res.ok) {
      const pid = (await res.text()).trim();
      if (pid) {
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
      writeFileSync(PROJECT_CACHE_PATH, pid + '\n', { mode: 0o600 });
      return pid;
    }
  } catch { /* handled by caller */ }
  return '';
}
const rawCap = Number(process.env.VANTAGE_VERTEX_DAILY_CAP ?? 1500);
const DAILY_CAP = Number.isFinite(rawCap) && rawCap >= 0 ? Math.floor(rawCap) : 1500;

function resolveModels(requestedModel) {
  const envModel = (process.env.VERTEX_MODEL ?? '').trim();
  const composerModel = (process.env.LIFE_OS_COMPOSER_MODEL ?? '').trim();
  const forceEnvModel = process.env.VERTEX_FORCE_MODEL === '1';
  const inputModel =
    typeof requestedModel === 'string' && /^gemini-[\w.-]+$/.test(requestedModel.trim())
      ? requestedModel.trim()
      : '';
  const fallbacks = ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
  if (!forceEnvModel && inputModel && inputModel !== composerModel) {
    return [...new Set([inputModel, envModel, ...fallbacks].filter(Boolean))];
  }
  return [...new Set([envModel, inputModel, ...fallbacks].filter(Boolean))];
}

function checkAndIncrementUsage() {
  const today = new Date().toISOString().slice(0, 10);
  const state = { date: today, count: 0, cap: DAILY_CAP };
  try {
    const prev = JSON.parse(readFileSync(USAGE_PATH, 'utf8'));
    if (prev.date === today) state.count = Number(prev.count ?? 0);
  } catch {
    /* fresh day or unreadable state file */
  }
  if (state.count >= DAILY_CAP) {
    return { allowed: false, state };
  }
  state.count += 1;
  state.cap = DAILY_CAP;
  writeFileSync(USAGE_PATH, JSON.stringify(state) + '\n', { mode: 0o600 });
  return { allowed: true, state };
}

async function acquireAccessToken(forceRefresh = false) {
  const envToken = (process.env.VERTEX_ACCESS_TOKEN ?? '').trim();
  if (envToken) return envToken;
  try {
    const res = await fetch(METADATA_TOKEN_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(1_200)
    });
    if (res.ok) {
      const data = await res.json();
      const token = typeof data?.access_token === 'string' ? data.access_token.trim() : '';
      if (token) return token;
    }
  } catch {
    /* Not on GCE VM; fall back to cached gcloud ADC/CLI token */
  }
  if (!forceRefresh) {
    try {
      const st = statSync(TOKEN_CACHE_PATH);
      if (Date.now() - st.mtimeMs < 40 * 60 * 1000) {
        const cached = readFileSync(TOKEN_CACHE_PATH, 'utf8').trim();
        if (cached) return cached;
      }
    } catch {
      /* refresh below */
    }
  }
  const fresh = execFileSync('gcloud', ['auth', 'print-access-token'], {
    encoding: 'utf8',
    timeout: 8_000
  }).trim();
  if (!fresh) throw new Error('missing_access_token');
  writeFileSync(TOKEN_CACHE_PATH, fresh + '\n', { mode: 0o600 });
  return fresh;
}

function writeResult(result) {
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(0);
}

const raw = readFileSync(0, 'utf8');
let input;
try {
  input = JSON.parse(raw);
} catch {
  writeResult({ ok: false, stage: 'parse', errorType: 'invalid_input' });
}

let accessToken;
try {
  accessToken = await acquireAccessToken();
} catch {
  writeResult({ ok: false, stage: 'auth', errorType: 'missing_access_token' });
}

const VERTEX_PROJECT = await resolveVertexProject();
if (!VERTEX_PROJECT) {
  writeResult({ ok: false, stage: 'config', errorType: 'missing_vertex_project' });
}

const quota = checkAndIncrementUsage();
if (!quota.allowed) {
  writeResult({ ok: false, stage: 'quota', httpStatus: 429, errorType: 'daily_cap_reached' });
}

const messages = Array.isArray(input.messages) ? input.messages : [];
const systemParts = messages
  .filter(m => m && m.role === 'system')
  .map(m => ({ text: String(m.content ?? '') }));
const contents = messages
  .filter(m => m && m.role !== 'system')
  .map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: String(m.content ?? '') }]
  }));

const wantsJson = input.response_format?.type === 'json_object';
const payload = {
  ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
  contents: contents.length ? contents : [{ role: 'user', parts: [{ text: String(input.prompt ?? '') }] }],
  generationConfig: {
    temperature: typeof input.temperature === 'number' && Number.isFinite(input.temperature) ? input.temperature : 0.2,
    maxOutputTokens:
      typeof input.max_tokens === 'number' && Number.isFinite(input.max_tokens) ? input.max_tokens : 8192,
    ...(wantsJson ? { responseMimeType: 'application/json' } : {})
  }
};

const models = resolveModels(input.model);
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

    const apiHost = VERTEX_LOCATION === 'global'
      ? 'https://aiplatform.googleapis.com'
      : `https://${encodeURIComponent(VERTEX_LOCATION)}-aiplatform.googleapis.com`;
    const endpoint =
      `${apiHost}/v1` +
      `/projects/${encodeURIComponent(VERTEX_PROJECT)}` +
      `/locations/${encodeURIComponent(VERTEX_LOCATION)}` +
      `/publishers/google/models/${encodeURIComponent(model)}:generateContent`;

    const isGemini3 = /^gemini-3/i.test(model);
    const isProModel = /pro/i.test(model);
    const thinkingLevel = /flash/i.test(model) ? 'MINIMAL' : 'LOW';
    const reqPayload = isGemini3
      ? {
          ...payload,
          generationConfig: {
            ...payload.generationConfig,
            thinkingConfig: { thinkingLevel }
          }
        }
      : payload;

    let res;
    const hasNextFallback = modelIdx + 1 < models.length;
    const maxAttempts = isProModel ? 1 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const remaining = totalBudgetMs - (Date.now() - startedAt);
      if (remaining < 2_000) break;
      const reserveForFallback = hasNextFallback ? 5_000 : 0;
      const perCallCap = isProModel ? 34_000 : 13_000;
      const timeoutMs = Math.max(2_500, Math.min(perCallCap, remaining - reserveForFallback));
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
        if (attempt + 1 < maxAttempts) continue;
        if (isProModel || hasNextFallback) break;
        throw fetchErr;
      }
      lastStatus = res.status;
      if (res.status === 401 && attempt === 0) {
        try {
          accessToken = await acquireAccessToken(true);
          continue;
        } catch { /* fall through */ }
      }
      if ((res.status === 429 || res.status === 503) && attempt + 1 < maxAttempts && (totalBudgetMs - (Date.now() - startedAt)) > 9_000) {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        continue;
      }
      break;
    }
    if (!res || res.status === 429 || res.status === 503 || res.status === 404) continue;
    if (!res.ok) {
      writeResult({ ok: false, stage: 'upstream', httpStatus: res.status, errorType: 'vertex_http_error' });
    }
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? '';
    const finishReason = String(data?.candidates?.[0]?.finishReason ?? 'stop').toLowerCase();
    writeResult({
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
    });
  }
  writeResult({ ok: false, stage: 'upstream', httpStatus: lastStatus, errorType: 'vertex_http_error' });
} catch {
  writeResult({ ok: false, stage: 'network', errorType: 'vertex_network_error' });
}
