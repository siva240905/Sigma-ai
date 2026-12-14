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

function speakViaBrowser({ seq, text, voiceName = '', rate = 1.03, onStart, onEnd, onError }) {
  if (!('speechSynthesis' in window)) {
    if (onEnd) onEnd();
    return false;
  }
  window.speechSynthesis.cancel();

  speakTimer = setTimeout(async () => {
    speakTimer = null;
    if (seq !== speakSeq) return;
    const requested = String(voiceName || '').trim();
    if (requested && !/^(normal|default|system|standard|reset|none)$/i.test(requested)) {
      await waitForVoices(400);
      if (seq !== speakSeq) return;
    }

    const utterance = new SpeechSynthesisUtterance(text);
    const voice = pickSpeechVoice(requested);
    if (voice) {
      utterance.voice = voice;
      if (voice.lang) utterance.lang = voice.lang;
    }
    utterance.rate = rate;
    if (onStart) utterance.onstart = onStart;
    if (onEnd) utterance.onend = onEnd;
    if (onError) utterance.onerror = onError;
    window.speechSynthesis.speak(utterance);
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
        audio.onplay = () => { if (onStart) onStart(); };
        audio.onended = () => {
          stopActiveAudio();
          if (seq === speakSeq && onEnd) onEnd();
        };
        audio.onerror = () => {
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
