import { cancelSpeech, initVoices, speakWithVoice } from '/tts-voice.js';
import { toThanglish } from '/thanglish.js';

const isBridgeMode = new URLSearchParams(window.location.search).get('bridge') === '1';
if (isBridgeMode) {
  document.title = 'SIGMA';
  document.body.classList.add('is-hidden');
}

const SILENCE_STOP_MS = 1200;
const ZERO_MIC_MS = 3200;
const INITIAL_NO_SPEECH_MS = 6500;
const MAX_RECORD_MS = 10000;
const METER_TICK_MS = 55;
const LEVEL_PUSH_MS = 65;
const API_TIMEOUT_MS = 5000;

let settings = {
  userName: 'Sir',
  speechLang: 'ta-IN',
  accentColor: '#22d3ee',
  ttsEnabled: true,
  voiceName: '',
  hasGeminiKey: true,
  hasElevenLabsVoice: false,
  continuousVoice: true,
  clapWakeEnabled: false
};

let currentOrbState = 'idle';
let currentLiveLabel = '';
let isSpeaking = false;
let lastReportedState = '';
let lastReportedTranscript = '';
let lastLevelSentAt = 0;
let lastPostedSiriState = '';
let pillReplyTimer = null;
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
let captureSpeechDetected = false;
let captureStartedAt = 0;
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
  return 'Kekkuren… pesunga bro';
}

function clearPillReplyTimer() {
  if (pillReplyTimer) {
    clearTimeout(pillReplyTimer);
    pillReplyTimer = null;
  }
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
    /^(?:vanakkam|வணக்கம்)(?:\s+(?:sollu|சொல்லு|bro|sigma))?$/iu.test(clean)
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

function showPillBanner(text, { state = 'idle', holdMs = 4000, lastEvent = '', lastError = '', transliterate = false } = {}) {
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
      if (!activeRecording && currentOrbState !== 'thinking' && currentOrbState !== 'speaking') {
        lastReportedTranscript = '';
        setOrbState('idle', idleLabel());
      }
    }, holdMs);
  }
}

function showTamilError(message, errorCode = 'MIC_ERROR') {
  console.warn(`[SIGMA MIC] error (${errorCode}):`, message);
  showPillBanner(message, {
    state: 'idle',
    holdMs: 4500,
    lastEvent: `mic_error:${errorCode}`,
    lastError: message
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
    return { text: 'Server / Gemini 5s timeout bro — திரும்ப click பண்ணி பேசுங்க', code: 'API_TIMEOUT' };
  }
  if (!navigator.onLine || code === 'NETWORK_ERROR' || /failed to fetch|network|enotfound/i.test(msg)) {
    return { text: 'Internet இல்ல bro! Network check பண்ணுங்க', code: code || 'NO_INTERNET' };
  }
  if (code === 'GEMINI_BUSY' || /busy|503|429/i.test(msg)) {
    return { text: 'Internet இல்ல அல்லது Gemini busy bro — திரும்ப try பண்ணுங்க', code: 'GEMINI_BUSY' };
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
        // If SpeechRecognition already finalized a clear command, stop MediaRecorder quickly without extra wait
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
      // Do NOT discard lastInterim on SpeechRecognition error — if user was quiet after speaking, commit it
      if (activeRecording && (sessionFinalText || sessionInterimText) && errName !== 'aborted') {
        stopRecorderCapture(false, `sr_err_${errName || 'end'}`);
      }
    };
    rec.onend = () => {
      const hadSaved = Boolean(sessionFinalText || sessionInterimText);
      console.log(`[SIGMA MIC] preview_sr_onend: lastInterim="${sessionInterimText}" lastFinal="${sessionFinalText}"`);
      stopPreviewRecognition();
      // If Recognition ended with saved interim/final text, stop capture so it executes instead of dropping
      if (activeRecording && hadSaved && !sessionCommitted) {
        setTimeout(() => {
          if (activeRecording && !sessionCommitted && (sessionFinalText || sessionInterimText)) {
            stopRecorderCapture(false, 'sr_onend_commit');
          }
        }, 350);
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

function stopRecorderCapture(cancel = false, reason = 'manual') {
  cancelCurrentCapture = Boolean(cancel);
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
    console.log(`[SIGMA MIC] dedupe skip (already committed in session): "${tx}"`);
    return false;
  }
  const normKey = tx.toLowerCase();
  const now = Date.now();
  if (lastCommittedKey === normKey && now - lastCommittedAt < 1500) {
    console.log(`[SIGMA MIC] dedupe skip (recent 1.5s duplicate): "${tx}"`);
    return false;
  }
  sessionCommitted = true;
  lastCommittedKey = normKey;
  lastCommittedAt = now;

  console.log(`[SIGMA MIC] final/commit (${stage}): "${tx}"`);
  postOrbTelemetry({ lastEvent: `mic_final_commit:${stage}`, detail: tx });

  // Show "புரிஞ்சிடுச்சு: <transcript>" immediately on Pill
  showPillBanner(`புரிஞ்சிடுச்சு: ${toThanglish(tx)}`, {
    state: 'thinking',
    holdMs: 0,
    lastEvent: 'mic_transcript'
  });

  await runCommand(tx);
  return true;
}

async function startGeminiMicSession(triggerSource = 'click') {
  if (isSpeaking) {
    console.log('[SIGMA MIC] ignored click while Sigma is speaking');
    return false;
  }
  if (activeRecording) {
    const hasSavedText = Boolean(sessionFinalText || sessionInterimText);
    console.log(`[SIGMA MIC] click while active -> ${hasSavedText || captureSpeechDetected ? 'stopping & executing' : 'cancelling'}`);
    stopRecorderCapture(!(hasSavedText || captureSpeechDetected), 'user_tap_stop');
    return true;
  }

  console.log(`[SIGMA MIC] click (${triggerSource}) -> initializing single mic stream`);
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

  const audioTrack = stream.getAudioTracks()[0];
  activeMicDeviceName = String(audioTrack?.label || 'Default Microphone').trim() || 'Default Microphone';
  activeMicStream = stream;
  activeChunks = [];
  cancelCurrentCapture = false;
  captureSpeechDetected = false;
  captureStartedAt = Date.now();
  captureMaxPeak = 0;
  captureStopReason = '';
  sessionInterimText = '';
  sessionFinalText = '';
  sessionCommitted = false;

  const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((m) =>
    MediaRecorder.isTypeSupported?.(m)
  ) || '';

  try {
    activeRecorder = mimeType
      ? new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32000 })
      : new MediaRecorder(stream);
  } catch {
    activeRecorder = new MediaRecorder(stream);
  }

  activeRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) activeChunks.push(e.data);
  };

  activeRecorder.onstop = async () => {
    const wasCancelled = cancelCurrentCapture;
    const hadSpeech = captureSpeechDetected;
    const durationMs = Date.now() - captureStartedAt;
    const recType = activeRecorder?.mimeType || 'audio/webm';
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

    // If explicitly aborted by system (Sigma started speaking or shutdown), stop quietly
    if (wasCancelled && (stopReason === 'sigma_speaking' || stopReason === 'shutdown' || stopReason === 'sse_replaced' || stopReason === 'replaced_by_tab')) {
      return;
    }

    // Rule 1: NEVER discard saved lastInterim/lastFinal if present (even on silence, error, timeout, or tap)!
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

    showPillBanner(savedSpeechFallback ? `புரிஞ்சிடுச்சு: ${toThanglish(savedSpeechFallback)}` : 'கேட்டுக்கிட்டு இருக்கேன்...', {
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

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      activeAudioCtx = new AudioCtx();
      if (activeAudioCtx.state === 'suspended') await activeAudioCtx.resume();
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
        const elapsed = now - captureStartedAt;
        const normLevel = Math.min(1, Math.max(0, rms * 14));
        const bands = computeVocalsBands(freqBuf, activeAudioCtx?.sampleRate || 48000, activeAnalyser.fftSize);

        if (now - lastLogAt >= 420) {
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

        if (elapsed >= ZERO_MIC_MS && captureMaxPeak < 0.004 && !sessionInterimText) {
          console.warn(`[SIGMA MIC] level=0 on "${activeMicDeviceName}" -> aborting`);
          stopRecorderCapture(true, 'zero_mic');
          showTamilError(`Mic சத்தம் வரல (${activeMicDeviceName}) — mic check பண்ணுங்க`, 'ZERO_AUDIO');
          return;
        }

        const speechThreshold = Math.max(0.012, noiseFloor * 2.1);
        if (rms >= speechThreshold) {
          speechFrames += 1;
          silenceStartedAt = 0;
          if (!captureSpeechDetected && speechFrames >= 2) {
            captureSpeechDetected = true;
          }
        } else {
          speechFrames = 0;
          noiseFloor = noiseFloor * 0.92 + rms * 0.08;
          if (captureSpeechDetected || sessionInterimText) {
            if (!silenceStartedAt) silenceStartedAt = now;
            if (now - silenceStartedAt >= SILENCE_STOP_MS) {
              stopRecorderCapture(false, 'silence_1.2s');
              return;
            }
          } else if (elapsed >= INITIAL_NO_SPEECH_MS) {
            stopRecorderCapture(true, 'initial_timeout');
            showTamilError('சத்தம் சரியா கேக்கல bro — திரும்ப பேசுங்க', 'NO_SPEECH_TIMEOUT');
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
  activeRecorder.start(100);
  startOneShotPreviewRecognition();

  activeStopTimer = setTimeout(() => {
    if (activeRecording) {
      const hasSaved = Boolean(sessionFinalText || sessionInterimText || captureSpeechDetected);
      stopRecorderCapture(!hasSaved, 'max_cap_10s');
    }
  }, MAX_RECORD_MS);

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
        setOrbState('idle', idleLabel());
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
          state: 'idle',
          holdMs: 3800,
          lastEvent: 'mic_command'
        });
      } else {
        setOrbState('idle', idleLabel(), { lastEvent: 'mic_command' });
      }
      return;
    }

    if (isBridgeMode) {
      // Windows speaker playback is coordinated by server.js (speakOnWindows -> abort_wake/resume_wake)
      if (res.reply) {
        showPillBanner(res.reply, { state: 'speaking', holdMs: 4500, lastEvent: 'mic_command' });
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
        },
        onError: () => {
          isSpeaking = false;
          setOrbState('idle', idleLabel());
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
        else cancelActiveMic('replaced_by_tab');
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
      if (!activeRecording && !isSpeaking) setOrbState('idle', idleLabel());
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
      cancelActiveMic('sigma_speaking');
    });
    events.addEventListener('listen_command', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      startGeminiMicSession('pill_click');
    });
    events.addEventListener('stop_command', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      const hasSaved = Boolean(sessionFinalText || sessionInterimText || captureSpeechDetected);
      if (activeRecording && hasSaved) {
        stopRecorderCapture(false, 'pill_tap_stop');
      } else {
        cancelActiveMic('stop_command');
        setOrbState('idle', idleLabel());
      }
    });
    events.addEventListener('resume_wake', () => {
      setWaitingForServer(false);
      isSpeaking = false;
      if (!activeRecording) setOrbState('idle', idleLabel());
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
      else cancelActiveMic('sse_replaced');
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
