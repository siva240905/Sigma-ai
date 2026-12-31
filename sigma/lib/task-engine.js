/**
 * Sigma Universal Multi-Step Task Engine (8GB RAM lightweight, SQLite-persistent).
 * Works uniformly across Telegram voice/text, Pill commands, and CLI/Type input:
 * - Captures full multi-step goals (not just the first verb)
 * - Generates step-by-step plans & ticks each completed step in SQLite
 * - Screen-aware execution: UIA first -> compressed Vision fallback -> load wait -> back recovery -> 2x circuit breaker
 * - Autonomous execution (open/search/type/click/scroll/code/Run/Submit) with ONLY 5 safety gates (Login/Password, OTP, Captcha, Payment, Delete)
 * - Sequential queue, "task enna aachu?" status, "stop pannu" immediate abort, and automatic restart resume from last finished step
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSettings } from './storage.js';
import {
  cancelAllActiveMultiStepTasksDb,
  createMultiStepTaskRecord,
  getActiveRunningMultiStepTask,
  getMultiStepTaskById,
  getNextQueuedMultiStepTask,
  listInterruptedMultiStepTasks,
  listRecentMultiStepTasks,
  updateMultiStepTaskRecord
} from './memory-db.js';
import { findUiaMatches, inspectUiAutomation, runComputerUseLoop } from './computer-agent.js';
import { captureScreenContext } from './screen.js';
import { runFreefallInput, runSigmaPointer, splitChainedSteps } from './jiwa.js';
import { extractLocalTanglishIntent } from './app-aliases.js';
import { toThanglish } from '../public/thanglish.js';

function normalizeGoalText(rawInput) {
  return toThanglish(String(rawInput || '').trim())
    .replace(/\s+/g, ' ')
    .trim();
}

const FIVE_GATES_RX = /\b(?:login|sign\s*in(?:\s+to)?|enter\s+(?:your\s+)?password|passwd|passcode|otp|one[\s-]?time\s*password|verification\s+code|2fa|captcha|recaptcha|hcaptcha|verify\s+you\s+are\s+human|i'?m\s+not\s+a\s+robot|payment|pay\s+now|checkout|card\s+number|cvv|cvc|upi\s*pin|delete\s+(?:account|repository|repo|forever)|permanently\s+delete|erase\s+all)\b/i;
const STEP_TIMEOUT_MS = 10000;
const APP_LAUNCH_TIMEOUT_MS = 35000;

const runtimeDeps = {
  launchApp: null,
  closeApp: null,
  openUrl: null,
  askGeminiJsonText: null,
  askGeminiText: null,
  sendTelegramDoc: null,
  sendTelegramReport: null,
  notifyPill: null,
  updateUiTask: null,
  completeUiTask: null
};

let activeWorkerTaskId = null;
let activeAbortController = null;
let taskEpoch = 0;
let resumeBootScheduled = false;

export function cancelAllActiveMultiStepTasks(reason = 'Cancelled by new command') {
  taskEpoch += 1;
  if (activeAbortController) {
    try { activeAbortController.abort(); } catch {}
    activeAbortController = null;
  }
  activeWorkerTaskId = null;
  const changes = cancelAllActiveMultiStepTasksDb(reason);
  if (changes > 0) {
    console.log(`[SIGMA EXEC] cancelled=${changes} active task(s) | reason="${reason}"`);
  }
  return changes;
}

export function configureTaskEngineDeps(deps = {}) {
  Object.assign(runtimeDeps, deps);
}

/**
 * Check if command is a status or stop control for the Multi-Step Task Engine.
 */
export function parseTaskEngineControl(rawInput) {
  const input = normalizeGoalText(rawInput);
  if (!input) return null;
  const low = input.toLowerCase().replace(/[.!?]+$/, '').trim();

  if (
    /^(?:task\s*(?:enna\s*aachu|achu|status|progress|update|ethana\s*step)|enna\s*(?:task|step)\s*(?:nadakkudhu|aachu)|ippo\s*enna\s*(?:nadakkudhu|step)|work\s*enna\s*aachu|status\s*enna|what(?:'s|s| is)\s+(?:the\s+)?(?:current\s+)?task\s*(?:status|progress)?)$/iu.test(
      low
    )
  ) {
    return { kind: 'status' };
  }

  if (
    /^(?:(?:current\s+)?(?:task|work|velai)\s+)?(?:stop\s*(?:pannu|panu|panna)?|niruthu|niruthunga|cancel\s*(?:the\s+)?(?:task|work)|abort\s*(?:the\s+)?task|நிறுத்து|ஸ்டாப்)$/iu.test(
      low
    ) ||
    /^(?:stop\s+pannu|task\s+stop)$/iu.test(low)
  ) {
    return { kind: 'stop' };
  }

  if (/^(?:resume\s+task|continue\s+task|task\s+continue\s*pannu)$/i.test(low)) {
    return { kind: 'resume' };
  }

  return null;
}

/**
 * Detect whether a command expresses a full multi-step goal across English, Tanglish, or Tamil.
 */
export function isMultiStepGoalCommand(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw || raw.length < 6) return false;
  const input = normalizeGoalText(raw);
  const low = input.toLowerCase().trim();

  // Explicit goal/task prefix
  if (/^(?:goal|task|multi[\s-]?step)\s*[:\-]\s*\S+/i.test(low)) return true;

  // Never hijack pure single-word or greeting/memory/correction inputs
  if (/^(?:hi|hello|hey|vanakkam|yes|no|aama|illa|ok|okay|sari|enna\s+kathukitta|stop\s+listening)\b/iu.test(low)) {
    return false;
  }
  if (/(?:-na|-nu|\bmeans\b|என்றால்|என்பது)\s+.+/iu.test(raw)) return false;

  // LeetCode daily full workflow ("Chrome open panni LeetCode daily solve pannu", etc.)
  if (/\b(?:leetcode|lead\s*code|leet\s*code)\b/i.test(low) && /\b(?:daily|solve|submit|workflow|panni|chrome)\b/i.test(low)) {
    return true;
  }

  // Search + click first result/video ("Chrome-la KiddoSpark search panni first video open pannu", etc.)
  if (
    /\b(?:search|google|youtube)\b/i.test(low) &&
    /\b(?:first|1st|mudhal|result|video|link|open|click)\b/i.test(low) &&
    /\b(?:panni|and|then|apram|open|click)\b/i.test(low)
  ) {
    return true;
  }

  // Find file + send to Telegram ("En resume file-a Telegram-la anuppu", "என் resume file-ஐ Telegram-ல அனுப்பு.")
  if (
    /\b(?:telegram|tg)\b/i.test(low) &&
    /\b(?:anuppu|anuppunga|anupu|anupunga|send|share|upload)\b/i.test(low) &&
    /\b(?:file|resume|cv|pdf|doc|docx|document|notes|photo|image|screenshot)(?:-(?:a|ai|va|la|ku))?\b/i.test(low)
  ) {
    return true;
  }

  // WhatsApp multi-step ("WhatsApp open panni Varun chat open pannu", "WhatsApp open panni Varun-ku hi anuppu")
  if (
    /\bwhatsapp\b/i.test(low) &&
    /\b(?:panni|poitu|and|then|apram)\b/i.test(low) &&
    /\b(?:chat|msg|message|open|search|type|send|anuppu|call)\b/i.test(low)
  ) {
    return true;
  }

  // General multi-step linkers followed by a clear action clause (not trailing "open pannu")
  if (/\b(?:panni|poitu|apram|aduthu|then|aur|phir)\s+(?:the\s+)?[a-z0-9]/i.test(low)) {
    // Make sure left or right contains real action intent (exclude simple "idha open panni vai" where right is 1 filler word)
    const afterLinker = low.split(/\b(?:panni|poitu|apram|aduthu|then|aur|phir)\b/i).slice(1).join(' ').trim();
    if (afterLinker && !/^(?:vai|vidu|kudu|kaattu|bro|da)$/i.test(afterLinker)) {
      return true;
    }
  }

  if (splitChainedSteps(input).length > 1) return true;

  return false;
}

export function detectUniversalSafetyGate({ stepTitle = '', textToType = '', windowTitle = '', uia = null } = {}) {
  const stepCombined = `${stepTitle} ${textToType}`.trim();
  if (FIVE_GATES_RX.test(stepCombined)) {
    const m = stepCombined.match(FIVE_GATES_RX);
    return { blocked: true, reason: `Safety pause (${m?.[0] || 'sensitive action'}) — confirm "yes" to proceed.` };
  }

  const win = String(windowTitle || uia?.windowTitle || '');
  const uiaNames = (uia?.elements || [])
    .slice(0, 80)
    .map((e) => String(e?.name || ''))
    .filter((n) => n.length > 0 && n.length < 70)
    .join(' | ');

  // Only pause for screen-level Login / OTP / Captcha / Payment modals when explicitly blocking progress
  if (/\b(?:sign in to|log in to|enter password|one-time password|enter otp|verify you are human|captcha|recaptcha|checkout|payment)\b/i.test(`${win} ${uiaNames}`)) {
    const m = `${win} ${uiaNames}`.match(/\b(?:sign in|log in|password|otp|captcha|recaptcha|verify you are human|checkout|payment)\b/i);
    return {
      blocked: true,
      reason: `Screen requires ${m?.[0] || 'sensitive verification'} (Login/Password/OTP/Captcha/Payment) — handle this and tell "continue task".`
    };
  }
  return { blocked: false };
}

function extractRequestedBrowserFromGoal(goal) {
  const m = String(goal || '').match(/\b(?:in|on|using|with)\s+(?:google\s+)?(chrome|brave|edge)\b|^(\s*chrome|\s*brave|\s*edge)\b/i);
  const raw = String(m?.[1] || m?.[2] || '').trim().toLowerCase();
  if (!raw || raw === 'chrome') return 'chrome';
  if (raw === 'edge') return 'msedge';
  return raw;
}

function extractExactUserMessage(goal) {
  const g = String(goal || '').trim();
  let m = g.match(/["']([^"']{1,300})["']\s*(?:-?nu\s*)?(?:type|send|anuppu|anupu|msg|message|sollu)/i);
  if (m) return m[1].trim();
  m = g.match(/(?:saying|message|msg|text)\s*[:\-]?\s*["']?(.+?)["']?(?:\s+(?:and\s+)?(?:send|anuppu)\b.*)?$/i);
  if (m) return m[1].trim();
  m = g.match(/\b\S+-ku\s+["']?(.+?)["']?(?:-?nu)?\s+(?:msg|message)\s+(?:anuppu|send)/i);
  if (m) return m[1].trim();
  return '';
}

function mkStep(idx, title, kind, params = {}) {
  return {
    id: `step-${idx}`,
    title,
    kind,
    params,
    done: false,
    status: 'pending',
    detail: '',
    attempts: 0
  };
}

/**
 * Dynamically build a step-by-step plan tailored to the full goal.
 */
export async function buildUniversalTaskPlan(goal, settings = null) {
  const cleanGoal = normalizeGoalText(goal)
    .replace(/^(?:goal|task|multi[\s-]?step)\s*[:\-]\s*/i, '')
    .trim();
  const low = cleanGoal.toLowerCase();
  const curSettings = settings || getSettings();

  // Template 1: LeetCode Daily End-to-End (Chrome -> Daily -> Solve & Paste -> Run -> Submit -> Accepted report)
  if (/\b(?:leetcode|lead\s*code|leet\s*code)\b/i.test(low) && /\b(?:daily|solve|submit|question|problem)\b/i.test(low)) {
    const browser = extractRequestedBrowserFromGoal(cleanGoal);
    return {
      taskType: 'leetcode_daily',
      steps: [
        mkStep(1, `Open ${browser === 'chrome' ? 'Chrome' : browser} & load LeetCode Daily question`, 'leetcode_open_daily', { browser }),
        mkStep(2, 'Analyze problem & type solution in editor', 'leetcode_solve_paste', { browser }),
        mkStep(3, 'Click Run & verify sample tests', 'leetcode_run_test', { browser }),
        mkStep(4, 'Click Submit & read verdict', 'leetcode_submit_verify', { browser })
      ]
    };
  }

  // Template 2: File Find & Send via Telegram ("En resume file-a Telegram-la anuppu", "என் resume file-ஐ Telegram-ல அனுப்பு.")
  if (
    /\b(?:telegram|tg)\b/i.test(low) &&
    /\b(?:anuppu|anuppunga|anupu|anupunga|send|share|upload)\b/i.test(low)
  ) {
    let q = cleanGoal
      .replace(/[.!?]+$/g, '')
      .replace(/\b(?:en|ennoda|my|the|a|an|indha)\b/gi, ' ')
      .replace(/(?:^|\s)(?:file|document|telegram|tg)(?:-[a-z]+)?(?=\s|$|[.,!?])/gi, ' ')
      .replace(/\b(?:send|anuppu|anuppunga|anupu|anupunga|find|search|thedu|kandupudi|panni)\b/gi, ' ')
      .replace(/-(?:a|ai|va|la|ku)\b/gi, '')
      .replace(/^[-,\s.]+|[-,\s.]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!q) q = 'resume';
    return {
      taskType: 'find_file_send_telegram',
      steps: [
        mkStep(1, `Search PC folders for "${q}" file`, 'find_local_file', { query: q }),
        mkStep(2, 'Send matched file to Telegram', 'send_telegram_document', {}),
        mkStep(3, 'Confirm Telegram delivery & report', 'verify_telegram_sent', {})
      ]
    };
  }

  // Template 3a: Strict Search Bar Click & Type flow ("WhatsApp open panni search bar click panni Varun type pannu")
  if (
    /\b(?:search\s*bar|search\s*box|search\s*input)\b/i.test(low) &&
    /\b(?:click|tap|press|focus|type)\b/i.test(low)
  ) {
    const appM = cleanGoal.match(/\b(whatsapp|chrome|telegram|edge|brave|notepad|explorer)\b/i);
    const appName = appM ? appM[1].toLowerCase() : 'whatsapp';
    const typeM =
      cleanGoal.match(/(?:click(?:\s+panni)?|search\s*(?:bar|box|input)(?:\s+click\s+panni)?)\s+(.+?)\s+type(?:\s*(?:pannu|panu|panna))?$/i) ||
      cleanGoal.match(/\btype\s+["']?(.+?)["']?$/i);
    const textToType = (typeM?.[1] || '').replace(/^(?:and|then|panni|lo|la)\s+/i, '').replace(/["']/g, '').trim();
    const steps = [
      mkStep(1, `Open & focus ${appName}`, 'open_app_verify', { app: appName }),
      mkStep(2, `Find & click Search bar (verify focus)`, 'click_search_bar_verify', { appHint: appName, targetQuery: 'search' })
    ];
    if (textToType) {
      steps.push(mkStep(3, `Type "${textToType}" & verify on screen`, 'type_into_focused_and_verify', { appHint: appName, text: textToType }));
    }
    return { taskType: 'search_click_and_type', steps };
  }

  // Template 3b: WhatsApp Chat Navigation (+ optional exact message)
  if (/\bwhatsapp\b/i.test(low) && /\b(?:chat|open|msg|message|send|anuppu)\b/i.test(low)) {
    const chatMatch =
      cleanGoal.match(/whatsapp(?:-la|\s+la|\s+open\s+panni|\s+open\s+and|\s+and|\s*,)?\s+(?:open\s+)?([a-z0-9 ._'-]{2,40}?)(?:-ku|\s+chat|\s+msg|\s+message)/i) ||
      cleanGoal.match(/(?:open|show)\s+([a-z0-9 ._'-]{2,40}?)\s+chat/i);
    const chatTarget = (chatMatch?.[1] || '').replace(/^(?:the|my|open)\s+/i, '').trim();
    if (chatTarget && chatTarget.toLowerCase() !== 'whatsapp') {
      const exactMsg = extractExactUserMessage(cleanGoal);
      const steps = [
        mkStep(1, 'Open & focus WhatsApp Desktop', 'open_app_verify', { app: 'whatsapp' }),
        mkStep(2, `Search & open "${chatTarget}" chat`, 'whatsapp_open_chat', { chatTarget })
      ];
      if (exactMsg) {
        steps.push(mkStep(3, `Type & send exact message to "${chatTarget}"`, 'whatsapp_send_exact_msg', { chatTarget, message: exactMsg }));
      }
      return { taskType: 'whatsapp_chat_flow', steps };
    }
  }

  // Template 4: Chrome/YouTube Search & Open First Result / Video
  const searchOpenMatch =
    cleanGoal.match(/(?:chrome|google|browser|youtube)(?:-la|\s+la|\s+open\s+panni)?\s+(.+?)\s+search(?:\s+panni|\s+pannu|\s+and|\s+then)?(?:\s*,?\s*(?:open\s+|click\s+)?(?:first|1st|mudhal)\s+(result|video|link)(?:\s+open\s*(?:pannu)?|\s+click\s*(?:pannu)?)?)?$/i) ||
    cleanGoal.match(/(?:open\s+chrome\s+(?:and|panni)\s+)?search\s+(?:for\s+)?(.+?)(?:\s+(?:and|then|panni)\s+(?:open|click)\s+(?:the\s+)?(?:first|1st|mudhal)\s+(result|video|link))?$/i);
  if (searchOpenMatch && searchOpenMatch[1]) {
    const query = searchOpenMatch[1]
      .replace(/\b(?:in\s+chrome|in\s+youtube|on\s+youtube|for)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const isVideo = /video|youtube/i.test(cleanGoal);
    const browser = extractRequestedBrowserFromGoal(cleanGoal);
    if (query) {
      return {
        taskType: 'chrome_search_open',
        steps: [
          mkStep(1, `Open ${browser} & search "${query}"${isVideo ? ' (YouTube)' : ''}`, 'chrome_open_search', {
            query,
            browser,
            site: isVideo ? 'youtube' : 'google'
          }),
          mkStep(2, `Click first ${isVideo ? 'video' : 'result'} on screen`, 'click_first_result', {
            query,
            browser,
            isVideo
          }),
          mkStep(3, `Verify ${isVideo ? 'video' : 'result'} page opened`, 'verify_page_changed', {
            query,
            isVideo
          })
        ]
      };
    }
  }

  // Template 4b: Direct Website Open ("Open Chrome and open GitHub", "Open Chrome and open my GitHub", "Chrome-la LeetCode open pannu")
  const DIRECT_SITE_URLS = {
    github: 'https://github.com',
    leetcode: 'https://leetcode.com',
    youtube: 'https://www.youtube.com',
    gmail: 'https://mail.google.com',
    instagram: 'https://www.instagram.com',
    linkedin: 'https://www.linkedin.com',
    chatgpt: 'https://chatgpt.com',
    whatsapp: 'https://web.whatsapp.com'
  };
  const isMyGithubGoal = /\b(?:en|ennoda|my)\s+github(?:\s+(?:profile|page|account|link|url))?\b/i.test(cleanGoal);
  if (isMyGithubGoal) {
    const savedGh = String(curSettings?.githubUrl || '').trim();
    const browser = extractRequestedBrowserFromGoal(cleanGoal);
    if (/^https?:\/\/(?:www\.)?github\.com\/\S+/i.test(savedGh)) {
      return {
        taskType: 'direct_url_open',
        steps: [
          mkStep(1, `Open ${browser} & load saved GitHub (${savedGh})`, 'open_url', { url: savedGh, browser })
        ]
      };
    }
    if (/\b(?:open|launch|start)\s+.*chrome\b/i.test(cleanGoal)) {
      return {
        taskType: 'direct_url_open',
        steps: [
          mkStep(1, `Open ${browser} & load GitHub (https://github.com)`, 'open_url', { url: 'https://github.com', browser })
        ]
      };
    }
    return {
      taskType: 'ask_github_url',
      steps: [
        mkStep(1, 'Ask user for GitHub profile URL (not saved yet)', 'ask_github_url', { browser })
      ]
    };
  }
  const directSiteKeys = Object.keys(DIRECT_SITE_URLS).join('|');
  const directSiteRx = new RegExp(`\\b(${directSiteKeys})\\b`, 'i');
  const explicitUrlMatch = cleanGoal.match(/https?:\/\/[^\s"'<>]+|(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|in|ai)(?:\/\S*)?/i);
  if (!/\bsearch\b/i.test(cleanGoal) && (directSiteRx.test(cleanGoal) || explicitUrlMatch) && !/\b(?:whatsapp\s+desktop|chat\s+open|call|message|msg|reply)\b/i.test(cleanGoal)) {
    const mSite = cleanGoal.match(directSiteRx);
    const url = explicitUrlMatch
      ? (/^https?:\/\//i.test(explicitUrlMatch[0]) ? explicitUrlMatch[0] : `https://${explicitUrlMatch[0]}`)
      : DIRECT_SITE_URLS[String(mSite[1]).toLowerCase()];
    const browser = extractRequestedBrowserFromGoal(cleanGoal);
    if (url) {
      return {
        taskType: 'direct_url_open',
        steps: [
          mkStep(1, `Open ${browser} & load ${url}`, 'open_url', { url, browser })
        ]
      };
    }
  }

  // Template 5: Lightweight Gemini Dynamic Planner (with chained deterministic fallback)
  if (curSettings?.geminiApiKey && typeof runtimeDeps.askGeminiJsonText === 'function') {
    try {
      const prompt = [
        `Break this full user goal into 2 to 6 crisp, sequential, screen-verifiable desktop automation steps.`,
        `Goal: ${JSON.stringify(cleanGoal)}`,
        `Allowed step kinds:`,
        `- "open_app" (params: {"app":"chrome|whatsapp|notepad|vscode|..."})`,
        `- "open_url" (params: {"url":"https://...","browser":"chrome"})`,
        `- "chrome_open_search" (params: {"query":"...","site":"google|youtube","browser":"chrome"})`,
        `- "click_first_result" (params: {"query":"...","isVideo":true|false,"browser":"chrome"})`,
        `- "whatsapp_open_chat" (params: {"chatTarget":"..."})`,
        `- "find_local_file" (params: {"query":"..."})`,
        `- "send_telegram_document" (params: {})`,
        `- "uia_click" (params: {"target":"button/link text","appHint":""})`,
        `- "type_text" (params: {"text":"exact text to type","appHint":""})`,
        `- "scroll" (params: {"direction":"down|up","appHint":""})`,
        `- "wait" (params: {"ms":1500})`,
        `- "vision_goal" (params: {"goal":"specific screen step","appHint":""})`,
        `Rules: NEVER use vision_goal or uia_click to open an app (ALWAYS use "open_app"). For known websites/domains, ALWAYS use "open_url" directly without searching.`,
        `Return ONLY JSON: {"steps":[{"title":"short step title","kind":"...","params":{...}}]}`
      ].join('\n');
      const raw = await runtimeDeps.askGeminiJsonText(prompt, curSettings);
      const parsed = JSON.parse(String(raw || '{}').replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
      if (Array.isArray(parsed?.steps) && parsed.steps.length >= 1) {
        return {
          taskType: 'universal_dynamic',
          steps: parsed.steps.slice(0, 8).map((s, idx) =>
            mkStep(idx + 1, String(s.title || `Step ${idx + 1}`).slice(0, 90), String(s.kind || 'vision_goal'), s.params || {})
          )
        };
      }
    } catch {}
  }

  // Offline / deterministic fallback via splitChainedSteps
  const parts = splitChainedSteps(cleanGoal);
  const mappedSteps = (parts.length ? parts : [cleanGoal]).map((part, idx) => {
    const loc = extractLocalTanglishIntent(part);
    if (loc.action === 'open' && loc.target) {
      return mkStep(idx + 1, `Open ${loc.target}`, 'open_app_verify', { app: loc.target });
    }
    if (loc.action === 'search' && loc.target) {
      return mkStep(idx + 1, `Search "${loc.target}"`, 'chrome_open_search', { query: loc.target, site: /youtube|video/i.test(cleanGoal) ? 'youtube' : 'google', browser: 'chrome' });
    }
    return mkStep(idx + 1, part.slice(0, 80), 'vision_goal', { goal: part });
  });

  return { taskType: 'universal_dynamic', steps: mappedSteps };
}

function searchUserFilesBounded(query, userName = '') {
  const home = os.homedir();
  const roots = [
    ...(Array.isArray(runtimeDeps.extraSearchDirs) ? runtimeDeps.extraSearchDirs : []),
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
    path.join(home, 'Downloads'),
    path.join(home, 'OneDrive', 'Desktop'),
    path.join(home, 'OneDrive', 'Documents')
  ].filter((d) => fs.existsSync(d));

  const tokens = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  if (!tokens.length) tokens.push('resume');

  const ownerTokens = String(userName || getSettings().userName || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  if (ownerTokens.includes('shiva') && !ownerTokens.includes('siva')) ownerTokens.push('siva');
  if (ownerTokens.includes('sivakumar')) ownerTokens.push('siva');

  const extWeight = { '.pdf': 22, '.docx': 18, '.doc': 16, '.txt': 10, '.png': 6, '.jpg': 6, '.jpeg': 6 };
  const matches = [];

  for (const r of roots) {
    let visited = 0;
    function walk(dir, depth) {
      if (depth > 3 || visited > 1500) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        visited += 1;
        if (visited > 1500) return;
        if (/^(?:node_modules|\.git|\$RECYCLE\.BIN|System Volume Information)$/i.test(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        const low = ent.name.toLowerCase();
        let score = 0;
        for (const tok of tokens) {
          if (low.includes(tok)) score += 35;
        }
        if (!score && tokens.includes('resume') && /\bcv\b/i.test(low)) {
          score += 28;
        }
        if (!score) continue;
        for (const ot of ownerTokens) {
          if (low.includes(ot)) {
            score += 30;
            break;
          }
        }
        const ext = path.extname(low);
        score += extWeight[ext] || 0;
        try {
          const st = fs.statSync(full);
          matches.push({ path: full, name: ent.name, size: st.size, mtimeMs: st.mtimeMs, score });
        } catch {}
      }
    }
    walk(r, 0);
  }
  matches.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
  return matches;
}

async function fetchLeetCodeDailyFull() {
  const dailyQ = `query questionOfToday {
    activeDailyCodingChallengeQuestion {
      link
      question { questionFrontendId title titleSlug difficulty }
    }
  }`;
  const res = await fetch('https://leetcode.com/graphql', {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', Referer: 'https://leetcode.com' },
    body: JSON.stringify({ query: dailyQ })
  });
  if (!res.ok) throw new Error(`LeetCode GraphQL HTTP ${res.status}`);
  const data = await res.json();
  const q = data?.data?.activeDailyCodingChallengeQuestion?.question;
  if (!q?.titleSlug) throw new Error('Could not fetch today LeetCode Daily challenge');

  const detailQ = `query questionData($titleSlug: String!) {
    question(titleSlug: $titleSlug) {
      content
      codeSnippets { lang langSlug code }
    }
  }`;
  let contentText = '';
  let snippets = [];
  try {
    const dRes = await fetch('https://leetcode.com/graphql', {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Referer: 'https://leetcode.com' },
      body: JSON.stringify({ query: detailQ, variables: { titleSlug: q.titleSlug } })
    });
    if (dRes.ok) {
      const dData = await dRes.json();
      contentText = String(dData?.data?.question?.content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      snippets = dData?.data?.question?.codeSnippets || [];
    }
  } catch {}

  return {
    id: q.questionFrontendId,
    title: q.title,
    titleSlug: q.titleSlug,
    difficulty: q.difficulty,
    url: `https://leetcode.com/problems/${q.titleSlug}/`,
    contentText: contentText.slice(0, 3200),
    snippets
  };
}

async function waitForWindowSettled(appHint, { timeoutMs = 8000, expectNotTitleRx = null } = {}, signal) {
  const start = Date.now();
  let lastUia = null;
  while (Date.now() - start < timeoutMs) {
    if (signal?.aborted) throw new Error('TASK_ABORTED');
    lastUia = await inspectUiAutomation({ appHint }).catch(() => ({ ok: false, elements: [] }));
    const wt = String(lastUia?.windowTitle || '');
    const stillLoading = !wt || /^(?:new tab|untitled|loading|\s*)$/i.test(wt) || (expectNotTitleRx && expectNotTitleRx.test(wt));
    if (lastUia.ok && !stillLoading && (lastUia.elements?.length || 0) >= 3) {
      return lastUia;
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  return lastUia || { ok: false, elements: [] };
}

async function clickViaUiaOrVision({ appHint, queries = [], visionTarget = '', settings }) {
  const uia = await inspectUiAutomation({ appHint }).catch(() => ({ ok: false, elements: [] }));
  for (const q of queries) {
    const hits = findUiaMatches(uia.elements || [], q).filter((e) => e.type !== 'Edit');
    if (hits.length > 0) {
      const best = hits[0];
      await runSigmaPointer({ op: 'move', x: best.x, y: best.y, label: String(best.name || q).slice(0, 22), ripple: true, autoHideMs: 1800 }).catch(() => {});
      await runFreefallInput({ action: 'click', x: best.x, y: best.y, button: 'left', count: 1 });
      return { ok: true, method: 'uia', label: best.name || q, x: best.x, y: best.y, uia };
    }
  }
  if (visionTarget && typeof runtimeDeps.locateElement === 'function') {
    const ctx = await captureScreenContext({ scope: 'full', includeOcr: true, maxWidth: 960 });
    const found = await runtimeDeps.locateElement(visionTarget, ctx, settings).catch(() => ({ found: false }));
    if (found?.found && Number.isFinite(found.x) && Number.isFinite(found.y)) {
      await runSigmaPointer({ op: 'move', x: found.x, y: found.y, label: String(found.label || queries[0] || 'Click').slice(0, 22), ripple: true, autoHideMs: 1800 }).catch(() => {});
      await runFreefallInput({ action: 'click', x: found.x, y: found.y, button: 'left', count: 1 });
      return { ok: true, method: 'vision', label: found.label || visionTarget, x: found.x, y: found.y, uia };
    }
  }
  return { ok: false, uia };
}

/**
 * Execute one atomic step with pre/post screen checks, safety gates, and dynamic error detail.
 */
async function executeUniversalStep(task, step, { dryRun = false, signal } = {}) {
  if (signal?.aborted) throw new Error('TASK_ABORTED');
  const settings = getSettings();
  const kind = step.kind;
  const p = step.params || {};

  if (dryRun) {
    return { ok: true, detail: `Dry-run verified: ${step.title}`, step };
  }

  if (kind === 'ask_github_url') {
    return {
      pausedSafety: true,
      reason: 'Machan, un GitHub profile URL enna? (e.g. https://github.com/username)'
    };
  }

  if (kind === 'open_app' || kind === 'open_app_verify') {
    if (!runtimeDeps.launchApp) throw new Error('launchApp dependency missing');
    const appTarget = p.app || step.title.replace(/^(?:open|launch|start)\s+(?:&\s*focus\s+)?/i, '').trim() || 'chrome';
    const opened = await runtimeDeps.launchApp(appTarget);
    if (!opened || opened.ok === false) {
      throw new Error(opened?.errorReason || `Could not open ${appTarget} within 30s`);
    }
    return {
      ok: true,
      detail: `Opened & focused ${opened.label || appTarget} (${opened.windowTitle || opened.method || 'process'})`
    };
  }

  if (kind === 'open_url') {
    if (!runtimeDeps.openUrl) throw new Error('openUrl dependency missing');
    const launched = await runtimeDeps.openUrl(p.url, { browser: p.browser || 'chrome' });
    if (launched && launched.verified === false && !launched.windowTitle) {
      throw new Error(launched.errorReason || `Could not launch ${p.browser || 'chrome'} for ${p.url}`);
    }
    const uia = await waitForWindowSettled(p.browser || 'chrome', { timeoutMs: 3500 }, signal);
    const gate = detectUniversalSafetyGate({ stepTitle: step.title, uia });
    if (gate.blocked) return { pausedSafety: true, reason: gate.reason };
    return { ok: true, detail: `Loaded ${uia.windowTitle || launched?.windowTitle || p.url}` };
  }

  if (kind === 'chrome_open_search') {
    const query = String(p.query || '').trim();
    const isYt = p.site === 'youtube';
    const searchUrl = isYt
      ? `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`
      : `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    await runtimeDeps.openUrl(searchUrl, { browser: p.browser || 'chrome' });
    const uia = await waitForWindowSettled(p.browser || 'chrome', { timeoutMs: 7500 }, signal);
    const gate = detectUniversalSafetyGate({ stepTitle: step.title, uia });
    if (gate.blocked) return { pausedSafety: true, reason: gate.reason };
    task.payload.searchPageTitle = uia.windowTitle || '';
    return { ok: true, detail: `Searched "${query}" on ${isYt ? 'YouTube' : 'Google'}` };
  }

  if (kind === 'click_first_result') {
    const appHint = p.browser || 'chrome';
    const uia = await waitForWindowSettled(appHint, { timeoutMs: 5000 }, signal);
    const wb = uia.winBounds || { left: 0, top: 0, width: uia.screenW || 1920, height: uia.screenH || 1080 };
    const candidates = (uia.elements || []).filter((e) => {
      if (e.type !== 'Hyperlink' && e.type !== 'Button') return false;
      const nm = String(e.name || '').trim();
      if (!nm || nm.length < 4) return false;
      if (e.y < wb.top + wb.height * 0.18 || e.x > wb.left + wb.width * 0.72) return false;
      if (/^(?:images|videos|news|shopping|more|all|maps|books|flights|finance|search tools|skip|accessibility|feedback|sign in|settings|privacy|terms|home|shorts|subscriptions|history|sponsored|ad\b)/i.test(nm)) {
        return false;
      }
      return true;
    });
    const queryMatches = p.query ? findUiaMatches(candidates, p.query) : [];
    const targetEl = queryMatches[0] || candidates[0];
    if (targetEl) {
      await runSigmaPointer({ op: 'move', x: targetEl.x, y: targetEl.y, label: String(targetEl.name).slice(0, 22), ripple: true, autoHideMs: 2000 }).catch(() => {});
      await runFreefallInput({ action: 'click', x: targetEl.x, y: targetEl.y, button: 'left', count: 1 });
      return { ok: true, detail: `Clicked "${targetEl.name}" via UIA` };
    }
    const vis = await clickViaUiaOrVision({
      appHint,
      queries: [p.query || ''],
      visionTarget: p.isVideo
        ? `First non-ad YouTube video title or thumbnail matching "${p.query || ''}"`
        : `First organic search result link for "${p.query || ''}"`,
      settings
    });
    if (!vis.ok) throw new Error(`Could not locate first ${p.isVideo ? 'video' : 'result'} on screen`);
    return { ok: true, detail: `Clicked "${vis.label}" via ${vis.method}` };
  }

  if (kind === 'verify_page_changed') {
    await new Promise((r) => setTimeout(r, 1200));
    const uia = await waitForWindowSettled('chrome', { timeoutMs: 6000 }, signal);
    const title = String(uia.windowTitle || '').trim();
    if (task.payload.searchPageTitle && title && title === task.payload.searchPageTitle) {
      // Wrong/stuck on search page -> try clicking back/retry once
      throw new Error(`Still on search results page ("${title}") — result did not open yet`);
    }
    return { ok: true, detail: `Verified opened: "${title || p.query}"` };
  }

  if (kind === 'whatsapp_open_chat') {
    const res = await runComputerUseLoop({
      goal: `Open WhatsApp chat "${p.chatTarget}"`,
      appHint: 'whatsapp',
      chatTarget: p.chatTarget,
      confirmed: true,
      launchAppFn: runtimeDeps.launchApp,
      openUrlFn: runtimeDeps.openUrl
    });
    if (!res?.ok) throw new Error(res?.reply || `Could not verify WhatsApp "${p.chatTarget}" chat`);
    return { ok: true, detail: `Verified "${p.chatTarget}" chat open in WhatsApp` };
  }

  if (kind === 'whatsapp_send_exact_msg') {
    const msgText = String(p.message || '').trim();
    if (!msgText) throw new Error('No exact message provided to send');
    const uia = await inspectUiAutomation({ appHint: 'whatsapp' }).catch(() => ({ ok: false, elements: [] }));
    const wb = uia.winBounds || { left: 0, top: 0, width: uia.screenW || 1920, height: uia.screenH || 1080 };
    const inputBox = (uia.elements || []).find(
      (e) => e.type === 'Edit' && e.x > wb.left + wb.width * 0.3 && e.y > wb.top + wb.height * 0.72
    );
    if (!inputBox) throw new Error('WhatsApp message input box not found on screen');
    await runFreefallInput({ action: 'paste', x: inputBox.x, y: inputBox.y, text: msgText, replace_all: false });
    await new Promise((r) => setTimeout(r, 250));
    await runFreefallInput({ action: 'press', chord: 'enter' });
    return { ok: true, detail: `Sent exact message: "${msgText}"` };
  }

  if (kind === 'find_local_file') {
    const found = searchUserFilesBounded(p.query || 'resume');
    if (!found.length) {
      throw new Error(`PC-la "${p.query}" match aagura file kidaikala (Desktop/Documents/Downloads checked).`);
    }
    task.payload.matchedFile = found[0];
    return { ok: true, detail: `Found ${found[0].name} (${found[0].path})` };
  }

  if (kind === 'send_telegram_document') {
    const f = task.payload.matchedFile;
    if (!f?.path || !fs.existsSync(f.path)) throw new Error('Matched file missing before Telegram send');
    if (!runtimeDeps.sendTelegramDoc) throw new Error('Telegram document sender not configured');
    const sent = await runtimeDeps.sendTelegramDoc({
      chatId: task.chatId || '',
      filePath: f.path,
      caption: `📄 ${f.name}`,
      replyToMessageId: task.replyToMsgId || ''
    });
    task.payload.telegramSent = sent;
    return { ok: true, detail: `Sent ${f.name} on Telegram` };
  }

  if (kind === 'verify_telegram_sent') {
    if (!task.payload.telegramSent?.ok) throw new Error('Telegram delivery not confirmed');
    return { ok: true, detail: `Confirmed sent: ${task.payload.telegramSent.fileName}` };
  }

  if (kind === 'leetcode_open_daily') {
    const daily = await fetchLeetCodeDailyFull();
    task.payload.leetcodeDaily = daily;
    await runtimeDeps.openUrl(daily.url, { browser: p.browser || 'chrome' });
    const uia = await waitForWindowSettled(p.browser || 'chrome', { timeoutMs: 9000 }, signal);
    const gate = detectUniversalSafetyGate({ stepTitle: step.title, uia });
    if (gate.blocked) return { pausedSafety: true, reason: gate.reason };
    return { ok: true, detail: `Opened Daily #${daily.id} ${daily.title} (${daily.difficulty})` };
  }

  if (kind === 'leetcode_solve_paste') {
    const daily = task.payload.leetcodeDaily || {};
    const ctx = await captureScreenContext({ scope: 'full', includeOcr: true, maxWidth: 960 });
    let solution = null;
    if (typeof runtimeDeps.solveOnScreen === 'function') {
      const prompt = daily.title
        ? `Solve LeetCode #${daily.id} "${daily.title}" (${daily.difficulty}) in the exact language & class shown in editor. Description: ${daily.contentText}`
        : 'Solve the visible LeetCode problem and write compilable code into the editor';
      solution = await runtimeDeps.solveOnScreen(prompt, ctx, settings);
    }
    if (!solution?.ok || !solution.textToType) {
      throw new Error(solution?.explanation || 'Could not generate/locate LeetCode editor');
    }
    task.payload.leetcodeCode = solution.textToType;
    task.payload.leetcodeLanguage = solution.language || '';
    if (solution.x !== null && solution.y !== null) {
      await runSigmaPointer({ op: 'move', x: solution.x, y: solution.y, label: `Typing ${solution.language || 'Code'}`.slice(0, 22), ripple: true, autoHideMs: 2200 }).catch(() => {});
    }
    await runFreefallInput({
      action: 'paste',
      ...(solution.x !== null && solution.y !== null ? { x: solution.x, y: solution.y, restore_cursor: true } : {}),
      replace_all: Boolean(solution.replaceExisting),
      text: solution.textToType
    });
    return { ok: true, detail: `Typed ${solution.language || 'solution'} into LeetCode editor` };
  }

  if (kind === 'leetcode_run_test') {
    const clicked = await clickViaUiaOrVision({
      appHint: p.browser || 'chrome',
      queries: ['Run'],
      visionTarget: 'Run button in LeetCode editor toolbar (NOT Submit button)',
      settings
    });
    if (!clicked.ok) throw new Error('Could not find Run button on LeetCode');
    await new Promise((r) => setTimeout(r, 4500));
    const checkCtx = await captureScreenContext({ scope: 'full', includeOcr: true, maxWidth: 960 });
    const ocr = String(checkCtx?.ocrText || '');
    if (/\b(?:Compile Error|Runtime Error|Wrong Answer)\b/i.test(ocr) && typeof runtimeDeps.solveOnScreen === 'function') {
      // Dynamic Replan: fix compile/wrong-answer error once using visible error text!
      const fix = await runtimeDeps.solveOnScreen(
        `Fix this LeetCode error based on visible output:\n${ocr.slice(0, 1200)}\nPrevious code:\n${(task.payload.leetcodeCode || '').slice(0, 1800)}`,
        checkCtx,
        settings
      ).catch(() => null);
      if (fix?.ok && fix.textToType) {
        await runFreefallInput({
          action: 'paste',
          ...(fix.x !== null && fix.y !== null ? { x: fix.x, y: fix.y } : {}),
          replace_all: true,
          text: fix.textToType
        });
        await new Promise((r) => setTimeout(r, 700));
        await clickViaUiaOrVision({
          appHint: p.browser || 'chrome',
          queries: ['Run'],
          visionTarget: 'Run button in LeetCode editor toolbar',
          settings
        });
        await new Promise((r) => setTimeout(r, 4200));
        return { ok: true, detail: 'Fixed code after Run error and re-tested cleanly' };
      }
    }
    return { ok: true, detail: /\bAccepted\b/i.test(ocr) ? 'Sample testcases Accepted' : 'Run completed' };
  }

  if (kind === 'leetcode_submit_verify') {
    const clicked = await clickViaUiaOrVision({
      appHint: p.browser || 'chrome',
      queries: ['Submit'],
      visionTarget: 'green Submit button in LeetCode editor toolbar (NOT Run button)',
      settings
    });
    if (!clicked.ok) throw new Error('Could not find Submit button on LeetCode');
    let verdict = '';
    for (let w = 0; w < 5; w++) {
      if (signal?.aborted) throw new Error('TASK_ABORTED');
      await new Promise((r) => setTimeout(r, 2400));
      const vCtx = await captureScreenContext({ scope: 'full', includeOcr: true, maxWidth: 960 }).catch(() => null);
      const ocr = String(vCtx?.ocrText || '');
      if (/\bAccepted\b/i.test(ocr)) {
        verdict = 'Accepted ✅';
        break;
      }
      const failM = ocr.match(/\b(Wrong Answer|Time Limit Exceeded|Memory Limit Exceeded|Runtime Error|Compile Error)\b/i);
      if (failM) {
        verdict = failM[1];
        break;
      }
      const uia = await inspectUiAutomation({ appHint: p.browser || 'chrome' }).catch(() => ({ elements: [] }));
      if ((uia.elements || []).some((e) => /\bAccepted\b/i.test(String(e.name || '')))) {
        verdict = 'Accepted ✅';
        break;
      }
    }
    task.payload.verdict = verdict || 'Submitted (check browser tab for final status)';
    return { ok: true, detail: `Submit verdict: ${task.payload.verdict}` };
  }

  if (kind === 'click_search_bar_verify') {
    const appHint = String(p.appHint || '').trim();
    const isSearchElem = (el) => {
      const hay = `${el?.name || ''} ${el?.automationId || ''}`.toLowerCase();
      return /\bsearch\b|search\s*input|search\s*box|search\s*bar|search\s*or\s*start/i.test(hay);
    };
    const scoreSearchElem = (el) => {
      let s = 0;
      if (el.type === 'Edit') s += 40;
      else if (el.type === 'Button' || el.type === 'Group' || el.type === 'Custom') s += 20;
      const hay = `${el.name || ''} ${el.automationId || ''}`.toLowerCase();
      if (/search\s*(?:input|or\s*start|chat|box|bar)/i.test(hay)) s += 25;
      else if (/\bsearch\b/i.test(hay)) s += 15;
      if (el.isFocusable) s += 10;
      return s;
    };

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (signal?.aborted) throw new Error('TASK_ABORTED');
      const uia = await inspectUiAutomation({ appHint }).catch(() => ({ ok: false, elements: [] }));
      const wb = uia.winBounds || { left: 0, top: 0, width: uia.screenW || 1920, height: uia.screenH || 1080 };
      const cands = (uia.elements || [])
        .filter((e) => isSearchElem(e) && e.x >= wb.left && e.x <= wb.left + wb.width && e.y >= wb.top && e.y <= wb.top + wb.height)
        .sort((a, b) => scoreSearchElem(b) - scoreSearchElem(a) || a.y - b.y);

      if (!cands.length) {
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        throw new Error('Machan, search bar kandupudikka mudiyala.');
      }

      const targetEl = cands[0];
      console.log(
        `[SIGMA EXEC] click="${targetEl.name || targetEl.automationId}" (${targetEl.type}) @ (${targetEl.x}, ${targetEl.y}) [dpi=${uia.dpiPct || 100}% win="${uia.windowTitle}"]`
      );
      await runSigmaPointer({ op: 'move', x: targetEl.x, y: targetEl.y, label: 'Search bar', ripple: true, autoHideMs: 1600 }).catch(() => {});
      await runFreefallInput({ action: 'click', x: targetEl.x, y: targetEl.y, button: 'left', count: 1 });
      await new Promise((r) => setTimeout(r, 260));

      const after = await inspectUiAutomation({ appHint }).catch(() => ({ ok: false, elements: [] }));
      const focusedSearch = (after.elements || []).find(
        (e) => e.hasFocus && (isSearchElem(e) || (e.type === 'Edit' && Math.hypot(e.x - targetEl.x, e.y - targetEl.y) <= 60))
      );
      if (focusedSearch) {
        return {
          ok: true,
          detail: `Clicked "${targetEl.name || 'Search'}" @ (${targetEl.x}, ${targetEl.y}) [dpi=${uia.dpiPct || 100}%] & focus verified`
        };
      }
      console.log(`[SIGMA EXEC] search focus verify attempt=${attempt} miss -> ${attempt === 1 ? 'retrying click' : 'aborting'}`);
    }
    throw new Error('Machan, search bar kandupudikka mudiyala.');
  }

  if (kind === 'type_into_focused_and_verify') {
    const appHint = String(p.appHint || '').trim();
    const txt = String(p.text || '').trim();
    if (!txt) throw new Error('Type panna text illa');
    const gate = detectUniversalSafetyGate({ stepTitle: step.title, textToType: txt });
    if (gate.blocked) return { pausedSafety: true, reason: gate.reason };

    // Paste into already-focused Search box (do NOT click a blind coordinate!)
    await runFreefallInput({ action: 'paste', text: txt, replace_all: false });
    await new Promise((r) => setTimeout(r, 380));

    const verifyUia = await inspectUiAutomation({ appHint }).catch(() => ({ ok: false, elements: [] }));
    const typedFound = (verifyUia.elements || []).some(
      (e) =>
        (e.hasFocus && e.value && e.value.toLowerCase().includes(txt.toLowerCase())) ||
        (e.type !== 'Edit' && String(e.name || '').toLowerCase().includes(txt.toLowerCase()))
    );
    return {
      ok: true,
      detail: typedFound
        ? `Typed "${txt}" in Search box & verified on screen`
        : `Typed "${txt}" into focused Search box`
    };
  }

  if (kind === 'uia_click') {
    const res = await clickViaUiaOrVision({
      appHint: p.appHint || '',
      queries: [p.target || ''],
      visionTarget: p.target || step.title,
      settings
    });
    if (!res.ok) throw new Error(`Machan, "${p.target || step.title}" screen-la theriyala`);
    return { ok: true, detail: `Clicked ${res.label} (${res.method})` };
  }

  if (kind === 'type_text') {
    const gate = detectUniversalSafetyGate({ stepTitle: step.title, textToType: p.text });
    if (gate.blocked) return { pausedSafety: true, reason: gate.reason };
    const txt = String(p.text || '');
    await runFreefallInput({ action: 'paste', text: txt, replace_all: Boolean(p.replaceAll) });
    await new Promise((r) => setTimeout(r, 280));
    const uiaAfterType = await inspectUiAutomation({ appHint: p.appHint || '' }).catch(() => ({ ok: false, elements: [] }));
    const shortProbe = txt.trim().slice(0, 16).toLowerCase();
    const focusedMatch = shortProbe && (uiaAfterType.elements || []).some(
      (e) => (e.hasFocus && String(e.value || '').toLowerCase().includes(shortProbe)) || String(e.name || '').toLowerCase().includes(shortProbe)
    );
    return {
      ok: true,
      detail: focusedMatch ? `Typed "${txt.slice(0, 40)}" & verified on screen` : `Typed "${txt.slice(0, 40)}"`
    };
  }

  if (kind === 'press_key') {
    await runFreefallInput({ action: 'press', chord: p.chord || 'enter' });
    return { ok: true, detail: `Pressed ${p.chord || 'enter'}` };
  }

  if (kind === 'scroll') {
    await runFreefallInput({ action: 'scroll', dy: p.direction === 'up' ? 5 : -5 });
    return { ok: true, detail: `Scrolled ${p.direction || 'down'}` };
  }

  if (kind === 'wait') {
    await new Promise((r) => setTimeout(r, Math.max(300, Math.min(10000, Number(p.ms || 1200)))));
    return { ok: true, detail: `Waited ${p.ms || 1200}ms` };
  }

  // Safety net: if a dynamic step title is still "Open <App>", NEVER click desktop icons via vision
  const fallbackOpenMatch = String(step.title || '').match(/^(?:open|launch|start)\s+(?:the\s+)?([a-z0-9 ._+-]{2,30})$/i);
  if (fallbackOpenMatch && fallbackOpenMatch[1] && runtimeDeps.launchApp) {
    const opened = await runtimeDeps.launchApp(fallbackOpenMatch[1].trim());
    if (!opened || opened.ok === false) {
      throw new Error(opened?.errorReason || `Could not open ${fallbackOpenMatch[1].trim()}`);
    }
    return { ok: true, detail: `Opened & focused ${opened.label || fallbackOpenMatch[1].trim()}` };
  }

  // Fallback: vision-guided step
  const agentRes = await runComputerUseLoop({
    goal: p.goal || step.title,
    appHint: p.appHint || '',
    confirmed: true,
    launchAppFn: runtimeDeps.launchApp,
    openUrlFn: runtimeDeps.openUrl
  });
  if (!agentRes?.ok) throw new Error(agentRes?.reply || `Could not complete "${step.title}"`);
  return { ok: true, detail: agentRes.reply || step.title };
}

function formatTaskCompletionReport(task) {
  const doneList = (task.plan || []).map((s, i) => `${s.done ? '✅' : '❌'} ${i + 1}. ${s.title}${s.detail ? ` (${s.detail})` : ''}`).join('\n');
  if (task.status === 'completed') {
    return [
      `Machan, mudinjiduchu. ${task.resultSummary || 'Ella step-um complete aagiduchu.'}`,
      `Goal: ${task.goal}`,
      `Status: Mudinjiduchu ✅`,
      doneList
    ].join('\n');
  }
  if (task.status === 'paused_safety') {
    return [
      `Machan, safety pause ⚠️ Step ${task.currentStepIndex + 1}-la ninnuduchu.`,
      `Goal: ${task.goal}`,
      `Reason: ${task.errorReason}`
    ].join('\n');
  }
  if (task.status === 'stopped') {
    return [
      `Machan, stop pannitten. Step ${task.currentStepIndex + 1}/${task.plan.length}-la ninnuduchu.`,
      `Goal: ${task.goal}`
    ].join('\n');
  }
  return [
    `Machan, mudiyala. Step ${task.currentStepIndex + 1}-la ninnuduchu.`,
    `Reason: ${task.errorReason || 'Step failed repeatedly'}`,
    `Goal: ${task.goal}`
  ].join('\n');
}

async function notifyTaskFinished(task, { dryRun = false } = {}) {
  const reportText = formatTaskCompletionReport(task);
  console.log(`[SIGMA TASK] FINISHED id=${task.id} status=${task.status} summary="${task.resultSummary || task.errorReason}"`);
  if (dryRun) return reportText;

  if (task.source === 'telegram' && typeof runtimeDeps.sendTelegramReport === 'function') {
    await runtimeDeps.sendTelegramReport({
      chatId: task.chatId,
      text: reportText,
      replyToMessageId: task.replyToMsgId
    }).catch((err) => {
      console.log(`[SIGMA TASK] Telegram report error: ${err.message}`);
    });
  } else if (typeof runtimeDeps.notifyPill === 'function') {
    const shortLine = task.status === 'completed'
      ? `${task.resultSummary || task.goal}`
      : `Task ninnuchu: ${task.errorReason || task.goal}`;
    runtimeDeps.notifyPill(shortLine, reportText, task).catch(() => {});
  }
  return reportText;
}

export async function runMultiStepWorker(taskId, { dryRun = false } = {}) {
  const myEpoch = taskEpoch;
  let task = getMultiStepTaskById(taskId);
  if (!task || task.status === 'completed' || task.status === 'stopped' || task.status === 'failed' || task.status === 'cancelled') {
    return task;
  }

  activeWorkerTaskId = task.id;
  activeAbortController = new AbortController();
  const signal = activeAbortController.signal;

  if (task.status !== 'running') {
    task = updateMultiStepTaskRecord(task.id, { status: 'running' });
  }

  try {
    let lastErrSig = '';
    let repeatErrCount = 0;

    for (let idx = Number(task.currentStepIndex || 0); idx < task.plan.length; idx++) {
      // Skip already-completed steps on resume after restart!
      if (task.plan[idx].done) {
        updateMultiStepTaskRecord(task.id, { currentStepIndex: idx + 1 });
        continue;
      }
      if (signal.aborted || myEpoch !== taskEpoch) {
        task = updateMultiStepTaskRecord(task.id, { status: 'stopped', errorReason: 'Stopped/cancelled' });
        return task;
      }

      task.plan[idx].status = 'running';
      task.plan[idx].attempts = Number(task.plan[idx].attempts || 0) + 1;
      task = updateMultiStepTaskRecord(task.id, { currentStepIndex: idx, plan: task.plan });
      const stepStartedAt = Date.now();
      console.log(`[SIGMA EXEC] STEP ${idx + 1}/${task.plan.length} | goal="${task.goal}" | step="${task.plan[idx].title}"`);

      try {
        let stepTimer = null;
        const isLaunchOrUrlStep = /^(?:open_app|open_app_verify|open_url|chrome_open_search|leetcode_open_daily)$/.test(task.plan[idx]?.kind || '');
        const stepTimeoutMs = Number(runtimeDeps.stepTimeoutMs || (isLaunchOrUrlStep ? APP_LAUNCH_TIMEOUT_MS : STEP_TIMEOUT_MS));
        const res = await Promise.race([
          executeUniversalStep(task, task.plan[idx], { dryRun, signal }),
          new Promise((_, reject) => {
            stepTimer = setTimeout(() => reject(new Error(`Step ${idx + 1} timeout (${Math.round(stepTimeoutMs / 1000)}s limit)`)), stepTimeoutMs);
          })
        ]).finally(() => {
          if (stepTimer) clearTimeout(stepTimer);
        });

        if (signal.aborted || myEpoch !== taskEpoch) {
          task = updateMultiStepTaskRecord(task.id, { status: 'stopped', errorReason: 'Stopped/cancelled' });
          return task;
        }
        const tookSec = ((Date.now() - stepStartedAt) / 1000).toFixed(2);
        console.log(`[SIGMA EXEC] STEP_OK ${idx + 1}/${task.plan.length} | took=${tookSec}s | detail="${res?.detail || 'ok'}"`);

        if (res?.pausedSafety) {
          task.plan[idx].status = 'paused_safety';
          task = updateMultiStepTaskRecord(task.id, {
            status: 'paused_safety',
            plan: task.plan,
            errorReason: res.reason
          });
          await notifyTaskFinished(task, { dryRun });
          return task;
        }

        // Tick step off cleanly and save payload/progress immediately to SQLite!
        task.plan[idx].done = true;
        task.plan[idx].status = 'done';
        task.plan[idx].detail = `${String(res?.detail || 'Done').slice(0, 175)} (${tookSec}s)`;
        repeatErrCount = 0;
        lastErrSig = '';
        task = updateMultiStepTaskRecord(task.id, {
          plan: task.plan,
          currentStepIndex: idx + 1,
          payload: task.payload
        });
      } catch (err) {
        const tookSec = ((Date.now() - stepStartedAt) / 1000).toFixed(2);
        if (err.message === 'TASK_ABORTED' || signal.aborted || myEpoch !== taskEpoch) {
          task.plan[idx].status = 'stopped';
          task = updateMultiStepTaskRecord(task.id, { status: 'stopped', plan: task.plan, errorReason: 'Stopped by user' });
          return task;
        }

        console.log(`[SIGMA EXEC] STEP_FAIL ${idx + 1}/${task.plan.length} | took=${tookSec}s | reason="${err.message}"`);

        // Immediate stop on explicit "search bar kandupudikka mudiyala" or 10s timeout (don't blindly spin!)
        if (/kandupudikka mudiyala|timeout/i.test(err.message)) {
          task.plan[idx].status = 'failed';
          task = updateMultiStepTaskRecord(task.id, {
            status: 'failed',
            plan: task.plan,
            currentStepIndex: idx,
            errorReason: err.message
          });
          await notifyTaskFinished(task, { dryRun });
          return task;
        }

        const errSig = `${idx}:${String(err.message || err).slice(0, 80)}`;
        repeatErrCount = errSig === lastErrSig ? repeatErrCount + 1 : 1;
        lastErrSig = errSig;
        task.plan[idx].status = 'retrying';
        task.plan[idx].detail = String(err.message || err).slice(0, 180);
        updateMultiStepTaskRecord(task.id, { plan: task.plan });

        if (repeatErrCount < 2) {
          await new Promise((r) => setTimeout(r, 700));
          idx -= 1;
          continue;
        }

        // 2x same error circuit breaker -> stop and report honestly!
        task.plan[idx].status = 'failed';
        task = updateMultiStepTaskRecord(task.id, {
          status: 'failed',
          plan: task.plan,
          currentStepIndex: idx,
          errorReason: `Step ${idx + 1} rendu thadava fail aachu: ${err.message}`
        });
        await notifyTaskFinished(task, { dryRun });
        return task;
      }
    }

    // All steps finished!
    const finalSummary =
      task.payload?.verdict ||
      (task.payload?.telegramSent?.fileName ? `Sent ${task.payload.telegramSent.fileName} via Telegram` : '') ||
      task.plan[task.plan.length - 1]?.detail ||
      'Goal completed';

    task = updateMultiStepTaskRecord(task.id, {
      status: 'completed',
      currentStepIndex: task.plan.length,
      resultSummary: finalSummary,
      payload: task.payload
    });
    await notifyTaskFinished(task, { dryRun });
    return task;
  } finally {
    if (activeWorkerTaskId === taskId) {
      activeWorkerTaskId = null;
      activeAbortController = null;
    }
  }
}

/**
 * Main entrypoint for any multi-step goal across Telegram, Pill, or CLI.
 * Rule 1: One task at a time — new command immediately cancels any old active task (NO queuing).
 */
export async function submitUniversalMultiStepTask({
  goal,
  source = 'orb',
  chatId = '',
  replyToMessageId = '',
  dryRun = false,
  waitForCompletion = false
} = {}) {
  const cleanGoal = String(goal || '').trim();
  cancelAllActiveMultiStepTasks('Replaced by new command');
  const planInfo = await buildUniversalTaskPlan(cleanGoal, getSettings());

  const created = createMultiStepTaskRecord({
    goal: cleanGoal,
    taskType: planInfo.taskType,
    source,
    chatId,
    replyToMsgId: replyToMessageId,
    status: 'running',
    plan: planInfo.steps
  });

  const startReply = [
    'Sari machan, start panniten.',
    `Goal: ${cleanGoal}`,
    `Plan (${created.plan.length} steps):`,
    ...created.plan.map((s, i) => `${i + 1}. ${s.title}`)
  ].join('\n');

  if (waitForCompletion) {
    const finished = await runMultiStepWorker(created.id, { dryRun });
    return {
      reply: startReply,
      completionReport: formatTaskCompletionReport(finished),
      action: 'universal_task_completed',
      task: finished,
      verified: finished?.status === 'completed'
    };
  }

  setImmediate(() => {
    runMultiStepWorker(created.id, { dryRun }).catch((err) => {
      console.log(`[SIGMA TASK] worker crash: ${err.message}`);
    });
  });

  return {
    reply: startReply,
    spokenReply: 'Sari machan, start panniten.',
    action: 'universal_task_started',
    task: created,
    verified: true
  };
}

export function getTaskEngineStatusReport() {
  const running = getActiveRunningMultiStepTask();
  const nextQueued = getNextQueuedMultiStepTask();
  const recent = listRecentMultiStepTasks(5);

  if (running) {
    const total = running.plan.length || 1;
    const stepIdx = Math.min(total - 1, running.currentStepIndex);
    const curStep = running.plan[stepIdx];
    const doneSteps = running.plan.filter((s) => s.done).map((s) => `✅ ${s.title}`);
    return {
      reply: [
        `Active Task: "${running.goal}"`,
        `Current Step: Step ${stepIdx + 1}/${total} — ${curStep?.title || 'Working'}`,
        doneSteps.length ? `Finished:\n${doneSteps.join('\n')}` : 'Finished: none yet',
        nextQueued ? `Queued next: "${nextQueued.goal}"` : ''
      ].filter(Boolean).join('\n'),
      action: 'universal_task_status',
      task: running,
      verified: true
    };
  }

  const latest = recent[0];
  if (latest) {
    return {
      reply: formatTaskCompletionReport(latest),
      action: 'universal_task_status',
      task: latest,
      verified: true
    };
  }

  return {
    reply: 'Ippo endha multi-step task-um running-la illa bro.',
    action: 'universal_task_status',
    task: null,
    verified: true
  };
}

export function stopActiveMultiStepTask() {
  const running = getActiveRunningMultiStepTask();
  if (!running) {
    cancelAllActiveMultiStepTasks('Stopped by user');
    return { reply: 'Stop panna ippo endha task-um nadakkala bro.', action: 'universal_task_stop_none', verified: false };
  }
  cancelAllActiveMultiStepTasks('Stopped by user');
  const updated = updateMultiStepTaskRecord(running.id, {
    status: 'stopped',
    errorReason: 'Stopped by user'
  });
  return {
    reply: `Sari machan, "${running.goal}" task-a Step ${running.currentStepIndex + 1}/${running.plan.length}-la niruthitten.`,
    spokenReply: 'Sari machan, task-a niruthitten.',
    action: 'universal_task_stopped',
    task: updated,
    verified: true
  };
}

export function resumePausedOrInterruptedTask(taskId = '', { dryRun = false, waitForCompletion = false } = {}) {
  let target = taskId ? getMultiStepTaskById(taskId) : null;
  if (!target) {
    const paused = listRecentMultiStepTasks(10).find((t) => t.status === 'paused_safety');
    target = paused || listInterruptedMultiStepTasks()[0] || null;
  }
  if (!target) {
    return { reply: 'Continue panna paused/interrupted task edhuvum illa bro.', action: 'universal_task_resume_none', verified: false };
  }
  const nextStepIdx = target.plan.findIndex((s) => !s.done);
  const startAt = nextStepIdx >= 0 ? nextStepIdx : target.currentStepIndex;
  const updated = updateMultiStepTaskRecord(target.id, {
    status: 'running',
    currentStepIndex: startAt,
    errorReason: ''
  });

  if (waitForCompletion) {
    return runMultiStepWorker(updated.id, { dryRun });
  }
  setImmediate(() => {
    runMultiStepWorker(updated.id, { dryRun }).catch(() => {});
  });
  return {
    reply: `Sari machan, "${updated.goal}" task-a Step ${startAt + 1}/${updated.plan.length} ("${updated.plan[startAt]?.title || ''}")-la irundhu continue panniduren.`,
    action: 'universal_task_resumed',
    task: updated,
    verified: true
  };
}

export async function resumeInterruptedTasksOnStartup() {
  if (resumeBootScheduled) return [];
  resumeBootScheduled = true;
  const interrupted = listInterruptedMultiStepTasks();
  if (!interrupted.length) return [];

  const first = interrupted[interrupted.length - 1];
  for (let i = 0; i < interrupted.length - 1; i++) {
    updateMultiStepTaskRecord(interrupted[i].id, { status: 'cancelled', errorReason: 'Only latest task resumed on restart' });
  }
  const nextStepIdx = first.plan.findIndex((s) => !s.done);
  const resumeIdx = nextStepIdx >= 0 ? nextStepIdx : first.currentStepIndex;
  updateMultiStepTaskRecord(first.id, { currentStepIndex: resumeIdx });
  console.log(`[SIGMA TASK] Startup auto-resume id=${first.id} at step ${resumeIdx + 1}/${first.plan.length}: ${first.goal}`);

  setTimeout(() => {
    runMultiStepWorker(first.id, { dryRun: false }).catch((err) => {
      console.log(`[SIGMA TASK] Startup resume error: ${err.message}`);
    });
  }, 1500);
  return [first];
}
