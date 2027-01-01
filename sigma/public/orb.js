import { cancelSpeech, initVoices, speakWithVoice } from '/tts-voice.js';
import { toThanglish } from '/thanglish.js';

const isBridgeMode = new URLSearchParams(window.location.search).get('bridge') === '1';
if (isBridgeMode) {
  document.title = 'SIGMA';
  document.body.classList.add('is-hidden');
}

const SILENCE_STOP_MS = 1200;
const ZERO_MIC_MS = 3500;
const RECORDER_ROLL_MS = 12000;
const MAX_SPEECH_RECORD_MS = 12000;
const METER_TICK_MS = 100;
const LEVEL_PUSH_MS = 200;
const API_TIMEOUT_MS = 10000;
const AUTO_RELISTEN_DELAY_MS = 500;
const DEFAULT_INACTIVITY_SEC = 60;

let settings = {
  userName: 'Sir',
  speechLang: 'ta-IN',
  accentColor: '#22d3ee',
  ttsEnabled: true,
  voiceName: '',
  hasGeminiKey: true,
  hasElevenLabsVoice: false,
  continuousVoice: true,
  inactivityTimeoutSec: DEFAULT_INACTIVITY_SEC,
  clapWakeEnabled: false
};

let conversationSessionActive = false;
let consecutiveMicErrors = 0;
let currentOrbState = 'idle';
let currentLiveLabel = '';
let isSpeaking = false;
let lastReportedState = '';
let lastReportedTranscript = '';
let lastLevelSentAt = 0;
let lastPostedSiriState = '';
let pillReplyTimer = null;
let relistenTimer = null;
let waitingResetTimer = null;
let lastActivateAt = 0;

// Single mic capture session state
let activeRecording = false;
let activeMicStream = null;
let activeMicDeviceName = 'Default Microphone';
let activeRecorder = null;
let activeChunks = [];
let activeAudioCtx = null;
let activeAnalyser = null;
let activeMeterTimer = null;
let activeStopTimer = null;
let activeSrCommitTimer = null;
let activePreviewRec = null;
let cancelCurrentCapture = false;
let recyclingRecorderOnly = false;
let captureSpeechDetected = false;
let captureSpeechStartedAt = 0;
let recorderRollStartedAt = 0;
let sessionWaitStartedAt = 0;
let captureMaxPeak = 0;
let captureStopReason = '';

// Transcript & deduplication state (lastInterim is NEVER discarded)
let sessionInterimText = '';
let sessionFinalText = '';
let sessionCommitted = false;
let lastCommittedKey = '';
let lastCommittedAt = 0;

window.addEventListener('error', (e) => {
  postOrbTelemetry({ lastEvent: 'js_error', lastError: String(e?.message || 'err') });
});

async function api(url, options = {}, timeoutMs = API_TIMEOUT_MS) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.code || '';
    throw err;
  }
  return data;
}

function postOrbTelemetry(patch = {}) {
  fetch('/api/orb/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  }).catch(() => {});
}

function idleLabel() {
  return 'SIGMA';
}

function defaultLivePrompt() {
  return 'கேக்குறேன் bro';
}

function getInactivityMs() {
  const sec = Number(settings?.inactivityTimeoutSec || DEFAULT_INACTIVITY_SEC);
  return Math.max(10000, Math.min(600000, (Number.isFinite(sec) ? sec : DEFAULT_INACTIVITY_SEC) * 1000));
}

function clearPillReplyTimer() {
  if (pillReplyTimer) {
    clearTimeout(pillReplyTimer);
    pillReplyTimer = null;
  }
}

function clearRelistenTimer() {
  if (relistenTimer) {
    clearTimeout(relistenTimer);
    relistenTimer = null;
  }
}

function scheduleAutoRelisten(delayMs = AUTO_RELISTEN_DELAY_MS, source = 'auto_loop') {
  clearRelistenTimer();
  if (!conversationSessionActive || isSpeaking) return;
  console.log(`[SIGMA MIC] scheduling auto-relisten in ${delayMs}ms (${source})`);
  relistenTimer = setTimeout(() => {
    relistenTimer = null;
    if (conversationSessionActive && !isSpeaking && !activeRecording) {
      startGeminiMicSession(source);
    }
  }, delayMs);
}

function isInstantLocalCommand(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[.!?,]+$/g, '')
    .trim();
  if (!clean) return false;
  return (
    /^(?:please\s+)?(?:open|launch|start)\s+(?:(?:google\s+)?chrome(?:\s+browser)?|you\s*tube|yt)$/.test(clean) ||
    /^(?:(?:google\s+)?chrome|you\s*tube|yt)\s+(?:open(?:\s*pannu|\s*panu)?|thira)$/.test(clean) ||
    /^(?:vanakkam|வணக்கம்)(?:\s+(?:sollu|சொல்லு|bro|sigma))?$/iu.test(clean) ||
    /^(?:(?:sigma|சிக்மா)\s+)?(?:pothum|podhum|போதும்|mudinjiduchu|mudinchiduchu|முடிஞ்சிடுச்சு|off\s*(?:pannu|panu|பண்ணு)|stop\s+listening)(?:\s+bro)?$/iu.test(clean)
  );
}

function setOrbState(state, detail = '', extra = {}) {
  currentOrbState = state;
  if (state === 'idle') {
    clearPillReplyTimer();
    currentLiveLabel = '';
  } else if (state === 'listening') {
    clearPillReplyTimer();
    currentLiveLabel = currentLiveLabel || defaultLivePrompt();
  }
  if (state !== lastPostedSiriState || (state === 'idle' && lastReportedTranscript)) {
    lastPostedSiriState = state;
    const tx = state === 'listening' ? currentLiveLabel : state === 'speaking' ? currentLiveLabel : '';
    lastReportedState = state;
    lastReportedTranscript = tx;
    postOrbTelemetry({
      state,
      transcript: tx,
      detail: detail || tx || idleLabel(),
      ...(state !== 'listening' ? { micLevel: 0, micBands: [] } : {}),
      ...extra
    });
  }
}

function showPillBanner(text, { state = 'idle', holdMs = 4000, lastEvent = '', lastError = '', transliterate = false, onDone = null } = {}) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const clean = transliterate ? toThanglish(raw) : raw;
  if (!clean) return;
  clearPillReplyTimer();
  currentOrbState = state;
  currentLiveLabel = clean;
  lastReportedState = state;
  lastReportedTranscript = clean;
  lastPostedSiriState = state;
  postOrbTelemetry({
    state,
    transcript: clean,
    detail: clean,
    micLevel: 0,
    micBands: [],
    ...(lastEvent ? { lastEvent } : {}),
    ...(lastError !== undefined ? { lastError } : {})
  });
  if (holdMs > 0) {
    pillReplyTimer = setTimeout(() => {
      pillReplyTimer = null;
      if (!activeRecording && !isSpeaking) {
        lastReportedTranscript = '';
        setOrbState('idle', idleLabel());
      }
      if (typeof onDone === 'function') onDone();
    }, holdMs);
  }
}

const FATAL_CODES = new Set(['MIC_PERMISSION', 'NO_MIC', 'UNSUPPORTED', 'MISSING_GEMINI_KEY']);

function showTamilError(message, errorCode = 'MIC_ERROR') {
  console.warn(`[SIGMA MIC] error (${errorCode}):`, message);
  const fatal = FATAL_CODES.has(errorCode);
  if (fatal) {
    conversationSessionActive = false;
  } else {
    consecutiveMicErrors += 1;
    if (errorCode === 'ZERO_AUDIO' && consecutiveMicErrors >= 3) {
      conversationSessionActive = false;
    }
  }
  const willRecover = conversationSessionActive && !fatal;
  const holdMs = willRecover ? 1800 : 4200;
  showPillBanner(message, {
    state: 'idle',
    holdMs,
    lastEvent: `mic_error:${errorCode}`,
    lastError: message,
    onDone: () => {
      if (willRecover && conversationSessionActive && !isSpeaking && !activeRecording) {
        scheduleAutoRelisten(AUTO_RELISTEN_DELAY_MS, 'error_recover');
      }
    }
  });
}

function mapMicErrorToTamil(err, devName = activeMicDeviceName) {
  const name = String(err?.name || '');
  const code = String(err?.code || '');
  const msg = String(err?.message || '');

  if (code === 'MISSING_GEMINI_KEY') {
    return { text: 'Gemini API key இல்ல bro! Settings-ல key add பண்ணுங்க', code };
  }
  if (name === 'TimeoutError' || name === 'AbortError' || /timed?\s*out|aborted/i.test(msg)) {
    return { text: 'Server / Gemini 5s timeout bro — திரும்ப கேக்குறேன்', code: 'API_TIMEOUT' };
  }
  if (!navigator.onLine || code === 'NETWORK_ERROR' || /failed to fetch|network|enotfound/i.test(msg)) {
    return { text: 'Internet இல்ல bro! Network check பண்ணுங்க', code: code || 'NO_INTERNET' };
  }
  if (code === 'GEMINI_BUSY' || /busy|503|429/i.test(msg)) {
    return { text: 'Gemini busy bro — திரும்ப try பண்றேன்', code: 'GEMINI_BUSY' };
  }
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return { text: 'Mic permission இல்ல bro! Mic allow பண்ணுங்க', code: 'MIC_PERMISSION' };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return { text: 'Mic இல்ல bro! Microphone connect பண்ணுங்க', code: 'NO_MIC' };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return { text: `Mic வேற app-ல busy-யா இருக்கு bro (${devName})`, code: 'MIC_BUSY' };
  }
  return { text: `Error bro: ${msg || name || 'unknown'}`, code: code || name || 'MIC_ERR' };
}

function stopPreviewRecognition() {
  if (activeSrCommitTimer) {
    clearTimeout(activeSrCommitTimer);
    activeSrCommitTimer = null;
  }
  if (activePreviewRec) {
    try {
      activePreviewRec.onresult = null;
      activePreviewRec.onerror = null;
      activePreviewRec.onend = null;
      activePreviewRec.abort();
    } catch {}
    activePreviewRec = null;
  }
}

function startOneShotPreviewRecognition() {
  stopPreviewRecognition();
  if (!navigator.onLine) return;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  try {
    const rec = new SR();
    rec.lang = String(settings?.speechLang || 'ta-IN').trim() || 'ta-IN';
    rec.continuous = false;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      if (!activeRecording) return;
      let combined = '';
      let finals = '';
      for (let i = 0; i < e.results.length; i++) {
        const segTxt = String(e.results[i]?.[0]?.transcript || '').trim();
        if (!segTxt) continue;
        combined += segTxt + ' ';
        if (e.results[i].isFinal) {
          finals += segTxt + ' ';
        }
      }
      const rawPreview = combined.replace(/\s+/g, ' ').trim();
      const rawFinal = finals.replace(/\s+/g, ' ').trim();
      if (rawPreview) {
        sessionInterimText = rawPreview;
        if (rawFinal) sessionFinalText = rawFinal;
        const displayPreview = toThanglish(rawPreview);
        if (displayPreview !== currentLiveLabel) {
          currentLiveLabel = displayPreview;
          lastReportedTranscript = displayPreview;
          console.log(`[SIGMA MIC] interim: "${rawPreview}"`);
          postOrbTelemetry({
            state: 'listening',
            transcript: displayPreview,
            lastEvent: 'mic_interim',
            detail: displayPreview
          });
        }
        if (rawFinal) {
          if (activeSrCommitTimer) clearTimeout(activeSrCommitTimer);
          activeSrCommitTimer = setTimeout(() => {
            if (activeRecording && !sessionCommitted) {
              stopRecorderCapture(false, 'sr_final');
            }
          }, 260);
        }
      }
    };
    rec.onerror = (ev) => {
      const errName = String(ev?.error || '');
      console.log(`[SIGMA MIC] preview_sr_error: ${errName}, saved lastInterim="${sessionInterimText}"`);
      stopPreviewRecognition();
      if (activeRecording && (sessionFinalText || sessionInterimText) && errName !== 'aborted') {
        stopRecorderCapture(false, `sr_err_${errName || 'end'}`);
      }
    };
    rec.onend = () => {
      const hadSaved = Boolean(sessionFinalText || sessionInterimText);
      console.log(`[SIGMA MIC] preview_sr_onend: lastInterim="${sessionInterimText}" lastFinal="${sessionFinalText}"`);
      stopPreviewRecognition();
      if (activeRecording && hadSaved && !sessionCommitted) {
        setTimeout(() => {
          if (activeRecording && !sessionCommitted && (sessionFinalText || sessionInterimText)) {
            stopRecorderCapture(false, 'sr_onend_commit');
          }
        }, 320);
      } else if (activeRecording && !hadSaved && conversationSessionActive && navigator.onLine) {
        // Re-arm preview silently once only if user hasn't spoken yet during 60s wait (not a tight loop)
        setTimeout(() => {
          if (activeRecording && !activePreviewRec && !sessionCommitted) {
            startOneShotPreviewRecognition();
          }
        }, 700);
      }
    };
    activePreviewRec = rec;
    rec.start();
  } catch {
    stopPreviewRecognition();
  }
}

function releaseMicResources() {
  if (activeMeterTimer) {
    clearInterval(activeMeterTimer);
    activeMeterTimer = null;
  }
  if (activeStopTimer) {
    clearTimeout(activeStopTimer);
    activeStopTimer = null;
  }
  stopPreviewRecognition();
  if (activeAudioCtx && activeAudioCtx.state !== 'closed') {
    activeAudioCtx.close().catch(() => {});
  }
  activeAudioCtx = null;
  activeAnalyser = null;
  if (activeMicStream) {
    try {
      activeMicStream.getTracks().forEach((track) => {
        try { track.stop(); } catch {}
      });
    } catch {}
    activeMicStream = null;
  }
}

// =========================================================================
// Optional Pipecat Real-Time Voice Client (127.0.0.1 WebSocket PCM)
// =========================================================================
let pipecatWs = null;
let pipecatActive = false;
let pipecatInCtx = null;
let pipecatOutCtx = null;
let pipecatProc = null;
let pipecatMicStream = null;
let pipecatPlaybackSources = new Set();
let pipecatNextPlayTime = 0;

function clearPipecatPlayback() {
  for (const src of pipecatPlaybackSources) {
    try { src.stop(); } catch {}
    try { src.disconnect(); } catch {}
  }
  pipecatPlaybackSources.clear();
  if (pipecatOutCtx) {
    pipecatNextPlayTime = pipecatOutCtx.currentTime;
  } else {
    pipecatNextPlayTime = 0;
  }
}

function downsampleToInt16Pcm(float32Input, inputRate, targetRate = 16000) {
  if (!float32Input || !float32Input.length) return null;
  if (inputRate === targetRate) {
    const out = new Int16Array(float32Input.length);
    for (let i = 0; i < float32Input.length; i++) {
      const s = Math.max(-1, Math.min(1, float32Input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out.buffer;
  }
  const ratio = inputRate / targetRate;
  const newLen = Math.max(1, Math.floor(float32Input.length / ratio));
  const out = new Int16Array(newLen);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < newLen) {
    const nextOffsetBuffer = Math.min(float32Input.length, Math.round((offsetResult + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += float32Input[i];
      count += 1;
    }
    const sample = count > 0 ? accum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    offsetResult += 1;
    offsetBuffer = nextOffsetBuffer;
  }
  return out.buffer;
}

function playPipecatPcm24k(arrayBuffer) {
  if (!pipecatActive || !arrayBuffer || arrayBuffer.byteLength < 2) return;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  if (!pipecatOutCtx || pipecatOutCtx.state === 'closed') {
    pipecatOutCtx = new AudioCtx({ sampleRate: 24000 });
    pipecatNextPlayTime = pipecatOutCtx.currentTime;
  }
  if (pipecatOutCtx.state === 'suspended') {
    pipecatOutCtx.resume().catch(() => {});
  }
  const int16 = new Int16Array(arrayBuffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 32768.0;
  }
  const buf = pipecatOutCtx.createBuffer(1, float32.length, 24000);
  buf.getChannelData(0).set(float32);
  const src = pipecatOutCtx.createBufferSource();
  src.buffer = buf;
  src.connect(pipecatOutCtx.destination);
  const now = pipecatOutCtx.currentTime;
  if (pipecatNextPlayTime < now + 0.02) {
    pipecatNextPlayTime = now + 0.02;
  }
  pipecatPlaybackSources.add(src);
  src.onended = () => pipecatPlaybackSources.delete(src);
  src.start(pipecatNextPlayTime);
  pipecatNextPlayTime += buf.duration;
}

function stopPipecatVoiceClient(reason = 'user_off') {
  const wasActive = pipecatActive || Boolean(pipecatWs || pipecatMicStream);
  pipecatActive = false;
  clearPipecatPlayback();
  if (pipecatProc) {
    try { pipecatProc.onaudioprocess = null; pipecatProc.disconnect(); } catch {}
    pipecatProc = null;
  }
  if (pipecatInCtx && pipecatInCtx.state !== 'closed') {
    pipecatInCtx.close().catch(() => {});
  }
  pipecatInCtx = null;
  if (pipecatOutCtx && pipecatOutCtx.state !== 'closed') {
    pipecatOutCtx.close().catch(() => {});
  }
  pipecatOutCtx = null;
  if (pipecatMicStream) {
    try {
      pipecatMicStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
    } catch {}
    pipecatMicStream = null;
  }
  if (pipecatWs) {
    try {
      if (pipecatWs.readyState === WebSocket.OPEN) {
        pipecatWs.send(JSON.stringify({ type: 'stop', reason }));
      }
      pipecatWs.onopen = null;
      pipecatWs.onmessage = null;
      pipecatWs.onerror = null;
      pipecatWs.onclose = null;
      pipecatWs.close();
    } catch {}
    pipecatWs = null;
  }
  if (wasActive) {
    console.log(`[SIGMA PIPECAT] browser client stopped (${reason})`);
  }
}

async function startPipecatVoiceClient(wsUrl) {
  stopPipecatVoiceClient('restart');
  cancelActiveMic('switching_to_pipecat');
  conversationSessionActive = true;
  pipecatActive = true;

  if (!navigator.mediaDevices?.getUserMedia) {
    stopPipecatVoiceClient('unsupported_mic');
    startGeminiMicSession('pipecat_fallback_mic');
    return false;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
  } catch (err) {
    stopPipecatVoiceClient('mic_error');
    const mapped = mapMicErrorToTamil(err);
    showTamilError(mapped.text, mapped.code);
    fetch('/api/pipecat/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'mic_error' }) }).catch(() => {});
    return false;
  }

  if (!pipecatActive) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch {}
    return false;
  }
  pipecatMicStream = stream;

  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  pipecatWs = ws;
  let lastLevelPush = 0;
  let fallbackTriggered = false;

  ws.onopen = async () => {
    if (!pipecatActive || pipecatWs !== ws) return;
    console.log(`[SIGMA PIPECAT] browser WS connected -> ${wsUrl}`);
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    pipecatInCtx = new AudioCtx();
    if (pipecatInCtx.state === 'suspended') await pipecatInCtx.resume();
    const src = pipecatInCtx.createMediaStreamSource(stream);
    const proc = pipecatInCtx.createScriptProcessor(1024, 1, 1);
    const silentGain = pipecatInCtx.createGain();
    silentGain.gain.value = 0;
    pipecatProc = proc;

    proc.onaudioprocess = (ev) => {
      if (!pipecatActive || ws.readyState !== WebSocket.OPEN) return;
      const input = ev.inputBuffer.getChannelData(0);
      let sq = 0;
      for (let i = 0; i < input.length; i++) sq += input[i] * input[i];
      const rms = Math.sqrt(sq / input.length);
      const now = Date.now();
      if (now - lastLevelPush >= 200 && currentOrbState === 'listening') {
        lastLevelPush = now;
        postOrbTelemetry({ state: 'listening', micLevel: Math.min(1, Number((rms * 12).toFixed(3))) });
      }
      const pcmBuf = downsampleToInt16Pcm(input, pipecatInCtx.sampleRate, 16000);
      if (pcmBuf) {
        try { ws.send(pcmBuf); } catch {}
      }
    };
    src.connect(proc);
    proc.connect(silentGain);
    silentGain.connect(pipecatInCtx.destination);
    setOrbState('listening', 'LISTENING');
  };

  ws.onmessage = (ev) => {
    if (!pipecatActive) return;
    if (ev.data instanceof ArrayBuffer) {
      playPipecatPcm24k(ev.data);
      return;
    }
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'interrupt') {
          clearPipecatPlayback();
          setOrbState('listening', 'கேக்குறேன் bro');
        } else if (msg.type === 'state') {
          currentLiveLabel = msg.transcript || currentLiveLabel;
          setOrbState(msg.state || 'listening', msg.transcript || '');
        } else if (msg.type === 'transcript') {
          currentLiveLabel = toThanglish(String(msg.text || ''));
        } else if (msg.type === 'fallback') {
          fallbackTriggered = true;
          const errText = msg.reason || 'Gemini Live error — falling back';
          stopPipecatVoiceClient('fallback');
          showPillBanner(errText, {
            state: 'error',
            holdMs: 2200,
            lastError: errText,
            onDone: () => startGeminiMicSession('pipecat_fallback')
          });
        }
      } catch {}
    }
  };

  ws.onerror = () => {
    if (!pipecatActive || fallbackTriggered) return;
    fallbackTriggered = true;
    stopPipecatVoiceClient('ws_error');
    showPillBanner('Pipecat connection error — Classic Voice fallback', {
      state: 'error',
      holdMs: 1800,
      onDone: () => startGeminiMicSession('pipecat_ws_fallback')
    });
  };

  ws.onclose = () => {
    if (!pipecatActive || fallbackTriggered) return;
    stopPipecatVoiceClient('ws_closed');
    conversationSessionActive = false;
    setOrbState('idle', idleLabel());
  };
  return true;
}

function stopRecorderCapture(cancel = false, reason = 'manual') {
  cancelCurrentCapture = Boolean(cancel);
  recyclingRecorderOnly = false;
  captureStopReason = reason;
  if (activeRecorder && activeRecorder.state === 'recording') {
    try {
      activeRecorder.stop();
      return true;
    } catch {}
  }
  activeRecording = false;
  releaseMicResources();
  return false;
}

function cancelActiveMic(reason = 'cancelled') {
  if (activeRecording || activeRecorder || activeMicStream) {
    console.log(`[SIGMA MIC] mic off (${reason})`);
  }
  stopRecorderCapture(true, reason);
}

function deactivateConversationSession(reason = 'user_off') {
  console.log(`[SIGMA MIC] session OFF (${reason})`);
  conversationSessionActive = false;
  clearRelistenTimer();
  cancelSpeech();
  stopPipecatVoiceClient(reason);
  cancelActiveMic(reason);
  setOrbState('idle', idleLabel(), { lastEvent: `session_off:${reason}` });
}

async function handleInactivitySleep() {
  console.log('[SIGMA MIC] 60s inactivity -> entering sleep ("sleep போறேன் bro")');
  conversationSessionActive = false;
  clearRelistenTimer();
  cancelActiveMic('inactivity_sleep');
  postOrbTelemetry({ lastEvent: 'session_sleep', detail: 'sleep போறேன் bro' });
  showPillBanner('sleep போறேன் bro', {
    state: 'speaking',
    holdMs: 3200,
    lastEvent: 'session_sleep'
  });
  try {
    await fetch('/api/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'sleep poren bro', display: 'sleep போறேன் bro', endState: 'idle' })
    });
  } catch {}
}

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

function computeVocalsBands(freqData, sampleRate, fftSize) {
  const bands = [];
  const binHz = (sampleRate || 48000) / (fftSize || 512);
  const ranges = [
    [120, 220], [220, 340], [340, 480], [480, 660], [660, 880],
    [880, 1150], [1150, 1480], [1480, 1850], [1850, 2280],
    [2280, 2750], [2750, 3250], [3250, 3750], [3750, 4400]
  ];
  for (const [f0, f1] of ranges) {
    const i0 = Math.max(1, Math.floor(f0 / binHz));
    const i1 = Math.min(freqData.length - 1, Math.max(i0, Math.ceil(f1 / binHz)));
    let sum = 0;
    let count = 0;
    for (let i = i0; i <= i1; i++) {
      sum += freqData[i];
      count += 1;
    }
    const avg = count ? sum / (count * 255) : 0;
    bands.push(Math.min(1, Math.max(0, Math.pow(avg, 0.85) * 1.45)));
  }
  return bands;
}

async function commitAndExecuteCommand(rawTranscript, stage = 'gemini') {
  const tx = String(rawTranscript || '').replace(/\s+/g, ' ').trim();
  if (!tx) return false;
  if (sessionCommitted) {
    console.log(`[SIGMA MIC] dedupe skip (already committed): "${tx}"`);
    return false;
  }
  const normKey = tx.toLowerCase();
  const now = Date.now();
  if (lastCommittedKey === normKey && now - lastCommittedAt < 1500) {
    console.log(`[SIGMA MIC] dedupe skip (recent 1.5s duplicate): "${tx}"`);
    return false;
  }
  sessionCommitted = true;
  consecutiveMicErrors = 0;
  lastCommittedKey = normKey;
  lastCommittedAt = now;

  console.log(`[SIGMA MIC] final/commit (${stage}): "${tx}"`);
  postOrbTelemetry({ lastEvent: `mic_final_commit:${stage}`, detail: tx });

  showPillBanner(`புரிஞ்சிடுச்சு: ${toThanglish(tx)}`, {
    state: 'thinking',
    holdMs: 0,
    lastEvent: 'mic_transcript'
  });

  await runCommand(tx);
  return true;
}

function attachRecorderInstance(stream, mimeType) {
  activeChunks = [];
  recorderRollStartedAt = Date.now();
  let rec;
  try {
    rec = mimeType
      ? new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32000 })
      : new MediaRecorder(stream);
  } catch {
    rec = new MediaRecorder(stream);
  }
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) activeChunks.push(e.data);
  };
  rec.onstop = async () => {
    if (recyclingRecorderOnly && activeMicStream && activeRecording && conversationSessionActive) {
      recyclingRecorderOnly = false;
      activeRecorder = attachRecorderInstance(activeMicStream, mimeType);
      activeRecorder.start(150);
      return;
    }

    const wasCancelled = cancelCurrentCapture;
    const hadSpeech = captureSpeechDetected;
    const durationMs = Date.now() - (captureSpeechStartedAt || recorderRollStartedAt);
    const recType = rec?.mimeType || 'audio/webm';
    const maxPeak = captureMaxPeak;
    const stopReason = captureStopReason || 'stopped';
    const savedSpeechFallback = (sessionFinalText || sessionInterimText || '').trim();
    const chunks = activeChunks.slice();
    activeChunks = [];
    activeRecorder = null;
    activeRecording = false;

    releaseMicResources();

    const blob = chunks.length ? new Blob(chunks, { type: recType }) : null;
    const byteLen = blob ? blob.size : 0;
    console.log(
      `[SIGMA MIC] record stop reason=${stopReason} durationMs=${durationMs} bytes=${byteLen} peak=${maxPeak.toFixed(4)} lastInterim="${savedSpeechFallback}"`
    );
    postOrbTelemetry({
      lastEvent: `mic_record_stop:${stopReason}`,
      detail: `${durationMs}ms/${byteLen}B/peak=${maxPeak.toFixed(3)}`,
      micLevel: 0,
      micBands: []
    });

    if (
      wasCancelled &&
      ['sigma_speaking', 'shutdown', 'sse_replaced', 'replaced_by_tab', 'user_pill_off', 'inactivity_sleep'].includes(stopReason)
    ) {
      return;
    }

    if (savedSpeechFallback && isInstantLocalCommand(savedSpeechFallback)) {
      await commitAndExecuteCommand(savedSpeechFallback, 'local_fast_interim');
      return;
    }

    if (wasCancelled && !savedSpeechFallback) {
      if (stopReason === 'zero_mic') return;
      if (currentOrbState !== 'thinking' && currentOrbState !== 'speaking') {
        setOrbState('idle', idleLabel());
      }
      return;
    }

    const hasAudioForGemini = Boolean(blob && byteLen >= 1200 && (hadSpeech || maxPeak >= 0.008));
    if (!hasAudioForGemini) {
      if (savedSpeechFallback) {
        await commitAndExecuteCommand(savedSpeechFallback, 'lastInterim_no_audio_fallback');
        return;
      }
      showTamilError('சத்தம் சரியா கேக்கல bro — கொஞ்சம் சத்தமா பேசுங்க', 'NO_SPEECH');
      return;
    }

    if (settings.hasGeminiKey === false) {
      if (savedSpeechFallback) {
        await commitAndExecuteCommand(savedSpeechFallback, 'lastInterim_no_key_fallback');
        return;
      }
      showTamilError('Gemini API key இல்ல bro! Settings-ல key add பண்ணுங்க', 'MISSING_GEMINI_KEY');
      return;
    }

    showPillBanner(savedSpeechFallback ? `புரிஞ்சிடுச்சு: ${toThanglish(savedSpeechFallback)}` : 'யோசிக்கிறேன் bro...', {
      state: 'thinking',
      holdMs: 0
    });

    try {
      const txStart = Date.now();
      const audioBase64 = await blobToBase64(blob);
      console.log(`[SIGMA MIC] api_request /api/transcribe (${byteLen}B)`);
      postOrbTelemetry({ lastEvent: 'api_request:transcribe', detail: `${byteLen}B` });
      const res = await api(
        '/api/transcribe',
        {
          method: 'POST',
          body: JSON.stringify({ audioBase64, mimeType: recType })
        },
        API_TIMEOUT_MS
      );
      const rawTx = String(res?.transcript || '').trim();
      const txElapsed = Date.now() - txStart;
      console.log(`[SIGMA MIC] api_response /api/transcribe (${txElapsed}ms): "${rawTx}"`);

      const finalTx = rawTx || savedSpeechFallback;
      if (!finalTx) {
        showTamilError('சத்தம் சரியா கேக்கல bro — திரும்ப பேசுங்க', 'EMPTY_TRANSCRIPT');
        return;
      }

      await commitAndExecuteCommand(finalTx, rawTx ? 'gemini' : 'lastInterim_empty_gemini_fallback');
    } catch (err) {
      console.warn(`[SIGMA MIC] api_error /api/transcribe: ${err.message}`);
      postOrbTelemetry({ lastEvent: 'api_error:transcribe', lastError: err.message });
      if (savedSpeechFallback) {
        await commitAndExecuteCommand(savedSpeechFallback, 'lastInterim_api_error_fallback');
        return;
      }
      const mapped = mapMicErrorToTamil(err);
      showTamilError(mapped.text, mapped.code);
    }
  };
  return rec;
}

async function startGeminiMicSession(triggerSource = 'click') {
  clearRelistenTimer();
  if (isSpeaking) {
    console.log('[SIGMA MIC] deferring mic start while Sigma is speaking');
    return false;
  }
  if (activeRecording) {
    if (triggerSource === 'pill_click' || triggerSource === 'click') {
      const hasCapturedSpeech = Boolean(captureSpeechDetected || sessionInterimText || sessionFinalText || captureMaxPeak >= 0.015);
      if (hasCapturedSpeech) {
        conversationSessionActive = false;
        stopRecorderCapture(false, 'user_pill_submit');
        return true;
      }
      deactivateConversationSession('user_pill_off');
      return true;
    }
    const hasSavedText = Boolean(sessionFinalText || sessionInterimText || captureSpeechDetected);
    stopRecorderCapture(!hasSavedText, 'retrigger_stop');
    return true;
  }

  conversationSessionActive = true;
  console.log(`[SIGMA MIC] session ON (${triggerSource}) -> initializing single mic stream`);
  postOrbTelemetry({ lastEvent: 'mic_click', lastError: '', detail: `click:${triggerSource}` });

  if (!navigator.onLine) {
    showTamilError('Internet இல்ல bro! Network check பண்ணுங்க', 'NO_INTERNET');
    return false;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    showTamilError('Mic support இல்ல bro இந்த browser-ல', 'UNSUPPORTED');
    return false;
  }

  releaseMicResources();

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
  } catch (err) {
    const mapped = mapMicErrorToTamil(err);
    showTamilError(mapped.text, mapped.code);
    return false;
  }

  // If Sigma started speaking or session was closed while getUserMedia was pending, release tracks immediately
  if (!conversationSessionActive || isSpeaking) {
    try { stream.getTracks().forEach((t) => { try { t.stop(); } catch {} }); } catch {}
    return false;
  }

  const audioTrack = stream.getAudioTracks()[0];
  activeMicDeviceName = String(audioTrack?.label || 'Default Microphone').trim() || 'Default Microphone';
  activeMicStream = stream;
  cancelCurrentCapture = false;
  recyclingRecorderOnly = false;
  captureSpeechDetected = false;
  captureSpeechStartedAt = 0;
  sessionWaitStartedAt = Date.now();
  captureMaxPeak = 0;
  captureStopReason = '';
  sessionInterimText = '';
  sessionFinalText = '';
  sessionCommitted = false;

  const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((m) =>
    MediaRecorder.isTypeSupported?.(m)
  ) || '';

  activeRecorder = attachRecorderInstance(stream, mimeType);

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      activeAudioCtx = new AudioCtx();
      if (activeAudioCtx.state === 'suspended') await activeAudioCtx.resume();
      if (!conversationSessionActive || isSpeaking) {
        releaseMicResources();
        return false;
      }
      const src = activeAudioCtx.createMediaStreamSource(stream);
      activeAnalyser = activeAudioCtx.createAnalyser();
      activeAnalyser.fftSize = 512;
      activeAnalyser.smoothingTimeConstant = 0.25;
      src.connect(activeAnalyser);

      const timeBuf = new Float32Array(activeAnalyser.fftSize);
      const freqBuf = new Uint8Array(activeAnalyser.frequencyBinCount);
      let noiseFloor = 0.007;
      let speechFrames = 0;
      let silenceStartedAt = 0;
      let lastLogAt = 0;

      activeMeterTimer = setInterval(() => {
        if (!activeRecording || !activeAnalyser) return;
        activeAnalyser.getFloatTimeDomainData(timeBuf);
        activeAnalyser.getByteFrequencyData(freqBuf);

        let sq = 0;
        let peak = 0;
        for (let i = 0; i < timeBuf.length; i++) {
          const v = timeBuf[i];
          const a = Math.abs(v);
          if (a > peak) peak = a;
          sq += v * v;
        }
        const rms = Math.sqrt(sq / timeBuf.length);
        if (peak > captureMaxPeak) captureMaxPeak = peak;

        const now = Date.now();
        const waitElapsed = now - sessionWaitStartedAt;
        const normLevel = Math.min(1, Math.max(0, rms * 14));
        const bands = computeVocalsBands(freqBuf, activeAudioCtx?.sampleRate || 48000, activeAnalyser.fftSize);

        if (now - lastLogAt >= 480) {
          lastLogAt = now;
          console.log(
            `[SIGMA MIC] level rms=${rms.toFixed(4)} peak=${peak.toFixed(4)} speech=${captureSpeechDetected} lastInterim="${sessionInterimText}"`
          );
        }

        if (now - lastLevelSentAt >= LEVEL_PUSH_MS) {
          lastLevelSentAt = now;
          postOrbTelemetry({
            state: 'listening',
            transcript: currentLiveLabel || defaultLivePrompt(),
            micLevel: Number(normLevel.toFixed(3)),
            micBands: bands.map((b) => Number(b.toFixed(2)))
          });
        }

        // Zero-mic guard (dead/unplugged/muted mic)
        if (!captureSpeechDetected && !sessionInterimText && waitElapsed >= ZERO_MIC_MS && captureMaxPeak < 0.004) {
          console.warn(`[SIGMA MIC] level=0 on "${activeMicDeviceName}" -> alert`);
          stopRecorderCapture(true, 'zero_mic');
          showTamilError(`Mic சத்தம் வரல (${activeMicDeviceName}) — mic check பண்ணுங்க`, 'ZERO_AUDIO');
          return;
        }

        const speechThreshold = Math.max(0.015, noiseFloor * 2.35);
        if (rms >= speechThreshold) {
          speechFrames += 1;
          if (speechFrames >= 2) {
            silenceStartedAt = 0;
            if (!captureSpeechDetected) {
              captureSpeechDetected = true;
              captureSpeechStartedAt = now;
              if (activeStopTimer) clearTimeout(activeStopTimer);
              activeStopTimer = setTimeout(() => {
                if (activeRecording) {
                  stopRecorderCapture(false, 'max_speech_12s');
                }
              }, MAX_SPEECH_RECORD_MS);
            }
          }
        } else {
          speechFrames = 0;
          noiseFloor = noiseFloor * 0.92 + rms * 0.08;
          if (captureSpeechDetected || sessionInterimText || captureMaxPeak >= 0.018) {
            if (!silenceStartedAt) silenceStartedAt = now;
            if (now - silenceStartedAt >= SILENCE_STOP_MS) {
              stopRecorderCapture(false, 'silence_1.2s');
              return;
            }
          } else {
            // Way 3: 60s (configurable) inactivity -> sleep!
            if (waitElapsed >= getInactivityMs()) {
              handleInactivitySleep();
              return;
            }
            // Recycle MediaRecorder buffer every 12s of silence on the SAME stream (8GB RAM tiny footprint)
            if (now - recorderRollStartedAt >= RECORDER_ROLL_MS && activeRecorder && activeRecorder.state === 'recording') {
              recyclingRecorderOnly = true;
              try { activeRecorder.stop(); } catch { recyclingRecorderOnly = false; }
            }
          }
        }
      }, METER_TICK_MS);
    }
  } catch (err) {
    console.warn('[SIGMA MIC] Analyser init error:', err);
  }

  activeRecording = true;
  currentLiveLabel = defaultLivePrompt();
  setOrbState('listening', 'LISTENING', { lastEvent: 'mic_listening', lastError: '' });
  activeRecorder.start(150);
  startOneShotPreviewRecognition();

  return true;
}

function setWaitingForServer(active) {
  if (waitingResetTimer) {
    clearTimeout(waitingResetTimer);
    waitingResetTimer = null;
  }
  if (active) {
    waitingResetTimer = setTimeout(() => {
      waitingResetTimer = null;
      if (isSpeaking && !activeRecording) {
        isSpeaking = false;
        if (conversationSessionActive) {
          scheduleAutoRelisten(AUTO_RELISTEN_DELAY_MS, 'tts_watchdog_recover');
        } else {
          setOrbState('idle', idleLabel());
        }
      }
    }, 20000);
  }
}

async function runCommand(text) {
  const cmd = String(text || '').trim();
  if (!cmd) return;
  cancelActiveMic('running_command');
  const cmdStart = Date.now();

  if (isBridgeMode) {
    setWaitingForServer(true);
    isSpeaking = Boolean(settings.ttsEnabled);
  }

  console.log(`[SIGMA MIC] api_request /api/command input="${cmd}"`);
  postOrbTelemetry({ lastEvent: 'api_request:command', detail: cmd });

  try {
    const res = await api(
      '/api/command',
      {
        method: 'POST',
        body: JSON.stringify({ input: cmd, source: 'orb', bridgeSpeak: isBridgeMode })
      },
      API_TIMEOUT_MS
    );
    const cmdMs = Date.now() - cmdStart;
    console.log(`[SIGMA MIC] api_response /api/command (${cmdMs}ms) action=${res?.action || 'none'}`);
    console.log(`[SIGMA MIC] action_result: action=${res?.action || 'none'} verified=${res?.verified}`);
    console.log(`[SIGMA MIC] reply: "${res?.reply || ''}"`);
    postOrbTelemetry({
      lastEvent: 'api_response:command',
      detail: `${cmdMs}ms | ${res?.action || 'ok'} | ${String(res?.reply || '').slice(0, 80)}`
    });

    if (typeof res.voiceName === 'string') settings.voiceName = res.voiceName;
    if (typeof res.hasElevenLabsVoice === 'boolean') settings.hasElevenLabsVoice = res.hasElevenLabsVoice;
    if (res.settingsChanged && typeof res.settingsChanged === 'object') {
      Object.assign(settings, res.settingsChanged);
    }

    const isSessionEnd = Boolean(res.stopSession || res.action === 'stop_listening' || res.shutdownSigma);
    if (isSessionEnd) {
      conversationSessionActive = false;
      clearRelistenTimer();
    }

    const spoken = res.spokenReply || res.reply;
    if (!settings.ttsEnabled || !spoken) {
      setWaitingForServer(false);
      isSpeaking = false;
      if (res.shutdownSigma) {
        setTimeout(closeOrbWindow, 250);
        return;
      }
      if (res.reply) {
        showPillBanner(res.reply, {
          state: isSessionEnd ? 'idle' : 'speaking',
          holdMs: isSessionEnd ? 2400 : 1800,
          lastEvent: 'mic_command',
          onDone: () => {
            if (conversationSessionActive && !isSessionEnd) {
              scheduleAutoRelisten(AUTO_RELISTEN_DELAY_MS, 'post_reply_no_tts');
            }
          }
        });
      } else {
        setOrbState('idle', idleLabel(), { lastEvent: 'mic_command' });
        if (conversationSessionActive && !isSessionEnd) {
          scheduleAutoRelisten(AUTO_RELISTEN_DELAY_MS, 'post_empty_reply');
        }
      }
      return;
    }

    if (isBridgeMode) {
      // Windows speaker TTS finishes -> server.js waits 0.5s and emits listen_command (or session_off)
      if (res.reply) {
        showPillBanner(res.reply, { state: 'speaking', holdMs: isSessionEnd ? 3000 : 0, lastEvent: 'mic_command' });
      } else {
        setOrbState('speaking', 'SPEAKING');
      }
    } else if (spoken) {
      showPillBanner(res.reply || spoken, { state: 'speaking', holdMs: 0, lastEvent: 'mic_command' });
      speakWithVoice({
        text: toThanglish(spoken),
        voiceName: settings.voiceName || '',
        useElevenLabs: Boolean(settings.hasElevenLabsVoice),
        onEnd: () => {
          isSpeaking = false;
          setOrbState('idle', idleLabel());
          if (conversationSessionActive && !isSessionEnd) {
            scheduleAutoRelisten(AUTO_RELISTEN_DELAY_MS, 'tts_onend');
          }
        },
        onError: () => {
          isSpeaking = false;
          setOrbState('idle', idleLabel());
          if (conversationSessionActive && !isSessionEnd) {
            scheduleAutoRelisten(AUTO_RELISTEN_DELAY_MS, 'tts_onerror');
          }
        }
      });
    }
    if (res.shutdownSigma) {
      setWaitingForServer(false);
      setTimeout(closeOrbWindow, 1400);
    }
  } catch (err) {
    setWaitingForServer(false);
    isSpeaking = false;
    console.warn(`[SIGMA MIC] api_error /api/command: ${err.message}`);
    postOrbTelemetry({ lastEvent: 'api_error:command', lastError: err.message });
    const mapped = mapMicErrorToTamil(err);
    showTamilError(mapped.text, mapped.code);
  }
}

function closeOrbWindow() {
  conversationSessionActive = false;
  clearRelistenTimer();
  cancelSpeech();
  cancelActiveMic('shutdown');
  setOrbState('idle', 'OFFLINE');
  try { window.close(); } catch {}
}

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
        else deactivateConversationSession('replaced_by_tab');
      }
    };
    orbChannel.postMessage({ type: 'claim', id: instanceId });
  }

  initVoices();
  settings = await api('/api/settings').catch(() => settings);
  setOrbState('idle', idleLabel());

  try {
    const events = new EventSource(`/api/events?role=${sseRole}`);
    events.addEventListener('ready', () => {
      if (!activeRecording && !isSpeaking && !conversationSessionActive) setOrbState('idle', idleLabel());
    });
    events.addEventListener('activate', (ev) => {
      let payload = {};
      try { payload = JSON.parse(ev?.data || '{}'); } catch {}
      const now = Date.now();
      if (payload.source === 'local_wake' && activeRecording) return;
      if (now - lastActivateAt < 250) return;
      lastActivateAt = now;
      startGeminiMicSession(payload.source || 'activate');
    });
    events.addEventListener('abort_wake', () => {
      isSpeaking = true;
      setWaitingForServer(true);
      clearRelistenTimer();
      cancelActiveMic('sigma_speaking');
    });
    events.addEventListener('listen_command', (ev) => {
      let payload = {};
      try { payload = JSON.parse(ev?.data || '{}'); } catch {}
      setWaitingForServer(false);
      isSpeaking = false;
      if (payload.pipecat && payload.wsUrl) {
        startPipecatVoiceClient(payload.wsUrl);
        return;
      }
      if (payload.autoRelisten && !conversationSessionActive) {
        setOrbState('idle', idleLabel());
        return;
      }
      startGeminiMicSession(payload.autoRelisten ? 'auto_loop' : 'pill_click');
    });
    events.addEventListener('pipecat_fallback', (ev) => {
      let payload = {};
      try { payload = JSON.parse(ev?.data || '{}'); } catch {}
      if (!pipecatActive && !conversationSessionActive) return;
      stopPipecatVoiceClient('server_fallback');
      showPillBanner(payload.reason || 'Gemini Live unavailable — fallback', {
        state: 'error',
        holdMs: 1800,
        lastError: payload.reason || '',
        onDone: () => startGeminiMicSession('pipecat_server_fallback')
      });
    });
    events.addEventListener('pipecat_stopped', () => {
      if (pipecatActive) {
        stopPipecatVoiceClient('server_stopped');
        conversationSessionActive = false;
        setOrbState('idle', idleLabel());
      }
    });
    events.addEventListener('stop_command', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      if (pipecatActive) {
        deactivateConversationSession('user_pill_off');
        return;
      }
      const hasCapturedSpeech = Boolean(
        activeRecording && (captureSpeechDetected || sessionInterimText || sessionFinalText || captureMaxPeak >= 0.015)
      );
      if (hasCapturedSpeech) {
        conversationSessionActive = false;
        stopRecorderCapture(false, 'user_pill_submit');
      } else {
        deactivateConversationSession('user_pill_off');
      }
    });
    events.addEventListener('session_off', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      deactivateConversationSession('voice_stop_phrase');
    });
    events.addEventListener('resume_wake', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      if (!activeRecording && !conversationSessionActive) setOrbState('idle', idleLabel());
    });
    events.addEventListener('settings', (ev) => {
      try {
        const patch = JSON.parse(ev.data || '{}');
        Object.assign(settings, patch);
      } catch {}
    });
    events.addEventListener('replaced', () => {
      events.close();
      orbChannel?.close();
      if (isBridgeMode) closeOrbWindow();
      else deactivateConversationSession('sse_replaced');
    });
    events.addEventListener('shutdown', () => {
      events.close();
      orbChannel?.close();
      closeOrbWindow();
    });
    events.onerror = () => {
      if (events.readyState === EventSource.CLOSED && !activeRecording) {
        setOrbState('idle', 'OFFLINE');
      }
    };
  } catch {}
})();
