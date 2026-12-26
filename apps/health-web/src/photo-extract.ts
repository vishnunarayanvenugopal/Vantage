import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acquireGoogleCloudAccessToken, resolveGcpProjectId } from './cloud-speech.js';

/**
 * Multimodal photo-to-table extractor using keyless Vertex AI Gemini Vision
 * (with optional local API-key fallback).
 * Code knows table/field shapes; stored data knows subjects.
 */

const MAX_BASE64_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const VERTEX_MODELS = ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.0-flash'] as const;
const API_KEY_FALLBACK_MODELS = [
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite-preview',
  'gemini-flash-latest'
] as const;

export type PhotoTableSchemaHint = {
  name: string;
  fields: ReadonlyArray<{
    name: string;
    label: string;
    type: string;
    unit?: string | undefined;
  }>;
};

const GENERIC_PHOTO_PROMPT =
  'Read the items, quantities, units, labels, digital 7-segment LCD meter screens, stacked display readings, or tabular rows visible in this image and return JSON ' +
  '{"matchedTable": string | null, "summary": string, "structuredValues": Record<string, number | string> | null, "structuredRows": Array<Record<string, number | string>> | null}. ' +
  'If one of the user tables listed below fits what is shown, set matchedTable to that exact table name, populate structuredValues using the exact field keys of that table (or structuredRows if multiple rows are visible), ' +
  'and format summary as "Log in <matchedTable>: <concise values with units>". ' +
  'For digital LCD monitors with stacked numeric readings, map top-to-bottom readings to the matching numeric fields by label and unit. ' +
  'Otherwise set matchedTable to null, structuredValues to null, structuredRows to null, and format summary as one concise plain-text logging line. Never invent unseen numbers.';

const SUPPORTED_MIME_PATTERN = /^image\/(jpeg|jpg|png|webp|gif|heic|heif)$/i;
const DATA_URL_PREFIX_PATTERN = /^data:image\/[a-z0-9.+-]+;base64,/i;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function tryLoadGeminiApiKey(): string {
  const candidates = [
    '/etc/vantage/gemini-api-key',
    join(homedir(), '.life-os', 'gemini-api-key')
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const key = readFileSync(filePath, 'utf8').trim();
      if (key) return key;
    } catch {
      // Skip unreadable candidate path.
    }
  }
  return '';
}

function normalizeImageInput(imageBase64: string, mimeType: string): { data: string; mimeType: string } {
  if (typeof imageBase64 !== 'string') {
    throw new Error('Image data is required.');
  }
  if (Buffer.byteLength(imageBase64, 'utf8') > MAX_BASE64_BYTES) {
    throw new Error('Image payload exceeds the 4 MB limit.');
  }
  const cleanMime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
  if (!SUPPORTED_MIME_PATTERN.test(cleanMime)) {
    throw new Error('Unsupported image format.');
  }
  const normalizedMime = cleanMime === 'image/jpg' ? 'image/jpeg' : cleanMime;
  const stripped = imageBase64.replace(DATA_URL_PREFIX_PATTERN, '').replace(/\s+/g, '');
  if (!stripped) {
    throw new Error('Image data is empty.');
  }
  if (stripped.length > MAX_BASE64_BYTES) {
    throw new Error('Image payload exceeds the 4 MB limit.');
  }
  if (!BASE64_PATTERN.test(stripped)) {
    throw new Error('Image data must be valid base64.');
  }
  return { data: stripped, mimeType: normalizedMime };
}

function buildSchemaAwarePrompt(hint?: string, tables?: ReadonlyArray<PhotoTableSchemaHint>): string {
  const lines: string[] = [GENERIC_PHOTO_PROMPT];
  if (tables && tables.length > 0) {
    const compactTables = tables.slice(0, 20).map(t => {
      const cols = t.fields
        .slice(0, 12)
        .map(f => `${f.name}="${f.label}" (${f.type}${f.unit ? `, ${f.unit}` : ''})`)
        .join(', ');
      return `- ${t.name}: ${cols}`;
    });
    lines.push(`User tables:\n${compactTables.join('\n')}`);
  }
  if (typeof hint === 'string' && hint.trim()) {
    lines.push(`Context: ${hint.trim().replace(/\s+/g, ' ').slice(0, 200)}`);
  }
  return lines.join('\n\n');
}

function sanitizeStructuredRecord(raw: unknown): Record<string, number | string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, number | string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v;
    } else if (typeof v === 'string' && v.trim()) {
      const trimmed = v.trim();
      const asNum = Number(trimmed);
      out[key] = /^-?\d+(?:\.\d+)?$/.test(trimmed) && Number.isFinite(asNum) ? asNum : trimmed;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export type ExtractedPhotoNote = {
  summary: string;
  matchedTable?: string | null;
  structuredValues?: Record<string, number | string> | null;
  structuredRows?: Array<Record<string, number | string>> | null;
};

function parseVisionResponseText(
  rawText: string,
  knownTableNames: Set<string>
): ExtractedPhotoNote | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const cleanedJson = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(cleanedJson) as {
      summary?: unknown;
      matchedTable?: unknown;
      structuredValues?: unknown;
      structuredRows?: unknown;
    };
    const summary = typeof parsed.summary === 'string' ? parsed.summary.replace(/\s+/g, ' ').trim() : '';
    const rawTable = typeof parsed.matchedTable === 'string' ? parsed.matchedTable.trim() : '';
    const matchedTable = rawTable && (knownTableNames.size === 0 || knownTableNames.has(rawTable)) ? rawTable : null;
    const structuredValues = matchedTable ? sanitizeStructuredRecord(parsed.structuredValues) : null;
    const structuredRows =
      matchedTable && Array.isArray(parsed.structuredRows)
        ? parsed.structuredRows
            .map(item => sanitizeStructuredRecord(item))
            .filter((item): item is Record<string, number | string> => item !== null)
            .slice(0, 30)
        : null;
    if (summary) {
      return {
        summary,
        matchedTable,
        structuredValues,
        structuredRows: structuredRows && structuredRows.length > 0 ? structuredRows : null
      };
    }
  } catch {
    // Fall back to plain text response if model returned non-JSON text.
  }
  const plain = trimmed.replace(/\s+/g, ' ').trim();
  return plain ? { summary: plain, matchedTable: null, structuredValues: null, structuredRows: null } : null;
}

export async function extractPhotoNote(
  imageBase64: string,
  mimeType: string,
  hint?: string,
  tables?: ReadonlyArray<PhotoTableSchemaHint>
): Promise<ExtractedPhotoNote> {
  const { data, mimeType: normalizedMime } = normalizeImageInput(imageBase64, mimeType);
  const prompt = buildSchemaAwarePrompt(hint, tables);
  const knownTableNames = new Set((tables ?? []).map(t => t.name));

  // 1. Keyless Vertex AI Vision (primary in production & gcloud environments)
  try {
    let token = await acquireGoogleCloudAccessToken(false);
    const projectId = resolveGcpProjectId();
    for (const model of VERTEX_MODELS) {
      const endpoint =
        `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
        `/locations/global/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
      const isGemini3 = /^gemini-3/i.test(model);
      const bodyPayload = JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              { inlineData: { mimeType: normalizedMime, data } }
            ]
          }
        ],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 320,
          responseMimeType: 'application/json',
          ...(isGemini3 ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } } : {})
        }
      });

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: bodyPayload,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (res.status === 401 && attempt === 0) {
          token = await acquireGoogleCloudAccessToken(true);
          continue;
        }
        if (!res.ok) break;
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const raw =
          json.candidates?.[0]?.content?.parts
            ?.map(p => (typeof p.text === 'string' ? p.text : ''))
            .join(' ') ?? '';
        const parsed = parseVisionResponseText(raw, knownTableNames);
        if (parsed) return parsed;
        break;
      }
    }
  } catch {
    // Fall through to optional local API-key fallback if Vertex credentials are absent.
  }

  // 2. Fallback: local Gemini API key if configured
  const apiKey = tryLoadGeminiApiKey();
  if (!apiKey) {
    throw new Error('Photo extraction service is not configured.');
  }

  const fallbackPayload = JSON.stringify({
    contents: [
      {
        role: 'user',
        parts: [
          { text: prompt },
          { inlineData: { mimeType: normalizedMime, data } }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 256
    }
  });

  let lastStatus = 502;
  for (const model of API_KEY_FALLBACK_MODELS) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: fallbackPayload,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch {
      lastStatus = 504;
      continue;
    }

    lastStatus = res.status;
    if (res.status === 404 || res.status === 429 || res.status >= 500) {
      continue;
    }
    if (!res.ok) {
      throw new Error(`Photo extraction request failed (${res.status}).`);
    }

    const body = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const raw =
      body.candidates?.[0]?.content?.parts
        ?.map(part => (typeof part.text === 'string' ? part.text : ''))
        .join(' ') ?? '';
    const parsed = parseVisionResponseText(raw, knownTableNames);
    if (parsed) return parsed;
  }

  throw new Error(`Photo extraction unavailable (${lastStatus}).`);
}

/**
 * Sends one instruction plus up to a few inline images to the multimodal model and returns its JSON text.
 * Used for scanned pages and image reports. Keyless Vertex first, then the optional local API key.
 */
export async function generateTextWithImages(
  prompt: string,
  images: ReadonlyArray<{ mimeType: string; data: string }>
): Promise<string> {
  if (images.length === 0) throw new Error('No images to read.');
  const parts = [
    { text: prompt },
    ...images.map(image => ({ inlineData: { mimeType: image.mimeType, data: image.data } }))
  ];
  const readText = (json: { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }) =>
    json.candidates?.[0]?.content?.parts?.map(p => (typeof p.text === 'string' ? p.text : '')).join(' ') ?? '';
  const timeout = 90_000;

  try {
    let token = await acquireGoogleCloudAccessToken(false);
    const projectId = resolveGcpProjectId();
    for (const model of VERTEX_MODELS) {
      const endpoint =
        `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
        `/locations/global/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
      const isGemini3 = /^gemini-3/i.test(model);
      const payload = JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json',
          ...(isGemini3 ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } } : {})
        }
      });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
          body: payload,
          signal: AbortSignal.timeout(timeout)
        });
        if (res.status === 401 && attempt === 0) {
          token = await acquireGoogleCloudAccessToken(true);
          continue;
        }
        if (!res.ok) break;
        const text = readText((await res.json()) as Parameters<typeof readText>[0]);
        if (text.trim()) return text;
        break;
      }
    }
  } catch {
    // Fall through to the optional API key.
  }

  const apiKey = tryLoadGeminiApiKey();
  if (!apiKey) throw new Error('Scan reading service is not configured.');
  const payload = JSON.stringify({
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature: 0.1, maxOutputTokens: 8192 }
  });
  for (const model of API_KEY_FALLBACK_MODELS) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: payload,
        signal: AbortSignal.timeout(timeout)
      });
      if (!res.ok) continue;
      const text = readText((await res.json()) as Parameters<typeof readText>[0]);
      if (text.trim()) return text;
    } catch {
      continue;
    }
  }
  throw new Error('Scan reading is unavailable right now.');
}
