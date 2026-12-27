import { mountHoloOrb } from '/orb-widget.js';
import { cancelSpeech, initVoices, speakWithVoice } from '/tts-voice.js';

window.addEventListener('error', (e) => {
  fetch('/api/orb/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lastEvent: 'js_error', lastError: String(e?.message || 'err') })
  }).catch(() => {});
});

const orbCanvas = document.getElementById('orbCanvas');
const orbTriggerBtn = document.getElementById('orbTriggerBtn');
const orbLabel = document.getElementById('orbLabel');

const orb = mountHoloOrb(orbCanvas);

let settings = {
  userName: 'Sir',
  speechLang: 'ta-IN',
  ttsEnabled: true,
  voiceName: '',
  hasElevenLabsVoice: false,
  wakeWordEnabled: false,
  continuousVoice: true,
  clapWakeEnabled: false,
  clapCount: 1,
  clapSensitivity: 'medium'
};
let recognition = null;
let isListening = false;
let desiredMode = 'idle'; // 'idle' | 'command' | 'wake'
let activeMode = 'idle';  // 'idle' | 'command' | 'wake'
let isSpeaking = false;
let transitionTimer = null;
let wakeBlocked = false;
let lastRecognitionError = '';
let clapCtx = null;
let clapStream = null;
let clapTimer = null;
let clapActive = false;
let muteUntil = 0;
let screenShareActive = false;
let commandSafetyTimer = null;
let commandAbortedRetries = 0;
let intentionalAbort = false;
let waitingForServerListen = false;
let standaloneGreetedDay = '';
let wakeFlushTimer = null;
let waitingResetTimer = null;
let lastWakeTriggerAt = 0;
let continuousVoiceActive = false;
let continuousNoSpeechRetries = 0;
let continuousNetworkRetries = 0;

const SILENCE_SUBMIT_MS = 2500;
let commandFinalParts = [];
let commandInterimText = '';
let commandLastFinalIdx = -1;
let commandSilenceTimer = null;
let lastReportedTranscript = '';
let lastTranscriptSentAt = 0;
let transcriptTelemetryTimer = null;

function getSpeechLang() {
  const lang = String(settings?.speechLang || '').trim();
  return lang || 'ta-IN';
}

function applyRecognitionLang() {
  if (recognition) {
    recognition.lang = getSpeechLang();
  }
}

function pickBestAlternative(seg) {
  if (!seg || !seg.length) return { transcript: '', confidence: 0 };
  let best = seg[0];
  let bestConf = typeof best?.confidence === 'number' ? best.confidence : -1;
  let bestText = String(best?.transcript || '').trim();
  for (let j = 1; j < seg.length; j++) {
    const alt = seg[j];
    const text = String(alt?.transcript || '').trim();
    if (!text) continue;
    const conf = typeof alt?.confidence === 'number' ? alt.confidence : 0;
    if (!bestText || conf > bestConf) {
      best = alt;
      bestConf = conf;
      bestText = text;
    }
  }
  return {
    transcript: bestText,
    confidence: bestConf >= 0 ? bestConf : 1
  };
}

function clearCommandSilenceTimer() {
  if (commandSilenceTimer) {
    clearTimeout(commandSilenceTimer);
    commandSilenceTimer = null;
  }
}

function getLiveCommandTranscript() {
  return [...commandFinalParts, ...(commandInterimText ? [commandInterimText] : [])]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function updateLiveTranscript(text, { force = false } = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean && (activeMode === 'command' || desiredMode === 'command')) {
    orbLabel.textContent = clean;
    orbLabel.classList.add('has-transcript');
  } else {
    orbLabel.classList.remove('has-transcript');
    if (activeMode !== 'command' && desiredMode !== 'command') {
      orbLabel.textContent = idleLabel();
    }
  }
  const now = Date.now();
  if (!force && clean === lastReportedTranscript && now - lastTranscriptSentAt < 250) return;
  if (transcriptTelemetryTimer) {
    clearTimeout(transcriptTelemetryTimer);
    transcriptTelemetryTimer = null;
  }
  const flush = () => {
    lastReportedTranscript = clean;
    lastTranscriptSentAt = Date.now();
    postOrbTelemetry({ transcript: clean, detail: clean || (activeMode === 'command' ? 'LISTENING' : idleLabel()) });
  };
  if (force || now - lastTranscriptSentAt >= 120) {
    flush();
  } else {
    transcriptTelemetryTimer = setTimeout(flush, 120);
  }
}

function resetCommandTranscript() {
  clearCommandSilenceTimer();
  commandFinalParts = [];
  commandInterimText = '';
  commandLastFinalIdx = -1;
  updateLiveTranscript('', { force: true });
}

function commitBufferedCommand() {
  clearCommandSilenceTimer();
  const combined = getLiveCommandTranscript();
  commandFinalParts = [];
  commandInterimText = '';
  commandLastFinalIdx = -1;
  if (!combined) return false;
  continuousNoSpeechRetries = 0;
  continuousNetworkRetries = 0;
  updateLiveTranscript(combined, { force: true });
  postOrbTelemetry({ lastEvent: `cmd:${combined.slice(0, 40)}` });
  desiredMode = 'idle';
  activeMode = 'idle';
  clearCommandTimer();
  intentionalAbort = true;
  try { recognition.abort(); } catch {}
  runCommand(combined);
  return true;
}

function scheduleSilenceCommit(ms = SILENCE_SUBMIT_MS) {
  clearCommandSilenceTimer();
  commandSilenceTimer = setTimeout(() => {
    commandSilenceTimer = null;
    commitBufferedCommand();
  }, ms);
}

function clearWakeFlushTimer() {
  if (wakeFlushTimer) {
    clearTimeout(wakeFlushTimer);
    wakeFlushTimer = null;
  }
}

function setWaitingForServer(active) {
  waitingForServerListen = Boolean(active);
  if (waitingResetTimer) {
    clearTimeout(waitingResetTimer);
    waitingResetTimer = null;
  }
  if (waitingForServerListen) {
    waitingResetTimer = setTimeout(() => {
      waitingResetTimer = null;
      if (waitingForServerListen) {
        waitingForServerListen = false;
        isSpeaking = false;
        setOrbState('idle', idleLabel());
        resumeAfterSpeech();
      }
    }, 20000);
  }
}

async function triggerBridgeWakeOnly() {
  clearWakeFlushTimer();
  const now = Date.now();
  if (now - lastWakeTriggerAt < 1200) return;
  lastWakeTriggerAt = now;

  // Immediate visual feedback + fast path once daily greeting has already played
  playChime();
  setOrbState('listening', 'LISTENING');
  const today = new Date().toDateString();
  const alreadyGreetedLocally = standaloneGreetedDay === today;

  if (alreadyGreetedLocally) {
    setWaitingForServer(false);
    continuousVoiceActive = settings.continuousVoice !== false;
    startCommandListening(25);
    fetch('/api/overlay/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'voice', fast: true })
    })
      .then((r) => r.json())
      .then((res) => {
        if (res?.needsGreeting) {
          setWaitingForServer(true);
        }
      })
      .catch(() => {});
    return;
  }

  setWaitingForServer(true);
  desiredMode = 'idle';
  activeMode = 'idle';
  clearCommandTimer();
  intentionalAbort = true;
  try { recognition.abort(); } catch {}
  try {
    const res = await api('/api/overlay/activate', {
      method: 'POST',
      body: JSON.stringify({ source: 'voice', fast: true })
    });
    standaloneGreetedDay = today;
    if (!res?.needsGreeting) {
      setWaitingForServer(false);
      continuousVoiceActive = settings.continuousVoice !== false;
      startCommandListening(25);
    }
  } catch {
    setWaitingForServer(false);
    continuousVoiceActive = settings.continuousVoice !== false;
    startCommandListening(25);
  }
}

function clearCommandTimer() {
  if (commandSafetyTimer) {
    clearTimeout(commandSafetyTimer);
    commandSafetyTimer = null;
  }
}

const isBridgeMode = new URLSearchParams(window.location.search).get('bridge') === '1';

function bringOrbFront(activate = true) {
  fetch('/api/orb/front', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activate, topmost: true, ensureOpen: false })
  }).catch(() => {});
}

function idleLabel() {
  return screenShareActive ? 'SHARING' : 'SIGMA';
}

function getTimeGreeting(name = settings.userName) {
  const h = new Date().getHours();
  const wish =
    h >= 5 && h < 12
      ? 'Good morning'
      : h >= 12 && h < 17
        ? 'Good afternoon'
        : h >= 17 && h < 22
          ? 'Good evening'
          : 'Good night';
  return `${wish}, ${name || 'Sir'}.`;
}

// Position Orb window cleanly only when opened directly (not hidden bridge)
if (!isBridgeMode) {
  try {
    const w = 420;
    const h = 104;
    window.resizeTo(w, h);
    window.moveTo(Math.max(0, Math.round((screen.availWidth - w) / 2)), 14);
  } catch {}
} else {
  document.body.classList.add('is-hidden');
}

async function api(url, options = {}) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...options });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

let lastPostedSiriState = '';
function postOrbTelemetry(patch = {}) {
  fetch('/api/orb/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  }).catch(() => {});
}

function setOrbState(state, text) {
  orb.setState(state);
  orbTriggerBtn.classList.remove('listening', 'thinking', 'speaking');
  if (state !== 'idle') orbTriggerBtn.classList.add(state);
  orbLabel.textContent = text || idleLabel();
  if (state !== 'listening') {
    orbLabel.classList.remove('has-transcript');
  }
  if (state !== lastPostedSiriState) {
    lastPostedSiriState = state;
    postOrbTelemetry({ state, detail: text || '', ...(state !== 'listening' ? { transcript: '' } : {}) });
  }
}

function playChime() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    const ctx = clapCtx || new AudioCtx();
    const now = ctx.currentTime;
    [523.25, 783.99, 1046.5].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.05);
      g.gain.setValueAtTime(0.001, now + i * 0.05);
      g.gain.exponentialRampToValueAtTime(0.11, now + i * 0.05 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.05 + 0.2);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + i * 0.05);
      osc.stop(now + i * 0.05 + 0.22);
    });
  } catch {}
}

function resumeAfterSpeech() {
  if (settings.wakeWordEnabled && !wakeBlocked && !isSpeaking && desiredMode !== 'command') {
    desiredMode = 'wake';
    scheduleModeTransition(450);
  }
}

function speak(text, onDone = null) {
  if (!settings.ttsEnabled || (!settings.hasElevenLabsVoice && !('speechSynthesis' in window))) {
    muteUntil = 0;
    setOrbState('idle', idleLabel());
    if (onDone) onDone();
    else resumeAfterSpeech();
    return;
  }
  isSpeaking = true;
  muteUntil = Date.now() + 14000;
  if (recognition && isListening) {
    activeMode = 'idle';
    intentionalAbort = true;
    try { recognition.abort(); } catch {}
  }
  setOrbState('speaking', 'SPEAKING');
  speakWithVoice({
    text,
    voiceName: settings.voiceName || '',
    useElevenLabs: Boolean(settings.hasElevenLabsVoice),
    rate: 1.03,
    onStart: () => {
      isSpeaking = true;
      muteUntil = Date.now() + 12000;
      setOrbState('speaking', 'SPEAKING');
    },
    onEnd: () => {
      isSpeaking = false;
      muteUntil = Date.now() + 300;
      intentionalAbort = false;
      if (onDone) {
        onDone();
      } else {
        setOrbState('idle', idleLabel());
        resumeAfterSpeech();
      }
    },
    onError: () => {
      isSpeaking = false;
      muteUntil = Date.now() + 250;
      intentionalAbort = false;
      if (onDone) {
        onDone();
      } else {
        setOrbState('idle', idleLabel());
        resumeAfterSpeech();
      }
    }
  });
}

function closeOrbWindow() {
  cancelSpeech();
  stopClap();
  if (transitionTimer) clearTimeout(transitionTimer);
  transitionTimer = null;
  desiredMode = 'idle';
  activeMode = 'idle';
  if (isListening && recognition) {
    try { recognition.stop(); } catch {}
  }
  setOrbState('idle', 'OFFLINE');
  try { window.close(); } catch {}
}

async function runCommand(text) {
  const cmd = text.trim();
  if (!cmd) return;
  desiredMode = 'idle';
  if (isBridgeMode) {
    setWaitingForServer(true);
    isSpeaking = true;
    muteUntil = Date.now() + 14000;
  }
  setOrbState('thinking', 'THINKING');
  try {
    const res = await api('/api/command', {
      method: 'POST',
      body: JSON.stringify({ input: cmd, source: 'orb', bridgeSpeak: isBridgeMode })
    });
    if (typeof res.voiceName === 'string') settings.voiceName = res.voiceName;
    if (typeof res.hasElevenLabsVoice === 'boolean') settings.hasElevenLabsVoice = res.hasElevenLabsVoice;
    if (typeof res.screenShareActive === 'boolean') screenShareActive = res.screenShareActive;
    if (res.settingsChanged && typeof res.settingsChanged === 'object') {
      Object.assign(settings, res.settingsChanged);
      applyRecognitionLang();
    }
    const spoken = res.spokenReply || res.reply;
    if (isBridgeMode) {
      continuousVoiceActive = Boolean(res.continueListening && !res.shutdownSigma);
      continuousNoSpeechRetries = 0;
      // Windows speaker playback and listen_command/resume_wake events are coordinated by server.js
      if (!settings.ttsEnabled || !spoken) {
        setWaitingForServer(false);
        isSpeaking = false;
        muteUntil = Date.now() + 250;
        if (res.shutdownSigma) setTimeout(closeOrbWindow, 250);
        else if (res.continueListening) startCommandListening();
        else {
          setOrbState('idle', idleLabel());
          resumeAfterSpeech();
        }
      } else if (res.shutdownSigma) {
        setWaitingForServer(false);
        setTimeout(closeOrbWindow, 1400);
      }
      return;
    }
    if (res.shutdownSigma) {
      continuousVoiceActive = false;
      continuousNoSpeechRetries = 0;
      speak(spoken, () => setTimeout(closeOrbWindow, 250));
      setTimeout(closeOrbWindow, 1400);
      return;
    }
    if (res.continueListening) {
      continuousVoiceActive = true;
      continuousNoSpeechRetries = 0;
      speak(spoken, () => startCommandListening());
      return;
    }
    continuousVoiceActive = false;
    continuousNoSpeechRetries = 0;
    speak(spoken);
  } catch {
    setWaitingForServer(false);
    isSpeaking = false;
    setOrbState('idle', 'OFFLINE');
    if (!isBridgeMode) speak('Sigma server is offline. Please start Sigma.');
  }
}

function scheduleModeTransition(delayMs = 45) {
  if (transitionTimer) clearTimeout(transitionTimer);
  transitionTimer = setTimeout(() => {
    transitionTimer = null;
    if (!recognition || isSpeaking || isListening) return;
    if (desiredMode === 'idle') return;
    if (desiredMode === 'wake') {
      if (!settings.wakeWordEnabled || wakeBlocked) {
        desiredMode = 'idle';
        return;
      }
      if (Date.now() < muteUntil) {
        scheduleModeTransition(Math.max(150, muteUntil - Date.now() + 60));
        return;
      }
      try {
        activeMode = 'wake';
        recognition.lang = getSpeechLang();
        recognition.maxAlternatives = 3;
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.start();
      } catch {
        activeMode = 'idle';
      }
      return;
    }
    if (desiredMode === 'command') {
      try {
        activeMode = 'command';
        recognition.lang = getSpeechLang();
        recognition.maxAlternatives = 3;
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.start();
      } catch (err) {
        postOrbTelemetry({ lastEvent: 'start_catch:command', lastError: String(err?.name || err?.message || 'start_err') });
        if (String(err?.name || '').includes('InvalidState') && commandAbortedRetries < 2) {
          commandAbortedRetries += 1;
          try { recognition.abort(); } catch {}
          scheduleModeTransition(220);
          return;
        }
        activeMode = 'idle';
        setOrbState('idle', idleLabel());
      }
    }
  }, delayMs);
}

function refreshCommandSafetyTimer() {
  clearCommandTimer();
  commandSafetyTimer = setTimeout(() => {
    if (activeMode !== 'command' || !isListening) return;
    const live = getLiveCommandTranscript();
    if (live) {
      commitBufferedCommand();
      return;
    }
    if (continuousVoiceActive) {
      desiredMode = 'command';
      try { recognition.stop(); } catch {}
      return;
    }
    desiredMode = settings.wakeWordEnabled && !wakeBlocked ? 'wake' : 'idle';
    activeMode = 'idle';
    setOrbState('idle', idleLabel());
    try { recognition.stop(); } catch {}
  }, 15000);
}

function initVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    setOrbState('idle', 'NO VOICE');
    return;
  }
  recognition = new SR();
  recognition.lang = getSpeechLang();
  recognition.maxAlternatives = 3;
  recognition.interimResults = true;
  recognition.onstart = () => {
    isListening = true;
    lastRecognitionError = '';
    commandLastFinalIdx = -1;
    activeMode = desiredMode === 'command' ? 'command' : 'wake';
    postOrbTelemetry({ lastEvent: `onstart:${activeMode}`, lastError: '' });
    if (activeMode === 'command') {
      commandAbortedRetries = 0;
      refreshCommandSafetyTimer();
      setOrbState('listening', getLiveCommandTranscript() || 'LISTENING');
    }
  };
  recognition.onaudiostart = () => {
    postOrbTelemetry({ lastEvent: `audiostart:${activeMode}` });
  };
  recognition.onspeechstart = () => {
    postOrbTelemetry({ lastEvent: `speechstart:${activeMode}` });
    if (activeMode === 'command' && commandSilenceTimer) {
      // Push commit window out so speaking again won't get cut off mid-word
      scheduleSilenceCommit(Math.max(SILENCE_SUBMIT_MS, 3500));
    }
  };
  recognition.onspeechend = () => {
    if (activeMode === 'command' && getLiveCommandTranscript()) {
      scheduleSilenceCommit(SILENCE_SUBMIT_MS);
    }
  };
  recognition.onresult = (e) => {
    if (isSpeaking || window.speechSynthesis?.speaking) return;
    if (activeMode !== 'command' && Date.now() < muteUntil) return;

    const wakeRx = /\b(?:(?:hey|hi|ok|okay|yo|hello|a|say|face)\s+(?:sigma|cigma|sagma|stigma|seagma|signal|cinema)|(?:hey|hi|ok|okay|yo|hello)?\s*sigma)\b/i;

    if (activeMode === 'command') {
      let gotCommandText = false;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const seg = e.results[i];
        const best = pickBestAlternative(seg);
        if (!best.transcript) continue;
        gotCommandText = true;
        if (seg.isFinal && i > commandLastFinalIdx) {
          commandLastFinalIdx = i;
          commandFinalParts.push(best.transcript);
        }
      }

      const interimParts = [];
      for (let k = Math.max(0, commandLastFinalIdx + 1); k < e.results.length; k++) {
        const seg = e.results[k];
        if (seg && !seg.isFinal) {
          const best = pickBestAlternative(seg);
          if (best.transcript) interimParts.push(best.transcript);
        }
      }
      commandInterimText = interimParts.join(' ').trim();

      const combinedLive = getLiveCommandTranscript();
      if (gotCommandText || combinedLive) {
        continuousNoSpeechRetries = 0;
        continuousNetworkRetries = 0;
        refreshCommandSafetyTimer();
        updateLiveTranscript(combinedLive);
        if (combinedLive) {
          scheduleSilenceCommit(SILENCE_SUBMIT_MS);
        }
      }
      return;
    }

    for (let i = e.resultIndex; i < e.results.length; i++) {
      const seg = e.results[i];
      const best = pickBestAlternative(seg);
      const trimmed = best.transcript;
      if (!trimmed) continue;

      if (activeMode === 'wake') {
        if (!seg.isFinal) {
          // Fast interim flush if user spoke bare "Hey Sigma" and paused
          if (wakeRx.test(trimmed)) {
            const afterInterim = trimmed
              .replace(/^.*?\b(?:(?:hey|hi|ok|okay|yo|hello|a|say|face)\s+)?(?:sigma|cigma|sagma|stigma|seagma|signal|cinema)[\s,.:-]*/i, '')
              .trim();
            if (!afterInterim) {
              clearWakeFlushTimer();
              wakeFlushTimer = setTimeout(() => {
                if (activeMode === 'wake' && !isSpeaking) {
                  postOrbTelemetry({ lastEvent: `wake_interim:${trimmed.slice(0, 40)}` });
                  if (isBridgeMode) triggerBridgeWakeOnly();
                  else {
                    playChime();
                    continuousVoiceActive = settings.continuousVoice !== false;
                    const today = new Date().toDateString();
                    if (standaloneGreetedDay !== today) {
                      standaloneGreetedDay = today;
                      speak(`${getTimeGreeting()} I'm listening.`, () => startCommandListening());
                    } else {
                      startCommandListening();
                    }
                  }
                }
              }, 260);
            } else {
              clearWakeFlushTimer();
            }
          }
          continue;
        }

        clearWakeFlushTimer();
        const conf = best.confidence;
        if (conf > 0 && conf < 0.35) continue;
        if (!wakeRx.test(trimmed)) continue;
        if (Date.now() - lastWakeTriggerAt < 1200) return;

        postOrbTelemetry({ lastEvent: `wake:${trimmed.slice(0, 40)}` });
        if (!isBridgeMode) bringOrbFront(true);
        const afterWake = trimmed
          .replace(/^.*?\b(?:(?:hey|hi|ok|okay|yo|hello|a|say|face)\s+)?(?:sigma|cigma|sagma|stigma|seagma|signal|cinema)[\s,.:-]*/i, '')
          .trim();
        if (
          !afterWake ||
          /^(?:wake\s+up|are\s+you\s+there|good\s+(?:morning|afternoon|evening|night))$/i.test(afterWake)
        ) {
          if (isBridgeMode) {
            triggerBridgeWakeOnly();
          } else {
            lastWakeTriggerAt = Date.now();
            playChime();
            continuousVoiceActive = settings.continuousVoice !== false;
            const today = new Date().toDateString();
            if (standaloneGreetedDay !== today) {
              standaloneGreetedDay = today;
              speak(`${getTimeGreeting()} I'm listening.`, () => startCommandListening());
            } else {
              startCommandListening();
            }
          }
        } else {
          lastWakeTriggerAt = Date.now();
          desiredMode = 'idle';
          activeMode = 'idle';
          clearCommandTimer();
          intentionalAbort = true;
          try { recognition.abort(); } catch {}
          runCommand(afterWake);
        }
        return;
      }
    }
  };
  recognition.onerror = (e) => {
    lastRecognitionError = String(e?.error || '');
    postOrbTelemetry({ lastEvent: `onerror:${activeMode}`, lastError: lastRecognitionError });
    if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(lastRecognitionError)) {
      continuousVoiceActive = false;
      continuousNoSpeechRetries = 0;
      continuousNetworkRetries = 0;
      resetCommandTranscript();
      wakeBlocked = true;
      desiredMode = 'idle';
      clearCommandTimer();
      setOrbState('idle', lastRecognitionError === 'audio-capture' ? 'NO MIC' : 'MIC BLOCKED');
      return;
    }
    if (activeMode === 'command' && ['no-speech', 'network'].includes(lastRecognitionError)) {
      if (continuousVoiceActive || commandSilenceTimer || commandFinalParts.length > 0 || commandInterimText) {
        desiredMode = 'command';
        clearCommandTimer();
        setOrbState('listening', getLiveCommandTranscript() || 'LISTENING');
        return;
      }
      continuousVoiceActive = false;
      continuousNoSpeechRetries = 0;
      continuousNetworkRetries = 0;
      desiredMode = settings.wakeWordEnabled && !wakeBlocked ? 'wake' : 'idle';
      clearCommandTimer();
      setOrbState('idle', idleLabel());
    }
  };
  recognition.onend = () => {
    isListening = false;
    const endedMode = activeMode;
    activeMode = 'idle';
    clearCommandTimer();

    const hasBufferedSpeech = Boolean(commandSilenceTimer || commandFinalParts.length || commandInterimText);
    if (desiredMode === 'command' && !isSpeaking) {
      if (intentionalAbort) {
        intentionalAbort = false;
        setOrbState('listening', getLiveCommandTranscript() || 'LISTENING');
        scheduleModeTransition(60);
        return;
      }
      if (lastRecognitionError === 'aborted' && commandAbortedRetries < 4) {
        commandAbortedRetries += 1;
        setOrbState('listening', getLiveCommandTranscript() || 'LISTENING');
        scheduleModeTransition(120);
        return;
      }
      if (
        (continuousVoiceActive || hasBufferedSpeech) &&
        (!lastRecognitionError || lastRecognitionError === 'no-speech' || lastRecognitionError === 'network')
      ) {
        const restartDelay =
          lastRecognitionError === 'network'
            ? Math.min(1800, 650 + continuousNetworkRetries * 250)
            : lastRecognitionError === 'no-speech'
              ? 250
              : 160;
        if (lastRecognitionError === 'network') {
          continuousNetworkRetries = Math.min(continuousNetworkRetries + 1, 5);
        } else {
          continuousNetworkRetries = 0;
        }
        setOrbState('listening', getLiveCommandTranscript() || 'LISTENING');
        scheduleModeTransition(restartDelay);
        return;
      }
      continuousVoiceActive = false;
      continuousNoSpeechRetries = 0;
      continuousNetworkRetries = 0;
      desiredMode = settings.wakeWordEnabled && !wakeBlocked ? 'wake' : 'idle';
    }
    intentionalAbort = false;

    if (!waitingForServerListen && !isSpeaking && !orbTriggerBtn.classList.contains('thinking') && (endedMode === 'command' || orbTriggerBtn.classList.contains('listening'))) {
      setOrbState('idle', idleLabel());
    }

    if (settings.wakeWordEnabled && !wakeBlocked && !isSpeaking && !waitingForServerListen && !orbTriggerBtn.classList.contains('thinking')) {
      desiredMode = 'wake';
      const backoff = lastRecognitionError === 'network' ? 2000 : !lastRecognitionError || lastRecognitionError === 'no-speech' ? 120 : 420;
      scheduleModeTransition(backoff);
    } else {
      desiredMode = 'idle';
    }
  };
}

function startCommandListening(startDelayMs = 15) {
  if (!recognition) return;
  muteUntil = 0;
  commandAbortedRetries = 0;
  continuousNetworkRetries = 0;
  resetCommandTranscript();
  desiredMode = 'command';
  setOrbState('listening', 'LISTENING');
  if (isListening) {
    if (activeMode === 'command') return;
    intentionalAbort = true;
    try { recognition.abort(); } catch {}
    return;
  }
  scheduleModeTransition(startDelayMs);
}

function activateVoice() {
  if (!isBridgeMode) bringOrbFront(true);
  playChime();
  if (settings.clapWakeEnabled && !clapActive) {
    startClap();
  }
  if (!recognition) return;
  if (isSpeaking) {
    cancelSpeech();
    isSpeaking = false;
    startCommandListening();
    return;
  }
  if (isListening && activeMode === 'command') {
    continuousVoiceActive = false;
    continuousNoSpeechRetries = 0;
    continuousNetworkRetries = 0;
    resetCommandTranscript();
    desiredMode = settings.wakeWordEnabled && !wakeBlocked ? 'wake' : 'idle';
    activeMode = 'idle';
    clearCommandTimer();
    setOrbState('idle', idleLabel());
    try { recognition.stop(); } catch {}
  } else {
    continuousVoiceActive = true;
    continuousNoSpeechRetries = 0;
    const today = new Date().toDateString();
    if (standaloneGreetedDay !== today) {
      standaloneGreetedDay = today;
      speak(`${getTimeGreeting()} I'm listening.`, () => startCommandListening());
    } else {
      startCommandListening();
    }
  }
}

function stopClap() {
  clapActive = false;
  if (clapTimer) clearInterval(clapTimer);
  clapTimer = null;
  if (clapStream) clapStream.getTracks().forEach((t) => t.stop());
  clapStream = null;
  if (clapCtx && clapCtx.state !== 'closed') clapCtx.close().catch(() => {});
  clapCtx = null;
}

async function startClap() {
  if (clapActive || !navigator.mediaDevices?.getUserMedia) return false;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    clapStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    clapCtx = new AudioCtx();
    if (clapCtx.state === 'suspended') await clapCtx.resume();
    const src = clapCtx.createMediaStreamSource(clapStream);
    const analyser = clapCtx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    const buf = new Float32Array(256);
    let base = 0.025;
    let lastAt = 0;
    let firstClapAt = 0;
    clapActive = true;

    clapTimer = setInterval(() => {
      if (!clapActive || !settings.clapWakeEnabled || activeMode === 'command' || desiredMode === 'command' || isSpeaking || window.speechSynthesis?.speaking || Date.now() < muteUntil) return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      let peak = 0;
      for (let i = 0; i < buf.length; i++) {
        const a = Math.abs(buf[i]);
        if (a > peak) peak = a;
        sum += a;
      }
      const avg = sum / buf.length;
      const now = Date.now();
      // Require high threshold + 2 crisp claps (200-900ms apart) so ambient noise/typing never triggers wake
      if (peak >= 0.42 && peak / Math.max(0.015, base) >= 4.5 && now - lastAt > 180) {
        lastAt = now;
        if (firstClapAt && now - firstClapAt <= 900) {
          firstClapAt = 0;
          if (!isBridgeMode) bringOrbFront(true);
          playChime();
          speak(`${getTimeGreeting()} I'm listening.`, () => startCommandListening());
        } else {
          firstClapAt = now;
        }
      } else {
        base = base * 0.9 + avg * 0.1;
      }
    }, 65);
    return true;
  } catch {
    stopClap();
    return false;
  }
}

let suppressNextClick = false;
let dragState = null;

orbTriggerBtn.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  dragState = { sx: e.screenX, sy: e.screenY, moved: false };
});

window.addEventListener('mousemove', (e) => {
  if (!dragState) return;
  const dx = e.screenX - dragState.sx;
  const dy = e.screenY - dragState.sy;
  if (!dragState.moved && Math.hypot(dx, dy) > 6) {
    dragState.moved = true;
    suppressNextClick = true;
  }
  if (dragState.moved) {
    try { window.moveBy(dx, dy); } catch {}
    dragState.sx = e.screenX;
    dragState.sy = e.screenY;
  }
});

window.addEventListener('mouseup', () => {
  dragState = null;
});

orbTriggerBtn.addEventListener('click', (e) => {
  if (suppressNextClick) {
    suppressNextClick = false;
    e.preventDefault();
    return;
  }
  activateVoice();
});
document.addEventListener('visibilitychange', () => document.body.classList.toggle('is-hidden', document.hidden));

(async function boot() {
  const instanceId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let orbChannel = null;
  if ('BroadcastChannel' in window) {
    orbChannel = new BroadcastChannel('sigma_orb_lock');
    orbChannel.onmessage = (e) => {
      if (e.data?.type === 'claim' && e.data.id !== instanceId) {
        orbChannel.close();
        closeOrbWindow();
      }
    };
    orbChannel.postMessage({ type: 'claim', id: instanceId });
  }

  initVoices();
  initVoice();
  settings = await api('/api/settings').catch(() => settings);
  applyRecognitionLang();
  if (!isBridgeMode) bringOrbFront(false);
  if (settings.clapWakeEnabled) {
    startClap();
  }
  if (settings.wakeWordEnabled) {
    desiredMode = 'wake';
    scheduleModeTransition(500);
  }
  try {
    const events = new EventSource('/api/events?role=orb');
    events.addEventListener('ready', () => setOrbState('idle', idleLabel()));
    events.addEventListener('activate', () => {
      postOrbTelemetry({ lastEvent: 'sse_activate' });
      activateVoice();
    });
    events.addEventListener('abort_wake', () => {
      setWaitingForServer(true);
      isSpeaking = false;
      clearCommandTimer();
      resetCommandTranscript();
      muteUntil = Date.now() + 9000;
      if (recognition && isListening) {
        activeMode = 'idle';
        desiredMode = 'idle';
        intentionalAbort = true;
        try { recognition.abort(); } catch {}
      }
    });
    events.addEventListener('listen_command', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      muteUntil = 0;
      intentionalAbort = false;
      continuousVoiceActive = true;
      continuousNoSpeechRetries = 0;
      postOrbTelemetry({ lastEvent: 'sse_listen_command' });
      desiredMode = 'command';
      if (recognition && isListening && activeMode !== 'command') {
        intentionalAbort = true;
        try { recognition.abort(); } catch {}
        return;
      }
      startCommandListening(60);
    });
    events.addEventListener('stop_command', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      continuousVoiceActive = false;
      continuousNoSpeechRetries = 0;
      continuousNetworkRetries = 0;
      resetCommandTranscript();
      postOrbTelemetry({ lastEvent: 'sse_stop_command' });
      desiredMode = settings.wakeWordEnabled && !wakeBlocked ? 'wake' : 'idle';
      activeMode = 'idle';
      clearCommandTimer();
      setOrbState('idle', idleLabel());
      if (recognition && isListening) {
        try { recognition.stop(); } catch {}
      }
      if (desiredMode === 'wake') scheduleModeTransition(450);
    });
    events.addEventListener('resume_wake', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      continuousVoiceActive = false;
      continuousNoSpeechRetries = 0;
      muteUntil = Date.now() + 350;
      setOrbState('idle', idleLabel());
      resumeAfterSpeech();
    });
    events.addEventListener('settings', (ev) => {
      try {
        const patch = JSON.parse(ev.data || '{}');
        Object.assign(settings, patch);
        applyRecognitionLang();
        if (settings.clapWakeEnabled && !clapActive) startClap();
        if (!settings.clapWakeEnabled && clapActive) stopClap();
        if (settings.wakeWordEnabled && !wakeBlocked && desiredMode !== 'command') {
          desiredMode = 'wake';
          scheduleModeTransition(400);
        }
        if (!settings.wakeWordEnabled && activeMode === 'wake' && recognition) {
          desiredMode = 'idle';
          activeMode = 'idle';
          try { recognition.abort(); } catch {}
        }
      } catch {}
    });
    events.addEventListener('replaced', () => {
      events.close();
      orbChannel?.close();
      closeOrbWindow();
    });
    events.addEventListener('shutdown', () => {
      events.close();
      orbChannel?.close();
      closeOrbWindow();
    });
    events.onerror = () => {
      if (events.readyState === EventSource.CLOSED) {
        setOrbState('idle', 'OFFLINE');
      }
    };
  } catch {}
  setOrbState('idle', idleLabel());
})();
