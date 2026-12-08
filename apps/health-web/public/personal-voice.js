const naturalVoiceNames = [
  /samantha/i, /ava\b/i, /allison/i, /serena/i, /daniel/i, /karen/i, /moira/i, /tessa/i,
  /aria/i, /jenny/i, /guy\b/i
];
const qualityVoiceNames = [/natural/i, /premium/i, /enhanced/i, /neural/i];
const noveltyVoiceNames = [
  /albert/i, /bad news/i, /bahh/i, /bells/i, /boing/i, /bubbles/i, /cellos/i, /wobble/i,
  /zarvox/i, /trinoids/i, /whisper/i, /organ/i, /superstar/i, /jester/i, /hysterical/i, /deranged/i
];
const backchannel = /^(?:mm+|mm-?hmm|uh-?huh|yeah|yep|okay|ok|right|sure|got it|i see|thanks|thank you)[.!]?$/i;
const stopCommand = /^(?:stop|wait|hold on|pause|cancel|quiet|shush|never mind|that'?s enough)[.!]?$/i;
const bargeInPhrase = /^(?:wait|stop|hold on|pause|actually|no\b|not that|excuse me|hey|listen)\b/i;

export const VOICE_RATE_KEY = 'life-os.voice-rate';
export const VOICE_PITCH_KEY = 'life-os.voice-pitch';
export const VOICE_BARGE_IN_KEY = 'life-os.voice-barge-in';

export function rankVoices(voices) {
  return [...voices].map(voice => {
    let score = 0;
    if (voice.localService) score += 4;
    if (voice.default) score += 2;
    if (/^en-US$/i.test(voice.lang)) score += 2;
    else if (/^en[-_]/i.test(voice.lang)) score += 1;
    if (naturalVoiceNames.some(pattern => pattern.test(voice.name))) score += 7;
    if (qualityVoiceNames.some(pattern => pattern.test(voice.name))) score += 5;
    if (/google us english/i.test(voice.name)) score += 3;
    if (noveltyVoiceNames.some(pattern => pattern.test(voice.name))) score -= 20;
    if (/compact|low quality|robotic/i.test(voice.name)) score -= 4;
    return { voice, score };
  }).sort((left, right) => right.score - left.score || left.voice.name.localeCompare(right.voice.name))
    .map(item => item.voice);
}

function readNumber(key, fallback, min, max) {
  try {
    const value = Number(globalThis.localStorage?.getItem(key));
    return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  } catch { return fallback; }
}

export function voiceSettings() {
  return {
    rate: readNumber(VOICE_RATE_KEY, 1, 0.75, 1.25),
    pitch: readNumber(VOICE_PITCH_KEY, 1, 0.8, 1.2)
  };
}

export function saveVoiceSettings({ rate, pitch }) {
  try {
    if (Number.isFinite(rate)) globalThis.localStorage?.setItem(VOICE_RATE_KEY, String(rate));
    if (Number.isFinite(pitch)) globalThis.localStorage?.setItem(VOICE_PITCH_KEY, String(pitch));
    return true;
  } catch { return false; }
}

export function bargeInEnabled() {
  try { return globalThis.localStorage?.getItem(VOICE_BARGE_IN_KEY) === 'true'; } catch { return false; }
}

export function setBargeIn(enabled) {
  try { globalThis.localStorage?.setItem(VOICE_BARGE_IN_KEY, String(Boolean(enabled))); return true; } catch { return false; }
}

export function normalizeForSpeech(text) {
  return String(text ?? '')
    .replace(/[*_`#>]/g, '')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/\bkg\b/gi, 'kilograms')
    .replace(/\bkcal\b/gi, 'calories')
    .replace(/\bml\b/gi, 'millilitres')
    .replace(/\b(\d+(?:\.\d+)?)\s*g\b/gi, '$1 grams')
    .replace(/\b(\d+(?:\.\d+)?)\s*lbs?\b/gi, '$1 pounds')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\s*&\s*/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim();
}

const shortPhraseWaitMs = 450;
const settledPhraseWaitMs = 1000;
const openPhraseWaitMs = 1600;
const numberWords = new Set([
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
  'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand'
]);

function phraseTokens(text) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9.\s]/g, ' ').split(/\s+/).filter(Boolean);
}

function lastWord(text) {
  return (phraseTokens(text).at(-1) ?? '').replace(/\.+$/, '');
}

export function phraseNeedsHold(text) {
  const last = lastWord(text);
  if (!last) return false;
  if (last === 'and' || last === 'or' || last === 'point' || /^(?:u+m+|u+h+)$/.test(last)) return true;
  if (/^\d+(?:\.\d+)?$/.test(last)) return true;
  return numberWords.has(last);
}

export function phraseSendWaitMs(text) {
  if (phraseNeedsHold(text)) return openPhraseWaitMs;
  const count = String(text ?? '').trim().split(/\s+/).filter(Boolean).length;
  return count <= 3 ? shortPhraseWaitMs : settledPhraseWaitMs;
}

export function isFillerPhrase(text) {
  const tokens = phraseTokens(text).map(token => token.replace(/\.+$/, ''));
  return tokens.length > 0 && tokens.every(token => /^(?:u+m+|u+h+)$/.test(token));
}

export function rangeControlVisible(spec) {
  return (spec?.queries ?? []).some(
    query =>
      (query?.params && typeof query.params.days === 'number') ||
      query?.source === 'tables.query@1' ||
      query?.source === 'tables.series@1' ||
      query?.source === 'health.tracker.series@1'
  );
}

export function splitSpokenReply(text, maxChars = 180) {
  const clean = normalizeForSpeech(text);
  if (!clean) return { lead: '', rest: '' };
  const sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
  const first = sentences[0] ?? clean;
  const after = sentences.slice(1).join(' ').trim();
  if (first.length <= maxChars) return { lead: first, rest: after };
  const window = first.slice(0, maxChars);
  const breakAt = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(' '));
  const lead = (breakAt > 40 ? window.slice(0, breakAt) : window).trim();
  const rest = `${first.slice(lead.length).trim()} ${after}`.trim();
  return { lead, rest };
}

const recognitionChoices = [['en-IN', 'en-US'], ['en-IN'], ['en-US']];

export function chooseRecognitionLangs(reports) {
  const key = langs => langs.join(',');
  for (const langs of recognitionChoices) {
    if (reports?.[key(langs)] === 'available') return [...langs];
  }
  for (const langs of [['en-IN'], ['en-US']]) {
    if (reports?.[key(langs)] === 'downloadable') return [...langs];
  }
  return ['en-US'];
}

export function splitForSpeech(text, maxChars = 180) {
  const clean = normalizeForSpeech(text);
  if (!clean) return [];
  const sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) { chunks.push(current); current = ''; }
      const parts = sentence.split(/(?<=[,;:])\s+/).filter(Boolean);
      for (const part of parts) {
        if (!current) current = part;
        else if (`${current} ${part}`.length <= maxChars) current = `${current} ${part}`;
        else { chunks.push(current); current = part; }
      }
      continue;
    }
    if (!current) current = sentence;
    else if (`${current} ${sentence}`.length <= maxChars) current = `${current} ${sentence}`;
    else { chunks.push(current); current = sentence; }
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [clean];
}

export function isBackchannel(text) {
  return backchannel.test(String(text ?? '').trim());
}

export function isStopCommand(text) {
  return stopCommand.test(String(text ?? '').trim());
}

export function isStopIntent(text) {
  const value = String(text ?? '').trim();
  return isStopCommand(value) || /\b(?:wait|stop|hold on|pause)\s*[.!?]*$/i.test(value);
}

export function isBargeInPhrase(text) {
  return bargeInPhrase.test(String(text ?? '').trim());
}

function words(text) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
}

export function isBargeInCandidate(partial, spoken, sinceSpeechStartMs, { echoWindowMs = 420, minWords = 1 } = {}) {
  const text = String(partial ?? '').trim();
  if (!text || isBackchannel(text) || isStopCommand(text)) return false;
  if (sinceSpeechStartMs < echoWindowMs) return false;
  const candidate = words(text);
  if (candidate.length < minWords) return false;
  const spokenWords = new Set(words(spoken));
  if (!spokenWords.size) return true;
  const overlap = candidate.filter(word => spokenWords.has(word)).length / candidate.length;
  return overlap < 0.8;
}

export function isLikelyEcho(text, spoken, threshold = 0.8) {
  const candidate = words(text);
  const spokenWords = new Set(words(spoken));
  if (candidate.length < 3 || !spokenWords.size) return false;
  return candidate.filter(word => spokenWords.has(word)).length / candidate.length >= threshold;
}
