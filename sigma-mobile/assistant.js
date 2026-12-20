import { findContact, getContacts, importContactsBulk } from './contacts.js';

const SETTINGS_KEY = 'sigma_mobile_settings_v1';
const NOTES_KEY = 'sigma_mobile_notes_v1';
const TASKS_KEY = 'sigma_mobile_tasks_v1';
const CHATS_KEY = 'sigma_mobile_chats_v1';
const ACTIVE_CHAT_KEY = 'sigma_mobile_active_chat_v1';
const GREET_DATE_KEY = 'sigma_mobile_greet_date_v1';

const FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-flash-lite-latest'];

const MOBILE_APP_MAP = {
  instagram: { label: 'Instagram', url: 'https://www.instagram.com/', androidPackage: 'com.instagram.android' },
  insta: { label: 'Instagram', url: 'https://www.instagram.com/', androidPackage: 'com.instagram.android' },
  youtube: { label: 'YouTube', url: 'https://www.youtube.com/', androidPackage: 'com.google.android.youtube' },
  yt: { label: 'YouTube', url: 'https://www.youtube.com/', androidPackage: 'com.google.android.youtube' },
  whatsapp: { label: 'WhatsApp', url: 'https://wa.me/', androidPackage: 'com.whatsapp' },
  wa: { label: 'WhatsApp', url: 'https://wa.me/', androidPackage: 'com.whatsapp' },
  spotify: { label: 'Spotify', url: 'https://open.spotify.com/', androidPackage: 'com.spotify.music' },
  gmail: { label: 'Gmail', url: 'https://mail.google.com/', androidPackage: 'com.google.android.gm' },
  mail: { label: 'Mail', url: 'mailto:', directScheme: true },
  maps: { label: 'Google Maps', url: 'https://maps.google.com/', androidPackage: 'com.google.android.apps.maps' },
  'google maps': { label: 'Google Maps', url: 'https://maps.google.com/', androidPackage: 'com.google.android.apps.maps' },
  facebook: { label: 'Facebook', url: 'https://www.facebook.com/', androidPackage: 'com.facebook.katana' },
  fb: { label: 'Facebook', url: 'https://www.facebook.com/', androidPackage: 'com.facebook.katana' },
  twitter: { label: 'X', url: 'https://x.com/', androidPackage: 'com.twitter.android' },
  x: { label: 'X', url: 'https://x.com/', androidPackage: 'com.twitter.android' },
  telegram: { label: 'Telegram', url: 'https://t.me/', androidPackage: 'org.telegram.messenger' },
  snapchat: { label: 'Snapchat', url: 'https://www.snapchat.com/', androidPackage: 'com.snapchat.android' },
  netflix: { label: 'Netflix', url: 'https://www.netflix.com/', androidPackage: 'com.netflix.mediaclient' },
  amazon: { label: 'Amazon', url: 'https://www.amazon.in/', androidPackage: 'in.amazon.mShop.android.shopping' },
  flipkart: { label: 'Flipkart', url: 'https://www.flipkart.com/', androidPackage: 'com.flipkart.android' },
  linkedin: { label: 'LinkedIn', url: 'https://www.linkedin.com/', androidPackage: 'com.linkedin.android' },
  reddit: { label: 'Reddit', url: 'https://www.reddit.com/', androidPackage: 'com.reddit.frontpage' },
  github: { label: 'GitHub', url: 'https://github.com/', androidPackage: 'com.github.android' },
  google: { label: 'Google', url: 'https://www.google.com/', androidPackage: 'com.google.android.googlequicksearchbox' },
  chrome: { label: 'Chrome', url: 'https://www.google.com/', androidPackage: 'com.android.chrome' },
  chatgpt: { label: 'ChatGPT', url: 'https://chatgpt.com/', androidPackage: 'com.openai.chatgpt' },
  calendar: { label: 'Calendar', url: 'https://calendar.google.com/', androidPackage: 'com.google.android.calendar' },
  'play store': { label: 'Play Store', url: 'https://play.google.com/store', androidPackage: 'com.android.vending' },
  playstore: { label: 'Play Store', url: 'https://play.google.com/store', androidPackage: 'com.android.vending' },
  phone: { label: 'Dialer', url: 'tel:', directScheme: true },
  dialer: { label: 'Dialer', url: 'tel:', directScheme: true },
  messages: { label: 'Messages', url: 'sms:', directScheme: true },
  sms: { label: 'Messages', url: 'sms:', directScheme: true }
};

function readChatsMap() {
  try {
    const raw = JSON.parse(localStorage.getItem(CHATS_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function getActiveChatId() {
  let id = '';
  try { id = localStorage.getItem(ACTIVE_CHAT_KEY) || ''; } catch {}
  if (!id) {
    id = `chat-${Date.now()}`;
    try { localStorage.setItem(ACTIVE_CHAT_KEY, id); } catch {}
  }
  return id;
}

function loadMemory() {
  const chats = readChatsMap();
  const id = getActiveChatId();
  const list = chats[id]?.turns;
  return Array.isArray(list) ? list : [];
}

function saveMemory(turns) {
  const chats = readChatsMap();
  const id = getActiveChatId();
  const trimmed = turns.slice(-16);
  const firstUser = trimmed.find((t) => t.role === 'user')?.parts?.[0]?.text || 'New Chat';
  chats[id] = {
    id,
    title: firstUser.slice(0, 42),
    updatedAt: new Date().toISOString(),
    turns: trimmed
  };
  const keys = Object.keys(chats).sort((a, b) =>
    String(chats[b]?.updatedAt || '').localeCompare(String(chats[a]?.updatedAt || ''))
  );
  const kept = {};
  for (const k of keys.slice(0, 12)) kept[k] = chats[k];
  try { localStorage.setItem(CHATS_KEY, JSON.stringify(kept)); } catch {}
  return trimmed;
}

function startNewChatSession() {
  const id = `chat-${Date.now()}`;
  try { localStorage.setItem(ACTIVE_CHAT_KEY, id); } catch {}
  memory = [];
  return id;
}

export function consumeDailyWakeGreeting(userName = 'Sivakumar') {
  const today = new Date().toISOString().slice(0, 10);
  try {
    if (localStorage.getItem(GREET_DATE_KEY) === today) return '';
    localStorage.setItem(GREET_DATE_KEY, today);
  } catch {}
  const hr = new Date().getHours();
  const part = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  return `${part}, ${userName}. Sigma is ready.`;
}

let memory = loadMemory();

function isMobileNewsHeadlineRequest(text) {
  const lower = String(text || '').toLowerCase().trim();
  return /\b(latest\s+news|today'?s?\s+news|present\s+news|breaking\s+news|current\s+news|top\s+news|headlines|news\s+update|current\s+affairs|news\s+(?:about|on|in|for)\b)\b|^news$/i.test(lower);
}

function isMobileCurrentOrNewsQuery(text) {
  const lower = String(text || '').toLowerCase().trim();
  if (isMobileNewsHeadlineRequest(lower)) return true;
  return /\b(current|currently|present|presently|incumbent|now|today|latest|recent|recently|newest|2026|2027|who\s+is\s+(?:the\s+)?(?:cm|chief\s+minister|pm|prime\s+minister|president|governor|vice\s+president|mayor|ceo|captain|coach|winner|champion)|election|sworn\s+in|won\s+the|score|standings|price\s+of|gold\s+rate|petrol\s+price)\b/i.test(lower);
}

function normalizeMobileLiveQuery(rawQuery, profileText = '') {
  const regionHint = /india|delhi|mumbai|bengaluru|hyderabad/i.test(profileText) && !/tamil\s*nadu|coimbatore|tirupur|madurai|chennai/i.test(profileText)
    ? 'India'
    : 'Tamil Nadu';
  let q = String(rawQuery || '')
    .trim()
    .replace(/[?!.]+$/g, '')
    .replace(/^(?:hey\s+|hi\s+|ok\s+|okay\s+)?sigma[,:\s]+/i, '')
    .replace(/^(?:can you tell me|tell me|what is|who is|who was|who are|give me|show me)\s+/i, '')
    .replace(/\b(?:right now|at present|nowadays)\b/gi, '')
    .replace(/\bcm\b/gi, 'Chief Minister')
    .replace(/\bpm\b/gi, 'Prime Minister')
    .replace(/\btn\b/gi, 'Tamil Nadu');

  if (!isMobileNewsHeadlineRequest(rawQuery)) {
    q = q
      .replace(/^(?:the|a|an)\s+/i, '')
      .replace(/\b(?:the\s+)?(?:current|currently|present|presently|incumbent)\b/gi, '');
  }
  q = q.replace(/\s+/g, ' ').trim();

  if (/\bchief minister\b/i.test(q) && !/\b(tamil nadu|kerala|karnataka|andhra|telangana|delhi|maharashtra|uttar pradesh|west bengal|gujarat|bihar|odisha|india|of\s+[a-z]{3,})\b/i.test(q)) {
    q = `${q} of ${regionHint}`;
  } else if (/\bprime minister\b/i.test(q) && !/\bof\s+[a-z]{3,}\b/i.test(q)) {
    q = `${q} of India`;
  }
  return q || 'India latest news';
}

async function fetchMobileLiveContext(rawQuery, settings = {}) {
  const normalized = normalizeMobileLiveQuery(rawQuery, settings.profileText || '');
  const wantsNews = isMobileNewsHeadlineRequest(rawQuery);
  let data = null;

  if (typeof window !== 'undefined' && /^https?:/.test(window.location?.protocol || '')) {
    try {
      const res = await fetch(`./api/live?q=${encodeURIComponent(normalized)}&news=${wantsNews ? '1' : '0'}`, {
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) data = await res.json();
    } catch {}
  }

  // Fallback directly to Wikipedia API with CORS if serverless /api/live is unreachable
  if (!data && !wantsNews) {
    try {
      const srUrl = `https://en.wikipedia.org/w/api.php?origin=*&action=query&list=search&srsearch=${encodeURIComponent(normalized)}&format=json&srlimit=2`;
      const srJson = await fetch(srUrl, { signal: AbortSignal.timeout(4000) }).then((r) => (r.ok ? r.json() : null));
      const topTitle = srJson?.query?.search?.[0]?.title;
      if (topTitle) {
        const exUrl = `https://en.wikipedia.org/w/api.php?origin=*&action=query&prop=extracts&exintro=1&explaintext=1&titles=${encodeURIComponent(topTitle)}&format=json`;
        const exJson = await fetch(exUrl, { signal: AbortSignal.timeout(4000) }).then((r) => (r.ok ? r.json() : null));
        const page = Object.values(exJson?.query?.pages || {})[0];
        const extract = String(page?.extract || '').trim();
        if (extract) {
          const sentences = extract.split(/(?<=[.!?])\s+/).filter(Boolean);
          const current = sentences.filter((s) =>
            /\b(incumbent|current|currently|present|since|2025|2026|2027|assumed office|sworn in|succeeded)\b/i.test(s)
          );
          data = {
            news: [],
            wiki: {
              title: topTitle,
              summary: (current.length ? current.slice(-2) : sentences.slice(0, 2)).join(' ').trim()
            }
          };
        }
      }
    } catch {}
  }

  if (!data) return null;
  const news = Array.isArray(data.news) ? data.news : [];
  const wiki = data.wiki || null;
  const lines = [];
  if (wiki?.summary) lines.push(`[Wikipedia — ${wiki.title}]: ${wiki.summary}`);
  if (news.length) {
    lines.push('[Recent News Headlines]:');
    for (const item of news.slice(0, 4)) {
      lines.push(`- ${item.title} (${item.source}, ${item.pubDate})`);
    }
  }
  return { query: normalized, wantsNews, wiki, news, contextText: lines.join('\n') };
}

function buildMobileLiveFallback(liveCtx) {
  if (!liveCtx) return '';
  if (liveCtx.wantsNews || (!liveCtx.wiki && liveCtx.news?.length)) {
    if (!liveCtx.news?.length) return '';
    const sources = [...new Set(liveCtx.news.slice(0, 4).map((n) => n.source))].join(', ');
    const bullets = liveCtx.news.slice(0, 4).map((n, i) => `${i + 1}. ${n.title} (${n.source})`).join(' ');
    return `Here are today's latest headlines according to ${sources}: ${bullets}`;
  }
  if (liveCtx.wiki?.summary) {
    const newsHint = liveCtx.news?.[0]
      ? ` Recent coverage from ${liveCtx.news[0].source} also reports: "${liveCtx.news[0].title}".`
      : '';
    return `According to Wikipedia (${liveCtx.wiki.title}): ${liveCtx.wiki.summary}${newsHint}`;
  }
  return '';
}

export function normalizePcUrl(raw) {
  let clean = String(raw || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    clean = /:4242$/.test(clean) ? `http://${clean}` : `https://${clean}`;
  }
  return clean;
}

export function getMobileSettings() {
  const defaults = {
    assistantName: 'Sigma',
    userName: 'Sigma',
    geminiApiKey: '',
    geminiModel: 'gemini-3.1-flash-lite',
    ttsEnabled: true,
    voiceName: '',
    city: '',
    pcUrl: '',
    pcPin: '',
    gistId: '',
    gistToken: '',
    mode: 'phone',
    wakeWordEnabled: false,
    profileText: ''
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
  } catch {
    return defaults;
  }
}

export function saveMobileSettings(patch) {
  const next = { ...getMobileSettings(), ...patch };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

function readList(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function addNote(text) {
  const notes = readList(NOTES_KEY);
  const item = { id: `n-${Date.now()}`, text: text.trim(), createdAt: new Date().toISOString() };
  notes.unshift(item);
  localStorage.setItem(NOTES_KEY, JSON.stringify(notes.slice(0, 50)));
  return item;
}

function addTask(title) {
  const tasks = readList(TASKS_KEY);
  const item = { id: `t-${Date.now()}`, title: title.trim(), done: false };
  tasks.unshift(item);
  localStorage.setItem(TASKS_KEY, JSON.stringify(tasks.slice(0, 50)));
  return item;
}

function evalMathCommand(rawInput) {
  let clean = String(rawInput || '').trim().replace(/[?!]+$/g, '');
  const m = clean.match(/^(?:(?:please\s+)?(?:calculate|compute|solve|eval|what\s+is|whats)\s+)?(.+)$/i);
  if (!m) return null;
  let expr = m[1].trim();
  const pct = expr.match(/^(\d+(?:\.\d+)?)\s*%\s*of\s*(\d+(?:\.\d+)?)$/i);
  if (pct) {
    const ans = (Number(pct[1]) / 100) * Number(pct[2]);
    const rounded = Math.round(ans * 10000) / 10000;
    return `${pct[1]}% of ${pct[2]} is ${rounded}.`;
  }
  const sqrtMatch = expr.match(/^(?:sqrt|square root of)\s+(\d+(?:\.\d+)?)$/i);
  if (sqrtMatch) {
    const ans = Math.sqrt(Number(sqrtMatch[1]));
    return `Square root of ${sqrtMatch[1]} is ${Math.round(ans * 10000) / 10000}.`;
  }
  expr = expr
    .replace(/\bplus\b/gi, '+')
    .replace(/\bminus\b/gi, '-')
    .replace(/\b(?:times|multiplied by|into|x)\b/gi, '*')
    .replace(/\b(?:divided by|over)\b/gi, '/')
    .replace(/\b(?:to the power of|power)\b/gi, '**')
    .replace(/\^/g, '**')
    .trim();
  if (!/^[0-9+\-*/().\s]+$/.test(expr) || !/[+\-*/]/.test(expr)) return null;
  try {
    const val = Function(`"use strict"; return (${expr});`)();
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    const rounded = Math.round(val * 100000) / 100000;
    return `${expr} = ${rounded}`;
  } catch {
    return null;
  }
}

function normalizeSongQuery(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/\s+(?:on\s+(?:youtube|spotify)|for me|please)$/gi, '')
    .trim();
  if (!cleaned || /^(?:a\s+|any\s+|some\s+|the\s+)?(?:song|songs|music|track)$/i.test(cleaned)) {
    return 'top trending hit song';
  }
  return /\b(?:song|music|audio|lyrics|track)\b/i.test(cleaned) ? cleaned : `${cleaned} song`;
}

async function resolveSongTrack(rawQuery) {
  const query = normalizeSongQuery(rawQuery);
  try {
    const apiRes = await fetch(`./api/play?q=${encodeURIComponent(query)}`);
    if (apiRes.ok) {
      const data = await apiRes.json();
      if (data?.videoId) {
        return {
          type: 'play_song',
          query,
          videoId: data.videoId,
          title: data.title || query,
          url: data.watchUrl || `https://www.youtube.com/watch?v=${data.videoId}`,
          androidPackage: 'com.google.android.youtube'
        };
      }
    }
  } catch {}

  try {
    const itunes = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&limit=1`
    ).then((r) => (r.ok ? r.json() : null));
    const track = itunes?.results?.[0];
    if (track?.previewUrl) {
      return {
        type: 'play_song',
        query,
        title: `${track.trackName}${track.artistName ? ` - ${track.artistName}` : ''}`,
        previewUrl: track.previewUrl,
        url: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
        androidPackage: 'com.google.android.youtube'
      };
    }
  } catch {}

  return {
    type: 'open_url',
    label: `YouTube: ${query}`,
    url: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
    androidPackage: 'com.google.android.youtube'
  };
}

function resolveMobileTarget(rawTarget) {
  const cleaned = String(rawTarget || '')
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/\s+(?:on|in)\s+(?:my\s+|the\s+)?(?:phone|mobile|android|iphone)\b/gi, '')
    .replace(/^(?:the|my)\s+/i, '')
    .replace(/\s+(?:app|application)$/i, '')
    .trim();
  const lower = cleaned.toLowerCase();
  if (!lower) return null;
  if (MOBILE_APP_MAP[lower]) return { type: 'open_url', ...MOBILE_APP_MAP[lower] };
  if (/^https?:\/\//i.test(cleaned)) return { type: 'open_url', label: cleaned, url: cleaned };
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(cleaned)) {
    return { type: 'open_url', label: cleaned, url: `https://${cleaned}` };
  }
  return {
    type: 'open_app_or_url',
    appName: cleaned,
    label: cleaned,
    url: `https://www.google.com/search?q=${encodeURIComponent(cleaned)}`
  };
}

function splitRecipientAndMessage(rest) {
  const clean = String(rest || '').trim();
  const explicit = clean.match(/^(.+?)\s+(?:saying|that|:)\s*(.+)$/i);
  if (explicit) return { toQuery: explicit[1].trim(), message: explicit[2].trim() };

  const lower = clean.toLowerCase();
  const contacts = [...getContacts()].sort((a, b) => b.name.length - a.name.length);
  for (const c of contacts) {
    const cname = c.name.toLowerCase();
    if (lower === cname) return { toQuery: c.name, message: '' };
    if (lower.startsWith(`${cname} `)) return { toQuery: c.name, message: clean.slice(c.name.length).trim() };
    const first = cname.split(/\s+/)[0];
    if (first && lower.startsWith(`${first} `)) return { toQuery: first, message: clean.slice(first.length).trim() };
  }
  const parts = clean.split(/\s+/);
  return { toQuery: parts[0] || clean, message: parts.slice(1).join(' ') };
}

function resolvePhoneContact(rawQuery) {
  const clean = String(rawQuery || '')
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague|buddy)\s+(?=\S)/i, '')
    .trim();
  const contact = findContact(clean);
  const rawDigits = (contact?.phone || clean).replace(/[^\d+]/g, '');
  return {
    query: clean,
    name: contact?.name || clean,
    phone: rawDigits.replace(/[^\d]/g, '').length >= 7 ? rawDigits : ''
  };
}

function parseTimerCommand(input) {
  const m = input.match(/\b(?:timer|remind me in|alarm in)\s+(?:for\s+)?(\d+(?:\.\d+)?)\s*(sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours)\b(?:\s+(?:(?:for|to)\s+)?(.+))?$/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = m[2].toLowerCase();
  const mult = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
  return { seconds: Math.round(num * mult), label: (m[3] || 'Mobile Timer').trim() };
}

function parseAlarmCommand(input) {
  const clean = String(input || '').trim().replace(/[.!?]+$/, '');
  const m =
    clean.match(/^(?:please\s+|can you\s+)?(?:set|create|add|put)\s+(?:an?\s+)?alarm\s+(?:for|at|on|to)?\s*(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|morning|evening|night|afternoon)?(?:\s+(?:for|to|called|named|label)\s+(.+))?$/i) ||
    clean.match(/^(?:please\s+|can you\s+)?wake\s+me\s+up\s+(?:at|around)?\s*(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|morning|evening|night|afternoon)?(?:\s+(?:for|to)\s+(.+))?$/i) ||
    clean.match(/^alarm\s+(?:for|at)?\s*(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|morning|evening|night|afternoon)?(?:\s+(?:for|to|called)\s+(.+))?$/i);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] || 0);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  const mer = (m[3] || '').replace(/\./g, '').toLowerCase();
  if ((mer === 'pm' || mer === 'evening' || mer === 'night' || mer === 'afternoon') && hour < 12) {
    hour += 12;
  } else if ((mer === 'am' || mer === 'morning') && hour === 12) {
    hour = 0;
  }

  const label = (m[4] || '').trim() || 'Sigma Alarm';
  const h12 = hour % 12 || 12;
  const ampm = hour < 12 ? 'AM' : 'PM';
  const displayTime = `${h12}:${String(minute).padStart(2, '0')} ${ampm}`;
  return { hour, minute, label, displayTime };
}

async function fetchWeather(cityQuery, settings) {
  let lat = null;
  let lon = null;
  let place = cityQuery || settings.city || '';

  if (place) {
    const geo = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(place)}&count=1`).then((r) => r.json());
    const hit = geo?.results?.[0];
    if (!hit) throw new Error(`Could not find location "${place}"`);
    lat = hit.latitude;
    lon = hit.longitude;
    place = `${hit.name}${hit.country ? `, ${hit.country}` : ''}`;
  } else if (navigator.geolocation) {
    const pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 6000, maximumAge: 300000 })
    ).catch(() => null);
    if (pos) {
      lat = pos.coords.latitude;
      lon = pos.coords.longitude;
      place = 'your current location';
    }
  }

  if (lat === null || lon === null) {
    throw new Error('Specify a city (e.g. "weather in Chennai") or allow Location permission.');
  }

  const w = await fetch(
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,wind_speed_10m`
  ).then((r) => r.json());
  const cur = w?.current;
  if (!cur) throw new Error('Weather data unavailable');
  return `Weather in ${place}: ${cur.temperature_2m}°C, humidity ${cur.relative_humidity_2m}%, wind ${cur.wind_speed_10m} km/h.`;
}

async function postGeminiDirect(settings, body) {
  const preferred = (settings.geminiModel || 'gemini-3.1-flash-lite').trim();
  const candidates = [...new Set([preferred, ...FALLBACK_MODELS])];
  let lastMsg = '';
  let lastStatus = 0;

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.geminiApiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (res.ok) return res.json();
    lastStatus = res.status;
    const raw = await res.text().catch(() => '');
    try {
      lastMsg = JSON.parse(raw)?.error?.message || raw;
    } catch {
      lastMsg = raw;
    }
    if (![404, 429, 500, 502, 503, 504].includes(res.status)) break;
  }
  throw new Error(`Gemini error (${lastStatus}): ${String(lastMsg).slice(0, 120)}`);
}

export async function transcribeAudioDirect(base64Audio, mimeType) {
  const settings = getMobileSettings();
  if (!settings.geminiApiKey) {
    throw new Error('Add your Gemini API key in SETUP for voice recording transcription.');
  }
  const data = await postGeminiDirect(settings, {
    contents: [
      {
        role: 'user',
        parts: [
          { text: 'Transcribe the user voice command accurately as plain text only, with no quotes or extra commentary.' },
          { inlineData: { mimeType: mimeType || 'audio/webm', data: base64Audio } }
        ]
      }
    ]
  });
  return (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
}

export async function processMobileCommand(rawInput) {
  let input = String(rawInput || '').trim();
  const settings = getMobileSettings();
  if (!input) return { reply: `Ready when you are, ${settings.userName}.` };

  if (/^(?:hey\s+|hi\s+|ok\s+|okay\s+|yo\s+)?sigma(?:\s+(?:wake\s+up|are\s+you\s+there))?$/i.test(input.replace(/[.!?]+$/, '').trim())) {
    return { reply: `Yes, ${settings.userName}? I'm listening.`, continueListening: true };
  }

  input = input.replace(/^(?:hey\s+|ok\s+|hi\s+)?sigma[,:\s]+(?=\S)/i, '').trim();
  const lower = input.toLowerCase().replace(/[.!?]+$/, '').trim();

  if (/^(?:wake(?:\s+word)?\s+on|enable\s+wake(?:\s+word)?|turn\s+on\s+wake(?:\s+word)?)$/i.test(lower)) {
    saveMobileSettings({ wakeWordEnabled: true });
    return {
      reply: `Hands-free wake enabled while Sigma Mobile is on screen, ${settings.userName}. Say "Sigma" anytime.`,
      settingsChanged: { wakeWordEnabled: true }
    };
  }

  if (/^(?:wake(?:\s+word)?\s+off|disable\s+wake(?:\s+word)?|turn\s+off\s+wake(?:\s+word)?)$/i.test(lower)) {
    saveMobileSettings({ wakeWordEnabled: false });
    return {
      reply: `Hands-free wake disabled, ${settings.userName}.`,
      settingsChanged: { wakeWordEnabled: false }
    };
  }

  const voiceMatch = input.match(/^(?:set|change|switch|reset)\s+(?:sigma(?:'s)?\s+)?voice(?:\s+(?:to|back to)\s+(.+))?$|^use\s+(.+?)\s+voice$/i);
  if (voiceMatch) {
    const rawVoice = (voiceMatch[1] || voiceMatch[2] || '').trim();
    const nextVoice = !rawVoice || /^(normal|default|system|standard|reset|none)$/i.test(rawVoice) ? '' : rawVoice;
    saveMobileSettings({ voiceName: nextVoice });
    return {
      reply: nextVoice ? `Voice updated to ${nextVoice}, ${settings.userName}.` : `Voice reset to normal default voice, ${settings.userName}.`,
      voiceName: nextVoice
    };
  }

  if (/\b(what('?s| is) the time|what time is it|current time|time now)\b/.test(lower)) {
    return { reply: `It is currently ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, ${settings.userName}.` };
  }

  if (/\b(what('?s| is) (the |today'?s )?date|today'?s date)\b/.test(lower)) {
    return {
      reply: `Today is ${new Date().toLocaleDateString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}, ${settings.userName}.`
    };
  }

  if (/^(?:new\s+chat|start\s+new\s+chat|reset\s+chat|clear\s+chat)$/i.test(lower)) {
    startNewChatSession();
    return { reply: `Started a fresh conversation, ${settings.userName}.` };
  }

  if (/^(?:show\s+|list\s+)?chats$/i.test(lower)) {
    const chats = Object.values(readChatsMap());
    if (!chats.length) return { reply: `No saved chat sessions yet, ${settings.userName}.` };
    const titles = chats.slice(0, 5).map((c, i) => `${i + 1}. ${c.title}`).join(' | ');
    return { reply: `Recent chats: ${titles}` };
  }

  if (!/\bsettings\b/i.test(lower) && /\b(?:phone\s+health|phone\s+status|device\s+health|device\s+status|system\s+status|ram\s+usage|free\s+ram|storage\s+status|free\s+storage)\b/i.test(lower)) {
    return {
      reply: `Checking phone health, ${settings.userName}...`,
      phoneAction: { type: 'device_health' }
    };
  }

  if (!/\bsettings\b/i.test(lower) && /\b(?:battery|battery\s+(?:level|status|percent|percentage))\b/i.test(lower)) {
    return {
      reply: `Checking phone battery, ${settings.userName}...`,
      phoneAction: { type: 'battery_status' }
    };
  }

  const brightMatch = lower.match(/^(?:increase|raise|turn up)\s+brightness$|^brightness\s+up$/i)
    ? { op: 'up', percent: 0 }
    : lower.match(/^(?:decrease|lower|dim|turn down)\s+brightness$|^brightness\s+down$/i)
      ? { op: 'down', percent: 0 }
      : lower.match(/^(?:max|full)\s+brightness$/i)
        ? { op: 'max', percent: 100 }
        : lower.match(/^(?:min|minimum|low)\s+brightness$/i)
          ? { op: 'min', percent: 10 }
          : (() => {
              const m = lower.match(/^(?:set\s+)?brightness\s+(?:to\s+)?(\d{1,3})\s*%?$/i);
              return m ? { op: 'set', percent: Number(m[1]) } : null;
            })();
  if (brightMatch) {
    return {
      reply: `Adjusting screen brightness, ${settings.userName}...`,
      phoneAction: { type: 'brightness', ...brightMatch }
    };
  }

  const panelMatch = lower.match(/^(?:open\s+)?(wifi|wi-fi|internet|network|volume|sound|nfc)\s+panel$/i);
  if (panelMatch) {
    const p = panelMatch[1].replace('-', '');
    return {
      reply: `Opening ${p} quick panel, ${settings.userName}.`,
      phoneAction: { type: 'quick_panel', panel: p }
    };
  }

  if (/^(?:open\s+camera|take\s+(?:a\s+)?(?:photo|picture|selfie)|camera|record\s+(?:a\s+)?video)$/i.test(lower)) {
    const video = /video/i.test(lower);
    return {
      reply: `Opening camera${video ? ' video' : ''}, ${settings.userName}.`,
      phoneAction: { type: 'open_camera', video }
    };
  }

  if (/^(?:find|ring)\s+(?:my\s+)?phone$/i.test(lower)) {
    return {
      reply: `Ringing your phone now, ${settings.userName}.`,
      phoneAction: { type: 'ring_phone' }
    };
  }

  if (/^(?:leetcode(?:\s+daily)?|daily\s+(?:leetcode|challenge|coding\s+challenge)|potd)$/i.test(lower)) {
    return {
      reply: `Fetching today's LeetCode Daily Challenge, ${settings.userName}...`,
      phoneAction: { type: 'leetcode_daily' }
    };
  }

  if (/^(?:read|show|what(?:'?s| is) (?:on|in) (?:my )?)\s*clipboard$/i.test(lower) || /^what did i copy$/i.test(lower)) {
    return {
      reply: `Checking clipboard, ${settings.userName}...`,
      phoneAction: { type: 'read_clipboard' }
    };
  }

  const copyMatch = input.match(/^copy\s+(.+)$/i);
  if (copyMatch) {
    const target = copyMatch[1].trim();
    const isLast = /^(?:that|this|it|last\s+reply|reply|answer)$/i.test(target);
    return {
      reply: isLast ? `Copied last reply to clipboard, ${settings.userName}.` : `Copied to clipboard, ${settings.userName}.`,
      phoneAction: { type: 'copy_clipboard', text: isLast ? '__LAST_REPLY__' : target }
    };
  }

  const shareMatch = input.match(/^share\s+(.+)$/i);
  if (shareMatch) {
    const target = shareMatch[1].trim();
    const isLast = /^(?:that|this|it|last\s+reply|reply|answer)$/i.test(target);
    return {
      reply: `Opening share sheet, ${settings.userName}.`,
      phoneAction: { type: 'share_text', text: isLast ? '__LAST_REPLY__' : target }
    };
  }

  const mathAns = evalMathCommand(input);
  if (mathAns) {
    return { reply: mathAns };
  }

  if (/\b(briefing|summary|daily summary|status)\b/.test(lower)) {
    const tasks = readList(TASKS_KEY).filter((t) => !t.done);
    const notes = readList(NOTES_KEY);
    return {
      reply: `Sigma Mobile online, ${settings.userName}. Contacts saved: ${getContacts().length}, pending tasks: ${tasks.length}, notes: ${notes.length}.`
    };
  }

  if (/^(?:show|read|list|my)\s+(?:all\s+)?notes$/i.test(lower)) {
    const notes = readList(NOTES_KEY);
    if (!notes.length) return { reply: `You have no saved notes yet, ${settings.userName}.` };
    return { reply: `Notes: ${notes.slice(0, 6).map((n, i) => `${i + 1}. ${n.text}`).join(' | ')}` };
  }

  if (/^clear\s+(?:all\s+)?notes$/i.test(lower)) {
    localStorage.setItem(NOTES_KEY, '[]');
    return { reply: `Cleared all saved notes, ${settings.userName}.` };
  }

  if (/^(?:show|read|list|my)\s+(?:all\s+)?(?:tasks|todos|to-dos|reminders)$/i.test(lower)) {
    const tasks = readList(TASKS_KEY).filter((t) => !t.done);
    if (!tasks.length) return { reply: `No pending tasks right now, ${settings.userName}.` };
    return { reply: `Tasks: ${tasks.slice(0, 6).map((t, i) => `${i + 1}. ${t.title}`).join(' | ')}` };
  }

  if (/^clear\s+(?:all\s+)?tasks$/i.test(lower)) {
    localStorage.setItem(TASKS_KEY, '[]');
    return { reply: `Cleared all tasks, ${settings.userName}.` };
  }

  const noteMatch = input.match(/^(?:take a |add |save )?(?:note|remember)(?:\s+that)?[:\s]+(.+)$/i);
  if (noteMatch) {
    const note = addNote(noteMatch[1]);
    return { reply: `Noted, ${settings.userName}: "${note.text}".` };
  }

  const taskMatch = input.match(/^(?:add |create )?(?:task|todo|to-do|reminder)[:\s]+(.+)$/i);
  if (taskMatch) {
    const task = addTask(taskMatch[1]);
    return { reply: `Added task "${task.title}", ${settings.userName}.` };
  }

  const alarm = parseAlarmCommand(input);
  if (alarm) {
    return {
      reply: `Setting alarm for ${alarm.displayTime}${alarm.label !== 'Sigma Alarm' ? ` (${alarm.label})` : ''}, ${settings.userName}.`,
      phoneAction: { type: 'set_alarm', ...alarm }
    };
  }

  if (/^(?:show|open|check|list|my)\s+(?:all\s+)?alarms?$/i.test(lower)) {
    return {
      reply: `Opening your alarms, ${settings.userName}.`,
      phoneAction: { type: 'show_alarms' }
    };
  }

  const flashMatch = lower.match(/^(?:turn\s+)?(on|off)\s+(?:the\s+)?(?:flashlight|torch|flash)|^(?:flashlight|torch|flash)\s+(on|off)$/i);
  if (flashMatch) {
    const turnOn = (flashMatch[1] || flashMatch[2] || '').toLowerCase() === 'on';
    return {
      reply: `Turning flashlight ${turnOn ? 'ON' : 'OFF'}, ${settings.userName}.`,
      phoneAction: { type: 'flashlight', on: turnOn }
    };
  }

  if (/^(?:increase|raise|turn up)\s+(?:the\s+)?volume$|^volume\s+up$/i.test(lower)) {
    return { reply: `Increasing volume, ${settings.userName}.`, phoneAction: { type: 'volume', op: 'up' } };
  }
  if (/^(?:decrease|lower|turn down)\s+(?:the\s+)?volume$|^volume\s+down$/i.test(lower)) {
    return { reply: `Lowering volume, ${settings.userName}.`, phoneAction: { type: 'volume', op: 'down' } };
  }
  if (/^(?:max|full)\s+volume$/i.test(lower)) {
    return { reply: `Setting volume to maximum, ${settings.userName}.`, phoneAction: { type: 'volume', op: 'max' } };
  }
  if (/^(?:mute(?:\s+phone|\s+volume)?|unmute(?:\s+phone|\s+volume)?)$/i.test(lower)) {
    const op = lower.startsWith('unmute') ? 'unmute' : 'mute';
    return { reply: `${op === 'mute' ? 'Muted' : 'Unmuted'} media volume, ${settings.userName}.`, phoneAction: { type: 'volume', op } };
  }
  if (/^(?:silent|vibrate|normal|ring)\s*(?:mode)?$/i.test(lower)) {
    const mode = lower.startsWith('silent') ? 'silent' : lower.startsWith('vibrate') ? 'vibrate' : 'normal';
    return { reply: `Switching phone ringer to ${mode} mode, ${settings.userName}.`, phoneAction: { type: 'ringer', mode } };
  }

  if (/^(?:next|skip)\s+(?:the\s+)?(?:song|music|track)$/i.test(lower)) {
    return { reply: `Skipping to next track, ${settings.userName}.`, phoneAction: { type: 'media_key', action: 'next' } };
  }
  if (/^(?:previous|prev|back)\s+(?:the\s+)?(?:song|music|track)$/i.test(lower)) {
    return { reply: `Switching to previous track, ${settings.userName}.`, phoneAction: { type: 'media_key', action: 'prev' } };
  }
  if (/^(?:pause|resume)\s*(?:the\s+)?(?:song|music|track|playback)?$/i.test(lower)) {
    return { reply: `Toggling playback, ${settings.userName}.`, phoneAction: { type: 'media_key', action: 'play_pause' } };
  }

  const settingsMatch = lower.match(/^(?:open\s+)?(wifi|wi-fi|bluetooth|battery|display|sound)\s+settings$|^open\s+(wifi|wi-fi|bluetooth|settings)$/i);
  if (settingsMatch) {
    const rawTarget = (settingsMatch[1] || settingsMatch[2] || 'settings').replace('-', '');
    const target = rawTarget === 'wifi' || rawTarget === 'bluetooth' || rawTarget === 'battery' || rawTarget === 'display' || rawTarget === 'sound' ? rawTarget : 'settings';
    return {
      reply: `Opening ${target} settings, ${settings.userName}.`,
      phoneAction: { type: 'open_settings', target }
    };
  }

  const calMatch = input.match(/^(?:add\s+(?:a\s+)?(?:calendar\s+)?event|remind\s+me\s+(?:tomorrow|today)?\s*(?:to|about)?)\s+(.+)$/i);
  if (calMatch && !parseTimerCommand(input)) {
    const title = calMatch[1].trim();
    const isTomorrow = /\btomorrow\b/i.test(input);
    const startMs = isTomorrow ? Date.now() + 86400000 : Date.now() + 3600000;
    return {
      reply: `Opening calendar event for "${title}", ${settings.userName}.`,
      phoneAction: { type: 'calendar_event', title, startMs }
    };
  }

  const timer = parseTimerCommand(input);
  if (timer) {
    return {
      reply: `Timer set for ${timer.seconds >= 60 ? `${Math.round((timer.seconds / 60) * 10) / 10} minute(s)` : `${timer.seconds} second(s)`} (${timer.label}).`,
      timer
    };
  }

  const weatherMatch = lower.match(/^(?:what('?s| is) the )?weather(?:\s+(?:in|for)\s+(.+))?$/);
  if (weatherMatch) {
    try {
      return { reply: await fetchWeather(weatherMatch[2] || '', settings) };
    } catch (err) {
      return { reply: `Weather lookup failed: ${err.message}` };
    }
  }

  const addContactMatch =
    input.match(/^(?:add|save)\s+(?:a\s+)?contact\s+(.+)$/i) ||
    input.match(/^(?:add|save)\s+(?!note\b|task\b|reminder\b)(.+?(?:\S+@\S+\.\S+|\+?\d[\d\s-]{6,}\d).*)$/i);
  if (addContactMatch) {
    let body = addContactMatch[1].trim();
    const em = body.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
    const email = em ? em[0] : '';
    if (email) body = body.replace(email, ' ');
    const pm = body.match(/(?:\+?\d[\d\s-]{6,}\d)/);
    const phone = pm ? pm[0].replace(/\s+/g, '') : '';
    if (pm) body = body.replace(pm[0], ' ');
    const name = body.replace(/^contact\s+/i, '').replace(/\s+/g, ' ').trim();
    if (name && (email || phone)) {
      importContactsBulk([{ name, email, phone }]);
      return { reply: `Saved contact ${name}${phone ? ` [${phone}]` : ''}${email ? ` (${email})` : ''}, ${settings.userName}.` };
    }
  }

  if (/\b(list|show)\s+(my\s+)?contacts\b/.test(lower)) {
    const list = getContacts();
    if (!list.length) return { reply: 'No contacts saved yet. Tap SYNC to import from your phone or Google CSV/VCF.' };
    const sample = list.slice(0, 12).map((c) => c.name).join(', ');
    return { reply: `You have ${list.length} contacts saved (e.g. ${sample}${list.length > 12 ? ', ...' : ''}).` };
  }

  const callMatch = input.match(/^(?:please\s+|can you\s+)?(?:call|dial|phone call)\s+(?:to\s+)?(.+)$/i);
  if (callMatch) {
    const r = resolvePhoneContact(callMatch[1]);
    if (!r.phone) return { reply: `No phone number found for "${r.query}". Tap SYNC to import contacts or say "add contact ${r.query} +91XXXXXXXXXX".` };
    return {
      reply: `Dialing ${r.name} (${r.phone}), ${settings.userName}.`,
      phoneAction: { type: 'call', name: r.name, phone: r.phone }
    };
  }

  const smsMatch = input.match(/^(?:please\s+|can you\s+)?(?:send\s+(?:an?\s+)?sms|sms|text)\s+(?:to\s+)?(.+)$/i);
  if (smsMatch) {
    const rest = smsMatch[1].trim().replace(/[.!?]+$/, '').replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague)\s+(?=\S)/i, '');
    const { toQuery, message } = splitRecipientAndMessage(rest);
    const r = resolvePhoneContact(toQuery);
    if (!r.phone) return { reply: `No phone number found for "${r.query}".` };
    return {
      reply: `Opening SMS to ${r.name}, ${settings.userName}.`,
      phoneAction: { type: 'sms', name: r.name, phone: r.phone, message }
    };
  }

  const waMatch = input.match(/^(?:please\s+|can you\s+)?(?:send\s+(?:a\s+)?)?whatsapp(?:\s+message)?\s+(?:to\s+)?(.+)$/i);
  if (waMatch) {
    const rest = waMatch[1].trim().replace(/[.!?]+$/, '').replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague)\s+(?=\S)/i, '');
    const { toQuery, message } = splitRecipientAndMessage(rest);
    const r = resolvePhoneContact(toQuery);
    const digits = r.phone.replace(/[^\d]/g, '');
    const url = digits.length >= 7 ? `https://wa.me/${digits}${message ? `?text=${encodeURIComponent(message)}` : ''}` : 'https://wa.me/';
    return {
      reply: `Opening WhatsApp${digits.length >= 7 ? ` for ${r.name}` : ''}, ${settings.userName}.`,
      phoneAction: { type: 'open_url', label: `WhatsApp${digits.length >= 7 ? ` ${r.name}` : ''}`, url, androidPackage: 'com.whatsapp' }
    };
  }

  const emailMatch = input.match(/^(?:please\s+|can you\s+)?(?:send\s+(?:(?:a|an|the)\s+)?(?:e-?mail|mail)|e-?mail|mail)\s+(?:to\s+)?(.+)$/i);
  if (emailMatch) {
    let rest = emailMatch[1].trim().replace(/[.!?]+$/, '');
    let toQuery = rest;
    let topic = '';
    const sp = rest.match(/^(.+?)\s+(?:for|about|regarding|saying|that|with|on)\s+(.+)$/i);
    if (sp) { toQuery = sp[1].trim(); topic = sp[2].trim(); }
    const em = toQuery.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    const contact = em ? null : findContact(toQuery);
    const toEmail = em ? em[0] : contact?.email || '';
    const subject = topic ? topic.charAt(0).toUpperCase() + topic.slice(1) : 'Quick Note';
    const body = `Hi ${contact?.name || toQuery || ''},\n\n${topic || ''}\n\nThanks,\n${settings.userName}`;
    const url = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(toEmail)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    return {
      reply: `Opening Gmail compose${toEmail ? ` for ${toEmail}` : ''}.`,
      phoneAction: { type: 'open_url', label: 'Gmail', url, androidPackage: 'com.google.android.gm' }
    };
  }

  const mapsMatch = input.match(/^(?:directions to|navigate to|maps?)\s+(.+)$/i);
  if (mapsMatch) {
    const q = mapsMatch[1].trim();
    return {
      reply: `Opening Google Maps for "${q}".`,
      phoneAction: {
        type: 'open_url',
        label: `Maps: ${q}`,
        url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`,
        androidPackage: 'com.google.android.apps.maps'
      }
    };
  }

  const searchMatch = input.match(/^(?:please\s+)?(?:search|google|look up)\s+(?:for\s+)?(.+)$/i);
  if (searchMatch) {
    const q = searchMatch[1].trim();
    return {
      reply: `Searching Google for "${q}".`,
      phoneAction: { type: 'open_url', label: `Google: ${q}`, url: `https://www.google.com/search?q=${encodeURIComponent(q)}` }
    };
  }

  const spotifyMatch = input.match(/^(?:please\s+)?play\s+(.+?)\s+on\s+spotify$/i);
  if (spotifyMatch) {
    const q = normalizeSongQuery(spotifyMatch[1]);
    return {
      reply: `Opening "${q}" on Spotify, ${settings.userName}.`,
      phoneAction: {
        type: 'open_url',
        label: `Spotify: ${q}`,
        url: `https://open.spotify.com/search/${encodeURIComponent(q)}`,
        androidPackage: 'com.spotify.music'
      }
    };
  }

  if (/^(?:stop|pause|close)\s+(?:the\s+)?(?:song|music|player|playback)$/i.test(lower)) {
    return {
      reply: `Stopped music playback, ${settings.userName}.`,
      phoneAction: { type: 'stop_song' }
    };
  }

  const ytMatch = input.match(/^(?:please\s+|can you\s+)?(?:search youtube for|youtube|play)\s+(.+)$/i);
  if (ytMatch) {
    const rawTarget = ytMatch[1].trim();
    if (/^(?:search youtube for|youtube)/i.test(input)) {
      const q = rawTarget.replace(/\s+on\s+youtube$/i, '').trim();
      return {
        reply: `Searching YouTube for "${q}".`,
        phoneAction: {
          type: 'open_url',
          label: `YouTube: ${q}`,
          url: `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
          androidPackage: 'com.google.android.youtube'
        }
      };
    }
    const track = await resolveSongTrack(rawTarget);
    return {
      reply: track.videoId || track.previewUrl ? `Playing "${track.title}".` : `Opening YouTube for "${track.label}".`,
      phoneAction: track
    };
  }

  const openMatch = input.match(/^(?:please\s+|can you\s+)?(?:open|launch|start)\s+(.+)$/i);
  if (openMatch) {
    const target = resolveMobileTarget(openMatch[1]);
    if (target) {
      return { reply: `Opening ${target.label}, ${settings.userName}.`, phoneAction: target };
    }
  }

  if (/^(?:who am i|tell me about myself|my profile|about me)$/i.test(lower)) {
    if (settings.profileText) {
      return { reply: settings.profileText.slice(0, 320) };
    }
    return { reply: `You're ${settings.userName}. Open SETUP to paste your profile or connect your PC to auto-sync your profile.` };
  }

  const wantsLiveLookup = isMobileCurrentOrNewsQuery(input);
  let liveCtx = null;
  if (wantsLiveLookup) {
    liveCtx = await fetchMobileLiveContext(input, settings).catch(() => null);
  }

  if (settings.geminiApiKey) {
    try {
      const contactsHint = getContacts().slice(0, 15).map((c) => `${c.name}${c.phone ? `[${c.phone}]` : ''}`).join('; ');
      const sys = [
        `You are ${settings.assistantName} Mobile, a concise, helpful J.A.R.V.I.S.-style AI assistant running directly on the user's phone.`,
        `User name: "${settings.userName}". Saved contacts sample: ${contactsHint || 'none'}.`,
        `Current real-world date & time: ${new Date().toString()}.`,
        settings.profileText ? `User personal profile & study preferences: ${settings.profileText}` : '',
        liveCtx?.contextText
          ? `=== LIVE WEB & NEWS CONTEXT (AUTHORITATIVE OVER TRAINING KNOWLEDGE & PRIOR TURNS) ===\n${liveCtx.contextText}\nUse ONLY these retrieved live facts for current officeholders, recent events, and news. Attribute statements explicitly to their named sources (e.g., Wikipedia, The Hindu, ANI News) early in your reply, and present political/current-affairs information neutrally without rankings or bias.`
          : '',
        `Respond in JSON only: {"reply": string, "action": null | {"type": "open_app"|"open_url"|"play_song"|"web_search"|"maps_search"|"call_phone"|"send_sms"|"send_whatsapp"|"add_note"|"add_task"|"set_timer"|"set_alarm"|"flashlight", "value": string}}.`,
        `For set_alarm set value as "<HH:MM 24h>|<label>". For flashlight set value as "on" or "off". Keep voice replies crisp (1-3 sentences, unless answering a study/concept question).`
      ].filter(Boolean).join('\n');
      const data = await postGeminiDirect(settings, {
        systemInstruction: { parts: [{ text: sys }] },
        contents: [...memory, { role: 'user', parts: [{ text: input }] }],
        generationConfig: { temperature: 0.6, responseMimeType: 'application/json' }
      });
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      const parsed = JSON.parse(rawText);
      memory = saveMemory([...memory, { role: 'user', parts: [{ text: input }] }, { role: 'model', parts: [{ text: parsed.reply || '' }] }]);

      let phoneAction = null;
      let timerOut = null;
      const a = parsed.action;
      if (a?.type === 'open_app') phoneAction = resolveMobileTarget(a.value);
      else if (a?.type === 'play_song' && a.value) phoneAction = await resolveSongTrack(a.value);
      else if (a?.type === 'open_url' && a.value) phoneAction = { type: 'open_url', label: a.value, url: a.value };
      else if (a?.type === 'web_search' && a.value) phoneAction = { type: 'open_url', label: a.value, url: `https://www.google.com/search?q=${encodeURIComponent(a.value)}` };
      else if (a?.type === 'maps_search' && a.value) phoneAction = { type: 'open_url', label: a.value, url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(a.value)}`, androidPackage: 'com.google.android.apps.maps' };
      else if (a?.type === 'call_phone' && a.value) {
        const r = resolvePhoneContact(a.value);
        if (r.phone) phoneAction = { type: 'call', name: r.name, phone: r.phone };
      } else if (a?.type === 'send_sms' && a.value) {
        const [who, ...msg] = String(a.value).split('|');
        const r = resolvePhoneContact(who);
        if (r.phone) phoneAction = { type: 'sms', name: r.name, phone: r.phone, message: msg.join('|') };
      } else if (a?.type === 'send_whatsapp' && a.value) {
        const [who, ...msg] = String(a.value).split('|');
        const r = resolvePhoneContact(who);
        const digits = r.phone.replace(/[^\d]/g, '');
        if (digits.length >= 7) phoneAction = { type: 'open_url', label: `WhatsApp ${r.name}`, url: `https://wa.me/${digits}?text=${encodeURIComponent(msg.join('|'))}`, androidPackage: 'com.whatsapp' };
      } else if (a?.type === 'add_note' && a.value) addNote(a.value);
      else if (a?.type === 'add_task' && a.value) addTask(a.value);
      else if (a?.type === 'set_timer' && a.value) {
        const [sec, ...lbl] = String(a.value).split('|');
        if (Number(sec) > 0) timerOut = { seconds: Number(sec), label: lbl.join('|') || 'Timer' };
      } else if (a?.type === 'set_alarm' && a.value) {
        const [hhmm, ...lbl] = String(a.value).split('|');
        const [hh, mm] = hhmm.split(':').map(Number);
        if (Number.isInteger(hh) && Number.isInteger(mm)) {
          phoneAction = { type: 'set_alarm', hour: hh, minute: mm, label: lbl.join('|') || 'Sigma Alarm' };
        }
      } else if (a?.type === 'flashlight' && a.value) {
        phoneAction = { type: 'flashlight', on: String(a.value).toLowerCase() === 'on' };
      }

      return { reply: parsed.reply || 'Done.', phoneAction, timer: timerOut };
    } catch (err) {
      const liveFallback = buildMobileLiveFallback(liveCtx);
      if (liveFallback) return { reply: liveFallback };
      return { reply: `AI error (${err.message}). Local phone commands remain ready.` };
    }
  }

  if (liveCtx?.contextText) {
    const liveFallback = buildMobileLiveFallback(liveCtx);
    if (liveFallback) return { reply: liveFallback };
  }

  const wikiMatch = input.match(/^(?:wiki|wikipedia|who is|what is|tell me about)\s+(.+)$/i);
  if (wikiMatch) {
    try {
      const q = encodeURIComponent(wikiMatch[1].replace(/[?]+$/, '').trim());
      const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${q}`).then((r) => (r.ok ? r.json() : null));
      if (res?.extract) return { reply: res.extract.split('. ').slice(0, 2).join('. ') + '.' };
    } catch {}
  }

  if (/^(hi|hello|hey|sigma)\b/.test(lower)) {
    return { reply: `At your service, ${settings.userName}. Sigma Mobile is running directly on your phone. Add your Gemini key in SETUP for full AI chat, or tap SYNC to import contacts.` };
  }

  return { reply: `I heard "${input}". Try "open instagram", "call amma", "weather", "search ...", or add your Gemini API key in SETUP for full AI replies.` };
}
