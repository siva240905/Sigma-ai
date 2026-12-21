import { mountHoloOrb } from './orb-widget.js';
import { initVoices, speakWithVoice } from './tts-voice.js';
import { clearContacts, getContacts, importContactsBulk, importContactsFromText, saveContacts } from './contacts.js';
import { consumeDailyWakeGreeting, getMobileSettings, normalizePcUrl, processMobileCommand, saveMobileSettings, transcribeAudioDirect } from './assistant.js';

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
const wakeBtn = document.getElementById('wakeBtn');
const ttsBtn = document.getElementById('ttsBtn');
const modeBtn = document.getElementById('modeBtn');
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
const profileInput = document.getElementById('profileInput');
const pcUrlInput = document.getElementById('pcUrlInput');
const pcPinInput = document.getElementById('pcPinInput');
const gistIdInput = document.getElementById('gistIdInput');
const gistTokenInput = document.getElementById('gistTokenInput');
const syncBrainBtn = document.getElementById('syncBrainBtn');
const testPcBtn = document.getElementById('testPcBtn');
const openPcPageBtn = document.getElementById('openPcPageBtn');
const contactsCountLabel = document.getElementById('contactsCountLabel');
const pickerImportBtn = document.getElementById('pickerImportBtn');
const fileImportBtn = document.getElementById('fileImportBtn');
const clearContactsBtn = document.getElementById('clearContactsBtn');

let recognition = null;
let isListening = false;
let desiredMode = 'idle'; // 'idle' | 'command' | 'wake'
let activeMode = 'idle';  // 'idle' | 'command' | 'wake'
let isSpeaking = false;
let transitionTimer = null;
let wakeBlocked = false;
let lastRecognitionError = '';
let muteUntil = 0;
let screenWakeLock = null;
let preferAudioRecorder = false;
let mediaRecorder = null;
let audioStream = null;
let audioChunks = [];
let recordStopTimer = null;
let activeTimerId = null;
let deferredInstallPrompt = null;
let pcEvents = null;
let pcLinked = false;
let pcReconnectTimer = null;
let cloudBrainReady = false;
let brainPollTimer = null;
let lastSigmaReply = '';

function setOrb(state, label) {
  orb.setState(state);
  orbBtn.classList.remove('listening', 'thinking', 'speaking');
  if (state !== 'idle') orbBtn.classList.add(state);
  orbStatus.textContent = label || 'SIGMA';
  if (hasNativeBridge() && typeof window.SigmaNative.setOrbState === 'function') {
    try { window.SigmaNative.setOrbState(state); } catch {}
  }
}

function updateHeaderUi() {
  const s = getMobileSettings();
  const isPcMode = s.mode === 'pc';
  ttsBtn.textContent = `TTS: ${s.ttsEnabled ? 'ON' : 'OFF'}`;
  if (wakeBtn) {
    wakeBtn.textContent = `WAKE: ${s.wakeWordEnabled ? 'ON' : 'OFF'}`;
    wakeBtn.classList.toggle('accent', Boolean(s.wakeWordEnabled));
  }
  modeBtn.textContent = isPcMode ? 'PC' : 'PHONE';
  cmdInput.placeholder = isPcMode ? 'Send command to your PC...' : 'Ask Sigma Mobile...';
  netBadge.textContent = pcLinked
    ? cloudBrainReady
      ? 'CLOUD + PC'
      : 'PC LINKED'
    : cloudBrainReady
      ? 'CLOUD BRAIN'
      : navigator.onLine
        ? 'STANDALONE'
        : 'OFFLINE';
  contactsCountLabel.textContent = `Contacts saved on phone: ${getContacts().length}`;
  document.querySelectorAll('.q-btn').forEach((btn) => {
    if (!btn.dataset.mobileLabel) btn.dataset.mobileLabel = btn.textContent;
    if (!btn.dataset.mobileCmd) btn.dataset.mobileCmd = btn.dataset.cmd || '';
    if (!isPcMode) {
      btn.textContent = btn.dataset.mobileLabel;
      btn.dataset.activeCmd = btn.dataset.mobileCmd;
    } else {
      const pcCmd = btn.dataset.pcCmd || btn.dataset.mobileCmd;
      btn.textContent = pcCmd === 'lock pc' ? 'Lock PC' : pcCmd === 'mute' ? 'Mute / Unmute' : pcCmd.replace(/\b\w/g, (c) => c.toUpperCase());
      btn.dataset.activeCmd = pcCmd;
    }
  });
}

async function syncWakeLock() {
  const s = getMobileSettings();
  if (s.wakeWordEnabled && !document.hidden && 'wakeLock' in navigator) {
    if (!screenWakeLock) {
      try {
        screenWakeLock = await navigator.wakeLock.request('screen');
        screenWakeLock.addEventListener?.('release', () => {
          screenWakeLock = null;
        });
      } catch {}
    }
  } else if (screenWakeLock) {
    try { await screenWakeLock.release(); } catch {}
    screenWakeLock = null;
  }
}

function resumeMobileWake() {
  const s = getMobileSettings();
  if (s.wakeWordEnabled && !wakeBlocked && !isSpeaking && desiredMode !== 'command') {
    desiredMode = 'wake';
    scheduleModeTransition(450);
  }
}

function hasNativeBridge() {
  return Boolean(window.SigmaNative && typeof window.SigmaNative.isNativeApp === 'function' && window.SigmaNative.isNativeApp());
}

function syncNativeConfig() {
  if (!hasNativeBridge() || typeof window.SigmaNative.syncConfig !== 'function') return;
  try {
    window.SigmaNative.syncConfig(
      JSON.stringify({
        settings: getMobileSettings(),
        contacts: getContacts().slice(0, 250)
      })
    );
  } catch {}
}

let pendingNativeTtsDone = null;
let nativeTtsWatchdog = null;

function speak(text, onDone = null) {
  const s = getMobileSettings();
  if (!s.ttsEnabled) {
    muteUntil = 0;
    setOrb('idle', 'SIGMA');
    if (onDone) onDone();
    else resumeMobileWake();
    return;
  }
  if (hasNativeBridge() && typeof window.SigmaNative.speak === 'function') {
    isSpeaking = true;
    muteUntil = Date.now() + 9000;
    setOrb('speaking', 'SPEAKING');
    if (nativeTtsWatchdog) clearTimeout(nativeTtsWatchdog);
    const finishNativeTts = () => {
      if (nativeTtsWatchdog) {
        clearTimeout(nativeTtsWatchdog);
        nativeTtsWatchdog = null;
      }
      pendingNativeTtsDone = null;
      isSpeaking = false;
      muteUntil = Date.now() + 350;
      setOrb('idle', 'SIGMA');
      if (onDone) onDone();
      else resumeMobileWake();
    };
    pendingNativeTtsDone = finishNativeTts;
    window.__onNativeTtsEnd = () => {
      if (pendingNativeTtsDone) pendingNativeTtsDone();
    };
    nativeTtsWatchdog = setTimeout(
      finishNativeTts,
      Math.max(4500, Math.min(24000, String(text || '').length * 95))
    );
    window.SigmaNative.speak(String(text || ''));
    return;
  }
  if (!('speechSynthesis' in window)) {
    muteUntil = 0;
    setOrb('idle', 'SIGMA');
    if (onDone) onDone();
    else resumeMobileWake();
    return;
  }
  speakWithVoice({
    text,
    voiceName: s.voiceName || '',
    rate: 1.03,
    onStart: () => {
      isSpeaking = true;
      muteUntil = Date.now() + 9000;
      if (recognition && isListening) {
        activeMode = 'idle';
        try { recognition.abort(); } catch {}
      }
      setOrb('speaking', 'SPEAKING');
    },
    onEnd: () => {
      isSpeaking = false;
      muteUntil = Date.now() + 450;
      setOrb('idle', 'SIGMA');
      if (onDone) onDone();
      else resumeMobileWake();
    },
    onError: () => {
      isSpeaking = false;
      muteUntil = Date.now() + 250;
      setOrb('idle', 'SIGMA');
      if (onDone) onDone();
      else resumeMobileWake();
    }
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
  } else if (payload.type === 'set_alarm') {
    if (hasNativeBridge() && window.SigmaNative.setAlarm(Number(payload.hour), Number(payload.minute), String(payload.label || 'Sigma Alarm'))) {
      return;
    }
    replyBox.textContent = `System Clock alarm needs the Sigma Android APK. Install Sigma APK or set ${payload.displayTime || 'alarm'} in Clock.`;
  } else if (payload.type === 'show_alarms') {
    if (hasNativeBridge() && window.SigmaNative.showAlarms()) return;
    replyBox.textContent = 'Opening phone alarms requires the Sigma Android APK.';
  } else if (payload.type === 'flashlight') {
    if (hasNativeBridge() && window.SigmaNative.setFlashlight(Boolean(payload.on))) return;
    replyBox.textContent = 'Flashlight control requires the Sigma Android APK.';
  } else if (payload.type === 'volume') {
    if (hasNativeBridge() && window.SigmaNative.adjustVolume(String(payload.op || 'up'))) return;
    replyBox.textContent = 'Hardware volume control requires the Sigma Android APK.';
  } else if (payload.type === 'ringer') {
    if (hasNativeBridge()) {
      const st = window.SigmaNative.setRingerMode(String(payload.mode || 'normal'));
      if (st === 'permission') {
        replyBox.textContent = 'Grant Do Not Disturb access for Sigma to switch Silent mode (opening settings).';
        window.SigmaNative.openSystemSettings('dnd');
      }
      return;
    }
    replyBox.textContent = 'Ringer mode control requires the Sigma Android APK.';
  } else if (payload.type === 'media_key') {
    if (hasNativeBridge() && window.SigmaNative.sendMediaKey(String(payload.action || 'play_pause'))) return;
  } else if (payload.type === 'device_health') {
    if (hasNativeBridge() && typeof window.SigmaNative.getDeviceHealth === 'function') {
      try {
        const d = JSON.parse(String(window.SigmaNative.getDeviceHealth() || '{}'));
        const msg = `Phone Health — Battery: ${d.batteryPct ?? '?'}% (${d.charging ? 'charging' : 'discharging'}), RAM: ${d.usedRamPct ?? '?'}% used (${d.availRamGb ?? '?'} / ${d.totalRamGb ?? '?'} GB free), Storage: ${d.freeStorageGb ?? '?'} / ${d.totalStorageGb ?? '?'} GB free, Network: ${d.network || 'Unknown'}, Brightness: ${d.brightnessPct ?? '?'}%.`;
        lastSigmaReply = msg;
        replyBox.textContent = msg;
        speak(msg);
      } catch {}
      return;
    }
    const mem = navigator.deviceMemory ? `${navigator.deviceMemory} GB RAM, ` : '';
    const net = navigator.onLine ? 'Online' : 'Offline';
    if (navigator.getBattery) {
      navigator.getBattery().then((b) => {
        const msg = `Phone Health — Battery: ${Math.round(b.level * 100)}% (${b.charging ? 'charging' : 'discharging'}), ${mem}Network: ${net}.`;
        lastSigmaReply = msg;
        replyBox.textContent = msg;
        speak(msg);
      }).catch(() => {});
    } else {
      const msg = `Phone Health — ${mem}Network: ${net}. Install Sigma Android APK for full RAM & storage metrics.`;
      lastSigmaReply = msg;
      replyBox.textContent = msg;
      speak(msg);
    }
  } else if (payload.type === 'brightness') {
    if (hasNativeBridge() && typeof window.SigmaNative.adjustBrightness === 'function') {
      const resStr = String(window.SigmaNative.adjustBrightness(String(payload.op || 'up'), Number(payload.percent || 50)) || '');
      const [status, pct] = resStr.split('|');
      const msg = status === 'ok'
        ? `Screen brightness set to ${pct}%.`
        : status === 'window_only'
          ? `Adjusted Sigma brightness to ${pct}% (grant Modify System Settings once for system-wide control).`
          : 'Could not adjust brightness.';
      if (status === 'window_only' && typeof window.SigmaNative.requestWriteSettings === 'function') {
        window.SigmaNative.requestWriteSettings();
      }
      replyBox.textContent = msg;
      speak(msg);
      return;
    }
    const msg = 'Screen brightness control requires the Sigma Android APK.';
    replyBox.textContent = msg;
    speak(msg);
  } else if (payload.type === 'quick_panel') {
    if (hasNativeBridge() && typeof window.SigmaNative.openQuickPanel === 'function') {
      window.SigmaNative.openQuickPanel(String(payload.panel || 'wifi'));
      return;
    }
    replyBox.textContent = 'System quick panels require the Sigma Android APK.';
  } else if (payload.type === 'open_camera') {
    if (hasNativeBridge() && typeof window.SigmaNative.openCamera === 'function') {
      window.SigmaNative.openCamera(Boolean(payload.video));
      return;
    }
    replyBox.textContent = 'Direct Camera launch requires the Sigma Android APK.';
  } else if (payload.type === 'ring_phone') {
    if (hasNativeBridge() && typeof window.SigmaNative.ringFindPhone === 'function') {
      window.SigmaNative.ringFindPhone();
      return;
    }
    playAlarmTone();
  } else if (payload.type === 'copy_clipboard') {
    const val = payload.text === '__LAST_REPLY__' ? (lastSigmaReply || replyBox.textContent) : String(payload.text || '');
    if (hasNativeBridge() && typeof window.SigmaNative.copyToClipboard === 'function') {
      window.SigmaNative.copyToClipboard(val);
      return;
    }
    navigator.clipboard?.writeText?.(val).catch(() => {});
  } else if (payload.type === 'read_clipboard') {
    const finishRead = (txt) => {
      const msg = txt ? `Clipboard: ${txt.slice(0, 220)}` : 'Clipboard is empty.';
      lastSigmaReply = txt || msg;
      replyBox.textContent = msg;
      speak(msg);
    };
    if (hasNativeBridge() && typeof window.SigmaNative.getClipboardText === 'function') {
      finishRead(String(window.SigmaNative.getClipboardText() || '').trim());
      return;
    }
    navigator.clipboard?.readText?.().then((t) => finishRead(String(t || '').trim())).catch(() => finishRead('Clipboard read requires Android APK or HTTPS permission.'));
  } else if (payload.type === 'share_text') {
    const val = payload.text === '__LAST_REPLY__' ? (lastSigmaReply || replyBox.textContent) : String(payload.text || '');
    if (hasNativeBridge() && typeof window.SigmaNative.shareText === 'function') {
      window.SigmaNative.shareText('SIGMA', val);
      return;
    }
    navigator.share?.({ title: 'SIGMA', text: val }).catch(() => {});
  } else if (payload.type === 'leetcode_daily') {
    const showLc = (lc) => {
      if (!lc?.title) {
        const fallback = 'Could not fetch LeetCode Daily right now. Tap banner to open LeetCode Problemset.';
        actionLink.href = 'https://leetcode.com/problemset/';
        actionLink.target = '_blank';
        actionLink.textContent = 'TAP TO OPEN LEETCODE PROBLEMSET';
        actionBanner.classList.remove('hidden');
        replyBox.textContent = fallback;
        speak(fallback);
        return;
      }
      const msg = `LeetCode Daily (${lc.date || 'Today'}): #${lc.id}. ${lc.title} [${lc.difficulty}] — Acceptance: ${lc.acRate}%.`;
      lastSigmaReply = msg;
      replyBox.textContent = `${msg}\n${lc.url}`;
      actionLink.href = lc.url;
      actionLink.target = '_blank';
      actionLink.textContent = `SOLVE #${lc.id} (${lc.difficulty}): ${lc.title}`;
      actionBanner.classList.remove('hidden');
      speak(msg);
    };
    if (hasNativeBridge() && typeof window.SigmaNative.fetchLeetCodeDaily === 'function') {
      try {
        const raw = String(window.SigmaNative.fetchLeetCodeDaily() || '');
        showLc(raw ? JSON.parse(raw) : null);
      } catch {
        showLc(null);
      }
      return;
    }
    fetch('https://alfa-leetcode-api.onrender.com/daily')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.questionTitle) {
          showLc({
            date: d.date || '',
            id: d.questionFrontendId || '',
            title: d.questionTitle,
            difficulty: d.difficulty || '',
            acRate: d.acRate || '',
            url: d.questionLink || 'https://leetcode.com/problemset/'
          });
        } else {
          showLc(null);
        }
      })
      .catch(() => showLc(null));
  } else if (payload.type === 'battery_status') {
    if (hasNativeBridge()) {
      const info = String(window.SigmaNative.getBatteryStatus() || '');
      if (info) {
        const [pct, state] = info.split('|');
        const msg = `Phone battery is at ${pct} (${state || 'ready'}).`;
        replyBox.textContent = msg;
        speak(msg);
      }
      return;
    }
    if (navigator.getBattery) {
      navigator.getBattery().then((b) => {
        const msg = `Phone battery is at ${Math.round(b.level * 100)}% (${b.charging ? 'charging' : 'discharging'}).`;
        replyBox.textContent = msg;
        speak(msg);
      }).catch(() => {});
    }
  } else if (payload.type === 'open_settings') {
    if (hasNativeBridge() && window.SigmaNative.openSystemSettings(String(payload.target || 'settings'))) return;
    replyBox.textContent = 'Opening phone settings directly requires the Sigma Android APK.';
  } else if (payload.type === 'calendar_event') {
    if (hasNativeBridge() && window.SigmaNative.addCalendarEvent(String(payload.title || 'Sigma Event'), Number(payload.startMs || 0))) return;
  } else if (payload.type === 'open_app_or_url') {
    if (hasNativeBridge()) {
      window.SigmaNative.openAppByName(String(payload.appName || payload.label || ''), String(payload.url || ''));
      return;
    }
    const href = buildMobileHref(payload);
    actionLink.href = href;
    actionLink.target = '_blank';
    actionBanner.classList.remove('hidden');
    actionLink.textContent = `TAP TO OPEN ${payload.label || payload.url}`;
    window.open(href, '_blank');
  } else if (payload.type === 'open_url' && payload.url) {
    if (hasNativeBridge() && payload.label) {
      const opened = window.SigmaNative.openAppByName(String(payload.label), '');
      if (opened) return;
    }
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

function schedulePcReconnect() {
  if (pcReconnectTimer) return;
  pcReconnectTimer = setTimeout(() => {
    pcReconnectTimer = null;
    connectPcBridge();
  }, 8000);
}

async function connectPcBridge() {
  if (pcReconnectTimer) {
    clearTimeout(pcReconnectTimer);
    pcReconnectTimer = null;
  }
  if (pcEvents) {
    pcEvents.close();
    pcEvents = null;
  }
  const s = getMobileSettings();
  const base = normalizePcUrl(s.pcUrl);
  if (!base) {
    pcLinked = false;
    updateHeaderUi();
    return;
  }
  try {
    const h = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
    if (!h?.ok) throw new Error('Offline');
  } catch {
    pcLinked = false;
    updateHeaderUi();
    schedulePcReconnect();
    return;
  }
  const sseUrl = `${base}/api/phone/events${s.pcPin ? `?pin=${encodeURIComponent(s.pcPin)}` : ''}`;
  pcEvents = new EventSource(sseUrl);
  pcEvents.addEventListener('ready', () => {
    pcLinked = true;
    updateHeaderUi();
    syncProfileFromPc(base, s.pcPin);
  });
  pcEvents.addEventListener('action', (e) => {
    try {
      const payload = JSON.parse(e.data);
      if (payload?.type === 'ring') {
        playAlarmTone();
        replyBox.textContent = 'PC Sigma is ringing your phone!';
        speak('Here I am!');
        return;
      }
      if (payload?.type === 'notify' && payload.message) {
        replyBox.textContent = `PC Sigma: ${payload.message}`;
        speak(payload.message);
        return;
      }
      executePhoneAction(payload);
    } catch {}
  });
  pcEvents.onerror = () => {
    pcLinked = false;
    updateHeaderUi();
    schedulePcReconnect();
  };
}

async function syncProfileFromPc(base, pin) {
  try {
    const headers = pin ? { 'x-sigma-pin': pin } : {};
    const p = await fetch(`${base}/api/profile`, { headers, signal: AbortSignal.timeout(4000) }).then((r) => (r.ok ? r.json() : null));
    if (p?.summaryText) {
      saveMobileSettings({
        userName: p.name || getMobileSettings().userName,
        profileText: p.summaryText
      });
      updateHeaderUi();
    }
  } catch {}
}

function showTrustPcCertBanner(baseUrl) {
  actionLink.href = `${baseUrl}/api/health`;
  actionLink.target = '_blank';
  actionLink.textContent = 'TAP TO TRUST PC HTTPS CERT (THEN RETURN)';
  actionBanner.classList.remove('hidden');
}

async function sendToPc(cmd, s) {
  const base = normalizePcUrl(s.pcUrl);
  if (!base) {
    return { reply: 'PC URL is not set. Tap SETUP to add your PC URL & PIN, or switch back to PHONE mode.' };
  }
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (s.pcPin) headers['x-sigma-pin'] = s.pcPin;
    const res = await fetch(`${base}/api/command`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({ input: cmd, source: 'phone', mode: 'pc' })
    });
    if (res.status === 401) {
      return { reply: 'PC rejected the PIN. Open SETUP and check your 4-digit PC Phone PIN.' };
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (base.startsWith('https://')) {
      showTrustPcCertBanner(base);
      return {
        reply: `Could not reach ${base}. Make sure PC & phone are connected, or tap the banner above to accept the PC HTTPS certificate once.`
      };
    }
    return {
      reply: `Could not reach PC (${err.message}). If using this HTTPS app, use your PC's https://...:4443 URL in SETUP (or switch to PHONE mode).`
    };
  }
}

let lastBrainError = '';
let directGistMode = false;

function extractGistId(raw) {
  const clean = String(raw || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  const match = clean.match(/([a-f0-9]{20,64})$/i);
  return match ? match[1] : clean.split('/').pop();
}

async function safeFetch(url, options = {}, timeoutMs = 8000) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    return await fetch(url, ctrl ? { ...options, signal: ctrl.signal } : options);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function brainHeaders(s = getMobileSettings()) {
  const h = { 'Content-Type': 'application/json' };
  const cleanGist = extractGistId(s.gistId);
  if (s.pcPin) h['x-sigma-pin'] = s.pcPin;
  if (s.gistToken) h['x-sigma-gist-token'] = s.gistToken.trim();
  if (cleanGist) h['x-sigma-gist-id'] = cleanGist;
  if (s.geminiApiKey) h['x-gemini-key'] = s.geminiApiKey.trim();
  return h;
}

async function readGistDirectly(token, rawGistId) {
  const gistId = extractGistId(rawGistId);
  const res = await safeFetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    headers: {
      Authorization: `Bearer ${token.trim()}`,
      Accept: 'application/vnd.github+json'
    }
  }, 8000);
  const data = await res.json();
  if (!res.ok) throw new Error(data?.message || `GitHub HTTP ${res.status}`);
  const file = data?.files?.['sigma-brain.json'] || Object.values(data?.files || {})[0];
  let content = file?.content || '';
  if (file?.truncated && file?.raw_url) {
    content = await safeFetch(file.raw_url, { headers: { Authorization: `Bearer ${token.trim()}` } }, 8000).then((r) => r.text());
  }
  return JSON.parse(content || '{}');
}

async function patchGistDirectly(token, rawGistId, stateObj) {
  const gistId = extractGistId(rawGistId);
  const res = await safeFetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token.trim()}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      files: {
        'sigma-brain.json': {
          content: JSON.stringify({ ...stateObj, updatedAt: new Date().toISOString() }, null, 2)
        }
      }
    })
  }, 8000);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.message || `GitHub PATCH ${res.status}`);
  }
}

function applySyncedBrainData(data, s) {
  if (data.profile?.summaryText) {
    saveMobileSettings({
      userName: data.profile.name || s.userName,
      profileText: data.profile.summaryText
    });
  }
  if (Array.isArray(data.contacts) && data.contacts.length) {
    saveContacts(data.contacts);
  }
}

async function initCloudBrain({ pullFull = true } = {}) {
  lastBrainError = '';
  directGistMode = false;
  if (!navigator.onLine) {
    lastBrainError = 'Device is offline.';
    cloudBrainReady = false;
    updateHeaderUi();
    return false;
  }
  const s = getMobileSettings();
  const cleanGistId = extractGistId(s.gistId);

  try {
    const res = await safeFetch(`./api/brain${pullFull ? '?full=1' : ''}`, {
      headers: brainHeaders(s)
    }, 7000);
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.configured) {
      cloudBrainReady = true;
      applySyncedBrainData(data, s);
      startBrainPhonePoll();
      updateHeaderUi();
      return true;
    }
    if (res.status === 401) {
      lastBrainError = 'Enter your 4-digit Phone/Brain PIN (3757) in SETUP.';
    } else if (data?.error) {
      lastBrainError = data.error;
    }
  } catch (err) {
    lastBrainError = err.message;
  }

  // Fallback: if user entered Token & Gist ID in SETUP, connect directly to GitHub Gist
  if (s.gistToken && cleanGistId) {
    try {
      const state = await readGistDirectly(s.gistToken, cleanGistId);
      directGistMode = true;
      cloudBrainReady = true;
      lastBrainError = '';
      applySyncedBrainData(state, s);
      startBrainPhonePoll();
      updateHeaderUi();
      return true;
    } catch (err) {
      lastBrainError = `GitHub Gist error: ${err.message}`;
    }
  }

  cloudBrainReady = false;
  updateHeaderUi();
  return false;
}

async function pollCloudPhoneActions() {
  if (!cloudBrainReady || !navigator.onLine || document.hidden) return;
  try {
    let pending = [];
    if (directGistMode) {
      const s = getMobileSettings();
      const state = await readGistDirectly(s.gistToken, s.gistId);
      if (Array.isArray(state.pendingPhoneActions) && state.pendingPhoneActions.length) {
        pending = state.pendingPhoneActions.splice(0, state.pendingPhoneActions.length);
        await patchGistDirectly(s.gistToken, s.gistId, state);
      }
    } else {
      const res = await safeFetch('./api/brain', {
        method: 'POST',
        headers: brainHeaders(),
        body: JSON.stringify({ action: 'poll_phone' })
      }, 6000);
      if (!res.ok) return;
      const data = await res.json();
      pending = data?.pendingPhoneActions || [];
    }
    for (const payload of pending) {
      if (payload?.type === 'ring') {
        playAlarmTone();
        replyBox.textContent = 'PC Sigma is ringing your phone!';
        speak('Here I am!');
      } else if (payload?.type === 'notify' && payload.message) {
        replyBox.textContent = `PC Sigma: ${payload.message}`;
        speak(payload.message);
      } else {
        executePhoneAction(payload);
      }
    }
  } catch {}
}

function startBrainPhonePoll() {
  if (brainPollTimer) return;
  brainPollTimer = setInterval(pollCloudPhoneActions, 10000);
}

async function sendToCloudBrain(cmd, s) {
  if (directGistMode) {
    const explicitPc = /\b(?:on|in)\s+(?:my\s+|the\s+)?(?:pc|laptop|computer|desktop)\b|\b(lock pc|top ram|system status|shutdown sigma)\b/i.test(cmd);
    if (s.mode === 'pc' || explicitPc) {
      const state = await readGistDirectly(s.gistToken, s.gistId);
      const list = Array.isArray(state.pendingPcActions) ? state.pendingPcActions : [];
      list.push({ id: `pc-${Date.now()}`, input: cmd, createdAt: new Date().toISOString() });
      state.pendingPcActions = list.slice(-20);
      await patchGistDirectly(s.gistToken, s.gistId, state);
      return { reply: `Sent to Shared Gist PC queue: "${cmd}". Your PC Sigma will run it shortly.` };
    }
    return processMobileCommand(cmd);
  }

  const res = await safeFetch('./api/brain', {
    method: 'POST',
    headers: brainHeaders(s),
    body: JSON.stringify({ action: 'command', input: cmd, source: 'phone', mode: s.mode || 'phone' })
  }, 15000);
  if (res.status === 401) {
    return { reply: 'Shared Brain rejected PIN. Set your PIN (3757) in SETUP.' };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function runCommand(text) {
  const cmd = text.trim();
  if (!cmd) return;
  const s = getMobileSettings();
  const explicitPc = /\b(?:on|in)\s+(?:my\s+|the\s+)?(?:pc|laptop|computer|desktop)\b|\b(lock pc|top ram|system status|shutdown sigma)\b/i.test(cmd);
  const useLocalPc = (s.mode === 'pc' || explicitPc) && pcLinked && Boolean(normalizePcUrl(s.pcUrl));

  setOrb('thinking', 'THINKING');
  replyBox.textContent = `> ${cmd}\n${useLocalPc ? 'Sending to PC...' : cloudBrainReady ? 'Thinking (Shared Brain)...' : 'Thinking...'}`;

  let res;
  if (useLocalPc) {
    res = await sendToPc(cmd, s);
  } else if (cloudBrainReady && navigator.onLine) {
    try {
      res = await sendToCloudBrain(cmd, s);
    } catch {
      res = await processMobileCommand(cmd);
    }
  } else if (s.mode === 'pc' && normalizePcUrl(s.pcUrl)) {
    res = await sendToPc(cmd, s);
  } else {
    res = await processMobileCommand(cmd);
  }

  if (res.settingsChanged && typeof res.settingsChanged === 'object') {
    saveMobileSettings(res.settingsChanged);
    syncWakeLock();
  }
  updateHeaderUi();
  const deferredActionTypes = ['battery_status', 'device_health', 'brightness', 'read_clipboard', 'leetcode_daily'];
  const isDeferredAction = deferredActionTypes.includes(res.phoneAction?.type);
  if (!isDeferredAction) {
    replyBox.textContent = res.reply;
    if (res.reply && !['copy_clipboard', 'share_text'].includes(res.phoneAction?.type)) {
      lastSigmaReply = res.reply;
    }
  }
  if (res.timer) {
    if (hasNativeBridge() && typeof window.SigmaNative.setSystemTimer === 'function') {
      window.SigmaNative.setSystemTimer(Number(res.timer.seconds), String(res.timer.label || 'Sigma Timer'));
    } else {
      startTimer(res.timer);
    }
  }
  if (res.phoneAction) executePhoneAction(res.phoneAction);
  if (res.phoneAction?.type === 'play_song' || isDeferredAction) {
    if (res.phoneAction?.type === 'play_song') setOrb('idle', 'SIGMA');
    return;
  }
  if (res.continueListening) {
    speak(res.reply, () => startCommandListening());
    return;
  }
  speak(res.reply);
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

function scheduleModeTransition(delayMs = 150) {
  if (transitionTimer) clearTimeout(transitionTimer);
  transitionTimer = setTimeout(() => {
    transitionTimer = null;
    if (!recognition || isSpeaking || isListening || document.hidden) return;
    if (desiredMode === 'idle') return;
    if (desiredMode === 'wake') {
      if (!getMobileSettings().wakeWordEnabled || wakeBlocked) {
        desiredMode = 'idle';
        return;
      }
      if (Date.now() < muteUntil) {
        scheduleModeTransition(Math.max(150, muteUntil - Date.now() + 60));
        return;
      }
      try {
        activeMode = 'wake';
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
        recognition.continuous = false;
        recognition.interimResults = true;
        recognition.start();
      } catch {
        activeMode = 'idle';
        preferAudioRecorder = true;
        startAudioRecording();
      }
    }
  }, delayMs);
}

function startNativeVoice() {
  isListening = true;
  activeMode = 'command';
  desiredMode = 'command';
  setOrb('listening', 'LISTENING');
  replyBox.textContent = 'Listening...';
  window.__onNativeSpeechReady = () => {
    setOrb('listening', 'LISTENING');
  };
  window.__onNativeSpeechResult = (text, isFinal) => {
    const clean = String(text || '').trim();
    if (!clean) return;
    replyBox.textContent = clean;
    if (isFinal) {
      isListening = false;
      activeMode = 'idle';
      desiredMode = 'idle';
      runCommand(clean);
    }
  };
  window.__onNativeSpeechError = (msg) => {
    isListening = false;
    activeMode = 'idle';
    desiredMode = 'idle';
    setOrb('idle', 'SIGMA');
    replyBox.textContent = `Voice: ${msg || 'Try again'}`;
  };
  window.__onNativeSpeechEnd = () => {
    isListening = false;
    activeMode = 'idle';
    desiredMode = 'idle';
    if (orbBtn.classList.contains('listening')) {
      setOrb('idle', 'SIGMA');
    }
  };
  window.SigmaNative.startListening();
}

function startCommandListening() {
  if (hasNativeBridge()) {
    startNativeVoice();
    return;
  }
  if (!recognition || preferAudioRecorder) {
    startAudioRecording();
    return;
  }
  muteUntil = 0;
  desiredMode = 'command';
  setOrb('listening', 'LISTENING');
  if (isListening) {
    if (activeMode === 'command') return;
    try { recognition.abort(); } catch {}
    scheduleModeTransition(220);
    return;
  }
  scheduleModeTransition(10);
}

function initVoice() {
  if (hasNativeBridge()) return;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  recognition = new SR();
  recognition.lang = 'en-US';
  recognition.interimResults = true;
  recognition.onstart = () => {
    isListening = true;
    lastRecognitionError = '';
    activeMode = desiredMode === 'command' ? 'command' : 'wake';
    if (activeMode === 'command') setOrb('listening', 'LISTENING');
  };
  recognition.onresult = (e) => {
    if (isSpeaking || window.speechSynthesis?.speaking) return;
    if (activeMode !== 'command' && Date.now() < muteUntil) return;

    let full = '';
    let hasFinal = false;
    for (let i = e.resultIndex; i < e.results.length; i++) {
      full += e.results[i][0].transcript;
      if (e.results[i].isFinal) hasFinal = true;
    }
    const trimmed = full.trim();
    if (activeMode === 'command') {
      replyBox.textContent = trimmed || '...';
    }
    if (!hasFinal || !trimmed) return;

    if (activeMode === 'wake') {
      const hasWake = /\b(?:hey|hi|ok|okay|yo|hello)?\s*sigma\b/i.test(trimmed);
      if (!hasWake) return;
      if (navigator.vibrate) navigator.vibrate([80]);
      const afterWake = trimmed.replace(/^(?:hey|hi|ok|okay|yo|hello)?\s*sigma[\s,.:-]*/i, '').trim();
      if (!afterWake || /^(?:wake\s+up|are\s+you\s+there)$/i.test(afterWake)) {
        speak(`Yes, ${getMobileSettings().userName || 'Sir'}?`, () => startCommandListening());
      } else {
        desiredMode = 'idle';
        activeMode = 'idle';
        try { recognition.abort(); } catch {}
        runCommand(afterWake);
      }
      return;
    }

    desiredMode = 'idle';
    activeMode = 'idle';
    try { recognition.stop(); } catch {}
    runCommand(trimmed);
  };
  recognition.onerror = (e) => {
    lastRecognitionError = String(e.error || '');
    const wasCommand = activeMode === 'command' || desiredMode === 'command';
    if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(lastRecognitionError)) {
      wakeBlocked = true;
      desiredMode = 'idle';
    }
    if (wasCommand) {
      isListening = false;
      activeMode = 'idle';
      desiredMode = 'idle';
      if (['not-allowed', 'service-not-allowed', 'network', 'audio-capture'].includes(lastRecognitionError) && navigator.mediaDevices?.getUserMedia) {
        preferAudioRecorder = true;
        startAudioRecording();
        return;
      }
      replyBox.textContent = `Voice unavailable (${lastRecognitionError}). Add your Gemini key in SETUP or use keyboard mic.`;
      setOrb('idle', 'SIGMA');
    }
  };
  recognition.onend = () => {
    isListening = false;
    const endedMode = activeMode;
    activeMode = 'idle';
    if (desiredMode === 'command' && !isSpeaking) {
      setOrb('listening', 'LISTENING');
      scheduleModeTransition(60);
      return;
    }
    if (endedMode === 'command' || (orbBtn.classList.contains('listening') && (!mediaRecorder || mediaRecorder.state !== 'recording'))) {
      setOrb('idle', 'SIGMA');
    }
    if (getMobileSettings().wakeWordEnabled && !wakeBlocked && !isSpeaking && !document.hidden) {
      desiredMode = 'wake';
      scheduleModeTransition(lastRecognitionError === 'network' ? 2500 : 750);
    } else {
      desiredMode = 'idle';
    }
  };
}

function startMicSessionNow() {
  if (hasNativeBridge()) {
    startNativeVoice();
    return;
  }
  if (preferAudioRecorder || !recognition) { startAudioRecording(); return; }
  startCommandListening();
}

function triggerMic() {
  if (hasNativeBridge()) {
    if (isListening) {
      isListening = false;
      activeMode = 'idle';
      desiredMode = 'idle';
      setOrb('idle', 'SIGMA');
      window.SigmaNative.stopListening();
      return;
    }
    const dailyGreet = consumeDailyWakeGreeting(getMobileSettings().userName || 'Sivakumar');
    if (dailyGreet) {
      replyBox.textContent = dailyGreet;
      speak(dailyGreet, () => startMicSessionNow());
      return;
    }
    startNativeVoice();
    return;
  }
  if (mediaRecorder && mediaRecorder.state === 'recording') { stopAudioRecording(); return; }
  if (isListening && activeMode === 'command') {
    desiredMode = getMobileSettings().wakeWordEnabled && !wakeBlocked ? 'wake' : 'idle';
    activeMode = 'idle';
    setOrb('idle', 'SIGMA');
    try { recognition.stop(); } catch {}
    return;
  }
  const dailyGreet = consumeDailyWakeGreeting(getMobileSettings().userName || 'Sivakumar');
  if (dailyGreet) {
    replyBox.textContent = dailyGreet;
    speak(dailyGreet, () => startMicSessionNow());
    return;
  }
  startMicSessionNow();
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
    if (cloudBrainReady) {
      await fetch('./api/brain', {
        method: 'POST',
        headers: brainHeaders(),
        body: JSON.stringify({ action: 'import_contacts', contacts: mapped })
      }).catch(() => {});
    }
    updateHeaderUi();
    replyBox.textContent = `Imported ${summary.added} new and updated ${summary.updated} contacts directly on your phone (Total: ${summary.contactsCount}).`;
    speak(`Synced ${summary.total} contacts.`);
    return true;
  } catch (err) {
    if (err?.name === 'AbortError') return true;
    return false;
  }
}

window.__sigmaTriggerNativeMic = triggerMic;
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
  b.addEventListener('click', () => runCommand(b.dataset.activeCmd || b.dataset.cmd || ''));
});

modeBtn.addEventListener('click', () => {
  const s = getMobileSettings();
  if (s.mode !== 'pc' && !cloudBrainReady && !normalizePcUrl(s.pcUrl)) {
    setupBtn.click();
    replyBox.textContent = 'Connect Cloud Brain (GitHub Gist) or enter your local PC URL + PIN in SETUP first.';
    return;
  }
  const nextMode = s.mode === 'pc' ? 'phone' : 'pc';
  saveMobileSettings({ mode: nextMode });
  updateHeaderUi();
  replyBox.textContent =
    nextMode === 'pc'
      ? 'Switched to PC Connected mode (commands run on your Windows PC).'
      : 'Switched to Phone Standalone mode (runs directly on your phone).';
});

ttsBtn.addEventListener('click', () => {
  const cur = getMobileSettings();
  saveMobileSettings({ ttsEnabled: !cur.ttsEnabled });
  updateHeaderUi();
});

wakeBtn?.addEventListener('click', async () => {
  const cur = getMobileSettings();
  const next = !cur.wakeWordEnabled;
  saveMobileSettings({ wakeWordEnabled: next });
  wakeBlocked = false;
  updateHeaderUi();
  await syncWakeLock();
  if (next) {
    if (!recognition) {
      replyBox.textContent = 'Continuous "Sigma" wake word requires Chrome SpeechRecognition support; tap Orb/MIC to speak.';
    } else {
      desiredMode = 'wake';
      scheduleModeTransition(150);
      replyBox.textContent = 'Hands-free WAKE ON: Say "Sigma" anytime while Sigma Mobile is on screen (screen kept awake). Android/iOS OS stops web apps in background.';
    }
  } else {
    if (activeMode === 'wake' && recognition) {
      desiredMode = 'idle';
      activeMode = 'idle';
      try { recognition.abort(); } catch {}
    }
    replyBox.textContent = 'Hands-free wake turned OFF. Tap the Orb or MIC anytime.';
  }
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
  if (cloudBrainReady) {
    await fetch('./api/brain', {
      method: 'POST',
      headers: brainHeaders(),
      body: JSON.stringify({ action: 'import_contacts', contacts: getContacts() })
    }).catch(() => {});
  }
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
  profileInput.value = s.profileText || '';
  pcUrlInput.value = s.pcUrl || '';
  pcPinInput.value = s.pcPin || '';
  gistIdInput.value = s.gistId || '';
  gistTokenInput.value = s.gistToken || '';
  updateHeaderUi();
  setupModal.classList.remove('hidden');
});

closeSetupBtn.addEventListener('click', () => setupModal.classList.add('hidden'));

syncBrainBtn.addEventListener('click', async () => {
  const cleanGist = extractGistId(gistIdInput.value);
  gistIdInput.value = cleanGist;
  saveMobileSettings({
    pcPin: pcPinInput.value.trim(),
    gistId: cleanGist,
    gistToken: gistTokenInput.value.trim(),
    geminiApiKey: geminiKeyInput.value.trim()
  });
  replyBox.textContent = 'Connecting to Shared Cloud Brain...';
  const ok = await initCloudBrain({ pullFull: true });
  if (ok) {
    setupModal.classList.add('hidden');
    replyBox.textContent = `Shared Cloud Brain connected! Synced ${getContacts().length} contacts and profile.`;
  } else {
    setupModal.classList.add('hidden');
    replyBox.textContent = lastBrainError
      ? `Cloud Brain failed: ${lastBrainError}`
      : 'Shared Brain not configured yet. Enter Phone/Brain PIN, Gist ID, and GitHub Token in SETUP.';
  }
});

testPcBtn.addEventListener('click', async () => {
  const base = normalizePcUrl(pcUrlInput.value);
  if (!base) {
    replyBox.textContent = 'Enter your PC URL first (e.g. https://10.166.139.26:4443).';
    return;
  }
  saveMobileSettings({ pcUrl: base, pcPin: pcPinInput.value.trim() });
  try {
    const h = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(4000) }).then((r) => r.json());
    if (!h?.ok) throw new Error('Unexpected response');
    connectPcBridge();
    setupModal.classList.add('hidden');
    replyBox.textContent = `Connected to PC Sigma at ${base}! Tap PHONE/PC at the top to switch anytime.`;
  } catch (err) {
    setupModal.classList.add('hidden');
    if (base.startsWith('https://')) showTrustPcCertBanner(base);
    replyBox.textContent = `PC link test failed (${err.message}). Check PC is running on same network, or tap the banner above to trust the PC HTTPS cert.`;
  }
});

openPcPageBtn.addEventListener('click', () => {
  const base = normalizePcUrl(pcUrlInput.value || getMobileSettings().pcUrl);
  if (!base) {
    replyBox.textContent = 'Enter your PC URL first (e.g. https://10.166.139.26:4443 or http://10.166.139.26:4242).';
    return;
  }
  window.open(`${base}/phone`, '_blank');
});

setupForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const nextPcUrl = normalizePcUrl(pcUrlInput.value);
  saveMobileSettings({
    userName: userNameInput.value.trim() || 'Sigma',
    geminiApiKey: geminiKeyInput.value.trim(),
    geminiModel: geminiModelInput.value.trim() || 'gemini-3.1-flash-lite',
    voiceName: voiceNameInput.value.trim(),
    city: cityInput.value.trim(),
    profileText: profileInput.value.trim(),
    pcUrl: nextPcUrl,
    pcPin: pcPinInput.value.trim(),
    gistId: extractGistId(gistIdInput.value),
    gistToken: gistTokenInput.value.trim()
  });
  updateHeaderUi();
  syncNativeConfig();
  initCloudBrain({ pullFull: true });
  connectPcBridge();
  setupModal.classList.add('hidden');
  replyBox.textContent = nextPcUrl
    ? 'Saved on phone! PC link enabled (auto-connects when PC is on the same network).'
    : 'Sigma Mobile settings saved directly on this phone.';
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

window.addEventListener('online', () => {
  updateHeaderUi();
  initCloudBrain({ pullFull: false });
  connectPcBridge();
});
window.addEventListener('offline', () => {
  pcLinked = false;
  cloudBrainReady = false;
  updateHeaderUi();
});
document.addEventListener('visibilitychange', () => {
  syncWakeLock();
  if (!document.hidden && getMobileSettings().pcUrl && (!pcEvents || pcEvents.readyState === EventSource.CLOSED)) {
    connectPcBridge();
  }
  if (!document.hidden && cloudBrainReady) {
    pollCloudPhoneActions();
  }
  if (!document.hidden && getMobileSettings().wakeWordEnabled && !wakeBlocked && desiredMode !== 'command') {
    desiredMode = 'wake';
    scheduleModeTransition(300);
  } else if (document.hidden && activeMode === 'wake' && recognition) {
    activeMode = 'idle';
    try { recognition.abort(); } catch {}
  }
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

initVoices();
initVoice();
updateHeaderUi();
syncNativeConfig();
initCloudBrain({ pullFull: true }).then(() => syncNativeConfig()).catch(() => {});
connectPcBridge();

const launchParams = new URLSearchParams(window.location.search);
if (launchParams.get('handsfree') === '1') {
  saveMobileSettings({ wakeWordEnabled: true });
  updateHeaderUi();
  syncWakeLock();
  if (recognition) {
    desiredMode = 'wake';
    scheduleModeTransition(400);
  }
} else if (launchParams.get('wake') === '1') {
  setTimeout(() => triggerMic(), 350);
} else if (getMobileSettings().wakeWordEnabled && recognition) {
  syncWakeLock();
  desiredMode = 'wake';
  scheduleModeTransition(500);
}
