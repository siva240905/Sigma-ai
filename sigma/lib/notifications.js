const MAX_HISTORY = 40;
const DEDUP_WINDOW_MS = 60 * 1000;

const recentNotifications = [];
const dedupCache = new Map();
let notifyDispatchHandler = null;

export function setNotificationDispatcher(fn) {
  notifyDispatchHandler = typeof fn === 'function' ? fn : null;
}

export function clearNotificationsForTest() {
  recentNotifications.length = 0;
  dedupCache.clear();
}

export function hasOtpContent(text = '') {
  const s = String(text || '');
  if (!s) return false;
  const hasKeyword = /\b(?:otp|one[- ]?time(?:\s+password)?|verification\s*(?:code|pin)|passcode|security\s*code|auth(?:entication)?\s*code|pin\s*(?:is|code)|cvv|2fa)\b|ஓடிபி|குறியீடு/i.test(s);
  const hasDigits = /\b\d{4,8}\b/.test(s);
  return hasKeyword && hasDigits;
}

/**
 * Removes or masks OTP / verification numeric codes so TTS never speaks them aloud.
 */
export function redactOtpForVoice(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return '';
  let out = raw;
  // Redact explicit code values near OTP/code keywords first
  out = out.replace(
    /(\b(?:otp|code|pin|passcode|cvv|verification|ஒரு\s*முறை\s*கடவுச்சொல்|ஓடிபி)\b[^0-9]{0,20})(\d[\d\s-]{2,9}\d)/gi,
    '$1OTP மறைக்கப்பட்டது'
  );
  // If overall message looks like an OTP message, mask remaining 4-8 digit codes too
  if (hasOtpContent(raw) || /\bOTP மறைக்கப்பட்டது\b/.test(out)) {
    out = out.replace(/\b\d{4,8}\b/g, 'OTP');
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function normalizeAppName(app = '') {
  const raw = String(app || '').trim();
  if (!raw) return 'Phone';
  const low = raw.toLowerCase();
  if (low === 'com.whatsapp' || low === 'com.whatsapp.w4b' || low === 'whatsapp') return 'WhatsApp';
  if (low === 'com.instagram.android' || low === 'instagram' || low === 'insta') return 'Instagram';
  if (low === 'gmail' || low === 'com.google.android.gm') return 'Gmail';
  return raw;
}

export function formatPillNotification(app, title, text) {
  const cleanApp = normalizeAppName(app);
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
  if (cleanTitle && cleanText) return `${cleanApp} - ${cleanTitle}: ${cleanText}`;
  if (cleanTitle) return `${cleanApp} - ${cleanTitle}`;
  if (cleanText) return `${cleanApp}: ${cleanText}`;
  return `${cleanApp} notification`;
}

export function formatVoiceNotification(app, title, text) {
  const cleanApp = normalizeAppName(app);
  const cleanTitle = redactOtpForVoice(String(title || '').trim());
  const rawText = String(text || '').trim();
  const otp = hasOtpContent(`${title} ${rawText}`);
  if (otp) {
    if (cleanApp === 'Gmail') {
      return `${cleanTitle || 'மெயில்'} இருந்து OTP வந்திருக்கு bro. பாதுகாப்புக்காக நம்பர் சொல்லல.`;
    }
    return `${cleanApp}-ல ${cleanTitle || 'ஒருத்தர்'} கிட்ட இருந்து OTP மெசேஜ் வந்திருக்கு bro. நம்பர் சொல்லல.`;
  }
  const safeText = redactOtpForVoice(rawText).slice(0, 140);
  if (cleanApp === 'Gmail') {
    return safeText
      ? `முக்கியமான மெயில்: ${cleanTitle}. ${safeText}`
      : `முக்கியமான மெயில் வந்திருக்கு: ${cleanTitle}`;
  }
  if (cleanTitle && safeText) {
    return `${cleanApp}-ல ${cleanTitle} அனுப்பிருக்காங்க: ${safeText}`;
  }
  return `${cleanApp}-ல ${cleanTitle || safeText || 'புது notification வந்திருக்கு'}`;
}

function pruneDedup(now) {
  for (const [k, ts] of dedupCache.entries()) {
    if (now - ts > DEDUP_WINDOW_MS) {
      dedupCache.delete(k);
    }
  }
}

export async function receiveNotification({
  app = 'Phone',
  title = '',
  text = '',
  source = 'phone',
  important = true,
  silent = false
} = {}) {
  const cleanApp = normalizeAppName(app);
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!cleanTitle && !cleanText) {
    return { ok: false, error: 'Empty notification' };
  }

  const now = Date.now();
  pruneDedup(now);
  const dedupKey = `${cleanApp.toLowerCase()}|${cleanTitle.toLowerCase()}|${cleanText.toLowerCase()}`;
  const prevTs = dedupCache.get(dedupKey);
  if (prevTs && now - prevTs < DEDUP_WINDOW_MS) {
    return { ok: true, duplicate: true, app: cleanApp, title: cleanTitle, text: cleanText };
  }
  dedupCache.set(dedupKey, now);

  const pillText = formatPillNotification(cleanApp, cleanTitle, cleanText);
  const voiceText = formatVoiceNotification(cleanApp, cleanTitle, cleanText);
  const isOtp = hasOtpContent(`${cleanTitle} ${cleanText}`);

  const item = {
    id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
    app: cleanApp,
    title: cleanTitle,
    text: cleanText,
    pillText,
    voiceText,
    isOtp,
    important: Boolean(important),
    silent: Boolean(silent),
    source,
    receivedAt: now
  };

  recentNotifications.unshift(item);
  if (recentNotifications.length > MAX_HISTORY) {
    recentNotifications.length = MAX_HISTORY;
  }

  if (notifyDispatchHandler && !silent) {
    try {
      await notifyDispatchHandler(item);
    } catch {}
  }

  return { ok: true, duplicate: false, item };
}

export function getRecentNotifications(limit = 20) {
  return recentNotifications.slice(0, Math.max(1, Number(limit) || 20));
}

export function getNotificationSummary({ limit = 5, forVoice = true } = {}) {
  const items = recentNotifications.slice(0, Math.max(1, Number(limit) || 5));
  if (!items.length) {
    return {
      count: 0,
      items: [],
      summaryText: 'இப்போ எந்த notification-உம் வரல bro.'
    };
  }
  const lines = items.map((item, idx) => {
    const safeTitle = redactOtpForVoice(item.title);
    const safeBody = item.isOtp ? 'OTP மெசேஜ் (நம்பர் மறைக்கப்பட்டது)' : redactOtpForVoice(item.text).slice(0, 90);
    const desc = safeTitle && safeBody ? `${safeTitle}: ${safeBody}` : safeTitle || safeBody;
    return `${idx + 1}. ${item.app} - ${desc}`;
  });
  const total = recentNotifications.length;
  const header =
    total === 1
      ? 'கடைசியா 1 notification வந்திருக்கு bro:'
      : `மொத்தம் ${total} notification வந்திருக்கு bro. கடைசி ${items.length}:`;
  const summaryText = forVoice ? `${header} ${lines.join('. ')}` : `${header}\n${lines.join('\n')}`;
  return {
    count: total,
    items,
    summaryText
  };
}
