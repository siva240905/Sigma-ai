import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  addBriefing,
  addContact,
  addNote,
  addTask,
  DATA_DIR,
  deleteContact,
  deleteNote,
  deleteTask,
  getBriefings,
  getProfile,
  getSettings,
  getState,
  importContactsBulk,
  ROOT_DIR,
  toggleTask,
  updateProfile,
  updateSettings
} from './lib/storage.js';
import {
  exchangeGoogleAuthCode,
  getGoogleAuthUrl,
  importContactsFromText,
  syncGoogleContacts
} from './lib/google-contacts.js';

const execFileAsync = promisify(execFile);
import { getTelemetry } from './lib/telemetry.js';
import {
  analyzeScreenFrame,
  bringOrbToFront,
  clearConversationMemory,
  consumeFirstWakeGreeting,
  findYouTubeVideo,
  getInstalledStartApps,
  getTimeGreeting,
  grantScreenPermission,
  observeScreenWithContext,
  openHudInDesktopBrowser,
  processAssistantInput,
  runShellCommand,
  setOrbTopmost,
  setPhoneDispatcher,
  transcribeAudioWithGemini
} from './lib/actions.js';
import { startCloudBrainLoop, stopCloudBrainLoop } from './lib/cloud-brain.js';
import { startLocalWakeEngine, stopLocalWakeEngine } from './lib/local-wake.js';
import { toThanglish } from './public/thanglish.js';
import { runFreefallInput, runSiriOrb, stopFreefallWorker } from './lib/jiwa.js';
import {
  getNotificationSummary,
  getRecentNotifications,
  receiveNotification,
  setNotificationDispatcher
} from './lib/notifications.js';
import {
  clearAllLearnedCorrections,
  deleteCorrectionByIdOrQuery
} from './lib/learning-memory.js';
import { deleteCorrectionRecord, getMemoryStats, listCorrectionRecords, listRecentMultiStepTasks } from './lib/memory-db.js';
import {
  configureTaskEngineDeps,
  getTaskEngineStatusReport,
  resumeInterruptedTasksOnStartup
} from './lib/task-engine.js';
import {
  checkGmailNow,
  getGmailMonitorStatus,
  startGmailMonitorLoop,
  stopGmailMonitorLoop,
  validateAppPassword
} from './lib/gmail-imap.js';
import {
  getTelegramBotStatus,
  isAuthorizedTelegramUser,
  sendTelegramDocument,
  sendTelegramTaskReport,
  sendTelegramTestMessage,
  setTelegramActivityHandler,
  setTelegramDesktopControl,
  setTelegramShutdownHandler,
  startTelegramBotLoop,
  stopTelegramBotLoop
} from './lib/telegram-bot.js';
import { configureTelegramFileDeps } from './lib/telegram-files.js';
import {
  getPipecatStatus,
  setPipecatEventCallback,
  startPipecatSidecar,
  stopPipecatSidecar,
  verifyPipecatInternalToken
} from './lib/pipecat-bridge.js';
import {
  getLoadedPluginCount,
  listPlugins,
  loadPlugins,
  setPluginEnabled
} from './lib/plugins.js';
import {
  completeTask,
  createTask,
  getMonitorSnapshot,
  resolveConfirmation,
  setOverlayStatus,
  taskEvents
} from './lib/task-monitor.js';
import {
  configureWhatsAppCallDeps,
  getLastWhatsAppCallReport,
  getWhatsAppScreeningStatus,
  setWhatsAppScreeningEnabled,
  startWhatsAppCallScreening,
  stopWhatsAppCallScreening
} from './lib/whatsapp-call.js';
import {
  deleteConversationRecord,
  ensureMemoryInitialized,
  getConversationOverview,
  listConversationRecords,
  searchLongTermMemories,
  startNewConversationSession,
  switchConversationSession
} from './lib/context-engine.js';

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 4 * 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function isLocalRequest(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function serveStatic(reqPath, res) {
  const safePath =
    reqPath === '/'
      ? '/index.html'
      : reqPath === '/phone'
        ? '/phone.html'
        : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(resolved).pipe(res);
}

async function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

let commandListener = null;
const sseClients = new Set();
const phoneClients = new Set();
let lastOrbTelemetry = { state: 'idle', detail: '', transcript: '', lastEvent: '', lastError: '', micLevel: 0, micBands: [], updatedAt: '' };
let activeSpeakProc = null;
let speakToken = 0;
let ttsWorkerProc = null;
let ttsWorkerPending = null;

function ensureWindowsTtsWorker() {
  if (process.platform !== 'win32') return null;
  if (ttsWorkerProc && !ttsWorkerProc.killed && ttsWorkerProc.exitCode === null) {
    return ttsWorkerProc;
  }
  const psScript = [
    '[Console]::InputEncoding=[System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Speech',
    '$s=[System.Speech.Synthesis.SpeechSynthesizer]::new()',
    '$s.SetOutputToDefaultAudioDevice()',
    '$winRtReady=$false; $taVoice=$null; $wrSynth=$null',
    'try{',
    '  $null=[Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]',
    '  $taVoice=[Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices | Where-Object { $_.Language -like "ta*" } | Select-Object -First 1',
    '  if($taVoice){ $wrSynth=[Windows.Media.SpeechSynthesis.SpeechSynthesizer]::new(); $wrSynth.Voice=$taVoice; $winRtReady=$true }',
    '}catch{}',
    'while(($line=[Console]::In.ReadLine()) -ne $null){',
    '  if(-not $line){ continue }',
    '  try{',
    '    $obj=$line | ConvertFrom-Json',
    '    $txt=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$obj.b64))',
    '    if($obj.tamil -and $winRtReady -and $wrSynth){',
    '      $op=$wrSynth.SynthesizeTextToStreamAsync($txt)',
    '      while($op.Status -eq "Started"){ Start-Sleep -Milliseconds 15 }',
    '      $stream=$op.GetResults()',
    '      $len=[int]$stream.Size',
    '      $reader=New-Object Windows.Storage.Streams.DataReader($stream.GetInputStreamAt(0))',
    '      $lop=$reader.LoadAsync($len); while($lop.Status -eq "Started"){ Start-Sleep -Milliseconds 10 }; $null=$lop.GetResults()',
    '      $bytes=New-Object byte[] $len; $reader.ReadBytes($bytes)',
    '      $ms=New-Object System.IO.MemoryStream(,$bytes)',
    '      $sp=New-Object System.Media.SoundPlayer($ms)',
    '      $sp.PlaySync()',
    '      $sp.Dispose(); $ms.Dispose(); $reader.Dispose(); $stream.Dispose()',
    '    }else{',
    '      $s.Rate=0',
    '      if($obj.voice){ try{ $s.SelectVoice([string]$obj.voice) }catch{} }',
    '      $s.Speak($txt)',
    '    }',
    '    [Console]::Out.WriteLine("DONE:" + [string]$obj.token)',
    '  }catch{',
    '    [Console]::Out.WriteLine("ERR:" + [string]$obj.token)',
    '  }',
    '}'
  ].join('; ');

  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
  );
  ttsWorkerProc = proc;
  let outBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() || '';
    for (const raw of lines) {
      const m = raw.trim().match(/^(?:DONE|ERR):(\d+)$/);
      if (m && ttsWorkerPending && String(ttsWorkerPending.token) === m[1]) {
        ttsWorkerPending.finish(true);
      }
    }
  });
  proc.on('exit', () => {
    if (ttsWorkerProc === proc) {
      ttsWorkerProc = null;
      if (ttsWorkerPending) ttsWorkerPending.finish(false);
    }
  });
  proc.on('error', () => {
    if (ttsWorkerProc === proc) {
      ttsWorkerProc = null;
      if (ttsWorkerPending) ttsWorkerPending.finish(false);
    }
  });
  return proc;
}

function stopWindowsSpeech() {
  speakToken += 1;
  const wasSpeaking = Boolean(ttsWorkerPending);
  if (ttsWorkerPending) {
    ttsWorkerPending.finish(false);
  }
  if (activeSpeakProc) {
    try { activeSpeakProc.kill(); } catch {}
    activeSpeakProc = null;
  }
  if (wasSpeaking && ttsWorkerProc) {
    try { ttsWorkerProc.kill(); } catch {}
    ttsWorkerProc = null;
  }
}

function speakOnWindows(text, voiceName = '') {
  const rawClean = String(text || '')
    .replace(/https?:\/\/\S+/gi, 'link')
    .replace(/[*_`#]/g, '')
    .trim()
    .slice(0, 900);
  const hasTamil = /[\u0B80-\u0BFF]/.test(rawClean);
  const clean = (hasTamil ? rawClean : toThanglish(rawClean)).trim();
  if (!clean) return Promise.resolve(true);

  console.log(`[SIGMA TTS] speaking${hasTamil ? ' (ta-IN)' : ''}: "${clean}"`);

  const prevPending = Boolean(ttsWorkerPending);
  stopWindowsSpeech();
  if (prevPending && ttsWorkerProc) {
    try { ttsWorkerProc.kill(); } catch {}
    ttsWorkerProc = null;
  }

  const myToken = speakToken;
  lastOrbTelemetry.state = 'speaking';
  lastOrbTelemetry.detail = 'SPEAKING';
  lastOrbTelemetry.updatedAt = new Date().toISOString();
  broadcastSseRole('orb', 'abort_wake', { timestamp: Date.now() });
  runSiriOrb({ op: 'state', state: 'speaking' }).catch(() => {});

  return new Promise((resolve) => {
    const worker = ensureWindowsTtsWorker();
    if (!worker || !worker.stdin.writable) {
      resolve(false);
      return;
    }
    let settled = false;
    let guard = null;
    const finish = (completed) => {
      if (settled) return;
      settled = true;
      if (guard) clearTimeout(guard);
      if (ttsWorkerPending?.token === myToken) ttsWorkerPending = null;
      resolve(Boolean(completed && myToken === speakToken));
    };
    ttsWorkerPending = { token: myToken, finish };
    guard = setTimeout(() => {
      if (ttsWorkerProc === worker) {
        try { worker.kill(); } catch {}
        ttsWorkerProc = null;
      }
      finish(true);
    }, Math.max(8000, Math.min(45000, clean.length * 140)));

    try {
      const payload = JSON.stringify({
        token: myToken,
        tamil: hasTamil,
        voice: String(voiceName || ''),
        b64: Buffer.from(clean, 'utf8').toString('base64')
      });
      worker.stdin.write(`${payload}\n`);
    } catch {
      finish(false);
    }
  });
}

function broadcastSse(eventName, payload) {
  const line = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(line);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastSseRole(role, eventName, payload) {
  const line = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  let delivered = 0;
  for (const client of sseClients) {
    if (client._sigmaRole !== role) continue;
    try {
      client.write(line);
      delivered += 1;
    } catch {
      sseClients.delete(client);
    }
  }
  return delivered;
}

taskEvents.on('status', (data) => broadcastSse('status', data));
taskEvents.on('task', (data) => broadcastSse('task', data));
taskEvents.on('confirmation', (data) => broadcastSse('confirmation', data));

export function getPhoneClientCount() {
  return phoneClients.size;
}

export function pushToPhone(payload) {
  const data = JSON.stringify(payload);
  let delivered = 0;
  for (const res of phoneClients) {
    try {
      res.write(`event: action\ndata: ${data}\n\n`);
      delivered++;
    } catch {
      phoneClients.delete(res);
    }
  }
  return { delivered };
}

setPhoneDispatcher(pushToPhone);

async function synthesizeSpeechToFile(text, voiceName = '') {
  const s = getSettings();
  const clean = String(text || '')
    .replace(/https?:\/\/\S+/gi, 'link')
    .replace(/[*_`#]/g, '')
    .trim()
    .slice(0, 900);
  if (!clean) return null;

  const voiceId = String(s.elevenLabsVoiceId || '').trim();
  if (s.elevenLabsApiKey && voiceId && Date.now() > (globalThis.__sigmaElCooldownUntil || 0)) {
    try {
      const elRes = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': s.elevenLabsApiKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg'
          },
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({
            text: clean,
            model_id: s.elevenLabsModel || 'eleven_flash_v2_5',
            voice_settings: { stability: 0.45, similarity_boost: 0.78 }
          })
        }
      );
      if (elRes.ok) {
        const buf = Buffer.from(await elRes.arrayBuffer());
        const outMp3 = path.join(os.tmpdir(), `sigma_wacall_${Date.now()}.mp3`);
        fs.writeFileSync(outMp3, buf);
        return outMp3;
      }
      if (elRes.status === 401 || elRes.status === 402 || elRes.status === 429) {
        globalThis.__sigmaElCooldownUntil = Date.now() + (elRes.status === 402 ? 86400000 : 600000);
      }
    } catch {}
  }

  if (process.platform === 'win32') {
    const outWav = path.join(os.tmpdir(), `sigma_wacall_${Date.now()}.wav`);
    const safeOut = outWav.replace(/'/g, "''");
    const safeVoice = String(voiceName || '').replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName System.Speech',
      '$s=[System.Speech.Synthesis.SpeechSynthesizer]::new()',
      safeVoice ? `try{ $s.SelectVoice('${safeVoice}') }catch{}` : '',
      `$s.SetOutputToWaveFile('${safeOut}')`,
      '$s.Rate=0',
      '$s.Speak($env:SIGMA_CALL_TTS)',
      '$s.Dispose()'
    ].filter(Boolean).join('; ');
    try {
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeout: 15000, windowsHide: true, env: { ...process.env, SIGMA_CALL_TTS: clean } }
      );
      if (fs.existsSync(outWav)) return outWav;
    } catch {}
  }
  return null;
}

export function triggerSigmaShutdown() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'manual-stop.flag'), String(Date.now()), 'utf8');
  } catch {}
  stopCloudBrainLoop();
  stopLocalWakeEngine();
  stopFreefallWorker();
  stopPipecatSidecar('shutdown').catch(() => {});
  stopWhatsAppCallScreening();
  stopGmailMonitorLoop();
  stopTelegramBotLoop();
  for (const res of sseClients) {
    try {
      res.write('event: shutdown\ndata: {"shutdown":true}\n\n');
      res.end();
    } catch {}
  }
  sseClients.clear();

  setTimeout(() => {
    const psClose =
      "Get-Process chrome,msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'SIGMA' } | ForEach-Object { [void]$_.CloseMainWindow() }";

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psClose],
      { windowsHide: true },
      () => {
        if (httpsServer) {
          try { httpsServer.close(); } catch {}
        }
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 500).unref();
      }
    );
  }, 800);
}

let httpsServer = null;
let activeHttpPort = Number(process.env.SIGMA_PORT || getSettings().port || 4242);
let activeHttpsPort = null;

function getCurrentLanIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips.sort();
}

async function ensureHttpsPfx() {
  const pfxPath = path.join(DATA_DIR, 'sigma-https.pfx');
  const cerPath = path.join(DATA_DIR, 'sigma-ca.cer');
  const metaPath = path.join(DATA_DIR, 'sigma-https-meta.json');
  const passphrase = 'sigma-local';
  const currentIps = getCurrentLanIps();

  try {
    if (fs.existsSync(pfxPath) && fs.existsSync(cerPath) && fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const ageDays = (Date.now() - Number(meta.createdAt || 0)) / (1000 * 60 * 60 * 24);
      if (ageDays < 180 && JSON.stringify(meta.ips || []) === JSON.stringify(currentIps)) {
        return { pfx: fs.readFileSync(pfxPath), passphrase };
      }
    }
  } catch {}

  const sanEntries = ['DNS=localhost', 'IPAddress=127.0.0.1', ...currentIps.map((ip) => `IPAddress=${ip}`)].join('&');
  const safePfx = pfxPath.replace(/'/g, "''");
  const safeCer = cerPath.replace(/'/g, "''");
  const psScript = [
    "$cert = New-SelfSignedCertificate -Subject 'CN=Sigma Local HTTPS' -CertStoreLocation 'Cert:\\CurrentUser\\My' -TextExtension @(\"2.5.29.19={text}CA=true&pathlength=0\",\"2.5.29.17={text}" + sanEntries + "\") -NotAfter (Get-Date).AddYears(3) -KeyExportPolicy Exportable",
    `$pw = ConvertTo-SecureString -String '${passphrase}' -Force -AsPlainText`,
    `Export-PfxCertificate -Cert $cert -FilePath '${safePfx}' -Password $pw | Out-Null`,
    `Export-Certificate -Cert $cert -FilePath '${safeCer}' | Out-Null`,
    'Remove-Item -Path $cert.PSPath -Force'
  ].join('; ');

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    { timeout: 15000, windowsHide: true }
  );
  fs.writeFileSync(metaPath, JSON.stringify({ ips: currentIps, createdAt: Date.now() }), 'utf8');
  return { pfx: fs.readFileSync(pfxPath), passphrase };
}

async function activateDesktopOrbRemote(mode = 'activate') {
  if (mode === 'deactivate') {
    stopWindowsSpeech();
    lastOrbTelemetry.state = 'idle';
    lastOrbTelemetry.transcript = '';
    lastOrbTelemetry.detail = 'SIGMA';
    lastOrbTelemetry.micLevel = 0;
    lastOrbTelemetry.micBands = [];
    lastOrbTelemetry.updatedAt = new Date().toISOString();
    runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
    broadcastSseRole('orb', 'stop_command', { timestamp: Date.now(), reason: 'telegram_deactivate' });
    return { ok: true, state: 'idle' };
  }

  const hasOrbBridge = [...sseClients].some((c) => c._sigmaRole === 'orb');
  if (!hasOrbBridge) {
    await bringOrbToFront({ activate: false, topmost: true, ensureOpen: true, port: activeHttpPort });
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      if ([...sseClients].some((c) => c._sigmaRole === 'orb')) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  } else {
    runSiriOrb({ op: 'show', port: activeHttpPort, topmost: true }).catch(() => {});
  }

  stopWindowsSpeech();
  lastOrbTelemetry.state = 'listening';
  lastOrbTelemetry.transcript = '';
  lastOrbTelemetry.detail = 'LISTENING';
  lastOrbTelemetry.updatedAt = new Date().toISOString();
  runSiriOrb({ op: 'show', port: activeHttpPort, topmost: true }).catch(() => {});
  runSiriOrb({ op: 'state', state: 'listening', transcript: '' }).catch(() => {});
  broadcastSseRole('orb', 'listen_command', { timestamp: Date.now(), source: 'telegram' });
  return { ok: true, state: 'listening' };
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;

  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-sigma-pin, X-Ultron-Phone, Authorization');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      const mem = process.memoryUsage();
      return sendJson(res, 200, {
        ok: true,
        assistant: 'Sigma',
        time: new Date().toISOString(),
        httpsPort: activeHttpsPort,
        rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
        heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
        pluginsLoaded: getLoadedPluginCount(),
        capabilities: ['tts', 'screen_capture', 'plugins', 'sqlite_memory', 'overlay', 'freefall']
      });
    }

    if (pathname === '/api/overlay/activate' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const source = String(body.source || 'click').toLowerCase();
      const hasOrbBridge = [...sseClients].some((c) => c._sigmaRole === 'orb');
      if (!hasOrbBridge) {
        await bringOrbToFront({ activate: false, topmost: true, ensureOpen: true, port: activeHttpPort });
        const deadline = Date.now() + 4500;
        while (Date.now() < deadline) {
          if ([...sseClients].some((c) => c._sigmaRole === 'orb')) break;
          await new Promise((r) => setTimeout(r, 150));
        }
      } else {
        runSiriOrb({ op: 'show', port: activeHttpPort, topmost: true }).catch(() => {});
      }
      if (source !== 'voice' && (lastOrbTelemetry.state === 'speaking' || lastOrbTelemetry.state === 'listening' || lastOrbTelemetry.state === 'thinking' || getPipecatStatus().running)) {
        const wasSpeaking = lastOrbTelemetry.state === 'speaking';
        stopWindowsSpeech();
        stopPipecatSidecar('pill_click_off').catch(() => {});
        if (wasSpeaking || lastOrbTelemetry.state === 'thinking' || lastOrbTelemetry.state === 'listening') {
          lastOrbTelemetry.state = 'idle';
          lastOrbTelemetry.transcript = '';
          lastOrbTelemetry.detail = 'SIGMA';
          lastOrbTelemetry.micLevel = 0;
          lastOrbTelemetry.micBands = [];
          runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
        }
        broadcastSseRole('orb', 'stop_command', { timestamp: Date.now(), reason: 'pill_click_off' });
        return sendJson(res, 200, { ok: true, toggled: 'stop_or_submit' });
      }
      if (source === 'voice' && (lastOrbTelemetry.state === 'speaking' || lastOrbTelemetry.state === 'listening')) {
        return sendJson(res, 200, { ok: true, alreadyActive: true });
      }
      const cur = getSettings();
      if (cur.usePipecatVoice !== false && cur.geminiApiKey) {
        const started = await startPipecatSidecar({ port: activeHttpPort, triggerSource: source });
        if (started.ok && started.wsUrl) {
          lastOrbTelemetry.state = 'listening';
          lastOrbTelemetry.transcript = 'கேக்குறேன் bro';
          lastOrbTelemetry.detail = 'LISTENING';
          runSiriOrb({ op: 'state', state: 'listening', transcript: 'கேக்குறேன் bro' }).catch(() => {});
          broadcastSseRole('orb', 'listen_command', {
            timestamp: Date.now(),
            pipecat: true,
            wsUrl: started.wsUrl
          });
          return sendJson(res, 200, { ok: true, activating: true, pipecat: true, wsUrl: started.wsUrl, metrics: started.metrics });
        }
        // Gemini Live failed / quota / model access error -> show exact error on Pill & fall back cleanly to classic Sigma voice
        const errMsg = started.reason || 'Gemini Live error — falling back';
        lastOrbTelemetry.state = 'error';
        lastOrbTelemetry.transcript = errMsg;
        lastOrbTelemetry.lastError = errMsg;
        runSiriOrb({ op: 'state', state: 'error', transcript: errMsg }).catch(() => {});
        await new Promise((r) => setTimeout(r, 900));
      }
      const firstGreeting = source !== 'click' && cur.ttsEnabled ? consumeFirstWakeGreeting(cur.userName) : null;
      sendJson(res, 200, { ok: true, activating: true, pipecat: false, needsGreeting: Boolean(firstGreeting) });
      if (firstGreeting) {
        broadcastSseRole('orb', 'abort_wake', { timestamp: Date.now() });
        const notCancelled = await speakOnWindows(firstGreeting, cur.voiceName);
        if (!notCancelled) return;
        await new Promise((r) => setTimeout(r, 220));
      }
      lastOrbTelemetry.state = 'listening';
      lastOrbTelemetry.transcript = '';
      lastOrbTelemetry.detail = 'LISTENING';
      runSiriOrb({ op: 'state', state: 'listening', transcript: '' }).catch(() => {});
      if (!body.fast || firstGreeting) {
        broadcastSseRole('orb', 'listen_command', { timestamp: Date.now(), pipecat: false });
      }
      return;
    }

    if (pathname === '/api/pipecat/status' && req.method === 'GET' && isLocalRequest(req)) {
      return sendJson(res, 200, getPipecatStatus());
    }

    if (pathname === '/api/pipecat/start' && req.method === 'POST' && isLocalRequest(req)) {
      const body = await readBody(req).catch(() => ({}));
      const resStart = await startPipecatSidecar({ port: activeHttpPort, triggerSource: body.source || 'api' });
      return sendJson(res, resStart.ok ? 200 : 503, resStart);
    }

    if (pathname === '/api/pipecat/stop' && req.method === 'POST' && isLocalRequest(req)) {
      const body = await readBody(req).catch(() => ({}));
      const resStop = await stopPipecatSidecar(body.reason || 'api_stop');
      lastOrbTelemetry.state = 'idle';
      lastOrbTelemetry.transcript = '';
      runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
      broadcastSseRole('orb', 'session_off', { timestamp: Date.now() });
      return sendJson(res, 200, resStop);
    }

    if (pathname === '/api/pipecat/execute' && req.method === 'POST') {
      if (!isLocalRequest(req)) {
        return sendJson(res, 403, { ok: false, error: 'Localhost only' });
      }
      const tokenHdr = req.headers['x-sigma-internal-token'];
      if (getPipecatStatus().running && !verifyPipecatInternalToken(tokenHdr)) {
        return sendJson(res, 401, { ok: false, error: 'Invalid sidecar token' });
      }
      const body = await readBody(req).catch(() => ({}));
      const goal = String(body.goal || '').trim();
      if (!goal) {
        return sendJson(res, 400, { ok: false, error: 'goal required' });
      }
      console.log(`[SIGMA PIPECAT] execute_sigma_task goal=${JSON.stringify(goal)}`);
      const result = await processAssistantInput(goal, {
        source: 'pipecat',
        waitForCompletion: true
      });
      if (result?.stopSession || result?.action === 'stop_listening') {
        lastOrbTelemetry.state = 'idle';
        lastOrbTelemetry.transcript = '';
        runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
      }
      return sendJson(res, 200, {
        ok: result?.verified !== false,
        verified: Boolean(result?.verified),
        action: result?.action || '',
        reply: result?.completionReport || result?.reply || '',
        spokenReply: result?.spokenReply || result?.reply || '',
        pendingConfirmation: result?.pendingConfirmation || null,
        needsConfirmation: Boolean(result?.pendingConfirmation),
        stopSession: Boolean(result?.stopSession || result?.action === 'stop_listening' || result?.shutdownSigma),
        errorReason: result?.verified === false ? (result?.errorReason || result?.reply || 'Failed') : ''
      });
    }

    if (pathname === '/api/shutdown' && req.method === 'POST' && isLocalRequest(req)) {
      sendJson(res, 200, { ok: true, shuttingDown: true });
      triggerSigmaShutdown();
      return;
    }

    if (pathname === '/sigma-ca.cer' && req.method === 'GET') {
      const cerPath = path.join(DATA_DIR, 'sigma-ca.cer');
      if (!fs.existsSync(cerPath)) return sendJson(res, 404, { error: 'Certificate not ready yet' });
      res.writeHead(200, {
        'Content-Type': 'application/pkix-cert',
        'Content-Disposition': 'attachment; filename="sigma-ca.cer"',
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(cerPath).pipe(res);
      return;
    }

    if (pathname === '/sigma.apk' && req.method === 'GET') {
      const candidates = [
        path.resolve(ROOT_DIR, '..', 'sigma-android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'),
        path.join(DATA_DIR, 'sigma-mobile.apk'),
        path.join(PUBLIC_DIR, 'sigma-mobile.apk')
      ];
      const apkPath = candidates.find((p) => fs.existsSync(p));
      if (!apkPath) return sendJson(res, 404, { error: 'Sigma Android APK not built yet' });
      const stat = fs.statSync(apkPath);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': stat.size,
        'Content-Disposition': 'attachment; filename="sigma-mobile.apk"',
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(apkPath).pipe(res);
      return;
    }

    if (pathname === '/api/phone/auth' && req.method === 'POST') {
      const body = await readBody(req);
      const s = getSettings();
      const valid = String(body.pin || '').trim() === String(s.phonePin);
      return sendJson(res, valid ? 200 : 401, { ok: valid, error: valid ? undefined : 'Invalid PIN' });
    }

    if (pathname === '/api/phone/events' && req.method === 'GET') {
      const s = getSettings();
      const pin = String(url.searchParams.get('pin') || req.headers['x-sigma-pin'] || '').trim();
      if (!isLocalRequest(req) && (!s.phonePin || pin !== String(s.phonePin))) {
        return sendJson(res, 401, { error: 'Phone PIN required' });
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write('event: ready\ndata: {"ok":true}\n\n');
      phoneClients.add(res);
      const pingTimer = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(pingTimer);
          phoneClients.delete(res);
        }
      }, 15000);
      req.on('close', () => {
        clearInterval(pingTimer);
        phoneClients.delete(res);
      });
      return;
    }

    if (pathname.startsWith('/v1/')) {
      const s = getSettings();
      const authHeader = String(req.headers['authorization'] || '').trim();
      const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const pin = String(req.headers['x-sigma-pin'] || req.headers['x-ultron-phone'] || bearer || '').trim();
      if (!isLocalRequest(req) && (!s.phonePin || pin !== String(s.phonePin))) {
        return sendJson(res, 401, { error: { message: 'Sigma PC PIN required' } });
      }

      if (pathname === '/v1/ultron/phone' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, assistant: 'Sigma', brain: 'sigma-pc', hasGeminiKey: Boolean(s.geminiApiKey) });
      }

      if (pathname === '/v1/ultron/phone/keys' && req.method === 'GET') {
        // Keep API keys safely on the PC; the phone calls /v1/chat/completions through Sigma PC Brain.
        return sendJson(res, 200, {});
      }

      if (pathname === '/v1/ultron/history' && req.method === 'GET') {
        return sendJson(res, 200, { entries: [] });
      }

      if (pathname === '/v1/ultron/history' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        const body = await readBody(req);
        if (!s.geminiApiKey) {
          return sendJson(res, 400, {
            error: { message: 'Sigma PC has no Gemini API key configured. Add it in Sigma PC Settings.' }
          });
        }
        const rawMessages = Array.isArray(body.messages) ? body.messages : [];
        const systemParts = [];
        const contents = [];
        for (const msg of rawMessages) {
          if (!msg || typeof msg !== 'object') continue;
          const role = String(msg.role || 'user');
          const parts = [];
          if (typeof msg.content === 'string') {
            if (msg.content) parts.push({ text: msg.content });
          } else if (Array.isArray(msg.content)) {
            for (const c of msg.content) {
              if (!c || typeof c !== 'object') continue;
              if (c.type === 'text' && c.text) {
                parts.push({ text: String(c.text) });
              } else if (c.type === 'image_url' && c.image_url?.url) {
                const match = String(c.image_url.url).match(/^data:([^;]+);base64,(.+)$/);
                if (match) parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
              }
            }
          }
          if (!parts.length) continue;
          if (role === 'system') {
            for (const p of parts) if (p.text) systemParts.push(p.text);
          } else {
            contents.push({ role: role === 'assistant' ? 'model' : 'user', parts });
          }
        }
        if (!contents.length) {
          contents.push({ role: 'user', parts: [{ text: 'Hello' }] });
        }

        const gemBody = {
          contents,
          generationConfig: {
            temperature: typeof body.temperature === 'number' ? body.temperature : 0.4,
            maxOutputTokens: Number(body.max_completion_tokens || body.max_tokens || 800)
          }
        };
        if (systemParts.length) {
          gemBody.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
        }

        const preferred = String(s.geminiModel || 'gemini-3.1-flash-lite').trim() || 'gemini-3.1-flash-lite';
        const candidates = [...new Set([preferred, 'gemini-2.5-flash', 'gemini-2.0-flash'])];
        let lastStatus = 502;
        let lastErr = 'Gemini request failed';
        let replyText = '';
        let usedModel = preferred;

        for (const model of candidates) {
          try {
            const gemUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(s.geminiApiKey)}`;
            const gemRes = await fetch(gemUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(gemBody),
              signal: AbortSignal.timeout(25000)
            });
            const rawText = await gemRes.text();
            if (!gemRes.ok) {
              lastStatus = gemRes.status;
              try {
                const parsedErr = JSON.parse(rawText);
                lastErr = parsedErr?.error?.message || `Gemini HTTP ${gemRes.status}`;
              } catch {
                lastErr = `Gemini HTTP ${gemRes.status}`;
              }
              if (gemRes.status === 404 || gemRes.status === 400 || gemRes.status === 429 || gemRes.status >= 500) {
                continue;
              }
              break;
            }
            const data = JSON.parse(rawText);
            const parts = data?.candidates?.[0]?.content?.parts || [];
            replyText = parts.map((p) => p?.text || '').join('').trim();
            usedModel = model;
            lastStatus = 200;
            break;
          } catch (err) {
            lastErr = err?.message || 'Network error calling Gemini';
          }
        }

        if (lastStatus !== 200) {
          return sendJson(res, lastStatus === 401 || lastStatus === 403 ? 401 : lastStatus === 429 ? 429 : 502, {
            error: { message: lastErr }
          });
        }

        if (body.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          });
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-sigma-${Date.now()}`,
              object: 'chat.completion.chunk',
              model: usedModel,
              choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-sigma-${Date.now()}`,
              object: 'chat.completion.chunk',
              model: usedModel,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        return sendJson(res, 200, {
          id: `chatcmpl-sigma-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: usedModel,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: replyText },
              finish_reason: 'stop'
            }
          ]
        });
      }

      return sendJson(res, 404, { error: { message: 'Unknown Sigma PC Brain endpoint' } });
    }

    if (pathname.startsWith('/api/') && pathname !== '/api/notify' && !isLocalRequest(req)) {
      const s = getSettings();
      const pin = String(req.headers['x-sigma-pin'] || '').trim();
      if (!s.phonePin || pin !== String(s.phonePin)) {
        return sendJson(res, 401, { error: 'Phone PIN required' });
      }
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      const role = url.searchParams.get('role') || 'overlay';
      if (role === 'orb') {
        for (const prev of sseClients) {
          if (prev._sigmaRole === 'orb') {
            try {
              prev.write('event: replaced\ndata: {"reason":"new_orb"}\n\n');
              prev.end();
            } catch {}
            sseClients.delete(prev);
          }
        }
        runFreefallInput({ action: 'orb_bridge' }).catch(() => {});
      }
      res._sigmaRole = role;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, snapshot: getMonitorSnapshot() })}\n\n`);
      sseClients.add(res);
      if (role === 'orb' && lastOrbTelemetry.state === 'listening') {
        try {
          res.write(`event: listen_command\ndata: ${JSON.stringify({ timestamp: Date.now(), catchup: true })}\n\n`);
        } catch {}
      }
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 20000);
      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === '/api/task/status' && req.method === 'GET') {
      return sendJson(res, 200, getMonitorSnapshot());
    }

    if (pathname === '/api/task/confirm' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.alwaysAllowScreen) {
        grantScreenPermission({ persist: true });
      }
      const resConfirm = await resolveConfirmation(body.id || '', Boolean(body.approved));
      return sendJson(res, 200, resConfirm);
    }

    if (pathname === '/api/status' && req.method === 'POST') {
      const body = await readBody(req);
      setOverlayStatus(String(body.status || 'Idle'), String(body.currentAction || ''));
      return sendJson(res, 200, { ok: true, ...getMonitorSnapshot() });
    }

    if (pathname === '/api/screen/observe' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.permissionGranted) {
        grantScreenPermission({ persist: Boolean(body.persistPermission) });
      }
      const task = createTask(body.prompt || `Observe ${body.scope === 'active' ? 'active window' : 'screen'}`, 'overlay');
      try {
        const result = await observeScreenWithContext({
          scope: body.scope === 'active' ? 'active' : 'full',
          prompt: body.prompt || '',
          taskId: task.id
        });
        completeTask(task.id, {
          reply: result.reply,
          verified: true,
          currentAction: `Observed ${result.activeWindow?.processName || 'screen'}`
        });
        return sendJson(res, 200, { ...result, taskId: task.id });
      } catch (err) {
        completeTask(task.id, {
          reply: `Screen observation failed: ${err.message}`,
          verified: false,
          error: err.message
        });
        return sendJson(res, 500, { error: err.message, taskId: task.id });
      }
    }

    if (pathname === '/api/play' && req.method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim();
      if (!q) return sendJson(res, 400, { error: 'Query q required' });
      const video = await findYouTubeVideo(q);
      return sendJson(res, 200, video);
    }

    if (pathname === '/api/telemetry' && req.method === 'GET') {
      const force = url.searchParams.get('force') === '1';
      const telemetry = await getTelemetry(force);
      return sendJson(res, 200, telemetry);
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, {
        ...getState(),
        briefings: getBriefings()
      });
    }

    if (pathname === '/api/profile' && req.method === 'GET') {
      return sendJson(res, 200, getProfile());
    }

    if (pathname === '/api/profile' && req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, updateProfile(body));
    }

    if (pathname === '/api/settings' && req.method === 'GET') {
      const s = getSettings();
      const lanIps = getCurrentLanIps();
      const primaryIp = lanIps[0] || '127.0.0.1';
      return sendJson(res, 200, {
        ...s,
        hasGeminiKey: Boolean(s.geminiApiKey),
        hasElevenLabsKey: Boolean(s.elevenLabsApiKey),
        hasElevenLabsVoice: Boolean(s.elevenLabsApiKey && s.elevenLabsVoiceId),
        hasGoogleContacts: Boolean(s.googleRefreshToken),
        hasGoogleClientConfig: Boolean(s.googleClientId && s.googleClientSecret),
        hasCloudBrain: Boolean(s.gistId && (s.gistToken || s.cloudBrainUrl)),
        hasGmailAppPassword: validateAppPassword(s.gmailImapAppPassword || s.smtpPassword || '').valid,
        gmailMonitor: getGmailMonitorStatus(),
        hasTelegramToken: Boolean(s.telegramBotToken),
        telegramBot: getTelegramBotStatus(),
        sigmaAutoAttend: Boolean(s.sigmaAutoAttend ?? s.whatsappCallScreeningEnabled),
        usePipecatVoice: s.usePipecatVoice !== false,
        pipecat: getPipecatStatus(),
        lastWhatsAppCallReport: getLastWhatsAppCallReport(),
        lanIps,
        notifyUrl: `http://${primaryIp}:${activeHttpPort}/api/notify`,
        geminiApiKey: s.geminiApiKey ? '••••••••' : '',
        elevenLabsApiKey: s.elevenLabsApiKey ? '••••••••' : '',
        smtpPassword: s.smtpPassword ? '••••••••' : '',
        gmailImapAppPassword: s.gmailImapAppPassword ? '••••••••' : '',
        telegramBotToken: s.telegramBotToken ? '••••••••' : '',
        gistToken: s.gistToken ? '••••••••' : '',
        googleClientSecret: s.googleClientSecret ? '••••••••' : '',
        googleRefreshToken: s.googleRefreshToken ? '••••••••' : '',
        phonePin: isLocalRequest(req) ? s.phonePin : '••••',
        notifySecret: isLocalRequest(req) ? s.notifySecret : '••••••••'
      });
    }

    if (pathname === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      const patch = {};
      if (typeof body.userName === 'string' && body.userName.trim()) {
        patch.userName = body.userName.trim().slice(0, 40);
      }
      if (typeof body.geminiModel === 'string' && body.geminiModel.trim()) {
        patch.geminiModel = body.geminiModel.trim();
      }
      if (typeof body.ttsEnabled === 'boolean') patch.ttsEnabled = body.ttsEnabled;
      if (typeof body.usePipecatVoice === 'boolean') {
        patch.usePipecatVoice = body.usePipecatVoice;
        if (!body.usePipecatVoice) {
          stopPipecatSidecar('toggle_off').catch(() => {});
        }
      }
      if (typeof body.pipecatModel === 'string' && body.pipecatModel.trim()) {
        patch.pipecatModel = body.pipecatModel.trim().slice(0, 80);
      }
      if (typeof body.pipecatVoice === 'string' && body.pipecatVoice.trim()) {
        patch.pipecatVoice = body.pipecatVoice.trim().slice(0, 40);
      }
      if (typeof body.whatsappCallScreeningEnabled === 'boolean') {
        setWhatsAppScreeningEnabled(body.whatsappCallScreeningEnabled);
      }
      if (typeof body.sigmaAutoAttend === 'boolean') {
        setWhatsAppScreeningEnabled(body.sigmaAutoAttend);
      }
      if (typeof body.speechLang === 'string' && body.speechLang.trim()) {
        patch.speechLang = body.speechLang.trim().slice(0, 20);
      }
      if (typeof body.accentColor === 'string' && /^#[0-9a-f]{6}$/i.test(body.accentColor.trim())) {
        patch.accentColor = body.accentColor.trim().toLowerCase();
        runSiriOrb({ op: 'state', accent: patch.accentColor }).catch(() => {});
      }
      if (typeof body.screenPermissionGranted === 'boolean') {
        patch.screenPermissionGranted = body.screenPermissionGranted;
      }
      if (typeof body.voiceName === 'string') {
        const cleanedVoice = body.voiceName.trim().slice(0, 80);
        patch.voiceName = /^(normal|default|reset|none)$/i.test(cleanedVoice) ? '' : cleanedVoice;
      }
      if (typeof body.elevenLabsVoiceId === 'string') {
        patch.elevenLabsVoiceId = body.elevenLabsVoiceId.trim().slice(0, 80);
      }
      if (typeof body.elevenLabsModel === 'string' && body.elevenLabsModel.trim()) {
        patch.elevenLabsModel = body.elevenLabsModel.trim().slice(0, 60);
      }
      if (typeof body.elevenLabsApiKey === 'string' && body.elevenLabsApiKey !== '••••••••') {
        patch.elevenLabsApiKey = body.elevenLabsApiKey.trim();
      }
      if (typeof body.wakeWordEnabled === 'boolean') patch.wakeWordEnabled = body.wakeWordEnabled;
      if (typeof body.clapWakeEnabled === 'boolean') patch.clapWakeEnabled = body.clapWakeEnabled;
      if (typeof body.clapCount === 'number' && (body.clapCount === 1 || body.clapCount === 2)) patch.clapCount = body.clapCount;
      if (['low', 'medium', 'high'].includes(body.clapSensitivity)) {
        patch.clapSensitivity = body.clapSensitivity;
      }
      if (body.inactivityTimeoutSec !== undefined && Number(body.inactivityTimeoutSec) >= 10) {
        patch.inactivityTimeoutSec = Math.max(10, Math.min(600, Math.round(Number(body.inactivityTimeoutSec))));
      }
      if (typeof body.city === 'string') {
        patch.city = body.city.trim().slice(0, 60);
      }
      if (['gmail', 'mailto', 'smtp'].includes(body.emailMode)) {
        patch.emailMode = body.emailMode;
      }
      if (typeof body.smtpEmail === 'string') patch.smtpEmail = body.smtpEmail.trim();
      if (typeof body.smtpHost === 'string' && body.smtpHost.trim()) {
        patch.smtpHost = body.smtpHost.trim();
      }
      if (body.smtpPort !== undefined && Number(body.smtpPort) > 0) {
        patch.smtpPort = Number(body.smtpPort);
      }
      if (typeof body.smtpPassword === 'string' && body.smtpPassword !== '••••••••') {
        patch.smtpPassword = body.smtpPassword;
      }
      if (typeof body.notifySecret === 'string' && body.notifySecret !== '••••••••' && body.notifySecret.trim()) {
        patch.notifySecret = body.notifySecret.trim().slice(0, 64);
      }
      if (typeof body.gmailImapEmail === 'string') {
        const nextMail = body.gmailImapEmail.trim();
        if (nextMail !== getSettings().gmailImapEmail) {
          patch.gmailLastUid = 0;
        }
        patch.gmailImapEmail = nextMail;
      }
      if (typeof body.gmailImapAppPassword === 'string' && body.gmailImapAppPassword !== '••••••••') {
        const rawPass = body.gmailImapAppPassword.trim();
        if (rawPass) {
          const check = validateAppPassword(rawPass);
          if (!check.valid) {
            return sendJson(res, 400, { ok: false, error: check.error });
          }
          patch.gmailImapAppPassword = check.compact;
        } else {
          patch.gmailImapAppPassword = '';
        }
      }
      if (typeof body.gmailImapEnabled === 'boolean') {
        patch.gmailImapEnabled = body.gmailImapEnabled;
      }
      if (typeof body.telegramBotToken === 'string' && body.telegramBotToken !== '••••••••') {
        patch.telegramBotToken = body.telegramBotToken.trim();
      }
      if (typeof body.telegramUserId === 'string') {
        patch.telegramUserId = body.telegramUserId.trim().slice(0, 64);
      }
      if (typeof body.telegramBotEnabled === 'boolean') {
        patch.telegramBotEnabled = body.telegramBotEnabled;
      } else if (
        (typeof body.telegramBotToken === 'string' && body.telegramBotToken.trim() && body.telegramBotToken !== '••••••••') ||
        (typeof body.telegramUserId === 'string' && body.telegramUserId.trim())
      ) {
        const curTg = getSettings();
        if (patch.telegramBotToken || curTg.telegramBotToken) {
          patch.telegramBotEnabled = true;
        }
      }
      if (typeof body.geminiApiKey === 'string' && body.geminiApiKey !== '••••••••') {
        patch.geminiApiKey = body.geminiApiKey.trim();
      }
      if (typeof body.googleClientId === 'string') {
        patch.googleClientId = body.googleClientId.trim();
      }
      if (typeof body.googleClientSecret === 'string' && body.googleClientSecret !== '••••••••') {
        patch.googleClientSecret = body.googleClientSecret.trim();
      }
      if (typeof body.cloudBrainUrl === 'string') {
        patch.cloudBrainUrl = body.cloudBrainUrl.trim().replace(/\/+$/, '');
      }
      if (typeof body.gistId === 'string') {
        patch.gistId = body.gistId.trim();
      }
      if (typeof body.gistToken === 'string' && body.gistToken !== '••••••••') {
        patch.gistToken = body.gistToken.trim();
      }
      const updated = updateSettings(patch);
      if (typeof body.gmailImapEnabled === 'boolean' || typeof body.gmailImapAppPassword === 'string' || typeof body.gmailImapEmail === 'string') {
        if (updated.gmailImapEnabled) {
          startGmailMonitorLoop();
        } else {
          stopGmailMonitorLoop();
        }
      }
      if (
        typeof body.telegramBotEnabled === 'boolean' ||
        typeof body.telegramBotToken === 'string' ||
        typeof body.telegramUserId === 'string'
      ) {
        if (updated.telegramBotEnabled) {
          startTelegramBotLoop().catch(() => {});
        } else {
          stopTelegramBotLoop();
        }
      }
      broadcastSse('settings', {
        wakeWordEnabled: Boolean(updated.wakeWordEnabled),
        clapWakeEnabled: Boolean(updated.clapWakeEnabled),
        ttsEnabled: Boolean(updated.ttsEnabled),
        usePipecatVoice: updated.usePipecatVoice !== false,
        whatsappCallScreeningEnabled: Boolean(updated.whatsappCallScreeningEnabled),
        sigmaAutoAttend: Boolean(updated.sigmaAutoAttend ?? updated.whatsappCallScreeningEnabled),
        inactivityTimeoutSec: Number(updated.inactivityTimeoutSec || 60),
        speechLang: updated.speechLang || 'ta-IN',
        accentColor: updated.accentColor || '#22d3ee',
        voiceName: updated.voiceName || '',
        hasElevenLabsVoice: Boolean(updated.elevenLabsApiKey && updated.elevenLabsVoiceId)
      });
      return sendJson(res, 200, {
        ...updated,
        hasGeminiKey: Boolean(updated.geminiApiKey),
        hasElevenLabsKey: Boolean(updated.elevenLabsApiKey),
        hasElevenLabsVoice: Boolean(updated.elevenLabsApiKey && updated.elevenLabsVoiceId),
        hasGoogleContacts: Boolean(updated.googleRefreshToken),
        hasGoogleClientConfig: Boolean(updated.googleClientId && updated.googleClientSecret),
        hasCloudBrain: Boolean(updated.gistId && (updated.gistToken || updated.cloudBrainUrl)),
        geminiApiKey: updated.geminiApiKey ? '••••••••' : '',
        elevenLabsApiKey: updated.elevenLabsApiKey ? '••••••••' : '',
        smtpPassword: updated.smtpPassword ? '••••••••' : '',
        gistToken: updated.gistToken ? '••••••••' : '',
        googleClientSecret: updated.googleClientSecret ? '••••••••' : '',
        googleRefreshToken: updated.googleRefreshToken ? '••••••••' : ''
      });
    }

    if (pathname === '/api/command' && req.method === 'POST') {
      const cmdStart = Date.now();
      const body = await readBody(req);
      console.log(`[SIGMA MIC] api_request /api/command source=${body.source || 'orb'} input=${JSON.stringify(body.input || '')}`);
      const result = await processAssistantInput(body.input, {
        source: body.source || 'orb',
        mode: body.mode || '',
        screenAuthorized: Boolean(body.screenAuthorized),
        conversationId: body.conversationId || ''
      });
      console.log(
        `[SIGMA MIC] api_response /api/command ${Date.now() - cmdStart}ms action=${result?.action || 'none'} reply=${JSON.stringify(result?.reply || '')}`
      );
      if (commandListener) commandListener(body.input, result, body.source || 'orb');
      const cur = getSettings();
      const elReady = Boolean(cur.elevenLabsApiKey && cur.elevenLabsVoiceId && Date.now() > (globalThis.__sigmaElCooldownUntil || 0));
      if (body.bridgeSpeak && cur.ttsEnabled && (result.spokenReply || result.reply)) {
        lastOrbTelemetry.state = 'speaking';
        lastOrbTelemetry.transcript = result.reply || '';
        lastOrbTelemetry.detail = 'SPEAKING';
        lastOrbTelemetry.micLevel = 0;
        lastOrbTelemetry.micBands = [];
        lastOrbTelemetry.updatedAt = new Date().toISOString();
        broadcastSseRole('orb', 'abort_wake', { timestamp: Date.now() });
        runSiriOrb({ op: 'state', state: 'speaking', transcript: result.reply || '', micLevel: 0, micBands: [] }).catch(() => {});
      }
      sendJson(res, 200, {
        ...result,
        hasElevenLabsVoice: elReady,
        screenPermissionGranted: Boolean(cur.screenPermissionGranted)
      });
      if (result.settingsChanged) {
        broadcastSse('settings', result.settingsChanged);
      }
      if (result.conversationId) {
        broadcastSse('conversation', {
          id: result.conversationId,
          title: result.conversationTitle || ''
        });
      }
      if (result.shutdownSigma) {
        stopWindowsSpeech();
        triggerSigmaShutdown();
        return;
      }
      if (body.bridgeSpeak && cur.ttsEnabled && (result.spokenReply || result.reply)) {
        const notCancelled = await speakOnWindows(result.spokenReply || result.reply, cur.voiceName);
        if (!notCancelled) return;
        if (result.continueListening && !result.stopSession) {
          await new Promise((r) => setTimeout(r, 500));
          lastOrbTelemetry.state = 'listening';
          lastOrbTelemetry.transcript = 'கேக்குறேன் bro';
          runSiriOrb({ op: 'state', state: 'listening', transcript: 'கேக்குறேன் bro' }).catch(() => {});
          broadcastSseRole('orb', 'listen_command', { timestamp: Date.now(), autoRelisten: true });
        } else {
          lastOrbTelemetry.state = 'idle';
          lastOrbTelemetry.transcript = '';
          runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
          broadcastSseRole('orb', result.stopSession ? 'session_off' : 'resume_wake', { timestamp: Date.now() });
        }
      }
      return;
    }

    if (pathname === '/api/speak' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const cur = getSettings();
      const text = String(body.text || '').trim();
      if (!text) return sendJson(res, 400, { error: 'text required' });
      const display = String(body.display || text).trim();
      lastOrbTelemetry.state = 'speaking';
      lastOrbTelemetry.transcript = display;
      lastOrbTelemetry.detail = 'SPEAKING';
      lastOrbTelemetry.updatedAt = new Date().toISOString();
      runSiriOrb({ op: 'state', state: 'speaking', transcript: display }).catch(() => {});
      sendJson(res, 200, { ok: true });
      if (cur.ttsEnabled) {
        await speakOnWindows(text, cur.voiceName);
      } else {
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (body.endState === 'idle') {
        lastOrbTelemetry.state = 'idle';
        lastOrbTelemetry.transcript = '';
        lastOrbTelemetry.detail = 'SIGMA';
        runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
      }
      return;
    }

    if (pathname === '/api/whatsapp/screening' && req.method === 'GET') {
      return sendJson(res, 200, getWhatsAppScreeningStatus());
    }

    if (pathname === '/api/whatsapp/screening' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const st = setWhatsAppScreeningEnabled(Boolean(body.enabled));
      broadcastSse('settings', { whatsappCallScreeningEnabled: st.enabled });
      return sendJson(res, 200, st);
    }

    if (pathname === '/api/tts' && req.method === 'POST') {
      const body = await readBody(req);
      const s = getSettings();
      const voiceId = String(body.voiceId || s.elevenLabsVoiceId || '').trim();
      const spokenText = String(body.text || '')
        .replace(/https?:\/\/\S+/gi, 'link')
        .replace(/[*_`#]/g, '')
        .trim()
        .slice(0, 1200);
      if (!spokenText) {
        return sendJson(res, 400, { error: 'Text is required' });
      }

      if (s.elevenLabsApiKey && voiceId && Date.now() > (globalThis.__sigmaElCooldownUntil || 0)) {
        try {
          const elRes = await fetch(
            `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
            {
              method: 'POST',
              headers: {
                'xi-api-key': s.elevenLabsApiKey,
                'Content-Type': 'application/json',
                Accept: 'audio/mpeg'
              },
              signal: AbortSignal.timeout(10000),
              body: JSON.stringify({
                text: spokenText,
                model_id: s.elevenLabsModel || 'eleven_flash_v2_5',
                voice_settings: { stability: 0.45, similarity_boost: 0.78 }
              })
            }
          );
          if (elRes.ok) {
            const audioBuf = Buffer.from(await elRes.arrayBuffer());
            res.writeHead(200, {
              'Content-Type': 'audio/mpeg',
              'Content-Length': audioBuf.length,
              'Cache-Control': 'no-store'
            });
            res.end(audioBuf);
            return;
          }
          if (elRes.status === 401 || elRes.status === 402 || elRes.status === 429) {
            globalThis.__sigmaElCooldownUntil = Date.now() + (elRes.status === 402 ? 86400000 : 600000);
          }
        } catch {}
      }

      // Reliable local Windows System.Speech WAV fallback
      const cache = (globalThis.__sigmaWavCache ||= new Map());
      let wavBuf = cache.get(spokenText);
      if (!wavBuf) {
        const ps = [
          'Add-Type -AssemblyName System.Speech',
          '$s=[System.Speech.Synthesis.SpeechSynthesizer]::new()',
          '$ms=[IO.MemoryStream]::new()',
          '$s.SetOutputToWaveStream($ms)',
          '$s.Rate=1',
          '$s.Speak($env:SIGMA_TTS_TEXT)',
          '[Convert]::ToBase64String($ms.ToArray())',
          '$s.Dispose(); $ms.Dispose()'
        ].join('; ');
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
          { timeout: 10000, windowsHide: true, env: { ...process.env, SIGMA_TTS_TEXT: spokenText } }
        );
        wavBuf = Buffer.from(stdout.trim(), 'base64');
        if (spokenText.length <= 120) {
          cache.set(spokenText, wavBuf);
          if (cache.size > 16) cache.delete(cache.keys().next().value);
        }
      }
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': wavBuf.length,
        'Cache-Control': 'no-store'
      });
      res.end(wavBuf);
      return;
    }

    if (pathname === '/api/shutdown' && req.method === 'POST') {
      const reply = { reply: 'Powering down Sigma systems.', action: 'shutdown_sigma', shutdownSigma: true };
      sendJson(res, 200, reply);
      triggerSigmaShutdown();
      return;
    }

    if (pathname === '/api/open-browser' && req.method === 'POST') {
      const launched = await openHudInDesktopBrowser(activeHttpPort, 'orb', { forceReopen: false });
      return sendJson(res, 200, { ok: true, launched });
    }

    if (pathname === '/api/orb/front' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const resOrb = await bringOrbToFront({
        activate: body.activate !== false,
        topmost: body.topmost !== false,
        ensureOpen: body.ensureOpen !== false,
        port: activeHttpPort
      });
      return sendJson(res, 200, { ok: true, ...resOrb });
    }

    if (pathname === '/api/orb/back' && req.method === 'POST') {
      const resOrb = await setOrbTopmost(false);
      return sendJson(res, 200, { ok: true, ...resOrb });
    }

    if (pathname === '/api/orb/state' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      if (ttsWorkerPending && (body.state === 'listening' || typeof body.micLevel === 'number') && body.lastEvent !== 'mic_listening') {
        return sendJson(res, 200, { ok: true, ignoredDuringSpeech: true });
      }
      const siriPatch = {};
      if (body.state) {
        lastOrbTelemetry.state = String(body.state);
        siriPatch.state = body.state;
        if (lastOrbTelemetry.state === 'idle' && typeof body.transcript !== 'string') {
          lastOrbTelemetry.transcript = '';
          siriPatch.transcript = '';
        }
        if (lastOrbTelemetry.state !== 'listening') {
          lastOrbTelemetry.micLevel = 0;
          lastOrbTelemetry.micBands = [];
          siriPatch.micLevel = 0;
          siriPatch.micBands = [];
        }
      }
      if (typeof body.transcript === 'string') {
        lastOrbTelemetry.transcript = body.transcript;
        siriPatch.transcript = body.transcript;
      }
      if (typeof body.micLevel === 'number' && Number.isFinite(body.micLevel)) {
        lastOrbTelemetry.micLevel = Math.max(0, Math.min(1, body.micLevel));
        siriPatch.micLevel = lastOrbTelemetry.micLevel;
      }
      if (Array.isArray(body.micBands)) {
        lastOrbTelemetry.micBands = body.micBands.slice(0, 13).map((v) => Math.max(0, Math.min(1, Number(v) || 0)));
        siriPatch.micBands = lastOrbTelemetry.micBands;
      }
      if (siriPatch.state || typeof siriPatch.transcript === 'string' || typeof siriPatch.micLevel === 'number') {
        runSiriOrb({ op: 'state', ...siriPatch }).catch(() => {});
      }
      if (typeof body.lastEvent === 'string') {
        lastOrbTelemetry.lastEvent = body.lastEvent;
        if (
          /^(?:mic_|api_|speech_)/.test(body.lastEvent)
        ) {
          console.log(`[SIGMA MIC] ${body.lastEvent}${body.detail ? ` | ${body.detail}` : ''}${body.lastError ? ` | err=${body.lastError}` : ''}`);
        }
      }
      if (typeof body.lastError === 'string') lastOrbTelemetry.lastError = body.lastError;
      if (typeof body.detail === 'string') lastOrbTelemetry.detail = body.detail;
      lastOrbTelemetry.updatedAt = new Date().toISOString();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/orb/status' && req.method === 'GET') {
      return sendJson(res, 200, {
        ...lastOrbTelemetry,
        accentColor: getSettings().accentColor || '#22d3ee',
        orbClients: [...sseClients].filter((c) => c._sigmaRole === 'orb').length
      });
    }

    if (pathname === '/api/memory/clear' && req.method === 'POST') {
      const nextConv = clearConversationMemory();
      broadcastSse('conversation', { id: nextConv.id, title: nextConv.title });
      return sendJson(res, 200, { ok: true, conversation: nextConv });
    }

    if (pathname === '/api/conversations' && req.method === 'GET') {
      ensureMemoryInitialized();
      const overview = getConversationOverview();
      return sendJson(res, 200, {
        activeConversation: overview.conversation,
        messages: overview.messages,
        conversations: listConversationRecords(25),
        stats: overview.stats
      });
    }

    if (pathname === '/api/conversations' && req.method === 'POST') {
      const body = await readBody(req);
      const act = String(body.action || 'new').toLowerCase();
      if (act === 'switch' && body.id) {
        const switched = switchConversationSession(body.id);
        if (!switched) return sendJson(res, 404, { error: 'Conversation not found' });
        const ov = getConversationOverview(switched.id);
        broadcastSse('conversation', { id: switched.id, title: switched.title });
        return sendJson(res, 200, {
          ok: true,
          activeConversation: ov.conversation,
          messages: ov.messages,
          conversations: listConversationRecords(25)
        });
      }
      if (act === 'delete' && body.id) {
        const deleted = deleteConversationRecord(body.id);
        const ov = getConversationOverview();
        broadcastSse('conversation', { id: ov.conversation.id, title: ov.conversation.title });
        return sendJson(res, 200, {
          ok: deleted,
          activeConversation: ov.conversation,
          messages: ov.messages,
          conversations: listConversationRecords(25)
        });
      }
      const created = startNewConversationSession(body.title || 'New Conversation');
      broadcastSse('conversation', { id: created.id, title: created.title });
      return sendJson(res, 201, {
        ok: true,
        activeConversation: created,
        messages: [],
        conversations: listConversationRecords(25)
      });
    }

    if (pathname.startsWith('/api/conversations/') && req.method === 'GET') {
      const id = decodeURIComponent(pathname.slice('/api/conversations/'.length));
      const ov = getConversationOverview(id);
      if (!ov.conversation) return sendJson(res, 404, { error: 'Conversation not found' });
      return sendJson(res, 200, ov);
    }

    if (pathname === '/api/memory/search' && req.method === 'GET') {
      const q = url.searchParams.get('q') || '';
      return sendJson(res, 200, { memories: searchLongTermMemories(q, { limit: 15 }) });
    }

    if (pathname === '/api/learning' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        corrections: listCorrectionRecords({ limit: 100 }),
        stats: getMemoryStats()
      });
    }

    if (pathname === '/api/learning/clear' && req.method === 'POST') {
      const cleared = clearAllLearnedCorrections();
      return sendJson(res, 200, { ok: true, cleared });
    }

    if (pathname === '/api/tasks/universal' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        status: getTaskEngineStatusReport(),
        tasks: listRecentMultiStepTasks(15)
      });
    }

    if (pathname.startsWith('/api/learning/') && req.method === 'DELETE') {
      const idOrQuery = decodeURIComponent(pathname.slice('/api/learning/'.length));
      const numericId = Number(idOrQuery);
      if (Number.isInteger(numericId) && numericId > 0) {
        const ok = deleteCorrectionRecord(numericId);
        return sendJson(res, 200, { ok, deletedCount: ok ? 1 : 0 });
      }
      const deleted = deleteCorrectionByIdOrQuery(idOrQuery);
      return sendJson(res, 200, { ok: deleted.deletedCount > 0, ...deleted });
    }

    if (pathname === '/api/screen/analyze' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.imageBase64) {
        return sendJson(res, 400, { error: 'Screen frame required' });
      }
      const result = await analyzeScreenFrame(body.imageBase64, body.mimeType, body.prompt);
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/contacts' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.name?.trim()) return sendJson(res, 400, { error: 'Contact name required' });
      return sendJson(res, 201, addContact(body));
    }

    if (pathname === '/api/contacts/import' && req.method === 'POST') {
      const body = await readBody(req);
      if (Array.isArray(body.contacts)) {
        const result = importContactsBulk(body.contacts);
        return sendJson(res, 200, { ok: true, format: 'picker', ...result });
      }
      if (typeof body.rawText === 'string' && body.rawText.trim()) {
        const result = importContactsFromText(body.rawText, body.fileName || '');
        return sendJson(res, 200, { ok: true, ...result });
      }
      return sendJson(res, 400, { error: 'Provide contacts array or rawText (.csv/.vcf)' });
    }

    if (pathname === '/api/google/contacts/status' && req.method === 'GET') {
      const s = getSettings();
      return sendJson(res, 200, {
        connected: Boolean(s.googleRefreshToken),
        hasClientConfig: Boolean(s.googleClientId && s.googleClientSecret),
        lastSyncAt: s.googleLastSyncAt || '',
        contactsCount: getState().contacts.length
      });
    }

    if (pathname === '/api/google/contacts/auth' && req.method === 'GET') {
      const s = getSettings();
      const host = req.headers.host || `127.0.0.1:${s.port || 4242}`;
      const redirectUri = `http://${host.split(':')[0] === 'localhost' ? host : `127.0.0.1:${s.port || 4242}`}/api/google/contacts/callback`;
      if (!s.googleClientId || !s.googleClientSecret) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#07131e;color:#d9f5ff;padding:28px;max-width:680px;margin:auto">` +
            `<h2>Connect Google Contacts to Sigma</h2>` +
            `<p><b>Easiest (no setup):</b> On your phone tap <b>SYNC</b> in Sigma Mobile, or export Google Contacts from <a href="https://contacts.google.com" style="color:#5ef2ff">contacts.google.com</a> (Export &rarr; Google CSV / vCard) and run <code>import contacts &lt;path&gt;</code> in Sigma Command Prompt.</p>` +
            `<p><b>Live Google OAuth Sync:</b> Create a Desktop/Web OAuth Client ID in Google Cloud Console (enable <i>Google People API</i>), add authorized redirect URI <code>${redirectUri}</code>, then run <code>contacts setup</code> in Sigma Command Prompt.</p>` +
            `</body></html>`
        );
        return;
      }
      const authUrl = getGoogleAuthUrl(redirectUri);
      res.writeHead(302, { Location: authUrl });
      res.end();
      return;
    }

    if (pathname === '/api/google/contacts/callback' && req.method === 'GET') {
      const s = getSettings();
      const code = url.searchParams.get('code') || '';
      const err = url.searchParams.get('error') || '';
      if (err || !code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<h3>Google Contacts authorization failed: ${err || 'missing code'}</h3>`);
        return;
      }
      const host = req.headers.host || `127.0.0.1:${s.port || 4242}`;
      const redirectUri = `http://${host.split(':')[0] === 'localhost' ? host : `127.0.0.1:${s.port || 4242}`}/api/google/contacts/callback`;
      const summary = await exchangeGoogleAuthCode(code, redirectUri);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#07131e;color:#d9f5ff;padding:32px;text-align:center">` +
          `<h2>Google Contacts Connected!</h2>` +
          `<p>Imported <b>${summary.added}</b> new and updated <b>${summary.updated}</b> contacts (Total in Sigma: <b>${summary.contactsCount}</b>).</p>` +
          `<p>You can close this tab now.</p></body></html>`
      );
      return;
    }

    if (pathname === '/api/google/contacts/sync' && req.method === 'POST') {
      const summary = await syncGoogleContacts();
      return sendJson(res, 200, { ok: true, ...summary });
    }

    if (pathname.startsWith('/api/contacts/') && req.method === 'DELETE') {
      const id = pathname.slice('/api/contacts/'.length);
      return sendJson(res, 200, { deleted: deleteContact(id) });
    }

    if (pathname === '/api/transcribe' && req.method === 'POST') {
      const t0 = Date.now();
      const body = await readBody(req);
      if (!body.audioBase64) {
        return sendJson(res, 400, { error: 'Audio payload required', code: 'EMPTY_AUDIO' });
      }
      const s = getSettings();
      if (!s.geminiApiKey) {
        return sendJson(res, 400, { error: 'Gemini API key is missing', code: 'MISSING_GEMINI_KEY' });
      }
      try {
        const transcript = await transcribeAudioWithGemini(body.audioBase64, body.mimeType || 'audio/webm');
        const ms = Date.now() - t0;
        const cleanTx = String(transcript || '').trim();
        console.log(`[SIGMA MIC] transcribe ${ms}ms (${Math.round((body.audioBase64.length * 3) / 4)}B) -> "${cleanTx}"`);
        return sendJson(res, 200, { ok: true, transcript: cleanTx, ms });
      } catch (err) {
        const msg = String(err?.message || 'Transcription failed');
        const code =
          err?.code ||
          (/timeout|network|fetch|enotfound|econnrefused/i.test(msg)
            ? 'NETWORK_ERROR'
            : /503|429|busy/i.test(msg)
              ? 'GEMINI_BUSY'
              : 'TRANSCRIBE_ERROR');
        console.log(`[SIGMA MIC] transcribe_error ${Date.now() - t0}ms code=${code} msg=${msg}`);
        return sendJson(res, code === 'MISSING_GEMINI_KEY' ? 400 : 503, { error: msg, code });
      }
    }

    if (pathname === '/api/voice/audio' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.audioBase64) {
        return sendJson(res, 400, { error: 'Audio payload required' });
      }
      const transcript = await transcribeAudioWithGemini(body.audioBase64, body.mimeType);
      if (!transcript) {
        return sendJson(res, 200, {
          transcript: '',
          reply: "I didn't catch that. Please try speaking clearly.",
          action: 'voice_empty'
        });
      }
      const result = await processAssistantInput(transcript, { source: body.source || 'phone', mode: body.mode || '' });
      if (commandListener) commandListener(transcript, result, body.source || 'phone');
      const cur = getSettings();
      sendJson(res, 200, { transcript, ...result });
      if (result.shutdownSigma) {
        stopWindowsSpeech();
        triggerSigmaShutdown();
        return;
      }
      if (body.bridgeSpeak && cur.ttsEnabled && (result.spokenReply || result.reply)) {
        const notCancelled = await speakOnWindows(result.spokenReply || result.reply, cur.voiceName);
        if (!notCancelled) return;
        if (result.continueListening && !result.stopSession) {
          await new Promise((r) => setTimeout(r, 500));
          lastOrbTelemetry.state = 'listening';
          lastOrbTelemetry.transcript = 'கேக்குறேன் bro';
          runSiriOrb({ op: 'state', state: 'listening', transcript: 'கேக்குறேன் bro' }).catch(() => {});
          broadcastSseRole('orb', 'listen_command', { timestamp: Date.now(), autoRelisten: true });
        } else {
          lastOrbTelemetry.state = 'idle';
          lastOrbTelemetry.transcript = '';
          runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
          broadcastSseRole('orb', result.stopSession ? 'session_off' : 'resume_wake', { timestamp: Date.now() });
        }
      }
      return;
    }

    if (pathname === '/api/speak' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const cur = getSettings();
      const text = String(body.text || '').trim();
      if (!text) return sendJson(res, 400, { error: 'text required' });
      const display = String(body.display || text).trim();
      lastOrbTelemetry.state = 'speaking';
      lastOrbTelemetry.transcript = display;
      lastOrbTelemetry.detail = 'SPEAKING';
      lastOrbTelemetry.updatedAt = new Date().toISOString();
      runSiriOrb({ op: 'state', state: 'speaking', transcript: display }).catch(() => {});
      sendJson(res, 200, { ok: true });
      if (cur.ttsEnabled) {
        await speakOnWindows(text, cur.voiceName);
      } else {
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (body.endState === 'idle') {
        lastOrbTelemetry.state = 'idle';
        lastOrbTelemetry.transcript = '';
        lastOrbTelemetry.detail = 'SIGMA';
        runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
      }
      return;
    }

    if (pathname === '/api/shell' && req.method === 'POST') {
      const body = await readBody(req);
      const result = await runShellCommand(body.command || '');
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/notes' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.text?.trim()) return sendJson(res, 400, { error: 'Note text required' });
      return sendJson(res, 201, addNote(body.text));
    }

    if (pathname.startsWith('/api/notes/') && req.method === 'DELETE') {
      const id = pathname.slice('/api/notes/'.length);
      return sendJson(res, 200, { deleted: deleteNote(id) });
    }

    if (pathname === '/api/tasks' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.title?.trim()) return sendJson(res, 400, { error: 'Task title required' });
      return sendJson(res, 201, addTask(body.title));
    }

    if (pathname.startsWith('/api/tasks/') && req.method === 'PATCH') {
      const id = pathname.slice('/api/tasks/'.length);
      const body = await readBody(req);
      const task = toggleTask(id, body.done);
      return task ? sendJson(res, 200, task) : sendJson(res, 404, { error: 'Task not found' });
    }

    if (pathname.startsWith('/api/tasks/') && req.method === 'DELETE') {
      const id = pathname.slice('/api/tasks/'.length);
      return sendJson(res, 200, { deleted: deleteTask(id) });
    }

    if (pathname === '/api/briefings' && req.method === 'GET') {
      return sendJson(res, 200, getBriefings());
    }

    if (pathname === '/api/briefings' && req.method === 'POST') {
      const body = await readBody(req);
      const item = addBriefing(body);
      return sendJson(res, 201, item);
    }

    if (pathname === '/api/plugins' && req.method === 'GET') {
      return sendJson(res, 200, { plugins: await listPlugins() });
    }

    if (pathname === '/api/plugins/toggle' && req.method === 'POST') {
      const body = await readBody(req);
      const updated = await setPluginEnabled(body.name, Boolean(body.enabled));
      if (!updated) return sendJson(res, 404, { error: 'Plugin not found' });
      return sendJson(res, 200, { ok: true, plugin: updated });
    }

    if (pathname === '/api/plugins/reload' && req.method === 'POST') {
      await loadPlugins(true);
      return sendJson(res, 200, { ok: true, plugins: await listPlugins() });
    }

    if (pathname === '/favicon.ico' && req.method === 'GET') {
      const icoPath = path.join(ROOT_DIR, 'assets', 'sigma.ico');
      if (fs.existsSync(icoPath)) {
        res.writeHead(200, { 'Content-Type': 'image/x-icon' });
        fs.createReadStream(icoPath).pipe(res);
        return;
      }
    }

    if (pathname === '/api/notify' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const s = getSettings();
      const sentSecret = String(body.secret || req.headers['x-notify-secret'] || '').trim();
      if (!s.notifySecret || sentSecret !== String(s.notifySecret)) {
        console.log('[SIGMA NOTIFY] rejected request: invalid secret');
        return sendJson(res, 401, { ok: false, error: 'Invalid secret key' });
      }
      const result = await receiveNotification({
        app: body.app,
        title: body.title,
        text: body.text,
        source: body.source || 'phone',
        important: body.important !== false,
        silent: Boolean(body.silent)
      });
      console.log(`[SIGMA NOTIFY] ${result.duplicate ? 'duplicate skipped' : 'accepted'}: ${body.app} | ${body.title}`);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === '/api/notify/test' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const result = await receiveNotification({
        app: body.app || 'WhatsApp',
        title: body.title || 'அம்மா',
        text: body.text || 'சாப்பிட்டியா?',
        source: 'test',
        important: true,
        silent: false
      });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/notifications/summary' && req.method === 'GET') {
      return sendJson(res, 200, {
        ...getNotificationSummary({ limit: 8, forVoice: false }),
        recent: getRecentNotifications(12),
        gmail: getGmailMonitorStatus()
      });
    }

    if (pathname === '/api/gmail/check' && req.method === 'POST') {
      const resMail = await checkGmailNow();
      return sendJson(res, resMail.ok ? 200 : 400, resMail);
    }

    if (pathname === '/api/telegram/status' && req.method === 'GET') {
      return sendJson(res, 200, getTelegramBotStatus());
    }

    if (pathname === '/api/whatsapp/call-report' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, report: getLastWhatsAppCallReport() });
    }

    if (pathname === '/api/telegram/test' && req.method === 'POST') {
      try {
        const resTg = await sendTelegramTestMessage();
        return sendJson(res, resTg.ok ? 200 : 400, resTg);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || 'Telegram test failed' });
      }
    }

    if (req.method === 'GET') {
      if (pathname === '/settings') {
        return serveStatic('/settings.html', res);
      }
      if ((pathname === '/' || pathname === '/index.html') && url.searchParams.get('bridge') !== '1') {
        runSiriOrb({ op: 'show', port: activeHttpPort, topmost: true, accent: getSettings().accentColor || '#22d3ee' }).catch(() => {});
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><title>Sigma Pill</title></head>' +
            '<body style="margin:0;background:#000;color:#94a3b8;font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh">' +
            '<div style="text-align:center">Sigma Pill only mode is active on your desktop.<br><small>This browser page has been removed; you can close this tab.</small></div>' +
            '<script>try{window.close();}catch{}</script></body></html>'
        );
        return;
      }
      return serveStatic(pathname, res);
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
}

const server = http.createServer(handleRequest);

export async function startServer({ port: customPort, httpsPort: customHttpsPort, quiet = false, onCommand = null } = {}) {
  commandListener = onCommand;
  const settings = getSettings();
  const listenPort = Number(customPort || process.env.SIGMA_PORT || settings.port || 4242);
  activeHttpPort = listenPort;
  const listenHttpsPort = Number(customHttpsPort || process.env.SIGMA_HTTPS_PORT || settings.httpsPort || 4443);
  const listenHost = process.env.SIGMA_HOST || settings.bindHost || '0.0.0.0';

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, () => {
      server.removeListener('error', reject);
      if (!quiet) {
        console.log(`Sigma Orb listening on http://127.0.0.1:${listenPort} (LAN ${listenHost}:${listenPort})`);
      }
      resolve();
    });
  });

  if (listenHttpsPort > 0) {
    try {
      const tlsCreds = await ensureHttpsPfx();
      const tlsServer = https.createServer(tlsCreds, handleRequest);
      await new Promise((resolve, reject) => {
        tlsServer.once('error', reject);
        tlsServer.listen(listenHttpsPort, listenHost, () => {
          tlsServer.removeListener('error', reject);
          httpsServer = tlsServer;
          activeHttpsPort = listenHttpsPort;
          if (!quiet) {
            console.log(`Sigma HTTPS listening on https://127.0.0.1:${listenHttpsPort} (Phone Mic enabled)`);
          }
          resolve();
        });
      });
    } catch {
      activeHttpsPort = null;
    }
  }

  // Clear manual stop flag on clean start so crash watchdog monitors this live instance
  try {
    const flag = path.join(DATA_DIR, 'manual-stop.flag');
    if (fs.existsSync(flag)) fs.unlinkSync(flag);
  } catch {}

  // Show compact native Sigma Pill at startup without opening Chrome/Edge browser HUD or eager PS workers.
  if (process.platform === 'win32' && process.env.SIGMA_HIDE_PILL !== '1') {
    runSiriOrb({ op: 'show', port: listenPort, topmost: true, accent: getSettings().accentColor || '#22d3ee' }).catch(() => {});
    if (process.env.SIGMA_SHOW_HUD === '1') {
      bringOrbToFront({ activate: false, topmost: true, ensureOpen: true, port: listenPort }).catch(() => {});
    }
  }

  configureWhatsAppCallDeps({
    synthesizeSpeechToFile,
    speakFallback: speakOnWindows,
    broadcastEvent: broadcastSse
  });
  configureTaskEngineDeps({
    sendTelegramDoc: sendTelegramDocument,
    sendTelegramReport: sendTelegramTaskReport,
    notifyPill: async (shortLine, fullReport, taskObj) => {
      const s = getSettings();
      const spoken = taskObj?.status === 'completed'
        ? `Mudinjiduchu machan. ${shortLine}`
        : shortLine;
      broadcastSse('universal_task', { task: taskObj, report: fullReport });
      lastOrbTelemetry.state = 'speaking';
      lastOrbTelemetry.detail = 'TASK_DONE';
      lastOrbTelemetry.transcript = String(shortLine || '').slice(0, 120);
      lastOrbTelemetry.updatedAt = new Date().toISOString();
      runSiriOrb({ op: 'state', state: 'speaking', transcript: lastOrbTelemetry.transcript }).catch(() => {});
      if (s.ttsEnabled && spoken) {
        await speakOnWindows(spoken, s.voiceName);
      }
      if (lastOrbTelemetry.detail === 'TASK_DONE') {
        lastOrbTelemetry.state = 'idle';
        lastOrbTelemetry.detail = '';
        lastOrbTelemetry.transcript = '';
        runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
      }
    }
  });
  configureTelegramFileDeps({
    sendDocument: sendTelegramDocument,
    isAuthorizedUser: isAuthorizedTelegramUser
  });
  setPipecatEventCallback((ev) => {
    if (ev.type === 'fallback') {
      const reason = String(ev.reason || 'Gemini Live error');
      lastOrbTelemetry.state = 'error';
      lastOrbTelemetry.transcript = reason;
      lastOrbTelemetry.lastError = reason;
      runSiriOrb({ op: 'state', state: 'error', transcript: reason }).catch(() => {});
      broadcastSseRole('orb', 'pipecat_fallback', { reason });
    } else if (ev.type === 'exit') {
      if (!lastOrbTelemetry.lastError || lastOrbTelemetry.state !== 'error') {
        lastOrbTelemetry.state = 'idle';
        lastOrbTelemetry.transcript = '';
        lastOrbTelemetry.micLevel = 0;
        lastOrbTelemetry.micBands = [];
        runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
      }
      broadcastSseRole('orb', 'pipecat_stopped', { metrics: ev.metrics || {} });
    }
  });
  resumeInterruptedTasksOnStartup().catch(() => {});
  setNotificationDispatcher(async (item) => {
    const s = getSettings();
    lastOrbTelemetry.state = 'speaking';
    lastOrbTelemetry.detail = 'NOTIFY';
    lastOrbTelemetry.transcript = item.pillText;
    lastOrbTelemetry.updatedAt = new Date().toISOString();
    runSiriOrb({ op: 'state', state: 'speaking', transcript: item.pillText }).catch(() => {});
    if (s.ttsEnabled && item.voiceText) {
      await speakOnWindows(item.voiceText, s.voiceName);
    } else {
      await new Promise((r) => setTimeout(r, 3500));
    }
    if (lastOrbTelemetry.detail === 'NOTIFY' && lastOrbTelemetry.transcript === item.pillText) {
      lastOrbTelemetry.state = 'idle';
      lastOrbTelemetry.detail = '';
      lastOrbTelemetry.transcript = '';
      runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
    }
  });
  startGmailMonitorLoop();
  setTelegramDesktopControl((mode) => activateDesktopOrbRemote(mode));
  setTelegramShutdownHandler(() => triggerSigmaShutdown());
  setTelegramActivityHandler(({ phase, input, reply }) => {
    // Only update Pill UI if an Orb UI is already active; never force-spawn HUD from background Telegram commands.
    if (![...sseClients].some((c) => c._sigmaRole === 'orb')) return;
    if (lastOrbTelemetry.detail === 'LISTENING' && lastOrbTelemetry.state === 'listening') return;
    if (phase === 'thinking') {
      lastOrbTelemetry.state = 'thinking';
      lastOrbTelemetry.detail = 'TELEGRAM';
      lastOrbTelemetry.transcript = String(input || '').slice(0, 100);
      runSiriOrb({ op: 'state', state: 'thinking', transcript: lastOrbTelemetry.transcript }).catch(() => {});
    } else if (phase === 'done') {
      lastOrbTelemetry.state = 'speaking';
      lastOrbTelemetry.detail = 'TELEGRAM';
      lastOrbTelemetry.transcript = String(reply || '').slice(0, 100);
      runSiriOrb({ op: 'state', state: 'speaking', transcript: lastOrbTelemetry.transcript }).catch(() => {});
      setTimeout(() => {
        if (lastOrbTelemetry.detail === 'TELEGRAM') {
          lastOrbTelemetry.state = 'idle';
          lastOrbTelemetry.detail = '';
          lastOrbTelemetry.transcript = '';
          runSiriOrb({ op: 'state', state: 'idle', transcript: '' }).catch(() => {});
        }
      }, 3000);
    }
  });
  startTelegramBotLoop().catch(() => {});
  if (settings.sigmaAutoAttend || settings.whatsappCallScreeningEnabled) {
    startWhatsAppCallScreening();
  }

  // Lightweight 60s RAM watchdog: alerts with exact module/buffer breakdown if RSS > 150 MB
  setInterval(() => {
    const mu = process.memoryUsage();
    const rssMb = Math.round((mu.rss / 1048576) * 10) / 10;
    if (rssMb > 150) {
      console.log(
        `[SIGMA RAM ALERT] rssMb=${rssMb}MB (>150MB limit) | heapUsed=${Math.round(mu.heapUsed / 1048576)}MB | heapTotal=${Math.round(mu.heapTotal / 1048576)}MB | external=${Math.round(mu.external / 1048576)}MB | arrayBuffers=${Math.round(mu.arrayBuffers / 1048576)}MB | sseClients=${sseClients.size} | pluginsLoaded=${getLoadedPluginCount()}`
      );
    }
  }, 60000).unref();

  startCloudBrainLoop({
    onCommand: (input, ctx) => processAssistantInput(input, ctx),
    onQueuedExecution: (input, result) => {
      if (commandListener) commandListener(input, result, 'cloud');
      if (result?.shutdownSigma) triggerSigmaShutdown();
    }
  });

  if (settings.localWakeEnabled) {
    startLocalWakeEngine({
      onWakePhrase: async (heard) => {
        await bringOrbToFront({ activate: true, topmost: true, ensureOpen: true, port: listenPort });
        const after = heard.replace(/^(?:hey\s+|hi\s+|hello\s+|okay\s+|ok\s+)?sigma\s*/i, '').trim();
        if (after && !/^come\s+front$/i.test(after)) {
          const res = await processAssistantInput(after, { source: 'orb' });
          if (commandListener) commandListener(after, res, 'orb');
        } else {
          if (!broadcastSseRole('orb', 'activate', { timestamp: Date.now(), source: 'local_wake' })) {
            broadcastSse('activate', { timestamp: Date.now(), source: 'local_wake' });
          }
        }
      }
    });
  }

  return { server, httpsServer, port: listenPort, httpsPort: activeHttpsPort };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}
