/**
 * Single-file App Alias & Fuzzy Intent Helper for English, Tanglish, and Tamil commands.
 * Add new apps or Tamil/Tanglish aliases directly to APP_ALIASES below.
 */
import { toThanglish } from '../public/thanglish.js';

export const APP_ALIASES = {
  antigravity: {
    label: 'Antigravity',
    appKey: 'antigravity',
    proc: 'Antigravity',
    aliases: [
      'antigravity',
      'anti gravity',
      'anti-gravity',
      'antigravity ide',
      'anti gravity ide',
      'aantigravity',
      'antigiravity',
      'ஆன்டிகிராவிட்டி',
      'ஆன்டி கிராவிட்டி',
      'ஆன்டிக்ராவிட்டி',
      'ஆன்ட்டி கிராவிட்டி'
    ]
  },
  chrome: {
    label: 'Google Chrome',
    appKey: 'chrome',
    proc: 'chrome',
    aliases: ['chrome', 'google chrome', 'browser', 'குரோம்', 'கூகுள் குரோம்', 'க்ரோம்']
  },
  edge: {
    label: 'Microsoft Edge',
    appKey: 'edge',
    proc: 'msedge',
    aliases: ['edge', 'microsoft edge', 'msedge', 'ms edge', 'எட்ஜ்', 'மைக்ரோசாப்ட் எட்ஜ்']
  },
  vscode: {
    label: 'VS Code',
    appKey: 'vscode',
    proc: 'Code',
    aliases: [
      'vs code',
      'vscode',
      'visual studio code',
      'code',
      'விஎஸ் கோட்',
      'விஷுவல் ஸ்டுடியோ',
      'விஷுவல் ஸ்டுடியோ கோட்'
    ]
  },
  notepad: {
    label: 'Notepad',
    appKey: 'notepad',
    proc: 'Notepad',
    aliases: ['notepad', 'note pad', 'நோட்பேட்', 'நோட் பேட்']
  },
  calculator: {
    label: 'Calculator',
    appKey: 'calculator',
    proc: 'CalculatorApp',
    aliases: ['calculator', 'calc', 'கால்குலேட்டர்', 'கணக்கு']
  },
  whatsapp: {
    label: 'WhatsApp',
    appKey: 'whatsapp',
    proc: 'WhatsApp',
    aliases: ['whatsapp', 'whats app', 'wa', 'whatsapp desktop', 'வாட்ஸ்அப்', 'வாட்ஸ் ஆப்', 'வாட்ஸப்']
  },
  youtube: {
    label: 'YouTube',
    appKey: 'youtube',
    kind: 'site',
    proc: '',
    aliases: ['youtube', 'you tube', 'yt', 'யூடியூப்', 'யூ டியூப்', 'யுடியூப்']
  },
  brave: {
    label: 'Brave',
    appKey: 'brave',
    proc: 'brave',
    aliases: ['brave', 'brave browser', 'பிரேவ்']
  },
  spotify: {
    label: 'Spotify',
    appKey: 'spotify',
    proc: 'Spotify',
    aliases: ['spotify', 'ஸ்பாட்டிஃபை', 'ஸ்பாடிஃபை']
  },
  terminal: {
    label: 'Terminal',
    appKey: 'terminal',
    proc: 'WindowsTerminal',
    aliases: ['terminal', 'windows terminal', 'wt', 'டெர்மினல்']
  },
  powershell: {
    label: 'PowerShell',
    appKey: 'powershell',
    proc: 'powershell',
    aliases: ['powershell', 'power shell', 'ps', 'பவர்ஷெல்']
  },
  cmd: {
    label: 'Command Prompt',
    appKey: 'cmd',
    proc: 'cmd',
    aliases: ['cmd', 'command prompt', 'கமாண்ட் ப்ராம்ட்']
  },
  explorer: {
    label: 'File Explorer',
    appKey: 'explorer',
    proc: 'explorer',
    aliases: ['explorer', 'file explorer', 'files', 'ஃபைல் எக்ஸ்ப்ளோரர்']
  },
  paint: {
    label: 'Paint',
    appKey: 'paint',
    proc: 'mspaint',
    aliases: ['paint', 'ms paint', 'mspaint', 'பெயிண்ட்']
  },
  'task manager': {
    label: 'Task Manager',
    appKey: 'task manager',
    proc: 'Taskmgr',
    aliases: ['task manager', 'taskmgr', 'டாஸ்க் மேனேஜர்']
  },
  settings: {
    label: 'Windows Settings',
    appKey: 'settings',
    proc: 'SystemSettings',
    aliases: ['settings', 'windows settings', 'செட்டிங்ஸ்']
  },
  gmail: {
    label: 'Gmail',
    appKey: 'gmail',
    kind: 'site',
    proc: '',
    aliases: ['gmail', 'mail', 'ஜிமெயில்']
  },
  github: {
    label: 'GitHub',
    appKey: 'github',
    kind: 'site',
    proc: '',
    aliases: ['github', 'git hub', 'கிட்ஹப்']
  },
  chatgpt: {
    label: 'ChatGPT',
    appKey: 'chatgpt',
    kind: 'site',
    proc: '',
    aliases: ['chatgpt', 'chat gpt', 'சாட்ஜிபிடி']
  },
  instagram: {
    label: 'Instagram',
    appKey: 'instagram',
    kind: 'site',
    proc: '',
    aliases: ['instagram', 'insta', 'இன்ஸ்டாகிராம்', 'இன்ஸ்டா']
  },
  leetcode: {
    label: 'LeetCode',
    appKey: 'leetcode',
    kind: 'site',
    proc: '',
    aliases: ['leetcode', 'leet code', 'லீட்கோட்']
  }
};

const TAMIL_CASE_SUFFIX_RX = /(?:யை|வை|ஐ|க்கு|உக்கு|இல்|ல|அ|ஆ|ஆல்)$/u;

/**
 * Normalize a raw app name, ignoring case, spaces, punctuation, and Tanglish/Tamil case endings.
 */
export function normalizeAppQuery(raw) {
  let s = String(raw || '')
    .trim()
    .replace(/[.!?,]+$/g, '')
    .replace(/^(?:the|my|please|open|close|quit|exit|launch|start|search)\s+/i, '')
    .replace(/\s+(?:app|application|program|software|window|bro|da|please|pls)$/i, '')
    .replace(/-(?:a|ah|ai|la|ku|oda|va)$/i, '')
    .trim();

  // Strip trailing standalone Tanglish case markers ("antigravity a" -> "antigravity")
  s = s.replace(/\s+(?:a|ah|ai|la|va)$/i, '').trim();
  if (/[\u0B80-\u0BFF]/.test(s)) {
    s = s.replace(TAMIL_CASE_SUFFIX_RX, '').trim();
  }
  const latinized = toThanglish(s)
    .toLowerCase()
    .replace(/-(?:a|ah|ai|la|ku|oda|va)$/i, '')
    .replace(/\s+(?:a|ah|ai|la|va)$/i, '')
    .trim();

  return {
    raw: String(raw || '').trim(),
    cleaned: s.toLowerCase(),
    latinized,
    compactRaw: s.toLowerCase().replace(/[^a-z0-9\u0B80-\u0BFF]/g, ''),
    compactLatin: latinized.replace(/[^a-z0-9]/g, '')
  };
}

export function compactAlnum(str) {
  return toThanglish(String(str || ''))
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const prev = new Array(n + 1);
  const curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

function bigramDice(a, b) {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const counts = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    counts.set(g, (counts.get(g) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const c = counts.get(g) || 0;
    if (c > 0) {
      hits += 1;
      counts.set(g, c - 1);
    }
  }
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

/**
 * Score how well query matches a single candidate string/alias (0..1).
 */
export function scoreStringMatch(queryNorm, candidateText) {
  const candRaw = String(candidateText || '').trim().toLowerCase();
  const candRawCompact = candRaw.replace(/[^a-z0-9\u0B80-\u0BFF]/g, '');
  const candCompact = compactAlnum(candidateText);
  const qRaw = queryNorm.cleaned;
  const qRawCompact = queryNorm.compactRaw;
  const qCompact = queryNorm.compactLatin;

  if (!candRawCompact && !candCompact) return 0;
  if (qRaw && candRaw === qRaw) return 1.0;
  if (qRawCompact && candRawCompact === qRawCompact) return 0.99;
  if (qCompact && candCompact === qCompact) return 0.98;

  if (!qCompact || !candCompact) return 0;
  const maxLen = Math.max(qCompact.length, candCompact.length);
  const minLen = Math.min(qCompact.length, candCompact.length);

  if (minLen >= 3 && (candCompact.startsWith(qCompact) || qCompact.startsWith(candCompact))) {
    const ratio = minLen / maxLen;
    return Math.min(0.95, 0.52 + ratio * 0.43);
  }
  if (minLen >= 4 && (candCompact.includes(qCompact) || qCompact.includes(candCompact))) {
    const ratio = minLen / maxLen;
    return Math.min(0.9, 0.48 + ratio * 0.38);
  }

  const dist = levenshtein(qCompact, candCompact);
  const editScore = Math.max(0, 1 - dist / maxLen);
  const diceScore = bigramDice(qCompact, candCompact);
  let combined = editScore * 0.65 + diceScore * 0.35;

  // Small spelling mistake boost when edit distance <= 2 on medium+ words
  if (maxLen >= 6 && dist <= 2) {
    combined = Math.max(combined, 0.78);
  } else if (maxLen >= 4 && dist === 1) {
    combined = Math.max(combined, 0.76);
  }
  return combined;
}

/**
 * Resolve direct canonical entry from APP_ALIASES if possible.
 */
export function resolveCanonicalAlias(rawQuery) {
  const norm = normalizeAppQuery(rawQuery);
  let best = null;
  let bestScore = 0;
  for (const [key, entry] of Object.entries(APP_ALIASES)) {
    for (const alias of entry.aliases) {
      const s = scoreStringMatch(norm, alias);
      if (s > bestScore) {
        bestScore = s;
        best = { key, entry, matchedAlias: alias, score: s };
      }
    }
  }
  return bestScore >= 0.74 ? best : null;
}

/**
 * Fuzzy-match a target query against APP_ALIASES, running processes, and installed Start Apps.
 * Returns { best, confident, unsure, norm }.
 */
export function fuzzyMatchApp(rawQuery, { installedApps = [], runningApps = [], mode = 'open' } = {}) {
  const norm = normalizeAppQuery(rawQuery);
  if (!norm.compactRaw && !norm.compactLatin) {
    return { best: null, confident: false, unsure: false, norm };
  }

  const candidates = [];

  for (const [key, entry] of Object.entries(APP_ALIASES)) {
    let topScore = 0;
    for (const alias of entry.aliases) {
      const s = scoreStringMatch(norm, alias);
      if (s > topScore) topScore = s;
    }
    const labelScore = scoreStringMatch(norm, entry.label);
    if (labelScore > topScore) topScore = labelScore;

    const procLow = String(entry.proc || '').toLowerCase();
    const isRunning = Boolean(procLow && runningApps.some((r) => r.toLowerCase() === procLow || r.toLowerCase().includes(procLow)));
    if (mode === 'close' && isRunning && topScore >= 0.42) {
      topScore = Math.min(1, topScore + 0.06);
    }

    candidates.push({
      source: 'alias',
      canonical: key,
      appKey: entry.appKey,
      label: entry.label,
      kind: entry.kind || 'app',
      proc: entry.proc || '',
      isRunning,
      score: topScore
    });
  }

  for (const procName of runningApps) {
    const cleanProc = String(procName || '').replace(/\.exe$/i, '').trim();
    if (!cleanProc) continue;
    const score = scoreStringMatch(norm, cleanProc);
    if (score >= 0.42) {
      candidates.push({
        source: 'running',
        canonical: cleanProc.toLowerCase(),
        appKey: cleanProc,
        label: cleanProc,
        kind: 'app',
        proc: cleanProc,
        isRunning: true,
        score: mode === 'close' ? Math.min(1, score + 0.05) : score
      });
    }
  }

  for (const app of installedApps) {
    const appName = String(app?.Name || '').trim();
    if (!appName) continue;
    const score = scoreStringMatch(norm, appName);
    if (score >= 0.42) {
      candidates.push({
        source: 'installed',
        canonical: appName.toLowerCase(),
        appKey: appName,
        label: appName,
        appId: app.AppID,
        kind: 'app',
        proc: appName.replace(/\s+/g, ''),
        isRunning: false,
        score
      });
    }
  }

  candidates.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 0.02) return b.score - a.score;
    const prio = { alias: 3, running: 2, installed: 1 };
    return (prio[b.source] || 0) - (prio[a.source] || 0);
  });

  const best = candidates[0] || null;
  if (!best || best.score < 0.44) {
    return { best: best && best.score >= 0.34 ? best : null, confident: false, unsure: Boolean(best && best.score >= 0.34), norm };
  }

  const confident = best.score >= 0.7;
  const unsure = !confident && best.score >= 0.44;
  return { best, confident, unsure, norm };
}

/**
 * Deterministic fallback intent parser for English / Tanglish / Tamil when Gemini is offline or slow.
 */
export function extractLocalTanglishIntent(rawText) {
  const input = String(rawText || '').trim();
  if (!input) return { action: 'chat', target: '', via: 'local' };

  const low = toThanglish(input)
    .replace(/மூடு(?:ங்க|ப்பா|டா)?|பண்ணுங்க/gu, ' moodu ')
    .replace(/திற(?:ங்க|க்கவும்)?|ஓபன்(?:\s*பண்ணு)?/gu, ' open ')
    .replace(/தேடு(?:ங்க)?|சர்ச்(?:\s*பண்ணு)?/gu, ' search ')
    .trim();

  // Direct close forms: "close X", "X close pannu", "X moodu", "X moodhu", "ஆன்டிகிராவிட்டி மூடு"
  let m = input.match(/^(?:please\s+|can you\s+)?(?:close|quit|exit|kill|stop)\s+(.+)$/i);
  if (m) {
    const n = normalizeAppQuery(m[1]);
    return { action: 'close', target: n.cleaned || m[1].trim(), via: 'local' };
  }

  m = input.match(/^(.+?)\s+(?:close\s*(?:pannu|panu|panna)?|moodu|moodhu|moodunga|moodhunga|off\s*pannu|மூடு(?:ங்க)?|க்ளோஸ்(?:\s*பண்ணு)?)$/iu);
  if (m) {
    const n = normalizeAppQuery(m[1]);
    return { action: 'close', target: n.cleaned || m[1].trim(), via: 'local' };
  }

  m = low.match(/^(.+?)\s+(?:close\s*(?:pannu|panu)?|moodu|moodhu|moodunga|moodhunga|off\s*pannu)$/i);
  if (m) {
    const n = normalizeAppQuery(m[1]);
    return { action: 'close', target: n.cleaned || m[1].trim(), via: 'local' };
  }

  // Direct open forms: "open X", "X open pannu", "X thira", "வாட்ஸ்அப் திற"
  m = input.match(/^(?:please\s+|can you\s+)?(?:open|launch|start)\s+(.+)$/i);
  if (m) {
    const n = normalizeAppQuery(m[1]);
    return { action: 'open', target: n.cleaned || m[1].trim(), via: 'local' };
  }

  m = input.match(/^(.+?)\s+(?:open\s*(?:pannu|panu|panna)?|start\s*pannu|thira|thiranga|திற(?:ங்க)?|ஓபன்(?:\s*பண்ணு)?)$/iu);
  if (m) {
    const n = normalizeAppQuery(m[1]);
    return { action: 'open', target: n.cleaned || m[1].trim(), via: 'local' };
  }

  m = low.match(/^(.+?)\s+(?:open\s*(?:pannu|panu)?|start\s*pannu|thira|thiranga)$/i);
  if (m) {
    const n = normalizeAppQuery(m[1]);
    return { action: 'open', target: n.cleaned || m[1].trim(), via: 'local' };
  }

  // Search forms: "search X", "X search pannu", "X thedu"
  m = input.match(/^(?:please\s+)?(?:search|google|look\s+up)\s+(?:for\s+)?(.+)$/i);
  if (m) return { action: 'search', target: m[1].trim(), via: 'local' };

  m = input.match(/^(.+?)\s+(?:search\s*(?:pannu|panu)?|thedu|thedunga|தேடு(?:ங்க)?|சர்ச்(?:\s*பண்ணு)?)$/iu);
  if (m) return { action: 'search', target: m[1].trim(), via: 'local' };

  return { action: 'chat', target: '', via: 'local' };
}

/**
 * Send heard text to Gemini first to extract { action, target } JSON (English + Tanglish + Tamil).
 * Falls back cleanly to deterministic Tanglish/Tamil parser if Gemini is unavailable or slow.
 */
export async function extractCommandIntent(rawText, settings, postGeminiFn) {
  const text = String(rawText || '').trim();
  const local = extractLocalTanglishIntent(text);
  if (!text) return local;

  if (/^(?:good\s+(?:morning|afternoon|evening|night)|hi|hello|hey|vanakkam|வணக்கம்)(?:\s+(?:sollu|சொல்லு|bro|sigma))?$/iu.test(text)) {
    return { action: 'chat', target: '', via: 'fast' };
  }

  if (
    (local.action === 'open' || local.action === 'close') &&
    local.target &&
    !/\b(?:and|then|with|in|on|for|about|saying|that)\b/i.test(text)
  ) {
    const fastAlias = resolveCanonicalAlias(local.target);
    if (fastAlias && fastAlias.score >= 0.84) {
      return { action: local.action, target: fastAlias.entry.label, via: 'alias_fast' };
    }
  }

  if (!settings?.geminiApiKey || typeof postGeminiFn !== 'function') {
    return local;
  }

  const prompt = [
    'Extract intent JSON from this English, Tanglish, or Tamil voice command.',
    'Respond ONLY with JSON: {"action":"open|close|search|chat","target":"<app name or query or empty string>"}',
    'Rules:',
    '- "open": open/launch an app or website (e.g. "open chrome", "notepad open pannu", "வாட்ஸ்அப் திற").',
    '- "close": close/quit an app (e.g. "close anti gravity", "antigravity-a close pannu", "ஆன்டிகிராவிட்டி மூடு").',
    '- "search": web/YouTube search requests (e.g. "search python", "anirudh song search pannu").',
    '- "chat": questions, greetings, system status, time, weather, calls, messages, timers, or multi-step/other tasks.',
    '- Normalize known Tamil/Tanglish app names to English target when clear: Antigravity, Chrome, Edge, VS Code, Notepad, Calculator, WhatsApp, YouTube.',
    `Command: ${JSON.stringify(text)}`
  ].join('\n');

  try {
    const res = await postGeminiFn(
      settings,
      {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 70,
          responseMimeType: 'application/json'
        }
      },
      { timeoutMs: 4500, maxAttempts: 1 }
    );
    const data = await res.json();
    const rawJson = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    const cleaned = rawJson.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    const parsed = JSON.parse(cleaned);
    const action = ['open', 'close', 'search', 'chat'].includes(String(parsed?.action || '').toLowerCase())
      ? String(parsed.action).toLowerCase()
      : 'chat';
    const target = String(parsed?.target || '').trim();
    return {
      action,
      target: action === 'chat' ? '' : target || local.target,
      via: 'gemini'
    };
  } catch {
    return local;
  }
}
