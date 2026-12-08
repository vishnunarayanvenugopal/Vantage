import { flushSpeech, playVoiceCue } from './personal-speech.js';

const STATE_LABELS = {
  listening: 'Listening · speak anytime',
  hearing: 'Hearing you…',
  sending: 'Sending note…',
  thinking: 'Thinking…',
  speaking: 'Vantage is speaking',
  held: 'Mic paused · tap orb to resume',
  error: 'Voice paused · tap to retry or type'
};

const WAIT_STEPS = [
  { atMs: 0, text: 'Got it · understanding your note…' },
  { atMs: 1200, text: 'Checking your tables & goals…' },
  { atMs: 2800, text: 'Almost ready · preparing spoken reply…' }
];

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  return el;
}

function createVoiceOnlyIcon() {
  const svg = svgEl('svg', {
    viewBox: '0 0 24 24',
    'aria-hidden': 'true',
    focusable: 'false'
  });
  svg.append(
    svgEl('circle', { cx: '12', cy: '12', r: '3.2' }),
    svgEl('path', { d: 'M6.8 8.2a6.5 6.5 0 0 0 0 7.6M17.2 8.2a6.5 6.5 0 0 1 0 7.6' }),
    svgEl('path', { d: 'M4.2 5.6a10 10 0 0 0 0 12.8M19.8 5.6a10 10 0 0 1 0 12.8' })
  );
  return svg;
}

function createNode(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function latestSpokenCaption(historyEl) {
  if (!historyEl) {
    return document.getElementById('compose-reply-live')?.textContent?.trim() || '';
  }
  const replies = historyEl.querySelectorAll('.conversation-reply');
  const lastReply = replies.length ? replies[replies.length - 1] : null;
  const raw = (
    lastReply?.dataset?.spoken ||
    lastReply?.querySelector('.conversation-text')?.textContent ||
    document.getElementById('compose-reply-live')?.textContent ||
    ''
  ).trim();
  if (!raw) return '';
  const sentences = raw.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length <= 2 && raw.length <= 220) return raw;
  const latest = sentences[sentences.length - 1] || raw;
  return latest.length <= 220 ? latest : `${latest.slice(0, 217).trimEnd()}…`;
}

function liveActivityStepText(historyEl) {
  if (!historyEl) return '';
  const activeSteps = historyEl.querySelectorAll('.activity-step.is-live');
  if (!activeSteps.length) return '';
  return activeSteps[activeSteps.length - 1].textContent?.trim() || '';
}

function microStepForElapsed(elapsedMs, historyEl) {
  const liveStep = liveActivityStepText(historyEl);
  if (liveStep) return liveStep;
  let chosen = WAIT_STEPS[0].text;
  for (const step of WAIT_STEPS) {
    if (elapsedMs >= step.atMs) chosen = step.text;
  }
  return chosen;
}

export function initVoiceLive() {
  if (typeof document === 'undefined') return;
  const composeVoice = document.getElementById('compose-voice');
  const composeForm = document.getElementById('compose-form');
  const micBtn = document.getElementById('compose-mic');
  const centerMic = document.getElementById('compose-mic-center');
  const transcriptEl = document.getElementById('compose-transcript');
  if (!composeVoice || !composeForm || !micBtn || !centerMic || !transcriptEl) return;
  if (composeVoice.dataset.vlBound === 'true') return;
  composeVoice.dataset.vlBound = 'true';

  const dock = composeVoice.closest('.conversation-dock');
  const historyEl = document.getElementById('compose-history');
  const stageEl = document.getElementById('compose-stage');
  const speechStopBtn = document.getElementById('compose-speech-stop');
  const micStage = composeVoice.querySelector('.compose-mic-stage');
  const voiceActions = composeVoice.querySelector('.compose-voice-actions');

  let pendingFullscreen = false;
  let waitStartMs = 0;
  let waitTimerId = null;
  let thinkingCueTimerId = null;
  let thinkingCuePlayed = false;

  // 1. Voice-only screen quick launch button next to #compose-mic
  let voiceOnlyBtn = document.getElementById('compose-voice-only-btn');
  if (!voiceOnlyBtn) {
    voiceOnlyBtn = createNode('button', 'quiet compose-icon-button vl-voice-only-btn');
    voiceOnlyBtn.id = 'compose-voice-only-btn';
    voiceOnlyBtn.type = 'button';
    voiceOnlyBtn.setAttribute('aria-label', 'Voice-only screen');
    voiceOnlyBtn.title = 'Voice-only screen';
    voiceOnlyBtn.append(createVoiceOnlyIcon());
    micBtn.insertAdjacentElement('afterend', voiceOnlyBtn);
  }

  // 2. Top bar inside #compose-voice: state pill + fullscreen toggle
  const topbar = createNode('div', 'vl-topbar');
  const statePill = createNode('div', 'vl-state-pill');
  const stateDot = createNode('span', 'vl-state-dot');
  stateDot.setAttribute('aria-hidden', 'true');
  const stateLabel = createNode('span', 'vl-state-label', STATE_LABELS.listening);
  statePill.append(stateDot, stateLabel);

  const fullscreenToggle = createNode('button', 'quiet vl-fullscreen-toggle', 'Full screen');
  fullscreenToggle.id = 'vl-fullscreen-toggle';
  fullscreenToggle.type = 'button';
  fullscreenToggle.setAttribute('aria-pressed', 'false');
  fullscreenToggle.setAttribute('aria-label', 'Full screen voice mode');
  topbar.append(statePill, fullscreenToggle);
  composeVoice.prepend(topbar);

  // 3. Luminous orb rings around #compose-mic-center
  if (micStage && !micStage.querySelector('.vl-orb-wrap')) {
    const orbWrap = createNode('div', 'vl-orb-wrap');
    const ring1 = createNode('span', 'vl-orb-ring vl-ring-1');
    const ring2 = createNode('span', 'vl-orb-ring vl-ring-2');
    const ring3 = createNode('span', 'vl-orb-ring vl-ring-3');
    const core = createNode('span', 'vl-orb-core');
    ring1.setAttribute('aria-hidden', 'true');
    ring2.setAttribute('aria-hidden', 'true');
    ring3.setAttribute('aria-hidden', 'true');
    core.setAttribute('aria-hidden', 'true');
    centerMic.parentNode.insertBefore(orbWrap, centerMic);
    orbWrap.append(ring1, ring2, ring3, core, centerMic);
  }

  // 4. Wait-delay progress bar + elapsed timer + status micro-steps
  const waitProgress = createNode('div', 'vl-wait-progress');
  waitProgress.hidden = true;
  const waitHead = createNode('div', 'vl-wait-head');
  const waitStepEl = createNode('span', 'vl-wait-step', WAIT_STEPS[0].text);
  const waitTimerEl = createNode('span', 'vl-wait-timer', '0.0s');
  waitHead.append(waitStepEl, waitTimerEl);
  const waitTrack = createNode('div', 'vl-wait-track');
  waitTrack.setAttribute('aria-hidden', 'true');
  const waitShimmer = createNode('span', 'vl-wait-shimmer');
  waitTrack.append(waitShimmer);
  waitProgress.append(waitHead, waitTrack);
  if (micStage) {
    micStage.insertAdjacentElement('afterend', waitProgress);
  } else {
    transcriptEl.insertAdjacentElement('beforebegin', waitProgress);
  }

  // 5. Assistant spoken caption during `speaking` (tap to interrupt)
  const assistantCaption = createNode('div', 'vl-assistant-caption');
  assistantCaption.hidden = true;
  assistantCaption.setAttribute('role', 'button');
  assistantCaption.tabIndex = 0;
  assistantCaption.setAttribute('aria-label', 'Assistant reply — tap to stop speaking');
  const captionKicker = createNode('span', 'vl-caption-kicker', 'Vantage · tap to interrupt');
  const captionText = createNode('p', 'vl-caption-text', '');
  assistantCaption.append(captionKicker, captionText);
  transcriptEl.insertAdjacentElement('afterend', assistantCaption);

  // 6. "Send now" quick-action button during `hearing`
  const sendNowBtn = createNode('button', 'vl-send-now', 'Send now');
  sendNowBtn.id = 'vl-send-now';
  sendNowBtn.type = 'button';
  sendNowBtn.hidden = true;
  if (voiceActions) {
    if (speechStopBtn && speechStopBtn.parentNode === voiceActions) {
      voiceActions.insertBefore(sendNowBtn, speechStopBtn);
    } else {
      voiceActions.prepend(sendNowBtn);
    }
  }

  function syncFullscreenUi(active) {
    composeVoice.classList.toggle('is-voice-fullscreen', active);
    dock?.classList.toggle('vl-fullscreen-active', active);
    document.body?.classList.toggle('vl-voice-fullscreen-open', active);
    fullscreenToggle.textContent = active ? 'Minimize to chat' : 'Full screen';
    fullscreenToggle.setAttribute('aria-pressed', active ? 'true' : 'false');
    fullscreenToggle.setAttribute('aria-label', active ? 'Minimize to chat' : 'Full screen voice mode');
  }

  function setFullscreen(active) {
    syncFullscreenUi(Boolean(active) && !composeVoice.hidden);
  }

  function updateWaitUi() {
    if (waitTimerId === null) return;
    const elapsedMs = Math.max(0, performance.now() - waitStartMs);
    waitTimerEl.textContent = `${(elapsedMs / 1000).toFixed(1)}s`;
    waitStepEl.textContent = microStepForElapsed(elapsedMs, historyEl);
  }

  function clearThinkingCueTimer() {
    if (thinkingCueTimerId !== null) {
      globalThis.clearTimeout(thinkingCueTimerId);
      thinkingCueTimerId = null;
    }
  }

  function stopWaitCycle() {
    if (waitTimerId !== null) {
      globalThis.clearInterval(waitTimerId);
      waitTimerId = null;
    }
    clearThinkingCueTimer();
    thinkingCuePlayed = false;
    waitProgress.hidden = true;
    waitTimerEl.textContent = '0.0s';
  }

  function syncWaitCycle(state) {
    const waiting = !composeVoice.hidden && (state === 'sending' || state === 'thinking');
    if (!waiting) {
      stopWaitCycle();
      return;
    }
    if (waitTimerId === null) {
      waitStartMs = performance.now();
      thinkingCuePlayed = false;
      waitProgress.hidden = false;
      waitStepEl.textContent = microStepForElapsed(0, historyEl);
      waitTimerEl.textContent = '0.0s';
      waitTimerId = globalThis.setInterval(updateWaitUi, 100);
    } else {
      updateWaitUi();
    }
    if (state === 'thinking') {
      if (!thinkingCuePlayed && thinkingCueTimerId === null) {
        thinkingCueTimerId = globalThis.setTimeout(() => {
          thinkingCueTimerId = null;
          if (!composeVoice.hidden && composeVoice.dataset.voiceState === 'thinking' && !thinkingCuePlayed) {
            thinkingCuePlayed = true;
            playVoiceCue('thinking');
          }
        }, 900);
      }
    } else {
      clearThinkingCueTimer();
    }
  }

  function syncCaption(state) {
    if (composeVoice.hidden || state !== 'speaking') {
      assistantCaption.hidden = true;
      captionText.textContent = '';
      return;
    }
    const text = latestSpokenCaption(historyEl);
    captionText.textContent = text;
    assistantCaption.hidden = !text;
  }

  function syncSendNow(state) {
    const hasTranscript = Boolean(transcriptEl.textContent?.trim());
    sendNowBtn.hidden = composeVoice.hidden || state !== 'hearing' || !hasTranscript;
  }

  function syncVoiceUi() {
    if (composeVoice.hidden) {
      setFullscreen(false);
      stopWaitCycle();
      assistantCaption.hidden = true;
      sendNowBtn.hidden = true;
      return;
    }
    if (pendingFullscreen) {
      pendingFullscreen = false;
      setFullscreen(true);
    }
    const state = composeVoice.dataset.voiceState || 'listening';
    stateLabel.textContent = STATE_LABELS[state] || STATE_LABELS.listening;
    syncWaitCycle(state);
    syncCaption(state);
    syncSendNow(state);
  }

  function interruptSpeechNow() {
    if (composeVoice.hidden || composeVoice.dataset.voiceState !== 'speaking') return;
    if (speechStopBtn) speechStopBtn.click();
  }

  // Event listeners
  voiceOnlyBtn.addEventListener('click', () => {
    pendingFullscreen = true;
    micBtn.click();
    if (!composeVoice.hidden) {
      pendingFullscreen = false;
      setFullscreen(true);
    }
  });

  fullscreenToggle.addEventListener('click', () => {
    const next = !composeVoice.classList.contains('is-voice-fullscreen');
    setFullscreen(next);
  });

  sendNowBtn.addEventListener('click', () => {
    const text = transcriptEl.textContent?.trim() || '';
    if (!text) return;
    const flushed = flushSpeech();
    if (!flushed) {
      const requestInput = document.getElementById('compose-request');
      if (requestInput) {
        requestInput.value = text;
        transcriptEl.textContent = '';
        composeForm.requestSubmit();
      }
    }
    syncSendNow(composeVoice.dataset.voiceState || 'listening');
  });

  assistantCaption.addEventListener('click', interruptSpeechNow);
  assistantCaption.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      interruptSpeechNow();
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !composeVoice.hidden && composeVoice.classList.contains('is-voice-fullscreen')) {
      setFullscreen(false);
    }
  });

  // MutationObservers
  const voiceObserver = new globalThis.MutationObserver(() => {
    syncVoiceUi();
  });
  voiceObserver.observe(composeVoice, {
    attributes: true,
    attributeFilter: ['hidden', 'data-voice-state', 'class']
  });

  const transcriptObserver = new globalThis.MutationObserver(() => {
    syncSendNow(composeVoice.dataset.voiceState || 'listening');
  });
  transcriptObserver.observe(transcriptEl, {
    childList: true,
    characterData: true,
    subtree: true
  });

  if (stageEl) {
    const stageObserver = new globalThis.MutationObserver(() => {
      if (!composeVoice.hidden) updateWaitUi();
    });
    stageObserver.observe(stageEl, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true
    });
  }

  if (historyEl) {
    const historyObserver = new globalThis.MutationObserver(() => {
      if (composeVoice.hidden) return;
      const state = composeVoice.dataset.voiceState || 'listening';
      if (state === 'sending' || state === 'thinking') updateWaitUi();
      if (state === 'speaking') syncCaption(state);
    });
    historyObserver.observe(historyEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'data-spoken']
    });
  }

  syncVoiceUi();

  // Instant voice triggers (no "Hey Siri" needed):
  // 1. Mobile Shake-to-Talk (DeviceMotionEvent, opt-in via Settings or localStorage)
  // 2. Desktop/Mac quick hotkey: Alt+V to toggle live voice mode
  const SHAKE_KEY = 'vantage_shake_to_talk_v1';
  let lastShakeAt = 0;
  let shakeListening = false;

  const triggerVoiceStart = () => {
    if (!composeVoice.hidden) return;
    const voiceBtn = document.getElementById('compose-voice-only-btn') || micBtn;
    if (voiceBtn) {
      playVoiceCue?.('start');
      voiceBtn.click();
    }
  };

  const onDeviceMotion = event => {
    const acc = event.accelerationIncludingGravity || event.acceleration;
    if (!acc) return;
    const mag = Math.hypot(acc.x || 0, acc.y || 0, acc.z || 0);
    // ~24 m/s^2 total (gravity ~9.8 + brisk shake ~15+) with 1.8s cooldown
    if (mag >= 24 && Date.now() - lastShakeAt > 1800) {
      lastShakeAt = Date.now();
      if (document.visibilityState === 'visible') triggerVoiceStart();
    }
  };

  const enableShakeListener = async interactive => {
    if (shakeListening || typeof globalThis.addEventListener !== 'function') return true;
    const DME = globalThis.DeviceMotionEvent;
    if (DME && typeof DME.requestPermission === 'function') {
      if (!interactive) return false;
      try {
        const perm = await DME.requestPermission();
        if (perm !== 'granted') return false;
      } catch {
        return false;
      }
    }
    globalThis.addEventListener('devicemotion', onDeviceMotion, { passive: true });
    shakeListening = true;
    return true;
  };

  const disableShakeListener = () => {
    if (!shakeListening) return;
    globalThis.removeEventListener('devicemotion', onDeviceMotion);
    shakeListening = false;
  };

  const shakeToggle = document.getElementById('voice-shake-toggle');
  const shakeStatus = document.getElementById('voice-shake-status');
  const savedShake = (() => {
    try { return globalThis.localStorage.getItem(SHAKE_KEY) === '1'; } catch { return false; }
  })();
  if (shakeToggle) {
    shakeToggle.checked = savedShake;
    if (savedShake) void enableShakeListener(false);
    shakeToggle.addEventListener('change', async () => {
      if (shakeToggle.checked) {
        const ok = await enableShakeListener(true);
        if (!ok) {
          shakeToggle.checked = false;
          if (shakeStatus) shakeStatus.textContent = 'Motion permission was not granted by the browser.';
          return;
        }
        try { globalThis.localStorage.setItem(SHAKE_KEY, '1'); } catch { /* ignore */ }
        if (shakeStatus) shakeStatus.textContent = 'Shake-to-talk enabled — shake your phone while Vantage is open to start listening.';
      } else {
        disableShakeListener();
        try { globalThis.localStorage.setItem(SHAKE_KEY, '0'); } catch { /* ignore */ }
        if (shakeStatus) shakeStatus.textContent = 'Shake-to-talk turned off.';
      }
    });
  } else if (savedShake) {
    void enableShakeListener(false);
  }

  document.addEventListener('keydown', event => {
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'v') {
      event.preventDefault();
      if (composeVoice.hidden) triggerVoiceStart();
      else setFullscreen(false);
    }
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initVoiceLive(), { once: true });
  } else {
    initVoiceLive();
  }
}
