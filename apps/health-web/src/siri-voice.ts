import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { cleanSpeechText } from './alexa-bridge.js';
import { synthesizeCloudSpeech } from './cloud-speech.js';
import { plainLanguageReply } from './conversation-runtime.js';

/**
 * Multi-turn Siri & Shortcuts voice conversation transport.
 * Code knows audio formats, turn framing, and transport; stored data knows subjects.
 */

const VOICE_SHORTHAND_MAP: Record<string, string> = {
  aoede: 'en-IN-Chirp3-HD-Aoede',
  kore: 'en-IN-Chirp3-HD-Kore',
  puck: 'en-IN-Chirp3-HD-Puck',
  charon: 'en-IN-Chirp3-HD-Charon',
  neural2: 'en-IN-Neural2-D'
};

/**
 * Pure conversation-closing phrases that end a voice loop cleanly.
 * Note: bare "no" / "nope" are intentionally excluded so rejecting a staged
 * pending proposal ("no") routes to conversationTurn instead of hanging up.
 */
const ALWAYS_SIGNOFF_PATTERN =
  /^(?:(?:ok|okay|alright|cool|great|fine|well)[\s,]+)?(?:done|all\s+done|i'?m\s+done|im\s+done|we'?re\s+done|done\s+for\s+now|that'?s\s+it|thats\s+it|that\s+is\s+it|that'?s\s+all|thats\s+all|that\s+is\s+all|that'?ll\s+be\s+all|that\s+will\s+be\s+all|that'?s\s+everything|bye|bye[\s-]*bye|goodbye|good\s+night|see\s+ya|see\s+you(?:\s+later)?|talk\s+(?:to\s+you\s+)?(?:soon|later)|exit|quit|hang\s+up|nothing|nothing\s+else|no\s+nothing(?:\s+else)?|no\s+more|no\s+thank\s+you|no\s+thanks|nope[\s,]+(?:that'?s\s+all|that'?s\s+it|thanks)|all\s+good|i'?m\s+good|im\s+good|good\s+for\s+now|thank\s+you(?:\s+so\s+much|\s+very\s+much)?|thanks(?:\s+a\s+lot|\s+so\s+much)?)(?:[\s,]+(?:thanks|thank\s+you|bye|goodbye))?[.!?,\s]*$/i;

const IDLE_ONLY_SIGNOFF_PATTERN = /^(?:stop|cancel|never\s+mind|forget\s+it|(?:ok|okay|alright)[\s,]+(?:bye|stop|done))[.!?,\s]*$/i;

export const DEFAULT_SIRI_STUDIO_VOICE = 'en-IN-Chirp3-HD-Aoede';
export const DEFAULT_VOICE_SIGNOFF_REPLY = 'Talk soon!';

const siriVoicePostBodySchema = z.strictObject({
  q: z.string().max(2000).optional(),
  text: z.string().max(2000).optional(),
  message: z.string().max(2000).optional(),
  timeZone: z.string().trim().min(1).max(64).default('Asia/Kolkata'),
  format: z.enum(['json', 'mp3']).default('json'),
  voice: z.string().trim().max(80).optional()
});

export type SiriVoiceTurnPayload = {
  ok: boolean;
  error?: string | undefined;
  spokenReply: string;
  spoken: string;
  reply: string;
  saved: boolean;
  endConversation: boolean;
  endSignal: 'yes' | 'no';
  hasAudio: boolean;
  audioReady: 'yes' | 'no';
  audioBase64: string | null;
  voice: string;
};

export type SiriVoiceTurnResult = {
  payload: SiriVoiceTurnPayload;
  audioBuffer: Buffer | null;
};

export type SynthesizeVoiceFn = (
  text: string,
  options?: { voice?: string | undefined }
) => Promise<{ audio: Buffer; mimeType: 'audio/mpeg'; voice: string }>;

export function resolveSiriStudioVoice(raw?: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return DEFAULT_SIRI_STUDIO_VOICE;
  const mapped = VOICE_SHORTHAND_MAP[trimmed.toLowerCase()];
  return mapped ?? trimmed;
}

export function formatVoiceConversationReply(raw: string): string {
  const stripped = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/gm, ' ')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\|/g, ', ')
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\n+/g, ' ');
  const cleaned = plainLanguageReply(cleanSpeechText(stripped));
  if (cleaned.length <= 580) return cleaned;
  const slice = cleaned.slice(0, 580);
  const sentenceBreak = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('? '), slice.lastIndexOf('! '));
  return (sentenceBreak >= 240 ? slice.slice(0, sentenceBreak + 1) : slice).trim();
}

export function classifyVoiceUtterance(
  rawUtterance: string,
  hasPendingProposal: boolean
): { kind: 'silence' } | { kind: 'signoff'; spokenReply: string } | { kind: 'turn'; message: string } {
  const trimmed = rawUtterance.trim();
  if (!trimmed) {
    return { kind: 'silence' };
  }
  if (ALWAYS_SIGNOFF_PATTERN.test(trimmed)) {
    return { kind: 'signoff', spokenReply: DEFAULT_VOICE_SIGNOFF_REPLY };
  }
  if (!hasPendingProposal && IDLE_ONLY_SIGNOFF_PATTERN.test(trimmed)) {
    return { kind: 'signoff', spokenReply: DEFAULT_VOICE_SIGNOFF_REPLY };
  }
  return { kind: 'turn', message: trimmed.slice(0, 2000) };
}

export function isCloudTtsEnabledForVoice(): boolean {
  return (
    process.env.VANTAGE_CLOUD_TTS_ENABLED === '1' ||
    (!process.env.VITEST && process.env.NODE_ENV !== 'test')
  );
}

export function buildSiriVoiceUnauthorizedPayload(): SiriVoiceTurnPayload {
  const authMessage =
    'Your Vantage voice token is missing or expired. Open Vantage Settings and click Add to Mac and iPhone again.';
  return {
    ok: false,
    error: 'Sign in to continue',
    spokenReply: authMessage,
    spoken: authMessage,
    reply: authMessage,
    saved: false,
    endConversation: true,
    endSignal: 'yes',
    hasAudio: false,
    audioReady: 'no',
    audioBase64: null,
    voice: DEFAULT_SIRI_STUDIO_VOICE
  };
}

async function trySynthesizeVoice(
  text: string,
  requestedVoice: string,
  synthesizeFn?: SynthesizeVoiceFn | undefined
): Promise<{ audio: Buffer | null; voice: string }> {
  if (!text.trim()) {
    return { audio: null, voice: requestedVoice };
  }
  const runner =
    synthesizeFn ??
    (isCloudTtsEnabledForVoice()
      ? (speechText: string, opts?: { voice?: string | undefined }) => synthesizeCloudSpeech(speechText, opts)
      : undefined);
  if (!runner) {
    return { audio: null, voice: requestedVoice };
  }
  try {
    const res = await runner(text, { voice: requestedVoice });
    if (res.audio && res.audio.length > 0) {
      return { audio: res.audio, voice: res.voice || requestedVoice };
    }
  } catch {
    // Graceful fallback: Apple Shortcuts falls back to native Speak Text when audioBase64 is null.
  }
  return { audio: null, voice: requestedVoice };
}

export async function executeSiriVoiceTurn(options: {
  utterance: string;
  voice?: string | undefined;
  hasPendingProposal: boolean;
  runTurn: (message: string) => Promise<{ spoken?: string | undefined; reply?: string | undefined; saved: boolean }>;
  synthesizeSpeech?: SynthesizeVoiceFn | undefined;
}): Promise<SiriVoiceTurnResult> {
  const requestedVoice = resolveSiriStudioVoice(options.voice);
  const classified = classifyVoiceUtterance(options.utterance, options.hasPendingProposal);

  if (classified.kind === 'silence') {
    return {
      audioBuffer: null,
      payload: {
        ok: true,
        spokenReply: '',
        spoken: '',
        reply: '',
        saved: false,
        endConversation: true,
        endSignal: 'yes',
        hasAudio: false,
        audioReady: 'no',
        audioBase64: null,
        voice: requestedVoice
      }
    };
  }

  if (classified.kind === 'signoff') {
    const spokenReply = classified.spokenReply;
    const { audio, voice } = await trySynthesizeVoice(spokenReply, requestedVoice, options.synthesizeSpeech);
    return {
      audioBuffer: audio,
      payload: {
        ok: true,
        spokenReply,
        spoken: spokenReply,
        reply: spokenReply,
        saved: false,
        endConversation: true,
        endSignal: 'yes',
        hasAudio: Boolean(audio),
        audioReady: audio ? 'yes' : 'no',
        audioBase64: audio ? audio.toString('base64') : null,
        voice
      }
    };
  }

  const turn = await options.runTurn(classified.message);
  const rawSpoken = (turn.spoken && turn.spoken.trim()) || turn.reply || 'Done.';
  const spokenReply = formatVoiceConversationReply(rawSpoken) || 'Done.';
  const { audio, voice } = await trySynthesizeVoice(spokenReply, requestedVoice, options.synthesizeSpeech);

  return {
    audioBuffer: audio,
    payload: {
      ok: true,
      spokenReply,
      spoken: spokenReply,
      reply: turn.reply || spokenReply,
      saved: turn.saved,
      endConversation: false,
      endSignal: 'no',
      hasAudio: Boolean(audio),
      audioReady: audio ? 'yes' : 'no',
      audioBase64: audio ? audio.toString('base64') : null,
      voice
    }
  };
}

export async function handleSiriVoiceHttpRequest(options: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  readBody: (req: IncomingMessage, maxBytes: number) => Promise<unknown>;
  checkRateLimit: () => { allowed: true } | { allowed: false; refusal: string };
  hasPendingProposal: () => Promise<boolean>;
  runTurn: (message: string, timeZone: string) => Promise<{ spoken?: string | undefined; reply?: string | undefined; saved: boolean }>;
  synthesizeSpeech?: SynthesizeVoiceFn | undefined;
}): Promise<void> {
  const { req, res, url } = options;
  const sendJson = (status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  let utterance = '';
  let timeZone = 'Asia/Kolkata';
  let format: 'json' | 'mp3' = 'json';
  let voice: string | undefined;

  if (req.method === 'GET') {
    utterance = (url.searchParams.get('q') ?? url.searchParams.get('text') ?? '').slice(0, 2000);
    timeZone = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
    format = url.searchParams.get('format') === 'mp3' ? 'mp3' : 'json';
    voice = url.searchParams.get('voice')?.trim() || undefined;
  } else {
    const rawBody = await options.readBody(req, 8_192).catch(() => ({}));
    const parsed = siriVoicePostBodySchema.safeParse(rawBody ?? {});
    if (parsed.success) {
      utterance = parsed.data.q ?? parsed.data.text ?? parsed.data.message ?? '';
      timeZone = parsed.data.timeZone;
      format = parsed.data.format;
      voice = parsed.data.voice;
    }
  }

  const pendingActive = await options.hasPendingProposal();
  const previewClass = classifyVoiceUtterance(utterance, pendingActive);
  if (previewClass.kind === 'turn') {
    const limit = options.checkRateLimit();
    if (!limit.allowed) {
      sendJson(429, {
        ok: false,
        error: limit.refusal,
        spokenReply: limit.refusal,
        spoken: limit.refusal,
        reply: limit.refusal,
        saved: false,
        endConversation: true,
        endSignal: 'yes',
        hasAudio: false,
        audioReady: 'no',
        audioBase64: null,
        voice: resolveSiriStudioVoice(voice)
      });
      return;
    }
  }

  const result = await executeSiriVoiceTurn({
    utterance,
    voice,
    hasPendingProposal: pendingActive,
    runTurn: message => options.runTurn(message, timeZone),
    synthesizeSpeech: options.synthesizeSpeech
  });

  if (format === 'mp3') {
    if (!result.payload.spokenReply) {
      res.writeHead(204, { 'x-vantage-end-conversation': 'yes', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (result.audioBuffer) {
      res.writeHead(200, {
        'content-type': 'audio/mpeg',
        'content-length': String(result.audioBuffer.length),
        'x-vantage-voice': result.payload.voice,
        'x-vantage-end-conversation': result.payload.endSignal,
        'cache-control': 'no-store'
      });
      res.end(result.audioBuffer);
      return;
    }
  }

  sendJson(200, result.payload);
}
