import { mountHoloOrb } from '/orb-widget.js';
import { cancelSpeech, initVoices, speakWithVoice } from '/tts-voice.js';

const orbCanvas = document.getElementById('orbCanvas');
const orbTriggerBtn = document.getElementById('orbTriggerBtn');
const orbLabel = document.getElementById('orbLabel');

const orb = mountHoloOrb(orbCanvas);

let settings = {
  userName: 'Sir',
  ttsEnabled: true,
  voiceName: '',
  hasElevenLabsVoice: false,
  wakeWordEnabled: false,
  clapWakeEnabled: false,
  clapCount: 1,
  clapSensitivity: 'medium'
};
let recognition = null;
let isListening = false;
let listenMode = 'idle'; // 'idle' | 'command' | 'wake'
let isSpeaking = false;
let wakeTimer = null;
let wakeBlocked = false;
let lastRecognitionError = '';
let clapCtx = null;
let clapStream = null;
let clapTimer = null;
let clapActive = false;
let muteUntil = 0;
let screenShareActive = false;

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

// Position Orb window cleanly in bottom-right corner above Windows taskbar
try {
  const w = 260;
  const h = 260;
  window.resizeTo(w, h);
  window.moveTo(Math.max(0, screen.availWidth - w - 12), Math.max(0, screen.availHeight - h - 12));
} catch {}

async function api(url, options = {}) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...options });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function setOrbState(state, text) {
  orb.setState(state);
  orbTriggerBtn.classList.remove('listening', 'thinking', 'speaking');
  if (state !== 'idle') orbTriggerBtn.classList.add(state);
  orbLabel.textContent = text || idleLabel();
  orbTriggerBtn.title = `SIGMA • ${text || 'ONLINE'}`;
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

function speak(text, onDone = null) {
  if (!settings.ttsEnabled || (!settings.hasElevenLabsVoice && !('speechSynthesis' in window))) {
    if (onDone) onDone();
    else scheduleWakeStandby(300);
    return;
  }
  speakWithVoice({
    text,
    voiceName: settings.voiceName || '',
    useElevenLabs: Boolean(settings.hasElevenLabsVoice),
    rate: 1.03,
    onStart: () => {
      isSpeaking = true;
      muteUntil = Date.now() + 9000;
      if (recognition && isListening) {
        listenMode = 'idle';
        try { recognition.abort(); } catch {}
      }
      setOrbState('speaking', 'SPEAKING');
    },
    onEnd: () => {
      isSpeaking = false;
      muteUntil = Date.now() + 500;
      setOrbState('idle', idleLabel());
      if (onDone) onDone();
      else scheduleWakeStandby(450);
    },
    onError: () => {
      isSpeaking = false;
      muteUntil = Date.now() + 300;
      setOrbState('idle', idleLabel());
      if (onDone) onDone();
      else scheduleWakeStandby(650);
    }
  });
}

function closeOrbWindow() {
  cancelSpeech();
  stopClap();
  if (wakeTimer) clearTimeout(wakeTimer);
  wakeTimer = null;
  listenMode = 'idle';
  if (isListening && recognition) {
    try { recognition.stop(); } catch {}
  }
  setOrbState('idle', 'OFFLINE');
  try { window.close(); } catch {}
}

async function runCommand(text) {
  const cmd = text.trim();
  if (!cmd) return;
  bringOrbFront(false);
  setOrbState('thinking', 'THINKING');
  try {
    const res = await api('/api/command', { method: 'POST', body: JSON.stringify({ input: cmd, source: 'orb' }) });
    if (typeof res.voiceName === 'string') settings.voiceName = res.voiceName;
    if (typeof res.hasElevenLabsVoice === 'boolean') settings.hasElevenLabsVoice = res.hasElevenLabsVoice;
    if (typeof res.screenShareActive === 'boolean') screenShareActive = res.screenShareActive;
    if (res.settingsChanged && typeof res.settingsChanged === 'object') {
      Object.assign(settings, res.settingsChanged);
    }
    const spoken = res.spokenReply || res.reply;
    if (res.shutdownSigma) {
      speak(spoken, () => setTimeout(closeOrbWindow, 250));
      setTimeout(closeOrbWindow, 1400);
      return;
    }
    speak(spoken);
  } catch {
    setOrbState('idle', 'OFFLINE');
    speak('Sigma server is offline. Please start Sigma.');
  }
}

function scheduleWakeStandby(delayMs = 700) {
  if (wakeTimer) clearTimeout(wakeTimer);
  wakeTimer = setTimeout(() => {
    wakeTimer = null;
    if (!settings.wakeWordEnabled || wakeBlocked || isSpeaking || isListening || listenMode === 'command' || !recognition) {
      return;
    }
    if (Date.now() < muteUntil) {
      scheduleWakeStandby(Math.max(300, muteUntil - Date.now() + 80));
      return;
    }
    try {
      listenMode = 'wake';
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.start();
    } catch {
      listenMode = 'idle';
    }
  }, delayMs);
}

function initVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  recognition = new SR();
  recognition.lang = 'en-US';
  recognition.interimResults = true;
  recognition.onstart = () => {
    isListening = true;
    lastRecognitionError = '';
    if (listenMode === 'command') {
      setOrbState('listening', 'LISTENING');
    }
  };
  recognition.onresult = (e) => {
    if (isSpeaking || window.speechSynthesis?.speaking || Date.now() < muteUntil) return;
    let t = '';
    for (let i = e.resultIndex; i < e.results.length; i++) t += e.results[i][0].transcript;
    const trimmed = t.trim();
    const isFinal = Boolean(e.results[e.results.length - 1]?.isFinal);
    if (!isFinal || !trimmed) return;

    if (listenMode === 'wake') {
      const hasWake = /\b(?:hey|hi|ok|okay|yo|hello)?\s*sigma\b|\bcome\s+(?:to\s+)?(?:the\s+)?front\b/i.test(trimmed);
      if (!hasWake) return;
      bringOrbFront(true);
      const afterWake = trimmed
        .replace(/^(?:hey|hi|ok|okay|yo|hello)?\s*sigma[\s,.:-]*/i, '')
        .trim();
      listenMode = 'idle';
      try { recognition.abort(); } catch {}
      if (!afterWake || /^(?:wake\s+up|are\s+you\s+there)$/i.test(afterWake)) {
        playChime();
        muteUntil = Date.now() + 1800;
        speak(`Yes, ${settings.userName}?`, () => startCommandListening());
      } else {
        runCommand(afterWake);
      }
      return;
    }

    listenMode = 'idle';
    runCommand(trimmed);
  };
  recognition.onerror = (e) => {
    lastRecognitionError = String(e?.error || '');
    if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(lastRecognitionError)) {
      wakeBlocked = true;
    }
    if (listenMode === 'command') {
      setOrbState('idle', idleLabel());
    }
  };
  recognition.onend = () => {
    isListening = false;
    const prevMode = listenMode;
    listenMode = 'idle';
    if (prevMode === 'command' || orbTriggerBtn.classList.contains('listening')) {
      setOrbState('idle', idleLabel());
    }
    if (settings.wakeWordEnabled && !wakeBlocked && !isSpeaking) {
      const backoff = lastRecognitionError === 'network' ? 2500 : 750;
      scheduleWakeStandby(backoff);
    }
  };
}

function startCommandListening() {
  if (!recognition) return;
  if (wakeTimer) clearTimeout(wakeTimer);
  wakeTimer = null;
  listenMode = 'command';
  if (isListening) {
    try { recognition.abort(); } catch {}
    setTimeout(() => {
      if (listenMode === 'command' && !isListening) {
        try {
          recognition.continuous = false;
          recognition.start();
        } catch {}
      }
    }, 180);
    return;
  }
  try {
    recognition.continuous = false;
    recognition.start();
  } catch {}
}

function activateVoice() {
  bringOrbFront(true);
  playChime();
  if (settings.clapWakeEnabled && !clapActive) {
    startClap();
  }
  if (!recognition) return;
  if (isListening && listenMode === 'command') {
    listenMode = 'idle';
    try { recognition.stop(); } catch {}
  } else {
    startCommandListening();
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
    let base = 0.02;
    let lastAt = 0;
    clapActive = true;

    clapTimer = setInterval(() => {
      if (!clapActive || isListening || window.speechSynthesis?.speaking || Date.now() < muteUntil) return;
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
      if (peak >= 0.28 && peak / Math.max(0.012, base) >= 3.6 && now - lastAt > 350) {
        lastAt = now;
        muteUntil = now + 2200;
        bringOrbFront(true);
        speak(`Yes, ${settings.userName}?`, activateVoice);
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

orbTriggerBtn.addEventListener('click', activateVoice);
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
  bringOrbFront(false);
  if (settings.clapWakeEnabled) {
    startClap();
  }
  if (settings.wakeWordEnabled) {
    scheduleWakeStandby(500);
  }
  try {
    const events = new EventSource('/api/events?role=orb');
    events.addEventListener('ready', () => setOrbState('idle', idleLabel()));
    events.addEventListener('settings', (ev) => {
      try {
        const patch = JSON.parse(ev.data || '{}');
        Object.assign(settings, patch);
        if (settings.clapWakeEnabled && !clapActive) startClap();
        if (!settings.clapWakeEnabled && clapActive) stopClap();
        if (settings.wakeWordEnabled && !wakeBlocked) scheduleWakeStandby(400);
        if (!settings.wakeWordEnabled && listenMode === 'wake' && recognition) {
          listenMode = 'idle';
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
