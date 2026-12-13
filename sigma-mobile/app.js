import { mountHoloOrb } from './orb-widget.js';
import { initVoices, speakWithVoice } from './tts-voice.js';
import { clearContacts, getContacts, importContactsBulk, importContactsFromText } from './contacts.js';
import { getMobileSettings, processMobileCommand, saveMobileSettings, transcribeAudioDirect } from './assistant.js';

const orb = mountHoloOrb(document.getElementById('orbCanvas'));
const orbBtn = document.getElementById('orbBtn');
const orbStatus = document.getElementById('orbStatus');
const netBadge = document.getElementById('netBadge');
const replyBox = document.getElementById('replyBox');
const actionBanner = document.getElementById('actionBanner');
const actionLink = document.getElementById('actionLink');
const dismissActionBtn = document.getElementById('dismissActionBtn');
const playerCard = document.getElementById('playerCard');
const playerTitle = document.getElementById('playerTitle');
const playerYtLink = document.getElementById('playerYtLink');
const closePlayerBtn = document.getElementById('closePlayerBtn');
const playerBody = document.getElementById('playerBody');
const timerPill = document.getElementById('timerPill');
const cmdForm = document.getElementById('cmdForm');
const cmdInput = document.getElementById('cmdInput');
const micBtn = document.getElementById('micBtn');
const ttsBtn = document.getElementById('ttsBtn');
const syncBtn = document.getElementById('syncBtn');
const setupBtn = document.getElementById('setupBtn');
const installBtn = document.getElementById('installBtn');
const contactsFileInput = document.getElementById('contactsFileInput');

const setupModal = document.getElementById('setupModal');
const closeSetupBtn = document.getElementById('closeSetupBtn');
const setupForm = document.getElementById('setupForm');
const userNameInput = document.getElementById('userNameInput');
const geminiKeyInput = document.getElementById('geminiKeyInput');
const geminiModelInput = document.getElementById('geminiModelInput');
const voiceNameInput = document.getElementById('voiceNameInput');
const cityInput = document.getElementById('cityInput');
const contactsCountLabel = document.getElementById('contactsCountLabel');
const pickerImportBtn = document.getElementById('pickerImportBtn');
const fileImportBtn = document.getElementById('fileImportBtn');
const clearContactsBtn = document.getElementById('clearContactsBtn');

let recognition = null;
let isListening = false;
let preferAudioRecorder = false;
let mediaRecorder = null;
let audioStream = null;
let audioChunks = [];
let recordStopTimer = null;
let activeTimerId = null;
let deferredInstallPrompt = null;

function setOrb(state, label) {
  orb.setState(state);
  orbBtn.classList.remove('listening', 'thinking', 'speaking');
  if (state !== 'idle') orbBtn.classList.add(state);
  orbStatus.textContent = label || 'SIGMA';
}

function updateHeaderUi() {
  const s = getMobileSettings();
  ttsBtn.textContent = `TTS: ${s.ttsEnabled ? 'ON' : 'OFF'}`;
  netBadge.textContent = navigator.onLine ? 'STANDALONE' : 'OFFLINE';
  contactsCountLabel.textContent = `Contacts saved on phone: ${getContacts().length}`;
}

function speak(text) {
  const s = getMobileSettings();
  if (!s.ttsEnabled || !('speechSynthesis' in window)) return;
  speakWithVoice({
    text,
    voiceName: s.voiceName || '',
    rate: 1.03,
    onStart: () => setOrb('speaking', 'SPEAKING'),
    onEnd: () => setOrb('idle', 'SIGMA'),
    onError: () => setOrb('idle', 'SIGMA')
  });
}

function playAlarmTone() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [660, 880, 660, 880, 1046].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.frequency.setValueAtTime(freq, now + i * 0.2);
      g.gain.setValueAtTime(0.001, now + i * 0.2);
      g.gain.exponentialRampToValueAtTime(0.22, now + i * 0.2 + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.2 + 0.18);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + i * 0.2);
      osc.stop(now + i * 0.2 + 0.19);
    });
  } catch {}
}

function startTimer(spec) {
  if (activeTimerId) clearInterval(activeTimerId);
  let remaining = spec.seconds;
  timerPill.classList.remove('hidden');
  const render = () => {
    const mins = Math.floor(remaining / 60);
    const secs = String(remaining % 60).padStart(2, '0');
    timerPill.textContent = `TIMER ${mins}:${secs} • ${spec.label}`;
  };
  render();
  activeTimerId = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(activeTimerId);
      activeTimerId = null;
      timerPill.classList.add('hidden');
      playAlarmTone();
      const msg = `Timer complete: ${spec.label}.`;
      replyBox.textContent = msg;
      speak(msg);
      return;
    }
    render();
  }, 1000);
}

function buildMobileHref(payload) {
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
  const ytHref = buildMobileHref({ url: payload.url, androidPackage: payload.androidPackage });
  playerYtLink.href = ytHref;
  if (ytHref.startsWith('intent:')) playerYtLink.removeAttribute('target');
  else playerYtLink.target = '_blank';

  if (payload.videoId) {
    const iframe = document.createElement('iframe');
    iframe.src = `https://www.youtube.com/embed/${encodeURIComponent(payload.videoId)}?autoplay=1&playsinline=1&rel=0`;
    iframe.allow = 'autoplay; encrypted-media; picture-in-picture';
    iframe.allowFullscreen = true;
    playerBody.appendChild(iframe);
  } else if (payload.previewUrl) {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.autoplay = true;
    audio.src = payload.previewUrl;
    playerBody.appendChild(audio);
    audio.play().catch(() => {});
  }
  playerCard.classList.remove('hidden');
}

function executePhoneAction(payload) {
  if (!payload) return;
  if (navigator.vibrate) navigator.vibrate([160]);
  if (payload.type === 'stop_song') {
    stopInAppPlayer();
    return;
  }
  if (payload.type === 'play_song') {
    playSongInApp(payload);
    return;
  }
  if (payload.type === 'call' && payload.phone) {
    const href = `tel:${payload.phone}`;
    actionLink.href = href;
    actionLink.removeAttribute('target');
    actionLink.textContent = `TAP TO DIAL ${payload.name || payload.phone}`;
    actionBanner.classList.remove('hidden');
    window.location.href = href;
  } else if (payload.type === 'sms' && payload.phone) {
    const href = `sms:${payload.phone}${payload.message ? `?body=${encodeURIComponent(payload.message)}` : ''}`;
    actionLink.href = href;
    actionLink.removeAttribute('target');
    actionLink.textContent = `TAP TO SMS ${payload.name || payload.phone}`;
    actionBanner.classList.remove('hidden');
    window.location.href = href;
  } else if (payload.type === 'open_url' && payload.url) {
    const href = buildMobileHref(payload);
    actionLink.href = href;
    if (href.startsWith('intent:') || href.startsWith('tel:') || href.startsWith('sms:') || href.startsWith('mailto:')) {
      actionLink.removeAttribute('target');
      actionBanner.classList.remove('hidden');
      actionLink.textContent = `TAP TO OPEN ${payload.label || payload.url}`;
      window.location.href = href;
    } else {
      actionLink.target = '_blank';
      actionBanner.classList.remove('hidden');
      actionLink.textContent = `TAP TO OPEN ${payload.label || payload.url}`;
      window.open(href, '_blank');
    }
  }
}

async function runCommand(text) {
  const cmd = text.trim();
  if (!cmd) return;
  setOrb('thinking', 'THINKING');
  replyBox.textContent = `> ${cmd}\nThinking...`;
  const res = await processMobileCommand(cmd);
  updateHeaderUi();
  replyBox.textContent = res.reply;
  if (res.phoneAction?.type !== 'play_song') {
    speak(res.reply);
  }
  if (res.timer) startTimer(res.timer);
  if (res.phoneAction) executePhoneAction(res.phoneAction);
  if (!getMobileSettings().ttsEnabled || res.phoneAction?.type === 'play_song') setOrb('idle', 'SIGMA');
}

function stopAudioRecording() {
  if (recordStopTimer) { clearTimeout(recordStopTimer); recordStopTimer = null; }
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    try { mediaRecorder.stop(); } catch {}
  }
  micBtn.textContent = 'MIC';
}

async function startAudioRecording() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    replyBox.textContent = 'Live mic needs HTTPS (installed PWA / HTTPS site). Tap the text box and use your phone keyboard mic icon!';
    cmdInput.focus();
    return;
  }
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    stopAudioRecording();
    return;
  }
  try {
    audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks = [];
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
    mediaRecorder = mime ? new MediaRecorder(audioStream, { mimeType: mime }) : new MediaRecorder(audioStream);
    mediaRecorder.ondataavailable = (e) => { if (e.data?.size) audioChunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      if (audioStream) audioStream.getTracks().forEach((t) => t.stop());
      audioStream = null;
      micBtn.textContent = 'MIC';
      const chunks = audioChunks.slice();
      audioChunks = [];
      if (!chunks.length) { setOrb('idle', 'SIGMA'); return; }
      setOrb('thinking', 'THINKING');
      replyBox.textContent = 'Transcribing voice...';
      try {
        const blob = new Blob(chunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        const dataUrl = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result || ''));
          r.onerror = () => reject(new Error('Read failed'));
          r.readAsDataURL(blob);
        });
        const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
        const transcript = await transcribeAudioDirect(base64, blob.type);
        if (!transcript) {
          replyBox.textContent = "I didn't catch that. Please try again.";
          setOrb('idle', 'SIGMA');
          return;
        }
        await runCommand(transcript);
      } catch (err) {
        replyBox.textContent = err.message;
        setOrb('idle', 'SIGMA');
      }
    };
    mediaRecorder.start();
    micBtn.textContent = 'STOP';
    setOrb('listening', 'RECORDING');
    replyBox.textContent = 'Listening... Speak your command, then tap STOP.';
    recordStopTimer = setTimeout(stopAudioRecording, 8000);
  } catch (err) {
    if (audioStream) audioStream.getTracks().forEach((t) => t.stop());
    audioStream = null;
    micBtn.textContent = 'MIC';
    setOrb('idle', 'SIGMA');
    replyBox.textContent = `Mic blocked (${err.name || err.message}). Allow Microphone permission on HTTPS.`;
  }
}

function initVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  recognition = new SR();
  recognition.lang = 'en-US';
  recognition.interimResults = true;
  recognition.onstart = () => { isListening = true; setOrb('listening', 'LISTENING'); };
  recognition.onresult = (e) => {
    let t = '';
    for (let i = e.resultIndex; i < e.results.length; i++) t += e.results[i][0].transcript;
    replyBox.textContent = t || '...';
    if (e.results[e.results.length - 1].isFinal && t.trim()) runCommand(t.trim());
  };
  recognition.onerror = (e) => {
    isListening = false;
    if (['not-allowed', 'service-not-allowed', 'network', 'audio-capture'].includes(e.error) && navigator.mediaDevices?.getUserMedia) {
      preferAudioRecorder = true;
      startAudioRecording();
      return;
    }
    replyBox.textContent = `Voice unavailable (${e.error}). Add your Gemini key in SETUP or use keyboard mic.`;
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
  if (mediaRecorder && mediaRecorder.state === 'recording') { stopAudioRecording(); return; }
  if (preferAudioRecorder || !recognition) { startAudioRecording(); return; }
  if (isListening) recognition.stop();
  else {
    try { recognition.start(); } catch { preferAudioRecorder = true; startAudioRecording(); }
  }
}

async function importViaAndroidPicker() {
  if (!('contacts' in navigator && 'ContactsManager' in window)) return false;
  try {
    const picked = await navigator.contacts.select(['name', 'tel', 'email'], { multiple: true });
    const mapped = (picked || [])
      .map((c) => ({ name: (c.name || [])[0] || '', phone: (c.tel || [])[0] || '', email: (c.email || [])[0] || '' }))
      .filter((c) => c.name && (c.phone || c.email));
    if (!mapped.length) return true;
    const summary = importContactsBulk(mapped);
    updateHeaderUi();
    replyBox.textContent = `Imported ${summary.added} new and updated ${summary.updated} contacts directly on your phone (Total: ${summary.contactsCount}).`;
    speak(`Synced ${summary.total} contacts.`);
    return true;
  } catch (err) {
    if (err?.name === 'AbortError') return true;
    return false;
  }
}

orbBtn.addEventListener('click', triggerMic);
micBtn.addEventListener('click', triggerMic);
dismissActionBtn.addEventListener('click', () => actionBanner.classList.add('hidden'));
closePlayerBtn.addEventListener('click', stopInAppPlayer);

cmdForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const v = cmdInput.value;
  cmdInput.value = '';
  runCommand(v);
});

document.querySelectorAll('.q-btn').forEach((b) => {
  b.addEventListener('click', () => runCommand(b.dataset.cmd || ''));
});

ttsBtn.addEventListener('click', () => {
  const cur = getMobileSettings();
  saveMobileSettings({ ttsEnabled: !cur.ttsEnabled });
  updateHeaderUi();
});

syncBtn.addEventListener('click', async () => {
  if (await importViaAndroidPicker()) return;
  contactsFileInput.value = '';
  contactsFileInput.click();
});

pickerImportBtn.addEventListener('click', async () => {
  if (!(await importViaAndroidPicker())) {
    replyBox.textContent = 'Native phone Contact Picker needs Android Chrome over HTTPS. Use Import Google CSV / .vcf below!';
  }
});

fileImportBtn.addEventListener('click', () => {
  contactsFileInput.value = '';
  contactsFileInput.click();
});

contactsFileInput.addEventListener('change', async () => {
  const file = contactsFileInput.files?.[0];
  if (!file) return;
  const raw = await file.text();
  const summary = importContactsFromText(raw, file.name);
  updateHeaderUi();
  replyBox.textContent = `Imported ${summary.added} new and updated ${summary.updated} contacts from ${file.name} (Total: ${summary.contactsCount}).`;
  speak(`Imported ${summary.total} contacts.`);
});

clearContactsBtn.addEventListener('click', () => {
  clearContacts();
  updateHeaderUi();
  replyBox.textContent = 'Cleared saved phone contacts from Sigma Mobile.';
});

setupBtn.addEventListener('click', () => {
  const s = getMobileSettings();
  userNameInput.value = s.userName || '';
  geminiKeyInput.value = s.geminiApiKey || '';
  geminiModelInput.value = s.geminiModel || 'gemini-3.1-flash-lite';
  voiceNameInput.value = s.voiceName || '';
  cityInput.value = s.city || '';
  updateHeaderUi();
  setupModal.classList.remove('hidden');
});

closeSetupBtn.addEventListener('click', () => setupModal.classList.add('hidden'));

setupForm.addEventListener('submit', (e) => {
  e.preventDefault();
  saveMobileSettings({
    userName: userNameInput.value.trim() || 'Sigma',
    geminiApiKey: geminiKeyInput.value.trim(),
    geminiModel: geminiModelInput.value.trim() || 'gemini-3.1-flash-lite',
    voiceName: voiceNameInput.value.trim(),
    city: cityInput.value.trim()
  });
  updateHeaderUi();
  setupModal.classList.add('hidden');
  replyBox.textContent = 'Sigma Mobile settings saved directly on this phone.';
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  installBtn.classList.remove('hidden');
});

installBtn.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  installBtn.classList.add('hidden');
});

window.addEventListener('online', updateHeaderUi);
window.addEventListener('offline', updateHeaderUi);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

initVoices();
initVoice();
updateHeaderUi();
