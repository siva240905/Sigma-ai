import fs from 'node:fs';
import path from 'node:path';
import { getSettings } from './storage.js';
import { processAssistantInput, transcribeAudioWithGemini } from './actions.js';

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const MAX_MESSAGE_AGE_SEC = 120; // Skip messages older than 2 minutes when Sigma was offline
const POLL_TIMEOUT_SEC = 25;
const MAX_VOICE_BYTES = 15 * 1024 * 1024;

let running = false;
let pollAbort = null;
let pollGen = 0;
let nextOffset = 0;
let activityHandler = null;
let desktopControlHandler = null;
let shutdownHandler = null;
let botState = {
  running: false,
  botUsername: '',
  lastError: '',
  lastMessageAt: 0,
  lastAction: '',
  skippedStaleCount: 0,
  ignoredUnauthorizedCount: 0
};

export function setTelegramActivityHandler(fn) {
  activityHandler = typeof fn === 'function' ? fn : null;
}

export function setTelegramDesktopControl(fn) {
  desktopControlHandler = typeof fn === 'function' ? fn : null;
}

export function setTelegramShutdownHandler(fn) {
  shutdownHandler = typeof fn === 'function' ? fn : null;
}

export function parseTelegramDesktopControlPhrase(text = '') {
  const clean = String(text || '').trim().replace(/[.!?]+$/, '').trim();
  if (!clean) return null;
  if (
    /^(?:(?:hi|hey|hello|ok|okay|ஹாய்|ஏய்)\s+)?(?:sigma|சிக்மா)\s*(?:activate(?:\s+pannu)?|wake(?:\s+up)?|start|on\s+pannu|ஆக்டிவேட்(?:\s+பண்ணு)?)$/iu.test(
      clean
    ) ||
    /^(?:activate|wake(?:\s+up)?)\s+(?:sigma|சிக்மா)$/iu.test(clean)
  ) {
    return 'activate';
  }
  if (
    /^(?:(?:hi|hey|hello|ok|okay|ஹாய்|ஏய்)\s+)?(?:sigma|சிக்மா)\s*(?:deactivate|sleep|stop\s+listening|off\s+pannu|போதும்)$/iu.test(
      clean
    )
  ) {
    return 'deactivate';
  }
  return null;
}

export function parseAllowedUserIds(raw = '') {
  return new Set(
    String(raw || '')
      .split(/[,\s;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export function isAuthorizedTelegramUser(userId, allowedRaw) {
  const id = String(userId ?? '').trim();
  if (!id) return false;
  const allowed = parseAllowedUserIds(allowedRaw);
  return allowed.size > 0 && allowed.has(id);
}

export function isStaleTelegramMessage(msgDateSec, nowMs = Date.now(), maxAgeSec = MAX_MESSAGE_AGE_SEC) {
  const ts = Number(msgDateSec || 0);
  if (!Number.isFinite(ts) || ts <= 0) return true;
  const ageSec = Math.floor(nowMs / 1000) - ts;
  return ageSec > maxAgeSec;
}

function cleanTtsText(raw = '') {
  return String(raw || '')
    .replace(/https?:\/\/\S+/gi, 'link')
    .replace(/[*_`#<>✅❌🎙️]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 360);
}

function splitTtsChunks(text, maxLen = 175) {
  const clean = cleanTtsText(text);
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const out = [];
  let rest = clean;
  while (rest.length > 0) {
    if (rest.length <= maxLen) {
      out.push(rest);
      break;
    }
    let cut = rest.lastIndexOf('. ', maxLen);
    if (cut < 40) cut = rest.lastIndexOf(', ', maxLen);
    if (cut < 40) cut = rest.lastIndexOf(' ', maxLen);
    if (cut < 20) cut = maxLen;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  return out.filter(Boolean);
}

export async function synthesizeTamilVoiceMp3(text, fetchImpl = fetch) {
  const chunks = splitTtsChunks(text, 175);
  if (!chunks.length) return null;
  const parts = [];
  for (const chunk of chunks.slice(0, 3)) {
    try {
      const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=ta&client=tw-ob`;
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(7000)
      });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 0) parts.push(buf);
    } catch {}
  }
  return parts.length ? Buffer.concat(parts) : null;
}

export function translateErrorToTamil(err) {
  const msg = String(err?.message || err || '').trim();
  if (err?.code === 'MISSING_GEMINI_KEY' || /gemini.*key.*missing|api key/i.test(msg)) {
    return 'Gemini API key இல்ல bro. Settings-ல key போடுங்க.';
  }
  if (/timeout|aborted|etimedout|econnreset|fetch failed/i.test(msg)) {
    return 'Internet அல்லது API timeout ஆகிருச்சு bro, கொஞ்சம் கழிச்சு try பண்ணுங்க.';
  }
  if (/file is too big|max.*size/i.test(msg)) {
    return 'Audio file ரொம்ப பெருசா இருக்கு bro (15MB கீழ அனுப்புங்க).';
  }
  if (/429|quota|rate limit/i.test(msg)) {
    return 'Gemini quota இப்போ full-ஆ இருக்கு bro, ஒரு நிமிஷம் கழிச்சு சொல்லுங்க.';
  }
  return msg ? `வேலை செய்ய முடியல bro (${msg.slice(0, 120)})` : 'ஏதோ error ஆகிருச்சு bro.';
}

export function formatTelegramReply({ reply = '', transcript = '', isError = false } = {}) {
  const cleanReply = String(reply || '').replace(/\s+/g, ' ').trim();
  if (isError) {
    const errBody = cleanReply || 'ஏதோ error ஆகிருச்சு bro.';
    const textReply = transcript ? `🎙 "${transcript}"\n❌ ${errBody}` : `❌ ${errBody}`;
    return { textReply, voiceReply: cleanTtsText(errBody) };
  }
  const doneLine = cleanReply || 'Done.';
  const textReply = transcript ? `🎙 "${transcript}"\n${doneLine}` : doneLine;
  return {
    textReply,
    voiceReply: cleanTtsText(doneLine)
  };
}

async function tgJsonCall(token, method, bodyObj, { fetchImpl = fetch, timeoutMs = 15000, signal } = {}) {
  const url = `${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/${method}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyObj || {}),
    signal: signal || AbortSignal.timeout(timeoutMs)
  });
  const data = await res.json();
  if (!res.ok || !data?.ok) {
    throw new Error(data?.description || `Telegram HTTP ${res.status}`);
  }
  return data.result;
}

export async function sendTelegramResponse({
  token,
  chatId,
  text,
  voiceText,
  replyToMessageId,
  fetchImpl = fetch
}) {
  if (!token || !chatId) return { ok: false, error: 'Missing token or chatId' };
  const msgPayload = {
    chat_id: chatId,
    text: String(text || 'Done.').slice(0, 4000)
  };
  if (replyToMessageId) msgPayload.reply_to_message_id = replyToMessageId;

  await tgJsonCall(token, 'sendMessage', msgPayload, { fetchImpl, timeoutMs: 12000 });

  const mp3Buf = await synthesizeTamilVoiceMp3(voiceText || text, fetchImpl);
  if (mp3Buf && mp3Buf.length > 0) {
    try {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      if (replyToMessageId) form.append('reply_to_message_id', String(replyToMessageId));
      form.append('voice', new Blob([mp3Buf], { type: 'audio/mpeg' }), 'sigma_reply.mp3');
      const vRes = await fetchImpl(`${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/sendVoice`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(15000)
      });
      if (!vRes.ok) {
        const txt = await vRes.text().catch(() => '');
        console.log(`[SIGMA TG] sendVoice HTTP ${vRes.status}: ${txt.slice(0, 140)}`);
      }
    } catch (err) {
      console.log(`[SIGMA TG] sendVoice failed (text sent): ${err.message}`);
    }
  }
  return { ok: true, hasVoice: Boolean(mp3Buf && mp3Buf.length > 0) };
}

async function downloadTelegramAudio({ token, fileId, fetchImpl = fetch }) {
  const fileInfo = await tgJsonCall(token, 'getFile', { file_id: fileId }, { fetchImpl, timeoutMs: 10000 });
  if (!fileInfo?.file_path) throw new Error('Telegram file_path missing');
  if (fileInfo.file_size && Number(fileInfo.file_size) > MAX_VOICE_BYTES) {
    throw new Error('File exceeds 15MB max size');
  }
  const fileUrl = `${TELEGRAM_API_BASE}/file/bot${encodeURIComponent(token)}/${fileInfo.file_path}`;
  const res = await fetchImpl(fileUrl, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Audio download HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function handleTelegramUpdate(update, deps = {}) {
  const settings = deps.settings || getSettings();
  const token = String(settings.telegramBotToken || '').trim();
  const allowedRaw = String(settings.telegramUserId || '').trim();
  const fetchImpl = deps.fetchImpl || fetch;
  const transcribeFn = deps.transcribeAudio || transcribeAudioWithGemini;
  const execFn = deps.executeCommand || processAssistantInput;
  const nowMs = deps.nowMs ?? Date.now();

  const msg = update?.message || update?.edited_message;
  if (!msg) return { handled: false, reason: 'no_message' };

  const fromId = msg.from?.id;
  const chatId = msg.chat?.id;
  if (!isAuthorizedTelegramUser(fromId, allowedRaw)) {
    botState.ignoredUnauthorizedCount += 1;
    return { handled: false, reason: 'unauthorized_ignored', fromId };
  }

  if (isStaleTelegramMessage(msg.date, nowMs, MAX_MESSAGE_AGE_SEC)) {
    botState.skippedStaleCount += 1;
    const age = Math.floor(nowMs / 1000) - Number(msg.date || 0);
    console.log(`[SIGMA TG] skipped stale message (${age}s old)`);
    return { handled: false, reason: 'stale_skipped', ageSec: age };
  }

  let commandText = '';
  let transcript = '';

  try {
    const audioObj = msg.voice || msg.audio;
    if (audioObj?.file_id) {
      tgJsonCall(token, 'sendChatAction', { chat_id: chatId, action: 'record_voice' }, { fetchImpl, timeoutMs: 4000 }).catch(() => {});
      const audioBuf = await downloadTelegramAudio({ token, fileId: audioObj.file_id, fetchImpl });
      const mimeType = audioObj.mime_type || 'audio/ogg';
      transcript = String(await transcribeFn(audioBuf.toString('base64'), mimeType) || '').trim();
      if (!transcript) {
        const emptyErr = formatTelegramReply({
          reply: 'உங்க voice note சத்தம் தெளிவா கேட்கல bro, மறுபடியும் சொல்லுங்க.',
          isError: true
        });
        await sendTelegramResponse({
          token,
          chatId,
          text: emptyErr.textReply,
          voiceText: emptyErr.voiceReply,
          replyToMessageId: msg.message_id,
          fetchImpl
        });
        return { handled: true, error: 'empty_transcript' };
      }
      commandText = transcript;
    } else if (typeof msg.text === 'string' && msg.text.trim()) {
      commandText = msg.text.trim();
    } else {
      return { handled: false, reason: 'unsupported_message_type' };
    }

    if (/^\/start(?:\s|$)/i.test(commandText)) {
      const hi = formatTelegramReply({
        reply: 'Sigma Telegram Bot ready bro! "Hi Sigma Activate" சொல்லுங்க அல்லது command அனுப்புங்க.'
      });
      await sendTelegramResponse({
        token,
        chatId,
        text: hi.textReply,
        voiceText: hi.voiceReply,
        replyToMessageId: msg.message_id,
        fetchImpl
      });
      return { handled: true, action: 'start' };
    }

    const desktopAction = parseTelegramDesktopControlPhrase(commandText);
    if (desktopAction) {
      const controlFn = deps.onDesktopControl || desktopControlHandler;
      if (controlFn) {
        await controlFn(desktopAction);
      }
      const replyText =
        desktopAction === 'activate'
          ? 'Laptop-ல Sigma Pill activate பண்ணிட்டேன், இப்போ கேக்குது.'
          : 'Laptop-ல Sigma Pill listening நிறுத்திட்டேன்.';
      const formattedCtrl = formatTelegramReply({ reply: replyText, transcript, isError: false });
      botState.lastMessageAt = Date.now();
      botState.lastAction = `telegram_${desktopAction}`;
      botState.lastError = '';
      await sendTelegramResponse({
        token,
        chatId,
        text: formattedCtrl.textReply,
        voiceText: formattedCtrl.voiceReply,
        replyToMessageId: msg.message_id,
        fetchImpl
      });
      return {
        handled: true,
        transcript,
        action: `telegram_${desktopAction}`,
        reply: formattedCtrl.textReply
      };
    }

    tgJsonCall(token, 'sendChatAction', { chat_id: chatId, action: 'typing' }, { fetchImpl, timeoutMs: 4000 }).catch(() => {});
    if (activityHandler) {
      try { activityHandler({ phase: 'thinking', input: commandText }); } catch {}
    }

    const result = await execFn(commandText, {
      source: 'telegram',
      fromId: String(fromId || ''),
      chatId: String(chatId || ''),
      replyToMessageId: msg.message_id
    });
    const rawReply = result?.shutdownSigma
      ? 'Sigma server நிறுத்திட்டேன். மறுபடியும் வேணும்னா Laptop Tray-ல Start பண்ணுங்க.'
      : String(result?.reply || '').trim() || `${commandText} செஞ்சிட்டேன்.`;
    const formatted = formatTelegramReply({ reply: rawReply, transcript, isError: false });

    botState.lastMessageAt = Date.now();
    botState.lastAction = result?.action || commandText.slice(0, 40);
    botState.lastError = '';

    await sendTelegramResponse({
      token,
      chatId,
      text: formatted.textReply,
      voiceText: formatted.voiceReply,
      replyToMessageId: msg.message_id,
      fetchImpl
    });

    if (activityHandler) {
      try { activityHandler({ phase: 'done', input: commandText, reply: formatted.voiceReply }); } catch {}
    }
    if (result?.shutdownSigma) {
      const stopFn = deps.onShutdown || shutdownHandler;
      if (stopFn) {
        setTimeout(() => {
          try { stopFn(); } catch {}
        }, 400);
      }
    }
    return {
      handled: true,
      transcript,
      action: result?.action || 'executed',
      shutdownSigma: Boolean(result?.shutdownSigma),
      reply: formatted.textReply
    };
  } catch (err) {
    const tamilErr = translateErrorToTamil(err);
    botState.lastError = tamilErr;
    const formattedErr = formatTelegramReply({ reply: tamilErr, transcript, isError: true });
    try {
      await sendTelegramResponse({
        token,
        chatId,
        text: formattedErr.textReply,
        voiceText: formattedErr.voiceReply,
        replyToMessageId: msg.message_id,
        fetchImpl
      });
    } catch {}
    return { handled: true, error: tamilErr };
  }
}

async function runPollLoop(myGen) {
  let backoffMs = 2000;
  while (running && myGen === pollGen) {
    const s = getSettings();
    const token = String(s.telegramBotToken || '').trim();
    if (!s.telegramBotEnabled || !token) break;

    pollAbort = new AbortController();
    try {
      const updates = await tgJsonCall(
        token,
        'getUpdates',
        {
          offset: nextOffset,
          timeout: POLL_TIMEOUT_SEC,
          allowed_updates: ['message']
        },
        { timeoutMs: (POLL_TIMEOUT_SEC + 10) * 1000, signal: pollAbort.signal }
      );
      backoffMs = 2000;
      botState.lastError = '';
      if (Array.isArray(updates) && updates.length > 0) {
        for (const upd of updates) {
          if (typeof upd?.update_id === 'number' && upd.update_id >= nextOffset) {
            nextOffset = upd.update_id + 1;
          }
          await handleTelegramUpdate(upd);
        }
      }
    } catch (err) {
      if (!running || myGen !== pollGen || err?.name === 'AbortError') break;
      const msg = String(err?.message || err);
      botState.lastError = msg;
      console.log(`[SIGMA TG] poll retry in ${Math.round(backoffMs / 1000)}s: ${msg}`);
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(15000, backoffMs * 2);
    } finally {
      pollAbort = null;
    }
  }
  if (myGen === pollGen) {
    running = false;
    botState.running = false;
  }
}

export async function startTelegramBotLoop() {
  stopTelegramBotLoop();
  const s = getSettings();
  const token = String(s.telegramBotToken || '').trim();
  if (!s.telegramBotEnabled || !token || !String(s.telegramUserId || '').trim()) {
    botState.running = false;
    botState.botUsername = '';
    return { started: false };
  }

  pollGen += 1;
  const myGen = pollGen;
  running = true;
  botState.running = true;
  botState.lastError = '';

  try {
    const me = await tgJsonCall(token, 'getMe', {}, { timeoutMs: 7000 });
    botState.botUsername = me?.username ? `@${me.username}` : '';
  } catch (err) {
    botState.lastError = String(err?.message || err);
  }

  runPollLoop(myGen).catch(() => {});
  console.log(`[SIGMA TG] long-polling started ${botState.botUsername || '(connecting...)'}`);
  return { started: true, botUsername: botState.botUsername };
}

export function stopTelegramBotLoop() {
  running = false;
  pollGen += 1;
  botState.running = false;
  if (pollAbort) {
    try { pollAbort.abort(); } catch {}
    pollAbort = null;
  }
}

export function getTelegramBotStatus() {
  const s = getSettings();
  return {
    enabled: Boolean(s.telegramBotEnabled),
    hasToken: Boolean(String(s.telegramBotToken || '').trim()),
    userId: String(s.telegramUserId || '').trim(),
    ...botState
  };
}

export async function sendTelegramTestMessage() {
  const s = getSettings();
  const token = String(s.telegramBotToken || '').trim();
  const userIds = [...parseAllowedUserIds(s.telegramUserId)];
  if (!token) return { ok: false, error: 'Telegram Bot Token enter பண்ணுங்க bro.' };
  if (!userIds.length) return { ok: false, error: 'Telegram User ID enter பண்ணுங்க bro.' };
  const formatted = formatTelegramReply({
    reply: 'Telegram Bot Mode working bro! Tamil voice + text ready.'
  });
  await sendTelegramResponse({
    token,
    chatId: userIds[0],
    text: formatted.textReply,
    voiceText: formatted.voiceReply
  });
  return { ok: true, chatId: userIds[0], message: 'Test text + Tamil voice note Telegram-க்கு அனுப்பிட்டேன்!' };
}

export async function sendTelegramDocument({
  token = '',
  chatId = '',
  filePath,
  caption = '',
  replyToMessageId = '',
  fetchImpl = fetch
} = {}) {
  const s = getSettings();
  const botToken = String(token || s.telegramBotToken || '').trim();
  const allowed = [...parseAllowedUserIds(s.telegramUserId)];
  const targetChat = String(chatId || allowed[0] || '').trim();
  const redact = (msg) => {
    let out = String(msg || '').replace(/\/bot[0-9]+:[A-Za-z0-9_-]+/g, '/bot<TOKEN>');
    if (botToken) out = out.split(botToken).join('<TOKEN>');
    return out;
  };
  if (!botToken || !targetChat) {
    throw new Error('Telegram Bot Token அல்லது User ID Settings-ல set பண்ணுங்க bro.');
  }
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath || '(empty)'}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size > 50 * 1024 * 1024) {
    throw new Error(`File ${Math.round(stat.size / (1024 * 1024))}MB-க்கு மேல இருக்கு (50MB Telegram limit).`);
  }
  const fileName = path.basename(filePath);
  const bytes = await fs.promises.readFile(filePath);
  const form = new FormData();
  form.append('chat_id', targetChat);
  if (replyToMessageId) form.append('reply_to_message_id', String(replyToMessageId));
  if (caption) form.append('caption', String(caption).slice(0, 900));
  form.append('document', new Blob([bytes]), fileName);

  const safeToken = botToken.replace(/\s+/g, '');
  let res;
  let data = {};
  try {
    res = await fetchImpl(`${TELEGRAM_API_BASE}/bot${safeToken}/sendDocument`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(45000)
    });
    data = await res.json().catch(() => ({}));
  } catch (netErr) {
    const safeMsg = redact(netErr?.message || 'Network error');
    console.log(`[SIGMA TG DOCUMENT] file="${fileName}" size=${bytes.length}B chat_id=${targetChat} ok=false error="${safeMsg}"`);
    const e = new Error(`Telegram network error: ${safeMsg}`);
    e.tgCode = 0;
    e.tgDescription = safeMsg;
    throw e;
  }

  const ok = Boolean(res.ok && data?.ok);
  const tgCode = data?.error_code || res.status;
  const tgDesc = redact(data?.description || res.statusText || `HTTP ${res.status}`);
  console.log(
    `[SIGMA TG DOCUMENT] file="${fileName}" size=${bytes.length}B chat_id=${targetChat} ok=${ok}${ok ? '' : ` error_code=${tgCode} description="${tgDesc}"`}`
  );
  if (!ok) {
    const err = new Error(`Telegram error ${tgCode}: ${tgDesc}`);
    err.tgCode = tgCode;
    err.tgDescription = tgDesc;
    throw err;
  }
  return { ok: true, chatId: targetChat, fileName, fileSize: bytes.length, messageId: data.result?.message_id };
}

export async function sendTelegramTaskReport({
  chatId = '',
  text,
  voiceText = '',
  replyToMessageId = '',
  fetchImpl = fetch
} = {}) {
  const s = getSettings();
  const botToken = String(s.telegramBotToken || '').trim();
  const allowed = [...parseAllowedUserIds(s.telegramUserId)];
  const targetChat = String(chatId || allowed[0] || '').trim();
  if (!botToken || !targetChat) return { ok: false, skipped: 'telegram_unconfigured' };
  const formatted = formatTelegramReply({ reply: text, isError: false });
  return sendTelegramResponse({
    token: botToken,
    chatId: targetChat,
    text: formatted.textReply,
    voiceText: voiceText || formatted.voiceReply,
    replyToMessageId: replyToMessageId || undefined,
    fetchImpl
  });
}
