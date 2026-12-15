import { mountHoloOrb } from '/orb-widget.js';
import { cancelSpeech, initVoices, speakWithVoice } from '/tts-voice.js';

const orbCanvas = document.getElementById('orbCanvas');
const orbTriggerBtn = document.getElementById('orbTriggerBtn');
const orbLabel = document.getElementById('orbLabel');
const hudCard = document.getElementById('hudCard');
const statusDot = document.getElementById('statusDot');
const liveStatusPill = document.getElementById('liveStatusPill');
const taskActionText = document.getElementById('taskActionText');
const taskBadge = document.getElementById('taskBadge');
const taskProgressBar = document.getElementById('taskProgressBar');
const replyBox = document.getElementById('replyBox');
const compactToggleBtn = document.getElementById('compactToggleBtn');
const chatSelect = document.getElementById('chatSelect');
const newChatBtn = document.getElementById('newChatBtn');
const voiceBtn = document.getElementById('voiceBtn');
const screenBtn = document.getElementById('screenBtn');
const cmdForm = document.getElementById('cmdForm');
const cmdInput = document.getElementById('cmdInput');

const orb = mountHoloOrb(orbCanvas);

let settings = { userName: 'Sir', ttsEnabled: true, voiceName: '', hasElevenLabsVoice: false, clapWakeEnabled: false, clapCount: 1, clapSensitivity: 'medium' };
let recognition = null;
let isListening = false;
let clapCtx = null;
let clapStream = null;
let clapTimer = null;
let clapActive = false;
let muteUntil = 0;
let screenShareActive = false;
let activeConversationId = '';

function idleLabel() {
  return screenShareActive ? 'SHARING' : 'SIGMA';
}

// Position HUD window cleanly in bottom-right corner above Windows taskbar
try {
  const w = 360;
  const h = 480;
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
  if (liveStatusPill && text) liveStatusPill.textContent = text;
  if (statusDot) {
    const colors = {
      listening: '#38d9ff',
      thinking: '#f5f5f5',
      speaking: '#34d399',
      idle: '#d4d4d4'
    };
    statusDot.style.background = colors[state] || '#d4d4d4';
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

function speak(text, onDone = null) {
  if (!settings.ttsEnabled || (!settings.hasElevenLabsVoice && !('speechSynthesis' in window))) {
    if (onDone) onDone();
    return;
  }
  speakWithVoice({
    text,
    voiceName: settings.voiceName || '',
    useElevenLabs: Boolean(settings.hasElevenLabsVoice),
    rate: 1.03,
    onStart: () => {
      muteUntil = Date.now() + 9000;
      setOrbState('speaking', 'SPEAKING');
    },
    onEnd: () => {
      muteUntil = Date.now() + 500;
      setOrbState('idle', idleLabel());
      if (onDone) onDone();
    },
    onError: () => {
      muteUntil = Date.now() + 300;
      setOrbState('idle', idleLabel());
      if (onDone) onDone();
    }
  });
}

function closeOrbWindow() {
  cancelSpeech();
  stopClap();
  if (isListening && recognition) {
    try { recognition.stop(); } catch {}
  }
  setOrbState('idle', 'OFFLINE');
  try { window.close(); } catch {}
}

async function refreshConversations() {
  try {
    const data = await api('/api/conversations');
    if (chatSelect && Array.isArray(data.conversations)) {
      chatSelect.innerHTML = '';
      for (const c of data.conversations) {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = `${c.title} (${c.messageCount})`;
        if (data.activeConversation && c.id === data.activeConversation.id) opt.selected = true;
        chatSelect.appendChild(opt);
      }
    }
    if (data.activeConversation) activeConversationId = data.activeConversation.id;
    if (replyBox && Array.isArray(data.messages) && data.messages.length) {
      replyBox.textContent = data.messages
        .slice(-8)
        .map((m) => `[${m.role === 'user' ? 'You' : 'SIGMA'}] ${m.content}`)
        .join('\n\n');
      replyBox.scrollTop = replyBox.scrollHeight;
    }
  } catch {}
}

async function runCommand(text) {
  const cmd = text.trim();
  if (!cmd) return;
  setOrbState('thinking', 'THINKING');
  if (taskActionText) taskActionText.textContent = `Running: ${cmd}`;
  if (taskProgressBar) taskProgressBar.style.width = '25%';
  try {
    const res = await api('/api/command', {
      method: 'POST',
      body: JSON.stringify({ input: cmd, source: 'orb', conversationId: activeConversationId })
    });
    if (res.conversationId) activeConversationId = res.conversationId;
    if (typeof res.voiceName === 'string') settings.voiceName = res.voiceName;
    if (typeof res.hasElevenLabsVoice === 'boolean') settings.hasElevenLabsVoice = res.hasElevenLabsVoice;
    if (typeof res.screenShareActive === 'boolean') screenShareActive = res.screenShareActive;
    if (replyBox && res.reply) {
      const prev = replyBox.textContent && !replyBox.textContent.startsWith('SIGMA online.') ? `${replyBox.textContent}\n\n` : '';
      replyBox.textContent = `${prev}[You] ${cmd}\n\n[SIGMA] ${res.reply}`.slice(-6000);
      replyBox.scrollTop = replyBox.scrollHeight;
    }
    if (taskProgressBar) taskProgressBar.style.width = '100%';
    if (taskBadge) taskBadge.textContent = res.verified === false ? 'ERROR' : 'VERIFIED';
    if (res.shutdownSigma) {
      speak(res.spokenReply || res.reply, () => setTimeout(closeOrbWindow, 250));
      setTimeout(closeOrbWindow, 1400);
      return;
    }
    speak(res.spokenReply || res.reply);
  } catch {
    setOrbState('idle', 'OFFLINE');
    if (replyBox) replyBox.textContent = 'Sigma server is offline. Please start Sigma.';
    speak('Sigma server is offline. Please start Sigma.');
  }
}

function initVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  recognition = new SR();
  recognition.lang = 'en-US';
  recognition.interimResults = true;
  recognition.onstart = () => {
    isListening = true;
    setOrbState('listening', 'LISTENING');
  };
  recognition.onresult = (e) => {
    if (window.speechSynthesis?.speaking || Date.now() < muteUntil) return;
    let t = '';
    for (let i = e.resultIndex; i < e.results.length; i++) t += e.results[i][0].transcript;
    if (e.results[e.results.length - 1].isFinal && t.trim()) {
      runCommand(t.trim());
    }
  };
  recognition.onerror = () => setOrbState('idle', 'SIGMA');
  recognition.onend = () => {
    isListening = false;
    if (orbTriggerBtn.classList.contains('listening')) {
      setOrbState('idle', 'SIGMA');
    }
  };
}

function activateVoice() {
  playChime();
  if (settings.clapWakeEnabled && !clapActive) {
    startClap();
  }
  if (!recognition) return;
  if (isListening) recognition.stop();
  else {
    try { recognition.start(); } catch {}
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
voiceBtn?.addEventListener('click', activateVoice);
screenBtn?.addEventListener('click', () => runCommand('see my screen and reply'));
compactToggleBtn?.addEventListener('click', () => {
  const isCompact = hudCard.classList.toggle('compact');
  compactToggleBtn.textContent = isCompact ? 'Expand' : 'Compact';
});
newChatBtn?.addEventListener('click', async () => {
  const d = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ action: 'new' }) }).catch(() => null);
  if (d?.activeConversation) {
    activeConversationId = d.activeConversation.id;
    if (replyBox) replyBox.textContent = 'New conversation started.';
    refreshConversations();
  }
});
chatSelect?.addEventListener('change', async () => {
  if (!chatSelect.value) return;
  await api('/api/conversations', { method: 'POST', body: JSON.stringify({ action: 'switch', id: chatSelect.value }) }).catch(() => null);
  refreshConversations();
});
cmdForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  const val = cmdInput.value.trim();
  if (!val) return;
  cmdInput.value = '';
  runCommand(val);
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
  await refreshConversations();
  if (settings.clapWakeEnabled) {
    startClap();
  }
  try {
    const events = new EventSource('/api/events?role=orb');
    events.addEventListener('ready', () => setOrbState('idle', 'SIGMA'));
    events.addEventListener('conversation', () => refreshConversations());
    events.addEventListener('status', (e) => {
      try {
        const d = JSON.parse(e.data);
        if (liveStatusPill && d.status) liveStatusPill.textContent = d.status;
        if (taskActionText && d.currentAction) taskActionText.textContent = d.currentAction;
      } catch {}
    });
    events.addEventListener('task', (e) => {
      try {
        const d = JSON.parse(e.data);
        if (taskProgressBar && typeof d.progress === 'number') taskProgressBar.style.width = `${d.progress}%`;
        if (taskActionText && d.currentAction) taskActionText.textContent = d.currentAction;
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
  setOrbState('idle', 'SIGMA');
})();
