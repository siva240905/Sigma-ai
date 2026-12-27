const FEMALE_VOICE_HINTS = [
  'sarah',
  'aria',
  'jenny',
  'google uk english female',
  'google us english',
  'zira',
  'heera',
  'samantha',
  'victoria',
  'karen',
  'female'
];

const MALE_VOICE_TOKENS = ['david', 'mark', 'ravi', 'guy', 'george', 'daniel', 'ryan', 'male'];

let speakSeq = 0;
let speakTimer = null;
let currentAudio = null;
let currentAudioUrl = '';

function stopActiveAudio() {
  if (currentAudio) {
    try {
      currentAudio.pause();
      currentAudio.src = '';
    } catch {}
    currentAudio = null;
  }
  if (currentAudioUrl) {
    try { URL.revokeObjectURL(currentAudioUrl); } catch {}
    currentAudioUrl = '';
  }
}

function refreshVoices() {
  if (!('speechSynthesis' in window)) return [];
  return window.speechSynthesis.getVoices() || [];
}

export function initVoices() {
  if (!('speechSynthesis' in window)) return;
  refreshVoices();
  window.speechSynthesis.addEventListener?.('voiceschanged', refreshVoices);
}

function waitForVoices(timeoutMs = 400) {
  const existing = refreshVoices();
  if (existing.length || !('speechSynthesis' in window)) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.speechSynthesis.removeEventListener?.('voiceschanged', finish);
      resolve(refreshVoices());
    };
    window.speechSynthesis.addEventListener?.('voiceschanged', finish);
    setTimeout(finish, timeoutMs);
  });
}

function findMatchingVoice(voices, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q || !voices.length) return null;

  const exact = voices.find((v) => v.name.toLowerCase() === q);
  if (exact) return exact;

  const partial = voices.filter((v) => v.name.toLowerCase().includes(q));
  if (partial.length) {
    return (
      partial.find((v) => /^en/i.test(v.lang) && /natural|online/i.test(v.name)) ||
      partial.find((v) => /^en/i.test(v.lang)) ||
      partial[0]
    );
  }
  return null;
}

function isMaleVoice(voice) {
  const n = String(voice?.name || '').toLowerCase();
  return MALE_VOICE_TOKENS.some((t) => new RegExp(`\\b${t}\\b`, 'i').test(n));
}

function hasTamilText(text) {
  return /[\u0B80-\u0BFF]/.test(String(text || ''));
}

function pickTamilVoice(preferredName = '') {
  const voices = refreshVoices();
  if (!voices.length) return null;
  const tamilVoices = voices.filter((v) => String(v.lang || '').toLowerCase().startsWith('ta'));
  if (!tamilVoices.length) return null;

  const pref = String(preferredName || '').trim().toLowerCase();
  if (pref && !/^(normal|default|system|standard|reset|none)$/.test(pref)) {
    const direct = findMatchingVoice(tamilVoices, pref);
    if (direct) return direct;
  }

  return (
    tamilVoices.find((v) => /valluvar|pallavi|google\s*tamil/i.test(v.name)) ||
    tamilVoices.find((v) => /natural|online/i.test(v.name)) ||
    tamilVoices[0]
  );
}

export function pickSpeechVoice(preferredName = '') {
  const prefLower = String(preferredName || '').trim().toLowerCase();
  if (!prefLower || /^(normal|default|system|standard|reset|none)$/.test(prefLower)) {
    return null;
  }
  const voices = refreshVoices();
  if (!voices.length) return null;

  const direct = findMatchingVoice(voices, preferredName);
  if (direct) return direct;

  if (FEMALE_VOICE_HINTS.some((hint) => prefLower.includes(hint))) {
    for (const hint of FEMALE_VOICE_HINTS) {
      const match = findMatchingVoice(voices, hint);
      if (match && !isMaleVoice(match)) return match;
    }
    const nonMaleEn = voices.find((v) => /^en/i.test(v.lang) && !isMaleVoice(v));
    if (nonMaleEn) return nonMaleEn;
  }

  return voices.find((v) => /^en/i.test(v.lang)) || null;
}

export function cancelSpeech() {
  speakSeq += 1;
  if (speakTimer) {
    clearTimeout(speakTimer);
    speakTimer = null;
  }
  stopActiveAudio();
  if ('speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {}
  }
}

function splitSpeechChunks(text, maxLen = 120) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const sentences = clean.split(/(?<=[.!?,;:…—–।॥])\s+/).filter(Boolean);
  const chunks = [];
  let buf = '';
  for (const s of sentences) {
    if (s.length > maxLen) {
      if (buf) { chunks.push(buf); buf = ''; }
      let idx = 0;
      while (idx < s.length) {
        let end = Math.min(s.length, idx + maxLen);
        if (end < s.length) {
          const minBreak = idx + Math.min(24, Math.floor(maxLen / 3));
          let cut = -1;
          for (const sep of [',', ';', ':', ' ']) {
            const pos = s.lastIndexOf(sep, end - 1);
            if (pos >= minBreak && pos + 1 > cut) cut = pos + 1;
          }
          if (cut > idx) end = cut;
        }
        const piece = s.slice(idx, end).trim();
        if (piece) chunks.push(piece);
        idx = end;
      }
    } else if (buf && buf.length + s.length + 1 > maxLen) {
      chunks.push(buf);
      buf = s;
    } else {
      buf = buf ? `${buf} ${s}` : s;
    }
  }
  if (buf) chunks.push(buf);
  return chunks.filter(Boolean);
}

function pickEnglishIndiaVoice(preferredName = '') {
  const voices = refreshVoices();
  if (!voices.length) return null;
  const enInVoices = voices.filter((v) => /^en[-_]in\b/i.test(String(v.lang || '').trim()));
  const pref = String(preferredName || '').trim().toLowerCase();
  if (enInVoices.length) {
    if (pref && !/^(normal|default|system|standard|reset|none)$/.test(pref)) {
      const direct = findMatchingVoice(enInVoices, pref);
      if (direct) return direct;
    }
    return enInVoices.find((v) => /natural|online|neerja|heera|prabhat|ravi/i.test(v.name)) || enInVoices[0];
  }
  return (
    pickSpeechVoice(preferredName) ||
    voices.find((v) => /^en/i.test(String(v.lang || ''))) ||
    voices.find((v) => v.default) ||
    voices[0] ||
    null
  );
}

function speakViaBrowser({ seq, text, voiceName = '', rate = 1.03, onStart, onEnd, onError }) {
  if (!('speechSynthesis' in window)) {
    if (onEnd) onEnd();
    return false;
  }
  try {
    window.speechSynthesis.cancel();
    window.speechSynthesis.resume();
  } catch {}

  speakTimer = setTimeout(async () => {
    speakTimer = null;
    if (seq !== speakSeq) return;
    const requested = String(voiceName || '').trim();
    const containsTamil = hasTamilText(text);
    const voices = await waitForVoices(400);
    if (seq !== speakSeq) return;

    const chunks = splitSpeechChunks(text, 120);
    if (!chunks.length) {
      if (onEnd) onEnd();
      return;
    }
    let voice = containsTamil ? pickTamilVoice(requested) : pickSpeechVoice(requested);
    let effectiveLang = '';
    if (containsTamil) {
      if (voice) {
        effectiveLang = voice.lang || 'ta-IN';
      } else {
        voice = pickEnglishIndiaVoice(requested);
        effectiveLang = voice?.lang || 'en-IN';
        console.warn(
          '[Sigma TTS] No ta-IN voice found; falling back to en-IN voice:',
          voice?.name || '(browser default)',
          effectiveLang
        );
      }
    } else {
      if (!voice) {
        voice = pickEnglishIndiaVoice(requested);
      }
      effectiveLang = voice?.lang || 'en-IN';
    }
    console.log(
      '[Sigma TTS] Selected voice:',
      voice ? voice.name : '(browser default)',
      '| lang:',
      effectiveLang,
      '| available:',
      voices.length
    );

    let done = false;
    let watchdog = null;
    let resumeTimer = null;
    let started = false;
    const finish = (cb) => {
      if (done) return;
      done = true;
      if (watchdog) clearTimeout(watchdog);
      if (resumeTimer) clearInterval(resumeTimer);
      if (cb) cb();
    };
    watchdog = setTimeout(() => finish(onEnd), Math.max(6000, Math.min(40000, text.length * 130)));
    resumeTimer = setInterval(() => {
      if (done || seq !== speakSeq || !('speechSynthesis' in window)) return;
      if (window.speechSynthesis.speaking || window.speechSynthesis.paused) {
        try { window.speechSynthesis.resume(); } catch {}
      }
    }, 1000);

    const speakNext = (idx) => {
      if (done || seq !== speakSeq) return;
      if (idx >= chunks.length) {
        finish(onEnd);
        return;
      }
      const utterance = new SpeechSynthesisUtterance(chunks[idx]);
      if (voice) utterance.voice = voice;
      utterance.lang = effectiveLang || 'en-IN';
      utterance.rate = rate;
      utterance.onstart = () => {
        if (!started) {
          started = true;
          if (onStart) onStart();
        }
      };
      utterance.onend = () => speakNext(idx + 1);
      utterance.onerror = (ev) => {
        console.warn('[Sigma TTS] Utterance error on chunk', idx, ev?.error || ev);
        if (done || seq !== speakSeq) return;
        speakNext(idx + 1);
      };
      try {
        if (idx === 0) window.speechSynthesis.cancel();
        window.speechSynthesis.resume();
      } catch {}
      window.speechSynthesis.speak(utterance);
    };
    speakNext(0);
  }, 35);

  return true;
}

export function speakWithVoice({
  text,
  voiceName = '',
  rate = 1.03,
  useElevenLabs = false,
  ttsUrl = '/api/tts',
  pin = '',
  onStart,
  onEnd,
  onError
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    if (onEnd) onEnd();
    return false;
  }

  const seq = ++speakSeq;
  if (speakTimer) {
    clearTimeout(speakTimer);
    speakTimer = null;
  }
  stopActiveAudio();
  if ('speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch {}
  }

  if (useElevenLabs) {
    (async () => {
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (pin) headers['x-sigma-pin'] = pin;
        const res = await fetch(ttsUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ text: cleanText })
        });
        if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
        const blob = await res.blob();
        if (seq !== speakSeq) return;

        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        currentAudio = audio;
        currentAudioUrl = url;
        let audioDone = false;
        let audioWatchdog = null;
        const finishAudio = () => {
          if (audioDone) return;
          audioDone = true;
          if (audioWatchdog) clearTimeout(audioWatchdog);
          stopActiveAudio();
          if (seq === speakSeq && onEnd) onEnd();
        };
        audio.onloadedmetadata = () => {
          if (audioDone || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
          if (audioWatchdog) clearTimeout(audioWatchdog);
          audioWatchdog = setTimeout(finishAudio, Math.ceil(audio.duration * 1000) + 450);
        };
        audio.onplay = () => {
          if (!audioWatchdog) {
            audioWatchdog = setTimeout(finishAudio, Math.max(4000, Math.min(35000, cleanText.length * 130)));
          }
          if (onStart) onStart();
        };
        audio.onended = finishAudio;
        audio.onerror = () => {
          if (audioDone) return;
          audioDone = true;
          if (audioWatchdog) clearTimeout(audioWatchdog);
          stopActiveAudio();
          if (seq === speakSeq) speakViaBrowser({ seq, text: cleanText, voiceName, rate, onStart, onEnd, onError });
        };
        await audio.play();
      } catch {
        if (seq === speakSeq) {
          speakViaBrowser({ seq, text: cleanText, voiceName, rate, onStart, onEnd, onError });
        }
      }
    })();
    return true;
  }

  return speakViaBrowser({ seq, text: cleanText, voiceName, rate, onStart, onEnd, onError });
}
