import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, getSettings, ROOT_DIR } from './storage.js';
import { captureScreenContext } from './screen.js';
import { runFreefallInput } from './jiwa.js';
import { createConfirmation } from './task-monitor.js';

const execFileAsync = promisify(execFile);
const UIA_SCRIPT = path.join(ROOT_DIR, 'scripts', 'uia_inspector.ps1');
const UI_CACHE_FILE = path.join(DATA_DIR, 'ui_cache.json');

const MAX_STEPS = 12;
const SETTLE_WAIT_MS = 500;
const VISION_MAX_WIDTH = 960;
const CACHE_TOLERANCE_PCT = 7.5;

const DANGEROUS_TEXT_RX = /\b(?:login|sign\s*in|password|passwd|passcode|otp|one[\s-]?time[\s-]?password|verification\s+code|2fa|captcha|recaptcha|verify\s+you\s+are\s+human|pay(?:\s+now)?|payment|checkout|transfer|upi\s*pin|card\s*number|cvv|cvc|delete(?:\s+(?:account|repository|repo|forever))?|remove\s+forever|erase)\b/i;

let uiCacheMemory = null;

function loadUiCache() {
  if (uiCacheMemory) return uiCacheMemory;
  try {
    if (fs.existsSync(UI_CACHE_FILE)) {
      uiCacheMemory = JSON.parse(fs.readFileSync(UI_CACHE_FILE, 'utf8')) || {};
      return uiCacheMemory;
    }
  } catch {}
  uiCacheMemory = {};
  return uiCacheMemory;
}

function saveUiCache(cache) {
  uiCacheMemory = cache;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const entries = Object.entries(cache);
    if (entries.length > 60) {
      entries.sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0));
      uiCacheMemory = Object.fromEntries(entries.slice(0, 60));
    }
    fs.writeFileSync(UI_CACHE_FILE, JSON.stringify(uiCacheMemory, null, 2), 'utf8');
  } catch {}
}

function cacheKey(appHint = '', targetName = '') {
  return `${String(appHint || 'desktop').trim().toLowerCase()}::${String(targetName || '').trim().toLowerCase()}`;
}

export function getCachedUiElement(appHint, targetName) {
  const cache = loadUiCache();
  return cache[cacheKey(appHint, targetName)] || null;
}

export function setCachedUiElement(appHint, targetName, elem) {
  if (!targetName || !elem) return;
  const cache = loadUiCache();
  cache[cacheKey(appHint, targetName)] = {
    name: String(elem.name || targetName),
    type: String(elem.type || ''),
    x: Number(elem.x),
    y: Number(elem.y),
    xPct: Number(elem.xPct),
    yPct: Number(elem.yPct),
    updatedAt: Date.now()
  };
  saveUiCache(cache);
}

export async function inspectUiAutomation({ appHint = '', maxElements = 320 } = {}) {
  try {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', UIA_SCRIPT];
    if (appHint) args.push('-AppHint', String(appHint));
    args.push('-MaxElements', String(maxElements));
    const { stdout } = await execFileAsync('powershell.exe', args, {
      timeout: 7000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    });
    const parsed = JSON.parse(String(stdout || '').trim() || '{}');
    if (parsed && parsed.ok) return parsed;
    return { ok: false, error: parsed?.error || 'UIA unavailable', elements: [] };
  } catch (err) {
    return { ok: false, error: err.message || 'UIA failed', elements: [] };
  }
}

export function findUiaMatches(elements = [], query = '') {
  const q = String(query || '').trim().toLowerCase();
  if (!q || !Array.isArray(elements)) return [];
  const scored = [];
  for (const el of elements) {
    const name = String(el?.name || '').trim();
    const low = name.toLowerCase();
    if (!low) continue;
    let score = 0;
    if (low === q) score = 100;
    else if (low.startsWith(`${q} `) || low.startsWith(`${q},`) || low.startsWith(`${q}:`)) score = 92;
    else if (new RegExp(`\\b${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(low)) score = 84;
    else if (low.includes(q)) score = 70;
    if (!score) continue;

    // Prefer interactive element types
    const type = String(el.type || '');
    if (type === 'ListItem' || type === 'Group') score += 8;
    else if (type === 'Hyperlink' || type === 'Button' || type === 'MenuItem') score += 6;
    else if (type === 'Edit') score -= 12;

    scored.push({ ...el, _score: score });
  }
  scored.sort((a, b) => b._score - a._score || (Number(b.w || 0) * Number(b.h || 0)) - (Number(a.w || 0) * Number(a.h || 0)));
  return scored;
}

export function verifyCachedPositionInUia(uia, targetName, cached) {
  if (!cached || !uia?.elements?.length) return null;
  const matches = findUiaMatches(uia.elements, targetName);
  for (const m of matches) {
    const dx = Math.abs(Number(m.xPct) - Number(cached.xPct));
    const dy = Math.abs(Number(m.yPct) - Number(cached.yPct));
    if (dx <= CACHE_TOLERANCE_PCT && dy <= CACHE_TOLERANCE_PCT) {
      return { ...m, cacheVerified: true };
    }
  }
  return null;
}

function getWhatsAppHeaderCandidate(uia) {
  const els = uia?.elements || [];
  const wb = uia?.winBounds || { left: 0, top: 0, width: uia?.screenW || 1920, height: uia?.screenH || 1080 };
  const paneSplitX = wb.left + wb.width * 0.32;
  const headerBottomY = wb.top + Math.min(180, wb.height * 0.18);
  const ignored = /^(?:whatsapp|search|chats|calls|status|channels|communities|archived|video call|voice call|menu|close|minimize|maximize|restore|back|profile|more options|type a message)$/i;

  const headerTexts = els.filter((e) => {
    if (e.x < paneSplitX || e.y > headerBottomY) return false;
    const nm = String(e.name || '').trim();
    if (!nm || nm.length > 60 || ignored.test(nm)) return false;
    return e.type === 'Text' || e.type === 'Button' || e.type === 'Header';
  });
  // Topmost, leftmost meaningful name in conversation header
  headerTexts.sort((a, b) => a.y - b.y || a.x - b.x);
  return headerTexts[0] || null;
}

function isWhatsAppChatOpen(uia, chatName) {
  const q = String(chatName || '').trim().toLowerCase();
  if (!q) return { open: false, headerName: '' };
  const header = getWhatsAppHeaderCandidate(uia);
  const els = uia?.elements || [];
  const wb = uia?.winBounds || { left: 0, top: 0, width: uia?.screenW || 1920, height: uia?.screenH || 1080 };
  const paneSplitX = wb.left + wb.width * 0.32;
  const headerBottomY = wb.top + Math.min(185, wb.height * 0.2);
  const hasMatchInHeader = els.some((e) => {
    if (e.x < paneSplitX || e.y > headerBottomY) return false;
    const nm = String(e.name || '').trim().toLowerCase();
    return nm === q || nm.startsWith(`${q} `) || new RegExp(`\\b${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(nm);
  });
  if (hasMatchInHeader) {
    return { open: true, headerName: chatName };
  }
  const hasOtherHeader = Boolean(header && header.name && header.name.toLowerCase() !== q);
  return { open: false, wrongChat: hasOtherHeader, headerName: header?.name || '' };
}

function findWhatsAppSearchBox(uia) {
  const els = uia?.elements || [];
  const wb = uia?.winBounds || { left: 0, top: 0, width: uia?.screenW || 1920, height: uia?.screenH || 1080 };
  const leftPaneMaxX = wb.left + wb.width * 0.42;
  const topMaxY = wb.top + wb.height * 0.28;
  return (
    els.find(
      (e) =>
        e.type === 'Edit' &&
        e.x <= leftPaneMaxX &&
        e.y <= topMaxY &&
        /search|chat|filter|find/i.test(String(e.name || '') || 'search')
    ) ||
    els.find((e) => e.type === 'Edit' && e.x <= leftPaneMaxX && e.y <= topMaxY) ||
    null
  );
}

function findWhatsAppChatListMatch(uia, chatName) {
  const wb = uia?.winBounds || { left: 0, top: 0, width: uia?.screenW || 1920, height: uia?.screenH || 1080 };
  const leftPaneMaxX = wb.left + wb.width * 0.45;
  const chatTopMinY = wb.top + wb.height * 0.14;
  const sidebarEls = (uia?.elements || []).filter((e) => e.x <= leftPaneMaxX && e.y >= chatTopMinY && e.type !== 'Edit');
  return findUiaMatches(sidebarEls, chatName)[0] || null;
}

export function detectSafetyRisk({ goalText = '', step = null, uia = null } = {}) {
  const target = String(step?.target || '');
  const action = String(step?.action || '').toLowerCase();
  const text = String(step?.text || '');
  const reason = String(step?.reason || '');
  const winTitle = String(uia?.windowTitle || '');

  if (action === 'confirm') {
    return { blocked: true, reason: reason || `Confirm ${target || 'action'}` };
  }
  const combinedStep = `${action} ${target} ${text} ${reason}`;
  if (
    (action === 'click' || action === 'type' || action === 'press') &&
    DANGEROUS_TEXT_RX.test(combinedStep)
  ) {
    return {
      blocked: true,
      reason: `Safety pause (${target || action}): confirm with "yes" to proceed.`
    };
  }
  if (/login|sign\s*in|otp|password|captcha|payment|upi\s*pin|checkout|delete/i.test(`${winTitle} ${goalText}`)) {
    if (action === 'type' || (action === 'click' && /\b(?:pay|checkout|confirm\s+order|delete|erase|verify\s+human)\b/i.test(target))) {
      return { blocked: true, reason: 'Login / OTP / Captcha / Payment / Delete screen detected — confirm "yes" to proceed.' };
    }
  }
  return { blocked: false };
}

async function askVisionStepJson({ goal, history = [], uia = null, screenshot, settings }) {
  const apiKey = settings?.geminiApiKey;
  if (!apiKey) {
    throw new Error('Gemini API key missing for vision fallback');
  }
  const histTxt = history.slice(-4).map((h, i) => `Step ${i + 1}: ${h.action} (${h.target || ''}) -> ${h.note}`).join('\n');
  const uiaHints = (uia?.elements || [])
    .filter((e) => e.name)
    .slice(0, 28)
    .map((e) => `${e.type}:"${e.name}"@${e.xPct}%,${e.yPct}%`)
    .join(' | ');
  const systemText =
    'You are a precise Windows UI automation agent. Reply ONLY in valid JSON with keys: ' +
    '{"action":"click|type|press|scroll|back|wait|done|confirm","target":string,"x":number,"y":number,"text":string,"done":boolean,"reason":string}. ' +
    'Coordinate guide: x=0 is LEFT edge, x=50 is CENTER, x=100 is RIGHT edge; y=0 is TOP edge, y=50 is CENTER, y=100 is BOTTOM edge. ' +
    'Never guess placeholder (100,100) for elements inside the app window. ' +
    'If an element still needs to be clicked, set action="click" and done=false. Set action="done" ONLY when the target is ALREADY open on screen. ' +
    'If sending a message, deleting, payment, password, or OTP screen is required, set action="confirm", done=false.';

  const prompt = `Goal: ${goal}\nWindow: ${uia?.windowTitle || 'unknown'} (${uia?.procName || ''})\nUIA hints: ${uiaHints || 'none'}\nRecent steps:\n${histTxt || '(none)'}\nWhat single next action should be taken? Return strict JSON only.`;
  const models = [settings.geminiModel || 'gemini-3.1-flash-lite', 'gemini-3-flash-preview'].filter(Boolean);
  let lastErr = null;
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(9000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemText }] },
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inlineData: { mimeType: 'image/jpeg', data: screenshot.imageBase64 } }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 220,
            responseMimeType: 'application/json'
          }
        })
      });
      if (!res.ok) {
        lastErr = new Error(`Gemini HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      const raw = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}').trim();
      const parsed = JSON.parse(raw);
      return {
        action: String(parsed.action || 'wait').toLowerCase(),
        target: String(parsed.target || ''),
        x: Number.isFinite(Number(parsed.x)) ? Math.max(0, Math.min(100, Number(parsed.x))) : 50,
        y: Number.isFinite(Number(parsed.y)) ? Math.max(0, Math.min(100, Number(parsed.y))) : 50,
        text: String(parsed.text || ''),
        done: Boolean(parsed.done),
        reason: String(parsed.reason || '')
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Gemini vision call failed');
}

function pctToScreenPx(xPct, yPct, bounds) {
  const b = bounds || { left: 0, top: 0, width: 1920, height: 1080 };
  const px = Math.round(b.left + (Math.max(0, Math.min(100, Number(xPct))) / 100) * b.width);
  const py = Math.round(b.top + (Math.max(0, Math.min(100, Number(yPct))) / 100) * b.height);
  return { x: px, y: py };
}

async function executeAgentPrimitive(step, { screenBounds, appHint } = {}) {
  const act = String(step.action || '').toLowerCase();
  if (act === 'click') {
    const px = Number.isFinite(step.absX) ? step.absX : pctToScreenPx(step.x, step.y, screenBounds).x;
    const py = Number.isFinite(step.absY) ? step.absY : pctToScreenPx(step.x, step.y, screenBounds).y;
    await runFreefallInput({ action: 'click', x: px, y: py, button: 'left', count: 1 });
    return `clicked ${step.target || `${step.x}%,${step.y}%`}`;
  }
  if (act === 'type') {
    const px = Number.isFinite(step.absX) ? step.absX : Number.isFinite(step.x) ? pctToScreenPx(step.x, step.y, screenBounds).x : undefined;
    const py = Number.isFinite(step.absY) ? step.absY : Number.isFinite(step.y) ? pctToScreenPx(step.x, step.y, screenBounds).y : undefined;
    await runFreefallInput({
      action: 'paste',
      text: step.text || '',
      ...(px !== undefined && py !== undefined ? { x: px, y: py } : {}),
      replace_all: Boolean(step.replaceAll)
    });
    return `typed "${step.text}"`;
  }
  if (act === 'press') {
    await runFreefallInput({ action: 'press', chord: step.text || 'enter' });
    return `pressed ${step.text || 'enter'}`;
  }
  if (act === 'scroll') {
    await runFreefallInput({ action: 'scroll', dy: -5 });
    return 'scrolled down';
  }
  if (act === 'back') {
    const chord = /chrome|edge|brave/i.test(appHint || '') ? 'alt+left' : 'escape';
    await runFreefallInput({ action: 'press', chord });
    return `went back (${chord})`;
  }
  return act;
}

export async function runComputerUseLoop({
  goal,
  appHint = '',
  chatTarget = '',
  searchQuery = '',
  openFirstResult = false,
  confirmed = false,
  taskId = '',
  launchAppFn = null,
  openUrlFn = null
} = {}) {
  const settings = getSettings();
  const logs = [];
  const stepHistory = [];
  let lastErrorSig = '';
  let sameErrorCount = 0;
  let visionCalls = 0;
  let searchedChatText = false;

  const recordLog = (msg) => {
    logs.push(msg);
    console.log(`[SIGMA AGENT] ${msg}`);
  };

  // Step 0: Fast local app/URL launch first (no Gemini wait)
  if (searchQuery && /chrome/i.test(appHint || 'chrome') && openUrlFn) {
    const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(searchQuery)}`;
    recordLog(`fast_path -> Chrome direct search URL: ${searchUrl}`);
    await openUrlFn(searchUrl, { browser: 'chrome' });
    await new Promise((r) => setTimeout(r, openFirstResult ? 1200 : SETTLE_WAIT_MS));
    if (!openFirstResult) {
      return {
        ok: true,
        reply: `Chrome-ல "${searchQuery}" search open பண்ணிட்டேன் bro.`,
        action: 'agent_fast_chrome_search',
        steps: logs,
        verified: true
      };
    }
  } else if (appHint && launchAppFn) {
    recordLog(`fast_path -> launching ${appHint}`);
    await launchAppFn(appHint);
    await new Promise((r) => setTimeout(r, /whatsapp/i.test(appHint) ? 1400 : 700));
  }

  for (let stepNum = 1; stepNum <= MAX_STEPS; stepNum++) {
    const uia = await inspectUiAutomation({ appHint });
    const fullScreenBounds = { left: 0, top: 0, width: uia.screenW || 1920, height: uia.screenH || 1080 };
    recordLog(`step=${stepNum} uia=${uia.ok ? `${uia.elements.length} els (${uia.procName})` : uia.error}`);

    let nextStep = null;

    // 1. WhatsApp Chat Navigation via UIA + Cache + Wrong-Chat Recovery
    if (chatTarget && /whatsapp/i.test(appHint || uia.procName || uia.windowTitle || '')) {
      const chatCheck = isWhatsAppChatOpen(uia, chatTarget);
      if (chatCheck.open) {
        recordLog(`verified chat="${chatTarget}" open in header!`);
        return {
          ok: true,
          reply: `WhatsApp முன்னாடி கொண்டு வந்து "${chatTarget}" chat exact-ஆ open பண்ணிட்டேன்.`,
          action: 'agent_whatsapp_chat_open',
          target: chatTarget,
          steps: logs,
          visionCalls,
          verified: true
        };
      }

      if (chatCheck.wrongChat && stepHistory.some((h) => h.action === 'click')) {
        recordLog(`wrong chat detected ("${chatCheck.headerName}" != "${chatTarget}") -> recovering back`);
        nextStep = { action: 'back', target: chatCheck.headerName, reason: `Wrong chat "${chatCheck.headerName}", going back` };
      } else {
        // Position cache check first (MUST verify name on screen near cached pos!)
        const cached = getCachedUiElement('whatsapp', chatTarget);
        const verifiedCached = verifyCachedPositionInUia(uia, chatTarget, cached);
        const sidebarHit = verifiedCached || findWhatsAppChatListMatch(uia, chatTarget);

        if (sidebarHit) {
          setCachedUiElement('whatsapp', chatTarget, sidebarHit);
          nextStep = {
            action: 'click',
            target: sidebarHit.name || chatTarget,
            absX: sidebarHit.x,
            absY: sidebarHit.y,
            x: sidebarHit.xPct,
            y: sidebarHit.yPct,
            reason: verifiedCached ? 'Cached + UIA-verified chat position' : 'Exact UIA chat row match'
          };
        } else if (!searchedChatText) {
          const searchBox = findWhatsAppSearchBox(uia);
          if (searchBox) {
            searchedChatText = true;
            nextStep = {
              action: 'type',
              target: 'WhatsApp Search Box',
              absX: searchBox.x,
              absY: searchBox.y,
              x: searchBox.xPct,
              y: searchBox.yPct,
              text: chatTarget,
              replaceAll: true,
              reason: `Search "${chatTarget}" in WhatsApp search box`
            };
          }
        }
      }
    }

    // 2. Chrome First Search Result via UIA before Vision fallback
    if (!nextStep && openFirstResult && /chrome/i.test(appHint || uia.procName || '')) {
      const urlTitle = String(uia.windowTitle || '').toLowerCase();
      if (urlTitle && !urlTitle.includes('google search') && !urlTitle.startsWith('new tab') && searchQuery) {
        if (stepHistory.some((h) => h.action === 'click')) {
          recordLog(`Chrome navigated to result page: "${uia.windowTitle}"`);
          return {
            ok: true,
            reply: `Chrome-ல "${searchQuery}" search பண்ணி first result ("${uia.windowTitle}") open பண்ணிட்டேன்.`,
            action: 'agent_chrome_first_result',
            steps: logs,
            visionCalls,
            verified: true
          };
        }
      }

      const wb = uia.winBounds || fullScreenBounds;
      const resultLinks = (uia.elements || []).filter((e) => {
        if (e.type !== 'Hyperlink') return false;
        const nm = String(e.name || '').trim();
        if (!nm || nm.length < 4) return false;
        if (e.y < wb.top + wb.height * 0.22 || e.x > wb.left + wb.width * 0.65) return false;
        if (/^(?:images|videos|news|shopping|more|all|maps|books|flights|finance|search tools|skip to|accessibility|feedback|sign in|settings|privacy|terms|cached|similar)$/i.test(nm)) {
          return false;
        }
        return true;
      });
      if (resultLinks.length > 0) {
        const qMatches = searchQuery ? findUiaMatches(resultLinks, searchQuery) : [];
        const picked = qMatches[0] || resultLinks[0];
        nextStep = {
          action: 'click',
          target: picked.name,
          absX: picked.x,
          absY: picked.y,
          x: picked.xPct,
          y: picked.yPct,
          reason: `First Chrome Hyperlink result via UIA (${picked.name})`
        };
      }
    }

    // 3. Vision Fallback ONLY if UIA couldn't resolve next step (maxWidth 960, 1 Gemini call per step)
    if (!nextStep) {
      visionCalls += 1;
      recordLog(`vision_fallback step=${stepNum} (UIA did not match target directly)`);
      try {
        const shot = await captureScreenContext({ scope: 'full', includeOcr: false, maxWidth: VISION_MAX_WIDTH });
        const stepJson = await askVisionStepJson({ goal, history: stepHistory, uia, screenshot: shot, settings });
        recordLog(`vision_json -> ${JSON.stringify(stepJson)}`);

        if (stepJson.action === 'done') {
          if (chatTarget && /whatsapp/i.test(appHint || uia.procName || '')) {
            const verifyWa = isWhatsAppChatOpen(uia, chatTarget);
            if (!verifyWa.open) {
              recordLog(`vision claimed done but "${chatTarget}" not verified open yet -> re-evaluating`);
              await new Promise((r) => setTimeout(r, SETTLE_WAIT_MS));
              continue;
            }
          }
          return {
            ok: true,
            reply: stepJson.reason
              ? String(stepJson.reason)
              : 'கேட்ட வேலையை complete பண்ணிட்டேன்.',
            action: 'agent_vision_done',
            steps: logs,
            visionCalls,
            verified: true
          };
        }
        if (stepJson.action === 'click' && stepJson.x >= 98 && stepJson.y >= 98 && !/corner|tray/i.test(stepJson.target)) {
          recordLog('ignoring invalid (100%,100%) click guess -> retrying UIA after settle');
          sameErrorCount = lastErrorSig === 'invalid_corner_100' ? sameErrorCount + 1 : 1;
          lastErrorSig = 'invalid_corner_100';
          if (sameErrorCount >= 2) {
            return {
              ok: false,
              reply: 'Element exact position screen-la kandupudikka mudiyala bro — screen-la target theriyuthaa nu check pannunga.',
              action: 'agent_stopped_error',
              steps: logs,
              verified: false
            };
          }
          await new Promise((r) => setTimeout(r, SETTLE_WAIT_MS));
          continue;
        }
        nextStep = {
          ...stepJson,
          screenBounds: shot.captureBounds || fullScreenBounds
        };
      } catch (err) {
        const sig = `vision_err|${err.message}`;
        sameErrorCount = sig === lastErrorSig ? sameErrorCount + 1 : 1;
        lastErrorSig = sig;
        if (sameErrorCount >= 2) {
          return {
            ok: false,
            reply: `2 thadava continuous-a vision problem vandhuduchu bro (${err.message}). Enna issue-nu check pannunga.`,
            action: 'agent_stopped_error',
            steps: logs,
            verified: false
          };
        }
        await new Promise((r) => setTimeout(r, SETTLE_WAIT_MS));
        continue;
      }
    }

    // 4. Safety Gate (Send, Delete, Payment, Password, OTP)
    if (!confirmed) {
      const safety = detectSafetyRisk({ goalText: goal, step: nextStep, uia });
      if (safety.blocked) {
        const cfm = createConfirmation({
          taskId,
          kind: 'agent_safety',
          prompt: safety.reason,
          execute: async () =>
            runComputerUseLoop({
              goal,
              appHint,
              chatTarget,
              searchQuery,
              openFirstResult,
              confirmed: true,
              taskId,
              launchAppFn,
              openUrlFn
            })
        });
        return {
          ok: false,
          reply: `Confirm pannu bro: ${safety.reason} ("yes" sollunga continue panna).`,
          action: 'awaiting_confirmation',
          pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind },
          steps: logs
        };
      }
    }

    // 5. Repeat-action / Repeat-error Circuit Breaker (max 2 repeats -> stop & explain in Tanglish)
    const errSig = `${nextStep.action}|${nextStep.target}|${Math.round(Number(nextStep.x || 0))}|${Math.round(Number(nextStep.y || 0))}`;
    if (errSig === lastErrorSig) {
      sameErrorCount += 1;
    } else {
      sameErrorCount = 1;
      lastErrorSig = errSig;
    }
    if (sameErrorCount > 2) {
      return {
        ok: false,
        reply: `Same step "${nextStep.target || nextStep.action}" rendu thadava retry panni mudiyala bro — screen-la element sariya theriyala, konjam check pannunga.`,
        action: 'agent_stopped_repeat',
        steps: logs,
        verified: false
      };
    }

    // 6. Execute 1 action + 500ms settle
    try {
      const note = await executeAgentPrimitive(nextStep, {
        screenBounds: nextStep.screenBounds || fullScreenBounds,
        appHint
      });
      stepHistory.push({ action: nextStep.action, target: nextStep.target, note });
      recordLog(`executed step=${stepNum}: ${note}`);
    } catch (err) {
      stepHistory.push({ action: nextStep.action, target: nextStep.target, note: `error: ${err.message}` });
      recordLog(`exec_err step=${stepNum}: ${err.message}`);
    }

    await new Promise((r) => setTimeout(r, SETTLE_WAIT_MS));
  }

  return {
    ok: false,
    reply: `12 steps aagiduchu bro, aana "${goal}" mudiyala — screen-la enna issue irukku-nu sollunga.`,
    action: 'agent_max_steps',
    steps: logs,
    visionCalls,
    verified: false
  };
}
