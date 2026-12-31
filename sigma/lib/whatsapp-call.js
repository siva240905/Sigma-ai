import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, ROOT_DIR, findContact, getSettings, getState, updateSettings } from './storage.js';
import { captureScreenContext } from './screen.js';
import { runFreefallInput, runSigmaPointer } from './jiwa.js';
import { completeTask, taskEvents, updateTask } from './task-monitor.js';
import { resolvePythonExecutable } from './ultron-utils.js';

const execFileAsync = promisify(execFile);
const WA_CALL_SCRIPT = path.join(ROOT_DIR, 'scripts', 'whatsapp_call.py');
const WA_UIA_SCRIPT = path.join(ROOT_DIR, 'scripts', 'whatsapp_uia.ps1');
const LAST_REPORT_FILE = path.join(DATA_DIR, 'last_call_report.json');

let deps = {
  focusWhatsAppWindow: null,
  isScreenAuthorized: null,
  askGeminiVisionJson: null,
  transcribeAudioWithGemini: null,
  synthesizeSpeechToFile: null,
  speakFallback: null,
  broadcastEvent: null
};

let screeningTimer = null;
let screeningPollBusy = false;
let lastScreenedCallKey = '';
let lastScreenedAt = 0;
let preCachedAutoAttendWav = null;

export function configureWhatsAppCallDeps(nextDeps = {}) {
  deps = { ...deps, ...nextDeps };
}

export function getLastWhatsAppCallReport() {
  try {
    if (fs.existsSync(LAST_REPORT_FILE)) {
      return JSON.parse(fs.readFileSync(LAST_REPORT_FILE, 'utf8'));
    }
  } catch {}
  return null;
}

function saveLastCallReport(report) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LAST_REPORT_FILE, JSON.stringify(report, null, 2), 'utf8');
  } catch {}
}

export function parseWhatsAppCallCommand(rawInput) {
  const clean = String(rawInput || '').trim();
  const lower = clean.toLowerCase().replace(/[.!?]+$/, '').trim();

  if (
    /^(?:please\s+|can you\s+|could you\s+)?(?:turn\s+on|enable|activate|start)\s+(?:the\s+)?(?:sigma\s+)?(?:auto\s*attend|whatsapp\s+call\s+screen(?:ing)?)$/i.test(
      lower
    )
  ) {
    return { kind: 'screening_toggle', enable: true };
  }
  if (
    /^(?:please\s+|can you\s+|could you\s+)?(?:turn\s+off|disable|deactivate|stop)\s+(?:the\s+)?(?:sigma\s+)?(?:auto\s*attend|whatsapp\s+call\s+screen(?:ing)?)$/i.test(
      lower
    )
  ) {
    return { kind: 'screening_toggle', enable: false };
  }
  if (/^(?:whatsapp\s+)?(?:call\s+screen(?:ing)?|auto\s*attend)\s+status$/i.test(lower)) {
    return { kind: 'screening_status' };
  }

  if (/^(?:answer|accept|pick\s+up)\s+(?:the\s+)?(?:whatsapp\s+)?call$/i.test(lower)) {
    return { kind: 'call_control', action: 'answer' };
  }
  if (/^(?:decline|reject|ignore|dismiss)\s+(?:the\s+)?(?:whatsapp\s+)?call$/i.test(lower)) {
    return { kind: 'call_control', action: 'decline' };
  }
  if (/^(?:end|hang\s*up|cut|disconnect)\s+(?:the\s+)?(?:whatsapp\s+)?call$/i.test(lower)) {
    return { kind: 'call_control', action: 'end' };
  }

  let m = clean.match(
    /^(?:please\s+|can you\s+|could you\s+)?(?:make\s+a\s+)?(?:call|dial|ring)\s+(?:to\s+)?(.+?)\s+(?:on|via|through|in)\s+whatsapp(?:\s+(.+))?$/i
  );
  if (!m) {
    m = clean.match(
      /^(?:please\s+|can you\s+|could you\s+)?whatsapp\s+(?:voice\s+|audio\s+)?call\s+(?:to\s+)?(.+)$/i
    );
  }
  if (!m) {
    m = clean.match(
      /^(?:please\s+)?(?:whatsapp(?:-?la|\s+la|\s+open\s+panni|\s+and)?\s+)?(.+?)(?:-?ku|-?kitta|-?a)?\s+whatsapp(?:-?la|\s+la)?\s+(?:call|ring|dial)\s*(?:pannu|panu|panna|podu|adi)?(?:\s+(.+))?$/i
    );
  }
  if (!m) {
    m = clean.match(
      /^(?:please\s+)?whatsapp(?:-?la|\s+la|\s+open\s+panni|\s+open\s+and)\s+(.+?)(?:-?ku|-?kitta)\s+(?:call|ring|dial)\s*(?:pannu|panu|panna|podu|adi)(?:\s+(.+))?$/i
    );
  }
  if (!m) return null;

  let toPart = String(m[1] || '').trim();
  let rest = String(m[2] || '').trim();

  if (!rest) {
    const splitRelay = toPart.match(
      /^(.+?)\s+(?:and\s+(?:convey|tell|say|inform|let\s+(?:him|her|them)\s+know|pass\s+(?:along|on))|to\s+(?:convey|tell|say|inform)|saying|with\s+(?:the\s+)?message|-\s*(?:la|kitta)?)\s+(.+)$/i
    );
    if (splitRelay) {
      toPart = splitRelay[1].trim();
      rest = splitRelay[2].trim();
    }
  } else {
    rest = rest
      .replace(
        /^(?:and\s+(?:convey|tell|say|inform|let\s+(?:him|her|them)\s+know|pass\s+(?:along|on))|to\s+(?:convey|tell|say|inform)|saying|with\s+(?:the\s+)?message)\s+/i,
        ''
      )
      .trim();
  }

  const relayMessage = rest
    .replace(/^(?:the\s+)?message\s*(?:that\s+)?/i, '')
    .replace(/^(?:him|her|them)\s+(?:that\s+)?/i, '')
    .replace(/^that\s+/i, '')
    .replace(/[.!?]+$/, '')
    .trim();

  const recipient = toPart
    .replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague|buddy)\s+(?=\S)/i, '')
    .replace(/[.!?]+$/, '')
    .trim();

  if (!recipient) return null;
  return { kind: 'place_call', toQuery: recipient, relayMessage };
}

export async function runWhatsAppUia(mode = 'read_state', targetHint = '') {
  const safeHint = String(targetHint || '').replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 40);
  try {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WA_UIA_SCRIPT, '-Mode', mode];
    if (safeHint) args.push('-TargetHint', safeHint);
    const { stdout } = await execFileAsync('powershell.exe', args, { timeout: 5000, windowsHide: true });
    const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
    return {
      windowCount: Number(parsed.windowCount || 0),
      callWinBounds: Array.isArray(parsed.callWinBounds) ? parsed.callWinBounds : null,
      texts: Array.isArray(parsed.texts) ? parsed.texts : [],
      buttons: Array.isArray(parsed.buttons) ? parsed.buttons : []
    };
  } catch {
    return { windowCount: 0, callWinBounds: null, texts: [], buttons: [] };
  }
}

export function classifyWhatsAppCallState(uia, extraOcrText = '') {
  const texts = (uia.texts || []).map((t) => String(t));
  const buttons = (uia.buttons || []).map((b) => ({ ...b, name: String(b.name || '') }));
  const btnNames = buttons.map((b) => b.name).join(' | ');
  const normOcr = String(extraOcrText || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b([0oO]{2}|[0oO]\d):([0oO1lI\d]{2})\b/g, (_m, a, b) =>
      `${a.replace(/[oO]/g, '0')}:${b.replace(/[oO]/g, '0').replace(/[lI]/g, '1')}`
    );
  const combinedText = [texts.join(' | '), normOcr].filter(Boolean).join(' | ');
  const timerMatch = combinedText.match(/(?:^|[\s|])(0[0-2]:[0-5]\d)(?=$|[\s|])(?!\s*(?:am|pm))/i);
  const hasTimer = Boolean(timerMatch);
  const endBtn = buttons.find(
    (b) => !/end-to-end/i.test(b.name) && /^(?:end\s*call|leave\s*call|hang\s*up|end)$/i.test(b.name.trim())
  );
  const hasCallUiControls = Boolean(
    endBtn || /\b(?:mute|unmute|speaker|microphone|turn\s+on\s+video|share\s+screen|add\s+participant)\b/i.test(btnNames)
  );
  const acceptBtn = buttons.find((b) => /\b(?:accept|answer|join)\b/i.test(b.name));
  const declineBtn = buttons.find((b) => /\b(?:decline|reject|ignore)\b/i.test(b.name));
  const isRingingWord = /\b(?:calling|ringing|connecting|dialing|inviting)\b/i.test(combinedText);
  const isVideoCall = /\bvideo\s*call\b/i.test(combinedText);

  if (/\bincoming\b/i.test(combinedText) || (acceptBtn && declineBtn)) {
    const caller =
      texts.find(
        (t) =>
          t.length >= 2 &&
          !/whatsapp|incoming|voice call|video call|encrypted|accept|answer|decline|reject/i.test(t)
      ) || 'Unknown caller';
    return { status: 'incoming', caller, isVideoCall, acceptBtn, declineBtn, hasCallUiControls, texts, buttons };
  }
  if (/\b(?:no answer|declined|call ended|unavailable|busy|missed|couldn't connect|could not connect)\b/i.test(combinedText)) {
    return { status: 'ended', reason: combinedText.slice(0, 140), endBtn, hasCallUiControls, texts, buttons };
  }
  if (hasTimer && !isRingingWord) {
    return { status: 'connected', timer: timerMatch[1], endBtn, hasCallUiControls, texts, buttons };
  }
  if (isRingingWord) {
    return { status: 'ringing', isVideoCall, endBtn, hasCallUiControls, texts, buttons };
  }
  if (hasCallUiControls || uia.callWinBounds) {
    return { status: 'active_call_ui', isVideoCall, endBtn, hasCallUiControls, texts, buttons };
  }
  return { status: uia.windowCount > 0 ? 'idle' : 'closed', endBtn, hasCallUiControls, texts, buttons };
}

export function buildRelaySpeech({ displayName, userName, relayMessage }) {
  const cleanMsg = String(relayMessage || '').trim().replace(/[.!?]+$/, '');
  const who = String(userName || 'Sivakumar').trim() || 'Sivakumar';
  if (!cleanMsg) {
    return `Hello, naan Sigma, ${who}-oda assistant. Avaru ungalukku call panna sonnaaru.`;
  }
  const normalized = cleanMsg
    .replace(/\bI'll\b/gi, 'avaru')
    .replace(/\bI am\b/gi, 'avaru')
    .replace(/\bI'm\b/gi, 'avaru')
    .replace(/\bI will\b/gi, 'avaru')
    .replace(/\bI\b/g, 'avaru')
    .replace(/\bmy\b/gi, 'avaroda');
  return `Hello, naan Sigma, ${who}-oda assistant. Avaru indha vishayatha solla sonnaaru: ${normalized}.`;
}

export function buildAutoAttendGreeting({ userName = 'Sivakumar' } = {}) {
  const who = String(userName || 'Sivakumar').trim() || 'Sivakumar';
  return `Hello, naan Sigma, ${who}-oda assistant. Avaru ippo busy-a irukkaaru. Neenga sollunga, naan avarkitta solliduren.`;
}

export function isClosingPhrase(text = '') {
  const low = String(text || '').toLowerCase().replace(/[.!?]+$/, '').trim();
  if (!low) return false;
  return /\b(?:sari|seri|okay|ok|bye|bye\s*bye|thank\s*you|thanks|podhum|pothum|vaikiren|cut\s*pannu|see\s*you)\b|சரி|போதும்|வைக்கிறேன்|நன்றி/iu.test(
    low
  );
}

export function isQuestionPhrase(text = '') {
  const s = String(text || '').trim();
  if (!s) return false;
  return (
    /\?$/.test(s) ||
    /\b(?:what|when|where|why|who|how|which|enna|eppo|eppadi|epdi|enga|yaaru|yedhukku|edhukku|sollu|theriyuma)\b|என்ன|எப்போ|எங்க|யாரு/iu.test(
      s
    )
  );
}

export function isKnownContactName(caller = '', contactsList = null) {
  const raw = String(caller || '').trim();
  if (!raw || /^unknown/i.test(raw)) return false;
  const digitsOnly = raw.replace(/[\s+()-]/g, '');
  if (/^\d{6,}$/.test(digitsOnly)) return false;
  const list = Array.isArray(contactsList) ? contactsList : getState().contacts || [];
  if (list.length > 0 && findContact(raw)) return true;
  // Saved WhatsApp contact display names (not raw numeric phone strings) when local contact list empty
  return /[a-zA-Z\u0B80-\u0BFF]{2,}/.test(raw);
}

export function shouldAutoAttendIncomingCall({ settings = getSettings(), caller = '', isVideo = false, contacts = null } = {}) {
  const enabled = Boolean(settings.sigmaAutoAttend ?? settings.whatsappCallScreeningEnabled);
  if (!enabled) return { attend: false, reason: 'auto_attend_off' };
  if (isVideo) return { attend: false, reason: 'video_call_ignored' };
  if (!isKnownContactName(caller, contacts)) return { attend: false, reason: 'unknown_number_ignored' };
  return { attend: true, reason: 'ok' };
}

async function synthesizeToCache(text, voiceName) {
  if (!text || !deps.synthesizeSpeechToFile) return null;
  try {
    const file = await deps.synthesizeSpeechToFile(text, voiceName || '');
    return file && fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

async function answerCallerQuestionTruthfully({ callerQuestion, relayMessage, userName, signal }) {
  const settings = getSettings();
  if (!settings.geminiApiKey) {
    return `Adhu enaku confirm-a theriyala, ${userName || 'Sivakumar'} kitta ketu solliduren.`;
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    settings.geminiModel || 'gemini-3.1-flash-lite'
  )}:generateContent?key=${encodeURIComponent(settings.geminiApiKey)}`;
  const prompt = [
    `You are Sigma, ${userName || 'Sivakumar'}'s voice assistant on a WhatsApp call.`,
    `Context message you were asked to relay: "${relayMessage || '(busy call screening)'}".`,
    `Caller asked: "${callerQuestion}".`,
    `RULES: Answer in 1 short, natural Tanglish sentence. ONLY state facts directly known from the context above. NEVER guess or lie. If not known for certain, reply EXACTLY: "Adhu enaku confirm-a theriyala, ${userName || 'Sivakumar'} kitta ketu solliduren."`
  ].join('\n');
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: signal || AbortSignal.timeout(4500),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 80 }
      })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const ans = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    return ans || `Adhu enaku confirm-a theriyala, ${userName || 'Sivakumar'} kitta ketu solliduren.`;
  } catch {
    return `Adhu enaku confirm-a theriyala, ${userName || 'Sivakumar'} kitta ketu solliduren.`;
  }
}

class WhatsAppCallDaemon {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.seq = 0;
    this.waiters = new Map();
    this.listeners = new Set();
    this.buf = '';
  }

  async start() {
    if (this.proc && !this.proc.killed) return true;
    const pyExe = resolvePythonExecutable();
    this.proc = spawn(pyExe, ['-u', WA_CALL_SCRIPT, '--mode', 'daemon'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    return new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(this.ready), 5000);
      this.proc.stdout.on('data', (chunk) => {
        this.buf += chunk.toString('utf8');
        const lines = this.buf.split(/\r?\n/);
        this.buf = lines.pop() || '';
        for (const raw of lines) {
          if (!raw.trim()) continue;
          let msg = null;
          try { msg = JSON.parse(raw); } catch { continue; }
          if (msg.event === 'ready') {
            this.ready = true;
            clearTimeout(timeout);
            resolve(true);
          }
          for (const fn of this.listeners) {
            try { fn(msg); } catch {}
          }
          if (msg.id && this.waiters.has(msg.id)) {
            const w = this.waiters.get(msg.id);
            if (msg.event === w.expectEvent || msg.event === 'stopped') {
              this.waiters.delete(msg.id);
              w.resolve(msg);
            }
          }
        }
      });
      this.proc.on('exit', () => {
        clearTimeout(timeout);
        this.proc = null;
        this.ready = false;
        for (const [, w] of this.waiters) w.resolve({ ok: false, stopped: true });
        this.waiters.clear();
        resolve(false);
      });
    });
  }

  sendAndWait(opObj, expectEvent, { onEvent = null, timeoutMs = 45000 } = {}) {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.resolve({ ok: false, stopped: true });
    }
    const id = `c-${++this.seq}`;
    return new Promise((resolve) => {
      const cleanup = () => {
        if (onEvent) this.listeners.delete(evWrap);
        clearTimeout(t);
        this.waiters.delete(id);
      };
      const evWrap = (msg) => {
        if (msg.id === id && onEvent) onEvent(msg);
      };
      if (onEvent) this.listeners.add(evWrap);
      const t = setTimeout(() => {
        cleanup();
        resolve({ ok: false, timeout: true });
      }, timeoutMs);
      this.waiters.set(id, {
        expectEvent,
        resolve: (val) => {
          cleanup();
          resolve(val);
        }
      });
      try {
        this.proc.stdin.write(`${JSON.stringify({ id, ...opObj })}\n`);
      } catch {
        cleanup();
        resolve({ ok: false });
      }
    });
  }

  stopAudio() {
    if (!this.proc || !this.proc.stdin.writable) return;
    try { this.proc.stdin.write(`${JSON.stringify({ id: `stop-${Date.now()}`, op: 'stop' })}\n`); } catch {}
  }

  close() {
    if (!this.proc) return;
    try { this.proc.stdin.write('{"op":"quit"}\n'); } catch {}
    setTimeout(() => {
      try { if (this.proc && !this.proc.killed) this.proc.kill(); } catch {}
      this.proc = null;
    }, 300);
  }
}

async function openContactChatInWhatsApp(toQuery, displayName) {
  if (!deps.focusWhatsAppWindow) throw new Error('WhatsApp window helper not configured');
  const waWin = await deps.focusWhatsAppWindow();
  if (!waWin?.ok) {
    throw new Error('Could not open WhatsApp Desktop window. Ensure WhatsApp is installed and signed in.');
  }
  await new Promise((r) => setTimeout(r, 240));
  await runFreefallInput({ action: 'press', chord: 'ctrl+f' });
  await new Promise((r) => setTimeout(r, 120));
  await runFreefallInput({ action: 'press', chord: 'ctrl+a' });
  await runFreefallInput({ action: 'press', chord: 'bs' });
  await new Promise((r) => setTimeout(r, 70));
  await runFreefallInput({ action: 'paste', text: toQuery });
  await new Promise((r) => setTimeout(r, 850));

  const uia = await runWhatsAppUia('find_chat', toQuery);
  const qLow = String(toQuery || '').trim().toLowerCase();
  const chatItem =
    (uia.texts || []).find((t) => t.toLowerCase() === qLow) || null;
  if (!chatItem) {
    await runFreefallInput({ action: 'press', chord: 'down' });
    await new Promise((r) => setTimeout(r, 80));
    await runFreefallInput({ action: 'press', chord: 'enter' });
  } else {
    await runFreefallInput({ action: 'press', chord: 'down' });
    await new Promise((r) => setTimeout(r, 80));
    await runFreefallInput({ action: 'press', chord: 'enter' });
  }
  await new Promise((r) => setTimeout(r, 500));
  return waWin;
}

async function clickVoiceCallButton(waWin, displayName) {
  const uia = await runWhatsAppUia('find_voice_call');
  const voiceBtn = uia.buttons.find(
    (b) => /\b(?:voice|audio)\s*call\b/i.test(b.name) && !/\bvideo\b/i.test(b.name)
  );
  if (voiceBtn) {
    await runSigmaPointer({
      op: 'move',
      x: voiceBtn.x,
      y: voiceBtn.y,
      label: `Calling ${displayName}`.slice(0, 24),
      ripple: true,
      autoHideMs: 2000
    }).catch(() => {});
    await runFreefallInput({ action: 'click', x: voiceBtn.x, y: voiceBtn.y, restore_cursor: true });
    return { clicked: true, method: 'uia', label: voiceBtn.name };
  }
  if (Array.isArray(waWin?.bounds) && waWin.bounds.length === 4) {
    const [wl, wt, wr, wb] = waWin.bounds;
    if (wr - wl > 360 && wb - wt > 200) {
      const px = Math.round(wr - 96);
      const py = Math.round(wt + 62);
      await runFreefallInput({ action: 'click', x: px, y: py, restore_cursor: true });
      return { clicked: true, method: 'geometry' };
    }
  }
  return { clicked: false };
}

export async function hangUpWhatsAppCall(targetHint = '') {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const uia = await runWhatsAppUia('find_end_call', targetHint);
    const classified = classifyWhatsAppCallState(uia);
    if (classified.status === 'idle' || classified.status === 'closed' || classified.status === 'ended') {
      return { ok: true, ended: true, attempts: attempt - 1 };
    }
    if (classified.endBtn) {
      await runSigmaPointer({
        op: 'move',
        x: classified.endBtn.x,
        y: classified.endBtn.y,
        label: 'Ending call',
        ripple: true,
        autoHideMs: 1400
      }).catch(() => {});
      await runFreefallInput({ action: 'click', x: classified.endBtn.x, y: classified.endBtn.y, restore_cursor: true });
    } else if (Array.isArray(uia.callWinBounds) && uia.callWinBounds.length === 4) {
      const [cl, ct, cr, cb] = uia.callWinBounds;
      if (cr - cl > 180 && cb - ct > 180) {
        await runFreefallInput({ action: 'click', x: Math.round((cl + cr) / 2), y: Math.round(cb - 44), restore_cursor: true });
      }
    }
    await new Promise((r) => setTimeout(r, 650));
    const checkAfter = classifyWhatsAppCallState(await runWhatsAppUia('verify_hangup', targetHint));
    if (checkAfter.status === 'idle' || checkAfter.status === 'closed' || checkAfter.status === 'ended' || !checkAfter.endBtn) {
      return { ok: true, ended: true, attempts: attempt };
    }
  }
  return { ok: false, ended: false, attempts: 2 };
}

export async function handleWhatsAppCallControl(action) {
  const uia = await runWhatsAppUia('call_control');
  const state = classifyWhatsAppCallState(uia);
  if (action === 'answer' && state.acceptBtn) {
    await runFreefallInput({ action: 'click', x: state.acceptBtn.x, y: state.acceptBtn.y, restore_cursor: true });
    return { ok: true, reply: 'Answered the incoming WhatsApp call.' };
  }
  if (action === 'decline' && state.declineBtn) {
    await runFreefallInput({ action: 'click', x: state.declineBtn.x, y: state.declineBtn.y, restore_cursor: true });
    return { ok: true, reply: 'Declined the incoming WhatsApp call.' };
  }
  if (action === 'end') {
    const endRes = await hangUpWhatsAppCall();
    return endRes.ended
      ? { ok: true, reply: 'Ended the WhatsApp call.' }
      : { ok: false, reply: 'Could not find End Call button on WhatsApp.' };
  }
  return { ok: false, reply: `No active WhatsApp ${action} button was found on screen.` };
}

async function runActiveConversationSession({
  daemon,
  displayName,
  userName,
  relayMessage,
  greetingAudioFile,
  askPromptFile,
  closingByeFile,
  timeline,
  isIncoming = false
}) {
  const abortCtrl = new AbortController();
  let callState = 'answered';
  let callerHungUp = false;
  let sigmaHungUp = false;
  const callerReplies = [];
  const tempFiles = [];

  // Background hangup watcher: detects if caller cuts first, stopping audio + Gemini immediately!
  const endWatcher = setInterval(async () => {
    try {
      const st = classifyWhatsAppCallState(await runWhatsAppUia('watch_end', displayName));
      if (st.status === 'ended' || st.status === 'idle' || st.status === 'closed') {
        callerHungUp = true;
        callState = 'ended';
        daemon.stopAudio();
        abortCtrl.abort();
      }
    } catch {}
  }, 650);
  endWatcher.unref?.();

  const playStep = async (wavPath, allowBargeIn = true) => {
    if (callerHungUp || !wavPath) return { stopped: true };
    callState = 'talking';
    if (!timeline.firstVoiceAt) {
      timeline.firstVoiceAt = Date.now();
      timeline.pickupToVoiceMs = timeline.firstVoiceAt - timeline.answeredAt;
    }
    return daemon.sendAndWait({ op: 'play', wav: wavPath, allow_barge_in: allowBargeIn }, 'play_done');
  };

  const listenOneTurn = async () => {
    if (callerHungUp) return { heard: false, text: '' };
    callState = 'listening';
    let lastPartialTx = '';
    const listenRes = await daemon.sendAndWait(
      { op: 'listen_stream', max_wait_s: 10.0, silence_ms: 700 },
      'listen_done',
      {
        timeoutMs: 22000,
        onEvent: async (ev) => {
          if (ev.event === 'speech_start' && !timeline.replyStartAt) {
            timeline.replyStartAt = Date.now();
          }
          if (ev.event === 'partial_audio' && ev.audioBase64 && deps.transcribeAudioWithGemini && !callerHungUp) {
            const p = await deps.transcribeAudioWithGemini(ev.audioBase64, 'audio/wav').catch(() => '');
            if (p) {
              lastPartialTx = String(p).trim();
              console.log('[WhatsApp Call] Streaming partial:', lastPartialTx);
            }
          }
        }
      }
    );
    if (callerHungUp || listenRes.stopped || !listenRes.heard) {
      return { heard: false, text: '' };
    }
    timeline.replyEndAt = Date.now();
    let finalText = lastPartialTx;
    if (listenRes.audioBase64 && deps.transcribeAudioWithGemini) {
      const tx = await deps.transcribeAudioWithGemini(listenRes.audioBase64, 'audio/wav').catch(() => '');
      if (tx && String(tx).trim()) finalText = String(tx).trim();
    }
    return { heard: Boolean(finalText), text: finalText };
  };

  try {
    // 1. Speak pre-cached greeting + message (<500ms after answer!)
    const gPlay = await playStep(greetingAudioFile, true);
    if (!callerHungUp && gPlay.barge_in) {
      // Caller interrupted mid-message: pause immediately, listen to them, then continue cleanly!
      const inter = await listenOneTurn();
      if (inter.heard && !callerHungUp) {
        callerReplies.push(inter.text);
        if (isClosingPhrase(inter.text)) {
          await playStep(closingByeFile, false);
          sigmaHungUp = (await hangUpWhatsAppCall(displayName)).ended;
          timeline.endedAt = Date.now();
          return { callState: 'ended', callerHungUp, sigmaHungUp, callerReplies, aborted: false };
        }
        if (isQuestionPhrase(inter.text)) {
          const ans = await answerCallerQuestionTruthfully({ callerQuestion: inter.text, relayMessage, userName, signal: abortCtrl.signal });
          const ansWav = await synthesizeToCache(ans, getSettings().voiceName);
          if (ansWav) { tempFiles.push(ansWav); await playStep(ansWav, false); }
        }
      }
    }
    timeline.messageDoneAt = Date.now();

    // 2. Ask for reply if outbound (inbound greeting already says "Neenga sollunga...")
    if (!isIncoming && !callerHungUp && askPromptFile) {
      await playStep(askPromptFile, true);
    }

    // 3. Up to 2 conversational turns (question answering + closing bye detection + 10s silence cut)
    for (let turn = 0; turn < 2 && !callerHungUp; turn++) {
      const reply = await listenOneTurn();
      if (callerHungUp) break;
      if (!reply.heard) {
        // 10s silence -> polite bye & hang up
        await playStep(closingByeFile, false);
        break;
      }
      callerReplies.push(reply.text);
      if (isClosingPhrase(reply.text)) {
        await playStep(closingByeFile, false);
        break;
      }
      if (isQuestionPhrase(reply.text) && turn === 0) {
        const ans = await answerCallerQuestionTruthfully({ callerQuestion: reply.text, relayMessage, userName, signal: abortCtrl.signal });
        const ansWav = await synthesizeToCache(ans, getSettings().voiceName);
        if (ansWav && !callerHungUp) {
          tempFiles.push(ansWav);
          await playStep(ansWav, true);
        }
        continue;
      }
      await playStep(closingByeFile, false);
      break;
    }

    if (!callerHungUp) {
      const hangRes = await hangUpWhatsAppCall(displayName);
      sigmaHungUp = hangRes.ended;
    }
    timeline.endedAt = Date.now();
    callState = 'ended';
    return { callState, callerHungUp, sigmaHungUp, callerReplies };
  } finally {
    clearInterval(endWatcher);
    for (const f of tempFiles) {
      try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

export async function executeWhatsAppAiCall({ toQuery, relayMessage = '', isMobile = false, taskId = null } = {}) {
  const settings = getSettings();
  const cleanTo = String(toQuery || '').trim().replace(/^(?:my\s+|the\s+)/i, '').replace(/[.!?]+$/, '');
  const contact = findContact(cleanTo);
  const contactCleanName = String(contact?.name || '')
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '')
    .trim();
  const displayName = contactCleanName || cleanTo || 'contact';
  const searchQuery = cleanTo || contactCleanName || displayName;

  if (isMobile) {
    const rawDigits = (contact?.phone || cleanTo).replace(/[^\d]/g, '');
    const url = rawDigits.length >= 7 ? `https://wa.me/${rawDigits}` : 'https://wa.me/';
    return {
      reply: `Opening WhatsApp on your phone to call ${displayName}, ${settings.userName}.`,
      action: 'whatsapp_mobile_call',
      phoneAction: { type: 'open_url', label: `WhatsApp ${displayName}`, url, androidPackage: 'com.whatsapp' },
      verified: true
    };
  }

  const timeline = {
    recipient: displayName,
    message: relayMessage,
    callStartAt: Date.now(),
    ringingAt: 0,
    answeredAt: 0,
    firstVoiceAt: 0,
    pickupToVoiceMs: null,
    messageDoneAt: 0,
    replyStartAt: 0,
    replyEndAt: 0,
    endedAt: 0
  };

  // STEP 1: Pre-warm daemon & pre-generate ALL TTS audio files BEFORE placing the call!
  if (taskId) updateTask(taskId, { status: 'Working', progress: 15, currentAction: `Preparing voice cache & calling ${displayName}...` });
  const daemon = new WhatsAppCallDaemon();
  const spokenMsg = buildRelaySpeech({ displayName, userName: settings.userName, relayMessage });
  const askPrompt = `Neenga enna sollanum-nu sollunga, naan ${settings.userName || 'Sivakumar'} kitta solliduren.`;
  const byeText = `Sari, ${settings.userName || 'Sivakumar'} kitta solliduren. Bye!`;

  const [, greetingFile, askPromptFile, closingByeFile] = await Promise.all([
    daemon.start(),
    synthesizeToCache(spokenMsg, settings.voiceName),
    synthesizeToCache(askPrompt, settings.voiceName),
    synthesizeToCache(byeText, settings.voiceName)
  ]);

  const cleanupAssets = () => {
    daemon.close();
    for (const f of [greetingFile, askPromptFile, closingByeFile]) {
      try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  };

  try {
    // STEP 2: Dial (dialing -> ringing -> answered)
    const waWin = await openContactChatInWhatsApp(searchQuery, displayName);
    const callClick = await clickVoiceCallButton(waWin, displayName);
    if (!callClick.clicked) {
      cleanupAssets();
      return {
        reply: `${displayName} chat open pannen, aana Voice Call button kidaikala machan.`,
        action: 'whatsapp_call_button_miss',
        verified: false
      };
    }

    if (taskId) updateTask(taskId, { status: 'Working', progress: 40, currentAction: `Ringing ${displayName} on WhatsApp...` });
    let connected = false;
    let endReason = '';
    let sawRingingUi = false;
    let quietActiveUiStreak = 0;
    const ringStart = Date.now();

    while (Date.now() - ringStart < 42000) {
      const [uia, ringAcoustic] = await Promise.all([
        runWhatsAppUia('poll_call', displayName),
        sawRingingUi ? daemon.sendAndWait({ op: 'ring_listen', timeout: 0.38 }, 'ring_listen_done', { timeoutMs: 900 }) : Promise.resolve({ heard_hello: false })
      ]);
      const st = classifyWhatsAppCallState(uia);
      if (st.status === 'ringing' && !timeline.ringingAt) {
        timeline.ringingAt = Date.now();
      }
      if (st.status === 'connected') {
        connected = true;
        timeline.answeredAt = Date.now();
        break;
      }
      if (sawRingingUi && ringAcoustic?.heard_hello && st.hasCallUiControls) {
        // Acoustic "hello" onset right on ringing -> check one instant UIA verify or mark connected!
        connected = true;
        timeline.answeredAt = Date.now();
        break;
      }
      if (st.status === 'ended') {
        endReason = 'Call declined or missed.';
        break;
      }
      if (st.status === 'ringing') {
        sawRingingUi = true;
        quietActiveUiStreak = 0;
      } else if (st.status === 'active_call_ui' && sawRingingUi) {
        quietActiveUiStreak += 1;
        if (quietActiveUiStreak >= 2) {
          connected = true;
          timeline.answeredAt = Date.now();
          break;
        }
      } else if (sawRingingUi && st.status === 'idle') {
        endReason = 'Call window closed before answering.';
        break;
      }
      await new Promise((r) => setTimeout(r, 220));
    }

    if (!connected) {
      await hangUpWhatsAppCall(displayName).catch(() => {});
      timeline.endedAt = Date.now();
      const missReport = {
        ...timeline,
        attended: false,
        messageDelivered: false,
        callerReply: '',
        autoHungUp: true,
        reason: endReason || 'No answer'
      };
      saveLastCallReport(missReport);
      return {
        reply: `${displayName} call attend pannala machan (${endReason || 'no answer'}). Timing log saved.`,
        action: 'whatsapp_call_no_answer',
        report: missReport,
        verified: false
      };
    }

    // STEP 3: Active conversation immediately (<500ms) with pre-cached audio + streaming listen + auto hangup!
    if (taskId) updateTask(taskId, { status: 'Working', progress: 72, currentAction: `Talking to ${displayName}...` });
    const conv = await runActiveConversationSession({
      daemon,
      displayName,
      userName: settings.userName,
      relayMessage,
      greetingAudioFile: greetingFile,
      askPromptFile,
      closingByeFile,
      timeline,
      isIncoming: false
    });

    const fullReply = conv.callerReplies.join(' | ');
    const delaySec = timeline.pickupToVoiceMs !== null ? (timeline.pickupToVoiceMs / 1000).toFixed(2) : 'N/A';
    const report = {
      ...timeline,
      attended: true,
      messageDelivered: Boolean(timeline.firstVoiceAt),
      callerReply: fullReply,
      pickupDelaySec: delaySec,
      autoHungUp: conv.sigmaHungUp,
      callerHungUpFirst: conv.callerHungUp
    };
    saveLastCallReport(report);

    const summary = [
      `Call Report (${displayName}):`,
      `• Attend: Yes | Pickup->Voice delay: ${delaySec}s | Auto-cut: ${conv.sigmaHungUp ? 'Yes' : conv.callerHungUp ? 'Caller cut first' : 'No'}`,
      `• Message: "${relayMessage || spokenMsg}"`,
      `• ${displayName} Reply: ${fullReply ? `"${fullReply}"` : '(no reply spoken)'}`
    ].join('\n');

    if (taskId) completeTask(taskId, { reply: summary, verified: true, currentAction: 'Call completed' });
    return {
      reply: summary,
      action: 'whatsapp_call_relayed',
      report,
      verified: true
    };
  } finally {
    cleanupAssets();
  }
}

async function handleIncomingAutoAttend(st) {
  const settings = getSettings();
  const caller = st.caller || 'Unknown caller';
  const gate = shouldAutoAttendIncomingCall({ settings, caller, isVideo: st.isVideoCall });

  if (!gate.attend) {
    if (gate.reason === 'video_call_ignored') {
      const vMsg = `WhatsApp Video call from ${caller} (auto-attend skipped).`;
      if (settings.ttsEnabled && deps.speakFallback) deps.speakFallback(vMsg, settings.voiceName).catch(() => {});
    }
    return;
  }

  // Wait 2 rings / 4 seconds so Sivakumar can answer or cut first!
  await new Promise((r) => setTimeout(r, 4000));
  let uia = await runWhatsAppUia('auto_attend_check');
  let cur = classifyWhatsAppCallState(uia);
  if (cur.status !== 'incoming') return; // User already answered or declined!

  // Answer via UIA button (never hardcoded pixel coordinates) + verify timer + 1 retry
  let answered = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (cur.acceptBtn) {
      await runFreefallInput({ action: 'click', x: cur.acceptBtn.x, y: cur.acceptBtn.y, restore_cursor: true });
    }
    await new Promise((r) => setTimeout(r, 900));
    cur = classifyWhatsAppCallState(await runWhatsAppUia('verify_answer'));
    if (cur.status === 'connected' || (cur.hasCallUiControls && cur.status !== 'incoming')) {
      answered = true;
      break;
    }
  }
  if (!answered) {
    if (settings.ttsEnabled && deps.speakFallback) {
      deps.speakFallback('Enakku call attend panna mudiyala machan.', settings.voiceName).catch(() => {});
    }
    return;
  }

  const timeline = {
    recipient: caller,
    direction: 'incoming',
    callStartAt: Date.now(),
    answeredAt: Date.now(),
    firstVoiceAt: 0,
    pickupToVoiceMs: null,
    endedAt: 0
  };
  const daemon = new WhatsAppCallDaemon();
  const greetingText = buildAutoAttendGreeting({ userName: settings.userName });
  const byeText = `Sari, ${settings.userName || 'Sivakumar'} kitta solliduren. Bye!`;
  if (!preCachedAutoAttendWav || !fs.existsSync(preCachedAutoAttendWav)) {
    preCachedAutoAttendWav = await synthesizeToCache(greetingText, settings.voiceName);
  }
  const byeFile = await synthesizeToCache(byeText, settings.voiceName);
  await daemon.start();

  try {
    const conv = await runActiveConversationSession({
      daemon,
      displayName: caller,
      userName: settings.userName,
      relayMessage: '',
      greetingAudioFile: preCachedAutoAttendWav,
      askPromptFile: null,
      closingByeFile: byeFile,
      timeline,
      isIncoming: true
    });
    const fullReply = conv.callerReplies.join(' | ');
    const report = {
      ...timeline,
      attended: true,
      callerReply: fullReply,
      autoHungUp: conv.sigmaHungUp,
      pickupDelaySec: timeline.pickupToVoiceMs !== null ? (timeline.pickupToVoiceMs / 1000).toFixed(2) : 'N/A'
    };
    saveLastCallReport(report);
    const alertMsg = `${caller} call panninaanga: ${fullReply || 'edhum sollala'}`;
    deps.broadcastEvent?.('whatsapp_screen', { caller, message: alertMsg, report, timestamp: Date.now() });
    if (settings.ttsEnabled && deps.speakFallback) {
      deps.speakFallback(alertMsg, settings.voiceName).catch(() => {});
    }
  } finally {
    daemon.close();
    try { if (byeFile && fs.existsSync(byeFile)) fs.unlinkSync(byeFile); } catch {}
  }
}

export function startWhatsAppCallScreening() {
  if (screeningTimer) return true;
  // Pre-warm Auto-Attend greeting WAV when enabled
  const s = getSettings();
  if ((s.sigmaAutoAttend || s.whatsappCallScreeningEnabled) && !preCachedAutoAttendWav) {
    synthesizeToCache(buildAutoAttendGreeting({ userName: s.userName }), s.voiceName)
      .then((f) => { preCachedAutoAttendWav = f; })
      .catch(() => {});
  }
  screeningTimer = setInterval(async () => {
    if (screeningPollBusy) return;
    const settings = getSettings();
    if (!settings.sigmaAutoAttend && !settings.whatsappCallScreeningEnabled) {
      stopWhatsAppCallScreening();
      return;
    }
    screeningPollBusy = true;
    try {
      const uia = await runWhatsAppUia('screen_poll');
      const st = classifyWhatsAppCallState(uia);
      if (st.status === 'incoming') {
        const key = `${st.caller}`.toLowerCase();
        if (key !== lastScreenedCallKey || Date.now() - lastScreenedAt > 20000) {
          lastScreenedCallKey = key;
          lastScreenedAt = Date.now();
          await handleIncomingAutoAttend(st);
        }
      }
    } catch {} finally {
      screeningPollBusy = false;
    }
  }, 1500);
  screeningTimer.unref?.();
  return true;
}

export function stopWhatsAppCallScreening() {
  if (screeningTimer) {
    clearInterval(screeningTimer);
    screeningTimer = null;
  }
  lastScreenedCallKey = '';
}

export function getWhatsAppScreeningStatus() {
  const s = getSettings();
  return {
    enabled: Boolean(s.sigmaAutoAttend ?? s.whatsappCallScreeningEnabled),
    running: Boolean(screeningTimer)
  };
}

export function setWhatsAppScreeningEnabled(enabled) {
  updateSettings({ sigmaAutoAttend: Boolean(enabled), whatsappCallScreeningEnabled: Boolean(enabled) });
  if (enabled) startWhatsAppCallScreening();
  else stopWhatsAppCallScreening();
  return getWhatsAppScreeningStatus();
}
