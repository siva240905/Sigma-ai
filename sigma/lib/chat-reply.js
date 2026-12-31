/**
 * Sigma Universal Screen-Driven Chat Reply Engine (Lightweight 8GB RAM).
 * Works uniformly across WhatsApp, Instagram, Telegram, Messenger, Gmail, or active foreground chat:
 * 1. Opens/focuses app (or uses open foreground chat if no app named)
 * 2. Finds exact person via chat list / Search (never guesses; asks if >=2 people match)
 * 3. Verifies opened chat header (backs out & retries if wrong chat)
 * 4. Reads last 4-5 messages via UIA + compressed Vision (maxWidth 960), crafts short reply in user's style & conversation language
 * 5. Pauses on Login/Password screens or Date/Time/Money/Promise commitments before sending
 * 6. Types in message box, clicks Send / Enter, verifies reply appeared in chat, and reports
 */
import { getProfile, getSettings } from './storage.js';
import { captureScreenContext } from './screen.js';
import { findUiaMatches, inspectUiAutomation } from './computer-agent.js';
import { runFreefallInput, runSigmaPointer } from './jiwa.js';
import { createConfirmation } from './task-monitor.js';
import { toThanglish } from '../public/thanglish.js';

const APP_TARGETS = {
  whatsapp: { key: 'whatsapp', label: 'WhatsApp', launchKey: 'whatsapp', url: 'https://web.whatsapp.com', procHint: 'whatsapp' },
  instagram: { key: 'instagram', label: 'Instagram', launchKey: '', url: 'https://www.instagram.com/direct/inbox/', procHint: 'chrome' },
  telegram: { key: 'telegram', label: 'Telegram', launchKey: 'telegram', url: 'https://web.telegram.org', procHint: 'telegram' },
  messenger: { key: 'messenger', label: 'Messenger', launchKey: '', url: 'https://www.messenger.com', procHint: 'chrome' },
  gmail: { key: 'gmail', label: 'Gmail', launchKey: '', url: 'https://mail.google.com', procHint: 'chrome' },
  discord: { key: 'discord', label: 'Discord', launchKey: 'discord', url: 'https://discord.com/app', procHint: 'discord' },
  slack: { key: 'slack', label: 'Slack', launchKey: 'slack', url: 'https://app.slack.com', procHint: 'slack' },
  linkedin: { key: 'linkedin', label: 'LinkedIn', launchKey: '', url: 'https://www.linkedin.com/messaging/', procHint: 'chrome' }
};

const DATE_RX = /\b(?:today|tomorrow|yesterday|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|inaiku|iniku|innaiku|naalaikku|nalaiku|nalaikki|naalaki|next\s+(?:week|month|weekend)|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/i;
const TIME_RX = /\b(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)|o'?clock|mani|kaalaila|saayangalam|rathiri|morning|afternoon|evening|night|noon)\b|\b\d{1,2}\s*hrs?\b/i;
const MONEY_RX = /(?:₹|\$)\s*\d+|\b(?:\d+(?:,\d+)*\s*(?:rs|rupees|inr|usd|bucks|k|lakh|lakhs|crore|paisa)|rs\.?\s*\d+|money|cash|amount|salary|pay(?:\s*pannu|\s*panna)?|payment|gpay|phonepe|paytm|upi|bank\s*transfer)\b/i;
const PROMISE_RX = /\b(?:i\s+promise|promise|definitely|for\s+sure|assured|guarantee|kandippa|nichayama|pakka|sathiyama|word\s+tharen|i'?ll\s+(?:definitely\s+)?(?:come|send|pay|give|bring|meet|call|finish|complete|do)|(?:naan|nan)\s+(?:varen|tharen|kudukkuren|panniduren|mudichiduren))\b/i;

const PRONOUN_TARGET_RX = /^(?:avan|aval|avar|avanga|avangalukku|avarukku|avanukku|avalukku|that|this|last|latest|recent|unread|top|current|dm|chat|msg|message|mail|someone|him|her|them|bro|macha|machan)$/i;
const pendingDisambiguations = new Map(); // chatKey -> { parsed, candidates, appMeta, expiresAt }

const deps = {
  launchApp: null,
  openUrl: null,
  askGeminiVisionJson: null,
  findContacts: null
};

export function configureChatReplyDeps(patch = {}) {
  Object.assign(deps, patch);
}

export function clearPendingChatReplyState(chatKey = '') {
  if (!chatKey) {
    pendingDisambiguations.clear();
    return;
  }
  pendingDisambiguations.delete(String(chatKey));
}

export function hasSensitiveCommitmentContent(text) {
  const s = toThanglish(String(text || '')).replace(/\s+/g, ' ').trim();
  const reasons = [];
  if (DATE_RX.test(s)) reasons.push('date');
  if (TIME_RX.test(s)) reasons.push('time');
  if (MONEY_RX.test(s)) reasons.push('money');
  if (PROMISE_RX.test(s)) reasons.push('promise');
  return { flagged: reasons.length > 0, reasons };
}

function detectAppFromText(low) {
  if (/\b(?:whatsapp|whats\s*app|wa)\b/i.test(low)) return APP_TARGETS.whatsapp;
  if (/\b(?:instagram|insta)\b/i.test(low)) return APP_TARGETS.instagram;
  if (/\b(?:telegram|teligiram\w*|tg)\b/i.test(low)) return APP_TARGETS.telegram;
  if (/\b(?:messenger|fb\s*messenger)\b/i.test(low)) return APP_TARGETS.messenger;
  if (/\b(?:gmail|g-?mail)\b/i.test(low)) return APP_TARGETS.gmail;
  if (/\bdiscord\b/i.test(low)) return APP_TARGETS.discord;
  if (/\bslack\b/i.test(low)) return APP_TARGETS.slack;
  if (/\blinkedin\b/i.test(low)) return APP_TARGETS.linkedin;
  return null;
}

/**
 * Parse natural English / Tanglish / Tamil chat reply commands.
 */
export function parseUniversalChatReplyCommand(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;
  const norm = toThanglish(raw)
    .replace(/\btel[ie]?g[ie]?ram\w*\b/gi, 'telegram')
    .replace(/\bripl(?:ay|y|ai)\w*\b/gi, 'reply')
    .replace(/\s+/g, ' ')
    .trim();
  const low = norm.toLowerCase();

  // Exclude bot settings / test triggers / learning rules
  if (/\b(?:test\s+telegram\s+reply|settings|workflow)\b/i.test(low)) return null;
  if (/(?:-na|\bmeans\b|என்றால்|என்பது)\s+/iu.test(raw)) return null;
  if (/-nu\s+(?!sollu|sollunga|reply|type|anuppu|anuppunga|ezhudhu)/iu.test(raw) && !/\b(?:reply|respond)\b/i.test(low)) return null;

  const hasReplyIntent =
    /\b(?:reply|respond|answer\s+(?:this|the)\s+(?:dm|chat|msg|message|mail))\b/i.test(low) ||
    /(?:ரிப்ளை|பதில்\s*(?:அனுப்பு|சொல்லு|போடு))/iu.test(raw);
  if (!hasReplyIntent) return null;

  // Notice: Do NOT intercept standalone "reply 'yes'" or short confirmation echo unless it clearly asks to reply to a chat/person/app
  const appMeta = detectAppFromText(low);
  const mentionsChatSurface =
    Boolean(appMeta) ||
    /\b(?:dm|chat|message|msg|inbox|mail|avangalukku|avan|aval|conversation)\b/i.test(low) ||
    /^(?:please\s+)?reply\s+(?:pannu|panu|panna|to\s+\S+)/i.test(low);
  if (!mentionsChatSurface) return null;

  // Extract explicit reply hint ("naalaikku varen-nu sollu", "saying ...", ": ...")
  let userMessageHint = '';
  let bodyForPerson = norm;
  const hintPatterns = [
    /,\s*(?:that\s+|saying\s+)?["']?(.+?)["']?(?:-?nu)?\s+(?:sollu|sollunga|reply\s*pannu|anuppu|anuppunga|type\s*pannu|send\s*pannu)[.!]*$/i,
    /\breply\s+pannu\s*[:,]\s*["']?(.+?)["']?[.!]*$/i,
    /\bsaying\s+["']?(.+?)["']?[.!]*$/i,
    /["']([^"']{2,260})["']\s*(?:-?nu)?\s*(?:sollu|reply|anuppu)/i
  ];
  for (const rx of hintPatterns) {
    const m = norm.match(rx);
    if (m && m[1] && !/^(?:pannu|panu|panna|dm|chat|reply)$/i.test(m[1].trim())) {
      userMessageHint = m[1].replace(/(?:-?nu|-?nu\s*sollu)$/i, '').trim();
      bodyForPerson = norm.slice(0, m.index).trim() || norm;
      break;
    }
  }

  // Extract named target person ("Varun chat", "Varun-ku", "to Varun", "Varun dm", "Varun mail")
  let targetPerson = '';
  const stripped = bodyForPerson
    .replace(/^(?:hey\s+|hi\s+)?sigma[,:\s]*/i, '')
    .replace(/\b(?:whatsapp|instagram|insta|telegram|tg|messenger|gmail|discord|slack|linkedin)(?:-?(?:la|ku|a|open|panni))?\b/gi, ' ')
    .replace(/\b(?:open\s*panni|open|launch|panni|poitu|and|then|please|pls|machan|machi|bro)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const personPatterns = [
    /([a-z0-9 ._'-]{2,36}?)(?:-?ku|-?oda|\s+oda)?\s+(?:chat|dm|inbox|mail|message|msg)\b/i,
    /\b(?:chat\s+with|reply\s+(?:to\s+)?)\s+([a-z0-9 ._'-]{2,36}?)(?:-?ku)?(?:\s+(?:chat|dm|reply|on|in)|$)/i,
    /^([a-z0-9 ._'-]{2,32}?)-ku\b/i
  ];
  for (const rx of personPatterns) {
    const m = stripped.match(rx);
    if (m && m[1]) {
      const cand = m[1]
        .replace(/^(?:the|a|an|my|to|for|in|on|with)\s+/i, '')
        .replace(/\s+(?:chat|dm|inbox|mail|message|msg)$/i, '')
        .replace(/'s$/i, '')
        .trim();
      const words = cand.split(/\s+/).filter(Boolean);
      const allPronouns = words.length > 0 && words.every((w) => PRONOUN_TARGET_RX.test(w));
      if (cand && !allPronouns && !/\b(?:reply|respond)\b/i.test(cand)) {
        targetPerson = cand;
        break;
      }
    }
  }

  return {
    raw,
    appKey: appMeta?.key || '',
    appLabel: appMeta?.label || '',
    appMeta,
    targetPerson,
    userMessageHint
  };
}

function pctToScreenPx(xPct, yPct, bounds) {
  const b = bounds || { left: 0, top: 0, width: 1920, height: 1080 };
  return {
    x: Math.round(b.left + (Math.max(0, Math.min(100, Number(xPct))) / 100) * b.width),
    y: Math.round(b.top + (Math.max(0, Math.min(100, Number(yPct))) / 100) * b.height)
  };
}

function findDistinctUiaPersonMatches(elements = [], targetPerson = '', wb = null) {
  if (!targetPerson) return [];
  const rawMatches = findUiaMatches(elements, targetPerson).filter(
    (e) =>
      e.type !== 'Edit' &&
      (!wb || (e.x <= wb.left + wb.width * 0.45 && e.y >= wb.top + wb.height * 0.12))
  );
  const byName = new Map();
  for (const el of rawMatches) {
    const clean = String(el.name || '')
      .split(/[\r\n|•]/)[0]
      .trim()
      .slice(0, 60);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!byName.has(key)) {
      byName.set(key, { name: clean, element: el });
    }
  }
  return [...byName.values()];
}

function findSearchEditInUia(uia) {
  const els = uia?.elements || [];
  const wb = uia?.winBounds || { left: 0, top: 0, width: uia?.screenW || 1920, height: uia?.screenH || 1080 };
  return (
    els.find(
      (e) =>
        e.type === 'Edit' &&
        e.y <= wb.top + wb.height * 0.35 &&
        /search|find|filter|people|chat|mail/i.test(String(e.name || '') || 'search')
    ) ||
    els.find((e) => e.type === 'Edit' && e.x <= wb.left + wb.width * 0.48 && e.y <= wb.top + wb.height * 0.32) ||
    null
  );
}

function findMessageInputInUia(uia) {
  const els = uia?.elements || [];
  const wb = uia?.winBounds || { left: 0, top: 0, width: uia?.screenW || 1920, height: uia?.screenH || 1080 };
  const bottomCandidates = els.filter(
    (e) =>
      e.type === 'Edit' &&
      e.y >= wb.top + wb.height * 0.55 &&
      /type|message|reply|write|comment|chat|compose|send/i.test(String(e.name || '') || 'message')
  );
  if (bottomCandidates.length) {
    bottomCandidates.sort((a, b) => b.y - a.y);
    return bottomCandidates[0];
  }
  const lowerRight = els.filter((e) => e.type === 'Edit' && e.y >= wb.top + wb.height * 0.68 && e.x >= wb.left + wb.width * 0.25);
  lowerRight.sort((a, b) => b.y - a.y);
  return lowerRight[0] || null;
}

function findSendButtonInUia(uia) {
  const els = uia?.elements || [];
  const wb = uia?.winBounds || { left: 0, top: 0, width: uia?.screenW || 1920, height: uia?.screenH || 1080 };
  const btns = els.filter(
    (e) =>
      (e.type === 'Button' || e.type === 'MenuItem') &&
      e.y >= wb.top + wb.height * 0.52 &&
      /\bsend\b/i.test(String(e.name || ''))
  );
  btns.sort((a, b) => b.x - a.x);
  return btns[0] || null;
}

function detectLoginScreenFromUia(uia, parsed) {
  const wt = String(uia?.windowTitle || '');
  const names = (uia?.elements || []).slice(0, 60).map((e) => String(e?.name || '')).join(' | ');
  if (/\b(?:sign\s*in\s+to|log\s*in\s+to|enter\s+(?:your\s+)?password|scan\s+qr|phone\s+number.*next|create\s+new\s+account)\b/i.test(`${wt} ${names}`)) {
    if (!/\b(?:search|type a message|message\.\.\.|inbox|chats)\b/i.test(names)) {
      return `Login / Password screen theriyudhu machan (${parsed.appLabel || wt || 'App'}). Login pannitu sollunga.`;
    }
  }
  return '';
}

async function ensureChatAppOpenAndFocused(parsed) {
  if (!parsed.appMeta) {
    const cur = await inspectUiAutomation({ appHint: '' }).catch(() => ({ ok: false, elements: [] }));
    const title = String(cur?.windowTitle || cur?.procName || '').trim();
    const detected = detectAppFromText(title.toLowerCase());
    return {
      appLabel: detected?.label || title || 'Chat Window',
      appHint: cur?.procName || '',
      uia: cur
    };
  }

  const meta = parsed.appMeta;
  let launched = null;
  if (meta.launchKey && typeof deps.launchApp === 'function') {
    launched = await deps.launchApp(meta.launchKey).catch(() => null);
  }
  if (!launched && meta.url && typeof deps.openUrl === 'function') {
    await deps.openUrl(meta.url, { browser: 'chrome' });
  }
  await new Promise((r) => setTimeout(r, meta.key === 'whatsapp' ? 1200 : 1800));
  const uia = await inspectUiAutomation({ appHint: meta.procHint || meta.key }).catch(() => ({ ok: false, elements: [] }));
  return { appLabel: meta.label, appHint: meta.procHint || meta.key, uia };
}

async function analyzeScreenWithVision({ parsed, appLabel, uia, settings }) {
  if (typeof deps.askGeminiVisionJson !== 'function') {
    throw new Error('Gemini Vision helper unavailable');
  }
  const shot = await captureScreenContext({ scope: 'full', includeOcr: true, maxWidth: 960 });
  const profile = getProfile();
  const uiaSample = (uia?.elements || [])
    .filter((e) => e.name)
    .slice(0, 40)
    .map((e) => `${e.type}:"${e.name}"@${e.xPct}%,${e.yPct}%`)
    .join(' | ');

  const prompt = [
    `Screen Analysis & Universal Chat Reply Task`,
    `App: ${appLabel}`,
    `Requested Contact/Person: ${parsed.targetPerson || '(use open conversation or top unread DM)'}`,
    `User's Reply Hint (if any): ${parsed.userMessageHint || '(none — craft a short natural reply matching last 4-5 messages in user style & conversation language)'}`,
    `User Name: ${settings.userName || 'Sivakumar'}`,
    profile?.summaryText ? `User Style Hint: ${profile.summaryText.slice(0, 260)}` : '',
    `Window: ${uia?.windowTitle || shot?.activeWindow?.title || 'unknown'}`,
    shot?.ocrText ? `Visible OCR:\n${shot.ocrText.slice(0, 1800)}` : '',
    uiaSample ? `UIA Elements: ${uiaSample}` : '',
    `Analyze the screen carefully and return STRICT JSON ONLY:`,
    `{
      "isLoginScreen": boolean,
      "isChatOpen": boolean,
      "activeChatPartner": string,
      "headerMatchesTarget": boolean,
      "candidateChats": [{"name": string, "x": number, "y": number}],
      "needsClickCandidateFirst": boolean,
      "searchBoxX": number|null,
      "searchBoxY": number|null,
      "lastMessagesSummary": string,
      "lastIncomingMessage": string,
      "conversationLanguage": "english|tanglish|tamil|mixed",
      "draftReply": string,
      "hasDateTimeMoneyPromise": boolean,
      "commitmentReason": string,
      "inputBoxX": number|null,
      "inputBoxY": number|null,
      "sendBtnX": number|null,
      "sendBtnY": number|null,
      "sentReplyVisibleInChat": boolean
    }`,
    `Rules:`,
    `- Coordinates x,y are percentages 0..100 (0=left/top, 100=right/bottom).`,
    `- If login/password screen blocks the app, set isLoginScreen=true.`,
    `- Read the LAST 4-5 messages carefully to understand context before writing draftReply.`,
    `- If User's Reply Hint was given, write draftReply expressing that exact meaning naturally in the user's style and matching conversation language.`,
    `- If NO hint was given, keep draftReply short (1 natural casual sentence, no robotic fluff) matching the same language (Tanglish/Tamil/English) they spoke.`,
    `- NEVER invent promises, dates, times, or money commitments unless user asked for it — if draftReply has date/time/money/promise, set hasDateTimeMoneyPromise=true.`
  ]
    .filter(Boolean)
    .join('\n');

  const analysis = await deps.askGeminiVisionJson(
    {
      imageBase64: shot.imageBase64,
      mimeType: 'image/jpeg',
      prompt,
      systemText:
        'You are a careful UI automation & chat-reply agent. Read screen state, active chat header, and last 4-5 messages accurately. Output strict JSON only.'
    },
    settings
  );

  return {
    analysis: analysis || {},
    captureBounds: shot.captureBounds || { left: 0, top: 0, width: shot.width || 1920, height: shot.height || 1080 },
    ocrText: String(shot.ocrText || '')
  };
}

function partnerMatchesTarget(partnerName, targetPerson) {
  if (!targetPerson) return Boolean(partnerName);
  const p = String(partnerName || '').toLowerCase().trim();
  const t = String(targetPerson || '').toLowerCase().trim();
  if (!p || !t) return false;
  return p === t || p.includes(t) || t.includes(p);
}

async function typeSendAndVerifyReply({
  draftReply,
  partnerName,
  appLabel,
  appHint,
  visionMeta,
  settings
}) {
  const uiaBefore = await inspectUiAutomation({ appHint }).catch(() => ({ ok: false, elements: [] }));
  const bounds = visionMeta?.captureBounds || uiaBefore.winBounds || { left: 0, top: 0, width: uiaBefore.screenW || 1920, height: uiaBefore.screenH || 1080 };

  // 1. Locate message input box via UIA first, then Vision fallback
  let inputX = null;
  let inputY = null;
  const uiaInput = findMessageInputInUia(uiaBefore);
  if (uiaInput && Number.isFinite(uiaInput.x) && Number.isFinite(uiaInput.y)) {
    inputX = uiaInput.x;
    inputY = uiaInput.y;
  } else if (Number.isFinite(Number(visionMeta?.analysis?.inputBoxX)) && Number.isFinite(Number(visionMeta?.analysis?.inputBoxY))) {
    const pt = pctToScreenPx(visionMeta.analysis.inputBoxX, visionMeta.analysis.inputBoxY, bounds);
    inputX = pt.x;
    inputY = pt.y;
  }

  if (inputX === null || inputY === null) {
    return {
      ok: false,
      action: 'chat_reply_no_input',
      reply: `Machan, ${appLabel}-la message box screen-la theriyala — chat open-la irukka nu check pannunga.`
    };
  }

  await runSigmaPointer({ op: 'move', x: inputX, y: inputY, label: 'Typing reply', ripple: true, autoHideMs: 2000 }).catch(() => {});
  await runFreefallInput({ action: 'paste', x: inputX, y: inputY, text: draftReply, replace_all: false });
  await new Promise((r) => setTimeout(r, 320));

  // 2. Locate Send button via UIA -> Vision -> Enter key
  const uiaMid = await inspectUiAutomation({ appHint }).catch(() => ({ ok: false, elements: [] }));
  const uiaSend = findSendButtonInUia(uiaMid);
  if (uiaSend && Number.isFinite(uiaSend.x) && Number.isFinite(uiaSend.y)) {
    await runSigmaPointer({ op: 'move', x: uiaSend.x, y: uiaSend.y, label: 'Send', ripple: true, autoHideMs: 1800 }).catch(() => {});
    await runFreefallInput({ action: 'click', x: uiaSend.x, y: uiaSend.y, button: 'left', count: 1 });
  } else if (Number.isFinite(Number(visionMeta?.analysis?.sendBtnX)) && Number.isFinite(Number(visionMeta?.analysis?.sendBtnY))) {
    const sPt = pctToScreenPx(visionMeta.analysis.sendBtnX, visionMeta.analysis.sendBtnY, bounds);
    await runSigmaPointer({ op: 'move', x: sPt.x, y: sPt.y, label: 'Send', ripple: true, autoHideMs: 1800 }).catch(() => {});
    await runFreefallInput({ action: 'click', x: sPt.x, y: sPt.y, button: 'left', count: 1 });
  } else {
    await runFreefallInput({ action: 'press', chord: 'enter' });
  }

  // 3. Verify reply appeared in chat history (Rule 7)
  await new Promise((r) => setTimeout(r, 1000));
  const uiaAfter = await inspectUiAutomation({ appHint }).catch(() => ({ ok: false, elements: [] }));
  const probe = draftReply.slice(0, Math.min(18, draftReply.length)).toLowerCase();
  const inUiaMsg = (uiaAfter.elements || []).some(
    (e) => e.type !== 'Edit' && String(e.name || '').toLowerCase().includes(probe)
  );
  let verifiedSent = inUiaMsg;

  if (!verifiedSent && typeof deps.askGeminiVisionJson === 'function') {
    const verifyCtx = await captureScreenContext({ scope: 'full', includeOcr: true, maxWidth: 960 }).catch(() => null);
    if (verifyCtx) {
      if (verifyCtx.ocrText && verifyCtx.ocrText.toLowerCase().includes(probe)) {
        verifiedSent = true;
      } else {
        const vCheck = await deps.askGeminiVisionJson(
          {
            imageBase64: verifyCtx.imageBase64,
            mimeType: 'image/jpeg',
            prompt: `Did this outgoing reply appear in the ${appLabel} chat message history with "${partnerName}" (not stuck unsent in the text box)? Reply JSON ONLY: {"sentVisible": boolean}\nReply text: ${JSON.stringify(draftReply)}`,
            systemText: 'Verify whether the outgoing chat reply is visible in the sent messages area.'
          },
          settings
        ).catch(() => ({}));
        verifiedSent = Boolean(vCheck?.sentVisible);
      }
    }
  }

  if (verifiedSent) {
    return {
      ok: true,
      action: 'chat_reply_sent',
      reply: `Machan, mudinjiduchu. ${appLabel}-la ${partnerName}-ku reply pannitten: "${draftReply}"`,
      verified: true
    };
  }
  return {
    ok: false,
    action: 'chat_reply_unconfirmed',
    reply: `Machan, ${appLabel}-la ${partnerName}-ku "${draftReply}" type pannen, aana chat-la send aanadha confirm panna mudiyala — screen check pannunga.`,
    verified: false
  };
}

/**
 * Handle pending disambiguation choice ("1", "2", name) if multiple people matched earlier.
 */
export async function handlePendingChatReplyChoice(rawInput, context = {}) {
  const input = String(rawInput || '').trim();
  if (!input) return null;
  const chatKey = String(context.chatId || context.source || 'default').trim();
  const pending = pendingDisambiguations.get(chatKey);
  if (!pending || pending.expiresAt <= Date.now()) {
    if (pending) pendingDisambiguations.delete(chatKey);
    return null;
  }

  const norm = toThanglish(input).toLowerCase().trim();
  if (/^(?:cancel|no|illa|vendam|stop)$/i.test(norm)) {
    pendingDisambiguations.delete(chatKey);
    return { reply: 'Sari machan, cancel pannitten.', action: 'chat_reply_cancelled', verified: true };
  }

  let chosen = null;
  const numM = norm.match(/(?:^|\s)(\d{1,2})(?:\b|$)/);
  if (numM) {
    const idx = Number(numM[1]) - 1;
    if (idx >= 0 && idx < pending.candidates.length) chosen = pending.candidates[idx];
  }
  if (!chosen) {
    chosen = pending.candidates.find((c) => c.name.toLowerCase().includes(norm));
  }
  if (!chosen) return null;

  pendingDisambiguations.delete(chatKey);
  return executeUniversalChatReply(
    { ...pending.parsed, targetPerson: chosen.name, selectedCandidate: chosen },
    context
  );
}

/**
 * Main entrypoint for Universal Chat Reply across all messaging apps & channels.
 */
export async function executeUniversalChatReply(parsed, context = {}) {
  const settings = getSettings();
  const taskId = context?.taskId || '';
  const chatKey = String(context.chatId || context.source || 'default').trim();

  if (context?.dryRun) {
    const draft = parsed.userMessageHint || 'Sari bro, paakalam';
    const commitCheck = hasSensitiveCommitmentContent(draft);
    if (commitCheck.flagged && !context?.confirmed) {
      return {
        reply: `Machan, ${parsed.appLabel || 'Chat'}-la ${parsed.targetPerson || 'them'}-ku "${draft}" anuppava? (${commitCheck.reasons.join('/')} irukku)`,
        action: 'awaiting_confirmation',
        reasons: commitCheck.reasons,
        verified: true
      };
    }
    return {
      reply: `Dry run: ${parsed.appLabel || 'Active Chat'}-la ${parsed.targetPerson || 'active DM'}-ku reply ready: "${draft}"`,
      action: 'chat_reply_dry_run',
      verified: true
    };
  }

  // Step 1: Open & focus app (or read foreground window)
  const { appLabel, appHint, uia: initialUia } = await ensureChatAppOpenAndFocused(parsed);
  const loginWarn = detectLoginScreenFromUia(initialUia, parsed);
  if (loginWarn) {
    return { reply: loginWarn, action: 'chat_reply_login_required', verified: false };
  }

  // Step 2: Check contact/chat ambiguity FIRST before clicking blindly
  let targetName = parsed.targetPerson || '';
  let uia = initialUia;
  const wb = uia?.winBounds || { left: 0, top: 0, width: uia?.screenW || 1920, height: uia?.screenH || 1080 };

  if (targetName && !parsed.selectedCandidate) {
    const uiaCandidates = findDistinctUiaPersonMatches(uia?.elements || [], targetName, wb);
    if (uiaCandidates.length >= 2) {
      pendingDisambiguations.set(chatKey, {
        parsed,
        candidates: uiaCandidates.slice(0, 6),
        expiresAt: Date.now() + 5 * 60 * 1000
      });
      const listTxt = uiaCandidates.slice(0, 6).map((c, i) => `${i + 1}. ${c.name}`).join('\n');
      return {
        reply: `Machan, ${appLabel}-la "${targetName}" peru-la ${uiaCandidates.length} per theriyuraanga — yarukku reply pannanum number sollunga:\n${listTxt}`,
        action: 'chat_reply_disambiguate',
        candidates: uiaCandidates,
        verified: true
      };
    }
  }

  // Vision check + navigate into target chat (with wrong-chat recovery!)
  let screenState = await analyzeScreenWithVision({ parsed, appLabel, uia, settings });
  if (screenState.analysis?.isLoginScreen) {
    return {
      reply: `Machan, ${appLabel} login / password screen-la nikkudhu. Login pannitu "reply pannu" sollunga.`,
      action: 'chat_reply_login_required',
      verified: false
    };
  }

  // Check ambiguity from Vision candidate list too
  if (targetName && !parsed.selectedCandidate) {
    const visCands = (screenState.analysis?.candidateChats || []).filter(
      (c) => c?.name && partnerMatchesTarget(c.name, targetName)
    );
    const uniqueNames = new Map();
    for (const vc of visCands) uniqueNames.set(vc.name.toLowerCase().trim(), vc);
    if (uniqueNames.size >= 2 && !screenState.analysis?.headerMatchesTarget) {
      const cList = [...uniqueNames.values()].slice(0, 6);
      pendingDisambiguations.set(chatKey, {
        parsed,
        candidates: cList,
        expiresAt: Date.now() + 5 * 60 * 1000
      });
      return {
        reply: `Machan, ${appLabel}-la "${targetName}" peru-la ${cList.length} per irukkaanga — yarukku reply pannanum?\n${cList.map((c, i) => `${i + 1}. ${c.name}`).join('\n')}`,
        action: 'chat_reply_disambiguate',
        verified: true
      };
    }
  }

  // Open target chat or top DM if not already inside it (with 1 wrong-chat back recovery!)
  for (let navAttempt = 0; navAttempt < 2; navAttempt++) {
    const st = screenState.analysis;
    const wrongChatOpen = Boolean(
      targetName &&
      st.isChatOpen &&
      st.activeChatPartner &&
      !partnerMatchesTarget(st.activeChatPartner, targetName)
    );
    if (wrongChatOpen && navAttempt === 0) {
      // Thappana chat open aana, back poi sariyaana chat open pannu
      await runFreefallInput({ action: 'press', chord: /chrome|edge|brave/i.test(appHint) ? 'alt+left' : 'escape' });
      await new Promise((r) => setTimeout(r, 650));
      uia = await inspectUiAutomation({ appHint }).catch(() => uia);
      screenState = await analyzeScreenWithVision({ parsed, appLabel, uia, settings });
      continue;
    }

    const alreadyRightChat = Boolean(
      st.isChatOpen &&
      (!targetName || st.headerMatchesTarget || partnerMatchesTarget(st.activeChatPartner, targetName))
    );
    if (alreadyRightChat) break;

    // Need to open chat: look in UIA chat list, else Search box, else Vision top DM candidate
    let clicked = false;
    if (targetName) {
      const hitList = findDistinctUiaPersonMatches(uia?.elements || [], targetName, wb);
      if (hitList.length === 1) {
        const el = hitList[0].element;
        await runFreefallInput({ action: 'click', x: el.x, y: el.y, button: 'left', count: 1 });
        clicked = true;
      } else if (hitList.length === 0) {
        const searchBox = findSearchEditInUia(uia);
        const sx = searchBox ? searchBox.x : (Number.isFinite(Number(st.searchBoxX)) ? pctToScreenPx(st.searchBoxX, st.searchBoxY, screenState.captureBounds).x : null);
        const sy = searchBox ? searchBox.y : (Number.isFinite(Number(st.searchBoxY)) ? pctToScreenPx(st.searchBoxX, st.searchBoxY, screenState.captureBounds).y : null);
        if (sx !== null && sy !== null) {
          await runFreefallInput({ action: 'paste', x: sx, y: sy, text: targetName, replace_all: true });
          await new Promise((r) => setTimeout(r, 1100));
          uia = await inspectUiAutomation({ appHint }).catch(() => uia);
          const afterSearchHits = findDistinctUiaPersonMatches(uia?.elements || [], targetName, wb);
          if (afterSearchHits.length >= 2 && !parsed.selectedCandidate) {
            pendingDisambiguations.set(chatKey, {
              parsed,
              candidates: afterSearchHits.slice(0, 6),
              expiresAt: Date.now() + 5 * 60 * 1000
            });
            return {
              reply: `Machan, "${targetName}" search-la ${afterSearchHits.length} per irukkaanga:\n${afterSearchHits.slice(0, 6).map((c, i) => `${i + 1}. ${c.name}`).join('\n')}`,
              action: 'chat_reply_disambiguate',
              verified: true
            };
          }
          if (afterSearchHits.length === 1) {
            await runFreefallInput({ action: 'click', x: afterSearchHits[0].element.x, y: afterSearchHits[0].element.y, button: 'left', count: 1 });
            clicked = true;
          }
        }
      }
    }

    if (!clicked && Array.isArray(st.candidateChats) && st.candidateChats.length > 0) {
      const pickedCand = targetName
        ? st.candidateChats.find((c) => partnerMatchesTarget(c.name, targetName)) || st.candidateChats[0]
        : st.candidateChats[0];
      if (pickedCand && Number.isFinite(Number(pickedCand.x)) && Number.isFinite(Number(pickedCand.y))) {
        const pt = pctToScreenPx(pickedCand.x, pickedCand.y, screenState.captureBounds);
        await runFreefallInput({ action: 'click', x: pt.x, y: pt.y, button: 'left', count: 1 });
        clicked = true;
      }
    }

    if (!clicked) {
      return {
        ok: false,
        action: 'chat_reply_chat_not_found',
        reply: `Machan, ${appLabel}-la ${targetName ? `"${targetName}" chat` : 'DM chat'} kandupudikka mudiyala — screen-la open panni kaattunga.`
      };
    }

    await new Promise((r) => setTimeout(r, 1000));
    uia = await inspectUiAutomation({ appHint }).catch(() => uia);
    screenState = await analyzeScreenWithVision({ parsed, appLabel, uia, settings });
  }

  // Final check: correct chat header verified!
  const partnerName = String(screenState.analysis?.activeChatPartner || targetName || 'contact').trim();
  if (targetName && screenState.analysis?.activeChatPartner && !partnerMatchesTarget(partnerName, targetName)) {
    return {
      ok: false,
      action: 'chat_reply_wrong_chat',
      reply: `Machan, "${targetName}"-ku badhila "${partnerName}" chat open aayiduchu — thappana chat-la reply panna maatten. Konjam check pannunga.`
    };
  }

  const draftReply = String(screenState.analysis?.draftReply || '').trim();
  if (!draftReply) {
    return {
      ok: false,
      action: 'chat_reply_no_draft',
      reply: `Machan, ${appLabel}-la ${partnerName}-oda kadaisi messages sariya padikka mudiyala — enna reply pannanum sollunga.`
    };
  }

  // Step 5: Sensitive commitment guard (date / time / money / promise)
  const localCommit = hasSensitiveCommitmentContent(draftReply);
  const flaggedCommit = Boolean(screenState.analysis?.hasDateTimeMoneyPromise || localCommit.flagged);
  if (flaggedCommit && !context?.confirmed) {
    const why = [...new Set([...(localCommit.reasons || []), ...(screenState.analysis?.commitmentReason ? [screenState.analysis.commitmentReason] : [])])]
      .filter(Boolean)
      .join(', ') || 'date/time/money/promise';
    const prompt = `Machan, ${appLabel}-la ${partnerName}-ku indha reply anuppava? (${why} irukku):\n"${draftReply}"\n("aama" sollunga anuppa / "illa" cancel panna)`;
    const cfm = createConfirmation({
      taskId,
      kind: 'chat_reply_confirm',
      prompt,
      execute: async () =>
        typeSendAndVerifyReply({
          draftReply,
          partnerName,
          appLabel,
          appHint,
          visionMeta: screenState,
          settings
        })
    });
    return {
      reply: prompt,
      action: 'awaiting_confirmation',
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind },
      verified: true
    };
  }

  // Step 6 & 7: Type reply, click Send / Enter, and verify sent in chat!
  return typeSendAndVerifyReply({
    draftReply,
    partnerName,
    appLabel,
    appHint,
    visionMeta: screenState,
    settings
  });
}
