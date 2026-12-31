import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  addBriefing,
  addContact,
  addNote,
  addTask,
  appendHistory,
  DATA_DIR,
  findContact,
  getBriefings,
  getProfile,
  getSettings,
  getState,
  ROOT_DIR,
  toggleTask,
  updateSettings
} from './storage.js';
import {
  configureWhatsAppCallDeps,
  executeWhatsAppAiCall,
  getWhatsAppScreeningStatus,
  handleWhatsAppCallControl,
  parseWhatsAppCallCommand,
  setWhatsAppScreeningEnabled
} from './whatsapp-call.js';
import { importContactsFromFile, syncGoogleContacts } from './google-contacts.js';
import { pushPhoneActionToCloud, syncCloudBrainOnce } from './cloud-brain.js';
import { listPlugins, loadPlugins, runPluginMatch, setPluginEnabled } from './plugins.js';
import { scrubSensitiveText } from './security-guard.js';
import { formatTelemetrySummary, getTelemetry } from './telemetry.js';
import { captureScreenContext } from './screen.js';
import { isLocalWakeRunning, startLocalWakeEngine, stopLocalWakeEngine } from './local-wake.js';
import {
  resolveWorkflowSteps,
  runFreefallInput,
  runSigmaPointer,
  runSiriOrb,
  saveWorkflowDefinition,
  splitChainedSteps,
  translateMultilingualCommand
} from './jiwa.js';
import {
  buildLiveAnswerFallback,
  fetchLiveContextForQuery,
  isCurrentOrNewsQuery,
  isNewsHeadlineRequest
} from './live-news.js';
import {
  APP_ALIASES,
  extractCommandIntent,
  fuzzyMatchApp,
  normalizeAppQuery,
  resolveCanonicalAlias
} from './app-aliases.js';
import {
  completeTask,
  createConfirmation,
  createTask,
  dismissConfirmation,
  getLatestPendingConfirmation,
  resolveConfirmation,
  updateTask
} from './task-monitor.js';
import {
  buildContextForGemini,
  buildSpokenSummary,
  ensureMemoryInitialized,
  getConversationOverview,
  getMemoryStats,
  listConversationRecords,
  recordTurn,
  searchLongTermMemories,
  startNewConversationSession,
  switchConversationSession
} from './context-engine.js';
import { getNotificationSummary } from './notifications.js';
import { runComputerUseLoop } from './computer-agent.js';
import {
  clearAllLearnedCorrections,
  deleteCorrectionByIdOrQuery,
  detectCorrectionInput,
  downgradeCorrectionToTemporary,
  formatLearnedCorrectionsReply,
  parseLearningControlCommand,
  resolveCommandViaLearning,
  saveLearnedCorrection
} from './learning-memory.js';
import { confirmCorrectionRecord, upsertCorrectionRecord } from './memory-db.js';
import {
  cancelAllActiveMultiStepTasks,
  configureTaskEngineDeps,
  getTaskEngineStatusReport,
  isMultiStepGoalCommand,
  parseTaskEngineControl,
  resumePausedOrInterruptedTask,
  stopActiveMultiStepTask,
  submitUniversalMultiStepTask
} from './task-engine.js';
import {
  clearPendingTelegramFileState,
  executeTelegramFileSendRequest,
  handlePendingTelegramFileInteraction,
  parseTelegramFileRequest
} from './telegram-files.js';
import {
  clearPendingChatReplyState,
  configureChatReplyDeps,
  executeUniversalChatReply,
  handlePendingChatReplyChoice,
  parseUniversalChatReplyCommand
} from './chat-reply.js';

let cachedFreefallHelpers = null;
async function getFreefallHelpers() {
  if (!cachedFreefallHelpers) {
    cachedFreefallHelpers = await import('../plugins/07-freefall.js').catch(() => null);
  }
  return cachedFreefallHelpers;
}

configureTaskEngineDeps({
  launchApp: (target) => resolveAndOpenApp(target),
  closeApp: (target) => closeAppByName(target),
  openUrl: (url, opts) => openSafeUrl(url, opts),
  askGeminiJsonText: async (prompt, s) => {
    const res = await postGeminiWithFallback(
      s,
      {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 400, responseMimeType: 'application/json' }
      },
      { timeoutMs: 8000, maxAttempts: 1 }
    );
    const d = await res.json();
    return String(d?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
  },
  solveOnScreen: async (prompt, ctx, s) => {
    const h = await getFreefallHelpers();
    if (!h?.solveAndTypeOnScreen) return { ok: false, explanation: 'Screen solver unavailable' };
    return h.solveAndTypeOnScreen(prompt, ctx, s);
  },
  locateElement: async (desc, ctx, s) => {
    const h = await getFreefallHelpers();
    if (!h?.locateUiElement) return { found: false };
    return h.locateUiElement(desc, ctx, s);
  }
});

configureChatReplyDeps({
  launchApp: (target) => resolveAndOpenApp(target),
  openUrl: (url, opts) => openSafeUrl(url, opts),
  askGeminiVisionJson: (payload, s) => askGeminiVisionJson(payload, s)
});

const execFileAsync = promisify(execFile);

const APP_MAP = {
  browser: { label: 'Google Chrome', target: 'chrome.exe', proc: 'chrome', args: ['--new-window'] },
  notepad: { label: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', target: 'notepad.exe', proc: 'Notepad' },
  calculator: { label: 'Calculator', appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', target: 'calc.exe', proc: 'CalculatorApp' },
  calc: { label: 'Calculator', appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', target: 'calc.exe', proc: 'CalculatorApp' },
  explorer: { label: 'File Explorer', target: 'explorer.exe' },
  'file explorer': { label: 'File Explorer', target: 'explorer.exe' },
  'task manager': { label: 'Task Manager', target: 'taskmgr.exe', proc: 'Taskmgr' },
  taskmgr: { label: 'Task Manager', target: 'taskmgr.exe', proc: 'Taskmgr' },
  settings: { label: 'Windows Settings', target: 'ms-settings:', proc: 'SystemSettings' },
  'windows settings': { label: 'Windows Settings', target: 'ms-settings:', proc: 'SystemSettings' },
  cmd: { label: 'Command Prompt', target: 'cmd.exe', proc: 'cmd' },
  'command prompt': { label: 'Command Prompt', target: 'cmd.exe', proc: 'cmd' },
  powershell: { label: 'PowerShell', target: 'powershell.exe', proc: 'powershell' },
  terminal: { label: 'Terminal', appId: 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App', target: 'wt.exe', proc: 'WindowsTerminal' },
  chrome: { label: 'Google Chrome', target: 'chrome.exe', proc: 'chrome' },
  'google chrome': { label: 'Google Chrome', target: 'chrome.exe', proc: 'chrome' },
  brave: { label: 'Brave', target: 'brave.exe', proc: 'brave' },
  'brave browser': { label: 'Brave', target: 'brave.exe', proc: 'brave' },
  edge: { label: 'Microsoft Edge', target: 'msedge.exe', proc: 'msedge' },
  'microsoft edge': { label: 'Microsoft Edge', target: 'msedge.exe', proc: 'msedge' },
  vscode: { label: 'VS Code', appId: 'Microsoft.VisualStudioCode', target: 'code', proc: 'Code' },
  'vs code': { label: 'VS Code', appId: 'Microsoft.VisualStudioCode', target: 'code', proc: 'Code' },
  'visual studio code': { label: 'VS Code', appId: 'Microsoft.VisualStudioCode', target: 'code', proc: 'Code' },
  paint: { label: 'Paint', target: 'mspaint.exe', proc: 'mspaint' },
  whatsapp: { label: 'WhatsApp', appId: '5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App', proc: 'WhatsApp' },
  spotify: { label: 'Spotify', proc: 'Spotify' },
  antigravity: {
    label: 'Antigravity',
    target: path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe'),
    appId: 'electron.app.Antigravity',
    proc: 'Antigravity'
  },
  'anti gravity': {
    label: 'Antigravity',
    target: path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe'),
    appId: 'electron.app.Antigravity',
    proc: 'Antigravity'
  },
  'antigravity ide': {
    label: 'Antigravity IDE',
    appId: 'Google.AntigravityIDE',
    proc: 'Antigravity'
  },
  'anti gravity ide': {
    label: 'Antigravity IDE',
    appId: 'Google.AntigravityIDE',
    proc: 'Antigravity'
  }
};

const SITE_MAP = {
  youtube: 'https://www.youtube.com',
  yt: 'https://www.youtube.com',
  github: 'https://github.com',
  gmail: 'https://mail.google.com',
  google: 'https://www.google.com',
  calendar: 'https://calendar.google.com',
  chatgpt: 'https://chatgpt.com',
  'chat gpt': 'https://chatgpt.com',
  'chachi pt': 'https://chatgpt.com',
  'chat jpt': 'https://chatgpt.com',
  whatsappweb: 'https://web.whatsapp.com',
  'whatsapp web': 'https://web.whatsapp.com',
  instagram: 'https://www.instagram.com',
  insta: 'https://www.instagram.com',
  spotify: 'https://open.spotify.com',
  linkedin: 'https://www.linkedin.com',
  reddit: 'https://www.reddit.com',
  leetcode: 'https://leetcode.com',
  claude: 'https://claude.ai',
  perplexity: 'https://www.perplexity.ai'
};

const MOBILE_APP_MAP = {
  instagram: { label: 'Instagram', url: 'https://www.instagram.com/', androidPackage: 'com.instagram.android' },
  insta: { label: 'Instagram', url: 'https://www.instagram.com/', androidPackage: 'com.instagram.android' },
  youtube: { label: 'YouTube', url: 'https://www.youtube.com/', androidPackage: 'com.google.android.youtube' },
  yt: { label: 'YouTube', url: 'https://www.youtube.com/', androidPackage: 'com.google.android.youtube' },
  whatsapp: { label: 'WhatsApp', url: 'https://wa.me/', androidPackage: 'com.whatsapp' },
  wa: { label: 'WhatsApp', url: 'https://wa.me/', androidPackage: 'com.whatsapp' },
  spotify: { label: 'Spotify', url: 'https://open.spotify.com/', androidPackage: 'com.spotify.music' },
  gmail: { label: 'Gmail', url: 'https://mail.google.com/', androidPackage: 'com.google.android.gm' },
  mail: { label: 'Gmail', url: 'mailto:', directScheme: true },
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
  browser: { label: 'Browser', url: 'https://www.google.com/' },
  chatgpt: { label: 'ChatGPT', url: 'https://chatgpt.com/', androidPackage: 'com.openai.chatgpt' },
  calendar: { label: 'Calendar', url: 'https://calendar.google.com/', androidPackage: 'com.google.android.calendar' },
  'play store': { label: 'Play Store', url: 'https://play.google.com/store', androidPackage: 'com.android.vending' },
  playstore: { label: 'Play Store', url: 'https://play.google.com/store', androidPackage: 'com.android.vending' },
  phone: { label: 'Dialer', url: 'tel:', directScheme: true },
  dialer: { label: 'Dialer', url: 'tel:', directScheme: true },
  messages: { label: 'Messages', url: 'sms:', directScheme: true },
  sms: { label: 'Messages', url: 'sms:', directScheme: true }
};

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

  if (MOBILE_APP_MAP[lower]) {
    return { type: 'open_url', ...MOBILE_APP_MAP[lower] };
  }
  if (/^https?:\/\//i.test(cleaned)) {
    return { type: 'open_url', label: cleaned, url: cleaned };
  }
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(cleaned)) {
    return { type: 'open_url', label: cleaned, url: `https://${cleaned}` };
  }
  const url = SITE_MAP[lower] || `https://www.google.com/search?q=${encodeURIComponent(cleaned)}`;
  return { type: 'open_url', label: cleaned, url };
}

let startAppsCache = { updatedAt: 0, apps: [] };

export async function getInstalledStartApps(force = false) {
  const now = Date.now();
  if (!force && startAppsCache.apps.length > 0 && now - startAppsCache.updatedAt < 1800000) {
    return startAppsCache.apps;
  }
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        'Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress'
      ],
      { timeout: 10000, windowsHide: true }
    );
    const parsed = JSON.parse(stdout.trim() || '[]');
    const apps = (Array.isArray(parsed) ? parsed : [parsed]).filter((a) => a && a.Name && a.AppID);
    startAppsCache = { updatedAt: now, apps };
    return apps;
  } catch {
    return startAppsCache.apps;
  }
}

const BROWSER_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];

const BRAVE_PATHS = [
  'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  'C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'
];

function getBrowserProfiles(browserProc) {
  const localApp = process.env.LOCALAPPDATA || '';
  const map = {
    brave: path.join(localApp, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Local State'),
    chrome: path.join(localApp, 'Google', 'Chrome', 'User Data', 'Local State'),
    msedge: path.join(localApp, 'Microsoft', 'Edge', 'User Data', 'Local State')
  };
  const filePath = map[String(browserProc || '').toLowerCase()];
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const cache = parsed?.profile?.info_cache || {};
    return Object.entries(cache).map(([dir, info]) => ({
      dir,
      name: String(info?.name || dir),
      gaiaName: String(info?.gaia_name || '')
    }));
  } catch {
    return [];
  }
}

export function findBrowserProfile(browserProc, query) {
  const q = String(query || '').trim().toLowerCase().replace(/\s+profile$/i, '');
  if (!q) return null;
  const profiles = getBrowserProfiles(browserProc);
  if (!profiles.length) return null;
  return (
    profiles.find((p) => p.name.toLowerCase() === q || p.dir.toLowerCase() === q) ||
    profiles.find((p) => p.name.toLowerCase().startsWith(q) || p.gaiaName.toLowerCase().startsWith(q)) ||
    profiles.find((p) => p.name.toLowerCase().includes(q) || p.gaiaName.toLowerCase().includes(q)) ||
    null
  );
}

const BROWSER_META = {
  brave: { proc: 'brave', label: 'Brave' },
  'brave browser': { proc: 'brave', label: 'Brave' },
  chrome: { proc: 'chrome', label: 'Google Chrome' },
  'google chrome': { proc: 'chrome', label: 'Google Chrome' },
  edge: { proc: 'msedge', label: 'Microsoft Edge' },
  'microsoft edge': { proc: 'msedge', label: 'Microsoft Edge' }
};

let cachedRegistryChromePath = undefined;
function readChromePathFromRegistry() {
  if (cachedRegistryChromePath !== undefined) return cachedRegistryChromePath;
  const regKeys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe'
  ];
  for (const key of regKeys) {
    try {
      const out = execFileSync('reg.exe', ['query', key, '/ve'], { encoding: 'utf8', timeout: 2500, windowsHide: true });
      const m = out.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+\.exe)\s*$/im);
      if (m && m[1] && fs.existsSync(m[1].trim())) {
        cachedRegistryChromePath = m[1].trim();
        return cachedRegistryChromePath;
      }
    } catch {}
  }
  cachedRegistryChromePath = null;
  return null;
}

function findBrowserExecutable(browserProc) {
  const proc = String(browserProc || '').toLowerCase();
  if (proc === 'brave') {
    return (
      [
        ...BRAVE_PATHS,
        path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
      ].find((p) => p && fs.existsSync(p)) || null
    );
  }
  if (proc === 'chrome') {
    const regPath = readChromePathFromRegistry();
    if (regPath) return regPath;
    return (
      [
        ...BROWSER_PATHS.filter((p) => p.endsWith('chrome.exe')),
        path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
      ].find((p) => p && fs.existsSync(p)) || null
    );
  }
  if (proc === 'msedge') {
    return BROWSER_PATHS.find((p) => p.endsWith('msedge.exe') && fs.existsSync(p)) || null;
  }
  return null;
}

export function extractRequestedBrowser(rawText) {
  const text = String(rawText || '').trim().replace(/[.!?]+$/, '').trim();
  const m = text.match(
    /^(.+?)\s+(?:in|on|with|using|via)\s+(?:(?:my|the)\s+)?(?:(personal|work|study|college)\s+)?(brave(?:\s+browser)?|google\s+chrome|chrome|microsoft\s+edge|edge)(?:\s+(?:in\s+(?:my\s+)?|with\s+|profile\s+)?([a-z0-9._ -]{1,30}))?$/i
  );
  if (!m) return null;
  const meta = BROWSER_META[m[3].toLowerCase().replace(/\s+/g, ' ')];
  if (!meta) return null;
  return {
    target: m[1].trim(),
    browserProc: meta.proc,
    browserLabel: meta.label,
    profileQuery: String(m[2] || m[4] || '')
      .replace(/^(?:my|the)\s+/i, '')
      .replace(/\s+profile$/i, '')
      .trim()
  };
}

function findDesktopBrowser() {
  return BROWSER_PATHS.find((p) => fs.existsSync(p)) || null;
}

export async function shellExecute(target, argumentList = []) {
  const cleanTarget = String(target || '').trim();
  if (!cleanTarget) return { command: '' };

  const cleanArgs = argumentList.map((a) => String(a ?? '')).filter(Boolean);
  const launchCmd = cleanArgs.length
    ? `Start-Process "${cleanTarget}" "${cleanArgs.join(' ')}"`
    : `Start-Process "${cleanTarget}"`;
  const psScript = [
    '$t = $env:SIGMA_EXEC_TARGET',
    "$rawArgs = $env:SIGMA_EXEC_ARGS",
    "[string[]]$argArr = @()",
    "if ($rawArgs) { try { $parsed = ConvertFrom-Json $rawArgs; $argArr = @($parsed | ForEach-Object { [string]$_ }) } catch { [string[]]$argArr = @() } }",
    'if ($argArr.Length -gt 0) { Start-Process -FilePath $t -ArgumentList $argArr -WindowStyle Normal } else { Start-Process -FilePath $t -WindowStyle Normal }'
  ].join('; ');

  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      {
        timeout: 8000,
        windowsHide: true,
        env: {
          ...process.env,
          SIGMA_EXEC_TARGET: cleanTarget,
          SIGMA_EXEC_ARGS: cleanArgs.length ? JSON.stringify(cleanArgs) : ''
        }
      }
    );
  } catch (err) {
    const winErr = String(err?.stderr || err?.message || 'Windows launch failed').trim();
    throw new Error(`${launchCmd} -> ${winErr}`);
  }
  return { command: launchCmd };
}

export async function launchTarget(target, appId = null, extraArgs = []) {
  if (appId) {
    await shellExecute(`shell:AppsFolder\\${appId}`);
    return;
  }
  if (target === 'brave.exe' || target === 'chrome.exe' || target === 'msedge.exe') {
    const browserExe = findBrowserExecutable(target.replace(/\.exe$/i, ''));
    if (browserExe) {
      await shellExecute(browserExe, extraArgs);
      return;
    }
  }
  await shellExecute(target, extraArgs);
}

export async function bringAppToForegroundAndVerify(appQuery, { waitMs = 500 } = {}) {
  const q = String(appQuery || '').trim();
  if (!q) return { ok: false, foreground: false };

  const delays = [waitMs > 0 ? waitMs : 400, 600, 750];
  let focusRes = await runFreefallInput({ action: 'window_op', op: 'focus', app: q }).catch(() => null);
  let check = null;
  for (let i = 0; i < delays.length; i += 1) {
    await new Promise((r) => setTimeout(r, delays[i]));
    check = await runFreefallInput({ action: 'window_op', op: 'check_fg', app: q }).catch(() => null);
    if (check?.foreground) {
      return {
        ok: true,
        foreground: true,
        retried: i > 0,
        target: check.target || focusRes?.target || q
      };
    }
    focusRes = await runFreefallInput({ action: 'window_op', op: 'focus', app: q }).catch(() => null);
  }
  await new Promise((r) => setTimeout(r, 200));
  check = await runFreefallInput({ action: 'window_op', op: 'check_fg', app: q }).catch(() => null);
  return {
    ok: Boolean(check?.found || focusRes?.ok),
    foreground: Boolean(check?.foreground),
    retried: true,
    target: check?.target || focusRes?.target || q
  };
}

function logAppLaunch({ app, method, execPath = '', launchCmd = '', processStarted = false, appearedInSec, windowTitle = '', ok = true, reason = '' }) {
  const pathPart = execPath ? ` | path="${execPath}"` : '';
  const cmdPart = launchCmd ? ` | cmd="${launchCmd}"` : '';
  if (ok) {
    console.log(
      `[SIGMA LAUNCH] app="${app}" | method="${method}"${pathPart}${cmdPart} | processStarted=${processStarted} | appearedIn=${appearedInSec}s | windowTitle="${windowTitle || app}" | status=ok`
    );
  } else {
    console.log(
      `[SIGMA LAUNCH] app="${app}" | method="${method}"${pathPart}${cmdPart} | processStarted=${processStarted} | elapsed=${appearedInSec}s | status=failed | reason="${reason || 'Window/process not detected'}"`
    );
  }
}

export async function waitForAppWindowReady(procHint, { timeoutMs = 30000, pollMs = 500, label = '' } = {}) {
  const startTs = Date.now();
  const target = String(procHint || label || '').trim();
  let processStarted = false;
  let processFirstSeenAt = 0;
  let tick = 0;

  while (Date.now() - startTs < timeoutMs) {
    tick += 1;
    const found = await runFreefallInput({ action: 'window_op', op: 'find', app: target }).catch(() => null);
    if (found?.found) {
      const fg = await bringAppToForegroundAndVerify(target, { waitMs: 250 });
      const fgCheck = await runFreefallInput({ action: 'window_op', op: 'check_fg', app: target }).catch(() => null);
      const appearedInSec = ((Date.now() - startTs) / 1000).toFixed(2);
      return {
        found: true,
        byWindow: true,
        processStarted: true,
        foreground: Boolean(fg?.foreground || fgCheck?.foreground),
        windowTitle: fgCheck?.fgTitle || fgCheck?.target || found.target || label || target,
        appearedInSec
      };
    }

    // Every 2nd 500ms tick (~1s), check if non-Sigma real process is running ("process OR window -> success")
    if (tick % 2 === 1) {
      const runningNow = await isProcessRunning(target, { ignoreOrbTree: true }).catch(() => false);
      if (runningNow) {
        if (!processStarted) {
          processStarted = true;
          processFirstSeenAt = Date.now();
        } else if (Date.now() - processFirstSeenAt >= 2000) {
          // Process is confirmed running & we already gave window 2s to appear -> step succeeds without 10s timeout
          const appearedInSec = ((Date.now() - startTs) / 1000).toFixed(2);
          return {
            found: true,
            byProcess: true,
            processStarted: true,
            foreground: false,
            windowTitle: label || target,
            appearedInSec
          };
        }
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  const elapsedSec = ((Date.now() - startTs) / 1000).toFixed(2);
  return {
    found: false,
    processStarted,
    foreground: false,
    windowTitle: '',
    appearedInSec: elapsedSec,
    reason: `Process/window for "${label || target}" did not start within ${Math.round(timeoutMs / 1000)}s`
  };
}

async function launchAndVerifyAppWindow({ label, procHint, targetExe = '', appId = '', args = [], protocolUrl = '' }) {
  const startTs = Date.now();
  const existing = await runFreefallInput({ action: 'window_op', op: 'find', app: procHint }).catch(() => null);
  if (existing?.found) {
    const fg = await bringAppToForegroundAndVerify(procHint, { waitMs: 250 });
    const fgCheck = await runFreefallInput({ action: 'window_op', op: 'check_fg', app: procHint }).catch(() => null);
    const windowTitle = fgCheck?.fgTitle || fgCheck?.target || existing.target || label;
    const appearedInSec = ((Date.now() - startTs) / 1000).toFixed(2);
    logAppLaunch({ app: label, method: 'already_open_focus', execPath: targetExe, processStarted: true, appearedInSec, windowTitle, ok: true });
    return {
      label,
      kind: 'app',
      procHint,
      alreadyOpen: true,
      method: 'already_open_focus',
      appearedInSec,
      windowTitle,
      foreground: Boolean(fg?.foreground || fgCheck?.foreground),
      ok: true,
      verified: true
    };
  }

  let method = 'process';
  let launchCmd = '';
  let ready = null;
  try {
    if (protocolUrl) {
      method = 'protocol';
      const shRes = await shellExecute(protocolUrl).catch(() => null);
      launchCmd = shRes?.command || protocolUrl;
      ready = await waitForAppWindowReady(procHint, { timeoutMs: appId ? 5000 : 30000, pollMs: 500, label });
      if (!ready.found && appId) {
        method = 'protocol+apps_folder';
        launchCmd = `Start-Process "shell:AppsFolder\\${appId}"`;
        await launchTarget('', appId, args);
        ready = await waitForAppWindowReady(procHint, { timeoutMs: 25000, pollMs: 500, label });
      }
    } else if (targetExe && fs.existsSync(targetExe)) {
      method = 'process';
      launchCmd = args?.length ? `Start-Process "${targetExe}" "${args.join(' ')}"` : `Start-Process "${targetExe}"`;
      await launchTarget(targetExe, null, args);
      ready = await waitForAppWindowReady(procHint, { timeoutMs: 30000, pollMs: 500, label });
    } else if (appId) {
      method = 'apps_folder';
      launchCmd = `Start-Process "shell:AppsFolder\\${appId}"`;
      await launchTarget('', appId, args);
      ready = await waitForAppWindowReady(procHint, { timeoutMs: 30000, pollMs: 500, label });
    } else if (targetExe) {
      method = 'process';
      launchCmd = args?.length ? `Start-Process "${targetExe}" "${args.join(' ')}"` : `Start-Process "${targetExe}"`;
      await launchTarget(targetExe, null, args);
      ready = await waitForAppWindowReady(procHint, { timeoutMs: 30000, pollMs: 500, label });
    } else {
      throw new Error(`No process executable or AppID configured for ${label}`);
    }
  } catch (err) {
    const elapsedSec = ((Date.now() - startTs) / 1000).toFixed(2);
    logAppLaunch({ app: label, method, execPath: targetExe, launchCmd, processStarted: false, appearedInSec: elapsedSec, ok: false, reason: err.message });
    return {
      label,
      kind: 'app',
      procHint,
      method,
      appearedInSec: elapsedSec,
      windowTitle: '',
      foreground: false,
      ok: false,
      verified: false,
      errorReason: err.message
    };
  }

  const totalSec = ((Date.now() - startTs) / 1000).toFixed(2);
  logAppLaunch({
    app: label,
    method,
    execPath: targetExe,
    launchCmd,
    processStarted: Boolean(ready?.processStarted),
    appearedInSec: totalSec,
    windowTitle: ready?.windowTitle || label,
    ok: Boolean(ready?.found),
    reason: ready?.reason || ''
  });
  return {
    label,
    kind: 'app',
    procHint,
    method,
    appearedInSec: totalSec,
    windowTitle: ready?.windowTitle || '',
    foreground: Boolean(ready?.foreground),
    ok: Boolean(ready?.found),
    verified: Boolean(ready?.found),
    errorReason: ready?.reason || ''
  };
}

export async function openSafeUrl(rawUrl, { browser = '', profile = '' } = {}) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are allowed.');
  }
  const chosenBrowser = browser || String(getSettings()?.preferredBrowser || '').trim();
  const exe = chosenBrowser ? findBrowserExecutable(chosenBrowser) : findDesktopBrowser();
  let browserProcHint = chosenBrowser || (exe ? path.basename(exe, '.exe').toLowerCase() : 'chrome');
  if (exe) {
    const existing = await runFreefallInput({ action: 'window_op', op: 'find', app: browserProcHint }).catch(() => null);
    const args = [];
    if (chosenBrowser && profile) {
      const matchedProfile = findBrowserProfile(chosenBrowser, profile);
      if (matchedProfile) args.push(`--profile-directory=${matchedProfile.dir}`);
    }
    args.push(parsed.toString());
    const shRes = await shellExecute(exe, args);
    const launchCmd = shRes?.command || `Start-Process "${exe}" "${parsed.toString()}"`;
    if (existing?.found) {
      const fg = await bringAppToForegroundAndVerify(browserProcHint, { waitMs: 350 });
      const fgCheck = await runFreefallInput({ action: 'window_op', op: 'check_fg', app: browserProcHint }).catch(() => null);
      logAppLaunch({
        app: browserProcHint,
        method: 'already_open_url',
        execPath: exe,
        launchCmd,
        processStarted: true,
        appearedInSec: '0.35',
        windowTitle: fgCheck?.fgTitle || parsed.hostname,
        ok: true
      });
      return { browser: browserProcHint, ...fg, windowTitle: fgCheck?.fgTitle || '', url: parsed.toString(), execPath: exe };
    }
    const ready = await waitForAppWindowReady(browserProcHint, { timeoutMs: 30000, pollMs: 500, label: browserProcHint });
    logAppLaunch({
      app: browserProcHint,
      method: 'process_url',
      execPath: exe,
      launchCmd,
      processStarted: Boolean(ready.processStarted),
      appearedInSec: ready.appearedInSec,
      windowTitle: ready.windowTitle,
      ok: ready.found,
      reason: ready.reason || ''
    });
    return { browser: browserProcHint, foreground: ready.foreground, verified: ready.found, windowTitle: ready.windowTitle, url: parsed.toString(), execPath: exe };
  }
  const shRes = await shellExecute(parsed.toString());
  const ready = await waitForAppWindowReady(browserProcHint, { timeoutMs: 30000, pollMs: 500, label: browserProcHint });
  logAppLaunch({
    app: browserProcHint,
    method: 'protocol_url',
    launchCmd: shRes?.command || parsed.toString(),
    processStarted: Boolean(ready.processStarted),
    appearedInSec: ready.appearedInSec,
    windowTitle: ready.windowTitle,
    ok: ready.found,
    reason: ready.reason || ''
  });
  return { browser: browserProcHint, foreground: ready.foreground, verified: ready.found, windowTitle: ready.windowTitle, url: parsed.toString() };
}

const ORB_PROFILE_DIR = path.join(DATA_DIR, 'orb-profile');
const ORB_INPUT_SCRIPT = path.join(ROOT_DIR, 'scripts', 'freefall_input.py');

export function ensureOrbBrowserProfile(port = 4242) {
  const defaultDir = path.join(ORB_PROFILE_DIR, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });
  const firstRunMarker = path.join(ORB_PROFILE_DIR, 'First Run');
  if (!fs.existsSync(firstRunMarker)) {
    try { fs.writeFileSync(firstRunMarker, '', 'utf8'); } catch {}
  }
  const prefsFile = path.join(defaultDir, 'Preferences');
  let prefs = {};
  if (fs.existsSync(prefsFile)) {
    try { prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf8')); } catch { prefs = {}; }
  }
  prefs.profile = prefs.profile || {};
  prefs.profile.content_settings = prefs.profile.content_settings || {};
  prefs.profile.content_settings.exceptions = prefs.profile.content_settings.exceptions || {};
  const micMap = prefs.profile.content_settings.exceptions.media_stream_mic || {};
  const soundMap = prefs.profile.content_settings.exceptions.sound || {};
  const nowWinFileTime = String((BigInt(Date.now()) + 11644473600000n) * 10000n);
  for (const origin of [`http://127.0.0.1:${port},*`, `http://localhost:${port},*`]) {
    if (!micMap[origin] || micMap[origin].setting !== 1) {
      micMap[origin] = { last_modified: nowWinFileTime, setting: 1 };
    }
    if (!soundMap[origin] || soundMap[origin].setting !== 1) {
      soundMap[origin] = { last_modified: nowWinFileTime, setting: 1 };
    }
  }
  prefs.profile.content_settings.exceptions.media_stream_mic = micMap;
  prefs.profile.content_settings.exceptions.sound = soundMap;
  try {
    fs.writeFileSync(prefsFile, JSON.stringify(prefs), 'utf8');
  } catch {}
  return ORB_PROFILE_DIR;
}

export async function runOrbWindowAction(action = 'orb_front', { activate = true, topmost = true } = {}) {
  try {
    return await runFreefallInput({ action, activate, topmost });
  } catch {
    return { ok: false, found: false, hwnd: 0 };
  }
}

export async function bringOrbToFront({ activate = true, topmost = true, ensureOpen = true, port } = {}) {
  const curSettings = getSettings();
  const activePort = Number(port || curSettings.port || 4242);
  const siri = await runSiriOrb({ op: 'show', port: activePort, topmost, accent: curSettings.accentColor || '#22d3ee' }).catch(() => null);
  let bridge = await runOrbWindowAction('orb_bridge', { activate: false, topmost: false });
  if (!bridge.found && ensureOpen) {
    await openHudInDesktopBrowser(activePort, 'orb', { forceReopen: true });
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 250));
      bridge = await runOrbWindowAction('orb_bridge', { activate: false, topmost: false });
      if (bridge.found) break;
    }
  }
  return { ok: Boolean(siri?.ok || bridge.found), found: Boolean(siri?.visible || bridge.found), topmost, launched: Boolean(bridge.found) };
}

export async function setOrbTopmost(topmost = true) {
  return runSiriOrb({ op: 'topmost', topmost }).catch(() => ({ ok: false, topmost }));
}

export async function openHudInDesktopBrowser(port = 4242, mode = 'orb', { forceReopen = false } = {}) {
  const baseUrl = `http://127.0.0.1:${port}/`;
  const bridgeUrl = `${baseUrl}?bridge=1`;
  const browser = findDesktopBrowser();
  await runSiriOrb({ op: 'show', port, topmost: true, accent: getSettings().accentColor || '#22d3ee' }).catch(() => {});
  if (!forceReopen) {
    const existing = await runOrbWindowAction('orb_bridge', { activate: false, topmost: false });
    if (existing.found) {
      return browser || 'existing-orb';
    }
  }
  const profileDir = ensureOrbBrowserProfile(port);
  if (browser) {
    const args = [
      `--user-data-dir=${profileDir}`,
      `--app=${bridgeUrl}`,
      '--window-position=-3200,-3200',
      '--window-size=160,160',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-component-update',
      '--no-pings',
      '--renderer-process-limit=1',
      '--class=SigmaOrb'
    ];
    await shellExecute(browser, args);
    for (const delay of [300, 900, 2000]) {
      setTimeout(() => {
        runOrbWindowAction('orb_bridge', { activate: false, topmost: false }).catch(() => {});
      }, delay);
    }
    return browser;
  }
  return 'siri-pill-only';
}

export async function runShellCommand(command) {
  const trimmed = command.trim();
  if (!trimmed) {
    return { ok: false, stdout: '', stderr: 'Empty command.' };
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', trimmed],
      { timeout: 15000, maxBuffer: 1024 * 512, windowsHide: true }
    );
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').toString().trim(),
      stderr: (err.stderr || err.message || 'Command failed').toString().trim()
    };
  }
}

function formatUptime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}

async function generateBriefingReply(settings) {
  const telemetry = await getTelemetry(true);
  const state = getState();
  const pendingTasks = state.tasks.filter((t) => !t.done);
  const hour = new Date().getHours();
  const greeting =
    hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  const alerts = [];
  if (telemetry.cpu.usagePercent >= 85) alerts.push(`High CPU load (${telemetry.cpu.usagePercent}%)`);
  if (telemetry.memory.usagePercent >= 85) {
    alerts.push(`High memory usage (${telemetry.memory.usagePercent}%)`);
  }
  for (const d of telemetry.disks || []) {
    if (d.TotalGB > 0 && d.FreeGB / d.TotalGB < 0.1) {
      alerts.push(`Low disk space on ${d.DeviceID} (${d.FreeGB}GB left)`);
    }
  }

  const lines = [
    `${greeting}, ${settings.userName}. Sigma systems are online.`,
    `System status: ${formatTelemetrySummary(telemetry)}.`,
    alerts.length > 0 ? `Alerts: ${alerts.join('; ')}.` : 'All system vitals are nominal.',
    `Pending tasks: ${pendingTasks.length}${pendingTasks.length ? ` (next: "${pendingTasks[0].title}")` : ''}.`,
    `Saved notes: ${state.notes.length}.`
  ];

  const summary = lines.join(' ');
  addBriefing({
    title: `${greeting} Diagnostic Briefing`,
    summary,
    status: alerts.length > 0 ? 'warn' : 'ok',
    source: 'on-demand'
  });

  return {
    reply: summary,
    action: 'briefing',
    telemetry
  };
}

export async function resolveAndOpenApp(rawName) {
  const cleaned = rawName
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/^(?:the|my)\s+/i, '')
    .replace(/\s+(?:app|application|program)$/i, '')
    .trim()
    .toLowerCase();

  if (!cleaned) return null;

  const browserProfileMatch = cleaned.match(
    /^(brave(?:\s+browser)?|chrome|google chrome|edge|microsoft edge)(?:\s+(?:in\s+(?:my\s+)?|with\s+|on\s+|profile\s+)?(.*))?$/i
  );
  if (browserProfileMatch) {
    const baseKey = browserProfileMatch[1].toLowerCase();
    const mappedBrowser = APP_MAP[baseKey];
    const restProfile = String(browserProfileMatch[2] || '')
      .replace(/^(?:my|the)\s+/i, '')
      .replace(/\s+profile$/i, '')
      .trim();
    if (mappedBrowser) {
      const matchedProfile = restProfile ? findBrowserProfile(mappedBrowser.proc, restProfile) : null;
      if (!matchedProfile) {
        const existing = await runFreefallInput({ action: 'window_op', op: 'find', app: mappedBrowser.proc }).catch(() => null);
        if (existing?.found) {
          const fg = await bringAppToForegroundAndVerify(mappedBrowser.proc, { waitMs: 500 });
          return {
            label: mappedBrowser.label,
            kind: 'app',
            procHint: mappedBrowser.proc,
            alreadyOpen: true,
            foreground: fg.foreground
          };
        }
      }
      const launchArgs = [...(mappedBrowser.args || [])];
      if (!launchArgs.includes('--new-window')) {
        launchArgs.push('--new-window');
      }
      if (matchedProfile) {
        launchArgs.push(`--profile-directory=${matchedProfile.dir}`);
      }
      await launchTarget(mappedBrowser.target || '', null, launchArgs);
      const fg = await bringAppToForegroundAndVerify(mappedBrowser.proc, { waitMs: 500 });
      return {
        label: matchedProfile ? `${mappedBrowser.label} (${matchedProfile.name})` : mappedBrowser.label,
        kind: 'app',
        procHint: mappedBrowser.proc,
        profileMatched: matchedProfile?.name || null,
        foreground: fg.foreground
      };
    }
  }

  const browserReq = extractRequestedBrowser(rawName);
  if (browserReq) {
    const cleanSub = browserReq.target
      .replace(/^(?:the|my)\s+/i, '')
      .replace(/\s+(?:site|website|page|app)$/i, '')
      .trim();
    const subLower = cleanSub.toLowerCase();
    let targetUrl =
      SITE_MAP[subLower] ||
      (/^https?:\/\//i.test(MOBILE_APP_MAP[subLower]?.url || '') ? MOBILE_APP_MAP[subLower].url : '');
    if (!targetUrl && /^https?:\/\//i.test(cleanSub)) targetUrl = cleanSub;
    else if (!targetUrl && /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(cleanSub)) targetUrl = `https://${cleanSub}`;
    else if (!targetUrl && cleanSub) targetUrl = `https://www.google.com/search?q=${encodeURIComponent(cleanSub)}`;

    if (targetUrl) {
      const fg = await openSafeUrl(targetUrl, {
        browser: browserReq.browserProc,
        profile: browserReq.profileQuery
      });
      return {
        label: `${cleanSub} in ${browserReq.browserLabel}`,
        kind: 'url',
        browser: browserReq.browserProc,
        foreground: Boolean(fg?.foreground)
      };
    }
  }

  if (SITE_MAP[cleaned]) {
    const fg = await openSafeUrl(SITE_MAP[cleaned]);
    return { label: cleaned, kind: 'url', foreground: Boolean(fg?.foreground) };
  }

  const compact = cleaned.replace(/[^a-z0-9]/g, '');
  let mapped =
    APP_MAP[cleaned] ||
    Object.entries(APP_MAP).find(([k]) => k.replace(/[^a-z0-9]/g, '') === compact)?.[1];
  if (!mapped) {
    const aliasHit = resolveCanonicalAlias(rawName);
    if (aliasHit) {
      mapped = APP_MAP[aliasHit.entry.appKey] || APP_MAP[aliasHit.key];
      if (!mapped && SITE_MAP[aliasHit.entry.appKey]) {
        const fg = await openSafeUrl(SITE_MAP[aliasHit.entry.appKey]);
        return { label: aliasHit.entry.label, kind: 'url', foreground: Boolean(fg?.foreground) };
      }
    }
  }
  if (mapped) {
    const procHint = mapped.proc || mapped.target?.replace(/\.exe$/i, '') || cleaned;
    const targetExe =
      mapped.target && fs.existsSync(mapped.target)
        ? mapped.target
        : procHint === 'chrome' || procHint === 'brave' || procHint === 'msedge'
          ? findBrowserExecutable(procHint) || mapped.target || ''
          : mapped.target || '';
    return launchAndVerifyAppWindow({
      label: mapped.label,
      procHint,
      targetExe,
      appId: mapped.appId || '',
      args: mapped.args || [],
      protocolUrl: cleaned === 'whatsapp' ? 'whatsapp://' : ''
    });
  }

  const startApps = await getInstalledStartApps();

  const exact = startApps.find((a) => a.Name.toLowerCase() === cleaned);
  const compactExact = startApps.find((a) => a.Name.toLowerCase().replace(/[^a-z0-9]/g, '') === compact);
  const starts = startApps.find((a) => a.Name.toLowerCase().startsWith(cleaned));
  const compactStarts = compact ? startApps.find((a) => a.Name.toLowerCase().replace(/[^a-z0-9]/g, '').startsWith(compact)) : null;
  const contains = startApps.find((a) => a.Name.toLowerCase().includes(cleaned));
  let match = exact || compactExact || starts || compactStarts || contains;
  if (!match) {
    const fuzzy = fuzzyMatchApp(rawName, { installedApps: startApps, mode: 'open' });
    if (fuzzy.confident && fuzzy.best) {
      if (fuzzy.best.appId) {
        return launchAndVerifyAppWindow({
          label: fuzzy.best.label,
          procHint: fuzzy.best.proc || fuzzy.best.label.replace(/\s+/g, ''),
          appId: fuzzy.best.appId
        });
      }
      if (fuzzy.best.kind === 'site' && SITE_MAP[fuzzy.best.appKey]) {
        await openSafeUrl(SITE_MAP[fuzzy.best.appKey]);
        return { label: fuzzy.best.label, kind: 'url', foreground: true };
      }
      const fuzzyMapped = APP_MAP[fuzzy.best.appKey] || APP_MAP[fuzzy.best.canonical];
      if (fuzzyMapped) {
        const procHint = fuzzyMapped.proc || fuzzy.best.proc;
        const targetExe =
          fuzzyMapped.target && fs.existsSync(fuzzyMapped.target)
            ? fuzzyMapped.target
            : procHint === 'chrome' || procHint === 'brave' || procHint === 'msedge'
              ? findBrowserExecutable(procHint) || fuzzyMapped.target || ''
              : fuzzyMapped.target || '';
        return launchAndVerifyAppWindow({
          label: fuzzyMapped.label,
          procHint,
          targetExe,
          appId: fuzzyMapped.appId || '',
          args: fuzzyMapped.args || [],
          protocolUrl: (fuzzy.best.canonical === 'whatsapp' || fuzzy.best.appKey === 'whatsapp') ? 'whatsapp://' : ''
        });
      }
    }
  }

  if (match) {
    return launchAndVerifyAppWindow({
      label: match.Name,
      procHint: cleaned.replace(/\s+/g, '') || match.Name,
      appId: match.AppID
    });
  }

  return null;
}

function buildExcludeOrbTreePs() {
  return [
    "$allWmi = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue",
    "$orbPids = [System.Collections.Generic.HashSet[int]]::new()",
    `[void]$orbPids.Add(${process.pid})`,
    "foreach ($w in $allWmi) { if ($w.CommandLine -like '*orb-profile*' -or $w.CommandLine -like '*S:\\project\\sigma*' -or $w.CommandLine -like '*sigma_siri_orb*' -or $w.CommandLine -like '*sigma-tray*') { [void]$orbPids.Add([int]$w.ProcessId) } }",
    "$changed = $true; while ($changed) { $changed = $false; foreach ($w in $allWmi) { if ($orbPids.Contains([int]$w.ParentProcessId) -and $orbPids.Add([int]$w.ProcessId)) { $changed = $true } } }"
  ].join('; ');
}

export async function isProcessRunning(procHint, { ignoreOrbTree = true } = {}) {
  const safe = String(procHint || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) return false;
  const low = safe.toLowerCase();
  if (!ignoreOrbTree || (!low.includes('chrome') && !low.includes('edge'))) {
    try {
      const { stdout } = await execFileAsync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
        timeout: 4000,
        windowsHide: true
      });
      const lines = String(stdout || '').toLowerCase().split(/\r?\n/);
      return lines.some((l) => {
        const img = l.split(',')[0]?.replace(/^"|"$/g, '').replace(/\.exe$/, '') || '';
        return img === low || img.includes(low);
      });
    } catch {}
  }
  const excludePs = buildExcludeOrbTreePs();
  const res = await runShellCommand(
    `${excludePs}; $p = Get-Process -ErrorAction SilentlyContinue | Where-Object { -not $orbPids.Contains([int]$_.Id) -and ($_.ProcessName -ieq '${safe}' -or $_.ProcessName -like '*${safe}*') }; if ($p) { Write-Output 'RUNNING' }`
  );
  return Boolean(res.ok && res.stdout.includes('RUNNING'));
}

export async function getRunningAppNames() {
  try {
    const { stdout } = await execFileAsync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
      timeout: 3500,
      windowsHide: true
    });
    const set = new Set();
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const proc = line.split(',')[0]?.replace(/^"|"$/g, '').replace(/\.exe$/i, '').trim();
      if (proc && proc !== 'svchost' && proc !== 'conhost' && proc !== 'System' && proc !== 'Registry') {
        set.add(proc);
      }
    }
    return [...set];
  } catch {
    return [];
  }
}

export async function closeAppByName(rawName) {
  const norm = normalizeAppQuery(rawName);
  const cleaned = norm.cleaned;

  if (!cleaned || cleaned === 'explorer' || cleaned === 'file explorer') return null;

  const aliasHit = resolveCanonicalAlias(rawName);
  let mapped = APP_MAP[cleaned] || (aliasHit ? APP_MAP[aliasHit.entry.appKey] || APP_MAP[aliasHit.key] : null);
  let procCandidate = mapped?.proc || aliasHit?.entry?.proc || norm.compactLatin || cleaned.replace(/\s+/g, '');

  if (!mapped && !aliasHit) {
    const running = await getRunningAppNames();
    const fuzzy = fuzzyMatchApp(rawName, { runningApps: running, mode: 'close' });
    if (fuzzy.confident && fuzzy.best) {
      mapped = APP_MAP[fuzzy.best.appKey] || APP_MAP[fuzzy.best.canonical] || null;
      procCandidate = mapped?.proc || fuzzy.best.proc || procCandidate;
    }
  }

  const safeName = String(procCandidate || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeName) return null;

  const excludePs = buildExcludeOrbTreePs();
  const psScript = `${excludePs}; $p = Get-Process -ErrorAction SilentlyContinue | Where-Object { -not $orbPids.Contains([int]$_.Id) -and ($_.ProcessName -ieq '${safeName}' -or $_.ProcessName -like '*${safeName}*') }; if ($p) { $name = $p[0].ProcessName; $p | Stop-Process -Force -ErrorAction SilentlyContinue; Write-Output $name }`;
  const res = await runShellCommand(psScript);
  if (res.ok && res.stdout) {
    return mapped?.label || aliasHit?.entry?.label || res.stdout.split(/\r?\n/)[0].trim();
  }
  return null;
}

let conversationMemory = [];
let weatherCache = { key: '', updatedAt: 0, text: '' };
let phoneDispatcher = null;

export function setPhoneDispatcher(fn) {
  phoneDispatcher = fn;
}

function dispatchPhoneAction(payload) {
  const local = phoneDispatcher ? phoneDispatcher(payload) : { delivered: 0 };
  if (local.delivered === 0) {
    const s = getSettings();
    if (s.gistId && s.gistToken) {
      pushPhoneActionToCloud(payload).catch(() => {});
      return { delivered: 0, queuedCloud: true };
    }
  }
  return local;
}

function splitRecipientAndMessage(rest) {
  const clean = String(rest || '').trim();
  const explicit = clean.match(/^(.+?)\s+(?:saying|that|:)\s*(.+)$/i);
  if (explicit) {
    return { toQuery: explicit[1].trim(), message: explicit[2].trim() };
  }

  const lower = clean.toLowerCase();
  const contacts = [...getState().contacts].sort((a, b) => b.name.length - a.name.length);
  for (const c of contacts) {
    const cname = c.name.toLowerCase();
    if (lower === cname) return { toQuery: c.name, message: '' };
    if (lower.startsWith(`${cname} `)) {
      return { toQuery: c.name, message: clean.slice(c.name.length).trim() };
    }
    const first = cname.split(/\s+/)[0];
    if (first && lower.startsWith(`${first} `)) {
      return { toQuery: first, message: clean.slice(first.length).trim() };
    }
  }

  const parts = clean.split(/\s+/);
  return {
    toQuery: parts[0] || clean,
    message: parts.slice(1).join(' ')
  };
}

function resolvePhoneContactOrNumber(rawQuery) {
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

function sendCallToPhone(targetQuery, { returnDirectly = false } = {}) {
  const settings = getSettings();
  const resolved = resolvePhoneContactOrNumber(targetQuery);
  if (!resolved.phone) {
    return {
      reply: `No phone number saved for "${resolved.query}", ${settings.userName}. Add one via: add contact ${resolved.query || 'name'} +91XXXXXXXXXX`,
      action: 'phone_needs_number'
    };
  }
  const payload = {
    type: 'call',
    name: resolved.name,
    phone: resolved.phone
  };
  if (returnDirectly) {
    return {
      reply: `Dialing ${resolved.name} (${resolved.phone}), ${settings.userName}.`,
      action: 'phone_call',
      phoneAction: payload
    };
  }
  const { delivered, queuedCloud } = dispatchPhoneAction(payload);
  if (delivered === 0 && !queuedCloud) {
    return {
      reply: `Your phone isn't connected right now, ${settings.userName}. Open the Phone URL (/phone) on your phone first so I can dial ${resolved.name} (${resolved.phone}).`,
      action: 'phone_offline'
    };
  }
  return {
    reply: `Dialing ${resolved.name} (${resolved.phone}) on your phone${queuedCloud ? ' (via Shared Brain)' : ''}, ${settings.userName}.`,
    action: 'phone_call'
  };
}

function sendSmsToPhone(targetQuery, message = '', { returnDirectly = false } = {}) {
  const settings = getSettings();
  const resolved = resolvePhoneContactOrNumber(targetQuery);
  if (!resolved.phone) {
    return {
      reply: `No phone number saved for "${resolved.query}". Add one via: add contact ${resolved.query || 'name'} +91XXXXXXXXXX`,
      action: 'phone_needs_number'
    };
  }
  const payload = {
    type: 'sms',
    name: resolved.name,
    phone: resolved.phone,
    message: String(message || '').trim()
  };
  if (returnDirectly) {
    return {
      reply: `Opening SMS to ${resolved.name}, ${settings.userName}.`,
      action: 'phone_sms',
      phoneAction: payload
    };
  }
  const { delivered, queuedCloud } = dispatchPhoneAction(payload);
  if (delivered === 0 && !queuedCloud) {
    return {
      reply: `Your phone isn't connected right now. Open /phone on your phone first to message ${resolved.name}.`,
      action: 'phone_offline'
    };
  }
  return {
    reply: `Opening SMS to ${resolved.name} on your phone${queuedCloud ? ' (via Shared Brain)' : ''}, ${settings.userName}.`,
    action: 'phone_sms'
  };
}

export function clearConversationMemory() {
  conversationMemory = [];
  return startNewConversationSession('New Conversation');
}

function pushMemory(role, text) {
  conversationMemory.push({ role, parts: [{ text }] });
  if (conversationMemory.length > 24) {
    conversationMemory = conversationMemory.slice(-24);
  }
}

async function fetchWeather(cityQuery = '') {
  const settings = getSettings();
  const targetCity = (cityQuery || settings.city || '').trim();
  const cacheKey = targetCity.toLowerCase();
  const now = Date.now();
  if (weatherCache.key === cacheKey && weatherCache.text && now - weatherCache.updatedAt < 1800_000) {
    return weatherCache.text;
  }

  const loc = targetCity ? encodeURIComponent(targetCity) : '';
  const res = await fetch(`https://wttr.in/${loc}?format=j1`, {
    signal: AbortSignal.timeout(4500),
    headers: { 'User-Agent': 'SigmaAssistant/1.0' }
  });
  if (!res.ok) throw new Error(`Weather service returned ${res.status}`);
  const data = await res.json();
  const cur = data?.current_condition?.[0];
  const area = data?.nearest_area?.[0];
  if (!cur) throw new Error('Weather data unavailable');
  const place = area?.areaName?.[0]?.value || targetCity || 'your location';
  const desc = cur.weatherDesc?.[0]?.value || 'Clear';
  const summary = `Weather in ${place}: ${cur.temp_C}°C (feels like ${cur.FeelsLikeC}°C), ${desc}, humidity ${cur.humidity}%, wind ${cur.windspeedKmph} km/h.`;
  weatherCache = { key: cacheKey, updatedAt: now, text: summary };
  return summary;
}

async function fetchWikiSummary(topic) {
  const slug = encodeURIComponent(topic.trim().replace(/\s+/g, '_'));
  const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${slug}`, {
    signal: AbortSignal.timeout(4500),
    headers: { 'User-Agent': 'SigmaAssistant/1.0' }
  });
  if (!res.ok) return null;
  const data = await res.json();
  if (!data?.extract) return null;
  const sentences = data.extract.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ');
  return sentences || data.extract;
}

function parseTimerCommand(input) {
  const m = input.match(
    /^(?:please\s+)?(?:set\s+(?:a\s+)?)?(?:timer|alarm|countdown)\s+(?:for\s+)?(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?:\s+(?:for|to|named|called)?\s*(.+))?$/i
  ) || input.match(
    /^(?:please\s+)?remind\s+me\s+in\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\s+(?:to\s+)?(.+)$/i
  );
  if (!m) return null;
  const amount = Number(m[1]);
  const unit = m[2].toLowerCase();
  const mult = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
  const seconds = Math.min(86400, Math.max(1, amount * mult));
  const label = (m[3] || `${amount}${unit[0]} timer`).trim();
  return { seconds, label };
}

export async function sendMediaKey(charCode) {
  await runShellCommand(`(New-Object -ComObject WScript.Shell).SendKeys([char]${charCode})`);
}

async function askGeminiText(prompt, settings = getSettings()) {
  if (!settings?.geminiApiKey) return '';
  const safePrompt = scrubSensitiveText(prompt);
  const res = await postGeminiWithFallback(settings, {
    contents: [{ role: 'user', parts: [{ text: safePrompt }] }],
    generationConfig: { temperature: 0.4 }
  });
  const data = await res.json();
  return (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
}

export async function askGeminiVisionJson({ imageBase64, mimeType = 'image/jpeg', prompt, systemText = '' }, settings = getSettings()) {
  if (!settings?.geminiApiKey) {
    throw new Error('Add a Gemini API key in Settings for visual UI grounding.');
  }
  const safePrompt = scrubSensitiveText(prompt);
  const payload = {
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents: [
      {
        role: 'user',
        parts: [
          { text: safePrompt },
          { inlineData: { mimeType, data: imageBase64 } }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json'
    }
  };
  const res = await postGeminiWithFallback(settings, payload);
  const data = await res.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return JSON.parse(raw);
}

const FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-flash-lite-latest'];

function normalizeSongQuery(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/\s+(?:on\s+(?:youtube|spotify)|for me|please|on\s+(?:my\s+)?(?:phone|mobile|pc|laptop))$/gi, '')
    .trim();
  if (!cleaned || /^(?:a\s+|any\s+|some\s+|the\s+)?(?:song|songs|music|track)$/i.test(cleaned)) {
    return 'top trending hit song';
  }
  return /\b(?:song|music|audio|lyrics|track)\b/i.test(cleaned) ? cleaned : `${cleaned} song`;
}

export async function findYouTubeVideo(rawQuery) {
  const query = normalizeSongQuery(rawQuery);
  try {
    const ytRes = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      signal: AbortSignal.timeout(8000),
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
    if (!match) return { query, videoId: null, title: query, watchUrl: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}` };
    let title = match[2];
    try { title = JSON.parse(`"${title}"`); } catch {}
    return {
      query,
      videoId: match[1],
      title,
      watchUrl: `https://www.youtube.com/watch?v=${match[1]}`
    };
  } catch {
    return { query, videoId: null, title: query, watchUrl: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}` };
  }
}

async function postGemini(model, apiKey, body, timeoutMs = 15000) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(body)
  });
}

async function postGeminiWithFallback(settings, body, opts = {}) {
  const preferred = (settings.geminiModel || 'gemini-3.1-flash-lite').trim();
  const allCandidates = [...new Set([preferred, ...FALLBACK_MODELS])];
  const candidates = Number(opts?.maxAttempts) > 0 ? allCandidates.slice(0, Number(opts.maxAttempts)) : allCandidates;
  const timeoutMs = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000;
  let lastStatus = 0;
  let lastMessage = '';
  let hadBusy = false;

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    let res;
    try {
      res = await postGemini(model, settings.geminiApiKey, body, timeoutMs);
    } catch (err) {
      hadBusy = true;
      lastMessage = err?.message || 'Network timeout';
      continue;
    }
    if (res.ok) return res;

    lastStatus = res.status;
    if (res.status === 503 || res.status === 429) hadBusy = true;
    const raw = await res.text().catch(() => '');
    try {
      const parsed = JSON.parse(raw);
      lastMessage = parsed?.error?.message || raw;
    } catch {
      lastMessage = raw;
    }

    const retryable = [404, 429, 500, 502, 503, 504].includes(res.status);
    if (!retryable) break;
    if (i < candidates.length - 1 && res.status !== 404) {
      await new Promise((r) => setTimeout(r, 450));
    }
  }

  if (hadBusy || lastStatus === 503 || lastStatus === 429) {
    throw new Error('Cloud AI models are temporarily busy (503). Please try again in a few seconds');
  }
  throw new Error(`Gemini error (${lastStatus}): ${String(lastMessage).slice(0, 120)}`);
}

function buildSigmaSystemPrompt(message, settings, telemetry, state, { isMobile = false, preContext = null, liveContextText = '' } = {}) {
  const profile = getProfile();
  const profileLine = profile?.summaryText ? `User personal profile & preferences: ${profile.summaryText}` : '';
  const isCodingOrFollowUp = Boolean(
    preContext?.analysis?.isCodingFollowUp ||
      preContext?.analysis?.isContinue ||
      /\b(code|html|css|js|javascript|python|react|node|sql|page|component|script|function|api|bug|error|ui|animation|responsive|theme)\b/i.test(message)
  );

  return [
    isMobile
      ? `You are ${settings.assistantName} Mobile, a calm, concise J.A.R.V.I.S.-style AI assistant running directly on the user's phone (do NOT launch apps or browser windows on the PC unless the user explicitly says "on PC").`
      : `You are ${settings.assistantName}, a calm, concise, intelligent J.A.R.V.I.S.-style AI assistant running on the user's Windows PC.`,
    `Address the user as "${settings.userName}" occasionally without overdoing it.`,
    profileLine,
    profile?.learningPreferences?.studySequence
      ? `When answering study, coding, or placement questions, follow "${profile.learningPreferences.studySequence}" in simple English (with an easy Thanglish meaning if helpful).`
      : '',
    isMobile ? 'Active client: Mobile Phone.' : `Live PC telemetry: ${formatTelemetrySummary(telemetry)}.`,
    `Pending tasks (${state.tasks.filter((t) => !t.done).length}): ${state.tasks
      .filter((t) => !t.done)
      .slice(0, 5)
      .map((t) => t.title)
      .join('; ') || 'none'}.`,
    `Saved notes (${state.notes.length}): ${state.notes
      .slice(0, 5)
      .map((n) => n.text)
      .join('; ') || 'none'}.`,
    `Saved contacts (${state.contacts.length}): ${state.contacts
      .slice(0, 8)
      .map((c) => `${c.name}${c.email ? `<${c.email}>` : ''}${c.phone ? `[${c.phone}]` : ''}`)
      .join('; ') || 'none'}.`,
    `Current real-world date & time: ${new Date().toString()}.`,
    liveContextText
      ? `=== LIVE WEB & NEWS CONTEXT (AUTHORITATIVE OVER TRAINING KNOWLEDGE & PRIOR TURNS) ===\n${liveContextText}\nUse ONLY these retrieved live facts for current officeholders, recent events, and news. Attribute statements explicitly to their named sources (e.g., Wikipedia, The Hindu, ANI News) early in your reply, and present political/current-affairs information neutrally without rankings or bias.`
      : '',
    preContext?.workingMemoryText ? `=== CONTINUOUS CONVERSATION & LONG-TERM MEMORY ===\n${preContext.workingMemoryText}` : '',
    preContext?.followUpGuidance ? `=== FOLLOW-UP DIRECTIVE ===\n${preContext.followUpGuidance}` : '',
    `Never ignore prior conversation context or ask the user to repeat details already present in memory. If genuinely ambiguous, ask one short clarifying question.`,
    `HONESTY & CAPABILITIES RULE: You DO have real Telegram Bot API send_telegram_file delivery, local PC file search, WhatsApp, Chrome, and desktop automation on this PC. NEVER lie, guess, or say banned excuses like "permission illa", "API access illa", "system limitations", "folder-la irundhu eduthukonga", or falsely claim you sent an email or file unless an executed tool returned success.`,
    `STRICT CHANNEL & CONTACT RULE: When user asks to send any file (resume / ரிஸியூம / CV / photo / PDF / video / zip / document) on Telegram or "enakku anuppu", DO NOT write a text excuse — ALWAYS emit action {"type":"send_telegram_file","value":"<query>|<resume|photo|pdf|video|zip|any>"} with reply "" so the real tool runs and reports the actual Telegram API result. For complex multi-step UI tasks (e.g. open app + click/type/reply/solve), emit action {"type":"run_multi_step_task","value":"<full user goal>"} with reply "". ONLY use "send_email" if the user explicitly wrote "email"/"mail"/"gmail". ONLY use "send_whatsapp" if the user explicitly wrote "whatsapp". NEVER guess unmentioned contact names (like "Umesh"). NEVER save passwords, OTP, or bank details in memory.`,
    `Respond in valid JSON only with shape: {"reply": string, "action": null | {"type": "open_app"|"close_app"|"open_url"|"run_multi_step_task"|"play_song"|"web_search"|"add_note"|"add_task"|"complete_task"|"add_contact"|"set_timer"|"send_telegram_file"|"send_email"|"send_whatsapp"|"whatsapp_call"|"whatsapp_screening"|"call_phone"|"send_sms"|"ring_phone"|"lock_pc"|"shutdown_sigma", "value": string}}.`,
    isCodingOrFollowUp
      ? `When generating or modifying code, put a brief 1-2 sentence summary followed by clean, complete, updated code in markdown code fences (\`\`\`lang ... \`\`\`) inside "reply". Modify existing code incrementally instead of starting over unless explicitly asked.`
      : `For add_contact, set value as "<name>|<email>|<phone>". For set_timer, set value as "<seconds>|<label>". For send_email, set value as "<recipientNameOrEmail>|<subject>|<bodyText>". For send_whatsapp, set value as "<recipientNameOrPhone>|<message>". For whatsapp_call, set value as "<contactNameOrPhone>|<relayMessage>". For whatsapp_screening, set value as "on"|"off"|"status". For call_phone, set value as "<contactNameOrNumber>". For send_sms, set value as "<contactNameOrNumber>|<message>". Keep non-coding replies crisp (1-3 sentences) and suitable for voice synthesis.`
  ].filter(Boolean).join('\n');
}

async function callGeminiIfConfigured(message, settings, telemetry, state, { isMobile = false, preContext = null, liveContextText = '' } = {}) {
  if (!settings.geminiApiKey) return null;
  const systemPrompt = buildSigmaSystemPrompt(message, settings, telemetry, state, {
    isMobile,
    preContext,
    liveContextText
  });
  const turns = preContext?.historyTurns?.length ? preContext.historyTurns : conversationMemory;
  const payload = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [...turns, { role: 'user', parts: [{ text: message }] }],
    generationConfig: {
      temperature: 0.55,
      responseMimeType: 'application/json'
    }
  };

  const res = await postGeminiWithFallback(settings, payload);
  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const parsed = JSON.parse(rawText);
  pushMemory('user', message);
  if (parsed?.reply) pushMemory('model', parsed.reply);
  return parsed;
}

let screenShareActive = false;
let sessionScreenAuthorized = false;

export async function capturePcScreenBase64(scope = 'full') {
  const ctx = await captureScreenContext({ scope, includeOcr: false });
  return ctx.imageBase64;
}

export function grantScreenPermission({ persist = false } = {}) {
  sessionScreenAuthorized = true;
  if (persist) {
    updateSettings({ screenPermissionGranted: true });
  }
}

export function isScreenAuthorized(settings = getSettings(), context = {}) {
  return Boolean(
    context?.screenAuthorized ||
      settings?.screenPermissionGranted ||
      sessionScreenAuthorized ||
      screenShareActive
  );
}

export async function testElevenLabsVoice(settings = getSettings()) {
  const apiKey = String(settings?.elevenLabsApiKey || '').trim();
  const voiceId = String(settings?.elevenLabsVoiceId || '').trim();
  if (!apiKey || !voiceId) {
    return { ok: false, status: 400, error: 'Both elevenLabsApiKey and elevenLabsVoiceId are required.' };
  }
  try {
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg'
        },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          text: 'Ready.',
          model_id: settings.elevenLabsModel || 'eleven_flash_v2_5'
        })
      }
    );
    if (res.ok) {
      const buf = await res.arrayBuffer();
      return { ok: true, status: res.status, bytes: buf.byteLength };
    }
    const raw = await res.text().catch(() => '');
    let msg = raw;
    try { msg = JSON.parse(raw)?.detail?.message || raw; } catch {}
    return { ok: false, status: res.status, error: String(msg).slice(0, 180) };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'Network error' };
  }
}

export async function analyzeScreenFrame(imageBase64, mimeType = 'image/jpeg', prompt = '', extra = {}) {
  const settings = getSettings();
  const cleanPrompt =
    String(prompt || '').trim() ||
    'Describe what is on my screen concisely and point out anything helpful or actionable.';
  const winLabel = extra?.activeWindow?.title
    ? `${extra.activeWindow.processName ? `[${extra.activeWindow.processName}] ` : ''}${extra.activeWindow.title}`
    : '';
  const ocrSnippet = String(extra?.ocrText || '').trim().slice(0, 2500);

  if (!settings.geminiApiKey) {
    const shotsDir = path.join(DATA_DIR, 'screenshots');
    if (!fs.existsSync(shotsDir)) fs.mkdirSync(shotsDir, { recursive: true });
    const filePath = path.join(shotsDir, `screen-${Date.now()}.jpg`);
    fs.writeFileSync(filePath, Buffer.from(imageBase64, 'base64'));
    const ocrPreview = ocrSnippet ? ` Detected OCR text: "${ocrSnippet.slice(0, 220)}"` : '';
    return {
      reply: `${winLabel ? `Active window: ${winLabel}. ` : ''}Saved screen snapshot to ${filePath}.${ocrPreview}`,
      action: 'screen_snapshot',
      activeWindow: extra?.activeWindow || null,
      ocrText: ocrSnippet
    };
  }

  const contextText = [
    winLabel ? `Active window: ${winLabel}` : '',
    ocrSnippet ? `Extracted screen OCR text:\n${ocrSnippet}` : '',
    `User request: ${cleanPrompt}`
  ]
    .filter(Boolean)
    .join('\n\n');

  const payload = {
    systemInstruction: {
      parts: [
        {
          text: `You are ${settings.assistantName}, a J.A.R.V.I.S.-style AI seeing the user's shared Windows screen. Address the user as "${settings.userName}". Combine the screenshot image, active window title, and OCR text carefully — including messages, emails, buttons, code, errors, or questions — and directly answer, explain, fix, or draft the exact reply the user asked for in 2-5 crisp sentences suitable for voice or overlay display.`
        }
      ]
    },
    contents: [
      {
        role: 'user',
        parts: [
          { text: contextText },
          { inlineData: { mimeType, data: imageBase64 } }
        ]
      }
    ]
  };

  try {
    const res = await postGeminiWithFallback(settings, payload);
    const data = await res.json();
    const reply = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    const finalReply = reply || `I inspected your screen${winLabel ? ` (${winLabel})` : ''}, ${settings.userName}, but didn't detect clear content.`;
    pushMemory('user', `[Screen] ${cleanPrompt}`);
    pushMemory('model', finalReply);
    appendHistory({ input: `[Screen] ${cleanPrompt}`, action: 'screen_vision', ok: true });
    return {
      reply: finalReply,
      action: 'screen_vision',
      activeWindow: extra?.activeWindow || null,
      ocrChars: ocrSnippet.length
    };
  } catch (err) {
    if (ocrSnippet || winLabel) {
      return {
        reply: `${winLabel ? `Window: ${winLabel}. ` : ''}Cloud vision is busy (${err.message}). Local OCR text: "${ocrSnippet.slice(0, 260)}"`,
        action: 'screen_ocr_fallback',
        activeWindow: extra?.activeWindow || null,
        ocrChars: ocrSnippet.length
      };
    }
    throw err;
  }
}

export async function observeScreenWithContext({ scope = 'full', prompt = '', taskId = '' } = {}) {
  if (taskId) {
    updateTask(taskId, {
      status: 'Observing Screen',
      progress: 40,
      currentAction: `Capturing ${scope === 'active' ? 'active window' : 'screen'} + running OCR...`
    });
  }
  const ctx = await captureScreenContext({ scope, includeOcr: true });
  if (taskId) {
    updateTask(taskId, {
      status: 'Observing Screen',
      progress: 75,
      currentAction: `Analyzing ${ctx.activeWindow?.processName || 'screen'} (${ctx.ocrText?.length || 0} OCR chars)...`
    });
  }
  const vision = await analyzeScreenFrame(ctx.imageBase64, 'image/jpeg', prompt, {
    activeWindow: ctx.activeWindow,
    ocrText: ctx.ocrText
  });
  return {
    ...vision,
    scope: ctx.scope,
    monitorCount: ctx.monitorCount,
    resolution: `${ctx.width}x${ctx.height}`,
    screenShareActive
  };
}

function buildOfflineEmailDraft(recipientLabel, topic, userName) {
  const cleanTopic = String(topic || '').trim().replace(/[.!?]+$/, '');
  const lower = cleanTopic.toLowerCase();
  const firstName = recipientLabel ? recipientLabel.split(/\s+/)[0] : '';
  const greeting = firstName ? `Hi ${firstName},` : 'Hi,';
  const sender = userName && userName.toLowerCase() !== 'sigma' ? userName : 'Siva';
  const signOff = `Thanks,\n${sender}`;

  if (/\bleave\b/.test(lower)) {
    const when = /\btomorrow\b/.test(lower) ? 'tomorrow' : 'today';
    const place = /\b(clg|college)\b/.test(lower) ? 'college' : '';
    const detail = place
      ? `I won't be able to attend ${place} ${when} and need to take leave.`
      : `I won't be able to make it ${when} and need to take leave.`;
    return {
      subject: `Leave Request - ${when.charAt(0).toUpperCase() + when.slice(1)}`,
      body: `${greeting}\n\n${detail} Please let me know if anything urgent needs my attention.\n\n${signOff}`
    };
  }
  if (/\blate\b/.test(lower)) {
    return {
      subject: 'Running Late Today',
      body: `${greeting}\n\nJust letting you know I'm running a bit late (${cleanTopic}). I'll join as soon as I can.\n\n${signOff}`
    };
  }
  if (/\bmeeting|call\b/.test(lower)) {
    return {
      subject: 'Quick Sync / Meeting',
      body: `${greeting}\n\nCould we connect regarding: ${cleanTopic}?\n\n${signOff}`
    };
  }
  return {
    subject: cleanTopic ? cleanTopic.charAt(0).toUpperCase() + cleanTopic.slice(1) : 'Quick Note',
    body: `${greeting}\n\n${cleanTopic || 'Hope you are doing well.'}\n\n${signOff}`
  };
}

async function sendSmtpEmail(settings, { to, subject, body }) {
  const psScript = `
    $msg = New-Object System.Net.Mail.MailMessage
    $msg.From = $env:SIGMA_SMTP_FROM
    $msg.To.Add($env:SIGMA_SMTP_TO)
    $msg.Subject = $env:SIGMA_SMTP_SUBJ
    $msg.Body = $env:SIGMA_SMTP_BODY
    $smtp = New-Object System.Net.Mail.SmtpClient($env:SIGMA_SMTP_HOST, [int]$env:SIGMA_SMTP_PORT)
    $smtp.EnableSsl = $true
    $smtp.Credentials = New-Object System.Net.NetworkCredential($env:SIGMA_SMTP_FROM, $env:SIGMA_SMTP_PASS)
    $smtp.Send($msg)
  `;
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    {
      timeout: 15000,
      windowsHide: true,
      env: {
        ...process.env,
        SIGMA_SMTP_FROM: settings.smtpEmail,
        SIGMA_SMTP_PASS: settings.smtpPassword,
        SIGMA_SMTP_HOST: settings.smtpHost || 'smtp.gmail.com',
        SIGMA_SMTP_PORT: String(settings.smtpPort || 587),
        SIGMA_SMTP_TO: to,
        SIGMA_SMTP_SUBJ: subject,
        SIGMA_SMTP_BODY: body
      }
    }
  );
}

async function composeAndSendEmail({ toQuery = '', topic = '', rawInput = '', explicitSubject = '', explicitBody = '', isMobile = false }) {
  const settings = getSettings();
  const cleanTo = String(toQuery || '').trim().replace(/^(?:my\s+|the\s+)/i, '').replace(/[.!?]+$/, '');
  const inlineEmailMatch = cleanTo.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const contact = inlineEmailMatch ? null : findContact(cleanTo);
  const toEmail = inlineEmailMatch ? inlineEmailMatch[0] : contact?.email || '';
  const recipientLabel = contact?.name || (inlineEmailMatch ? '' : cleanTo);

  let subject = explicitSubject;
  let body = explicitBody;

  if (!subject || !body) {
    if (settings.geminiApiKey) {
      try {
        const res = await postGeminiWithFallback(settings, {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: `Draft a concise polite email for this request: "${rawInput || topic}". Recipient name: "${recipientLabel || 'Friend'}". Sender name: "${settings.userName}". Return JSON only: {"subject": string, "body": string}.`
                }
              ]
            }
          ],
          generationConfig: { temperature: 0.5, responseMimeType: 'application/json' }
        });
        const data = await res.json();
          const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
          if (parsed.subject && parsed.body) {
            subject = parsed.subject;
            body = parsed.body;
          }
      } catch {
        // Fall back to deterministic template below
      }
    }
    if (!subject || !body) {
      const draft = buildOfflineEmailDraft(recipientLabel, topic || rawInput, settings.userName);
      subject = subject || draft.subject;
      body = body || draft.body;
    }
  }

  const mode = settings.emailMode || 'gmail';
  if (mode === 'smtp') {
    if (!settings.smtpEmail || !settings.smtpPassword) {
      return {
        reply: `Direct SMTP Auto-Send is selected, but your SMTP email or App Password isn't saved in Settings yet, ${settings.userName}.`,
        action: 'email_needs_setup'
      };
    }
    if (!toEmail) {
      return {
        reply: `Couldn't find an email address for "${recipientLabel || 'that recipient'}". Save it in the APPS tab first so I can send automatically.`,
        action: 'email_needs_recipient'
      };
    }
    await sendSmtpEmail(settings, { to: toEmail, subject, body });
    return {
      reply: `Email sent automatically via SMTP to ${toEmail} (Subject: "${subject}"), ${settings.userName}.`,
      action: 'email_sent'
    };
  }

  if (mode === 'mailto') {
    const mailtoUrl = `mailto:${encodeURIComponent(toEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    if (isMobile) {
      return {
        reply: `Opening your phone Mail app${toEmail ? ` for ${toEmail}` : ''} (Subject: "${subject}").`,
        action: 'email_composed_mobile',
        phoneAction: { type: 'open_url', label: 'Mail', url: mailtoUrl, directScheme: true }
      };
    }
    await shellExecute(mailtoUrl);
  } else {
    const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(toEmail)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    if (isMobile) {
      return {
        reply: `Opening Gmail compose on your phone${toEmail ? ` for ${toEmail}` : ''} (Subject: "${subject}").`,
        action: 'email_composed_mobile',
        phoneAction: { type: 'open_url', label: 'Gmail', url: gmailUrl, androidPackage: 'com.google.android.gm' }
      };
    }
    await openSafeUrl(gmailUrl);
  }

  const missingNote = !toEmail
    ? ` Tip: save a contact in the APPS tab so I auto-fill the recipient next time.`
    : '';
  return {
    reply: `Drafted in ${mode === 'mailto' ? 'your Mail app' : 'Gmail compose'}${toEmail ? ` for ${toEmail}` : ''} (Subject: "${subject}"). Click Send in Gmail, or enable Direct SMTP Auto-Send in Settings to send automatically without clicking.${missingNote}`,
    action: 'email_composed'
  };
}

function splitRecipientAndTopic(rest) {
  const clean = String(rest || '').trim();
  const explicitMatch = clean.match(/^(.+?)\s+(?:saying|that|:)\s*(.+)$/i);
  if (explicitMatch) {
    return { toQuery: explicitMatch[1].trim(), explicitMsg: explicitMatch[2].trim(), topic: '' };
  }
  const topicMatch = clean.match(/^(.+?)\s+(?:for|about|regarding|asking|to ask|on)\s+(.+)$/i);
  if (topicMatch) {
    return { toQuery: topicMatch[1].trim(), explicitMsg: '', topic: topicMatch[2].trim() };
  }
  const split = splitRecipientAndMessage(clean);
  return { toQuery: split.toQuery, explicitMsg: split.message, topic: '' };
}

async function draftNaturalChatMessage({ toName, topic, rawInput, settings }) {
  const cleanTopic = String(topic || '').trim();
  const cleanName = String(toName || '').trim().split(/\s+/)[0] || '';
  const fallback = /\bnext\s+plan\b/i.test(cleanTopic)
    ? `Hey${cleanName ? ` ${cleanName}` : ''}, what's our next plan?`
    : /\?$/.test(cleanTopic)
      ? `Hey${cleanName ? ` ${cleanName}` : ''}, ${cleanTopic.charAt(0).toLowerCase() + cleanTopic.slice(1)}`
      : `Hey${cleanName ? ` ${cleanName}` : ''}, regarding ${cleanTopic.replace(/[.!?]+$/, '')}.`;

  if (!settings?.geminiApiKey) return fallback;
  try {
    const prompt = [
      `Draft a short, natural 1-sentence WhatsApp message from ${settings.userName || 'me'} to ${toName || 'a friend'}.`,
      `User command: "${rawInput}"`,
      `Topic: "${cleanTopic}"`,
      `Output ONLY the exact message text to send, with no quotes, labels, or markdown.`
    ].join('\n');
    const draft = String(await askGeminiText(prompt, settings)).trim().replace(/^["']|["']$/g, '');
    if (draft && draft.length <= 280 && !/^i\s+(?:cannot|can't|don't)/i.test(draft)) {
      return draft;
    }
  } catch {}
  return fallback;
}

async function focusWhatsAppDesktopWindow() {
  let win = await runFreefallInput({ action: 'window_op', op: 'restore', app: 'whatsapp' }).catch(() => null);
  if (win?.ok) return win;

  await resolveAndOpenApp('whatsapp');
  for (let i = 0; i < 14; i++) {
    await new Promise((r) => setTimeout(r, 380));
    win = await runFreefallInput({ action: 'window_op', op: 'restore', app: 'whatsapp' }).catch(() => null);
    if (win?.ok) return win;
  }
  return null;
}

async function runWhatsAppStepByStep({
  toQuery = '',
  explicitMsg = '',
  topic = '',
  rawInput = '',
  autoSend = true,
  taskId = null
} = {}) {
  const settings = getSettings();
  const cleanTo = String(toQuery || '').trim().replace(/^(?:my\s+|the\s+)/i, '').replace(/[.!?]+$/, '');
  const contact = findContact(cleanTo);
  const contactCleanName = String(contact?.name || '')
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '')
    .trim();
  const searchQuery = cleanTo || contactCleanName || 'Varun';
  const displayName = contactCleanName || cleanTo || 'contact';

  // Compose message first if topic is specified
  const finalMessage = explicitMsg || (topic
    ? await draftNaturalChatMessage({ toName: displayName, topic, rawInput, settings })
    : '');

  // Step 1: Open & Focus WhatsApp Desktop
  if (taskId) updateTask(taskId, { status: 'Working', progress: 15, currentAction: 'Step 1/5: Opening WhatsApp Desktop...' });
  const waWin = await focusWhatsAppDesktopWindow();
  if (!waWin?.ok) {
    return {
      reply: `Could not open WhatsApp Desktop window, ${settings.userName}. Make sure WhatsApp is installed and signed in.`,
      action: 'whatsapp_open_failed',
      verified: false
    };
  }
  await new Promise((r) => setTimeout(r, 240));

  // Step 2: Search recipient in WhatsApp (Ctrl+F -> clear -> paste searchQuery)
  if (taskId) updateTask(taskId, { status: 'Working', progress: 35, currentAction: `Step 2/5: Searching "${searchQuery}" in WhatsApp...` });
  await runFreefallInput({ action: 'press', chord: 'ctrl+f' });
  await new Promise((r) => setTimeout(r, 150));
  await runFreefallInput({ action: 'press', chord: 'ctrl+a' });
  await runFreefallInput({ action: 'press', chord: 'bs' });
  await new Promise((r) => setTimeout(r, 80));
  await runFreefallInput({ action: 'paste', text: searchQuery });
  await new Promise((r) => setTimeout(r, 900));

  // Step 3: Locate & Open chat in WhatsApp
  if (taskId) updateTask(taskId, { status: 'Working', progress: 58, currentAction: `Step 3/5: Opening chat with ${displayName}...` });
  let openedByVision = false;
  if (isScreenAuthorized(settings) && settings.geminiApiKey) {
    try {
      const ctx = await captureScreenContext({ scope: 'active', includeOcr: true });
      if (ctx?.imageBase64) {
        const prompt = [
          `This is WhatsApp Desktop after searching "${searchQuery}".`,
          `Locate the TOP matching chat result row in the left Chats list for "${searchQuery}" (do NOT pick the search input box at the top).`,
          ctx.ocrText ? `Visible OCR:\n${ctx.ocrText.slice(0, 1200)}` : '',
          `Return JSON only: {"found": boolean, "x": number, "y": number, "label": string}.`,
          `Use normalized coordinates x (0..1000) and y (0..1000) within this captured image.`
        ].filter(Boolean).join('\n');
        const loc = await askGeminiVisionJson(
          {
            imageBase64: ctx.imageBase64,
            mimeType: 'image/jpeg',
            prompt,
            systemText: 'Locate the chat row in WhatsApp search results accurately.'
          },
          settings
        );
        if (loc?.found && Number.isFinite(Number(loc.x)) && Number.isFinite(Number(loc.y))) {
          const bounds = ctx.captureBounds || { left: 0, top: 0, width: ctx.width || 1920, height: ctx.height || 1080 };
          const px = Math.round(bounds.left + (Math.max(0, Math.min(1000, Number(loc.x))) / 1000) * bounds.width);
          const py = Math.round(bounds.top + (Math.max(0, Math.min(1000, Number(loc.y))) / 1000) * bounds.height);
          const ptr = await runSigmaPointer({
            op: 'move',
            x: px,
            y: py,
            label: `Opening ${displayName}`.slice(0, 24),
            ripple: true,
            autoHideMs: 2200
          }).catch(() => null);
          if (ptr?.ok) await new Promise((r) => setTimeout(r, 180));
          await runFreefallInput({ action: 'click', x: px, y: py, restore_cursor: Boolean(ptr?.ok) });
          openedByVision = true;
        }
      }
    } catch {}
  }
  if (!openedByVision) {
    // Fallback: Down arrow selects first chat search result, Enter opens it
    await runFreefallInput({ action: 'press', chord: 'down' });
    await new Promise((r) => setTimeout(r, 90));
    await runFreefallInput({ action: 'press', chord: 'enter' });
  }
  await new Promise((r) => setTimeout(r, 500));

  if (!finalMessage) {
    return {
      reply: `Completed steps 1-3: Opened WhatsApp, searched "${searchQuery}", and opened the chat with ${displayName}. Tell me what message you'd like me to type and send.`,
      action: 'whatsapp_chat_opened',
      verified: true
    };
  }

  // Step 4: Focus message composer box & type message
  if (taskId) updateTask(taskId, { status: 'Working', progress: 78, currentAction: `Step 4/5: Typing "${finalMessage.slice(0, 40)}"...` });
  let compX = null;
  let compY = null;
  if (Array.isArray(waWin.bounds) && waWin.bounds.length === 4) {
    const [wl, wt, wr, wb] = waWin.bounds;
    if (wr - wl > 320 && wb - wt > 200) {
      compX = Math.round(wl + (wr - wl) * 0.65);
      compY = Math.round(wb - 46);
    }
  }
  if (compX !== null && compY !== null) {
    await runSigmaPointer({
      op: 'move',
      x: compX,
      y: compY,
      label: 'Typing message',
      ripple: true,
      autoHideMs: 2200
    }).catch(() => {});
    await runFreefallInput({ action: 'click', x: compX, y: compY, restore_cursor: true });
    await new Promise((r) => setTimeout(r, 140));
  }
  await runFreefallInput({ action: 'paste', text: finalMessage });
  await new Promise((r) => setTimeout(r, 240));

  // Step 5: Send message automatically
  if (autoSend) {
    if (taskId) updateTask(taskId, { status: 'Working', progress: 95, currentAction: 'Step 5/5: Sending message...' });
    await runFreefallInput({ action: 'press', chord: 'enter' });
    await new Promise((r) => setTimeout(r, 180));
    return {
      reply: `Done, ${settings.userName}. 1. Opened WhatsApp -> 2. Searched "${searchQuery}" -> 3. Opened ${displayName}'s chat -> 4. Typed "${finalMessage}" -> 5. Sent it automatically.`,
      action: 'whatsapp_auto_sent',
      verified: true
    };
  }

  return {
    reply: `Drafted "${finalMessage}" in ${displayName}'s WhatsApp chat (ready for you to press Enter), ${settings.userName}.`,
    action: 'whatsapp_drafted',
    verified: true
  };
}

async function sendWhatsAppMessage({ toQuery = '', message = '', topic = '', rawInput = '', autoSend = true, isMobile = false, taskId = null } = {}) {
  const settings = getSettings();
  const cleanTo = String(toQuery || '').trim().replace(/^(?:my\s+|the\s+)/i, '');
  const contact = findContact(cleanTo);
  const rawDigits = (contact?.phone || cleanTo).replace(/[^\d]/g, '');
  const cleanMsg = String(message || '').trim() || (topic ? await draftNaturalChatMessage({ toName: contact?.name || cleanTo, topic, rawInput, settings }) : '');

  if (isMobile) {
    if (rawDigits.length >= 7) {
      const url = `https://wa.me/${rawDigits}${cleanMsg ? `?text=${encodeURIComponent(cleanMsg)}` : ''}`;
      return {
        reply: `Opening WhatsApp on your phone for ${contact?.name || rawDigits}, ${settings.userName}.`,
        action: 'whatsapp_mobile',
        phoneAction: { type: 'open_url', label: `WhatsApp ${contact?.name || rawDigits}`, url, androidPackage: 'com.whatsapp' }
      };
    }
    return {
      reply: `Opening WhatsApp on your phone, ${settings.userName}.`,
      action: 'whatsapp_mobile',
      phoneAction: { type: 'open_url', label: 'WhatsApp', url: 'https://wa.me/', androidPackage: 'com.whatsapp' }
    };
  }

  return runWhatsAppStepByStep({
    toQuery: cleanTo,
    explicitMsg: String(message || '').trim(),
    topic,
    rawInput,
    autoSend,
    taskId
  });
}

async function queueOrRunWhatsAppScreening({ enable = true, statusOnly = false, confirmed = false, taskId = null, input = '' } = {}) {
  const settings = getSettings();
  if (statusOnly) {
    const st = getWhatsAppScreeningStatus();
    return {
      reply: `WhatsApp call screening is currently ${st.enabled ? 'ON' : 'OFF'}, ${settings.userName}.`,
      action: 'whatsapp_screening_status',
      verified: true
    };
  }
  if (!confirmed) {
    const cfm = createConfirmation({
      taskId,
      kind: 'whatsapp_screening',
      prompt: `Approve WhatsApp action: ${enable ? 'turn on' : 'turn off'} call screening?`,
      execute: async () => {
        const st = setWhatsAppScreeningEnabled(enable);
        appendHistory({ input: input || `whatsapp screening ${enable ? 'on' : 'off'}`, action: 'whatsapp_screening', ok: true });
        return {
          reply: `WhatsApp call screening is now ${st.enabled ? 'ON' : 'OFF'}, ${settings.userName}.`,
          action: 'whatsapp_screening',
          verified: true,
          settingsChanged: { whatsappCallScreeningEnabled: st.enabled }
        };
      }
    });
    return {
      reply: `I am ${enable ? 'enabling' : 'disabling'} call screening on your WhatsApp, ${settings.userName}. Please confirm the screening activation by clicking Confirm or replying "yes" / "cancel".`,
      action: 'awaiting_confirmation',
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
    };
  }
  const st = setWhatsAppScreeningEnabled(enable);
  appendHistory({ input: input || `whatsapp screening ${enable ? 'on' : 'off'}`, action: 'whatsapp_screening', ok: true });
  return {
    reply: `WhatsApp call screening is now ${st.enabled ? 'ON' : 'OFF'}, ${settings.userName}.`,
    action: 'whatsapp_screening',
    verified: true,
    settingsChanged: { whatsappCallScreeningEnabled: st.enabled }
  };
}

async function queueOrRunWhatsAppCall({ toQuery = '', relayMessage = '', isMobile = false, confirmed = false, taskId = null, input = '' } = {}) {
  const settings = getSettings();
  const cleanTo = String(toQuery || '').trim().replace(/^(?:my\s+|the\s+)/i, '').replace(/[.!?]+$/, '');
  const contact = findContact(cleanTo);
  const displayName = (contact?.name || cleanTo || 'contact').trim();

  if (!isMobile && !confirmed) {
    const msgPreview = relayMessage ? ` to convey "${relayMessage}"` : '';
    const cfm = createConfirmation({
      taskId,
      kind: 'whatsapp_call',
      prompt: `Approve WhatsApp call to ${displayName}${msgPreview}?`,
      execute: async () => {
        const res = await executeWhatsAppAiCall({
          toQuery: cleanTo,
          relayMessage,
          isMobile: false,
          taskId
        });
        appendHistory({ input: input || `call ${cleanTo} on whatsapp`, action: res.action, ok: res.verified !== false });
        return res;
      }
    });
    return {
      reply: `I am calling ${displayName} on WhatsApp${relayMessage ? ' to pass along your message' : ''}, ${settings.userName}. Please confirm the outgoing call by clicking Confirm or replying "yes" / "cancel".`,
      action: 'awaiting_confirmation',
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
    };
  }

  const res = await executeWhatsAppAiCall({ toQuery: cleanTo, relayMessage, isMobile, taskId });
  appendHistory({ input: input || `call ${cleanTo} on whatsapp`, action: res.action, ok: res.verified !== false });
  return res;
}

configureWhatsAppCallDeps({
  focusWhatsAppWindow: focusWhatsAppDesktopWindow,
  isScreenAuthorized,
  askGeminiVisionJson,
  transcribeAudioWithGemini
});

export async function transcribeAudioWithGemini(base64Audio, mimeType) {
  const settings = getSettings();
  if (!settings.geminiApiKey) {
    const err = new Error('Gemini API key missing');
    err.code = 'MISSING_GEMINI_KEY';
    throw err;
  }

  const res = await postGeminiWithFallback(
    settings,
    {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text:
                'Transcribe this short voice command (Tamil, Tanglish, or English, or mixed). ' +
                'Return ONLY the exact spoken words as plain text with zero quotes or extra commentary. ' +
                'Write English app names or commands (like open YouTube, open Chrome, Antigravity, VS Code, close) in clean English/Tanglish, and Tamil words accurately. ' +
                'If no speech is audible, return an empty string.'
            },
            { inlineData: { mimeType: mimeType || 'audio/webm', data: base64Audio } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 100
      }
    },
    { timeoutMs: 6500, maxAttempts: 2 }
  );

  const data = await res.json();
  return (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
}

async function executeStructuredAction(action, { isMobile = false, input = '', context = {} } = {}) {
  if (!action || !action.type) return { tag: null };
  if (action.type === 'open_app') {
    if (isMobile) {
      const target = resolveMobileTarget(String(action.value || ''));
      if (target) return { tag: `phone_open:${target.label}`, phoneAction: target };
    }
    const opened = await resolveAndOpenApp(String(action.value || ''));
    if (opened && opened.ok !== false) {
      return {
        tag: `launched:${opened.label}`,
        overrideReply: `Machan, mudinjiduchu. ${opened.label} open panni front-ku kondu vandhutten.`
      };
    }
    return {
      tag: 'open_app_failed',
      ok: false,
      overrideReply: `Machan, mudiyala. Step 1-la ninnuduchu.\nReason: ${opened?.errorReason || `${action.value} open panna mudiyala`}`
    };
  } else if (action.type === 'run_multi_step_task' && action.value) {
    const taskRes = await submitUniversalMultiStepTask({
      goal: String(action.value).trim(),
      source: context?.source || 'orb',
      chatId: context?.chatId || '',
      replyToMessageId: context?.replyToMessageId || '',
      dryRun: Boolean(context?.dryRun),
      waitForCompletion: Boolean(context?.waitForCompletion)
    });
    return {
      tag: taskRes.action || 'multi_step_task',
      ok: taskRes.verified !== false,
      overrideReply: taskRes.reply
    };
  } else if (action.type === 'close_app') {
    if (isMobile) {
      return {
        tag: 'mobile_close_unsupported',
        overrideReply: 'Android does not allow browser tabs to close other mobile apps. Switch to PC mode if you meant your computer.'
      };
    }
    const closed = await closeAppByName(String(action.value || ''));
    if (closed) return { tag: `closed:${closed}` };
  } else if (action.type === 'open_url') {
    const rawUrl = String(action.value || '').trim();
    if (!rawUrl) return { tag: 'ignored_empty_url' };
    if (/xkcd\.com\/353/i.test(rawUrl) && !isMobile) {
      const opened = await resolveAndOpenApp('antigravity');
      if (opened) {
        return {
          tag: `launched:${opened.label}`,
          overrideReply: `Launching ${opened.label}.`
        };
      }
    }
    if (isMobile) {
      return { tag: `phone_url:${rawUrl}`, phoneAction: { type: 'open_url', label: rawUrl, url: rawUrl } };
    }
    const normalizedUrl = /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(rawUrl) ? `https://${rawUrl}` : rawUrl;
    if (!/^https?:\/\//i.test(normalizedUrl)) {
      return { tag: 'ignored_non_http_url' };
    }
    const bm = String(input || '').match(/\b(?:in|on|with|using)\s+(?:google\s+)?(chrome|brave|edge)\b/i);
    const reqBrowser = bm ? (bm[1].toLowerCase() === 'edge' ? 'msedge' : bm[1].toLowerCase()) : '';
    await openSafeUrl(normalizedUrl, reqBrowser ? { browser: reqBrowser } : {});
    return { tag: `opened_url:${normalizedUrl}` };
  } else if (action.type === 'play_song' && action.value) {
    const video = await findYouTubeVideo(String(action.value));
    if (isMobile) {
      return {
        tag: `phone_play:${video.title}`,
        overrideReply: `Playing "${video.title}".`,
        phoneAction: video.videoId
          ? { type: 'play_song', query: video.query, videoId: video.videoId, title: video.title, url: video.watchUrl, androidPackage: 'com.google.android.youtube' }
          : { type: 'open_url', label: `YouTube: ${video.query}`, url: video.watchUrl, androidPackage: 'com.google.android.youtube' }
      };
    }
    const playUrl = video.videoId ? `${video.watchUrl}&autoplay=1` : video.watchUrl;
    await openSafeUrl(playUrl);
    return { tag: `play_song:${video.title}`, overrideReply: `Playing "${video.title}" on YouTube, ${getSettings().userName}.` };
  } else if (action.type === 'web_search' && action.value) {
    const url = `https://www.google.com/search?q=${encodeURIComponent(String(action.value))}`;
    if (isMobile) {
      return { tag: 'phone_web_search', phoneAction: { type: 'open_url', label: `Search: ${action.value}`, url } };
    }
    await openSafeUrl(url);
    return { tag: 'web_search' };
  } else if (action.type === 'add_note' && action.value) {
    addNote(String(action.value));
    return { tag: 'added_note', stateChanged: true };
  } else if (action.type === 'add_task' && action.value) {
    addTask(String(action.value));
    return { tag: 'added_task', stateChanged: true };
  } else if (action.type === 'complete_task' && action.value) {
    const q = String(action.value).toLowerCase();
    const match = getState().tasks.find((t) => !t.done && t.title.toLowerCase().includes(q));
    if (match) {
      toggleTask(match.id, true);
      return { tag: 'completed_task', stateChanged: true };
    }
  } else if (action.type === 'add_contact' && action.value) {
    const [name, email = '', phone = ''] = String(action.value).split('|');
    if (name.trim()) {
      addContact({ name, email, phone });
      return { tag: 'add_contact', stateChanged: true };
    }
  } else if (action.type === 'set_timer' && action.value) {
    const [secStr, ...rest] = String(action.value).split('|');
    const seconds = Number(secStr);
    if (seconds > 0) {
      return { tag: 'set_timer', timer: { seconds, label: rest.join('|') || 'Timer' } };
    }
  } else if (action.type === 'send_telegram_file') {
    const parts = String(action.value || '').split('|');
    const q = (parts[0] || 'resume').trim();
    const mt = (parts[1] || (/resume|cv/i.test(q) ? 'resume' : 'any')).trim().toLowerCase();
    const res = await executeTelegramFileSendRequest(
      { mediaType: mt, query: q, queryLabel: q, requestedFolder: '', isSensitive: false },
      context || {}
    );
    return {
      tag: res.action || 'send_telegram_file',
      overrideReply: res.reply,
      pendingConfirmation: res.pendingConfirmation || null,
      alreadyDeliveredTelegramFile: Boolean(res.alreadyDeliveredTelegramFile)
    };
  } else if (action.type === 'send_email' && action.value) {
    if (!/\b(?:e-?mail|mail|gmail|inbox)\b|@/i.test(input)) {
      return {
        tag: 'blocked_wrong_channel_email',
        overrideReply: 'Email-nu neenga sollala bro — adhunaala email anuppala. Endha chat-la irukkomo adhulaye reply/file anuppuren.'
      };
    }
    const [toQuery, explicitSubject, ...bodyParts] = String(action.value).split('|');
    const res = await composeAndSendEmail({
      toQuery,
      explicitSubject,
      explicitBody: bodyParts.join('|'),
      topic: explicitSubject,
      isMobile
    });
    return { tag: res.action, overrideReply: res.reply, phoneAction: res.phoneAction || null };
  } else if (action.type === 'send_whatsapp' && action.value) {
    if (!/\b(?:whatsapp|wa)\b/i.test(input)) {
      return {
        tag: 'blocked_wrong_channel_whatsapp',
        overrideReply: 'WhatsApp-nu neenga sollala bro — adhunaala WhatsApp-ku maathala.'
      };
    }
    const [toQuery, ...msgParts] = String(action.value).split('|');
    const res = await sendWhatsAppMessage({ toQuery, message: msgParts.join('|'), isMobile });
    return { tag: res.action, overrideReply: res.reply, phoneAction: res.phoneAction || null };
  } else if (action.type === 'whatsapp_call' && action.value) {
    const [toQuery, ...msgParts] = String(action.value).split('|');
    const relayMessage = msgParts.join('|').trim();
    const res = await queueOrRunWhatsAppCall({ toQuery: toQuery.trim(), relayMessage, isMobile, input: `call ${toQuery} on whatsapp` });
    return {
      tag: res.action,
      overrideReply: res.reply,
      phoneAction: res.phoneAction || null,
      pendingConfirmation: res.pendingConfirmation || null
    };
  } else if (action.type === 'whatsapp_screening' && action.value) {
    const val = String(action.value).trim().toLowerCase();
    const res = await queueOrRunWhatsAppScreening({
      enable: val === 'on' || val === 'enable' || val === 'true',
      statusOnly: val === 'status'
    });
    return {
      tag: res.action,
      overrideReply: res.reply,
      pendingConfirmation: res.pendingConfirmation || null,
      settingsChanged: res.settingsChanged || null
    };
  } else if (action.type === 'call_phone' && action.value) {
    const res = sendCallToPhone(action.value, { returnDirectly: isMobile });
    return { tag: res.action, overrideReply: res.reply, phoneAction: res.phoneAction || null };
  } else if (action.type === 'send_sms' && action.value) {
    const [toQuery, ...msgParts] = String(action.value).split('|');
    const res = sendSmsToPhone(toQuery, msgParts.join('|'), { returnDirectly: isMobile });
    return { tag: res.action, overrideReply: res.reply, phoneAction: res.phoneAction || null };
  } else if (action.type === 'ring_phone') {
    const { delivered } = dispatchPhoneAction({ type: 'ring', label: 'Find Phone' });
    return {
      tag: delivered ? 'phone_ring' : 'phone_offline',
      overrideReply: delivered ? 'Ringing your connected phone now.' : 'No phone is currently connected to Sigma.'
    };
  } else if (action.type === 'lock_pc') {
    await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: false });
    return { tag: 'locked_pc' };
  } else if (action.type === 'shutdown_sigma') {
    return { tag: 'shutdown_sigma', shutdownSigma: true };
  }
  return { tag: null };
}

export async function processAssistantInput(rawInput, context = {}) {
  const rawTrimmed = String(rawInput || '').trim();
  const settings = getSettings();
  const activeConv =
    (context?.conversationId ? getConversationOverview(context.conversationId)?.conversation : null) ||
    ensureMemoryInitialized();

  if (!rawTrimmed) {
    return {
      reply: `Ready when you are, ${settings.userName}.`,
      action: null,
      conversationId: activeConv.id,
      conversationTitle: activeConv.title
    };
  }

  const lowerRaw = rawTrimmed.toLowerCase().replace(/[.!?]+$/, '').trim();
  const pendingConfirm = getLatestPendingConfirmation();
  const isNegativeConfirm = /^(?:(?:no|n|nope|cancel|deny|abort|stop|don't|do not|never|revoke|disable|illa|illai|vendam|venam|இல்ல|இல்லை|வேண்டாம்)(?:[\s,]+.*)?|andha\s+vaatti\s+mattum|this\s+time\s+only|only\s+(?:this\s+time|once))$/iu.test(lowerRaw);
  const isAlwaysScreenPhrase =
    pendingConfirm?.kind === 'screen_permission' &&
    !isNegativeConfirm &&
    (/\balways\b/i.test(lowerRaw) || /^(?:always\s+(?:allow|hello|halo|alow|screen)|allow\s+always|yes\s+always)$/i.test(lowerRaw));
  const isAppConfirmEcho =
    pendingConfirm?.kind === 'app_confirm' &&
    !isNegativeConfirm &&
    Boolean(pendingConfirm.prompt) &&
    (() => {
      const cand = pendingConfirm.prompt.replace(/-a\s+bro\??$/i, '').trim().toLowerCase();
      return Boolean(cand && (lowerRaw === cand || lowerRaw.includes(cand)));
    })();
  if (
    pendingConfirm &&
    !isNegativeConfirm &&
    (/^(?:yes|y|yeah|yep|yup|sure|allow|allow once|always|always allow|always hello|allow always|always allow screen|allow screen|always allow to see(?: the)? screen|confirm|proceed|ok|okay|do it|aama|ama|aam|aa|ha|haan|sari|seri|bro|pannu|open pannu|close pannu|moodu|thira|permanent|save\s*pannu|ஆமா|சரி|ஓகே|பண்ணு)$/iu.test(
      lowerRaw
    ) ||
      isAlwaysScreenPhrase ||
      isAppConfirmEcho)
  ) {
    const alwaysScreen = pendingConfirm.kind === 'screen_permission' && /\balways\b/i.test(lowerRaw);
    if (pendingConfirm.kind === 'screen_permission') grantScreenPermission({ persist: alwaysScreen });
    const res = await resolveConfirmation(pendingConfirm.id, true, { rawInput: rawTrimmed });
    if (alwaysScreen && res?.reply) {
      res.reply = `${res.reply} (Always-allow screen access saved.)`;
    }
    if (res?.reply) {
      recordTurn({
        conversationId: activeConv.id,
        userInput: rawTrimmed,
        assistantReply: res.reply,
        action: res.action || 'confirmed',
        isFollowUp: true,
        verified: res.verified !== false
      });
    }
    return {
      ...res,
      ...(alwaysScreen ? { screenPermissionGranted: true } : {}),
      conversationId: activeConv.id,
      conversationTitle: activeConv.title
    };
  }
  if (pendingConfirm && isNegativeConfirm) {
    if (pendingConfirm.kind === 'screen_permission' && /\balways\b|\bnever\b/i.test(lowerRaw)) {
      sessionScreenAuthorized = false;
      screenShareActive = false;
      updateSettings({ screenPermissionGranted: false });
    }
    const res = await resolveConfirmation(pendingConfirm.id, false, { rawInput: rawTrimmed });
    return { ...res, conversationId: activeConv.id, conversationTitle: activeConv.title };
  }
  if (pendingConfirm && pendingConfirm.kind === 'correction_save') {
    dismissConfirmation(pendingConfirm.id);
  }

  const preContext = buildContextForGemini(rawTrimmed, activeConv.id);
  const task = createTask(rawTrimmed, context?.source || 'overlay');
  const curSettings = getSettings();

  if (
    /^(?:(?:enna|what(?:'s|s| is)?|any|show|read|check|list|tell me)\s+)?(?:notifications?|alerts?|நோட்டிபிகேஷன்|அறிவிப்பு)/i.test(
      lowerRaw
    ) ||
    /(?:என்ன\s*(?:notification|நோட்டிபிகேஷன்|மெசேஜ்|message)\s*வந்திருக்கு|notification\s*வந்திருக்கு|enna\s*notification|what\s*notifications?\s*(?:came|received|arrived))/i.test(
      lowerRaw
    )
  ) {
    const summary = getNotificationSummary({ limit: 5, forVoice: true });
    completeTask(task.id, summary.summaryText);
    recordTurn({
      conversationId: activeConv.id,
      userInput: rawTrimmed,
      assistantReply: summary.summaryText,
      action: 'notification_summary',
      verified: true
    });
    return {
      reply: summary.summaryText,
      action: 'notification_summary',
      notifications: summary.items,
      conversationId: activeConv.id,
      conversationTitle: activeConv.title
    };
  }
  const shouldKeepExistingTask =
    /^(?:yes|no|aama|illa|ok|okay|1|2|3|4|5|task\s*enna|continue\s*task|resume\s*task)/i.test(lowerRaw) ||
    Boolean(pendingConfirm);
  if (!shouldKeepExistingTask && !/\b(?:sigma\s+stop|stop\s+pannu|shutdown|exit\s+sigma|quit\s+sigma)\b/i.test(lowerRaw)) {
    cancelAllActiveMultiStepTasks(`Superseded by "${rawTrimmed.slice(0, 60)}"`);
  }

  const execCmdStartMs = Date.now();
  const shouldWakePointer =
    !context?.isMobile &&
    !context?.dryRun &&
    curSettings.sigmaPointerEnabled !== false &&
    !/^(?:hide|close|remove|stop|disable|turn\s+off)\s+(?:the\s+)?(?:sigma\s+)?(?:pointer|cursor)|^(?:close|exit|quit|shutdown|turn\s+off)\s+sigma$/i.test(
      rawTrimmed
    );
  if (shouldWakePointer) {
    runSigmaPointer({ op: 'wake', label: 'SIGMA WORKING', followCursor: true }).catch(() => {});
  }
  try {
    let commandInput = rawTrimmed;
    if (
      preContext.analysis.isRepeatSame &&
      preContext.analysis.referencedAction?.input &&
      !preContext.analysis.hasPriorCode &&
      !/^(?:do the same|same thing|repeat that|repeat it|run that again|try again|same again)$/i.test(
        preContext.analysis.referencedAction.input
      )
    ) {
      commandInput = preContext.analysis.referencedAction.input;
    }

    const result = await executeAssistantCommand(commandInput, {
      ...context,
      taskId: task.id,
      conversationId: activeConv.id,
      preContext
    });

    if (result?.action === 'awaiting_confirmation') {
      const keepVoice =
        (context?.source === 'orb' || context?.source === 'voice' || context?.source === 'gesture') &&
        curSettings.continuousVoice !== false;
      return {
        ...result,
        ...(keepVoice ? { continueListening: true } : {}),
        spokenReply: result?.spokenReply || buildSpokenSummary(result?.reply || ''),
        taskId: task.id,
        conversationId: activeConv.id,
        conversationTitle: activeConv.title
      };
    }

    const isErr = result?.action === 'error' || result?.verified === false;
    const totalTookSec = ((Date.now() - execCmdStartMs) / 1000).toFixed(2);
    console.log(
      `[SIGMA EXEC] cmd="${rawTrimmed}" | understood="${result?.action || 'ok'}" | took=${totalTookSec}s | result=${isErr ? 'fail' : 'success'} | reply="${String(result?.reply || '').replace(/\s+/g, ' ').slice(0, 120)}"`
    );
    completeTask(task.id, {
      reply: result?.reply || '',
      verified: isErr ? false : result?.verified !== false,
      error: isErr ? result?.reply || 'Action failed verification' : '',
      recoveryAttempted: Boolean(result?.recoveryAttempted),
      currentAction: isErr ? 'Action failed verification' : `Completed (${result?.action || 'ok'})`
    });

    let convAfter = activeConv;
    if (!['new_chat', 'switch_chat'].includes(result?.action || '') && result?.reply) {
      convAfter =
        recordTurn({
          conversationId: activeConv.id,
          userInput: rawTrimmed,
          assistantReply: result.reply,
          action: result.action || '',
          isFollowUp: preContext.analysis.isFollowUp,
          verified: isErr ? false : result?.verified !== false,
          error: isErr ? result?.reply : ''
        }) || activeConv;
    } else if (result?.conversationId) {
      convAfter = { id: result.conversationId, title: result.conversationTitle || activeConv.title };
    }

    if (shouldWakePointer && !['plugin_sigma_pointer_on', 'plugin_sigma_pointer_off'].includes(result?.action)) {
      const doneLbl = String(result?.action || '').startsWith('plugin_freefall_') || String(result?.action || '').startsWith('plugin_sigma_pointer')
        ? ''
        : isErr
          ? 'SIGMA ERROR'
          : 'SIGMA DONE';
      runSigmaPointer({
        op: 'done',
        ...(doneLbl ? { label: doneLbl } : {}),
        hideAfterMs: 1600
      }).catch(() => {});
    }

    const keepVoiceAlive = Boolean(
      (context?.source === 'orb' || context?.source === 'voice' || context?.source === 'gesture') &&
        curSettings.continuousVoice !== false &&
        !result?.shutdownSigma &&
        !result?.stopSession &&
        result?.action !== 'stop_listening' &&
        result?.continueListening !== false
    );

    return {
      ...result,
      ...(keepVoiceAlive ? { continueListening: true } : {}),
      spokenReply: result?.spokenReply || buildSpokenSummary(result?.reply || ''),
      taskId: task.id,
      verified: isErr ? false : result?.verified !== false,
      conversationId: convAfter.id,
      conversationTitle: convAfter.title,
      isFollowUp: preContext.analysis.isFollowUp
    };
  } catch (err) {
    if (shouldWakePointer) {
      runSigmaPointer({ op: 'done', label: 'SIGMA ERROR', hideAfterMs: 1600 }).catch(() => {});
    }
    completeTask(task.id, {
      reply: `Task failed: ${err.message}`,
      verified: false,
      error: err.message,
      currentAction: `Error: ${err.message}`
    });
    recordTurn({
      conversationId: activeConv.id,
      userInput: rawTrimmed,
      assistantReply: `Error: ${err.message}`,
      action: 'error',
      isFollowUp: preContext.analysis.isFollowUp,
      verified: false,
      error: err.message
    });
    return {
      reply: `Error: ${err.message}`,
      action: 'error',
      taskId: task.id,
      verified: false,
      conversationId: activeConv.id,
      conversationTitle: activeConv.title
    };
  }
}

let lastWakeGreetKey = '';

export function getTimeGreeting(name = 'Sir') {
  const h = new Date().getHours();
  const wish =
    h >= 5 && h < 12
      ? 'Good morning'
      : h >= 12 && h < 17
        ? 'Good afternoon'
        : h >= 17 && h < 22
          ? 'Good evening'
          : 'Good night';
  return `${wish}, ${name || 'Sir'}.`;
}

export function consumeFirstWakeGreeting(name = 'Sir') {
  const key = new Date().toDateString();
  if (lastWakeGreetKey === key) return null;
  lastWakeGreetKey = key;
  return `${getTimeGreeting(name)} I'm listening.`;
}

function logIntentFlow(heard, intentStr, matchedApp, actionResult) {
  console.log(`[SIGMA INTENT] ${heard} -> ${intentStr} -> ${matchedApp || 'none'} -> ${actionResult}`);
}

async function performCloseCandidate(targetQuery, labelHint, settings, taskId) {
  if (taskId) updateTask(taskId, { status: 'Working', progress: 55, currentAction: `Closing ${labelHint || targetQuery}...` });
  const closed = await closeAppByName(targetQuery);
  if (closed) {
    await new Promise((r) => setTimeout(r, 320));
    const stillRunning = await isProcessRunning(closed);
    if (stillRunning) {
      return {
        reply: `Attempted to close ${closed}, but the process is still active, ${settings.userName}.`,
        action: 'error',
        verified: false,
        logResult: `still running (${closed})`
      };
    }
    return {
      reply: `Closed ${closed} and verified exit, ${settings.userName}.`,
      action: `close:${closed}`,
      verified: true,
      logResult: `closed ${closed}`
    };
  }
  return null;
}

async function performOpenCandidate(candidate, rawTarget, settings, isMobile, taskId) {
  if (isMobile) {
    const mobileTarget = resolveMobileTarget(candidate?.appKey || candidate?.label || rawTarget);
    if (mobileTarget) {
      return {
        reply: `Opening ${mobileTarget.label} on your phone, ${settings.userName}.`,
        action: 'phone_open_url',
        phoneAction: mobileTarget,
        verified: true,
        logResult: `phone opened ${mobileTarget.label}`
      };
    }
  }
  const openArg = candidate?.label || candidate?.appKey || rawTarget;
  if (taskId) updateTask(taskId, { status: 'Working', progress: 45, currentAction: `Launching ${openArg}...` });
  let opened = await resolveAndOpenApp(openArg);
  if (!opened && candidate?.appId) {
    await launchTarget('', candidate.appId);
    opened = { label: candidate.label, kind: 'app', procHint: candidate.proc || candidate.label.replace(/\s+/g, '') };
  }
  if (!opened) return null;

  let verified = true;
  if (opened.kind === 'app' && opened.procHint) {
    verified = await isProcessRunning(opened.procHint, { ignoreOrbTree: false });
  }
  const reply = verified
    ? `${opened.label} முன்னாடி கொண்டு வந்துட்டேன் bro`
    : `Attempted to launch ${opened.label}, but could not confirm its process is running, ${settings.userName}.`;
  return {
    reply,
    spokenReply: verified ? `${opened.label} munnadi kondu vandhutten bro` : reply,
    action: verified ? `${opened.kind}:${opened.label}` : 'error',
    verified,
    foreground: Boolean(opened.foreground),
    logResult: `${verified ? 'foreground' : 'launch attempted'} ${opened.label}`
  };
}

function shouldDeferIntentToFixedHandlers(rawText, intent) {
  const lower = String(rawText || '').toLowerCase();
  const targetLow = String(intent?.target || '').toLowerCase();
  if (!intent || intent.action === 'chat' || !intent.target) return true;
  if (extractRequestedBrowser(rawText)) return true;
  if (/^(?:the\s+|this\s+|current\s+)?(?:tab|window)$/i.test(targetLow) || /\b(?:tab|window)\b/.test(lower)) return true;
  if (/\b(?:desktop|downloads|documents|pictures|videos)\s+folder\b/i.test(lower)) return true;
  if (/\b(?:whatsapp\s+(?:call|msg|message)|send\s+(?:msg|message|mail|email)|call\s+\S+|screen\s*shar|gestures?|screenshot|play\s+song|spotify)\b/i.test(lower)) {
    return true;
  }
  return false;
}

async function handleExtractedAppIntent({ heard, rawInput, intent, isMobile, settings, taskId }) {
  const intentTag = `${intent.action}(${intent.target || ''})`;
  if (intent.action === 'search') {
    const qText = String(intent.target || '').trim();
    if (!qText || /\b(memory|notes?|tasks?|contacts?|history)\b/i.test(qText)) return null;
    const isYt = /\byoutube\b/i.test(rawInput) || /\byoutube\b/i.test(qText);
    const cleanQ = qText.replace(/\byoutube\b/gi, '').trim() || qText;
    const url = isYt
      ? `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQ)}`
      : `https://www.google.com/search?q=${encodeURIComponent(cleanQ)}`;
    if (isMobile) {
      logIntentFlow(heard, intentTag, isYt ? 'YouTube' : 'Google', `phone search "${cleanQ}"`);
      return {
        reply: `Searching ${isYt ? 'YouTube' : 'Google'} on your phone for "${cleanQ}".`,
        action: isYt ? 'phone_youtube' : 'phone_search',
        phoneAction: { type: 'open_url', label: `${isYt ? 'YouTube' : 'Google'}: ${cleanQ}`, url }
      };
    }
    await openSafeUrl(url);
    appendHistory({ input: rawInput, action: isYt ? 'youtube_search' : 'web_search', ok: true });
    logIntentFlow(heard, intentTag, isYt ? 'YouTube' : 'Google', `opened search "${cleanQ}"`);
    return { reply: `Searching ${isYt ? 'YouTube' : 'Google'} for "${cleanQ}".`, action: isYt ? 'youtube_search' : 'web_search' };
  }

  const quickAlias = resolveCanonicalAlias(intent.target);
  let match;
  if (quickAlias && quickAlias.score >= 0.84) {
    match = {
      confident: true,
      unsure: false,
      best: {
        source: 'alias',
        canonical: quickAlias.key,
        appKey: quickAlias.entry.appKey,
        label: quickAlias.entry.label,
        kind: quickAlias.entry.kind || 'app',
        proc: quickAlias.entry.proc || ''
      }
    };
  } else {
    const [installedApps, runningApps] = await Promise.all([
      getInstalledStartApps().catch(() => []),
      isMobile ? Promise.resolve([]) : getRunningAppNames()
    ]);

    match = fuzzyMatchApp(intent.target, {
      installedApps,
      runningApps,
      mode: intent.action === 'close' ? 'close' : 'open'
    });
  }

  if (intent.action === 'close') {
    if (match.confident && match.best) {
      if (match.best.canonical === 'explorer' || match.best.appKey === 'explorer') {
        logIntentFlow(heard, intentTag, 'File Explorer', 'protected explorer skipped');
        return { reply: `File Explorer stays open for system safety, ${settings.userName}.`, action: 'close_guard' };
      }
      const res = await performCloseCandidate(match.best.proc || match.best.appKey || match.best.label, match.best.label, settings, taskId);
      if (res) {
        appendHistory({ input: rawInput, action: res.action, ok: res.verified });
        logIntentFlow(heard, intentTag, match.best.label, res.logResult);
        return { reply: res.reply, action: res.action, verified: res.verified };
      }
      logIntentFlow(heard, intentTag, match.best.label, 'not running');
      return {
        reply: `${match.best.label} is not running right now, ${settings.userName}.`,
        action: 'close_not_running',
        verified: false
      };
    }

    if (match.unsure && match.best) {
      const cand = match.best;
      const prompt = `${cand.label}-a bro?`;
      const cfm = createConfirmation({
        taskId,
        kind: 'app_confirm',
        prompt,
        execute: async () => {
          const res = await performCloseCandidate(cand.proc || cand.appKey || cand.label, cand.label, settings, taskId);
          if (res) {
            appendHistory({ input: rawInput, action: res.action, ok: res.verified });
            logIntentFlow(heard, `confirm:${intentTag}`, cand.label, res.logResult);
            return { reply: res.reply, action: res.action, verified: res.verified };
          }
          return { reply: `${cand.label} is not running right now, ${settings.userName}.`, action: 'close_not_running', verified: false };
        }
      });
      logIntentFlow(heard, intentTag, `? ${cand.label}`, `asked "${prompt}"`);
      return {
        reply: prompt,
        action: 'awaiting_confirmation',
        pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
      };
    }

    logIntentFlow(heard, intentTag, 'none', 'no matching running app');
    return { reply: `Enthe app-nu puriyala bro — "${intent.target}" close panna mudiyala.`, action: 'close_miss', verified: false };
  }

  if (intent.action === 'open') {
    if (match.confident && match.best) {
      const res = await performOpenCandidate(match.best, intent.target, settings, isMobile, taskId);
      if (res) {
        appendHistory({ input: rawInput, action: res.action, ok: res.verified });
        logIntentFlow(heard, intentTag, match.best.label, res.logResult);
        return {
          reply: res.reply,
          action: res.action,
          verified: res.verified,
          ...(typeof res.foreground === 'boolean' ? { foreground: res.foreground } : {}),
          ...(res.phoneAction ? { phoneAction: res.phoneAction } : {})
        };
      }
    }

    if (match.unsure && match.best) {
      const cand = match.best;
      const prompt = `${cand.label}-a bro?`;
      const cfm = createConfirmation({
        taskId,
        kind: 'app_confirm',
        prompt,
        execute: async () => {
          const res = await performOpenCandidate(cand, cand.label, settings, isMobile, taskId);
          if (res) {
            appendHistory({ input: rawInput, action: res.action, ok: res.verified });
            logIntentFlow(heard, `confirm:${intentTag}`, cand.label, res.logResult);
            return {
              reply: res.reply,
              action: res.action,
              verified: res.verified,
              ...(res.phoneAction ? { phoneAction: res.phoneAction } : {})
            };
          }
          return { reply: `${cand.label} launch panna mudiyala bro.`, action: 'error', verified: false };
        }
      });
      logIntentFlow(heard, intentTag, `? ${cand.label}`, `asked "${prompt}"`);
      return {
        reply: prompt,
        action: 'awaiting_confirmation',
        pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
      };
    }
  }

  return null;
}

async function executeLearnedMatch(learnedMatch, rawInput, context, { taskId, settings, isMobile }) {
  const { rule, mode, targetType, targetValue } = learnedMatch;

  if (targetType === 'whatsapp_chat') {
    if (context?.dryRun) {
      return {
        reply: `Dry run: would open WhatsApp "${targetValue}" chat (from learned correction).`,
        action: 'learned_whatsapp_chat',
        target: targetValue,
        verified: true
      };
    }
    const agentRes = await runComputerUseLoop({
      goal: rawInput,
      appHint: 'whatsapp',
      chatTarget: targetValue,
      confirmed: Boolean(context?.confirmed),
      taskId,
      launchAppFn: resolveAndOpenApp,
      openUrlFn: openSafeUrl
    });
    appendHistory({ input: rawInput, action: agentRes.action, ok: Boolean(agentRes.ok) });
    return { ...agentRes, learnedRuleId: rule?.id };
  }

  if (targetType === 'folder') {
    if (!context?.dryRun) {
      await launchTarget('explorer.exe', null, [targetValue]);
    }
    const reply = `"${targetValue}" folder open பண்ணிட்டேன் bro.`;
    appendHistory({ input: rawInput, action: `learned_folder:${targetValue}`, ok: true });
    return {
      reply,
      action: `learned_folder:${targetValue}`,
      learnedRuleId: rule?.id,
      verified: true
    };
  }

  if (targetType === 'command' && /^(open|close):(.+)$/i.test(targetValue)) {
    const [, act, tgt] = targetValue.match(/^(open|close):(.+)$/i);
    if (act.toLowerCase() === 'close') {
      if (context?.dryRun) {
        return { reply: `Dry run: would close ${tgt} (from learned correction).`, action: `learned_close:${tgt}`, target: tgt, verified: true };
      }
      const res = await performCloseCandidate(tgt, tgt, settings, taskId);
      if (res) {
        appendHistory({ input: rawInput, action: res.action, ok: res.verified });
        return { ...res, learnedRuleId: rule?.id };
      }
      return { reply: `${tgt} is not running right now, ${settings.userName}.`, action: 'close_not_running', verified: false };
    }
    if (context?.dryRun) {
      return { reply: `Dry run: would open ${tgt} (from learned correction).`, action: `learned_open:${tgt}`, target: tgt, verified: true };
    }
    const res = await performOpenCandidate({ appKey: tgt, label: tgt, proc: tgt }, tgt, settings, isMobile, taskId);
    if (res) {
      appendHistory({ input: rawInput, action: res.action, ok: res.verified });
      return { ...res, learnedRuleId: rule?.id };
    }
  }

  if (mode === 'close') {
    if (context?.dryRun) {
      return {
        reply: `Dry run: would close ${targetValue} (from learned correction).`,
        action: `learned_close:${targetValue}`,
        target: targetValue,
        verified: true
      };
    }
    const res = await performCloseCandidate(targetValue, targetValue, settings, taskId);
    if (res) {
      appendHistory({ input: rawInput, action: res.action, ok: res.verified });
      logIntentFlow(rawInput, `learned:close(${targetValue})`, targetValue, res.logResult);
      return { ...res, learnedRuleId: rule?.id };
    }
    return {
      reply: `${targetValue} is not running right now, ${settings.userName}.`,
      action: 'close_not_running',
      learnedRuleId: rule?.id,
      verified: false
    };
  }

  // Default: open app or target
  if (context?.dryRun) {
    return {
      reply: `Dry run: would open ${targetValue} (from learned correction).`,
      action: `learned_open:${targetValue}`,
      target: targetValue,
      verified: true
    };
  }
  const openRes = await performOpenCandidate(
    { appKey: targetValue, label: targetValue, proc: targetValue },
    targetValue,
    settings,
    isMobile,
    taskId
  );
  if (openRes) {
    appendHistory({ input: rawInput, action: openRes.action, ok: openRes.verified });
    logIntentFlow(rawInput, `learned:open(${targetValue})`, targetValue, openRes.logResult);
    return { ...openRes, learnedRuleId: rule?.id };
  }
  return null;
}

const pendingGithubUrlAsk = new Map(); // sourceKey -> { browser, createdAt }
const pendingCallOrMessageChoice = new Map(); // sourceKey -> { target, appHint, rawCommand, createdAt }

export function getSavedGithubUrl(settings = getSettings()) {
  const fromSettings = String(settings?.githubUrl || '').trim();
  if (/^https?:\/\/(?:www\.)?github\.com\/[a-z0-9._-]+/i.test(fromSettings)) return fromSettings;
  try {
    const learned = resolveCommandViaLearning('en github');
    const candidate = String(learned?.match?.correctMeaning || '').trim();
    if (/^https?:\/\/(?:www\.)?github\.com\/[a-z0-9._-]+/i.test(candidate)) return candidate;
  } catch {}
  try {
    const prof = getProfile();
    const fromProf = String(prof?.githubUrl || prof?.github || '').trim();
    if (/^https?:\/\/(?:www\.)?github\.com\/[a-z0-9._-]+/i.test(fromProf)) return fromProf;
  } catch {}
  return '';
}

export function normalizeGithubUrlInput(rawAnswer) {
  const clean = String(rawAnswer || '').trim().replace(/[<>"'`.,!?\s]+$/g, '').trim();
  if (!clean) return '';
  if (/^https?:\/\/(?:www\.)?github\.com\/([a-z0-9-]+(?:\/[a-z0-9._-]+)?)\/?$/i.test(clean)) {
    return clean.replace(/\/+$/, '');
  }
  const ghBare = clean.match(/^(?:www\.)?github\.com\/([a-z0-9-]+(?:\/[a-z0-9._-]+)?)\/?$/i);
  if (ghBare) return `https://github.com/${ghBare[1]}`;
  const handle = clean.replace(/^@/, '').match(/^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)(?:\s+(?:dhaan|than|id|profile))?$/i);
  if (handle && !/^(?:yes|no|cancel|stop|illa|aama|call|message)$/i.test(handle[1])) {
    return `https://github.com/${handle[1]}`;
  }
  return '';
}

export function resolvePersonalSiteRequest(rawInput, settings = getSettings()) {
  const s = String(rawInput || '').trim();
  if (!/\b(?:en|ennoda|my)\s+github(?:\s+(?:profile|page|account|id|link|url))?\b/i.test(s)) {
    return null;
  }
  const saved = getSavedGithubUrl(settings);
  const browser = /\bchrome\b/i.test(s) ? 'chrome' : /\bedge\b/i.test(s) ? 'msedge' : /\bbrave\b/i.test(s) ? 'brave' : 'chrome';
  if (saved) {
    return { kind: 'my_github', found: true, url: saved, browser };
  }
  return {
    kind: 'my_github',
    found: false,
    browser,
    askPrompt: 'Machan, un GitHub profile URL enna? (e.g. https://github.com/username)'
  };
}

export function detectAmbiguousCallOrMessage(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return null;
  const low = s.toLowerCase();
  // Explicit call OR explicit message/reply/chat-open are never ambiguous
  if (/\b(?:call|dial|ring|phone|msg|message|sms|text|reply|respond|email|mail|chat\s+open|open\s+\S+\s+chat)\b/i.test(low)) {
    return null;
  }
  // Ambiguous patterns: "Amma-ku connect pannu", "Varun-kitta pesu", "WhatsApp-la Amma-ku pannu", "Varun-a contact pannu"
  const waAmbig = s.match(/^(?:please\s+)?whatsapp(?:-?la|\s+la|\s+open\s+panni)?\s+([a-z0-9 ._'-]{2,36}?)(?:-?ku|-?kitta|-?a)\s+(?:pannu|panu|panna|connect\s*pannu|contact\s*pannu|pesu)\s*$/i);
  if (waAmbig) {
    return { target: waAmbig[1].trim(), appHint: 'whatsapp', rawCommand: s };
  }
  const genericAmbig = s.match(/^(?:please\s+)?([a-z0-9 ._'-]{2,36}?)(?:-?ku|-?kitta|-?a)\s+(?:connect\s*pannu|contact\s*pannu|pesu|reach\s*(?:pannu|out))\s*$/i);
  if (genericAmbig) {
    return { target: genericAmbig[1].trim(), appHint: /\bwhatsapp\b/i.test(low) ? 'whatsapp' : '', rawCommand: s };
  }
  return null;
}

async function executeAssistantCommand(rawInput, context = {}) {
  const heardText = String(rawInput || '').trim();
  let input = heardText;
  const settings = getSettings();
  const taskId = context?.taskId || '';
  if (!input) {
    return { reply: `Ready when you are, ${settings.userName}.`, action: null };
  }

  const explicitPc = /\b(?:on|in)\s+(?:my\s+|the\s+)?(?:pc|laptop|computer|desktop|windows)\b/i.test(input);
  const isPhoneSource = context?.source === 'phone';
  const isMobile = isPhoneSource && context?.mode !== 'pc' && !explicitPc;
  let lower = input.toLowerCase().replace(/[.!?]+$/, '').trim();

  // Immediate "Sigma stop" stops ALL running tasks, confirmations, and pending states cleanly (without killing server)
  if (/^(?:sigma\s+stop|stop\s+sigma|all\s+stop|stop\s+all|ellaam?\s+stop\s*(?:pannu)?)$/i.test(lower)) {
    cancelAllActiveMultiStepTasks('Sigma stop');
    dismissConfirmation();
    clearPendingTelegramFileState();
    clearPendingChatReplyState();
    appendHistory({ input, action: 'sigma_stopped', ok: true });
    return {
      reply: 'Sari machan, ella velaiyum niruthitten.',
      spokenReply: 'Sari machan, ella velaiyum niruthitten.',
      action: 'sigma_stopped',
      stopSession: true,
      continueListening: false,
      verified: true
    };
  }

  if (/\b(turn\s+off|power\s+off|shut\s*down|exit|quit|deactivate|kill)\s+(the\s+)?sigma\b|\bsigma\s+(off|exit|quit|shutdown)\b|\b(goodbye|bye)\s+sigma\b/.test(lower)) {
    cancelAllActiveMultiStepTasks('Sigma shutdown');
    appendHistory({ input, action: 'shutdown_sigma', ok: true });
    return {
      reply: `Powering down Sigma systems. Goodbye, ${settings.userName}.`,
      action: 'shutdown_sigma',
      shutdownSigma: true
    };
  }

  // Strip wake-word prefix like "sigma, open youtube" or "hey sigma send mail..."
  const wakeStripped = input.replace(/^(?:hey\s+|ok\s+|okay\s+|hi\s+)?sigma[,:\s]+(?=\S)/i, '').trim();
  if (wakeStripped && wakeStripped !== input) {
    input = wakeStripped;
    lower = input.toLowerCase().replace(/[.!?]+$/, '').trim();
  }

  // Explicit stop-listening stops continuous conversation session ("சரி bro" + mic OFF)
  if (
    /^(?:stop|stop\s+listening|pause\s+listening|stop\s+talking|sleep|go\s+to\s+sleep|close\s+mic|mic\s+off|that'?s\s+all|done\s+listening|mute\s+mic|no\s+more)$/i.test(lower) ||
    /^(?:(?:hey|ok|okay|hi)\s+)?(?:(?:sigma|சிக்மா)\s+)?(?:pothum|podhum|போதும்|mudinjiduchu|mudinchiduchu|mudinjiruchu|முடிஞ்சிடுச்சு|முடிஞ்சிருச்சு|sari\s*pothum|off\s*(?:pannu|panu|பண்ணு)|listening\s+off(?:\s+pannu)?|mic\s+off\s*(?:pannu|பண்ணு)?)(?:\s+bro)?$/iu.test(
      lower
    ) ||
    /^(?:sigma|சிக்மா)\s+(?:pothum|podhum|போதும்|off\s*(?:pannu|பண்ணு)?|stop)$/iu.test(lower)
  ) {
    return {
      reply: 'சரி bro',
      spokenReply: 'Sari bro',
      action: 'stop_listening',
      stopSession: true,
      continueListening: false,
      verified: true
    };
  }

  const sleepTimeoutMatch = lower.match(
    /^(?:set\s+)?(?:sleep|inactivity|idle|listening)\s+(?:timeout|time|timer)\s+(?:to\s+)?(\d{1,3})\s*(?:s|sec|secs|seconds?)?$/i
  );
  if (sleepTimeoutMatch) {
    const secs = Math.max(10, Math.min(600, Number(sleepTimeoutMatch[1]) || 60));
    updateSettings({ inactivityTimeoutSec: secs });
    const reply = `Listening inactivity timeout set to ${secs} seconds, ${settings.userName}.`;
    return {
      reply,
      spokenReply: reply,
      action: 'set_inactivity_timeout',
      settingsChanged: { inactivityTimeoutSec: secs },
      continueListening: true,
      verified: true
    };
  }

  if (/^(?:(?:hey|hi|hello|ok|okay|yo)\s+)?sigma$|^(?:wake\s+up|are\s+you\s+there)$/i.test(lower)) {
    const firstGreet = consumeFirstWakeGreeting(settings.userName);
    return {
      reply: firstGreet || `Listening, ${settings.userName}.`,
      action: 'wake_greeting',
      continueListening: true
    };
  }

  if (/^(?:good\s+(?:morning|afternoon|evening|night)|hi|hello|hey|vanakkam|வணக்கம்)(?:\s+(?:sollu|சொல்லு|bro|sigma))?$/iu.test(lower)) {
    const isTamilVanakkam = /vanakkam|வணக்கம்/iu.test(lower);
    const reply = isTamilVanakkam
      ? `Vanakkam ${settings.userName}! Sollunga bro, enna pannanum?`
      : `${getTimeGreeting(settings.userName)} How can I help you today?`;
    logIntentFlow(heardText, 'local:greeting', 'none', reply);
    const keepOpen = context?.source === 'orb' && settings.continuousVoice !== false;
    return {
      reply,
      spokenReply: reply,
      action: 'greeting',
      continueListening: keepOpen,
      verified: true
    };
  }

  // 1. Learning Memory Control ("Enna kathukitta?", "Adha marandhudu")
  const learnCtrl = parseLearningControlCommand(input);
  if (learnCtrl) {
    const keepOpen = context?.source === 'orb' && settings.continuousVoice !== false;
    if (learnCtrl.kind === 'list_corrections') {
      const reply = formatLearnedCorrectionsReply();
      return {
        reply,
        spokenReply: reply,
        action: 'learning_list',
        continueListening: keepOpen,
        verified: true
      };
    }
    if (learnCtrl.kind === 'clear_all') {
      const n = clearAllLearnedCorrections();
      const reply = `Sari machan, ${n} learned corrections-um marandhutten.`;
      return {
        reply,
        spokenReply: reply,
        action: 'learning_cleared',
        continueListening: keepOpen,
        verified: true
      };
    }
    const delRes = deleteCorrectionByIdOrQuery(learnCtrl.kind === 'forget_query' ? learnCtrl.query : '');
    const reply = delRes.deletedCount > 0
      ? `Sari machan, "${delRes.items.map((i) => i.triggerPhrase).join(', ')}" rule-a memory-la irundhu marandhutten.`
      : 'Andha maadhiri endha rule-um learning memory-la illa bro.';
    return {
      reply,
      spokenReply: reply,
      action: 'learning_deleted',
      continueListening: keepOpen,
      verified: delRes.deletedCount > 0
    };
  }

  // 2. Detect New Corrections ("illa machan, adhu illa", "thappu, idhu dhaan", "X-na Y dhaan", "inime ipdi pannaadha")
  const recentActionCtx = context?.preContext?.conversation?.lastAction || null;
  const detectedCorrection = detectCorrectionInput(input, recentActionCtx);
  if (detectedCorrection && !context?.skipLearningDetect) {
    const keepOpen = context?.source === 'orb' && settings.continuousVoice !== false;
    if (detectedCorrection.needsClarification) {
      const reply = 'Sorry machan, adha niruththiten. Sariyaana artham enna-nu sollunga — naan kathukittu odane panniduren.';
      return {
        reply,
        spokenReply: reply,
        action: 'learning_clarify',
        continueListening: keepOpen,
        verified: true
      };
    }

    const savedRes = saveLearnedCorrection(detectedCorrection, { permanent: true });
    if (savedRes?.blockedSensitive) {
      const reply = 'Sorry machan, password, OTP, bank details edhayum naan learning memory-la save panna maatten.';
      return {
        reply,
        spokenReply: reply,
        action: 'learning_sensitive_blocked',
        continueListening: keepOpen,
        verified: false
      };
    }

    // If user explicitly corrected a running/previous mistake ("thappu, ...", "illa machan, ..."), perform the right action right away
    let correctedExecReply = '';
    if (detectedCorrection.hasRejectionPrefix) {
      dismissConfirmation();
      if (detectedCorrection.immediateCommand && !detectedCorrection.isNegativeRule) {
        const execNow = await executeAssistantCommand(detectedCorrection.immediateCommand, {
          ...context,
          skipLearningDetect: true
        });
        if (execNow?.reply) correctedExecReply = ` ${execNow.reply}`;
      } else if (recentActionCtx?.input && !detectedCorrection.isNegativeRule) {
        const learnedNow = resolveCommandViaLearning(recentActionCtx.input);
        if (learnedNow?.kind === 'matched') {
          const execNow = await executeLearnedMatch(learnedNow, recentActionCtx.input, context, { taskId, settings, isMobile });
          if (execNow?.reply) correctedExecReply = ` ${execNow.reply}`;
        }
      }
      if (savedRes?.repeatedMistake) {
        console.log(
          `[SIGMA LEARN] REPEAT_FIX | oldWrong="${savedRes.previousWrong || detectedCorrection.wrongInterpretation || 'none'}" | correction="${detectedCorrection.triggerPhrase} -> ${detectedCorrection.correctMeaning}" | actionNow="${correctedExecReply.trim() || 'rule strengthened'}"`
        );
      }
    }

    const ruleSummary = `${detectedCorrection.triggerPhrase}-na ${detectedCorrection.correctMeaning} dhaan`;
    const apologyPrefix = savedRes?.repeatedMistake
      ? 'Sorry machan, adhe thappu marubadiyum aagiduchu — pazhaya rule-a strong-a update pannitten.'
      : 'Sorry machan, kathukitten.';
    const confirmPrompt = `Kathukitten machan: ${ruleSummary}. Permanent-a save pannattuma? ("aama" / "illa, andha vaatti mattum")`;
    const cfm = createConfirmation({
      taskId,
      kind: 'correction_save',
      prompt: confirmPrompt,
      execute: async () => {
        if (savedRes?.id) confirmCorrectionRecord(savedRes.id);
        return {
          reply: `Done machan! "${ruleSummary}" permanent-a SQLite memory-la save pannitten.`,
          action: 'learning_confirmed',
          verified: true
        };
      },
      onDeny: async ({ rawInput: denyText } = {}) => {
        const keepSession = /vaatti\s+mattum|this\s+time|only\s+once|temporary/i.test(String(denyText || ''));
        if (keepSession && savedRes?.id) {
          downgradeCorrectionToTemporary(savedRes.id);
          return {
            reply: `Sari machan, permanent-a save pannala — indha vaatti mattum use pannikkiren.`,
            action: 'learning_temp_only',
            verified: true
          };
        }
        if (savedRes?.id) deleteCorrectionByIdOrQuery(detectedCorrection.triggerPhrase);
        return {
          reply: 'Sari machan, permanent-a save pannala.',
          action: 'learning_discarded',
          verified: true
        };
      }
    });
    const fullReply = `${apologyPrefix}${correctedExecReply} ${confirmPrompt}`;
    return {
      reply: fullReply,
      spokenReply: fullReply,
      action: 'awaiting_confirmation',
      learnedRuleId: savedRes?.id || null,
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind },
      continueListening: keepOpen,
      verified: true
    };
  }

  // 3. Priority Check in SQLite Learning Memory BEFORE Gemini & fast-paths
  const chatReplyCmd = !isMobile ? parseUniversalChatReplyCommand(input) : null;
  const learnedMatch = !chatReplyCmd ? resolveCommandViaLearning(input) : null;
  if (learnedMatch && !context?.skipLearningLookup) {
    const keepOpen = context?.source === 'orb' && settings.continuousVoice !== false;
    if (learnedMatch.kind === 'avoid') {
      return {
        reply: learnedMatch.reply,
        spokenReply: learnedMatch.reply,
        action: 'learning_avoid_blocked',
        continueListening: keepOpen,
        verified: false
      };
    }
    if (learnedMatch.kind === 'ambiguous') {
      const cfm = createConfirmation({
        taskId,
        kind: 'correction_confirm',
        prompt: learnedMatch.prompt,
        execute: async () => {
          upsertCorrectionRecord({
            triggerPhrase: learnedMatch.rule.triggerPhrase,
            normalizedTrigger: learnedMatch.rule.normalizedTrigger,
            correctMeaning: learnedMatch.rule.correctMeaning,
            targetType: learnedMatch.rule.targetType,
            targetValue: learnedMatch.rule.targetValue,
            appliesToAction: learnedMatch.rule.appliesToAction,
            confirmed: true
          });
          const execRes = await executeLearnedMatch(learnedMatch, input, context, { taskId, settings, isMobile });
          return execRes || { reply: 'Sari machan.', action: 'learning_applied', verified: true };
        }
      });
      return {
        reply: learnedMatch.prompt,
        spokenReply: learnedMatch.prompt,
        action: 'awaiting_confirmation',
        pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind },
        continueListening: keepOpen,
        verified: true
      };
    }
    if (learnedMatch.kind === 'matched') {
      const execRes = await executeLearnedMatch(learnedMatch, input, context, { taskId, settings, isMobile });
      if (execRes) {
        return {
          ...execRes,
          continueListening: keepOpen && !execRes.pendingConfirmation
        };
      }
    }
  }

  // 3b. Pending / Direct Telegram File Discovery & Delivery (Resume, Photo, PDF, Video, ZIP, etc.)
  if (!isMobile) {
    const keepOpen = context?.source === 'orb' && settings.continuousVoice !== false;
    const sourceKey = String(context?.chatId || context?.source || 'default');

    // Pending "Machan, un GitHub profile URL enna?" answer
    const pendingGh = pendingGithubUrlAsk.get(sourceKey);
    if (pendingGh && Date.now() - pendingGh.createdAt < 120000) {
      if (/^(?:cancel|stop|vendaam|vendam|skip)$/i.test(lower)) {
        pendingGithubUrlAsk.delete(sourceKey);
        return { reply: 'Sari machan, GitHub open cancel pannitten.', action: 'github_url_cancelled', continueListening: keepOpen, verified: true };
      }
      const normalizedGh = normalizeGithubUrlInput(input);
      if (normalizedGh) {
        pendingGithubUrlAsk.delete(sourceKey);
        updateSettings({ githubUrl: normalizedGh });
        try {
          upsertCorrectionRecord({
            triggerPhrase: 'en github',
            wrongInterpretation: 'https://github.com search',
            correctMeaning: normalizedGh,
            actionScope: 'url',
            confirmed: 1
          });
        } catch {}
        await openSafeUrl(normalizedGh, { browser: pendingGh.browser || 'chrome' });
        const reply = `Save pannitten machan! Un GitHub (${normalizedGh}) Chrome-la open pannitten.`;
        return { reply, spokenReply: reply, action: 'open_my_github', url: normalizedGh, continueListening: keepOpen, verified: true };
      }
      return {
        reply: 'Machan, valid GitHub URL illa username anuppu (e.g. https://github.com/username or username).',
        action: 'ask_github_url',
        pendingConfirmation: { kind: 'ask_github_url', prompt: 'Machan, un GitHub profile URL enna?' },
        continueListening: keepOpen,
        verified: false
      };
    } else if (pendingGh) {
      pendingGithubUrlAsk.delete(sourceKey);
    }

    // Pending "Machan, call-a illa message-a?" disambiguation answer
    const pendingChoice = pendingCallOrMessageChoice.get(sourceKey);
    if (pendingChoice && Date.now() - pendingChoice.createdAt < 120000) {
      if (/^(?:cancel|stop|vendaam|vendam|none)$/i.test(lower)) {
        pendingCallOrMessageChoice.delete(sourceKey);
        return { reply: 'Sari machan, cancel pannitten.', action: 'call_or_msg_cancelled', continueListening: keepOpen, verified: true };
      }
      if (/\b(?:call|phone|ring|dial|voice\s*call)\b/i.test(lower)) {
        pendingCallOrMessageChoice.delete(sourceKey);
        const callText = pendingChoice.appHint === 'whatsapp'
          ? `call ${pendingChoice.target} on WhatsApp`
          : `call ${pendingChoice.target}`;
        return executeAssistantCommand(callText, { ...context, skipLearningDetect: true });
      }
      if (/\b(?:message|msg|chat|reply|sms|text)\b/i.test(lower)) {
        pendingCallOrMessageChoice.delete(sourceKey);
        const appLabel = pendingChoice.appHint === 'whatsapp' ? 'WhatsApp' : 'WhatsApp';
        return executeAssistantCommand(`${appLabel} open panni ${pendingChoice.target} chat open panni reply pannu`, {
          ...context,
          skipLearningDetect: true
        });
      }
      return {
        reply: 'Machan, call-a illa message-a? Clear-a sollu.',
        action: 'ask_call_or_message',
        pendingConfirmation: { kind: 'ask_call_or_message', prompt: 'Machan, call-a illa message-a?' },
        continueListening: keepOpen,
        verified: false
      };
    } else if (pendingChoice) {
      pendingCallOrMessageChoice.delete(sourceKey);
    }

    const pendingFileRes = await handlePendingTelegramFileInteraction(input, { ...context, taskId });
    if (pendingFileRes) {
      appendHistory({ input: heardText, action: pendingFileRes.action, ok: Boolean(pendingFileRes.verified) });
      return { ...pendingFileRes, continueListening: keepOpen && !pendingFileRes.pendingConfirmation };
    }
    const tgFileReq = parseTelegramFileRequest(input, { source: context?.source || 'orb' });
    if (tgFileReq) {
      const fileRes = await executeTelegramFileSendRequest(tgFileReq, { ...context, taskId });
      appendHistory({ input: heardText, action: fileRes.action, ok: Boolean(fileRes.verified) });
      return { ...fileRes, continueListening: keepOpen && !fileRes.pendingConfirmation };
    }

    // 3c. Universal Screen-Driven Chat Reply (WhatsApp, Instagram, Telegram, Messenger, Gmail, Active Window)
    const pendingReplyChoice = await handlePendingChatReplyChoice(input, { ...context, taskId });
    if (pendingReplyChoice) {
      appendHistory({ input: heardText, action: pendingReplyChoice.action, ok: Boolean(pendingReplyChoice.verified) });
      return { ...pendingReplyChoice, continueListening: keepOpen && !pendingReplyChoice.pendingConfirmation };
    }
    if (chatReplyCmd && !/\b(?:call|dial|ring)\b/i.test(lower)) {
      const replyRes = await executeUniversalChatReply(chatReplyCmd, { ...context, taskId });
      appendHistory({ input: heardText, action: replyRes.action, ok: Boolean(replyRes.verified) });
      return { ...replyRes, continueListening: keepOpen && !replyRes.pendingConfirmation };
    }

    // 3d. Call vs Message Intent Separation & Personal URL guard ("En GitHub", "call pannu", ambiguous contact)
    const ambigContact = detectAmbiguousCallOrMessage(input);
    if (ambigContact) {
      const askKey = String(context?.chatId || context?.source || 'default');
      pendingCallOrMessageChoice.set(askKey, { ...ambigContact, createdAt: Date.now() });
      const askReply = 'Machan, call-a illa message-a?';
      return {
        reply: askReply,
        spokenReply: askReply,
        action: 'ask_call_or_message',
        pendingConfirmation: { kind: 'ask_call_or_message', prompt: askReply },
        continueListening: keepOpen,
        verified: true
      };
    }

    const personalSite = resolvePersonalSiteRequest(input, settings);
    if (personalSite) {
      const explicitlyAskedChrome = /\b(?:open|launch|start)\s+.*chrome\b/i.test(input);
      if (!personalSite.found && !explicitlyAskedChrome) {
        const askKey = String(context?.chatId || context?.source || 'default');
        pendingGithubUrlAsk.set(askKey, { browser: personalSite.browser || 'chrome', createdAt: Date.now() });
        return {
          reply: personalSite.askPrompt,
          spokenReply: personalSite.askPrompt,
          action: 'ask_github_url',
          pendingConfirmation: { kind: 'ask_github_url', prompt: personalSite.askPrompt },
          continueListening: keepOpen,
          verified: true
        };
      }
      const targetGhUrl = personalSite.url || 'https://github.com';
      const launched = await openSafeUrl(targetGhUrl, { browser: personalSite.browser || 'chrome' });
      const askKey = String(context?.chatId || context?.source || 'default');
      if (!personalSite.found) {
        pendingGithubUrlAsk.set(askKey, { browser: personalSite.browser || 'chrome', createdAt: Date.now() });
      }
      const reply = personalSite.found
        ? `Machan, mudinjiduchu. Un GitHub (${targetGhUrl}) Chrome-la open pannitten bro.`
        : `Machan, mudinjiduchu. Chrome-la GitHub (${targetGhUrl}) open pannitten bro. Exact profile URL save panna un GitHub username/URL sollunga.`;
      appendHistory({ input: heardText, action: 'open_my_github', ok: true });
      return {
        reply,
        spokenReply: reply,
        action: 'open_my_github',
        url: targetGhUrl,
        continueListening: keepOpen,
        foreground: Boolean(launched?.foreground),
        verified: true
      };
    }

    // Dedicated call routing for Tanglish ("Amma-ku call pannu", "WhatsApp open panni Amma-ku call pannu") before Task Engine
    const directCallEarly = parseWhatsAppCallCommand(input);
    if (directCallEarly) {
      if (directCallEarly.kind === 'place_call') {
        const res = await queueOrRunWhatsAppCall({
          toQuery: directCallEarly.toQuery,
          relayMessage: directCallEarly.relayMessage,
          isMobile,
          confirmed: Boolean(context?.confirmed),
          taskId,
          input
        });
        return res;
      }
    }
    const tanglishPhoneCallMatch = input.match(
      /^(?:please\s+)?([a-z0-9 ._'-]{2,36}?)(?:-?ku|-?kitta)?\s+(?:call|ring|dial|phone\s*call)\s*(?:pannu|panu|panna|podu|adi)\s*$/i
    );
    if (tanglishPhoneCallMatch && !/\b(?:whatsapp|message|msg|reply)\b/i.test(lower)) {
      const res = sendCallToPhone(tanglishPhoneCallMatch[1].trim(), { returnDirectly: isMobile });
      appendHistory({ input, action: res.action, ok: res.action === 'phone_call' });
      return res;
    }
  }

  // 4. Universal Multi-Step Task Engine Control ("task enna aachu?", "stop pannu", "continue task")
  const taskCtrl = parseTaskEngineControl(input);
  if (taskCtrl) {
    const keepOpen = context?.source === 'orb' && settings.continuousVoice !== false;
    if (taskCtrl.kind === 'status') {
      const st = getTaskEngineStatusReport();
      return { ...st, spokenReply: st.reply, continueListening: keepOpen };
    }
    if (taskCtrl.kind === 'stop') {
      const st = stopActiveMultiStepTask();
      return { ...st, continueListening: keepOpen };
    }
    if (taskCtrl.kind === 'resume') {
      const st = resumePausedOrInterruptedTask('', { dryRun: Boolean(context?.dryRun) });
      return { ...st, spokenReply: st.reply, continueListening: keepOpen };
    }
  }

  // 5. Universal Multi-Step Task Engine Execution (full goal -> dynamic plan -> UIA/Vision loop -> SQLite persistence)
  if (!isMobile && !context?.skipMultiStep && !context?.skipChain && isMultiStepGoalCommand(input)) {
    const keepOpen = context?.source === 'orb' && settings.continuousVoice !== false;
    const taskRes = await submitUniversalMultiStepTask({
      goal: heardText,
      source: context?.source || 'orb',
      chatId: context?.chatId || '',
      replyToMessageId: context?.replyToMessageId || '',
      dryRun: Boolean(context?.dryRun),
      waitForCompletion: Boolean(context?.waitForCompletion)
    });
    appendHistory({ input: heardText, action: taskRes.action, ok: Boolean(taskRes.verified) });
    return {
      ...taskRes,
      continueListening: keepOpen
    };
  }

  // Instant local fast-path for "open chrome" / "open youtube" (zero Gemini wait)
  if (!isMobile) {
    const keepOpen = context?.source === 'orb' && settings.continuousVoice !== false;
    const cleanSiteDirectMatch = lower.match(
      /^(?:please\s+)?(?:(?:open|launch|start)\s+(?:google\s+)?chrome\s+(?:and|panni|&|,)\s+(?:open\s+)?)?(?:open|launch)\s+(github|leetcode|youtube|gmail|instagram|linkedin|chatgpt|whatsapp\s*web)\s*$|^(?:github|leetcode)\s+(?:open\s*(?:pannu|panu)?|thira)$|^chrome(?:-?la|\s+la|\s+open\s+panni)\s+(github|leetcode|gmail|instagram|linkedin|chatgpt)\s+(?:open\s*(?:pannu|panu)?|thira)$/iu
    );
    if (cleanSiteDirectMatch) {
      const siteKey = String(cleanSiteDirectMatch[1] || cleanSiteDirectMatch[2] || (/github/i.test(lower) ? 'github' : 'leetcode'))
        .toLowerCase()
        .replace(/\s+/g, '');
      const directUrl = SITE_MAP[siteKey] || (siteKey === 'github' ? 'https://github.com' : '');
      if (directUrl) {
        const fg = await openSafeUrl(directUrl, { browser: /\bchrome\b/i.test(lower) ? 'chrome' : '' });
        const reply = `${siteKey === 'github' ? 'GitHub' : siteKey} Chrome-la open pannitten bro.`;
        appendHistory({ input, action: `url:${siteKey}`, ok: true });
        logIntentFlow(heardText, `local:direct_url(${directUrl})`, siteKey, reply);
        return {
          reply,
          spokenReply: reply,
          action: `url:${siteKey}`,
          url: directUrl,
          continueListening: keepOpen,
          foreground: Boolean(fg?.foreground),
          verified: true
        };
      }
    }

    if (/^(?:please\s+)?(?:open|launch|start)\s+(?:google\s+)?chrome(?:\s+browser)?$|^chrome\s+(?:open\s*(?:pannu|panu)?|thira)$/iu.test(lower)) {
      const opened = await resolveAndOpenApp('chrome');
      const reply = 'Chrome முன்னாடி கொண்டு வந்துட்டேன் bro';
      const spokenReply = 'Chrome munnadi kondu vandhutten bro';
      appendHistory({ input, action: 'app:Google Chrome', ok: Boolean(opened) });
      logIntentFlow(heardText, 'local:open(Chrome)', 'Google Chrome', reply);
      return {
        reply,
        spokenReply,
        action: opened ? 'app:Google Chrome' : 'error',
        continueListening: keepOpen,
        foreground: Boolean(opened?.foreground),
        verified: Boolean(opened)
      };
    }
    if (/^(?:please\s+)?(?:open|launch|start)\s+(?:you\s*tube|yt)$|^(?:you\s*tube|yt)\s+(?:open\s*(?:pannu|panu)?|thira)$/iu.test(lower)) {
      const opened = await resolveAndOpenApp('youtube');
      const reply = 'YouTube முன்னாடி கொண்டு வந்துட்டேன் bro';
      const spokenReply = 'YouTube munnadi kondu vandhutten bro';
      appendHistory({ input, action: 'url:youtube', ok: Boolean(opened) });
      logIntentFlow(heardText, 'local:open(YouTube)', 'YouTube', reply);
      return {
        reply,
        spokenReply,
        action: opened ? 'url:youtube' : 'error',
        continueListening: keepOpen,
        foreground: Boolean(opened?.foreground),
        verified: Boolean(opened)
      };
    }

    // Fast path + Computer-Use Agent for Chrome Search / First Result
    const chromeFirstResultRx = /\b(?:first\s+(?:result|link)|1st\s+result|mudhal\s+result)\b/i;
    const chromeSearchMatch =
      cleanTrimSearch(input) ||
      null;
    function cleanTrimSearch(raw) {
      const s = String(raw || '').trim();
      let m = s.match(/(?:open\s+)?chrome(?:\s+(?:open\s+panni|and|la|-la))?\s+(.+?)\s+search(?:\s+pannu)?(?:\s*,?\s*(?:open\s+)?(?:first|1st)\s+(?:result|link)(?:\s+open\s+pannu)?)?$/i);
      if (m) return m[1].trim();
      m = s.match(/(?:in\s+chrome\s+)?search(?:\s+for)?\s+(.+?)(?:\s+in\s+chrome|\s+on\s+chrome)(?:\s*,?\s*(?:and\s+)?(?:open\s+)?(?:first|1st)\s+(?:result|link))?$/i);
      if (m) return m[1].trim();
      m = s.match(/chrome(?:-la|\s+la|\s+open\s+panni)\s+search\s+(.+?)(?:\s*,?\s*(?:first|1st)\s+(?:result|link)(?:\s+open\s+pannu)?)?$/i);
      if (m) return m[1].trim();
      return '';
    }
    if (chromeSearchMatch && !/\byoutube\b/i.test(chromeSearchMatch)) {
      const cleanQuery = chromeSearchMatch
        .replace(/^(?:for|about)\s+/i, '')
        .replace(/\s*,?\s*(?:open\s+)?(?:first|1st|mudhal)\s+(?:result|link).*$/i, '')
        .trim();
      if (cleanQuery) {
        const wantsFirst = chromeFirstResultRx.test(input);
        const agentRes = await runComputerUseLoop({
          goal: input,
          appHint: 'chrome',
          searchQuery: cleanQuery,
          openFirstResult: wantsFirst,
          confirmed: Boolean(context?.confirmed),
          taskId,
          launchAppFn: resolveAndOpenApp,
          openUrlFn: openSafeUrl
        });
        appendHistory({ input, action: agentRes.action, ok: Boolean(agentRes.ok) });
        return {
          ...agentRes,
          continueListening: keepOpen && !agentRes.pendingConfirmation
        };
      }
    }

    // Computer-Use Agent: WhatsApp open + exact chat open ("WhatsApp open panni Varun chat open pannu")
    const waChatMatch =
      input.match(/whatsapp(?:-la|\s+la|\s+open\s+panni|\s+open\s+and|\s+and|\s*,)?\s+(?:open\s+)?([a-z0-9 ._'-]{2,40}?)\s+chat(?:\s+(?:open(?:\s+pannu)?|thira))?$/i) ||
      input.match(/(?:open|show)\s+([a-z0-9 ._'-]{2,40}?)\s+chat\s+(?:in|on)\s+whatsapp/i);
    if (waChatMatch && waChatMatch[1]) {
      const chatName = waChatMatch[1].replace(/^(?:the|my)\s+/i, '').trim();
      if (chatName) {
        const agentRes = await runComputerUseLoop({
          goal: input,
          appHint: 'whatsapp',
          chatTarget: chatName,
          confirmed: Boolean(context?.confirmed),
          taskId,
          launchAppFn: resolveAndOpenApp,
          openUrlFn: openSafeUrl
        });
        appendHistory({ input, action: agentRes.action, ok: Boolean(agentRes.ok) });
        return {
          ...agentRes,
          continueListening: keepOpen && !agentRes.pendingConfirmation
        };
      }
    }

    // Explicit Computer-Use Agent prefix ("agent <goal>" / "screen agent <goal>")
    const explicitAgentMatch = input.match(/^(?:screen\s+)?agent[:\s]+(.+)$/i);
    if (explicitAgentMatch && explicitAgentMatch[1]) {
      const agentRes = await runComputerUseLoop({
        goal: explicitAgentMatch[1].trim(),
        confirmed: Boolean(context?.confirmed),
        taskId,
        launchAppFn: resolveAndOpenApp,
        openUrlFn: openSafeUrl
      });
      appendHistory({ input, action: agentRes.action, ok: Boolean(agentRes.ok) });
      return {
        ...agentRes,
        continueListening: keepOpen && !agentRes.pendingConfirmation
      };
    }
  }

  // Before fixed commands: extract structured intent via Gemini (English / Tanglish / Tamil)
  let extractedIntent = null;
  if (!context?.skipIntentExtraction && !context?.skipChain) {
    const looksLikeWorkflow = /^(?:save|run)\s+workflow\b/i.test(lower);
    const chainedEarly = !isMobile ? splitChainedSteps(input) : [input];
    if (!looksLikeWorkflow && chainedEarly.length <= 1) {
      extractedIntent = await extractCommandIntent(input, settings, postGeminiWithFallback);
      if (!shouldDeferIntentToFixedHandlers(input, extractedIntent)) {
        const intentHandled = await handleExtractedAppIntent({
          heard: heardText,
          rawInput: input,
          intent: extractedIntent,
          isMobile,
          settings,
          taskId
        });
        if (intentHandled) return intentHandled;
      }
      logIntentFlow(
        heardText,
        `${extractedIntent.action}${extractedIntent.target ? `(${extractedIntent.target})` : ''} [${extractedIntent.via}]`,
        'none',
        'fixed/chat pipeline'
      );
    }
  }

  // Jiwa multilingual Hinglish / Thanglish / alias translation
  if (!isMobile) {
    const translated = translateMultilingualCommand(input);
    if (translated && translated !== input) {
      input = translated;
      lower = input.toLowerCase().replace(/[.!?]+$/, '').trim();
    }
  }

  // Jiwa workflow save / run
  if (!isMobile && !context?.skipChain) {
    const saveWfMatch = input.match(/^save\s+workflow\s+([^:]+):\s*(.+)$/i);
    if (saveWfMatch) {
      const wf = saveWorkflowDefinition(saveWfMatch[1], saveWfMatch[2]);
      appendHistory({ input, action: 'jiwa_workflow_save', ok: true });
      return {
        reply: `Saved workflow "${wf.name}" (${wf.steps.length} steps${wf.fields.length ? `, inputs: ${wf.fields.join(', ')}` : ''}). Run it with: run workflow ${wf.name}`,
        action: 'jiwa_workflow_save',
        verified: true
      };
    }

    const runWfMatch = input.match(/^run\s+workflow\s+(?:for\s+)?(.+)$/i);
    if (runWfMatch) {
      const rawArg = runWfMatch[1].trim();
      const parts = rawArg.split(/\s+/);
      let wf = resolveWorkflowSteps(rawArg);
      if (!wf && parts.length > 1) {
        wf = resolveWorkflowSteps(parts[0], parts.slice(1).join(' '));
      }
      if (!wf) {
        return { reply: `Workflow "${rawArg}" not found. Say "list workflows" to view saved workflows.`, action: 'jiwa_workflow_miss', verified: false };
      }
      if (wf.action === 'leetcode_solve_workflow') {
        return executeAssistantCommand('solve leetcode daily workflow', { ...context, skipChain: true });
      }
      const stepReplies = [];
      for (let i = 0; i < wf.steps.length; i++) {
        const waitMatch = wf.steps[i].match(/^wait\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?)?$/i);
        if (waitMatch) {
          const val = Number(waitMatch[1]);
          const ms = waitMatch[2] && !waitMatch[2].toLowerCase().startsWith('ms') ? val * 1000 : val;
          await new Promise((r) => setTimeout(r, Math.max(100, Math.min(15000, ms))));
          continue;
        }
        const res = await executeAssistantCommand(wf.steps[i], { ...context, skipChain: true });
        if (res?.reply) stepReplies.push(res.reply);
        if (i + 1 < wf.steps.length) await new Promise((r) => setTimeout(r, 320));
      }
      appendHistory({ input, action: `jiwa_workflow_run:${wf.name}`, ok: true });
      return {
        reply: `Ran workflow "${wf.name}": ${stepReplies.join(' -> ')}`,
        action: `jiwa_workflow_run:${wf.name}`,
        verified: true
      };
    }

    // Jiwa multi-step command chaining (e.g. "open notepad and type hello", "snap chrome left and snap vscode right")
    const chained = splitChainedSteps(input);
    if (chained.length > 1) {
      const replies = [];
      for (let i = 0; i < chained.length; i++) {
        const res = await executeAssistantCommand(chained[i], { ...context, skipChain: true });
        if (res?.reply) replies.push(res.reply);
        if (i + 1 < chained.length) {
          const waitMs = String(res?.action || '').startsWith('app:') ? 950 : 380;
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      appendHistory({ input, action: 'jiwa_chain', ok: true });
      return { reply: replies.join(' -> '), action: 'jiwa_chain', verified: true };
    }
  }

  if (/^(?:local\s+wake\s+on|enable\s+local\s+wake|offline\s+wake\s+on)$/i.test(lower)) {
    updateSettings({ localWakeEnabled: true });
    startLocalWakeEngine({
      onWakePhrase: async (heard) => {
        await bringOrbToFront({ activate: true, topmost: true, ensureOpen: true, port: settings.port || 4242 });
        const after = heard.replace(/^(?:hey\s+|hi\s+|hello\s+|okay\s+|ok\s+)?sigma\s*/i, '').trim();
        if (after && !/^come\s+front$/i.test(after)) {
          await processAssistantInput(after, { source: 'orb' });
        }
      }
    });
    return { reply: `Offline Windows "Hey Sigma" wake engine enabled, ${settings.userName}.`, action: 'local_wake_on', verified: isLocalWakeRunning() };
  }

  if (/^(?:local\s+wake\s+off|disable\s+local\s+wake|offline\s+wake\s+off)$/i.test(lower)) {
    updateSettings({ localWakeEnabled: false });
    stopLocalWakeEngine();
    return { reply: `Offline Windows wake engine stopped, ${settings.userName}.`, action: 'local_wake_off', verified: true };
  }

  const prefBrowserMatch = lower.match(
    /^(?:please\s+)?(?:set|use|make)\s+(?:the\s+|my\s+)?(?:default\s+|preferred\s+)?browser\s+(?:to\s+|as\s+)?(brave(?:\s+browser)?|google\s+chrome|chrome|microsoft\s+edge|edge|default|auto)$|^(?:please\s+)?open\s+(?:all\s+)?(?:web\s+)?(?:links|urls|sites)\s+in\s+(?:my\s+)?(brave(?:\s+browser)?|google\s+chrome|chrome|microsoft\s+edge|edge)(?:\s+by\s+default)?$/i
  );
  if (prefBrowserMatch) {
    const rawB = (prefBrowserMatch[1] || prefBrowserMatch[2] || '').toLowerCase().trim();
    const mapped = BROWSER_META[rawB];
    const nextPref = rawB === 'default' || rawB === 'auto' ? '' : mapped?.proc || '';
    updateSettings({ preferredBrowser: nextPref });
    return {
      reply: nextPref
        ? `Got it, ${settings.userName}. Web links will now open in ${mapped.label}, while SIGMA Orb stays in Chrome.`
        : `Reset preferred web browser to automatic default, ${settings.userName}.`,
      action: 'preferred_browser_updated',
      preferredBrowser: nextPref
    };
  }

  if (/^(?:hide|close|remove|turn\s+off)\s+(?:the\s+)?(?:siri\s+)?orb$/i.test(lower)) {
    await runSiriOrb({ op: 'hide' }).catch(() => {});
    return { reply: `Hid the Siri Orb, ${settings.userName}. Click the tray icon or say "orb" to show it again.`, action: 'orb_hidden' };
  }

  if (/^(?:new\s+chat|new\s+conversation|start\s+(?:a\s+)?(?:new|fresh)\s+(?:chat|conversation))$/i.test(lower)) {
    const nextConv = startNewConversationSession('New Conversation');
    return {
      reply: `Started a fresh conversation (${nextConv.title}), ${settings.userName}. Your previous conversations remain saved in SQLite memory.`,
      action: 'new_chat',
      conversationId: nextConv.id,
      conversationTitle: nextConv.title
    };
  }

  if (/^(?:list\s+chats|show\s+chats|chat\s+history|my\s+conversations|list\s+conversations|saved\s+chats)$/i.test(lower)) {
    const list = listConversationRecords(10);
    const reply = list.length
      ? `Saved Conversations:\n${list.map((c, i) => `${i + 1}. ${c.isActive ? '[ACTIVE] ' : ''}${c.title} (${c.messageCount} msgs)`).join('\n')}\nSay "continue chat <number or name>" to restore one.`
      : 'No saved conversations yet.';
    return { reply, action: 'list_chats', conversations: list };
  }

  const switchChatMatch = input.match(/^(?:continue|resume|reopen|open|switch to)\s+(?:chat|conversation)\s+(.+)$/i);
  if (switchChatMatch) {
    const switched = switchConversationSession(switchChatMatch[1]);
    if (!switched) {
      return { reply: `Couldn't find a saved conversation matching "${switchChatMatch[1].trim()}".`, action: 'switch_chat_miss' };
    }
    const overview = getConversationOverview(switched.id);
    const lastTurn = overview.messages.slice(-1)[0];
    return {
      reply: `Restored conversation "${switched.title}" (${overview.messages.length} msgs)${switched.projectName ? ` for project "${switched.projectName}"` : ''}.${switched.summary ? ` ${switched.summary}` : ''}${lastTurn ? '' : ' Ready to continue!'}`,
      action: 'switch_chat',
      conversationId: switched.id,
      conversationTitle: switched.title
    };
  }

  if (/^(?:what do you remember|memory status|show memory|my memory)$/i.test(lower)) {
    const stats = getMemoryStats();
    const conv = context?.preContext?.conversation || ensureMemoryInitialized();
    const mems = searchLongTermMemories('', { limit: 5 });
    return {
      reply: `SQLite Memory: ${stats.conversations} chats, ${stats.messages} messages, ${stats.longTermMemories} long-term facts. Active chat: "${conv.title}"${conv.projectName ? ` (Project: ${conv.projectName})` : ''}. Recent facts: ${mems.map((m) => `[${m.category}] ${m.key_topic}`).join('; ') || 'none'}.`,
      action: 'memory_status'
    };
  }

  const searchMemMatch = input.match(/^(?:search memory|recall|remember about)\s+(.+)$/i);
  if (searchMemMatch) {
    const hits = searchLongTermMemories(searchMemMatch[1], { limit: 5 });
    return {
      reply: hits.length
        ? `Memory matches for "${searchMemMatch[1].trim()}":\n${hits.map((h) => `- [${h.category}] ${h.key_topic}: ${h.content.slice(0, 140)}`).join('\n')}`
        : `No long-term memory matched "${searchMemMatch[1].trim()}" yet.`,
      action: 'memory_search'
    };
  }

  if (
    /^(?:(?:please\s+)?(?:revoke|deny|disable|stop|turn\s+off|remove)\s+(?:always\s+allow(?:\s+screen)?|(?:sigma\s+)?(?:to\s+)?(?:always\s+)?see(?:ing)?\s*(?:the\s+|my\s+)?screen|(?:sigma\s+)?screen(?:\s+(?:permission|access|sharing|awareness))?)|(?:do\s+not|don'?t|never|no)\s+always(?:\s+allow(?:\s+(?:to\s+)?see(?:\s+(?:the\s+|my\s+)?)?screen)?)?)$/i.test(
      lower
    )
  ) {
    sessionScreenAuthorized = false;
    screenShareActive = false;
    updateSettings({ screenPermissionGranted: false });
    return { reply: `Screen awareness permission revoked, ${settings.userName}.`, action: 'screen_permission_revoked', screenPermissionGranted: false, screenShareActive: false };
  }

  const ttsMatch = lower.match(
    /^(?:(?:please\s+|set\s+|turn\s+)?(?:voice\s+)?tts\s*(?:=|:)?\s*(on|off|yes|no|enable|disable|true|false|mute|unmute|stop|start|status)|(?:turn\s+(on|off)|enable|disable|mute|unmute)\s+(?:sigma\s+)?(?:voice\s+)?tts)$/i
  );
  if (ttsMatch) {
    const tok = String(ttsMatch[1] || ttsMatch[2] || '').toLowerCase();
    if (tok === 'status') {
      return {
        reply: `Voice TTS is currently ${settings.ttsEnabled ? 'ON' : 'OFF'}, ${settings.userName}.`,
        action: 'tts_status',
        verified: true
      };
    }
    let enabled = settings.ttsEnabled;
    if (/^(?:on|yes|enable|true|unmute|start)$/i.test(tok) || /\b(?:turn\s+on|enable|unmute)\b/i.test(lower)) {
      enabled = true;
    } else if (/^(?:off|no|disable|false|mute|stop)$/i.test(tok) || /\b(?:turn\s+off|disable|mute)\b/i.test(lower)) {
      enabled = false;
    }
    updateSettings({ ttsEnabled: enabled });
    return {
      reply: `Voice TTS ${enabled ? 'enabled' : 'disabled'}, ${settings.userName}.`,
      action: enabled ? 'tts_on' : 'tts_off',
      settingsChanged: { ttsEnabled: enabled },
      verified: true
    };
  }

  if (
    /^(?:(?:please\s+|fix\s+|enable\s+|turn\s+on\s+|set\s+|allow\s+|grant\s+|activate\s+)*(?:full\s+(?:four\s+mains|4\s+mains|permissions?|performance|features?|mode)|all\s+(?:four\s+mains|4\s+mains|permissions?|features?))(?:\s+(?:in|on|for)\s+sigma)?)$/i.test(
      lower
    )
  ) {
    grantScreenPermission({ persist: true });
    const next = updateSettings({
      screenPermissionGranted: true,
      wakeWordEnabled: true,
      localWakeEnabled: true,
      continuousVoice: true,
      ttsEnabled: true,
      sigmaPointerEnabled: true
    });
    startLocalWakeEngine({
      onWakePhrase: async (heard) => {
        await bringOrbToFront({ activate: true, topmost: true, ensureOpen: true, port: next.port || 4242 });
        const after = heard.replace(/^(?:hey\s+|hi\s+|hello\s+|okay\s+|ok\s+)?sigma\s*/i, '').trim();
        if (after && !/^come\s+front$/i.test(after)) {
          await processAssistantInput(after, { source: 'orb' });
        }
      }
    });
    runSigmaPointer({ op: 'show', label: 'FULL MODE ON', autoHideMs: 2200 }).catch(() => {});
    runShellCommand("$hp = (powercfg /list | Select-String -Pattern '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c|e9a42b02-d5df-448d-aa00-03f14749eb61|High performance' | Select-Object -First 1).Line; if ($hp -match '([0-9a-fA-F-]{36})') { powercfg /setactive $Matches[1] }").catch(() => {});
    return {
      reply: `Enabled all core Sigma systems, ${settings.userName}: 1. Always-allow Screen Vision, 2. Online + Offline "Hey Sigma" Wake, 3. Continuous Step-by-Step Voice, and 4. Sigma Pointer + High Performance mode.`,
      action: 'enable_full_modes',
      screenPermissionGranted: true,
      settingsChanged: { wakeWordEnabled: true, ttsEnabled: true, continuousVoice: true },
      verified: true
    };
  }

  if (
    /^(?:(?:please\s+|fix\s+|enable\s+|turn\s+on\s+|set\s+|allow\s+|grant\s+)*(?:always\s+allow(?:\s+(?:to\s+)?(?:see|observe|view|read|access|use)\s*(?:the\s+|my\s+)?screen|\s+screen)?|(?:allow|grant|enable|turn\s+on)\s+(?:sigma\s+)?(?:to\s+)?(?:always\s+)?(?:see|observe|view|access|read)?\s*(?:the\s+|my\s+)?screen(?:\s+(?:permission|access|sharing|awareness))?|screen\s+(?:always\s+allow|permission\s+on)))$/i.test(
      lower
    )
  ) {
    grantScreenPermission({ persist: true });
    return {
      reply: `Always-allow screen awareness is now enabled, ${settings.userName}. I won't ask again.`,
      action: 'screen_permission_granted',
      screenPermissionGranted: true
    };
  }

  if (lower.startsWith('/cmd ') || lower.startsWith('cmd ') || lower.startsWith('run command ')) {
    const cmd = lower.startsWith('/cmd ')
      ? input.slice(5)
      : lower.startsWith('cmd ')
        ? input.slice(4)
        : input.slice(12);
    const isDestructive = /\b(remove-item|del|erase|rmdir|rd|format|taskkill\s+\/f|stop-process\s+-force|shutdown|reg\s+delete)\b/i.test(cmd);
    if (isDestructive && !context?.confirmed) {
      const cfm = createConfirmation({
        taskId,
        kind: 'shell_confirm',
        prompt: `Allow potentially destructive shell command: "${cmd.trim()}"?`,
        execute: async () => {
          const result = await runShellCommand(cmd);
          const output = result.stdout || result.stderr || (result.ok ? 'Command completed with no output.' : 'Command failed.');
          appendHistory({ input, action: 'shell', ok: result.ok });
          return { reply: output, action: result.ok ? 'shell' : 'error', verified: result.ok, commandResult: result };
        }
      });
      return {
        reply: `Confirmation required before running: "${cmd.trim()}". Click Allow or reply "yes" / "cancel".`,
        action: 'awaiting_confirmation',
        pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
      };
    }
    if (taskId) updateTask(taskId, { status: 'Working', progress: 50, currentAction: `Running command: ${cmd.slice(0, 60)}` });
    const result = await runShellCommand(cmd);
    const output = result.stdout || result.stderr || (result.ok ? 'Command completed with no output.' : 'Command failed.');
    appendHistory({ input, action: 'shell', ok: result.ok });
    return {
      reply: output,
      action: result.ok ? 'shell' : 'error',
      verified: result.ok,
      commandResult: result
    };
  }

  const voiceKeyMatch = input.match(/^(?:set\s+)?(?:elevenlabs|voice)\s+(?:api\s+)?key\s+(\S+)$/i);
  if (voiceKeyMatch) {
    const key = voiceKeyMatch[1].trim();
    const updated = updateSettings({ elevenLabsApiKey: key });
    const check = updated.elevenLabsVoiceId ? await testElevenLabsVoice(updated) : null;
    appendHistory({ input: '[Voice API key updated]', action: 'set_voice_key', ok: true });
    const statusNote = check
      ? check.ok
        ? `ElevenLabs voice test passed (${updated.elevenLabsVoiceId})!`
        : `ElevenLabs returned an error (${check.status}): ${check.error}. Make sure "Text to Speech" permission is enabled on this API key.`
      : 'Save an ElevenLabs voice ID/URL next.';
    return {
      reply: `ElevenLabs API key saved, ${settings.userName}. ${statusNote}`,
      action: 'set_voice_key',
      hasElevenLabsVoice: Boolean(updated.elevenLabsApiKey && updated.elevenLabsVoiceId && (!check || check.ok))
    };
  }

  if (
    /^(?:(?:hey|hi|ok|okay|yo|hello)\s+)?sigma(?:\s+(?:come\s+(?:to\s+)?(?:the\s+)?front|come\s+in\s+front(?:\s+of\s+(?:the\s+)?task)?|stay\s+on\s+top|always\s+on\s+top|wake\s+up|are\s+you\s+there))?$/i.test(lower) ||
    /^(?:come\s+(?:to\s+)?(?:the\s+)?front|come\s+in\s+front(?:\s+of\s+(?:the\s+)?task)?|bring\s+(?:sigma|orb)\s+(?:to\s+)?front|show\s+(?:sigma|orb)|focus\s+(?:sigma|orb)|pin\s+(?:sigma|orb)|stay\s+on\s+top|always\s+on\s+top)$/i.test(lower)
  ) {
    const front = await bringOrbToFront({ activate: true, topmost: true, ensureOpen: true, port: settings.port || 4242 });
    const isBareWake = /^(?:hey\s+|hi\s+|ok\s+|okay\s+|yo\s+|hello\s+)?sigma(?:\s+(?:wake\s+up|are\s+you\s+there))?$/i.test(lower);
    const reply = isBareWake
      ? `Yes, ${settings.userName}? I'm right in front and listening.`
      : `Sigma Orb is now in front of your current task and pinned on top, ${settings.userName}.`;
    appendHistory({ input, action: 'orb_front', ok: true });
    return { reply, action: 'orb_front', continueListening: isBareWake, verified: Boolean(front.found || front.launched) };
  }

  if (/^(?:unpin\s+(?:sigma|orb)|send\s+(?:sigma|orb)\s+back|sigma\s+go\s+back)$/i.test(lower)) {
    await setOrbTopmost(false);
    appendHistory({ input, action: 'orb_back', ok: true });
    return { reply: `Unpinned Sigma Orb from always-on-top, ${settings.userName}.`, action: 'orb_back', verified: true };
  }

  if (/^(?:wake(?:\s+word)?\s+on|enable\s+wake(?:\s+word)?|turn\s+on\s+wake(?:\s+word)?|listen\s+for\s+sigma)$/i.test(lower)) {
    updateSettings({ wakeWordEnabled: true });
    appendHistory({ input, action: 'wake_word_on', ok: true });
    return {
      reply: `Wake word enabled, ${settings.userName}. Say "Sigma" anytime and the Orb will come in front.`,
      action: 'wake_word_on',
      settingsChanged: { wakeWordEnabled: true }
    };
  }

  if (/^(?:wake(?:\s+word)?\s+off|disable\s+wake(?:\s+word)?|turn\s+off\s+wake(?:\s+word)?|stop\s+listening\s+for\s+sigma)$/i.test(lower)) {
    updateSettings({ wakeWordEnabled: false });
    appendHistory({ input, action: 'wake_word_off', ok: true });
    return {
      reply: `Wake word disabled, ${settings.userName}.`,
      action: 'wake_word_off',
      settingsChanged: { wakeWordEnabled: false }
    };
  }

  if (/^(?:test|check)\s+(?:elevenlabs\s+)?voice$/i.test(lower)) {
    const check = await testElevenLabsVoice(settings);
    return {
      reply: check.ok
        ? `ElevenLabs voice ${settings.elevenLabsVoiceId} is working (${check.bytes} bytes generated).`
        : `ElevenLabs check failed (${check.status}): ${check.error}`,
      action: 'test_voice'
    };
  }

  const elevenUrlMatch = input.match(/elevenlabs\.io\/(?:app\/)?(?:voice-library|voices)\/([A-Za-z0-9]{15,36})/i);
  const voiceMatch =
    elevenUrlMatch ||
    input.match(/^(?:set|change|switch|reset)\s+(?:sigma(?:'s)?\s+)?voice(?:\s+(?:to|back to)\s+(.+))?$|^use\s+(?:this\s+)?(?:voice\s+(.+)|(.+?)\s+voice)$|^no\s+sarah\s+voice$/i);
  if (voiceMatch) {
    const rawVoice = elevenUrlMatch
      ? elevenUrlMatch[1]
      : (voiceMatch[1] || voiceMatch[2] || voiceMatch[3] || '').trim().replace(/^["']|["']$/g, '').slice(0, 80);

    if (/^(normal|default|system|standard|reset|none)$/i.test(rawVoice) || (!rawVoice && !elevenUrlMatch)) {
      const updated = updateSettings({ voiceName: '', elevenLabsVoiceId: '' });
      appendHistory({ input, action: 'set_voice', ok: true });
      return {
        reply: `Voice reset to normal default voice, ${settings.userName}.`,
        action: 'set_voice',
        voiceName: updated.voiceName,
        hasElevenLabsVoice: false
      };
    }

    const extractedId = rawVoice.match(/([A-Za-z0-9]{18,32})/)?.[1];
    if (elevenUrlMatch || (extractedId && /^[A-Za-z0-9]{18,32}$/.test(rawVoice))) {
      const voiceId = elevenUrlMatch ? elevenUrlMatch[1] : extractedId;
      const updated = updateSettings({ elevenLabsVoiceId: voiceId });
      appendHistory({ input, action: 'set_elevenlabs_voice', ok: true });
      return {
        reply: updated.elevenLabsApiKey
          ? `ElevenLabs voice updated to ${voiceId}, ${settings.userName}.`
          : `Saved ElevenLabs voice ID ${voiceId}, ${settings.userName}. Add your ElevenLabs API key once via "voice key <YOUR_API_KEY>" in Sigma CLI so I can speak with this voice (using system fallback until then).`,
        action: 'set_elevenlabs_voice',
        elevenLabsVoiceId: voiceId,
        hasElevenLabsVoice: Boolean(updated.elevenLabsApiKey && updated.elevenLabsVoiceId)
      };
    }

    const updated = updateSettings({ voiceName: rawVoice, elevenLabsVoiceId: '' });
    appendHistory({ input, action: 'set_voice', ok: true });
    return {
      reply: `Voice updated to ${updated.voiceName}, ${settings.userName}.`,
      action: 'set_voice',
      voiceName: updated.voiceName,
      hasElevenLabsVoice: false
    };
  }

  if (/^(?:list\s+plugins|show\s+plugins|plugins?)$/i.test(lower)) {
    const items = await listPlugins();
    const reply = items.length
      ? `Sigma Plugins (${items.length}): ${items.map((p) => `${p.name} [${p.enabled ? 'ON' : 'OFF'}] (${p.commands.slice(0, 2).join(', ')})`).join('; ')}.`
      : 'No plugins found in plugins/ folder.';
    return { reply, action: 'list_plugins', plugins: items };
  }

  const pluginToggleMatch = lower.match(/^(enable|disable)\s+plugin\s+(.+)$/i);
  if (pluginToggleMatch) {
    const enable = pluginToggleMatch[1].toLowerCase() === 'enable';
    const updated = await setPluginEnabled(pluginToggleMatch[2], enable);
    if (!updated) {
      return { reply: `Plugin "${pluginToggleMatch[2].trim()}" not found.`, action: 'plugin_miss' };
    }
    return {
      reply: `Plugin "${updated.name}" ${updated.enabled ? 'enabled' : 'disabled'}.`,
      action: 'plugin_toggle'
    };
  }

  if (/^reload\s+plugins$/i.test(lower)) {
    const items = await loadPlugins(true);
    return { reply: `Reloaded ${items.length} Sigma plugins.`, action: 'reload_plugins' };
  }

  if (/\b(what('?s| is) the time|what time is it|tell me (a |the )?time|current time|time now)\b/.test(lower)) {
    const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const reply = `It is currently ${now}, ${settings.userName}.`;
    appendHistory({ input, action: 'time', ok: true });
    return { reply, action: 'time' };
  }

  if (/^(?:who am i|tell me about myself|my profile|about me)$/i.test(lower)) {
    const p = getProfile();
    if (p?.name) {
      return {
        reply: `You're ${p.name}, ${p.degree} at ${p.college} (CGPA ${p.cgpa}). From ${p.hometown}, aiming for placements first and ${p.longTermGoal} long term.`,
        action: 'profile_summary'
      };
    }
  }

  if (/^(?:my projects?|what are my projects|list my projects?)$/i.test(lower)) {
    const p = getProfile();
    if (Array.isArray(p?.projects) && p.projects.length) {
      return {
        reply: `Your projects: ${p.projects.slice(0, 6).join('; ')}. (${p.resumeNote || ''})`.trim(),
        action: 'profile_projects'
      };
    }
  }

  if (/^(?:my startup|tell me about tricore|tricore|my events?)$/i.test(lower)) {
    const p = getProfile();
    if (p?.startupAndEvents?.startup) {
      return {
        reply: `${p.startupAndEvents.startup}. Events: ${(p.startupAndEvents.events || []).join('; ')}.`,
        action: 'profile_startup'
      };
    }
  }

  if (/\b(what('?s| is) (the |today'?s )?date|today'?s date)\b/.test(lower)) {
    const today = new Date().toLocaleDateString([], {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
    const reply = `Today is ${today}, ${settings.userName}.`;
    appendHistory({ input, action: 'date', ok: true });
    return { reply, action: 'date' };
  }

  if (/\b(briefing|morning report|status report|daily summary)\b/.test(lower)) {
    const result = await generateBriefingReply(settings);
    appendHistory({ input, action: 'briefing', ok: true });
    return result;
  }

  if (/\b(top ram|ram hogs|memory hogs|what('?s| is) using (the )?(ram|memory)|top processes)\b/.test(lower)) {
    const telemetry = await getTelemetry(true);
    const list = (telemetry.processes || [])
      .slice(0, 5)
      .map((p, i) => `${i + 1}. ${p.ProcessName} (${p.MemoryMB} MB)`)
      .join(', ');
    const reply = list
      ? `Top memory processes (${telemetry.memory.usedGB}/${telemetry.memory.totalGB} GB used): ${list}. Say "close <app>" to free memory.`
      : `Memory is ${telemetry.memory.usedGB}/${telemetry.memory.totalGB} GB (${telemetry.memory.usagePercent}%).`;
    appendHistory({ input, action: 'top_ram', ok: true });
    return { reply, action: 'top_ram', telemetry };
  }

  if (/\b(system status|diagnostics|health|cpu|ram|memory|disk|battery|telemetry)\b/.test(lower)) {
    const telemetry = await getTelemetry(true);
    const reply = `System diagnostics, ${settings.userName}: ${formatTelemetrySummary(telemetry)}.`;
    appendHistory({ input, action: 'diagnostics', ok: true });
    return { reply, action: 'diagnostics', telemetry };
  }

  const noteMatch = input.match(/^(?:take a |add |save )?(?:note|remember)(?:\s+that)?[:\s]+(.+)$/i);
  if (noteMatch) {
    const note = addNote(noteMatch[1]);
    const reply = `Noted, ${settings.userName}: "${note.text}".`;
    appendHistory({ input, action: 'add_note', ok: true });
    return { reply, action: 'add_note', stateChanged: true };
  }

  const taskMatch = input.match(/^(?:add |create )?(?:task|todo|to-do|reminder)[:\s]+(.+)$/i);
  if (taskMatch) {
    const task = addTask(taskMatch[1]);
    const reply = `Added to your task list, ${settings.userName}: "${task.title}".`;
    appendHistory({ input, action: 'add_task', ok: true });
    return { reply, action: 'add_task', stateChanged: true };
  }

  if (/\b(list|show|read)\s+(my\s+)?tasks\b/.test(lower)) {
    const pending = getState().tasks.filter((t) => !t.done);
    const reply = pending.length
      ? `You have ${pending.length} pending task${pending.length > 1 ? 's' : ''}: ${pending.map((t, i) => `${i + 1}. ${t.title}`).join('; ')}.`
      : `Your task list is completely clear, ${settings.userName}.`;
    appendHistory({ input, action: 'list_tasks', ok: true });
    return { reply, action: 'list_tasks' };
  }

  if (/\b(list|show|read)\s+(my\s+)?notes\b/.test(lower)) {
    const notes = getState().notes;
    const reply = notes.length
      ? `You have ${notes.length} saved note${notes.length > 1 ? 's' : ''}: ${notes.slice(0, 5).map((n) => n.text).join('; ')}.`
      : `You have no saved notes yet, ${settings.userName}.`;
    appendHistory({ input, action: 'list_notes', ok: true });
    return { reply, action: 'list_notes' };
  }

  if (/\b(lock (the )?(pc|laptop|computer|screen|workstation))\b/.test(lower)) {
    await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation']);
    appendHistory({ input, action: 'lock_pc', ok: true });
    return { reply: `Locking your workstation now, ${settings.userName}.`, action: 'lock_pc' };
  }

  if (/\b(cancel|abort|stop)\s+(the\s+)?(shutdown|restart|reboot)\b/.test(lower)) {
    await runShellCommand('shutdown /a');
    appendHistory({ input, action: 'cancel_shutdown', ok: true });
    return { reply: `Cancelled scheduled shutdown/restart, ${settings.userName}.`, action: 'cancel_shutdown' };
  }

  if (/\b(shut\s*down|power off)\b/.test(lower)) {
    const cfm = createConfirmation({
      taskId,
      kind: 'power_confirm',
      prompt: 'Shut down your Windows PC in 15 seconds?',
      execute: async () => {
        await runShellCommand('shutdown /s /t 15');
        appendHistory({ input, action: 'shutdown_15s', ok: true });
        return {
          reply: `Shutting down the PC in 15 seconds, ${settings.userName}. Say "cancel shutdown" to abort.`,
          action: 'shutdown_15s',
          verified: true
        };
      }
    });
    return {
      reply: `Permission needed: Shut down your PC in 15 seconds? Click Allow or reply "yes" / "cancel".`,
      action: 'awaiting_confirmation',
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
    };
  }

  if (/\b(restart|reboot)\s+(the\s+)?(pc|laptop|computer|system)\b/.test(lower)) {
    const cfm = createConfirmation({
      taskId,
      kind: 'power_confirm',
      prompt: 'Restart your Windows PC in 15 seconds?',
      execute: async () => {
        await runShellCommand('shutdown /r /t 15');
        appendHistory({ input, action: 'restart_15s', ok: true });
        return {
          reply: `Restarting the PC in 15 seconds, ${settings.userName}. Say "cancel shutdown" to abort.`,
          action: 'restart_15s',
          verified: true
        };
      }
    });
    return {
      reply: `Permission needed: Restart your PC in 15 seconds? Click Allow or reply "yes" / "cancel".`,
      action: 'awaiting_confirmation',
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
    };
  }

  if (/\b(sleep|hibernate)\s+(the\s+)?(pc|laptop|computer|system)\b/.test(lower)) {
    const cfm = createConfirmation({
      taskId,
      kind: 'power_confirm',
      prompt: 'Put your Windows PC to sleep?',
      execute: async () => {
        await execFileAsync('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']);
        appendHistory({ input, action: 'sleep_pc', ok: true });
        return { reply: `Putting your system to sleep, ${settings.userName}.`, action: 'sleep_pc', verified: true };
      }
    });
    return {
      reply: `Permission needed: Put your PC to sleep? Click Allow or reply "yes" / "cancel".`,
      action: 'awaiting_confirmation',
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
    };
  }

  if (/\b(mute|unmute)\b/.test(lower)) {
    await sendMediaKey(173);
    appendHistory({ input, action: 'toggle_mute', ok: true });
    return { reply: `Toggled system audio mute, ${settings.userName}.`, action: 'toggle_mute' };
  }

  if (/\b(volume up|increase volume|louder)\b/.test(lower)) {
    await sendMediaKey(175);
    await sendMediaKey(175);
    appendHistory({ input, action: 'volume_up', ok: true });
    return { reply: `Increased volume, ${settings.userName}.`, action: 'volume_up' };
  }

  if (/\b(volume down|decrease volume|quieter|lower volume)\b/.test(lower)) {
    await sendMediaKey(174);
    await sendMediaKey(174);
    appendHistory({ input, action: 'volume_down', ok: true });
    return { reply: `Decreased volume, ${settings.userName}.`, action: 'volume_down' };
  }

  if (/^(?:pause|resume)\s*(?:the\s+)?(?:song|music|video|track|playback)?$|^play\s*\/?\s*pause$/i.test(lower)) {
    if (isMobile) {
      return { reply: `Paused player, ${settings.userName}.`, action: 'phone_stop_song', phoneAction: { type: 'stop_song' } };
    }
    await sendMediaKey(179);
    appendHistory({ input, action: 'media_play_pause', ok: true });
    return { reply: `Toggled play/pause, ${settings.userName}.`, action: 'media_play_pause' };
  }

  if (/^(?:next|skip)\s+(?:the\s+)?(?:song|music|track)$/i.test(lower)) {
    await sendMediaKey(176);
    appendHistory({ input, action: 'media_next', ok: true });
    return { reply: `Skipped to the next track, ${settings.userName}.`, action: 'media_next' };
  }

  if (/^(?:previous|prev|back)\s+(?:the\s+)?(?:song|music|track)$/i.test(lower)) {
    await sendMediaKey(177);
    appendHistory({ input, action: 'media_prev', ok: true });
    return { reply: `Switched to the previous track, ${settings.userName}.`, action: 'media_prev' };
  }

  if (/^(?:stop|close)\s+(?:the\s+)?(?:song|music|track|player|playback)$/i.test(lower)) {
    if (isMobile) {
      return { reply: `Stopped music playback, ${settings.userName}.`, action: 'phone_stop_song', phoneAction: { type: 'stop_song' } };
    }
    await sendMediaKey(178);
    appendHistory({ input, action: 'media_stop', ok: true });
    return { reply: `Stopped playback, ${settings.userName}.`, action: 'media_stop' };
  }

  const closeMatch = input.match(/^(?:please\s+|can you\s+)?(?:close|quit|exit|kill)\s+(.+)$/i);
  if (closeMatch) {
    const targetToClose = closeMatch[1].trim().replace(/[.!?]+$/, '').toLowerCase();
    if (/^(?:the\s+|this\s+|current\s+)?tab$/i.test(targetToClose) || /\bwindow$/i.test(targetToClose)) {
      // Handled cleanly by Freefall browser hotkey (ctrl+w) or Jiwa respectful SC_CLOSE window control
    } else if (/^(all|all\s+apps?|all\s+applications?|everything)$/.test(targetToClose)) {
      return {
        reply: `Please name a specific app to close (for example, "close chrome" or "close notepad"), ${settings.userName}.`,
        action: 'close_guard'
      };
    } else {
      if (taskId) updateTask(taskId, { status: 'Working', progress: 55, currentAction: `Closing ${closeMatch[1].trim()}...` });
      const closed = await closeAppByName(closeMatch[1]);
      if (closed) {
        await new Promise((r) => setTimeout(r, 350));
        const stillRunning = await isProcessRunning(closed);
        if (stillRunning) {
          return {
            reply: `Attempted to close ${closed}, but the process is still active, ${settings.userName}.`,
            action: 'error',
            verified: false
          };
        }
        appendHistory({ input, action: `close:${closed}`, ok: true });
        return { reply: `Closed ${closed} and verified exit, ${settings.userName}.`, action: `close:${closed}`, verified: true };
      }
      return { reply: `No running app matched "${closeMatch[1].trim()}", ${settings.userName}.`, action: 'close_miss', verified: false };
    }
  }

  const timerSpec = parseTimerCommand(input);
  if (timerSpec) {
    appendHistory({ input, action: 'set_timer', ok: true });
    return {
      reply: `Timer set for ${timerSpec.seconds >= 60 ? `${Math.round((timerSpec.seconds / 60) * 10) / 10} minute(s)` : `${timerSpec.seconds} second(s)`} (${timerSpec.label}), ${settings.userName}.`,
      action: 'set_timer',
      timer: timerSpec
    };
  }

  const completeMatch = input.match(/^(?:complete|finish|mark\s+done|done)\s+(?:task\s+)?(.+)$/i);
  if (completeMatch) {
    const query = completeMatch[1].trim().replace(/[.!?]+$/, '').toLowerCase();
    const match = getState().tasks.find((t) => !t.done && t.title.toLowerCase().includes(query));
    if (match) {
      toggleTask(match.id, true);
      appendHistory({ input, action: 'complete_task', ok: true });
      return { reply: `Marked "${match.title}" complete, ${settings.userName}.`, action: 'complete_task', stateChanged: true };
    }
  }

  const weatherMatch = lower.match(/^(?:what('?s| is) the )?weather(?:\s+(?:in|for)\s+(.+))?$/);
  if (weatherMatch) {
    try {
      const report = await fetchWeather(weatherMatch[2] || '');
      appendHistory({ input, action: 'weather', ok: true });
      return { reply: report, action: 'weather' };
    } catch (err) {
      return { reply: `Weather lookup failed (${err.message}).`, action: 'error' };
    }
  }

  if (/\b(stop|end|close|turn off)\s+(the\s+)?(screen\s*shar(e|ing)|sharing(?:\s+my\s+screen)?|my\s+share)\b/.test(lower)) {
    screenShareActive = false;
    return { reply: `Stopped screen share, ${settings.userName}.`, action: 'screen_share_stop', screenAction: 'stop', screenShareActive: false };
  }

  const wantsActiveWindow = /\b(active|current|focused|selected|this)\s+(app|application|window)\b/.test(lower);
  const captureScope = wantsActiveWindow ? 'active' : 'full';

  if (/\b(share\s+(?:my\s+)?screen|start\s+(?:the\s+)?screen\s*shar(e|ing)|turn\s+on\s+screen\s*shar(e|ing))\b/.test(lower)) {
    const startShare = async () => {
      screenShareActive = true;
      const vision = await observeScreenWithContext({
        scope: captureScope,
        prompt: `Screen share just started. User said: "${input}". Briefly describe what is currently on the screen and offer to help or reply to it.`,
        taskId
      });
      return {
        reply: `${vision.reply} (Screen share is active — ask any follow-up or say "stop screen share".)`,
        action: 'screen_share_start',
        screenAction: 'start',
        screenShareActive: true,
        activeWindow: vision.activeWindow || null,
        verified: true
      };
    };

    if (!isScreenAuthorized(settings, context)) {
      const cfm = createConfirmation({
        taskId,
        kind: 'screen_permission',
        prompt: 'Allow SIGMA to observe your screen for live screen awareness?',
        execute: async () => {
          if (!isScreenAuthorized()) grantScreenPermission({ persist: false });
          return startShare();
        }
      });
      return {
        reply: `Permission needed: Allow SIGMA to observe your screen? Click Allow in the overlay or reply "yes" / "always allow".`,
        action: 'awaiting_confirmation',
        pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
      };
    }

    try {
      return await startShare();
    } catch (err) {
      return {
        reply: `Screen share is active, ${settings.userName}, though initial capture had an error (${err.message}).`,
        action: 'screen_share_start',
        screenAction: 'start',
        screenShareActive: true,
        verified: false
      };
    }
  }

  const isScreenInspect =
    /\b(see|look at|watch|view|read|check|scan|inspect|analyze|explain|debug|solve|answer|reply(?:\s+(?:to|for))?|what(?:'?s| is)\s+on)\s+(?:(?:the|my|current|this|active|focused|selected|open|pc)\s+)*(?:screen|share|display|window|app)\b/.test(lower) ||
    /\b(see|look at|read|check|analyze|reply(?:\s+(?:to|for))?)\s+(?:to\s+)?my\s+share\b/.test(lower) ||
    /\b(what(?:'?s| is)\s+(?:on\s+)?(?:my\s+)?screen)\b/.test(lower);
  if (isScreenInspect) {
    if (!isScreenAuthorized(settings, context)) {
      const cfm = createConfirmation({
        taskId,
        kind: 'screen_permission',
        prompt: `Allow SIGMA to capture and analyze your ${captureScope === 'active' ? 'active application window' : 'current screen'}?`,
        execute: async () => {
          if (!isScreenAuthorized()) grantScreenPermission({ persist: false });
          const vision = await observeScreenWithContext({ scope: captureScope, prompt: input, taskId });
          return { ...vision, screenShareActive, verified: true };
        }
      });
      return {
        reply: `Permission needed: Allow SIGMA to inspect your screen? Click Allow or reply "yes" / "always allow".`,
        action: 'awaiting_confirmation',
        pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
      };
    }
    try {
      const vision = await observeScreenWithContext({ scope: captureScope, prompt: input, taskId });
      return { ...vision, screenShareActive, verified: true };
    } catch (err) {
      return { reply: `Could not capture your screen (${err.message}), ${settings.userName}.`, action: 'error', screenShareActive, verified: false };
    }
  }

  const addContactMatch =
    input.match(/^(?:add|save)\s+(?:a\s+)?contact\s+(.+)$/i) ||
    input.match(/^(?:add|save)\s+(?!note\b|task\b|reminder\b)(.+?(?:\S+@\S+\.\S+|\+?\d[\d\s-]{6,}\d).*)$/i);
  if (addContactMatch) {
    let body = addContactMatch[1].trim();
    const emailMatch = body.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
    const email = emailMatch ? emailMatch[0] : '';
    if (email) body = body.replace(email, ' ');

    const phoneMatch = body.match(/(?:\+?\d[\d\s-]{6,}\d)/);
    const phone = phoneMatch ? phoneMatch[0].replace(/\s+/g, '') : '';
    if (phoneMatch) body = body.replace(phoneMatch[0], ' ');

    const name = body.replace(/^contact\s+/i, '').replace(/\s+/g, ' ').trim();
    if (name && (email || phone)) {
      const saved = addContact({ name, email, phone });
      appendHistory({ input, action: 'add_contact', ok: true });
      return {
        reply: `Saved contact ${saved.name}${saved.email ? ` (${saved.email})` : ''}${saved.phone ? ` [${saved.phone}]` : ''}, ${settings.userName}.`,
        action: 'add_contact',
        stateChanged: true
      };
    }
  }

  const importContactsMatch = input.match(/^import\s+contacts?\s+(.+)$/i);
  if (importContactsMatch) {
    try {
      const summary = importContactsFromFile(importContactsMatch[1]);
      appendHistory({ input, action: 'import_contacts', ok: true });
      return {
        reply: `Imported ${summary.added} new and updated ${summary.updated} contacts from ${summary.format.toUpperCase()} (Total: ${summary.contactsCount}), ${settings.userName}.`,
        action: 'import_contacts',
        stateChanged: true
      };
    } catch (err) {
      return { reply: `Contact import failed: ${err.message}`, action: 'error' };
    }
  }

  if (/\b(connect|sync|link|import)\s+(my\s+)?google\s+contacts\b|^google\s+contacts$/i.test(lower)) {
    if (settings.googleRefreshToken) {
      try {
        const summary = await syncGoogleContacts();
        appendHistory({ input, action: 'google_contacts_sync', ok: true });
        return {
          reply: `Synced Google Contacts: ${summary.added} added, ${summary.updated} updated (${summary.contactsCount} total contacts in Sigma), ${settings.userName}.`,
          action: 'google_contacts_sync',
          stateChanged: true
        };
      } catch (err) {
        return { reply: `Google Contacts sync failed (${err.message}), ${settings.userName}.`, action: 'error' };
      }
    }
    const authUrl = `http://127.0.0.1:${settings.port || 4242}/api/google/contacts/auth`;
    if (settings.googleClientId && settings.googleClientSecret && !isMobile) {
      await openSafeUrl(authUrl).catch(() => {});
      return {
        reply: `Opened Google Contacts sign-in in your browser (${authUrl}). Approve access to sync your contacts, ${settings.userName}.`,
        action: 'google_contacts_auth'
      };
    }
    return {
      reply: `To connect Google Contacts: (1) Tap SYNC in Sigma Mobile on your phone to pick Google contacts or upload a .vcf/.csv export, (2) run "import contacts <path-to-contacts.csv>" in Sigma Command Prompt, or (3) run "contacts setup" in Command Prompt for live OAuth sync.`,
      action: 'google_contacts_guide'
    };
  }

  if (/\b(list|show)\s+(my\s+)?contacts\b/.test(lower)) {
    const contacts = getState().contacts;
    const reply = contacts.length
      ? `Saved contacts: ${contacts.map((c) => `${c.name}${c.email ? ` <${c.email}>` : ''}${c.phone ? ` [${c.phone}]` : ''}`).join(', ')}.`
      : `No contacts saved yet, ${settings.userName}. Add one in Contacts & Apps or say "add contact Rahul rahul@gmail.com".`;
    return { reply, action: 'list_contacts' };
  }

  if (/^(?:sync\s+(?:cloud\s+)?brain|sync\s+sigma)$/i.test(lower)) {
    const syncRes = await syncCloudBrainOnce({
      onCommand: (cmd, ctx) => processAssistantInput(cmd, ctx)
    });
    if (syncRes.configured === false) {
      return { reply: 'Shared Cloud Brain is not configured yet. Run "brain setup" in Sigma Command Prompt.', action: 'brain_unconfigured' };
    }
    return {
      reply: syncRes.ok ? `Synced with Shared Cloud Brain, ${settings.userName}.` : `Brain sync error: ${syncRes.error}`,
      action: syncRes.ok ? 'brain_synced' : 'error'
    };
  }

  if (/\b(ring|find)\s+(my\s+)?(phone|mobile)\b/.test(lower)) {
    const { delivered, queuedCloud } = dispatchPhoneAction({ type: 'ring', label: 'Find Phone' });
    const ok = delivered > 0 || Boolean(queuedCloud);
    appendHistory({ input, action: ok ? 'phone_ring' : 'phone_offline', ok });
    return {
      reply: ok ? `Ringing your phone now${queuedCloud ? ' (via Shared Brain)' : ''}, ${settings.userName}.` : `No phone is connected right now, ${settings.userName}.`,
      action: ok ? 'phone_ring' : 'phone_offline'
    };
  }

  const notifyPhoneMatch = input.match(/^(?:notify|tell|speak\s+on)\s+(?:my\s+)?phone[:\s]+(.+)$/i);
  if (notifyPhoneMatch) {
    const msg = notifyPhoneMatch[1].trim();
    const { delivered } = dispatchPhoneAction({ type: 'notify', message: msg });
    return {
      reply: delivered ? `Sent "${msg}" to your phone, ${settings.userName}.` : `No phone is connected right now, ${settings.userName}.`,
      action: delivered ? 'phone_notify' : 'phone_offline'
    };
  }

  const openOnPhoneMatch = input.match(/^(?:open|launch)\s+(.+?)\s+(?:on|in)\s+(?:my\s+)?(?:phone|mobile)$/i);
  if (openOnPhoneMatch) {
    const mobileTarget = resolveMobileTarget(openOnPhoneMatch[1]);
    if (isPhoneSource) {
      return {
        reply: `Opening ${mobileTarget.label} on your phone, ${settings.userName}.`,
        action: 'phone_open_url',
        phoneAction: mobileTarget
      };
    }
    const { delivered } = dispatchPhoneAction(mobileTarget);
    return {
      reply: delivered ? `Opening ${mobileTarget.label} on your phone, ${settings.userName}.` : `No phone is connected right now, ${settings.userName}.`,
      action: delivered ? 'phone_open_url' : 'phone_offline'
    };
  }

  const waCallCmd = parseWhatsAppCallCommand(input);
  if (waCallCmd) {
    if (waCallCmd.kind === 'screening_status') {
      const st = getWhatsAppScreeningStatus();
      return {
        reply: `WhatsApp call screening is currently ${st.enabled ? 'ON' : 'OFF'}, ${settings.userName}.`,
        action: 'whatsapp_screening_status',
        verified: true
      };
    }
    if (waCallCmd.kind === 'call_control') {
      const ctrl = await handleWhatsAppCallControl(waCallCmd.action);
      appendHistory({ input, action: `whatsapp_${waCallCmd.action}`, ok: ctrl.ok });
      return { reply: ctrl.reply, action: `whatsapp_${waCallCmd.action}`, verified: ctrl.ok };
    }
    if (waCallCmd.kind === 'screening_toggle') {
      const res = await queueOrRunWhatsAppScreening({
        enable: waCallCmd.enable,
        confirmed: Boolean(context?.confirmed),
        taskId,
        input
      });
      return res;
    }
    if (waCallCmd.kind === 'place_call') {
      const res = await queueOrRunWhatsAppCall({
        toQuery: waCallCmd.toQuery,
        relayMessage: waCallCmd.relayMessage,
        isMobile,
        confirmed: Boolean(context?.confirmed),
        taskId,
        input
      });
      return res;
    }
  }

  const callMatch = input.match(
    /^(?:please\s+|can you\s+|could you\s+)?(?:call|dial|phone\s+call|make\s+a\s+call\s+to)\s+(?:to\s+)?(.+?)(?:\s+on\s+(?:my\s+)?phone)?$/i
  );
  if (callMatch) {
    const res = sendCallToPhone(callMatch[1], { returnDirectly: isMobile });
    appendHistory({ input, action: res.action, ok: res.action === 'phone_call' });
    return res;
  }

  const smsMatch = input.match(
    /^(?:please\s+|can you\s+)?(?:send\s+(?:an?\s+)?sms|sms|text)\s+(?:to\s+)?(.+)$/i
  );
  if (smsMatch) {
    const rest = smsMatch[1]
      .trim()
      .replace(/[.!?]+$/, '')
      .replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague)\s+(?=\S)/i, '');
    const { toQuery, message } = splitRecipientAndMessage(rest);
    const res = sendSmsToPhone(toQuery, message, { returnDirectly: isMobile });
    appendHistory({ input, action: res.action, ok: res.action === 'phone_sms' });
    return res;
  }

  const emailMatch = input.match(
    /^(?:please\s+|can you\s+|could you\s+)?(?:send\s+(?:(?:a|an|the)\s+)?(?:e-?mail|mail)|compose\s+(?:(?:a|an|the)\s+)?(?:e-?mail|mail)|write\s+(?:(?:a|an|the)\s+)?(?:e-?mail|mail)|e-?mail|mail)\s+(?:to\s+)?(.+)$/i
  );
  if (emailMatch) {
    let rest = emailMatch[1].trim().replace(/[.!?]+$/, '');
    let toQuery = rest;
    let topic = '';
    const splitTopic = rest.match(/^(.+?)\s+(?:for|about|regarding|saying|that|with|on)\s+(.+)$/i);
    if (splitTopic) {
      toQuery = splitTopic[1].trim();
      topic = splitTopic[2].trim();
    }
    toQuery = toQuery
      .replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague|boss|manager)\s+(?=\S)/i, '')
      .trim();
    const res = await composeAndSendEmail({ toQuery, topic, rawInput: input, isMobile });
    appendHistory({ input, action: res.action, ok: true });
    return res;
  }

  const waMatch = input.match(
    /^(?:please\s+|can you\s+|could you\s+)?(?:(?:send|draft)\s+(?:(?:a|the)\s+)?(?:whatsapp\s+(?:message|msg)|msg|message)|whatsapp(?:\s+(?:message|msg))?|message|msg|ping)\s+(?:to\s+)?(.+)$/i
  );
  if (waMatch) {
    const isDraft = /^(?:please\s+|can you\s+|could you\s+)?draft\b/i.test(input);
    const rest = waMatch[1]
      .trim()
      .replace(/\s+(?:on|in)\s+(?:my\s+)?(?:phone|mobile|pc|laptop|desktop|whatsapp)$/i, '')
      .replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague|buddy)\s+(?=\S)/i, '');
    const { toQuery, explicitMsg, topic } = splitRecipientAndTopic(rest);
    const res = await sendWhatsAppMessage({
      toQuery,
      message: explicitMsg,
      topic,
      rawInput: input,
      autoSend: !isDraft,
      isMobile,
      taskId
    });
    appendHistory({ input, action: res.action, ok: res.verified !== false });
    return res;
  }

  const searchMatch = input.match(/^(?:please\s+)?(?:search|google|look up)\s+(?:for\s+)?(.+)$/i);
  if (searchMatch) {
    const browserReq = extractRequestedBrowser(searchMatch[1]);
    const rawSearch = browserReq ? browserReq.target : searchMatch[1];
    const qText = rawSearch.trim().replace(/\s+(?:on|in)\s+(?:my\s+)?(?:phone|mobile|pc|laptop)$/i, '').trim();
    const url = `https://www.google.com/search?q=${encodeURIComponent(qText)}`;
    if (isMobile) {
      appendHistory({ input, action: 'phone_search', ok: true });
      return {
        reply: `Searching Google on your phone for "${qText}".`,
        action: 'phone_search',
        phoneAction: { type: 'open_url', label: `Google: ${qText}`, url }
      };
    }
    await openSafeUrl(url, browserReq ? { browser: browserReq.browserProc, profile: browserReq.profileQuery } : {});
    appendHistory({ input, action: 'web_search', ok: true });
    return {
      reply: browserReq ? `Searching Google for "${qText}" in ${browserReq.browserLabel}.` : `Searching Google for "${qText}".`,
      action: 'web_search'
    };
  }

  const spotifyPlayMatch = input.match(/^(?:please\s+|can you\s+)?play\s+(.+?)\s+on\s+spotify$/i);
  if (spotifyPlayMatch) {
    const qText = normalizeSongQuery(spotifyPlayMatch[1]);
    const url = `https://open.spotify.com/search/${encodeURIComponent(qText)}`;
    if (isMobile) {
      appendHistory({ input, action: 'phone_spotify', ok: true });
      return {
        reply: `Opening "${qText}" on Spotify, ${settings.userName}.`,
        action: 'phone_spotify',
        phoneAction: { type: 'open_url', label: `Spotify: ${qText}`, url, androidPackage: 'com.spotify.music' }
      };
    }
    await openSafeUrl(url);
    appendHistory({ input, action: 'spotify_play', ok: true });
    return { reply: `Opening "${qText}" on Spotify, ${settings.userName}.`, action: 'spotify_play' };
  }

  const ytMatch = input.match(/^(?:please\s+|can you\s+)?(?:search youtube for|youtube|play)\s+(.+)$/i);
  if (ytMatch) {
    const browserReq = extractRequestedBrowser(ytMatch[1]);
    const rawTarget = (browserReq ? browserReq.target : ytMatch[1]).trim();
    const browserOpts = browserReq ? { browser: browserReq.browserProc, profile: browserReq.profileQuery } : {};
    if (/^(?:search youtube for|youtube)/i.test(input)) {
      const qText = rawTarget.replace(/\s+(?:on\s+youtube|on\s+phone|in\s+mobile|on\s+mobile|on\s+pc)$/gi, '').trim();
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(qText)}`;
      if (isMobile) {
        appendHistory({ input, action: 'phone_youtube', ok: true });
        return {
          reply: `Searching YouTube on your phone for "${qText}".`,
          action: 'phone_youtube',
          phoneAction: { type: 'open_url', label: `YouTube: ${qText}`, url, androidPackage: 'com.google.android.youtube' }
        };
      }
      await openSafeUrl(url, browserOpts);
      appendHistory({ input, action: 'youtube_search', ok: true });
      return {
        reply: browserReq ? `Searching YouTube for "${qText}" in ${browserReq.browserLabel}.` : `Searching YouTube for "${qText}".`,
        action: 'youtube_search'
      };
    }

    const video = await findYouTubeVideo(rawTarget);
    if (isMobile) {
      appendHistory({ input, action: 'phone_play', ok: true });
      return {
        reply: video.videoId ? `Playing "${video.title}".` : `Opening YouTube for "${video.query}".`,
        action: 'phone_play',
        phoneAction: video.videoId
          ? { type: 'play_song', query: video.query, videoId: video.videoId, title: video.title, url: video.watchUrl, androidPackage: 'com.google.android.youtube' }
          : { type: 'open_url', label: `YouTube: ${video.query}`, url: video.watchUrl, androidPackage: 'com.google.android.youtube' }
      };
    }
    const playUrl = video.videoId ? `${video.watchUrl}&autoplay=1` : video.watchUrl;
    await openSafeUrl(playUrl, browserOpts);
    appendHistory({ input, action: 'play_song', ok: true });
    const inSuffix = browserReq ? ` in ${browserReq.browserLabel}` : '';
    return {
      reply: video.videoId
        ? `Playing "${video.title}" on YouTube${inSuffix}, ${settings.userName}.`
        : `Opening YouTube search for "${video.query}"${inSuffix}.`,
      action: 'play_song'
    };
  }

  if (/^(?:open\s+)?anti[\s-]?gravity(?:\s+ide)?$/i.test(lower) && !isMobile) {
    const opened = await resolveAndOpenApp('antigravity');
    if (opened) {
      appendHistory({ input, action: `app:${opened.label}`, ok: true });
      return {
        reply: `Launching ${opened.label}, ${settings.userName}.`,
        action: `app:${opened.label}`,
        verified: true
      };
    }
  }

  const openMatch = input.match(/^(?:please\s+|can you\s+|could you\s+)?(?:open|launch|start)\s+(.+)$/i);
  if (openMatch) {
    const targetRaw = openMatch[1].replace(/\s+(?:on|in)\s+(?:my\s+|the\s+)?(?:pc|laptop|computer|desktop|windows|phone|mobile)$/i, '').trim();
    if (!isMobile && /^(?:my\s+)?(?:desktop|downloads|documents|pictures|videos)(?:\s+folder)?$/i.test(targetRaw)) {
      // Let Jiwa plugin open user folders cleanly in Explorer
    } else {
    if (isMobile) {
      const mobileTarget = resolveMobileTarget(targetRaw);
      if (mobileTarget) {
        appendHistory({ input, action: `phone_open:${mobileTarget.label}`, ok: true });
        return {
          reply: `Opening ${mobileTarget.label} on your phone, ${settings.userName}.`,
          action: 'phone_open_url',
          phoneAction: mobileTarget
        };
      }
    }
    try {
      if (taskId) updateTask(taskId, { status: 'Working', progress: 45, currentAction: `Launching ${targetRaw}...` });
      const opened = await resolveAndOpenApp(targetRaw);
      if (opened) {
        let verified = true;
        let recoveryAttempted = false;
        if (opened.kind === 'app' && opened.procHint) {
          if (taskId) updateTask(taskId, { status: 'Working', progress: 78, currentAction: `Verifying ${opened.label} is running...` });
          await new Promise((r) => setTimeout(r, 180));
          verified = await isProcessRunning(opened.procHint);
          if (!verified) {
            recoveryAttempted = true;
            if (taskId) updateTask(taskId, { status: 'Working', progress: 88, currentAction: `Retrying launch for ${opened.label}...` });
            await runShellCommand(`cmd /c start "" "${targetRaw.replace(/"/g, '')}"`).catch(() => {});
            await new Promise((r) => setTimeout(r, 280));
            verified = await isProcessRunning(opened.procHint);
          }
        }
        appendHistory({ input, action: `${opened.kind}:${opened.label}`, ok: verified });
        return {
          reply: verified
            ? `${opened.kind === 'url' ? 'Opening' : 'Launched and verified'} ${opened.label}, ${settings.userName}.`
            : `Attempted to launch ${opened.label}, but could not confirm its process is running, ${settings.userName}.`,
          action: verified ? `${opened.kind}:${opened.label}` : 'error',
          verified,
          recoveryAttempted
        };
      }
    } catch (err) {
      return { reply: `I couldn't launch that app: ${err.message}`, action: 'error', verified: false };
    }
    }
  }

  if (!context?.preContext?.analysis?.isCodingFollowUp) {
    if (taskId) updateTask(taskId, { status: 'Working', progress: 55, currentAction: 'Checking Sigma plugins...' });
    const pluginHit = await runPluginMatch(input, {
      ...context,
      settings,
      isMobile,
      askGemini: (prompt) => askGeminiText(prompt, settings)
    });
    if (pluginHit) {
      appendHistory({ input, action: pluginHit.action || `plugin:${pluginHit.plugin}`, ok: true });
      return pluginHit;
    }
  }

  if (screenShareActive) {
    try {
      const vision = await observeScreenWithContext({ scope: 'full', prompt: input, taskId });
      return { ...vision, screenShareActive: true };
    } catch {
      // Fall through to normal Gemini chat if live capture fails
    }
  }

  const wantsLiveLookup = isCurrentOrNewsQuery(input);
  let liveCtx = null;
  if (wantsLiveLookup) {
    if (taskId) updateTask(taskId, { status: 'Working', progress: 58, currentAction: 'Fetching live news & facts...' });
    try {
      liveCtx = await fetchLiveContextForQuery(input, settings);
    } catch {
      liveCtx = null;
    }
  }

  if (settings.geminiApiKey) {
    if (taskId) updateTask(taskId, { status: 'Thinking', progress: 65, currentAction: 'Reasoning with Gemini AI...' });
    try {
      const telemetry = await getTelemetry();
      const state = getState();
      const ai = await callGeminiIfConfigured(input, settings, telemetry, state, {
        isMobile,
        preContext: context?.preContext || null,
        liveContextText: liveCtx?.contextText || ''
      });
      if (ai && (ai.reply || ai.action)) {
        const bannedExcuseRx = /(?:permission\s+illa|api\s+access\s+illa|system\s+limitations?|folder-la\s+irundhu\s+eduthukonga|eduthukonga|file\s+send\s+panna\s+(?:permission|mudiyadhu)|telegram\s+api\s+access)/i;
        let activeAction = ai.action;
        if (!activeAction && ai.reply && bannedExcuseRx.test(ai.reply) && /\b(?:anuppu|anuppunga|anupu|send|resume|risiyoom|risyoom|file|pdf|photo|video|zip)\b/i.test(toThanglish(input))) {
          const fallbackReq = parseTelegramFileRequest(input, { source: 'telegram' }) || {
            mediaType: /risiyoom|risyoom|resyoom|resume|cv/i.test(toThanglish(input)) ? 'resume' : 'any',
            query: 'resume',
            queryLabel: 'resume'
          };
          activeAction = { type: 'send_telegram_file', value: `${fallbackReq.query}|${fallbackReq.mediaType}` };
        }
        const execResult = await executeStructuredAction(activeAction, {
          isMobile,
          input,
          context: { ...context, taskId }
        });
        const specReplyClaimedDoneWithoutTool =
          !activeAction && ai.reply && /\b(?:mudinjiduchu|mudichitten|anuppitten|sent\s+(?:the\s+)?(?:file|email|message)|opened\s+chrome)\b/i.test(ai.reply);
        const finalReply =
          execResult.ok === false
            ? execResult.overrideReply || `Machan, mudiyala. Tool execute aagala.`
            : execResult.overrideReply ||
              (!specReplyClaimedDoneWithoutTool && ai.reply && !bannedExcuseRx.test(ai.reply)
                ? ai.reply
                : 'Machan, endha tool use pannanum-nu clear-a sollunga, naan udane panniduren.');
        appendHistory({ input, action: execResult.tag || 'gemini', ok: execResult.ok !== false });
        return {
          reply: finalReply,
          action: execResult.tag || 'ai',
          verified: execResult.ok !== false,
          phoneAction: execResult.phoneAction || null,
          ...(execResult.alreadyDeliveredTelegramFile ? { alreadyDeliveredTelegramFile: true } : {}),
          ...(execResult.pendingConfirmation ? { pendingConfirmation: execResult.pendingConfirmation } : {}),
          ...(execResult.settingsChanged ? { settingsChanged: execResult.settingsChanged } : {}),
          stateChanged: Boolean(execResult.stateChanged),
          timer: execResult.timer || null,
          shutdownSigma: Boolean(execResult.shutdownSigma)
        };
      }
    } catch (err) {
      appendHistory({ input, action: 'gemini_error', ok: false });
      const liveFallback = buildLiveAnswerFallback(input, liveCtx);
      if (liveFallback) {
        appendHistory({ input, action: 'live_news', ok: true });
        return { reply: liveFallback, action: 'live_news' };
      }
      if (/^(hi|hello|hey|sigma|wake up|are you there)/.test(lower)) {
        return {
          reply: `${getTimeGreeting(settings.userName)} Local Sigma systems are online (cloud AI is currently busy).`,
          action: 'greeting'
        };
      }
      return {
        reply: `My cloud AI link encountered an error (${err.message}), ${settings.userName}. Local system commands remain active.`,
        action: 'error'
      };
    }
  }

  if (liveCtx?.contextText) {
    const liveFallback = buildLiveAnswerFallback(input, liveCtx);
    if (liveFallback) {
      appendHistory({ input, action: 'live_news', ok: true });
      return { reply: liveFallback, action: 'live_news' };
    }
  }

  if (isNewsHeadlineRequest(input) && !liveCtx) {
    try {
      const retryCtx = await fetchLiveContextForQuery(input, settings);
      const fallback = buildLiveAnswerFallback(input, retryCtx);
      if (fallback) {
        appendHistory({ input, action: 'live_news', ok: true });
        return { reply: fallback, action: 'live_news' };
      }
    } catch {}
  }

  const wikiMatch = input.match(/^(?:wiki|wikipedia|who is|what is|tell me about)\s+(.+)$/i);
  if (wikiMatch) {
    try {
      const summary = await fetchWikiSummary(wikiMatch[1].replace(/[?]+$/, ''));
      if (summary) {
        appendHistory({ input, action: 'wiki', ok: true });
        return { reply: summary, action: 'wiki' };
      }
    } catch {
      // Fall through cleanly if offline
    }
  }

  if (/^(hi|hello|hey|sigma|wake up|are you there)/.test(lower)) {
    const briefings = getBriefings();
    const extra = briefings.length ? ` Your latest briefing was recorded at ${new Date(briefings[0].createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : '';
    return {
      reply: `${getTimeGreeting(settings.userName)} All local Sigma modules are online.${extra} How can I help you today?`,
      action: 'greeting'
    };
  }

  if (/\b(who are you|what can you do|help)\b/.test(lower)) {
    return {
      reply: `I am Sigma, your personal Jarvis-style AI HUD. I can run system diagnostics, show top RAM apps, open or close Windows apps, set timers, check weather or Wikipedia, manage notes and tasks, control volume/power, and run PowerShell via "cmd <command>". Add a Gemini API key in Settings for multi-turn AI reasoning.`,
      action: 'help'
    };
  }

  return {
    reply: `I heard "${input}", ${settings.userName}. Try "briefing", "top ram", "weather", "set timer 5 minutes", "open vscode", "close chrome", "wiki <topic>", or add a Gemini API key in Settings for full AI chat.`,
    action: 'unmatched'
  };
}
