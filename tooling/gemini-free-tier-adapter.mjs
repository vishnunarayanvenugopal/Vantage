#!/usr/bin/env node
/**
 * Provider-neutral Gemini Free Tier transport adapter for Vantage CommandBuilder.
 * Reads API key from /etc/vantage/gemini-api-key (or ~/.life-os/gemini-api-key),
 * enforces a hard daily request cap (default 200/day) in /tmp/vantage-gemini-usage.json,
 * and calls the Google AI Studio Gemini API (gemini-2.5-flash).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const USAGE_PATH = '/tmp/vantage-gemini-usage.json';
const DAILY_CAP = Number(process.env.VANTAGE_GEMINI_DAILY_CAP ?? 200);
const MODELS = [
  process.env.VANTAGE_GEMINI_MODEL,
  'gemini-flash-latest',
  'gemini-flash-lite-latest'
].filter(Boolean);

function loadApiKey() {
  for (const path of ['/etc/vantage/gemini-api-key', join(homedir(), '.life-os', 'gemini-api-key')]) {
    if (existsSync(path)) {
      const key = readFileSync(path, 'utf8').trim();
      if (key) return key;
    }
  }
  return '';
}

function checkAndIncrementUsage() {
  const today = new Date().toISOString().slice(0, 10);
  let state = { date: today, count: 0, cap: DAILY_CAP };
  try {
    const prev = JSON.parse(readFileSync(USAGE_PATH, 'utf8'));
    if (prev.date === today) state.count = Number(prev.count ?? 0);
  } catch { /* fresh day */ }
  if (state.count >= DAILY_CAP) {
    return { allowed: false, state };
  }
  state.count += 1;
  state.cap = DAILY_CAP;
  writeFileSync(USAGE_PATH, JSON.stringify(state) + '\n', { mode: 0o600 });
  return { allowed: true, state };
}

const raw = readFileSync(0, 'utf8');
let input;
try {
  input = JSON.parse(raw);
} catch {
  process.stdout.write(JSON.stringify({ ok: false, stage: 'parse', errorType: 'invalid_input' }) + '\n');
  process.exit(0);
}

const apiKey = loadApiKey();
if (!apiKey) {
  process.stdout.write(JSON.stringify({ ok: false, stage: 'config', errorType: 'missing_api_key' }) + '\n');
  process.exit(0);
}

const quota = checkAndIncrementUsage();
if (!quota.allowed) {
  process.stdout.write(JSON.stringify({ ok: false, stage: 'quota', httpStatus: 429, errorType: 'daily_cap_reached' }) + '\n');
  process.exit(0);
}

const messages = Array.isArray(input.messages) ? input.messages : [];
const systemParts = messages.filter(m => m.role === 'system').map(m => ({ text: String(m.content ?? '') }));
const contents = messages
  .filter(m => m.role !== 'system')
  .map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: String(m.content ?? '') }]
  }));

const wantsJson = input.response_format?.type === 'json_object';
const payload = {
  ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
  contents: contents.length ? contents : [{ role: 'user', parts: [{ text: String(input.prompt ?? '') }] }],
  generationConfig: {
    temperature: 0.2,
    maxOutputTokens: 8192,
    ...(wantsJson ? { responseMimeType: 'application/json' } : {})
  }
};

try {
  let lastStatus = 500;
  for (const model of MODELS) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    lastStatus = res.status;
    if (res.status === 503 || res.status === 404) continue;
    if (!res.ok) {
      process.stdout.write(JSON.stringify({ ok: false, stage: 'upstream', httpStatus: res.status, errorType: 'gemini_http_error' }) + '\n');
      process.exit(0);
    }
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? '';
    const finishReason = String(data?.candidates?.[0]?.finishReason ?? 'stop').toLowerCase();
    process.stdout.write(JSON.stringify({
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
    }) + '\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ ok: false, stage: 'upstream', httpStatus: lastStatus, errorType: 'gemini_http_error' }) + '\n');
} catch {
  process.stdout.write(JSON.stringify({ ok: false, stage: 'network', errorType: 'gemini_network_error' }) + '\n');
}
