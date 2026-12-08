import {
  bargeInEnabled, chooseRecognitionLangs, isBackchannel, isBargeInCandidate, isFillerPhrase, isStopCommand,
  normalizeForSpeech, phraseSendWaitMs, rankVoices, setBargeIn, splitForSpeech, voiceSettings
} from './personal-voice.js';

let activeFlush;

function createSpeechId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function pickSupportedRecorderMime() {
  const Recorder = globalThis.MediaRecorder;
  if (!Recorder || typeof Recorder.isTypeSupported !== 'function') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/wav'
  ];
  for (const mime of candidates) {
    try {
      if (Recorder.isTypeSupported(mime)) return mime;
    } catch { /* ignore */ }
  }
  return '';
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new globalThis.FileReader();
    reader.onloadend = () => {
      const str = typeof reader.result === 'string' ? reader.result : '';
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(new Error('Could not read recorded audio.'));
    reader.readAsDataURL(blob);
  });
}

let studioMicUnavailable = false;

// Cross-browser Studio Gemini Audio + Web Speech recognition fallback.
export function localSpeech({ partial, final, status, error, setup, activity }, options = {}) {
  const explicitRecognition = options.Recognition;
  const NativeRec = explicitRecognition || globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
  let current;
  let language = { langs: ['en-US'], processLocally: true };

  async function probe(langs) {
    try {
      return await NativeRec.available({ langs, processLocally: true });
    } catch {
      return 'unsupported';
    }
  }

  async function selectLanguage() {
    const reports = {};
    for (const langs of [['en-IN', 'en-US'], ['en-IN'], ['en-US']]) {
      const key = langs.join(',');
      reports[key] = await probe(langs);
      if (reports[key] === 'available') break;
    }
    language = { langs: chooseRecognitionLangs(reports), processLocally: true };
    return reports[language.langs.join(',')] ?? 'unavailable';
  }

  async function install() {
    if (typeof NativeRec?.install !== 'function') return false;
    return NativeRec.install(language);
  }

  function stop() {
    const session = current;
    current = undefined;
    if (activeFlush === flush) activeFlush = undefined;
    if (!session) return;
    session.stopped = true;
    session.lastText = '';
    globalThis.clearTimeout(session.timer);
    if (session.vadInterval) globalThis.clearInterval(session.vadInterval);
    try { session.recognition?.abort(); } catch { /* Capture already ended. */ }
    try {
      if (session.recorder && session.recorder.state !== 'inactive') {
        session.recorder.stop();
      }
    } catch { /* Recorder already stopped. */ }
    try {
      session.stream?.getTracks?.().forEach(t => t.stop());
    } catch { /* Tracks already stopped. */ }
    try {
      void session.audioCtx?.close?.();
    } catch { /* AudioContext already closed. */ }
  }

  function running() {
    return Boolean(current && (current.recognition || current.studioActive));
  }

  function flush() {
    const session = current;
    if (!session || session.stopped) return false;
    if (session.studioActive && typeof session.flushStudioClip === 'function') {
      return session.flushStudioClip();
    }
    const text = (session.lastText || '').trim();
    if (!text) return false;
    globalThis.clearTimeout(session.timer);
    session.timer = undefined;
    session.next = session.lastResultsCount ?? session.next;
    session.lastText = '';
    const hadInterim = Boolean(session.lastHadInterim);
    session.lastHadInterim = false;
    partial('');
    if (!isFillerPhrase(text)) final({ id: createSpeechId(), text });
    if (current === session && !session.stopped) {
      if (hadInterim) {
        try { session.recognition?.abort(); } catch { /* Capture already ended. */ }
      }
      status('Mic on · listening for the next request');
    }
    return true;
  }

  async function startStudioMic(session, live, fail) {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    const stream = await globalThis.navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
    if (!live()) {
      stream.getTracks().forEach(t => t.stop());
      return false;
    }
    session.stream = stream;
    session.studioActive = true;
    const audioCtx = new AudioCtx();
    session.audioCtx = audioCtx;
    void audioCtx.resume?.();
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const timeDomain = new Float32Array(analyser.fftSize);
    const chosenMime = pickSupportedRecorderMime();

    let speakingFrames = 0;
    let silenceSince = 0;
    let clipStartedAt = 0;
    let activeSpeaking = false;
    let transcribing = false;
    let chunks = [];

    const startFreshRecorder = () => {
      if (!live() || session.stopped) return;
      chunks = [];
      const rec = chosenMime
        ? new globalThis.MediaRecorder(stream, { mimeType: chosenMime })
        : new globalThis.MediaRecorder(stream);
      session.recorder = rec;
      rec.ondataavailable = ev => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      rec.onstop = async () => {
        if (!live() || session.stopped) return;
        const hadSpeech = activeSpeaking || session.forceSendClip;
        session.forceSendClip = false;
        activeSpeaking = false;
        speakingFrames = 0;
        silenceSince = 0;
        const mimeType = rec.mimeType || chosenMime || 'audio/webm';
        const clipBlob = new globalThis.Blob(chunks, { type: mimeType });
        chunks = [];

        if (!hadSpeech || clipBlob.size < 900) {
          if (live() && !session.stopped) startFreshRecorder();
          return;
        }

        transcribing = true;
        partial('Transcribing…');
        status('Transcribing audio…');
        try {
          const audioBase64 = await blobToBase64(clipBlob);
          if (!live() || session.stopped) return;
          const res = await fetch('/api/v1/transcribe-audio', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ audioBase64, mimeType })
          });
          if (!res.ok) {
            studioMicUnavailable = true;
            partial('');
            stop();
            void start();
            return;
          }
          const payload = await res.json().catch(() => ({}));
          const text = typeof payload?.transcript === 'string' ? payload.transcript.trim() : '';
          partial('');
          if (text && !isFillerPhrase(text)) {
            final({ id: createSpeechId(), text });
          }
          if (live() && !session.stopped) {
            status('Studio mic on · speak naturally');
          }
        } catch {
          if (live() && !session.stopped) {
            partial('');
            status('Studio mic on · speak naturally');
          }
        } finally {
          transcribing = false;
          if (live() && !session.stopped) {
            startFreshRecorder();
          }
        }
      };
      try {
        rec.start(250);
        clipStartedAt = Date.now();
      } catch {
        studioMicUnavailable = true;
      }
    };

    session.flushStudioClip = () => {
      if (!session.recorder || session.recorder.state === 'inactive' || transcribing) return false;
      session.forceSendClip = true;
      activity?.('speech-end');
      try { session.recorder.stop(); } catch { return false; }
      return true;
    };

    startFreshRecorder();
    status('Studio mic on · speak naturally');
    if (!session.cued) {
      session.cued = true;
      playVoiceCue('on');
    }

    session.vadInterval = globalThis.setInterval(() => {
      if (!live() || session.stopped || transcribing) return;
      analyser.getFloatTimeDomainData(timeDomain);
      let sumSq = 0;
      for (let i = 0; i < timeDomain.length; i += 1) {
        const sample = timeDomain[i] || 0;
        sumSq += sample * sample;
      }
      const rms = Math.sqrt(sumSq / timeDomain.length);
      const now = Date.now();

      if (rms >= 0.017) {
        speakingFrames += 1;
        silenceSince = 0;
        if (!activeSpeaking && speakingFrames >= 2) {
          activeSpeaking = true;
          clipStartedAt = now;
          activity?.('speech-start');
          partial('Listening… (tap Send now or pause when done)');
        }
      } else if (activeSpeaking) {
        if (!silenceSince) silenceSince = now;
        const silenceElapsed = now - silenceSince;
        const clipElapsed = now - clipStartedAt;
        if (silenceElapsed >= 1300 || clipElapsed >= 28_000) {
          activity?.('speech-end');
          if (session.recorder && session.recorder.state !== 'inactive') {
            try { session.recorder.stop(); } catch { /* ignore */ }
          }
        }
      } else {
        speakingFrames = 0;
        // Periodically recycle idle recorder buffer every 12s so pre-roll stays tiny and clean
        if (now - clipStartedAt >= 12_000 && session.recorder && session.recorder.state !== 'inactive') {
          try { session.recorder.stop(); } catch { /* ignore */ }
        }
      }
    }, 110);

    return true;
  }

  async function start() {
    if (running()) return;
    const session = {
      recognition: null,
      studioActive: false,
      recorder: null,
      stream: null,
      audioCtx: null,
      vadInterval: null,
      flushStudioClip: null,
      forceSendClip: false,
      timer: undefined,
      next: 0,
      stopped: false,
      lastText: '',
      lastResultsCount: 0,
      lastHadInterim: false
    };
    current = session;
    activeFlush = flush;
    const live = () => current === session;
    const fail = message => {
      if (!live()) return;
      stop();
      error(message);
    };

    const canUseStudioMic =
      !explicitRecognition &&
      !studioMicUnavailable &&
      typeof globalThis.MediaRecorder === 'function' &&
      Boolean(globalThis.navigator?.mediaDevices?.getUserMedia) &&
      Boolean(globalThis.AudioContext || globalThis.webkitAudioContext);

    if (canUseStudioMic) {
      try {
        const started = await startStudioMic(session, live, fail);
        if (started) return;
      } catch (err) {
        if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
          fail('Microphone permission was blocked. Allow microphone access in browser settings or type instead.');
          return;
        }
        studioMicUnavailable = true;
      }
    }

    try {
      if (!NativeRec) {
        fail('Speech recognition is not supported in this browser. Type your request instead.');
        return;
      }
      const supportsLocal = typeof NativeRec.available === 'function' &&
        Boolean(NativeRec.prototype) &&
        'processLocally' in NativeRec.prototype;
      let useLocal = false;
      if (supportsLocal) {
        const availability = await selectLanguage();
        if (!live()) return;
        if (availability === 'downloadable' && typeof NativeRec.install === 'function' && setup) {
          stop();
          setup();
          return;
        }
        if (availability === 'available') {
          useLocal = true;
        }
      }
      const recognition = new NativeRec();
      session.recognition = recognition;
      if (useLocal) {
        recognition.lang = language.langs.includes('en-IN') ? 'en-IN' : (language.langs[0] ?? 'en-US');
        if ('langs' in recognition) recognition.langs = [...language.langs];
        recognition.processLocally = true;
      } else {
        const navLang = globalThis.navigator?.language;
        recognition.lang = (navLang && /^en/i.test(navLang)) ? navLang : 'en-IN';
      }
      recognition.interimResults = true;
      recognition.continuous = true;
      recognition.onstart = () => {
        if (!live()) return;
        status('Mic on · listening');
        if (!session.cued) {
          session.cued = true;
          playVoiceCue('on');
        }
      };
      recognition.onspeechstart = () => { if (live()) { globalThis.clearTimeout(session.timer); activity?.('speech-start'); } };
      recognition.onspeechend = () => { if (live()) activity?.('speech-end'); };
      recognition.onresult = event => {
        if (!live()) return;
        globalThis.clearTimeout(session.timer);
        if (event.results.length < session.next) session.next = 0;
        const results = Array.from(event.results).slice(session.next);
        const phrase = results.map(result => result[0]?.transcript?.trim() ?? '').filter(Boolean).join(' ').trim();
        session.lastText = phrase;
        session.lastResultsCount = event.results.length;
        session.lastHadInterim = results.some(result => !result.isFinal);
        partial(phrase);
        if (!results.length || session.lastHadInterim) return;
        const wait = phraseSendWaitMs(phrase);
        session.timer = globalThis.setTimeout(() => {
          if (!live()) return;
          session.next = event.results.length;
          session.lastText = '';
          session.lastHadInterim = false;
          const text = phrase;
          partial('');
          if (text && !isFillerPhrase(text)) final({ id: createSpeechId(), text });
          if (live()) status('Mic on · listening for the next request');
        }, wait);
      };
      recognition.onerror = event => {
        if (!live()) return;
        if (event.error === 'no-speech' || event.error === 'aborted') {
          status('Mic on · listening');
          return;
        }
        const prefix = useLocal ? 'On-device speech stopped' : 'Speech recognition stopped';
        fail(`${prefix} (${event.error}). You can restart the mic or type.`);
      };
      recognition.onend = () => {
        if (!live() || session.stopped) return;
        // Browsers end a continuous session after a pause. Restart so barge-in
        // and follow-ups stay available without a tap.
        session.next = 0;
        session.lastResultsCount = 0;
        globalThis.setTimeout(() => {
          if (!live() || session.stopped) return;
          try { recognition.start(); } catch { /* The next user action can restart. */ }
        }, 220);
      };
      recognition.start();
    } catch {
      fail('Speech recognition could not start. Check microphone permission or use chat.');
    }
  }
  return { start, stop, install, running, flush };
}

export function flushSpeech() {
  return typeof activeFlush === 'function' ? activeFlush() : false;
}

function englishVoices() {
  const all = globalThis.speechSynthesis?.getVoices() ?? [];
  const english = all.filter(voice => /^en(?:-|_|$)/i.test(voice.lang));
  const local = english.filter(voice => voice.localService);
  return rankVoices(local.length ? local : english);
}

const voicePreference = 'life-os.local-english-voice';
const speakTypedPreference = 'life-os.speak-typed-replies-v2';
const cuePreference = 'life-os.voice-cues';
const cueTones = {
  on: [[880, 0.09, 0, 0.06]],
  heard: [[660, 0.1, 0, 0.06]],
  done: [[494, 0.14, 0, 0.06]],
  thinking: [
    [392, 0.14, 0, 0.024],
    [494, 0.18, 0.085, 0.02]
  ]
};
let cueContext;

export function voiceCuesEnabled() {
  try {
    const stored = globalThis.localStorage?.getItem(cuePreference);
    if (stored === null || stored === undefined) return true;
    return stored === 'true';
  } catch { return true; }
}

export function playVoiceCue(kind) {
  if (!voiceCuesEnabled()) return;
  if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const notes = cueTones[kind];
  const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!notes || !Context) return;
  const context = cueContext ?? new Context();
  cueContext = context;
  void context.resume?.();
  const now = context.currentTime;
  for (const [frequency, duration, offset, peak] of notes) {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const startAt = now + offset;
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(frequency, startAt);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(peak, startAt + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(startAt);
    oscillator.stop(startAt + duration + 0.02);
  }
}
let chosenVoice;
let speakTyped;

function loadPreference(key) {
  try { return globalThis.localStorage.getItem(key); } catch { return null; }
}

function storePreference(key, value) {
  try { globalThis.localStorage.setItem(key, value); return true; } catch { return false; }
}

const STUDIO_CLOUD_VOICES = [
  { id: 'en-IN-Chirp3-HD-Aoede', label: 'Studio · Aoede (Natural HD · India)' },
  { id: 'en-IN-Chirp3-HD-Kore', label: 'Studio · Kore (Warm HD · India)' },
  { id: 'en-IN-Chirp3-HD-Puck', label: 'Studio · Puck (Bright HD · India)' },
  { id: 'en-IN-Chirp3-HD-Charon', label: 'Studio · Charon (Calm Deep HD · India)' },
  { id: 'en-IN-Neural2-D', label: 'Neural2 · Clear English (India)' }
];
const STUDIO_VOICE_IDS = new Set(STUDIO_CLOUD_VOICES.map(v => v.id));

function preferredVoice() {
  const saved = chosenVoice ?? loadPreference(voicePreference);
  if (saved) return saved;
  return 'en-IN-Chirp3-HD-Aoede';
}

export function preferredStudioVoice() {
  const saved = chosenVoice ?? loadPreference(voicePreference);
  if (!saved || STUDIO_VOICE_IDS.has(saved)) {
    return saved || 'en-IN-Chirp3-HD-Aoede';
  }
  return '';
}

async function playServerSample(text, voice, rate) {
  try {
    const res = await fetch('/api/speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        ...(voice && STUDIO_VOICE_IDS.has(voice) ? { voice } : {}),
        ...(Number.isFinite(rate) ? { rate } : {})
      })
    });
    if (!res.ok) return false;
    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('json') || ctype.startsWith('text/')) return false;
    const blob = await res.blob();
    if (!blob.size) return false;
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    return await new Promise(resolve => {
      audio.onended = () => { URL.revokeObjectURL(url); resolve(true); };
      audio.onerror = () => { URL.revokeObjectURL(url); resolve(false); };
      audio.play().catch(() => { URL.revokeObjectURL(url); resolve(false); });
    });
  } catch {
    return false;
  }
}

export function speaksTypedReplies() {
  return speakTyped ?? (loadPreference(speakTypedPreference) === 'true');
}

export function bindVoicePicker(select, sample, status, typedReplies, rateInput, pitchInput, bargeInInput) {
  const render = () => {
    const voices = englishVoices();
    const option = (label, value) => {
      const item = document.createElement('option');
      item.textContent = label; item.value = value;
      return item;
    };
    select.replaceChildren(
      option('Best available (Studio HD)', ''),
      ...STUDIO_CLOUD_VOICES.map(v => option(v.label, v.id)),
      ...voices.map(voice => option(`${voice.name} (${voice.lang})`, voice.voiceURI))
    );
    const selected = preferredVoice();
    const validChoice = STUDIO_VOICE_IDS.has(selected) || voices.some(voice => voice.voiceURI === selected);
    select.value = validChoice ? selected : '';
    select.disabled = false;
    sample.disabled = false;
    const settings = voiceSettings();
    if (rateInput) rateInput.value = String(settings.rate);
    if (pitchInput) pitchInput.value = String(settings.pitch);
    status.textContent = (!select.value || STUDIO_VOICE_IDS.has(select.value))
      ? 'Studio HD human voice active for web & mobile voice chat.'
      : 'Browser local voice selected. Adjust rate and pitch below.';
  };
  select.addEventListener('change', () => {
    chosenVoice = select.value;
    status.textContent = storePreference(voicePreference, select.value) ? 'Voice applied and saved in this browser.' : 'Voice applied for this tab.';
  });
  typedReplies.checked = speaksTypedReplies();
  typedReplies.addEventListener('change', () => {
    speakTyped = typedReplies.checked;
    const saved = storePreference(speakTypedPreference, String(speakTyped));
    status.textContent = `Spoken replies for typed chat are ${speakTyped ? 'on' : 'off'}${saved ? ' in this browser' : ' for this tab'}.`;
  });
  const cues = document.getElementById('voice-cues');
  if (cues) {
    cues.checked = voiceCuesEnabled();
    cues.addEventListener('change', () => {
      const saved = storePreference(cuePreference, String(cues.checked));
      status.textContent = `Turn sounds are ${cues.checked ? 'on' : 'off'}${saved ? ' in this browser' : ' for this tab'}.`;
    });
  }
  if (bargeInInput) {
    bargeInInput.checked = bargeInEnabled();
    bargeInInput.addEventListener('change', () => {
      const saved = setBargeIn(bargeInInput.checked);
      status.textContent = bargeInInput.checked
        ? `Hands-free barge-in is on${saved ? ' in this browser' : ''}. Headphones are recommended; the mic stays live while Vantage speaks.`
        : `Hands-free barge-in is off${saved ? ' in this browser' : ''}. The mic pauses while Vantage speaks; use Stop speaking to interrupt.`;
    });
  }
  const saveProsody = () => {
    const rate = Number(rateInput?.value ?? 1);
    const pitch = Number(pitchInput?.value ?? 1);
    let saved = false;
    try {
      globalThis.localStorage?.setItem('life-os.voice-rate', String(rate));
      globalThis.localStorage?.setItem('life-os.voice-pitch', String(pitch));
      saved = true;
    } catch { /* private browsing */ }
    status.textContent = `Voice rate ${rate.toFixed(2)} and pitch ${pitch.toFixed(2)}${saved ? ' saved in this browser' : ''}.`;
  };
  rateInput?.addEventListener('change', saveProsody);
  pitchInput?.addEventListener('change', saveProsody);
  sample.addEventListener('click', async () => {
    sample.disabled = true;
    const rate = Number(rateInput?.value ?? voiceSettings().rate);
    const chosen = select.value;
    let played = false;
    if (!chosen || STUDIO_VOICE_IDS.has(chosen)) {
      played = await playServerSample(
        'Hi! This is Vantage speaking in studio high definition voice. Tell me anything you want to record or check.',
        chosen || 'en-IN-Chirp3-HD-Aoede',
        rate
      );
    }
    if (!played) {
      played = await speakLocally('Hi, this is how Vantage will sound.', {
        voiceURI: STUDIO_VOICE_IDS.has(chosen) ? undefined : chosen,
        rate,
        pitch: Number(pitchInput?.value ?? voiceSettings().pitch)
      });
    }
    status.textContent = played ? 'Voice sample played.' : 'This browser could not play that voice.';
    sample.disabled = false;
  });
  globalThis.speechSynthesis?.addEventListener('voiceschanged', render);
  render();
}

export function stopSpeaking() {
  try { globalThis.speechSynthesis?.cancel(); } catch { /* Synthesis may be unavailable. */ }
}

export function speakLocally(text, { signal, onStart, voiceURI = preferredVoice(), rate, pitch } = {}) {
  const synth = globalThis.speechSynthesis;
  const Utterance = globalThis.SpeechSynthesisUtterance;
  const voices = englishVoices();
  const voice = (voiceURI ? voices.find(item => item.voiceURI === voiceURI) : undefined) ?? voices[0];
  const settings = voiceSettings();
  const chunks = splitForSpeech(text);
  if (!synth || typeof synth.speak !== 'function' || !Utterance || signal?.aborted || !chunks.length) {
    return Promise.resolve(false);
  }
  const navLang = globalThis.navigator?.language;
  const fallbackLang = (navLang && /^en/i.test(navLang)) ? navLang : 'en-US';
  return new Promise(resolve => {
    let index = 0;
    let finished = false;
    let started = false;
    let timer;
    const finish = ok => {
      if (finished) return;
      finished = true;
      globalThis.clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(ok);
    };
    const cancel = () => {
      finish(false);
      stopSpeaking();
    };
    timer = globalThis.setTimeout(cancel, 45_000);
    const speakNext = () => {
      if (finished) return;
      if (signal?.aborted) { cancel(); return; }
      if (index >= chunks.length) { finish(true); return; }
      const utterance = new Utterance(chunks[index]);
      index += 1;
      if (voice) utterance.voice = voice;
      utterance.lang = voice?.lang || fallbackLang;
      utterance.rate = Number.isFinite(rate) ? rate : settings.rate;
      utterance.pitch = Number.isFinite(pitch) ? pitch : settings.pitch;
      utterance.onstart = () => {
        if (finished || started) return;
        started = true;
        onStart?.(voice?.name || 'System voice');
      };
      utterance.onend = () => { if (!finished) speakNext(); };
      utterance.onerror = () => { if (!finished) finish(false); };
      try {
        if (synth.paused) synth.resume?.();
        synth.speak(utterance);
      } catch { finish(false); }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    speakNext();
  });
}

export { isBackchannel, isBargeInCandidate, isStopCommand, normalizeForSpeech };
