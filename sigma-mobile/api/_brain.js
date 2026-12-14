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

export function normalizeContactMatch(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function findContactInList(contacts, query) {
  const q = normalizeContactMatch(query);
  if (!q || !Array.isArray(contacts)) return null;
  const qFirst = q.split(/\s+/)[0];
  return (
    contacts.find((c) => normalizeContactMatch(c.name) === q) ||
    contacts.find((c) => {
      const cn = normalizeContactMatch(c.name);
      return cn && (cn.startsWith(q) || q.startsWith(cn));
    }) ||
    contacts.find((c) => {
      const cn = normalizeContactMatch(c.name);
      return cn && (cn.includes(q) || q.includes(cn));
    }) ||
    contacts.find((c) => normalizeContactMatch(c.name).split(/\s+/)[0] === qFirst) ||
    null
  );
}

export function mergeContactsIntoState(state, items = []) {
  const digitsOnly = (v) => String(v || '').replace(/[^\d]/g, '');
  let added = 0;
  let updated = 0;

  for (const raw of items) {
    const cleanName = String(raw?.name || '').trim();
    const cleanEmail = String(raw?.email || '').trim();
    const rawPhone = String(raw?.phone || '').trim();
    const cleanPhone = digitsOnly(rawPhone).length >= 7 ? rawPhone : '';
    if (!cleanName || (!cleanEmail && !cleanPhone)) continue;

    const targetDigits = digitsOnly(cleanPhone).slice(-10);
    const existing = state.contacts.find((c) => {
      if (c.name.toLowerCase() === cleanName.toLowerCase()) return true;
      if (cleanEmail && c.email && c.email.toLowerCase() === cleanEmail.toLowerCase()) return true;
      if (targetDigits && c.phone && digitsOnly(c.phone).slice(-10) === targetDigits) return true;
      return false;
    });

    if (existing) {
      let changed = false;
      if (cleanEmail && existing.email !== cleanEmail) {
        existing.email = cleanEmail;
        changed = true;
      }
      if (cleanPhone && existing.phone !== cleanPhone) {
        existing.phone = cleanPhone;
        changed = true;
      }
      if (changed) updated++;
    } else {
      state.contacts.push({
        id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: cleanName,
        email: cleanEmail,
        phone: cleanPhone,
        createdAt: new Date().toISOString()
      });
      added++;
    }
  }
  return { added, updated, total: added + updated, contactsCount: state.contacts.length };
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
    type: 'open_url',
    label: cleaned,
    url: `https://www.google.com/search?q=${encodeURIComponent(cleaned)}`
  };
}

function normalizeSongQuery(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/\s+(?:on\s+(?:youtube|spotify)|for me|please|on\s+(?:my\s+)?(?:phone|mobile|pc))$/gi, '')
    .trim();
  if (!cleaned || /^(?:a\s+|any\s+|some\s+|the\s+)?(?:song|songs|music|track)$/i.test(cleaned)) {
    return 'top trending hit song';
  }
  return /\b(?:song|music|audio|lyrics|track)\b/i.test(cleaned) ? cleaned : `${cleaned} song`;
}

async function lookupYouTubeVideo(rawQuery) {
  const query = normalizeSongQuery(rawQuery);
  try {
    const ytRes = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      signal: AbortSignal.timeout(7000),
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    const html = await ytRes.text();
    const match = html.match(
      /"videoRenderer":\{"videoId":"([a-zA-Z0-9_-]{11})".*?"title":\{"runs":\[\{"text":"((?:\\.|[^"\\])+)"/
    );
    if (!match) {
      return {
        type: 'open_url',
        label: `YouTube: ${query}`,
        url: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
        androidPackage: 'com.google.android.youtube'
      };
    }
    let title = match[2];
    try { title = JSON.parse(`"${title}"`); } catch {}
    return {
      type: 'play_song',
      query,
      videoId: match[1],
      title,
      url: `https://www.youtube.com/watch?v=${match[1]}`,
      androidPackage: 'com.google.android.youtube'
    };
  } catch {
    return {
      type: 'open_url',
      label: `YouTube: ${query}`,
      url: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
      androidPackage: 'com.google.android.youtube'
    };
  }
}

function splitRecipientAndMessage(rest, contacts) {
  const clean = String(rest || '').trim();
  const explicit = clean.match(/^(.+?)\s+(?:saying|that|:)\s*(.+)$/i);
  if (explicit) return { toQuery: explicit[1].trim(), message: explicit[2].trim() };

  const lower = clean.toLowerCase();
  const sorted = [...contacts].sort((a, b) => b.name.length - a.name.length);
  for (const c of sorted) {
    const cname = c.name.toLowerCase();
    if (lower === cname) return { toQuery: c.name, message: '' };
    if (lower.startsWith(`${cname} `)) return { toQuery: c.name, message: clean.slice(c.name.length).trim() };
    const first = cname.split(/\s+/)[0];
    if (first && lower.startsWith(`${first} `)) return { toQuery: first, message: clean.slice(first.length).trim() };
  }
  const parts = clean.split(/\s+/);
  return { toQuery: parts[0] || clean, message: parts.slice(1).join(' ') };
}

function resolvePhoneContact(contacts, rawQuery) {
  const clean = String(rawQuery || '')
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague|buddy)\s+(?=\S)/i, '')
    .trim();
  const contact = findContactInList(contacts, clean);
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
  return { seconds: Math.round(num * mult), label: (m[3] || 'Sigma Timer').trim() };
}

async function callGeminiShared(message, state, geminiApiKey, { isMobile }) {
  if (!geminiApiKey) return null;
  const userName = state.profile?.name || 'Sivakumar';
  const contactsHint = state.contacts.slice(0, 15).map((c) => `${c.name}${c.phone ? `[${c.phone}]` : ''}`).join('; ');
  const tasksHint = state.tasks.filter((t) => !t.done).slice(0, 6).map((t) => t.title).join('; ');
  const notesHint = state.notes.slice(0, 6).map((n) => n.text).join('; ');
  const sys = [
    `You are Sigma, a single shared Jarvis-style AI brain synced across ${userName}'s Windows PC and mobile phone.`,
    state.profile?.summaryText ? `User personal profile & preferences: ${state.profile.summaryText}` : '',
    state.profile?.learningPreferences?.studySequence
      ? `For study, coding, or placement questions, use "${state.profile.learningPreferences.studySequence}" in simple English (with an easy Thanglish meaning if helpful).`
      : '',
    `Active surface: ${isMobile ? 'Mobile Phone' : 'Windows PC'}.`,
    `Pending tasks: ${tasksHint || 'none'}. Notes: ${notesHint || 'none'}. Contacts sample: ${contactsHint || 'none'}.`,
    `Respond in JSON only: {"reply": string, "action": null | {"type": "open_app"|"open_url"|"play_song"|"web_search"|"maps_search"|"call_phone"|"send_sms"|"send_whatsapp"|"add_note"|"add_task"|"set_timer"|"pc_command", "value": string}}.`
  ].filter(Boolean).join('\n');

  const contents = [
    ...state.memory.slice(-10).map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
    { role: 'user', parts: [{ text: message }] }
  ];

  const payload = {
    systemInstruction: { parts: [{ text: sys }] },
    contents,
    generationConfig: { temperature: 0.6, responseMimeType: 'application/json' }
  };

  let lastStatus = 0;
  let lastMsg = '';
  for (const model of FALLBACK_MODELS) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }
    );
    if (res.ok) {
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      const parsed = JSON.parse(rawText);
      state.memory = [...state.memory, { role: 'user', text: message }, { role: 'model', text: parsed.reply || '' }].slice(-16);
      return parsed;
    }
    lastStatus = res.status;
    lastMsg = await res.text().catch(() => '');
    if (![404, 429, 500, 502, 503, 504].includes(res.status)) break;
  }
  throw new Error(`Gemini error (${lastStatus}): ${lastMsg.slice(0, 100)}`);
}

export async function processCommonBrain(rawInput, state, { source = 'phone', mode = 'phone', geminiApiKey = '' } = {}) {
  let input = String(rawInput || '').trim();
  const userName = state.profile?.name || 'Sivakumar';
  if (!input) return { reply: `Ready when you are, ${userName}.`, stateDirty: false };

  input = input.replace(/^(?:hey\s+|ok\s+|hi\s+)?sigma[,:\s]+(?=\S)/i, '').trim();
  const lower = input.toLowerCase().replace(/[.!?]+$/, '').trim();
  const isPhone = source === 'phone';
  const explicitPc = /\b(?:on|in)\s+(?:my\s+|the\s+)?(?:pc|laptop|computer|desktop|windows)\b|\b(lock pc|top ram|system status|shutdown sigma|cmd )\b/i.test(input);
  const targetPcFromMobile = isPhone && (mode === 'pc' || explicitPc);

  if (/^(?:who am i|tell me about myself|my profile|about me)$/i.test(lower)) {
    const p = state.profile;
    return {
      reply: p?.name
        ? `You're ${p.name}, ${p.degree} at ${p.college} (CGPA ${p.cgpa}). From ${p.hometown}, focused on placements first and ${p.longTermGoal} long term.`
        : `No profile synced yet, ${userName}.`,
      stateDirty: false
    };
  }

  if (/^(?:my projects?|what are my projects|list my projects?)$/i.test(lower)) {
    const p = state.profile;
    return {
      reply: p?.projects?.length ? `Your projects: ${p.projects.slice(0, 6).join('; ')}.` : 'No projects listed in shared profile yet.',
      stateDirty: false
    };
  }

  if (/^(?:my startup|tell me about tricore|tricore|my events?)$/i.test(lower)) {
    const p = state.profile;
    return {
      reply: p?.startupAndEvents?.startup
        ? `${p.startupAndEvents.startup}. Events: ${(p.startupAndEvents.events || []).join('; ')}.`
        : 'No startup details saved yet.',
      stateDirty: false
    };
  }

  if (/^(?:leetcode\s+daily|daily\s+challenge|leetcode\s+challenge|today'?s?\s+leetcode)$/i.test(lower)) {
    try {
      const lcRes = await fetch('https://leetcode.com/graphql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Referer: 'https://leetcode.com' },
        body: JSON.stringify({
          query: 'query { activeDailyCodingChallengeQuestion { date link question { questionFrontendId title difficulty acRate topicTags { name } } } }'
        })
      });
      const lc = await lcRes.json();
      const d = lc?.data?.activeDailyCodingChallengeQuestion;
      if (d?.question) {
        const q = d.question;
        const url = `https://leetcode.com${d.link}`;
        const tags = (q.topicTags || []).map((t) => t.name).join(', ');
        return {
          reply: `LeetCode Daily (${d.date}): #${q.questionFrontendId} "${q.title}" [${q.difficulty} • ${Math.round(q.acRate)}% • ${tags}]`,
          phoneAction: { type: 'open_url', label: `LeetCode #${q.questionFrontendId}`, url },
          stateDirty: false
        };
      }
    } catch {}
  }

  if (
    (/\b(e-?mails?|inbox|mails?|gmail)\b/.test(lower) || /\b(unread|unseen|incoming)\s+messages?\b/.test(lower)) &&
    !/\b(send|write|compose|draft|forward)\b/.test(lower) &&
    /\b(unread|unseen|summarize|summary|important|read|check|show|list|get|open|fetch|view|incoming|new|latest|recent|any)\b/.test(lower)
  ) {
    const isUnread = /\b(unread|unseen)\b/.test(lower);
    const isImportant = /\b(summarize|summary|important|priority)\b/.test(lower);
    const url = isUnread
      ? 'https://mail.google.com/mail/u/0/#search/is%3Aunread'
      : isImportant
        ? 'https://mail.google.com/mail/u/0/#search/is%3Aimportant+OR+is%3Aunread'
        : 'https://mail.google.com/mail/u/0/#inbox';
    return {
      reply: `Opening ${isUnread ? 'unread Gmail messages' : isImportant ? 'important Gmail messages' : 'your Gmail inbox'} on your phone.`,
      phoneAction: { type: 'open_url', label: 'Gmail Inbox', url, androidPackage: 'com.google.android.gm' },
      stateDirty: false
    };
  }

  if (/\b(what('?s| is) the time|what time is it|current time|time now)\b/.test(lower)) {
    return { reply: `It is currently ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, ${userName}.`, stateDirty: false };
  }

  if (/\b(what('?s| is) (the |today'?s )?date|today'?s date)\b/.test(lower)) {
    return {
      reply: `Today is ${new Date().toLocaleDateString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}, ${userName}.`,
      stateDirty: false
    };
  }

  if (targetPcFromMobile) {
    if (/^(?:system status|diagnostics|health|telemetry|top ram)$/i.test(lower) && state.pcStatus?.summary) {
      return {
        reply: `Latest PC status (${state.pcStatus.updatedAt ? new Date(state.pcStatus.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'cached'}): ${state.pcStatus.summary}`,
        stateDirty: false
      };
    }
    state.pendingPcActions.push({
      id: `pc-${Date.now()}`,
      input: input.replace(/\s+(?:on|in)\s+(?:my\s+|the\s+)?(?:pc|laptop|computer|desktop)$/i, '').trim(),
      createdAt: new Date().toISOString()
    });
    state.pendingPcActions = state.pendingPcActions.slice(-20);
    return {
      reply: `Sent to shared PC queue: "${input}". Your PC Sigma will execute it automatically.`,
      action: 'pc_queued',
      pcQueued: true,
      stateDirty: true
    };
  }

  const noteMatch = input.match(/^(?:take a |add |save )?(?:note|remember)(?:\s+that)?[:\s]+(.+)$/i);
  if (noteMatch) {
    const item = { id: `n-${Date.now()}`, text: noteMatch[1].trim(), createdAt: new Date().toISOString() };
    state.notes.unshift(item);
    state.notes = state.notes.slice(0, 60);
    return { reply: `Saved note to shared brain: "${item.text}".`, action: 'add_note', stateDirty: true };
  }

  const taskMatch = input.match(/^(?:add |create )?(?:task|todo|to-do|reminder)[:\s]+(.+)$/i);
  if (taskMatch) {
    const item = { id: `t-${Date.now()}`, title: taskMatch[1].trim(), done: false, createdAt: new Date().toISOString() };
    state.tasks.unshift(item);
    state.tasks = state.tasks.slice(0, 60);
    return { reply: `Added task "${item.title}" to shared brain.`, action: 'add_task', stateDirty: true };
  }

  if (/\b(briefing|summary|daily summary|status)\b/.test(lower)) {
    const openTasks = state.tasks.filter((t) => !t.done).length;
    const pcInfo = state.pcStatus?.summary ? ` PC: ${state.pcStatus.summary}.` : '';
    return {
      reply: `Shared Brain synced, ${userName}: ${state.contacts.length} contacts, ${openTasks} pending tasks, ${state.notes.length} notes.${pcInfo}`,
      stateDirty: false
    };
  }

  const timer = parseTimerCommand(input);
  if (timer) {
    return {
      reply: `Timer set for ${timer.seconds >= 60 ? `${Math.round((timer.seconds / 60) * 10) / 10} minute(s)` : `${timer.seconds} second(s)`} (${timer.label}).`,
      timer,
      stateDirty: false
    };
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
      mergeContactsIntoState(state, [{ name, email, phone }]);
      return { reply: `Saved contact ${name} to shared brain, ${userName}.`, action: 'add_contact', stateDirty: true };
    }
  }

  if (/\b(list|show)\s+(my\s+)?contacts\b/.test(lower)) {
    if (!state.contacts.length) return { reply: 'No contacts in shared brain yet.', stateDirty: false };
    const sample = state.contacts.slice(0, 12).map((c) => c.name).join(', ');
    return { reply: `Shared brain has ${state.contacts.length} contacts (e.g. ${sample}${state.contacts.length > 12 ? ', ...' : ''}).`, stateDirty: false };
  }

  if (/\b(ring|find)\s+(my\s+)?(phone|mobile)\b/.test(lower) && !isPhone) {
    state.pendingPhoneActions.push({ id: `ph-${Date.now()}`, type: 'ring', label: 'Find Phone' });
    return { reply: `Sent ring signal to your phone via shared brain, ${userName}.`, action: 'phone_ring', stateDirty: true };
  }

  const callMatch = input.match(/^(?:please\s+|can you\s+)?(?:call|dial|phone call)\s+(?:to\s+)?(.+?)(?:\s+on\s+(?:my\s+)?phone)?$/i);
  if (callMatch) {
    const r = resolvePhoneContact(state.contacts, callMatch[1]);
    if (!r.phone) return { reply: `No phone number saved for "${r.query}".`, stateDirty: false };
    const phoneAction = { type: 'call', name: r.name, phone: r.phone };
    if (!isPhone) {
      state.pendingPhoneActions.push({ id: `ph-${Date.now()}`, ...phoneAction });
      return { reply: `Queued call to ${r.name} (${r.phone}) for your phone, ${userName}.`, phoneAction, stateDirty: true };
    }
    return { reply: `Dialing ${r.name} (${r.phone}), ${userName}.`, phoneAction, stateDirty: false };
  }

  const smsMatch = input.match(/^(?:please\s+|can you\s+)?(?:send\s+(?:an?\s+)?sms|sms|text)\s+(?:to\s+)?(.+)$/i);
  if (smsMatch) {
    const rest = smsMatch[1].trim().replace(/[.!?]+$/, '').replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague)\s+(?=\S)/i, '');
    const { toQuery, message } = splitRecipientAndMessage(rest, state.contacts);
    const r = resolvePhoneContact(state.contacts, toQuery);
    if (!r.phone) return { reply: `No phone number saved for "${r.query}".`, stateDirty: false };
    const phoneAction = { type: 'sms', name: r.name, phone: r.phone, message };
    if (!isPhone) {
      state.pendingPhoneActions.push({ id: `ph-${Date.now()}`, ...phoneAction });
      return { reply: `Queued SMS to ${r.name} for your phone, ${userName}.`, phoneAction, stateDirty: true };
    }
    return { reply: `Opening SMS to ${r.name}, ${userName}.`, phoneAction, stateDirty: false };
  }

  const waMatch = input.match(/^(?:please\s+|can you\s+)?(?:send\s+(?:a\s+)?)?whatsapp(?:\s+message)?\s+(?:to\s+)?(.+)$/i);
  if (waMatch) {
    const rest = waMatch[1].trim().replace(/[.!?]+$/, '').replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague)\s+(?=\S)/i, '');
    const { toQuery, message } = splitRecipientAndMessage(rest, state.contacts);
    const r = resolvePhoneContact(state.contacts, toQuery);
    const digits = r.phone.replace(/[^\d]/g, '');
    const url = digits.length >= 7 ? `https://wa.me/${digits}${message ? `?text=${encodeURIComponent(message)}` : ''}` : 'https://wa.me/';
    return {
      reply: `Opening WhatsApp${digits.length >= 7 ? ` for ${r.name}` : ''}, ${userName}.`,
      phoneAction: { type: 'open_url', label: `WhatsApp${digits.length >= 7 ? ` ${r.name}` : ''}`, url, androidPackage: 'com.whatsapp' },
      stateDirty: false
    };
  }

  const spotifyMatch = input.match(/^(?:please\s+)?play\s+(.+?)\s+on\s+spotify$/i);
  if (spotifyMatch) {
    const q = normalizeSongQuery(spotifyMatch[1]);
    return {
      reply: `Opening "${q}" on Spotify, ${userName}.`,
      phoneAction: { type: 'open_url', label: `Spotify: ${q}`, url: `https://open.spotify.com/search/${encodeURIComponent(q)}`, androidPackage: 'com.spotify.music' },
      stateDirty: false
    };
  }

  if (/^(?:stop|pause|close)\s+(?:the\s+)?(?:song|music|player|playback)$/i.test(lower)) {
    return { reply: `Stopped playback, ${userName}.`, phoneAction: { type: 'stop_song' }, stateDirty: false };
  }

  const ytMatch = input.match(/^(?:please\s+|can you\s+)?(?:search youtube for|youtube|play)\s+(.+)$/i);
  if (ytMatch) {
    if (/^(?:search youtube for|youtube)/i.test(input)) {
      const q = ytMatch[1].trim().replace(/\s+on\s+youtube$/i, '').trim();
      return {
        reply: `Searching YouTube for "${q}".`,
        phoneAction: { type: 'open_url', label: `YouTube: ${q}`, url: `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, androidPackage: 'com.google.android.youtube' },
        stateDirty: false
      };
    }
    const track = await lookupYouTubeVideo(ytMatch[1]);
    return {
      reply: track.videoId ? `Playing "${track.title}".` : `Opening YouTube for "${track.label}".`,
      phoneAction: track,
      stateDirty: false
    };
  }

  const openMatch = input.match(/^(?:please\s+|can you\s+)?(?:open|launch|start)\s+(.+)$/i);
  if (openMatch) {
    const target = resolveMobileTarget(openMatch[1]);
    if (target) return { reply: `Opening ${target.label}, ${userName}.`, phoneAction: target, stateDirty: false };
  }

  if (geminiApiKey) {
    try {
      const ai = await callGeminiShared(input, state, geminiApiKey, { isMobile: isPhone });
      if (ai?.reply) {
        let phoneAction = null;
        let timerOut = null;
        const a = ai.action;
        if (a?.type === 'open_app') phoneAction = resolveMobileTarget(a.value);
        else if (a?.type === 'play_song' && a.value) phoneAction = await lookupYouTubeVideo(a.value);
        else if (a?.type === 'open_url' && a.value) phoneAction = { type: 'open_url', label: a.value, url: a.value };
        else if (a?.type === 'web_search' && a.value) phoneAction = { type: 'open_url', label: a.value, url: `https://www.google.com/search?q=${encodeURIComponent(a.value)}` };
        else if (a?.type === 'maps_search' && a.value) phoneAction = { type: 'open_url', label: a.value, url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(a.value)}`, androidPackage: 'com.google.android.apps.maps' };
        else if (a?.type === 'call_phone' && a.value) {
          const r = resolvePhoneContact(state.contacts, a.value);
          if (r.phone) phoneAction = { type: 'call', name: r.name, phone: r.phone };
        } else if (a?.type === 'send_sms' && a.value) {
          const [who, ...msg] = String(a.value).split('|');
          const r = resolvePhoneContact(state.contacts, who);
          if (r.phone) phoneAction = { type: 'sms', name: r.name, phone: r.phone, message: msg.join('|') };
        } else if (a?.type === 'send_whatsapp' && a.value) {
          const [who, ...msg] = String(a.value).split('|');
          const r = resolvePhoneContact(state.contacts, who);
          const digits = r.phone.replace(/[^\d]/g, '');
          if (digits.length >= 7) phoneAction = { type: 'open_url', label: `WhatsApp ${r.name}`, url: `https://wa.me/${digits}?text=${encodeURIComponent(msg.join('|'))}`, androidPackage: 'com.whatsapp' };
        } else if (a?.type === 'add_note' && a.value) state.notes.unshift({ id: `n-${Date.now()}`, text: a.value, createdAt: new Date().toISOString() });
        else if (a?.type === 'add_task' && a.value) state.tasks.unshift({ id: `t-${Date.now()}`, title: a.value, done: false });
        else if (a?.type === 'set_timer' && a.value) {
          const [sec, ...lbl] = String(a.value).split('|');
          if (Number(sec) > 0) timerOut = { seconds: Number(sec), label: lbl.join('|') || 'Timer' };
        } else if (a?.type === 'pc_command' && a.value) {
          state.pendingPcActions.push({ id: `pc-${Date.now()}`, input: a.value, createdAt: new Date().toISOString() });
        }
        return { reply: ai.reply, phoneAction, timer: timerOut, stateDirty: true };
      }
    } catch (err) {
      return { reply: `Shared AI error (${err.message}).`, stateDirty: false };
    }
  }

  return {
    reply: `Shared Brain received "${input}", ${userName}. Add GEMINI_API_KEY in Vercel or SETUP for full AI responses.`,
    stateDirty: false
  };
}
