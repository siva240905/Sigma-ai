import { mountHoloOrb } from '/orb-widget.js';
import { initVoices, speakWithVoice } from '/tts-voice.js';

const orb = mountHoloOrb(document.getElementById('phoneOrbCanvas'));
const orbBtn = document.getElementById('orbBtn');
const orbStatus = document.getElementById('orbStatus');
const replyBox = document.getElementById('replyBox');
const cmdForm = document.getElementById('cmdForm');
const cmdInput = document.getElementById('cmdInput');
const micBtn = document.getElementById('micBtn');
const ttsBtn = document.getElementById('ttsBtn');
const contactsBtn = document.getElementById('contactsBtn');
const contactsFileInput = document.getElementById('contactsFileInput');
const modeBtn = document.getElementById('modeBtn');
const lockBtn = document.getElementById('lockBtn');
const brainSelect = document.getElementById('brainSelect');
const brainBadge = document.getElementById('brainBadge');
const pinGate = document.getElementById('pinGate');
const pinForm = document.getElementById('pinForm');
const pinInput = document.getElementById('pinInput');
const pinError = document.getElementById('pinError');
const linkState = document.getElementById('linkState');
const actionBanner = document.getElementById('actionBanner');
const actionLink = document.getElementById('actionLink');
const dismissActionBtn = document.getElementById('dismissActionBtn');
const playerCard = document.getElementById('playerCard');
const playerTitle = document.getElementById('playerTitle');
const playerYtLink = document.getElementById('playerYtLink');
const closePlayerBtn = document.getElementById('closePlayerBtn');
const playerBody = document.getElementById('playerBody');

let phonePin = localStorage.getItem('sigma_phone_pin') || '';
let ttsOn = localStorage.getItem('sigma_phone_tts') !== '0';
let sigmaMode = localStorage.getItem('sigma_phone_mode') === 'pc' ? 'pc' : 'mobile';
let voiceName = localStorage.getItem('sigma_voice_name') || '';
let hasElevenLabsVoice = false;
let recognition = null;
let isListening = false;
let phoneEvents = null;
let httpsPort = 4443;
let preferAudioRecorder = false;
let mediaRecorder = null;
let audioStream = null;
let audioChunks = [];
let recordStopTimer = null;

function setOrb(state, text) {
  orb.setState(state);
  orbBtn.classList.remove('listening', 'thinking', 'speaking');
  if (state !== 'idle') orbBtn.classList.add(state);
  orbStatus.textContent = text || 'SIGMA';
}

function updateTtsLabel() {
  ttsBtn.textContent = `TTS: ${ttsOn ? 'ON' : 'OFF'}`;
}

function updateModeUi() {
  const isMobile = sigmaMode === 'mobile';
  modeBtn.textContent = isMobile ? 'MOBILE' : 'PC';
  cmdInput.placeholder = isMobile ? 'Ask Sigma Mobile...' : 'Send command to your PC...';
  document.querySelectorAll('.q-btn').forEach((btn) => {
    if (!btn.dataset.mobileLabel) btn.dataset.mobileLabel = btn.textContent;
    if (!btn.dataset.mobileCmd) btn.dataset.mobileCmd = btn.dataset.cmd || '';
    if (isMobile) {
      btn.textContent = btn.dataset.mobileLabel;
      btn.dataset.activeCmd = btn.dataset.mobileCmd;
    } else {
      const pcCmd = btn.dataset.pcCmd || btn.dataset.mobileCmd;
      btn.textContent = pcCmd === 'lock pc' ? 'Lock PC' : pcCmd === 'mute' ? 'Mute / Unmute' : pcCmd.replace(/\b\w/g, (c) => c.toUpperCase());
      btn.dataset.activeCmd = pcCmd;
    }
  });
}

function updateBrainUi({ brainMode, brainUsed, brainModel } = {}) {
  if (brainSelect && typeof brainMode === 'string' && ['auto', 'gemini', 'ollama'].includes(brainMode)) {
    brainSelect.value = brainMode;
  }
  if (!brainBadge) return;
  brainBadge.classList.remove('gemini', 'ollama');
  if (brainUsed === 'gemini') {
    brainBadge.textContent = `ANSWERED BY: GEMINI${brainModel ? ` (${brainModel})` : ''}`;
    brainBadge.classList.add('gemini');
  } else if (brainUsed === 'ollama') {
    brainBadge.textContent = `ANSWERED BY: OLLAMA${brainModel ? ` (${brainModel})` : ' (qwen2.5:1.5b)'}`;
    brainBadge.classList.add('ollama');
  } else if (brainUsed === 'local') {
    brainBadge.textContent = `ANSWERED BY: LOCAL CORE (BRAIN: ${(brainSelect?.value || 'auto').toUpperCase()})`;
  } else if (brainSelect) {
    brainBadge.textContent = `BRAIN: ${brainSelect.value.toUpperCase()}`;
  }
}

function speak(text) {
  if (!ttsOn || (!hasElevenLabsVoice && !('speechSynthesis' in window))) return;
  speakWithVoice({
    text,
    voiceName,
    useElevenLabs: hasElevenLabsVoice,
    pin: phonePin,
    rate: 1.03,
    onStart: () => setOrb('speaking', 'SPEAKING'),
    onEnd: () => setOrb('idle', 'SIGMA'),
    onError: () => setOrb('idle', 'SIGMA')
  });
}

async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (phonePin) headers['x-sigma-pin'] = phonePin;
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    pinGate.classList.remove('hidden');
    throw new Error('PIN required');
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function sendCommand(text) {
  const cmd = text.trim();
  if (!cmd) return;
  setOrb('thinking', 'THINKING');
  replyBox.textContent = `> ${cmd}\nProcessing...`;
  try {
    const res = await api('/api/command', {
      method: 'POST',
      body: JSON.stringify({ input: cmd, source: 'phone', mode: sigmaMode })
    });
    if (typeof res.voiceName === 'string') {
      voiceName = res.voiceName;
      localStorage.setItem('sigma_voice_name', voiceName);
    }
    if (typeof res.hasElevenLabsVoice === 'boolean') hasElevenLabsVoice = res.hasElevenLabsVoice;
    if (res.settingsChanged?.brainMode) {
      updateBrainUi({ brainMode: res.settingsChanged.brainMode, brainUsed: res.brainUsed, brainModel: res.brainModel });
    } else {
      updateBrainUi({ brainMode: res.brainMode, brainUsed: res.brainUsed, brainModel: res.brainModel });
    }
    replyBox.textContent = res.reply;
    if (res.phoneAction?.type !== 'play_song') speak(res.reply);
    if (res.phoneAction) handlePcAction(res.phoneAction, { fromSelf: true });
    if (!ttsOn || res.phoneAction?.type === 'play_song') setOrb('idle', 'SIGMA');
  } catch (err) {
    replyBox.textContent = err.message;
    setOrb('idle', 'SIGMA');
  }
}

function isPlainHttpHost() {
  return location.protocol === 'http:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1';
}

function getHttpsPhoneUrl() {
  if (!httpsPort) return null;
  return `https://${location.hostname}:${httpsPort}${location.pathname}`;
}

function showHttpsMicPrompt() {
  const httpsUrl = getHttpsPhoneUrl();
  if (httpsUrl) {
    actionLink.href = httpsUrl;
    actionLink.removeAttribute('target');
    actionLink.textContent = 'TAP HERE TO OPEN HTTPS (ENABLE MIC)';
    actionBanner.classList.remove('hidden');
  }
  replyBox.textContent = 'Mobile Chrome blocks mic on http://. Tap "OPEN HTTPS" above, tap Advanced -> Proceed once, then tap MIC.';
}

function showCertTrustPrompt() {
  actionLink.href = '/sigma-ca.cer';
  actionLink.removeAttribute('target');
  actionLink.textContent = 'DOWNLOAD SIGMA CA CERT (TRUST HTTPS)';
  actionBanner.classList.remove('hidden');
  replyBox.textContent =
    `Chrome still blocks mic on untrusted self-signed HTTPS. Quick fix: download sigma-ca.cer above & install in Android Settings -> Install CA Certificate, OR open chrome://flags/#unsafely-treat-insecure-origin-as-secure, enable it, and add ${location.origin}`;
}

async function sendRecordedAudio(blob, mimeType) {
  setOrb('thinking', 'THINKING');
  replyBox.textContent = 'Transcribing voice...';
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read recorded audio'));
      reader.readAsDataURL(blob);
    });
    const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
    const res = await api('/api/voice/audio', {
      method: 'POST',
      body: JSON.stringify({ audioBase64: base64, mimeType: mimeType || blob.type || 'audio/webm', source: 'phone', mode: sigmaMode })
    });
    if (typeof res.voiceName === 'string') {
      voiceName = res.voiceName;
      localStorage.setItem('sigma_voice_name', voiceName);
    }
    if (typeof res.hasElevenLabsVoice === 'boolean') hasElevenLabsVoice = res.hasElevenLabsVoice;
    replyBox.textContent = res.transcript ? `> ${res.transcript}\n${res.reply}` : res.reply;
    speak(res.reply);
    if (res.phoneAction) handlePcAction(res.phoneAction, { fromSelf: true });
    if (!ttsOn) setOrb('idle', 'SIGMA');
  } catch (err) {
    replyBox.textContent = `Voice error: ${err.message}`;
    setOrb('idle', 'SIGMA');
  }
}

function stopAudioRecording() {
  if (recordStopTimer) {
    clearTimeout(recordStopTimer);
    recordStopTimer = null;
  }
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    try { mediaRecorder.stop(); } catch {}
  }
  micBtn.textContent = 'MIC';
}

async function startAudioRecording() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    if (isPlainHttpHost()) {
      showHttpsMicPrompt();
    } else if (!window.isSecureContext) {
      showCertTrustPrompt();
    } else {
      replyBox.textContent = 'Audio recording is unavailable on this browser. Use keyboard voice dictation in the box below.';
      cmdInput.focus();
    }
    return;
  }
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    stopAudioRecording();
    return;
  }
  try {
    audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks = [];
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
    const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
    mediaRecorder = mimeType ? new MediaRecorder(audioStream, { mimeType }) : new MediaRecorder(audioStream);
    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) audioChunks.push(e.data);
    };
    mediaRecorder.onstop = () => {
      if (audioStream) audioStream.getTracks().forEach((t) => t.stop());
      audioStream = null;
      micBtn.textContent = 'MIC';
      const chunks = audioChunks.slice();
      audioChunks = [];
      if (chunks.length) {
        const blob = new Blob(chunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        sendRecordedAudio(blob, mediaRecorder.mimeType || 'audio/webm');
      } else {
        setOrb('idle', 'SIGMA');
      }
    };
    mediaRecorder.start();
    micBtn.textContent = 'STOP';
    setOrb('listening', 'RECORDING');
    replyBox.textContent = 'Listening... Speak your command, then tap STOP (or wait 8s).';
    recordStopTimer = setTimeout(stopAudioRecording, 8000);
  } catch (err) {
    if (audioStream) audioStream.getTracks().forEach((t) => t.stop());
    audioStream = null;
    micBtn.textContent = 'MIC';
    setOrb('idle', 'SIGMA');
    replyBox.textContent = `Mic permission denied (${err.name || err.message}). Allow Microphone for this HTTPS site in browser Site Settings.`;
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
    setOrb('listening', 'LISTENING');
  };
  recognition.onresult = (e) => {
    let t = '';
    for (let i = e.resultIndex; i < e.results.length; i++) t += e.results[i][0].transcript;
    replyBox.textContent = t || '...';
    if (e.results[e.results.length - 1].isFinal && t.trim()) {
      sendCommand(t.trim());
    }
  };
  recognition.onerror = (e) => {
    isListening = false;
    if (isPlainHttpHost()) {
      showHttpsMicPrompt();
      setOrb('idle', 'SIGMA');
      return;
    }
    if (['not-allowed', 'service-not-allowed', 'network', 'audio-capture'].includes(e.error) && navigator.mediaDevices?.getUserMedia) {
      preferAudioRecorder = true;
      startAudioRecording();
      return;
    }
    if (!window.isSecureContext) {
      showCertTrustPrompt();
      setOrb('idle', 'SIGMA');
      return;
    }
    replyBox.textContent = `Mic error (${e.error}). Tap MIC again or type below.`;
    setOrb('idle', 'SIGMA');
  };
  recognition.onend = () => {
    isListening = false;
    if (orbBtn.classList.contains('listening') && (!mediaRecorder || mediaRecorder.state !== 'recording')) {
      setOrb('idle', 'SIGMA');
    }
  };
}

function triggerMic() {
  if (isPlainHttpHost()) {
    showHttpsMicPrompt();
    return;
  }
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    stopAudioRecording();
    return;
  }
  if (preferAudioRecorder || !recognition) {
    startAudioRecording();
    return;
  }
  if (isListening) recognition.stop();
  else {
    try {
      recognition.start();
    } catch {
      preferAudioRecorder = true;
      startAudioRecording();
    }
  }
}

orbBtn.addEventListener('click', triggerMic);
micBtn.addEventListener('click', triggerMic);

cmdForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const v = cmdInput.value;
  cmdInput.value = '';
  sendCommand(v);
});

document.querySelectorAll('.q-btn').forEach((b) => {
  b.addEventListener('click', () => sendCommand(b.dataset.activeCmd || b.dataset.cmd || ''));
});

modeBtn.addEventListener('click', () => {
  sigmaMode = sigmaMode === 'mobile' ? 'pc' : 'mobile';
  localStorage.setItem('sigma_phone_mode', sigmaMode);
  updateModeUi();
  if (linkState.classList.contains('online')) {
    setOnlineBadge(true);
  }
  replyBox.textContent =
    sigmaMode === 'mobile'
      ? 'Switched to Sigma Mobile mode (apps & calls open directly on your phone).'
      : 'Switched to PC Remote mode (commands target your Windows PC).';
});

ttsBtn.addEventListener('click', () => {
  ttsOn = !ttsOn;
  localStorage.setItem('sigma_phone_tts', ttsOn ? '1' : '0');
  updateTtsLabel();
});

async function importFromPhonePicker() {
  const picked = await navigator.contacts.select(['name', 'tel', 'email'], { multiple: true });
  const mapped = (picked || [])
    .map((c) => ({
      name: (c.name || [])[0] || '',
      phone: (c.tel || [])[0] || '',
      email: (c.email || [])[0] || ''
    }))
    .filter((c) => c.name && (c.phone || c.email));
  if (!mapped.length) {
    replyBox.textContent = 'No contacts selected from phone picker.';
    return;
  }
  const res = await api('/api/contacts/import', {
    method: 'POST',
    body: JSON.stringify({ contacts: mapped })
  });
  replyBox.textContent = `Imported ${res.added} new and updated ${res.updated} Google/phone contacts (Total: ${res.contactsCount}).`;
  speak(`Synced ${res.total} contacts.`);
}

contactsBtn.addEventListener('click', async () => {
  if ('contacts' in navigator && 'ContactsManager' in window) {
    try {
      await importFromPhonePicker();
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }
  try {
    const status = await api('/api/google/contacts/status');
    if (status.connected) {
      replyBox.textContent = 'Syncing Google Contacts...';
      const syncRes = await api('/api/google/contacts/sync', { method: 'POST' });
      replyBox.textContent = `Synced Google Contacts: ${syncRes.added} new, ${syncRes.updated} updated (Total: ${syncRes.contactsCount}).`;
      speak(`Synced ${syncRes.total} Google contacts.`);
      return;
    }
  } catch {}
  replyBox.textContent = 'Select a Google Contacts .csv or Android .vcf export file to import all contacts into Sigma.';
  contactsFileInput.value = '';
  contactsFileInput.click();
});

contactsFileInput.addEventListener('change', async () => {
  const file = contactsFileInput.files?.[0];
  if (!file) return;
  replyBox.textContent = `Importing ${file.name}...`;
  try {
    const rawText = await file.text();
    const res = await api('/api/contacts/import', {
      method: 'POST',
      body: JSON.stringify({ rawText, fileName: file.name })
    });
    replyBox.textContent = `Imported ${res.added} new and updated ${res.updated} contacts from ${file.name} (Total: ${res.contactsCount}).`;
    speak(`Imported ${res.total} contacts.`);
  } catch (err) {
    replyBox.textContent = `Contact import failed: ${err.message}`;
  }
});

lockBtn.addEventListener('click', () => {
  pinError.textContent = '';
  pinGate.classList.remove('hidden');
});

function playRingTone() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [660, 880, 660, 880].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.frequency.setValueAtTime(freq, now + i * 0.22);
      g.gain.setValueAtTime(0.001, now + i * 0.22);
      g.gain.exponentialRampToValueAtTime(0.2, now + i * 0.22 + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.22 + 0.2);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + i * 0.22);
      osc.stop(now + i * 0.22 + 0.21);
    });
  } catch {}
}

function buildMobileOpenHref(payload) {
  if (!payload?.url) return '#';
  if (payload.androidPackage && /Android/i.test(navigator.userAgent)) {
    try {
      const parsed = new URL(payload.url);
      const scheme = parsed.protocol.replace(':', '');
      return `intent://${parsed.host}${parsed.pathname}${parsed.search}#Intent;scheme=${scheme};package=${payload.androidPackage};S.browser_fallback_url=${encodeURIComponent(payload.url)};end`;
    } catch {}
  }
  return payload.url;
}

function stopInAppPlayer() {
  playerBody.innerHTML = '';
  playerCard.classList.add('hidden');
}

function playSongInApp(payload) {
  stopInAppPlayer();
  playerTitle.textContent = payload.title || payload.query || 'Playing Song';
  const ytHref = buildMobileOpenHref({ url: payload.url, androidPackage: payload.androidPackage });
  playerYtLink.href = ytHref;
  if (ytHref.startsWith('intent:')) playerYtLink.removeAttribute('target');
  else playerYtLink.target = '_blank';

  if (payload.videoId) {
    const iframe = document.createElement('iframe');
    iframe.src = `https://www.youtube.com/embed/${encodeURIComponent(payload.videoId)}?autoplay=1&playsinline=1&rel=0`;
    iframe.allow = 'autoplay; encrypted-media; picture-in-picture';
    iframe.allowFullscreen = true;
    playerBody.appendChild(iframe);
  }
  playerCard.classList.remove('hidden');
}

function handlePcAction(payload, { fromSelf = false } = {}) {
  if (!payload || !payload.type) return;
  const prefix = fromSelf ? 'Sigma Mobile' : 'PC Sigma';
  if (navigator.vibrate) {
    navigator.vibrate(payload.type === 'ring' ? [400, 200, 400, 200, 400] : [180]);
  }

  if (payload.type === 'stop_song') {
    stopInAppPlayer();
    return;
  }
  if (payload.type === 'play_song') {
    playSongInApp(payload);
    return;
  }
  if (payload.type === 'call' && payload.phone) {
    const telHref = `tel:${payload.phone}`;
    actionLink.href = telHref;
    actionLink.removeAttribute('target');
    actionLink.textContent = `TAP TO DIAL ${payload.name || payload.phone} (${payload.phone})`;
    actionBanner.classList.remove('hidden');
    replyBox.textContent = `${prefix} -> Dialing ${payload.name || payload.phone} (${payload.phone})...`;
    if (!fromSelf) speak(`Dialing ${payload.name || payload.phone}`);
    window.location.href = telHref;
  } else if (payload.type === 'sms' && payload.phone) {
    const smsHref = `sms:${payload.phone}${payload.message ? `?body=${encodeURIComponent(payload.message)}` : ''}`;
    actionLink.href = smsHref;
    actionLink.removeAttribute('target');
    actionLink.textContent = `TAP TO SMS ${payload.name || payload.phone}`;
    actionBanner.classList.remove('hidden');
    replyBox.textContent = `${prefix} -> SMS to ${payload.name || payload.phone}`;
    window.location.href = smsHref;
  } else if (payload.type === 'open_url' && payload.url) {
    const launchHref = buildMobileOpenHref(payload);
    actionLink.href = launchHref;
    if (launchHref.startsWith('intent:') || launchHref.startsWith('tel:') || launchHref.startsWith('sms:')) {
      actionLink.removeAttribute('target');
    } else {
      actionLink.target = '_blank';
    }
    actionLink.textContent = `TAP TO OPEN ${payload.label || payload.url}`;
    actionBanner.classList.remove('hidden');
    replyBox.textContent = `${prefix} -> Opening ${payload.label || payload.url}`;
    if (launchHref.startsWith('intent:') || launchHref.startsWith('tel:') || launchHref.startsWith('sms:')) {
      window.location.href = launchHref;
    } else {
      window.open(launchHref, '_blank');
    }
  } else if (payload.type === 'ring') {
    playRingTone();
    actionLink.href = '#';
    actionLink.textContent = 'FIND PHONE ALERT ACTIVE';
    actionBanner.classList.remove('hidden');
    replyBox.textContent = 'PC Sigma is ringing your phone!';
    speak('Here I am!');
  } else if (payload.type === 'notify' && payload.message) {
    replyBox.textContent = `PC Sigma: ${payload.message}`;
    speak(payload.message);
  }
}

let reconnectTimer = null;

function setOnlineBadge(online) {
  if (online) {
    linkState.textContent = sigmaMode === 'mobile' ? 'ONLINE' : 'PC LINKED';
    linkState.classList.add('online');
  } else {
    linkState.textContent = 'RECONNECTING';
    linkState.classList.remove('online');
  }
}

function scheduleBridgeReconnect(delayMs = 3500) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      const h = await fetch('/api/health').then((r) => r.json());
      if (h?.ok) {
        connectPhoneBridge();
        return;
      }
    } catch {}
    scheduleBridgeReconnect(4000);
  }, delayMs);
}

function connectPhoneBridge() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (phoneEvents) {
    phoneEvents.close();
    phoneEvents = null;
  }
  const url = `/api/phone/events${phonePin ? `?pin=${encodeURIComponent(phonePin)}` : ''}`;
  phoneEvents = new EventSource(url);
  phoneEvents.addEventListener('ready', () => {
    setOnlineBadge(true);
  });
  phoneEvents.addEventListener('action', (e) => {
    try {
      handlePcAction(JSON.parse(e.data));
    } catch {}
  });
  phoneEvents.onerror = () => {
    setOnlineBadge(false);
    scheduleBridgeReconnect(3500);
  };
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (!phoneEvents || phoneEvents.readyState === EventSource.CLOSED) {
      connectPhoneBridge();
    }
  }
});

dismissActionBtn.addEventListener('click', () => actionBanner.classList.add('hidden'));
closePlayerBtn.addEventListener('click', stopInAppPlayer);

pinForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  pinError.textContent = '';
  const candidate = pinInput.value.trim();
  try {
    const res = await fetch('/api/phone/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: candidate })
    });
    if (!res.ok) {
      pinError.textContent = 'Incorrect PIN';
      return;
    }
    phonePin = candidate;
    localStorage.setItem('sigma_phone_pin', phonePin);
    pinInput.value = '';
    pinGate.classList.add('hidden');
    try {
      const s = await api('/api/settings');
      if (typeof s.voiceName === 'string') {
        voiceName = s.voiceName;
        localStorage.setItem('sigma_voice_name', voiceName);
      }
      if (typeof s.hasElevenLabsVoice === 'boolean') hasElevenLabsVoice = s.hasElevenLabsVoice;
      if (s.brainMode) updateBrainUi({ brainMode: s.brainMode });
    } catch {}
    connectPhoneBridge();
  } catch (err) {
    pinError.textContent = err.message;
  }
});

async function initPhoneSession() {
  try {
    const s = await api('/api/settings');
    if (typeof s.voiceName === 'string') {
      voiceName = s.voiceName;
      localStorage.setItem('sigma_voice_name', voiceName);
    }
    if (s.brainMode) updateBrainUi({ brainMode: s.brainMode });
    connectPhoneBridge();
  } catch (err) {
    if (err.message !== 'PIN required') {
      setOnlineBadge(false);
      setTimeout(initPhoneSession, 3000);
    }
  }
}

if (brainSelect) {
  brainSelect.addEventListener('change', async () => {
    const brainMode = brainSelect.value;
    updateBrainUi({ brainMode });
    try {
      const updated = await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ brainMode })
      });
      updateBrainUi({ brainMode: updated.brainMode || brainMode });
      replyBox.textContent = `Brain switched to ${String(updated.brainMode || brainMode).toUpperCase()}.`;
    } catch (err) {
      replyBox.textContent = `Could not save brain setting: ${err.message}`;
    }
  });
}

(async function boot() {
  updateTtsLabel();
  updateModeUi();
  initVoices();
  initVoice();
  try {
    const health = await fetch('/api/health').then((r) => r.json());
    if (health?.httpsPort) httpsPort = health.httpsPort;
  } catch {}
  if (isPlainHttpHost() && httpsPort) {
    showHttpsMicPrompt();
  }
  await initPhoneSession();
})();
