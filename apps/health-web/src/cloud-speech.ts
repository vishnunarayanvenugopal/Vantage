import { execFile } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

/**
 * Keyless Google Cloud Studio Speech (Chirp 3 HD / Neural2 TTS) and
 * Vertex AI Gemini Multimodal Audio Transcription.
 * Code knows audio formats and transport; stored data knows subjects.
 */

const execFileAsync = promisify(execFile);

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const TOKEN_CACHE_PATH = '/tmp/vantage-vertex-token.cache';
const MAX_AUDIO_BASE64_BYTES = 8 * 1024 * 1024;
const SUPPORTED_AUDIO_MIME = /^audio\/(webm|mp4|mpeg|mp3|ogg|wav|x-wav|aac|m4a|flac)(?:;.*)?$/i;
const DATA_URL_AUDIO_PREFIX = /^data:audio\/[a-z0-9.+_-]+(?:;[^,]*)?,/i;
const BASE64_CHARS = /^[A-Za-z0-9+/]+={0,2}$/;

export const STUDIO_VOICES = [
  { id: 'en-IN-Chirp3-HD-Aoede', label: 'Studio · Aoede (Natural HD · India)' },
  { id: 'en-IN-Chirp3-HD-Kore', label: 'Studio · Kore (Warm HD · India)' },
  { id: 'en-IN-Chirp3-HD-Puck', label: 'Studio · Puck (Bright HD · India)' },
  { id: 'en-IN-Chirp3-HD-Charon', label: 'Studio · Charon (Calm Deep HD · India)' },
  { id: 'en-IN-Neural2-D', label: 'Neural2 · Clear English (India)' }
] as const;

const ALLOWED_VOICE_IDS = new Set<string>([
  ...STUDIO_VOICES.map(v => v.id),
  'en-IN-Neural2-A',
  'en-US-Chirp3-HD-Aoede',
  'en-US-Neural2-F'
]);

let memoryToken = '';
let memoryTokenExpiresAt = 0;

const ttsMp3Cache = new Map<string, Buffer>();
const MAX_TTS_CACHE_ITEMS = 48;

export async function acquireGoogleCloudAccessToken(forceRefresh = false): Promise<string> {
  const envToken = (process.env.VERTEX_ACCESS_TOKEN ?? '').trim();
  if (envToken) return envToken;

  const now = Date.now();
  if (!forceRefresh && memoryToken && memoryTokenExpiresAt > now) {
    return memoryToken;
  }

  try {
    const res = await fetch(METADATA_TOKEN_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(1_200)
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
      const token = typeof data?.access_token === 'string' ? data.access_token.trim() : '';
      if (token) {
        const ttlSec = typeof data.expires_in === 'number' && data.expires_in > 60 ? data.expires_in - 45 : 1800;
        memoryToken = token;
        memoryTokenExpiresAt = now + ttlSec * 1000;
        return token;
      }
    }
  } catch {
    // Not on GCE VM; check disk cache or local gcloud CLI.
  }

  if (!forceRefresh) {
    try {
      const st = statSync(TOKEN_CACHE_PATH);
      if (now - st.mtimeMs < 40 * 60 * 1000) {
        const cached = readFileSync(TOKEN_CACHE_PATH, 'utf8').trim();
        if (cached) {
          memoryToken = cached;
          memoryTokenExpiresAt = st.mtimeMs + 40 * 60 * 1000;
          return cached;
        }
      }
    } catch {
      // Refresh via gcloud CLI below.
    }
  }

  const { stdout } = await execFileAsync('gcloud', ['auth', 'print-access-token'], {
    timeout: 6_000
  });
  const fresh = stdout.trim();
  if (!fresh) throw new Error('Unable to acquire Google Cloud access token.');
  try {
    writeFileSync(TOKEN_CACHE_PATH, `${fresh}\n`, { mode: 0o600 });
  } catch {
    // Non-fatal if /tmp cache write fails.
  }
  memoryToken = fresh;
  memoryTokenExpiresAt = now + 40 * 60 * 1000;
  return fresh;
}

export function resolveGcpProjectId(): string {
  return (process.env.VERTEX_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? '').trim() || 'vantage-local';
}

export async function synthesizeCloudSpeech(
  rawText: string,
  options: { voice?: string | undefined; speakingRate?: number | undefined } = {},
  fetchImpl: typeof fetch = fetch
): Promise<{ audio: Buffer; mimeType: 'audio/mpeg'; voice: string }> {
  const cleaned = rawText
    .replace(/[*_`#~>|]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  if (!cleaned) {
    throw new Error('Speech text is empty.');
  }

  const requestedVoice = options.voice && ALLOWED_VOICE_IDS.has(options.voice.trim())
    ? options.voice.trim()
    : 'en-IN-Chirp3-HD-Aoede';
  const rate =
    typeof options.speakingRate === 'number' && Number.isFinite(options.speakingRate)
      ? Math.min(1.35, Math.max(0.75, Number(options.speakingRate.toFixed(2))))
      : 1.0;

  const cacheKey = `${requestedVoice}|${rate}|${cleaned}`;
  const cached = ttsMp3Cache.get(cacheKey);
  if (cached) {
    return { audio: cached, mimeType: 'audio/mpeg', voice: requestedVoice };
  }

  let token = await acquireGoogleCloudAccessToken(false);
  const projectId = resolveGcpProjectId();
  const candidates = [...new Set([requestedVoice, 'en-IN-Chirp3-HD-Aoede', 'en-IN-Neural2-D', 'en-US-Neural2-F'])];

  let lastStatus = 502;
  for (const voiceName of candidates) {
    const languageCode = voiceName.slice(0, 5); // e.g. 'en-IN' or 'en-US'
    const isChirpHd = voiceName.includes('Chirp3-HD');
    const payload = {
      input: { text: cleaned },
      voice: { languageCode, name: voiceName },
      audioConfig: {
        audioEncoding: 'MP3',
        // Chirp 3 HD handles natural prosody natively; Neural2 accepts speakingRate
        ...(!isChirpHd && rate !== 1.0 ? { speakingRate: rate } : {})
      }
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await fetchImpl('https://texttospeech.googleapis.com/v1/text:synthesize', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${token}`,
          'x-goog-user-project': projectId
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(7_500)
      });
      lastStatus = res.status;
      if (res.status === 401 && attempt === 0) {
        token = await acquireGoogleCloudAccessToken(true);
        continue;
      }
      if (!res.ok) break;
      const body = (await res.json()) as { audioContent?: unknown };
      const b64 = typeof body.audioContent === 'string' ? body.audioContent : '';
      if (!b64) break;
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) break;

      if (ttsMp3Cache.size >= MAX_TTS_CACHE_ITEMS) {
        const oldestKey = ttsMp3Cache.keys().next().value;
        if (oldestKey) ttsMp3Cache.delete(oldestKey);
      }
      ttsMp3Cache.set(cacheKey, buf);
      return { audio: buf, mimeType: 'audio/mpeg', voice: voiceName };
    }
  }

  throw new Error(`Cloud speech synthesis unavailable (${lastStatus}).`);
}

export function normalizeAudioPayload(audioBase64: string, mimeType: string): { data: string; mimeType: string } {
  if (typeof audioBase64 !== 'string' || !audioBase64.trim()) {
    throw new Error('Audio payload is required.');
  }
  if (Buffer.byteLength(audioBase64, 'utf8') > MAX_AUDIO_BASE64_BYTES) {
    throw new Error('Audio clip exceeds size limit.');
  }
  const rawMime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : 'audio/webm';
  if (!SUPPORTED_AUDIO_MIME.test(rawMime)) {
    throw new Error('Unsupported audio format.');
  }
  const baseMime = (rawMime.split(';')[0] ?? 'audio/webm').trim();
  const normalizedMime =
    baseMime === 'audio/mp3'
      ? 'audio/mpeg'
      : baseMime === 'audio/x-wav'
        ? 'audio/wav'
        : baseMime === 'audio/m4a'
          ? 'audio/mp4'
          : baseMime;

  const stripped = audioBase64.replace(DATA_URL_AUDIO_PREFIX, '').replace(/\s+/g, '');
  if (!stripped || stripped.length > MAX_AUDIO_BASE64_BYTES || !BASE64_CHARS.test(stripped)) {
    throw new Error('Audio data must be valid base64.');
  }
  return { data: stripped, mimeType: normalizedMime };
}

const TRANSCRIBE_PROMPT =
  'Transcribe the spoken words in this audio clip verbatim into plain English text (keeping numbers, quantities, units, and proper nouns or regional terms written in Latin letters). Output ONLY the spoken words with no quotes, labels, or commentary. If there is only silence or background noise, output nothing.';

export async function transcribeAudioClip(
  audioBase64: string,
  mimeType: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ transcript: string; model: string }> {
  const { data, mimeType: cleanMime } = normalizeAudioPayload(audioBase64, mimeType);
  let token = await acquireGoogleCloudAccessToken(false);
  const projectId = resolveGcpProjectId();
  const models = ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.0-flash'];

  let lastStatus = 502;
  for (const model of models) {
    const endpoint =
      `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
      `/locations/global/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
    const isGemini3 = /^gemini-3/i.test(model);
    const payload = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: TRANSCRIBE_PROMPT },
            { inlineData: { mimeType: cleanMime, data } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 320,
        ...(isGemini3 ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } } : {})
      }
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(9_500)
      });
      lastStatus = res.status;
      if (res.status === 401 && attempt === 0) {
        token = await acquireGoogleCloudAccessToken(true);
        continue;
      }
      if (!res.ok) break;
      const body = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const transcript = (
        body.candidates?.[0]?.content?.parts
          ?.map(p => (typeof p.text === 'string' ? p.text : ''))
          .join(' ') ?? ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      return { transcript, model };
    }
  }

  throw new Error(`Audio transcription unavailable (${lastStatus}).`);
}
