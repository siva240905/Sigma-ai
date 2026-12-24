import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  openSafeUrl,
  processAssistantInput,
  transcribeAudioWithGemini
} from '../lib/actions.js';
import { runSigmaPointer } from '../lib/jiwa.js';
import { DATA_DIR, getSettings, ROOT_DIR, updateSettings } from '../lib/storage.js';
import {
  readDataJson,
  runPythonScript,
  userNameOf,
  writeDataJson
} from '../lib/ultron-utils.js';

const execFileAsync = promisify(execFile);
const VOICE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'ultron_voice_id.py');
const TELEGRAM_FILE = 'telegram_config.json';
const REMINDERS_FILE = 'reminders.json';
const PAIRED_PHONES_FILE = 'paired_phones.json';

let telegramPollTimer = null;
let telegramLastUpdateId = 0;

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  return ips;
}

async function getTailscaleIp() {
  const candidates = ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe'];
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ['ip', '-4'], { timeout: 2500, windowsHide: true });
      const ip = String(stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
      if (ip) return ip;
    } catch {}
  }
  return '';
}

async function sendTelegramReply(token, chatId, text) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: String(text || '').slice(0, 3900) })
  });
}

async function pollTelegramOnce() {
  const cfg = readDataJson(TELEGRAM_FILE, { token: '', allowedChatId: '', running: false });
  if (!cfg.token || !cfg.running) return;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${cfg.token}/getUpdates?offset=${telegramLastUpdateId + 1}&timeout=2`,
      { signal: AbortSignal.timeout(6000) }
    );
    if (!res.ok) return;
    const data = await res.json();
    for (const upd of data?.result || []) {
      telegramLastUpdateId = Math.max(telegramLastUpdateId, Number(upd.update_id || 0));
      const msg = upd.message;
      if (!msg) continue;
      const chatId = String(msg.chat?.id || '');
      if (cfg.allowedChatId && chatId !== String(cfg.allowedChatId)) continue;
      if (!cfg.allowedChatId && chatId) {
        cfg.allowedChatId = chatId;
        writeDataJson(TELEGRAM_FILE, cfg);
      }

      let cmdText = String(msg.text || '').trim();
      if (!cmdText && msg.voice?.file_id) {
        try {
          const fRes = await fetch(`https://api.telegram.org/bot${cfg.token}/getFile?file_id=${msg.voice.file_id}`);
          const fData = await fRes.json();
          const fPath = fData?.result?.file_path;
          if (fPath) {
            const audioRes = await fetch(`https://api.telegram.org/file/bot${cfg.token}/${fPath}`);
            const b64 = Buffer.from(await audioRes.arrayBuffer()).toString('base64');
            cmdText = await transcribeAudioWithGemini(b64, 'audio/ogg');
          }
        } catch {}
      }
      if (!cmdText) continue;
      const out = await processAssistantInput(cmdText, { source: 'telegram', isMobile: false });
      await sendTelegramReply(cfg.token, chatId, out?.reply || 'Done.');
    }
  } catch {}
}

function startTelegramLoop() {
  if (telegramPollTimer) return true;
  telegramPollTimer = setInterval(() => { pollTelegramOnce().catch(() => {}); }, 3500);
  return true;
}

function stopTelegramLoop() {
  if (!telegramPollTimer) return;
  clearInterval(telegramPollTimer);
  telegramPollTimer = null;
}

async function queryOllamaTags() {
  const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
  const data = await res.json();
  return (data?.models || []).map((m) => m.name);
}

async function askOllamaLocal(model, prompt) {
  const res = await fetch('http://127.0.0.1:11434/api/generate', {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, stream: false })
  });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
  const data = await res.json();
  return String(data?.response || '').trim();
}

/**
 * OpenUltron PC Suite: Voiceprint Owner Lock, Telegram Remote Bot, QR Phone Link,
 * Local Ollama / Multi-Model Keys, Orb Color Themes, and Natural Reminders.
 */
export default {
  name: 'openultron-suite',
  version: '1.0.0',
  description: 'OpenUltron PC features: Voiceprint Owner Lock, Telegram voice/text bot, Tailscale/LAN Phone pairing, Ollama local LLM, Orb color themes, and wall-clock reminders.',
  commands: [
    'enroll voice',
    'verify voice',
    'voice id status',
    'owner lock on / off',
    'setup telegram <bot_token> [chat_id]',
    'start telegram bot',
    'pair my phone',
    'unpair all phones',
    'list ollama models',
    'ask local <question>',
    'orb theme crimson',
    'remind me to call Mom at 7 pm'
  ],

  async match(input, context = {}) {
    const clean = String(input || '')
      .trim()
      .replace(/^(?:hey\s+sigma|sigma|please|can\s+you|could\s+you)\s+/i, '')
      .replace(/[.!?]+$/, '')
      .trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);
    const settings = context.settings || getSettings();

    // 0. OpenUltron PC Pilot Mode ("pilot mode", "pilot on/off", "pilot <goal>")
    if (/^(?:pilot(?:\s+mode)?|start\s+pilot|pilot\s+(?:on|off))$/i.test(lower)) {
      const isOff = /\boff$/.test(lower);
      await runSigmaPointer(
        isOff ? { op: 'hide' } : { op: 'show', label: 'PILOT READY', autoHideMs: 2800 }
      ).catch(() => {});
      return {
        reply: isOff
          ? `PC Pilot Mode paused, ${userName}.`
          : `PC Pilot Mode ready, ${userName}. Command actions like "click Submit", "scroll down", "solve this and type the answer", "start air mouse", or "pilot open notepad and type hello".`,
        action: isOff ? 'pilot_mode_off' : 'pilot_mode_on',
        verified: true
      };
    }

    const pcPilotGoal = clean.match(/^pilot(?:\s+mode)?[:\s]+(.+)$/i);
    if (pcPilotGoal && !context._inPilot) {
      const goal = pcPilotGoal[1].trim();
      if (goal) {
        return processAssistantInput(goal, { ...context, _inPilot: true });
      }
    }

    // 1. Voiceprint Owner Lock (ultron_voice_id.py)
    if (/^(?:enroll|register|save)\s+(?:my\s+)?voice(?:\s+id|\s+print)?$/i.test(lower)) {
      const { parsed } = await runPythonScript(VOICE_SCRIPT, ['enroll', DATA_DIR], { parseJson: true, timeout: 15000 });
      return {
        reply: parsed?.ok
          ? `Voiceprint enrolled (${parsed.samples} sample${parsed.samples > 1 ? 's' : ''} saved), ${userName}.`
          : `Voice enrollment failed: ${parsed?.error || 'microphone unavailable'}.`,
        action: 'voice_id_enroll',
        verified: Boolean(parsed?.ok)
      };
    }

    if (/^(?:verify|check|test)\s+(?:my\s+)?voice(?:\s+id|\s+print)?$/i.test(lower)) {
      const { parsed } = await runPythonScript(VOICE_SCRIPT, ['verify', DATA_DIR], { parseJson: true, timeout: 15000 });
      if (!parsed?.ok) return { reply: `Voice verification failed: ${parsed?.error || 'error'}.`, action: 'error' };
      if (parsed.speech_detected === false) {
        return { reply: `No clear speech detected, ${userName}. Speak clearly for 2–3 seconds and retry.`, action: 'voice_id_verify', verified: false };
      }
      const pct = Math.round(Number(parsed.similarity || 0) * 100);
      return {
        reply: parsed.matched
          ? `Owner voice verified (${pct}% match), ${userName}.`
          : `Voice mismatch (${pct}% similarity, below ${Math.round(Number(parsed.threshold || 0.86) * 100)}%), access denied.`,
        action: 'voice_id_verify',
        verified: Boolean(parsed.matched)
      };
    }

    if (/^(?:voice\s+(?:id\s+)?status|owner\s+lock\s+status)$/i.test(lower)) {
      const { parsed } = await runPythonScript(VOICE_SCRIPT, ['status', DATA_DIR], { parseJson: true, timeout: 8000 });
      return {
        reply: `Voice ID: ${parsed?.enrolled ? `ENROLLED (${parsed.samples} samples)` : 'NOT ENROLLED'}. Owner lock mode: ${settings.ownerVoiceLock ? 'ON' : 'OFF'}.`,
        action: 'voice_id_status',
        verified: true
      };
    }

    if (/^(?:clear|reset|delete)\s+(?:my\s+)?voice(?:\s+profile|\s+id|\s+print)?$/i.test(lower)) {
      const { parsed } = await runPythonScript(VOICE_SCRIPT, ['clear', DATA_DIR], { parseJson: true, timeout: 8000 });
      return { reply: parsed?.ok ? `Cleared voiceprint profile, ${userName}.` : 'Could not clear voiceprint.', action: 'voice_id_clear', verified: Boolean(parsed?.ok) };
    }

    const ownerLockMatch = lower.match(/^owner\s+(?:voice\s+)?lock\s+(on|off)$/);
    if (ownerLockMatch) {
      const enabled = ownerLockMatch[1] === 'on';
      updateSettings({ ownerVoiceLock: enabled });
      return { reply: `Owner Voice Lock turned ${enabled ? 'ON' : 'OFF'}, ${userName}.`, action: 'owner_lock_toggle', verified: true };
    }

    // 2. Telegram Remote Voice/Text Bot
    const tgSetup = clean.match(/^setup\s+telegram\s+(\S+)(?:\s+(\S+))?$/i);
    if (tgSetup) {
      const cfg = { token: tgSetup[1].trim(), allowedChatId: (tgSetup[2] || '').trim(), running: true };
      writeDataJson(TELEGRAM_FILE, cfg);
      startTelegramLoop();
      return {
        reply: `Telegram bot token saved and polling started, ${userName}. Message your bot on Telegram (text or voice note) to control Sigma remotely.`,
        action: 'telegram_configured',
        verified: true
      };
    }

    if (/^(?:start|enable)\s+telegram(?:\s+bot)?$/i.test(lower)) {
      const cfg = readDataJson(TELEGRAM_FILE, { token: '', allowedChatId: '', running: false });
      if (!cfg.token) return { reply: `Configure Telegram first via: setup telegram <BOT_TOKEN> [CHAT_ID]`, action: 'telegram_unconfigured' };
      cfg.running = true;
      writeDataJson(TELEGRAM_FILE, cfg);
      startTelegramLoop();
      return { reply: `Telegram remote bot started, ${userName}.`, action: 'telegram_started', verified: true };
    }

    if (/^(?:stop|disable)\s+telegram(?:\s+bot)?$/i.test(lower)) {
      const cfg = readDataJson(TELEGRAM_FILE, { token: '', allowedChatId: '', running: false });
      cfg.running = false;
      writeDataJson(TELEGRAM_FILE, cfg);
      stopTelegramLoop();
      return { reply: `Telegram remote bot stopped, ${userName}.`, action: 'telegram_stopped', verified: true };
    }

    if (/^telegram\s+status$/i.test(lower)) {
      const cfg = readDataJson(TELEGRAM_FILE, { token: '', allowedChatId: '', running: false });
      return {
        reply: `Telegram bot: ${cfg.token ? 'configured' : 'not set'}, polling ${telegramPollTimer ? 'ACTIVE' : 'OFF'}${cfg.allowedChatId ? `, locked to chat ${cfg.allowedChatId}` : ''}.`,
        action: 'telegram_status',
        verified: true
      };
    }

    // 3. Phone Pairing & Tailscale/LAN Link Info
    if (/^(?:pair\s+(?:my\s+)?phone|show\s+pairing\s+(?:info|qr)|phone\s+pairing)$/i.test(lower)) {
      const port = Number(settings.port || 4242);
      const httpsPort = Number(settings.httpsPort || 4443);
      const lanIps = getLanAddresses();
      const tsIp = await getTailscaleIp();
      const primaryHost = tsIp || lanIps[0] || '127.0.0.1';
      const lanUrl = `https://${primaryHost}:${httpsPort}/phone`;
      const httpUrl = `http://${primaryHost}:${port}/phone`;
      const pairing = {
        pcUrl: `http://${primaryHost}:${port}`,
        phoneUrl: lanUrl,
        tailscaleIp: tsIp || null,
        lanIps,
        pin: settings.phonePin,
        cloudBrainUrl: settings.cloudBrainUrl || '',
        pairedAt: new Date().toISOString()
      };
      const paired = readDataJson(PAIRED_PHONES_FILE, []);
      paired.unshift({ id: `pair-${Date.now()}`, ...pairing });
      writeDataJson(PAIRED_PHONES_FILE, paired.slice(0, 10));
      return {
        reply: `Phone Pairing Ready (${userName}): PIN=${settings.phonePin} | Phone Mic URL: ${lanUrl} | HTTP: ${httpUrl}${tsIp ? ` | Tailscale IP: ${tsIp}` : ' (Install Tailscale for cross-network private linking)'}.`,
        action: 'phone_pairing_ready',
        verified: true
      };
    }

    if (/^unpair\s+all\s+phones$/i.test(lower)) {
      const newPin = String(Math.floor(1000 + Math.random() * 9000));
      updateSettings({ phonePin: newPin });
      writeDataJson(PAIRED_PHONES_FILE, []);
      return {
        reply: `Unpaired all phones and rotated PC PIN to ${newPin}, ${userName}.`,
        action: 'phones_unpaired',
        verified: true
      };
    }

    // 4. Local Ollama & Multi-Model Keys
    if (/^(?:list\s+ollama\s+models|local\s+models)$/i.test(lower)) {
      try {
        const models = await queryOllamaTags();
        return {
          reply: models.length ? `Local Ollama models: ${models.join(', ')}.` : `Ollama is running with no models pulled yet. Run "ollama pull qwen3.5:2b".`,
          action: 'ollama_models_listed',
          verified: true
        };
      } catch (err) {
        return { reply: `Ollama not reachable on 127.0.0.1:11434 (${err.message}).`, action: 'ollama_offline' };
      }
    }

    const setLocalModel = clean.match(/^set\s+(?:local|ollama)\s+model\s+(\S+)$/i);
    if (setLocalModel) {
      updateSettings({ ollamaModel: setLocalModel[1].trim() });
      return { reply: `Default local Ollama model set to ${setLocalModel[1].trim()}, ${userName}.`, action: 'ollama_model_set', verified: true };
    }

    const askLocalMatch = clean.match(/^(?:ask\s+local|local\s+ai|ollama)\s+(.+)$/i);
    if (askLocalMatch) {
      const model = settings.ollamaModel || 'qwen3.5:2b';
      try {
        const ans = await askOllamaLocal(model, askLocalMatch[1].trim());
        return { reply: ans || '(empty response from Ollama)', action: 'ollama_replied', verified: Boolean(ans) };
      } catch (err) {
        return { reply: `Local Ollama (${model}) error: ${err.message}`, action: 'error' };
      }
    }

    const keyMatch = clean.match(/^set\s+(openrouter|nvidia)\s+key\s+(\S+)$/i);
    if (keyMatch) {
      const provider = keyMatch[1].toLowerCase();
      updateSettings(provider === 'openrouter' ? { openrouterApiKey: keyMatch[2].trim() } : { nvidiaApiKey: keyMatch[2].trim() });
      return { reply: `Saved ${provider.toUpperCase()} API key cleanly, ${userName}.`, action: 'provider_key_saved', verified: true };
    }

    if (/^(?:ai\s+models\s+status|llm\s+status)$/i.test(lower)) {
      return {
        reply: `AI Providers: Gemini=${settings.geminiApiKey ? 'SET' : 'NONE'} (${settings.geminiModel}), OpenRouter=${settings.openrouterApiKey ? 'SET' : 'NONE'}, NVIDIA=${settings.nvidiaApiKey ? 'SET' : 'NONE'}, Ollama=${settings.ollamaModel || 'qwen3.5:2b'}.`,
        action: 'ai_status',
        verified: true
      };
    }

    // 5. Orb Themes, Humanoid Look & Language Mode
    const themeMatch = lower.match(/^(?:orb\s+(?:theme|color|colour)|set\s+orb\s+(?:theme|color))\s+(cyan|crimson|red|emerald|green|amber|gold|violet|purple|neon|frost)$/i);
    if (themeMatch) {
      const theme = themeMatch[1].toLowerCase();
      updateSettings({ orbTheme: theme });
      return { reply: `Sigma Orb color theme set to ${theme}, ${userName}.`, action: 'orb_theme_set', verified: true };
    }

    if (/^(?:humanoid\s+mode|sentinel\s+mode|orb\s+mode)$/i.test(lower)) {
      const look = lower.startsWith('humanoid') || lower.startsWith('sentinel') ? 'humanoid' : 'orb';
      updateSettings({ orbLook: look });
      return { reply: `Switched Sigma visual look preference to ${look} mode, ${userName}.`, action: 'orb_look_set', verified: true };
    }

    const langMatch = lower.match(/^(?:set\s+language|language)\s+(english|hindi|tamil|portuguese|en|hi|ta|pt)$/i);
    if (langMatch) {
      const lang = langMatch[1].toLowerCase();
      updateSettings({ language: lang });
      return { reply: `Sigma preferred language set to ${lang}, ${userName}.`, action: 'language_set', verified: true };
    }

    // 6. Natural Wall-Clock Reminders
    const remMatch = clean.match(/^remind\s+me\s+(?:to\s+)?(.+?)\s+(?:at|by)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (remMatch) {
      const text = remMatch[1].trim();
      let hr = Number(remMatch[2]);
      const min = Number(remMatch[3] || 0);
      const mer = (remMatch[4] || '').toLowerCase();
      if (mer === 'pm' && hr < 12) hr += 12;
      if (mer === 'am' && hr === 12) hr = 0;
      const list = readDataJson(REMINDERS_FILE, []);
      const timeStr = `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
      list.unshift({ id: `rem-${Date.now()}`, text, time: timeStr, createdAt: new Date().toISOString() });
      writeDataJson(REMINDERS_FILE, list.slice(0, 40));
      return { reply: `Saved reminder: "${text}" at ${timeStr}, ${userName}.`, action: 'reminder_saved', verified: true };
    }

    if (/^(?:list|show)\s+reminders$/i.test(lower)) {
      const list = readDataJson(REMINDERS_FILE, []);
      return {
        reply: list.length ? `Reminders (${list.length}): ${list.slice(0, 8).map((r) => `${r.time} - ${r.text}`).join(' | ')}` : `No reminders saved, ${userName}.`,
        action: 'reminders_listed',
        verified: true
      };
    }

    return null;
  }
};
