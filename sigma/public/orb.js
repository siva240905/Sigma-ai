import { cancelSpeech, initVoices, speakWithVoice } from '/tts-voice.js';
import { hasTamilScript, toThanglish } from '/thanglish.js';

window.addEventListener('error', (e) => {
  fetch('/api/orb/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lastEvent: 'js_error', lastError: String(e?.message || 'err') })
  }).catch(() => {});
});

const sigmaPill = document.getElementById('sigmaPill');
const pillClock = document.getElementById('pillClock');
const pillBattFill = document.getElementById('pillBattFill');
const pillBattText = document.getElementById('pillBattText');
const pillLive = document.getElementById('pillLive');
const stateLabel = document.getElementById('stateLabel');
const replyLine = document.getElementById('replyLine');
const talkBtn = document.getElementById('talkBtn');
const commandForm = document.getElementById('commandForm');
const commandInput = document.getElementById('commandInput');
const chatEl = document.getElementById('chat');
const langSelect = document.getElementById('langSelect');
const swatchesEl = document.getElementById('swatches');
const confirmBar = document.getElementById('confirmBar');
const confirmPrompt = document.getElementById('confirmPrompt');
const confirmYesBtn = document.getElementById('confirmYesBtn');
const confirmNoBtn = document.getElementById('confirmNoBtn');
let activeConfirmationId = '';

let settings = {
  userName: 'Sir',
  speechLang: 'ta-IN',
  accentColor: '#22d3ee',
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
let wakeNetworkErrors = 0;
let preferRecorderFallback = false;
let abortedByApp = false;
let abortFailsafeTimer = null;

const SILENCE_SUBMIT_MS = 2500;
let commandFinalParts = [];
let commandInterimText = '';
let commandLastFinalIdx = -1;
let commandSilenceTimer = null;
let lastReportedTranscript = '';
let lastReportedState = '';
let lastTranscriptSentAt = 0;
let transcriptTelemetryTimer = null;
let pillReplyTimer = null;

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
  let bestLatinText = !hasTamilScript(bestText) && /[a-z]/i.test(bestText) ? bestText : '';
  let bestLatinConf = bestLatinText ? bestConf : -1;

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
    if (!hasTamilScript(text) && /[a-z]/i.test(text) && (!bestLatinText || conf > bestLatinConf)) {
      bestLatinText = text;
      bestLatinConf = conf;
    }
  }

  // Prefer natural English/Latin alternative when confidence is close, and always convert Tamil script to Thanglish
  const chosen =
    bestLatinText && hasTamilScript(bestText) && (bestConf <= 0 || bestLatinConf >= bestConf - 0.15)
      ? bestLatinText
      : bestText;
  return {
    transcript: toThanglish(chosen),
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

function defaultLivePrompt() {
  return getSpeechLang().startsWith('ta') ? 'Kekkuren… pesunga bro' : 'Listening… speak now';
}

function clearPillReplyTimer() {
  if (pillReplyTimer) {
    clearTimeout(pillReplyTimer);
    pillReplyTimer = null;
  }
}

let currentOrbState = 'idle';
let currentLiveLabel = '';

function setPillLiveLabel(text, reason = 'update') {
  const next = String(text || '');
  currentLiveLabel = next;
  if (!pillLive) return;
  if (pillLive.textContent !== next) {
    pillLive.textContent = next;
    console.log(`[Sigma Pill] Label (${reason}):`, next || '(cleared)');
  }
}

function pushLiveOrbState(state, transcript, detail, { force = false } = {}) {
  const now = Date.now();
  const cleanTranscript = String(transcript || '').replace(/\s+/g, ' ').trim();
  if (!force && cleanTranscript === lastReportedTranscript && state === lastReportedState && now - lastTranscriptSentAt < 250) {
    return;
  }
  const sendNow = () => {
    transcriptTelemetryTimer = null;
    lastReportedTranscript = cleanTranscript;
    lastReportedState = state;
    lastTranscriptSentAt = Date.now();
    postOrbTelemetry({
      state,
      transcript: cleanTranscript,
      detail: detail || cleanTranscript || idleLabel()
    });
  };
  if (force || now - lastTranscriptSentAt >= 120) {
    if (transcriptTelemetryTimer) {
      clearTimeout(transcriptTelemetryTimer);
      transcriptTelemetryTimer = null;
    }
    sendNow();
  } else if (!transcriptTelemetryTimer) {
    transcriptTelemetryTimer = setTimeout(sendNow, Math.max(20, 120 - (now - lastTranscriptSentAt)));
  }
}

function updateLiveTranscript(text, { force = false } = {}) {
  const clean = toThanglish(String(text || '')).replace(/\s+/g, ' ').trim();
  const display = clean || (activeMode === 'command' || desiredMode === 'command' ? defaultLivePrompt() : '');
  if (sigmaPill) sigmaPill.classList.remove('has-reply');
  clearPillReplyTimer();
  setPillLiveLabel(display, clean ? 'heard' : 'listening');
  if (pillLive) {
    pillLive.classList.toggle('has-transcript', Boolean(clean));
  }
  pushLiveOrbState(
    activeMode === 'command' || desiredMode === 'command' ? 'listening' : currentOrbState || 'idle',
    clean,
    clean || (activeMode === 'command' ? 'LISTENING' : idleLabel()),
    { force }
  );
}

function showPillReply(text, { holdMs = 0 } = {}) {
  const clean = toThanglish(String(text || '')).replace(/\s+/g, ' ').trim();
  if (!clean) return;
  clearPillReplyTimer();
  if (sigmaPill) sigmaPill.classList.add('has-reply');
  if (pillLive) pillLive.classList.remove('has-transcript');
  setPillLiveLabel(clean, 'reply');
  pushLiveOrbState(currentOrbState || 'speaking', clean, clean, { force: true });
  if (holdMs > 0) {
    pillReplyTimer = setTimeout(() => {
      pillReplyTimer = null;
      if (currentOrbState !== 'listening' && currentOrbState !== 'speaking') {
        if (sigmaPill) sigmaPill.classList.remove('has-reply');
        setPillLiveLabel('', 'reply-clear');
        lastReportedTranscript = '';
        setOrbState('idle', idleLabel());
        pushLiveOrbState('idle', '', idleLabel(), { force: true });
      }
    }, holdMs);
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
  abortedByApp = true;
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
  abortedByApp = true;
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
if (isBridgeMode) {
  document.title = 'SIGMA';
}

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

if (isBridgeMode) {
  document.body.classList.add('is-hidden');
}

function tickPillClock() {
  if (!pillClock) return;
  const d = new Date();
  pillClock.textContent =
    d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric' }) +
    ' · ' +
    d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
}

function initPillClockAndBattery() {
  tickPillClock();
  setInterval(tickPillClock, 1000);
  if (navigator.getBattery) {
    navigator
      .getBattery()
      .then((b) => {
        const upd = () => {
          const pct = Math.round(b.level * 100);
          if (pillBattText) pillBattText.textContent = String(pct);
          if (pillBattFill) pillBattFill.style.width = `${pct}%`;
        };
        upd();
        b.addEventListener('levelchange', upd);
        b.addEventListener('chargingchange', upd);
      })
      .catch(() => {});
  } else {
    api('/api/telemetry')
      .then((t) => {
        const pct = Number(t?.batteryPercent ?? t?.battery?.percent);
        if (Number.isFinite(pct) && pct >= 0) {
          if (pillBattText) pillBattText.textContent = String(Math.round(pct));
          if (pillBattFill) pillBattFill.style.width = `${Math.round(pct)}%`;
        }
      })
      .catch(() => {});
  }
}

function applyAccentAndLangUi() {
  const accent = /^#[0-9a-f]{6}$/i.test(String(settings.accentColor || '')) ? settings.accentColor : '#22d3ee';
  document.documentElement.style.setProperty('--accent', accent);
  if (swatchesEl) {
    swatchesEl.querySelectorAll('.swatch').forEach((btn) => {
      const pressed = String(btn.getAttribute('data-accent') || '').toLowerCase() === accent.toLowerCase();
      btn.setAttribute('aria-pressed', String(pressed));
    });
  }
  const speechLang = getSpeechLang();
  if (langSelect) {
    if (![...langSelect.options].some((o) => o.value === speechLang)) {
      const opt = document.createElement('option');
      opt.value = speechLang;
      opt.textContent = speechLang;
      langSelect.appendChild(opt);
    }
    langSelect.value = speechLang;
  }
}

function setReplyText(text) {
  if (replyLine && text) replyLine.textContent = toThanglish(String(text));
}

function showPendingConfirmation(cfm) {
  if (!confirmBar || !cfm?.id) return;
  activeConfirmationId = String(cfm.id);
  if (confirmPrompt) confirmPrompt.textContent = toThanglish(cfm.prompt || 'Approve WhatsApp action?');
  confirmBar.classList.remove('hidden');
}

function hidePendingConfirmation() {
  activeConfirmationId = '';
  confirmBar?.classList.add('hidden');
}

async function resolvePendingConfirmation(approved) {
  const id = activeConfirmationId;
  hidePendingConfirmation();
  if (!id) return;
  setOrbState('thinking', 'WORKING');
  try {
    const res = await api('/api/task/confirm', {
      method: 'POST',
      body: JSON.stringify({ id, approved: Boolean(approved) })
    });
    if (res.reply) {
      appendChatBubble('sigma', res.reply);
      setReplyText(res.reply);
      if (isBridgeMode) showPillReply(res.reply, { holdMs: 4000 });
      else speak(res.reply);
    } else {
      setOrbState('idle', idleLabel());
    }
    if (res.settingsChanged && typeof res.settingsChanged === 'object') {
      Object.assign(settings, res.settingsChanged);
    }
  } catch (err) {
    setReplyText(`Confirmation failed: ${err.message}`);
    setOrbState('idle', idleLabel());
  }
}

function renderConversationMessages(messages) {
  if (!chatEl) return;
  chatEl.innerHTML = '';
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) {
    appendChatBubble('sigma', `Vanakkam ${settings.userName || 'Sir'}. Naan ready. Enna vishayam?`);
    return;
  }
  for (const m of list.slice(-30)) {
    appendChatBubble(m.role === 'user' ? 'you' : 'sigma', m.text || '');
  }
}

function appendChatBubble(who, text) {
  if (!chatEl || !text) return;
  const div = document.createElement('div');
  div.className = `msg ${who === 'you' ? 'you' : 'sigma'}`;
  const tag = document.createElement('span');
  tag.className = 'who';
  tag.textContent = who === 'you' ? String(settings.userName || 'YOU').toUpperCase() : 'SIGMA';
  div.appendChild(tag);
  div.appendChild(document.createTextNode(toThanglish(String(text))));
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
}

async function refreshConversationHistory() {
  try {
    const data = await api('/api/conversations');
    if (Array.isArray(data?.messages)) {
      renderConversationMessages(data.messages);
    }
  } catch {}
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
  currentOrbState = state;
  if (sigmaPill) sigmaPill.dataset.state = state;
  if (stateLabel) {
    const labels = {
      idle: screenShareActive ? 'Idle · screen sharing active' : 'Idle · tap the pill to talk',
      listening: getSpeechLang().startsWith('ta') ? 'Listening · English / Thanglish live' : 'Listening · English live',
      thinking: 'Thinking…',
      speaking: 'Speaking…'
    };
    stateLabel.textContent = text === 'NO VOICE' || text === 'MIC BLOCKED' || text === 'NO MIC' || text === 'OFFLINE'
      ? text
      : labels[state] || labels.idle;
  }
  if (talkBtn) {
    talkBtn.classList.toggle('live', state === 'listening');
    talkBtn.textContent = state === 'listening' ? '⏹ Stop' : '🎙️ Talk to Sigma';
  }
  if (state === 'listening') {
    clearPillReplyTimer();
    if (sigmaPill) sigmaPill.classList.remove('has-reply');
    const live = getLiveCommandTranscript();
    setPillLiveLabel(live || defaultLivePrompt(), live ? 'heard' : 'listening');
  } else if (state === 'idle') {
    clearPillReplyTimer();
    if (sigmaPill) sigmaPill.classList.remove('has-reply');
    if (pillLive) pillLive.classList.remove('has-transcript');
    setPillLiveLabel('', 'idle');
  } else if (state === 'thinking') {
    clearPillReplyTimer();
    if (sigmaPill) sigmaPill.classList.remove('has-reply');
    if (pillLive) pillLive.classList.remove('has-transcript');
    setPillLiveLabel('', 'thinking');
  }
  if (state !== lastPostedSiriState || (state === 'idle' && lastReportedTranscript)) {
    lastPostedSiriState = state;
    const tx = state === 'listening' ? getLiveCommandTranscript() : state === 'speaking' ? String(pillLive?.textContent || currentLiveLabel || '').trim() : '';
    pushLiveOrbState(state, tx, text || '', { force: true });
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
    if (text && !onDone) {
      if (sigmaPill) sigmaPill.dataset.state = 'idle';
      showPillReply(text, { holdMs: 3500 });
    } else {
      setOrbState('idle', idleLabel());
    }
    if (onDone) onDone();
    else resumeAfterSpeech();
    return;
  }
  isSpeaking = true;
  muteUntil = Date.now() + 14000;
  if (recognition && isListening) {
    activeMode = 'idle';
    intentionalAbort = true;
    abortedByApp = true;
    try { recognition.abort(); } catch {}
  }
  setOrbState('speaking', 'SPEAKING');
  showPillReply(text);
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
  appendChatBubble('you', cmd);
  setReplyText(`> ${cmd}`);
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
      applyAccentAndLangUi();
    }
    const spoken = res.spokenReply || res.reply;
    if (res.reply) {
      appendChatBubble('sigma', res.reply);
      setReplyText(res.reply);
    }
    if (res.pendingConfirmation?.id) {
      showPendingConfirmation(res.pendingConfirmation);
    } else {
      hidePendingConfirmation();
    }
    if (isBridgeMode) {
      continuousVoiceActive = Boolean(res.continueListening && !res.shutdownSigma);
      continuousNoSpeechRetries = 0;
      if (res.reply && settings.ttsEnabled && spoken) {
        setOrbState('speaking', 'SPEAKING');
        showPillReply(res.reply);
      }
      // Windows speaker playback and listen_command/resume_wake events are coordinated by server.js
      if (!settings.ttsEnabled || !spoken) {
        setWaitingForServer(false);
        isSpeaking = false;
        muteUntil = Date.now() + 250;
        if (res.shutdownSigma) setTimeout(closeOrbWindow, 250);
        else if (res.continueListening) startCommandListening();
        else if (res.reply) {
          setOrbState('idle', idleLabel());
          showPillReply(res.reply, { holdMs: 3500 });
          resumeAfterSpeech();
        } else {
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
    setReplyText('Sigma server is offline. Please start Sigma.');
    if (!isBridgeMode) speak('Sigma server is offline. Please start Sigma.');
  }
}

function scheduleModeTransition(delayMs = 45) {
  if (transitionTimer) clearTimeout(transitionTimer);
  transitionTimer = setTimeout(() => {
    transitionTimer = null;
    if (!recognition) initVoice();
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
      } catch (err) {
        activeMode = 'idle';
        isListening = false;
        postOrbTelemetry({ lastEvent: 'start_catch:wake', lastError: String(err?.name || err?.message || 'wake_err') });
        if (String(err?.name || '').includes('InvalidState')) {
          try { recognition.abort(); } catch {}
          scheduleModeTransition(250);
        }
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
        activeMode = 'idle';
        isListening = false;
        postOrbTelemetry({ lastEvent: 'start_catch:command', lastError: String(err?.name || err?.message || 'start_err') });
        if (commandAbortedRetries < 3) {
          commandAbortedRetries += 1;
          try { recognition.abort(); } catch {}
          scheduleModeTransition(220);
          return;
        }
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
    abortedByApp = false;
    commandLastFinalIdx = -1;
    if (abortFailsafeTimer) {
      clearTimeout(abortFailsafeTimer);
      abortFailsafeTimer = null;
    }
    activeMode = desiredMode === 'command' ? 'command' : 'wake';
    postOrbTelemetry({ lastEvent: `onstart:${activeMode}`, lastError: '' });
    if (activeMode === 'command') {
      wakeNetworkErrors = 0;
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
        updateLiveTranscript(combinedLive, { force: true });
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
          if (wakeRx.test(trimmed)) {
            updateLiveTranscript(trimmed);
          }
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
          abortedByApp = true;
          try { recognition.abort(); } catch {}
          runCommand(afterWake);
        }
        return;
      }
    }
  };
  recognition.onerror = (e) => {
    lastRecognitionError = String(e?.error || '');
    if (lastRecognitionError === 'aborted' && (intentionalAbort || abortedByApp)) {
      return;
    }
    postOrbTelemetry({ lastEvent: `onerror:${activeMode}`, lastError: lastRecognitionError });
    if (['not-allowed', 'audio-capture'].includes(lastRecognitionError)) {
      continuousVoiceActive = false;
      continuousNoSpeechRetries = 0;
      continuousNetworkRetries = 0;
      resetCommandTranscript();
      wakeBlocked = true;
      desiredMode = 'idle';
      clearCommandTimer();
      setReplyText(
        lastRecognitionError === 'audio-capture'
          ? 'Microphone kedaikala bro. Mic connect pannunga.'
          : 'Mic permission illa bro. Browser la mic allow pannitu marubadiyum try pannunga.'
      );
      setOrbState('idle', lastRecognitionError === 'audio-capture' ? 'NO MIC' : 'MIC BLOCKED');
      return;
    }
    if (lastRecognitionError === 'service-not-allowed') {
      preferRecorderFallback = true;
      if (activeMode === 'command') {
        desiredMode = 'command';
      } else {
        desiredMode = 'idle';
      }
      return;
    }
    if (activeMode === 'wake' && lastRecognitionError === 'network') {
      wakeNetworkErrors += 1;
      if (wakeNetworkErrors >= 2) {
        preferRecorderFallback = true;
      }
      return;
    }
    if (activeMode === 'command' && ['no-speech', 'network'].includes(lastRecognitionError)) {
      if (continuousVoiceActive || commandSilenceTimer || commandFinalParts.length > 0 || commandInterimText || lastRecognitionError === 'network') {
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
    if (abortFailsafeTimer) {
      clearTimeout(abortFailsafeTimer);
      abortFailsafeTimer = null;
    }
    const wasAppAbort = intentionalAbort || abortedByApp;
    intentionalAbort = false;
    abortedByApp = false;

    const hasBufferedSpeech = Boolean(commandSilenceTimer || commandFinalParts.length || commandInterimText);
    if (desiredMode === 'command' && !isSpeaking) {
      if (wasAppAbort) {
        setOrbState('listening', getLiveCommandTranscript() || 'LISTENING');
        scheduleModeTransition(40);
        return;
      }
      if (lastRecognitionError === 'service-not-allowed') {
        preferRecorderFallback = true;
        desiredMode = 'idle';
        startRecorderFallback();
        return;
      }
      if (lastRecognitionError === 'aborted' && commandAbortedRetries < 4) {
        commandAbortedRetries += 1;
        setOrbState('listening', getLiveCommandTranscript() || 'LISTENING');
        scheduleModeTransition(120);
        return;
      }
      if (
        (continuousVoiceActive || hasBufferedSpeech || lastRecognitionError === 'network') &&
        (!lastRecognitionError || lastRecognitionError === 'no-speech' || lastRecognitionError === 'network')
      ) {
        if (lastRecognitionError === 'network' && continuousNetworkRetries >= 1) {
          continuousNetworkRetries = 0;
          preferRecorderFallback = true;
          desiredMode = 'idle';
          startRecorderFallback();
          return;
        }
        const restartDelay =
          lastRecognitionError === 'network'
            ? 350
            : lastRecognitionError === 'no-speech'
              ? 220
              : 140;
        if (lastRecognitionError === 'network') {
          continuousNetworkRetries += 1;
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

    if (!waitingForServerListen && !isSpeaking && currentOrbState !== 'thinking' && (endedMode === 'command' || currentOrbState === 'listening')) {
      setOrbState('idle', idleLabel());
    }

    if (preferRecorderFallback || (endedMode === 'wake' && lastRecognitionError === 'network' && wakeNetworkErrors >= 2)) {
      desiredMode = 'idle';
      return;
    }

    if (settings.wakeWordEnabled && !wakeBlocked && !isSpeaking && !waitingForServerListen && currentOrbState !== 'thinking') {
      desiredMode = 'wake';
      const backoff = lastRecognitionError === 'network' ? 1800 : !lastRecognitionError || lastRecognitionError === 'no-speech' ? 120 : 420;
      scheduleModeTransition(backoff);
    } else {
      desiredMode = 'idle';
    }
  };
}

let fallbackRecorder = null;
let fallbackStream = null;
let fallbackChunks = [];
let fallbackStopTimer = null;
let fallbackVadCtx = null;
let fallbackVadTimer = null;
let fallbackCancel = false;
let fallbackSpeechDetected = false;

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const s = String(reader.result || '');
      const idx = s.indexOf(',');
      resolve(idx >= 0 ? s.slice(idx + 1) : s);
    };
    reader.onerror = () => reject(reader.error || new Error('Audio read error'));
    reader.readAsDataURL(blob);
  });
}

function cleanupFallbackAudio() {
  if (fallbackStopTimer) {
    clearTimeout(fallbackStopTimer);
    fallbackStopTimer = null;
  }
  if (fallbackVadTimer) {
    clearInterval(fallbackVadTimer);
    fallbackVadTimer = null;
  }
  if (fallbackVadCtx && fallbackVadCtx.state !== 'closed') {
    fallbackVadCtx.close().catch(() => {});
  }
  fallbackVadCtx = null;
  if (fallbackStream) {
    fallbackStream.getTracks().forEach((t) => t.stop());
    fallbackStream = null;
  }
}

function stopRecorderFallback(cancel = false) {
  fallbackCancel = Boolean(cancel);
  if (fallbackRecorder && fallbackRecorder.state === 'recording') {
    try {
      fallbackRecorder.stop();
      return true;
    } catch {}
  }
  cleanupFallbackAudio();
  return false;
}

async function startRecorderFallback() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    setReplyText('Voice recognition unavailable in this browser. Type your command below or open in Chrome/Edge.');
    setOrbState('idle', 'NO VOICE');
    return false;
  }
  if (fallbackRecorder && fallbackRecorder.state === 'recording') {
    stopRecorderFallback(!fallbackSpeechDetected);
    return true;
  }
  try {
    fallbackStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    fallbackChunks = [];
    fallbackCancel = false;
    fallbackSpeechDetected = false;

    const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((m) =>
      MediaRecorder.isTypeSupported?.(m)
    ) || '';
    fallbackRecorder = mimeType ? new MediaRecorder(fallbackStream, { mimeType }) : new MediaRecorder(fallbackStream);
    fallbackRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) fallbackChunks.push(e.data);
    };
    fallbackRecorder.onstop = async () => {
      const wasCancelled = fallbackCancel;
      const hadSpeech = fallbackSpeechDetected;
      const recType = fallbackRecorder?.mimeType || 'audio/webm';
      const chunks = fallbackChunks.slice();
      fallbackChunks = [];
      fallbackRecorder = null;
      cleanupFallbackAudio();

      if (wasCancelled || !chunks.length) {
        setOrbState('idle', idleLabel());
        return;
      }
      if (!hadSpeech && chunks.reduce((a, b) => a + b.size, 0) < 2400) {
        setReplyText('No speech heard — speak closer to your mic or tap the pill again.');
        setOrbState('idle', idleLabel());
        return;
      }
      setOrbState('thinking', 'TRANSCRIBING');
      setPillLiveLabel('Transcribing voice...', 'heard');
      pushLiveOrbState('thinking', 'Transcribing voice...', 'TRANSCRIBING', { force: true });
      try {
        const blob = new Blob(chunks, { type: recType });
        const audioBase64 = await blobToBase64(blob);
        const res = await api('/api/transcribe', {
          method: 'POST',
          body: JSON.stringify({ audioBase64, mimeType: recType })
        });
        const tx = toThanglish(String(res.transcript || '').trim());
        if (tx) {
          setPillLiveLabel(tx, 'heard');
          runCommand(tx);
        } else {
          setReplyText('No speech detected. Try speaking again or typing below.');
          setOrbState('idle', idleLabel());
        }
      } catch (err) {
        setReplyText(`Voice transcribe failed: ${err.message}`);
        setOrbState('idle', idleLabel());
      }
    };

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        fallbackVadCtx = new AudioCtx();
        if (fallbackVadCtx.state === 'suspended') await fallbackVadCtx.resume();
        const src = fallbackVadCtx.createMediaStreamSource(fallbackStream);
        const analyser = fallbackVadCtx.createAnalyser();
        analyser.fftSize = 512;
        src.connect(analyser);
        const buf = new Float32Array(analyser.fftSize);
        let noiseFloor = 0.008;
        let speechFrames = 0;
        let silenceStartedAt = 0;
        const startedAt = Date.now();

        fallbackVadTimer = setInterval(() => {
          if (!fallbackRecorder || fallbackRecorder.state !== 'recording') return;
          analyser.getFloatTimeDomainData(buf);
          let sq = 0;
          for (let i = 0; i < buf.length; i++) sq += buf[i] * buf[i];
          const rms = Math.sqrt(sq / buf.length);
          const now = Date.now();
          const threshold = Math.max(0.018, noiseFloor * 2.4);

          if (rms >= threshold) {
            speechFrames += 1;
            silenceStartedAt = 0;
            if (!fallbackSpeechDetected && speechFrames >= 3) {
              fallbackSpeechDetected = true;
              const heardMsg = 'Listening… voice detected';
              setPillLiveLabel(heardMsg, 'heard');
              pushLiveOrbState('listening', heardMsg, 'LISTENING', { force: true });
            }
          } else {
            noiseFloor = noiseFloor * 0.92 + rms * 0.08;
            if (fallbackSpeechDetected) {
              if (!silenceStartedAt) silenceStartedAt = now;
              if (now - silenceStartedAt >= 1650) {
                stopRecorderFallback(false);
              }
            } else if (now - startedAt >= 10000) {
              stopRecorderFallback(true);
            }
          }
        }, 60);
      }
    } catch {}

    setOrbState('listening', 'LISTENING');
    setPillLiveLabel(defaultLivePrompt(), 'listening');
    postOrbTelemetry({ lastEvent: 'recorder_fallback:start', lastError: '' });
    fallbackRecorder.start(250);
    fallbackStopTimer = setTimeout(() => {
      if (fallbackRecorder && fallbackRecorder.state === 'recording') {
        stopRecorderFallback(!fallbackSpeechDetected);
      }
    }, 12000);
    return true;
  } catch (err) {
    cleanupFallbackAudio();
    const name = String(err?.name || '');
    const msg =
      name === 'NotAllowedError' || name === 'PermissionDeniedError'
        ? 'Mic permission illa bro. Browser URL bar la mic allow pannunga.'
        : name === 'NotFoundError' || name === 'DevicesNotFoundError'
          ? 'Microphone kedaikala bro. Mic connect pannunga.'
          : `Mic access blocked: ${err.message}`;
    setReplyText(msg);
    setOrbState('idle', name === 'NotFoundError' ? 'NO MIC' : 'MIC BLOCKED');
    postOrbTelemetry({ lastEvent: 'recorder_fallback:error', lastError: name || err.message });
    return false;
  }
}

function startCommandListening(startDelayMs = 15) {
  wakeBlocked = false;
  if (preferRecorderFallback || !recognition) {
    startRecorderFallback();
    return;
  }
  muteUntil = 0;
  commandAbortedRetries = 0;
  continuousNetworkRetries = 0;
  resetCommandTranscript();
  desiredMode = 'command';
  setOrbState('listening', 'LISTENING');
  if (isListening) {
    if (activeMode === 'command') return;
    intentionalAbort = true;
    abortedByApp = true;
    try { recognition.abort(); } catch {}
    if (abortFailsafeTimer) clearTimeout(abortFailsafeTimer);
    abortFailsafeTimer = setTimeout(() => {
      abortFailsafeTimer = null;
      if (desiredMode === 'command' && activeMode !== 'command' && !isSpeaking && isListening) {
        isListening = false;
        intentionalAbort = false;
        abortedByApp = false;
        scheduleModeTransition(20);
      }
    }, 850);
    return;
  }
  scheduleModeTransition(startDelayMs);
}

function activateVoice() {
  wakeBlocked = false;
  setWaitingForServer(false);
  if (isBridgeMode) bringOrbFront(true);
  playChime();
  if (settings.clapWakeEnabled && !clapActive) {
    startClap();
  }
  if (fallbackRecorder && fallbackRecorder.state === 'recording') {
    stopRecorderFallback(!fallbackSpeechDetected);
    return;
  }
  if (!recognition) initVoice();
  if (preferRecorderFallback || !recognition) {
    continuousVoiceActive = true;
    continuousNoSpeechRetries = 0;
    const today = new Date().toDateString();
    if (standaloneGreetedDay !== today) {
      standaloneGreetedDay = today;
      speak(`${getTimeGreeting()} I'm listening.`, () => startRecorderFallback());
    } else {
      startRecorderFallback();
    }
    return;
  }
  if (isSpeaking) {
    cancelSpeech();
    isSpeaking = false;
    startCommandListening();
    return;
  }
  if ((isListening && activeMode === 'command') || (desiredMode === 'command' && currentOrbState === 'listening')) {
    const pendingText = getLiveCommandTranscript();
    continuousVoiceActive = false;
    continuousNoSpeechRetries = 0;
    continuousNetworkRetries = 0;
    if (pendingText) {
      commitBufferedCommand();
      return;
    }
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

sigmaPill?.addEventListener('click', () => activateVoice());
talkBtn?.addEventListener('click', () => activateVoice());

commandForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  const cmd = String(commandInput?.value || '').trim();
  if (!cmd) return;
  if (commandInput) commandInput.value = '';
  if (isListening && activeMode === 'command') {
    continuousVoiceActive = false;
    resetCommandTranscript();
    desiredMode = 'idle';
    activeMode = 'idle';
    clearCommandTimer();
    intentionalAbort = true;
    abortedByApp = true;
    try { recognition.abort(); } catch {}
  }
  runCommand(cmd);
});

langSelect?.addEventListener('change', async () => {
  const speechLang = langSelect.value || 'ta-IN';
  settings.speechLang = speechLang;
  applyRecognitionLang();
  api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ speechLang })
  }).catch(() => {});
  if (activeMode === 'command' || activeMode === 'wake') {
    const wasCommand = activeMode === 'command';
    intentionalAbort = true;
    abortedByApp = true;
    try { recognition.abort(); } catch {}
    if (wasCommand) startCommandListening(80);
  }
});

swatchesEl?.addEventListener('click', (e) => {
  const btn = e.target.closest('.swatch');
  if (!btn) return;
  const accentColor = btn.getAttribute('data-accent');
  if (!accentColor) return;
  settings.accentColor = accentColor;
  applyAccentAndLangUi();
  api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ accentColor })
  }).catch(() => {});
});

confirmYesBtn?.addEventListener('click', () => resolvePendingConfirmation(true));
confirmNoBtn?.addEventListener('click', () => resolvePendingConfirmation(false));

document.addEventListener('visibilitychange', () => document.body.classList.toggle('is-hidden', document.hidden));

(async function boot() {
  const instanceId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const sseRole = isBridgeMode ? 'orb' : 'pill';
  const lockChannelName = isBridgeMode ? 'sigma_orb_bridge_lock' : 'sigma_pill_tab_lock';
  let orbChannel = null;
  if ('BroadcastChannel' in window) {
    orbChannel = new BroadcastChannel(lockChannelName);
    orbChannel.onmessage = (e) => {
      if (e.data?.type === 'claim' && e.data.id !== instanceId) {
        orbChannel.close();
        if (isBridgeMode) closeOrbWindow();
        else {
          stopClap();
          stopRecorderFallback(true);
          desiredMode = 'idle';
          activeMode = 'idle';
          if (recognition && isListening) {
            abortedByApp = true;
            try { recognition.abort(); } catch {}
          }
          setOrbState('idle', idleLabel());
        }
      }
    };
    orbChannel.postMessage({ type: 'claim', id: instanceId });
  }

  initPillClockAndBattery();
  initVoices();
  initVoice();
  settings = await api('/api/settings').catch(() => settings);
  applyRecognitionLang();
  applyAccentAndLangUi();
  setOrbState('idle', idleLabel());
  if (!isBridgeMode) {
    refreshConversationHistory();
  }
  if (settings.clapWakeEnabled) {
    startClap();
  }
  if (settings.wakeWordEnabled && (isBridgeMode || !preferRecorderFallback)) {
    desiredMode = 'wake';
    scheduleModeTransition(500);
  }
  try {
    const events = new EventSource(`/api/events?role=${sseRole}`);
    events.addEventListener('ready', () => setOrbState('idle', idleLabel()));
    events.addEventListener('activate', (ev) => {
      let payload = {};
      try { payload = JSON.parse(ev?.data || '{}'); } catch {}
      if (payload.source === 'local_wake' && (activeMode === 'command' || fallbackRecorder?.state === 'recording')) {
        return;
      }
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
        abortedByApp = true;
        try { recognition.abort(); } catch {}
      }
    });
    events.addEventListener('listen_command', () => {
      wakeBlocked = false;
      setWaitingForServer(false);
      isSpeaking = false;
      muteUntil = 0;
      intentionalAbort = false;
      abortedByApp = false;
      continuousVoiceActive = true;
      continuousNoSpeechRetries = 0;
      postOrbTelemetry({ lastEvent: 'sse_listen_command' });
      desiredMode = 'command';
      if (preferRecorderFallback || !recognition) {
        startRecorderFallback();
        return;
      }
      if (recognition && isListening && activeMode !== 'command') {
        intentionalAbort = true;
        abortedByApp = true;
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
      desiredMode = settings.wakeWordEnabled && !wakeBlocked && !preferRecorderFallback ? 'wake' : 'idle';
      activeMode = 'idle';
      clearCommandTimer();
      stopRecorderFallback(true);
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
        applyAccentAndLangUi();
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
    events.addEventListener('confirmation', (ev) => {
      try {
        const cfm = JSON.parse(ev.data || '{}');
        if (cfm?.id) showPendingConfirmation(cfm);
      } catch {}
    });
    events.addEventListener('whatsapp_screen', (ev) => {
      try {
        const info = JSON.parse(ev.data || '{}');
        if (info?.message) {
          setReplyText(info.message);
          appendChatBubble('sigma', info.message);
          showPillReply(info.message, { holdMs: 5000 });
        }
      } catch {}
    });
    events.addEventListener('status', (ev) => {
      try {
        const st = JSON.parse(ev.data || '{}');
        if (st?.status === 'Working' && st?.currentAction && stateLabel && currentOrbState === 'thinking') {
          stateLabel.textContent = toThanglish(st.currentAction);
        }
      } catch {}
    });
    events.addEventListener('conversation', () => {
      if (!isBridgeMode) refreshConversationHistory();
    });
    events.addEventListener('replaced', () => {
      events.close();
      orbChannel?.close();
      if (isBridgeMode) closeOrbWindow();
      else {
        stopClap();
        stopRecorderFallback(true);
        desiredMode = 'idle';
        activeMode = 'idle';
        if (recognition && isListening) {
          abortedByApp = true;
          try { recognition.abort(); } catch {}
        }
        setOrbState('idle', idleLabel());
      }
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
})();
