/**
 * Learning from Corrections Engine for Sigma (Lightweight SQLite-backed, 8GB RAM friendly).
 * Understands English, Tanglish, and Tamil corrections, checks learned memory before Gemini,
 * strengthens repeated mistakes, protects sensitive data (OTP/passwords/bank), and supports confirmation.
 */
import os from 'node:os';
import path from 'node:path';
import {
  clearCorrectionRecords,
  confirmCorrectionRecord,
  deleteCorrectionRecord,
  getCorrectionRecordById,
  listCorrectionRecords,
  markCorrectionUsed,
  upsertCorrectionRecord
} from './memory-db.js';
import {
  compactAlnum,
  extractLocalTanglishIntent,
  normalizeAppQuery,
  resolveCanonicalAlias,
  scoreStringMatch
} from './app-aliases.js';
import { toThanglish } from '../public/thanglish.js';

const temporaryCorrections = [];
let lastCorrectionContextId = null;
let lastTemporaryId = null;

const SENSITIVE_KEYWORDS_RX = /\b(?:password|passcode|passwd|pin\s*number|upi\s*pin|atm\s*pin|mpin|tpin|otp|one\s*time\s*password|cvv|cvc|ifsc|account\s*(?:no|number)|bank\s*(?:account|details?|number|pin|balance)|credit\s*card|debit\s*card|aadhaar|pan\s*card|secret\s*key|api\s*key|private\s*key|bearer\s*token)\b/i;
const SENSITIVE_NUMBER_RX = /(?:\b\d{4}[\s-]?\d{4}[\s-]?\d{4}(?:[\s-]?\d{4})?\b|\b\d{11,18}\b)/;

export function isSensitiveLearningContent(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (SENSITIVE_KEYWORDS_RX.test(s)) return true;
  if (SENSITIVE_NUMBER_RX.test(s) && /\b(?:bank|card|account|upi|pin|otp|pass|secret)\b/i.test(s)) {
    return true;
  }
  return false;
}

export function normalizeCorrectionPhrase(text) {
  let s = toThanglish(String(text || ''))
    .toLowerCase()
    .replace(/["""'`?!.,]+/g, ' ')
    .replace(/\b(?:dhaan|than|da|bro|machan|machi|app|la|oda)\b$/i, '')
    .replace(/-(?:na|nu|a|ah|ai|la|ku|va|oda)$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  const norm = normalizeAppQuery(s);
  return {
    cleaned: s,
    compact: norm.compactLatin || compactAlnum(s),
    norm
  };
}

function stripTamilTanglishVerbSuffix(text) {
  return toThanglish(String(text || ''))
    .toLowerCase()
    .replace(/மூடு(?:ங்க|ப்பா|டா)?|பண்ணுங்க/gu, ' moodu ')
    .replace(/திற(?:ங்க|க்கவும்)?|ஓபன்(?:\s*பண்ணு)?/gu, ' open ')
    .replace(/தேடு(?:ங்க)?|சர்ச்(?:\s*பண்ணு)?/gu, ' search ')
    .replace(/\s+/g, ' ')
    .trim();
}

function classifyCorrectionMeaning(triggerPhrase, correctMeaning) {
  const rawMeaning = String(correctMeaning || '').trim();
  const low = rawMeaning.toLowerCase();

  // 1. Folder path rule ("en folder-na C:\Users\... dhaan" / "Downloads folder")
  const winPathMatch = rawMeaning.match(/([a-zA-Z]:\\[^\n"']+)/);
  if (winPathMatch) {
    const cleanPath = winPathMatch[1].replace(/\s+(?:folder|path|directory|dhaan|than)\s*$/i, '').trim();
    return {
      targetType: 'folder',
      targetValue: cleanPath,
      appliesToAction: 'open_folder'
    };
  }
  if (/\b(?:folder|directory|dir)\b/i.test(low)) {
    const home = os.homedir();
    const knownFolders = {
      downloads: path.join(home, 'Downloads'),
      documents: path.join(home, 'Documents'),
      desktop: path.join(home, 'Desktop'),
      pictures: path.join(home, 'Pictures'),
      videos: path.join(home, 'Videos'),
      music: path.join(home, 'Music')
    };
    for (const [key, folderPath] of Object.entries(knownFolders)) {
      if (low.includes(key)) {
        return {
          targetType: 'folder',
          targetValue: folderPath,
          appliesToAction: 'open_folder'
        };
      }
    }
  }

  // 2. WhatsApp chat/contact rule ("Varun-na WhatsApp Varun dhaan", "WhatsApp-la irukkura Varun chat")
  if (/(?:whatsapp|whats\s*app|வாட்ஸ்அப்)/i.test(rawMeaning) && !/\b(?:app\s+dhaan|app\s*only|open\s+whatsapp\s+app)\b/i.test(low)) {
    let contact = rawMeaning
      .replace(/(?:whatsapp|whats\s*app|வாட்ஸ்அப்)(?:-?la|\s+la|\s+irukkura|\s+irukura|\s+chat|\s+contact)?/gi, ' ')
      .replace(/\b(?:irukkura|irukura|chat|contact|message|msg|person|account|only|dhaan|than|da|bro|machan)\b/gi, ' ')
      .replace(/^[-:,\s]+|[-:,\s]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!contact) {
      contact = String(triggerPhrase || '').trim();
    }
    if (contact && contact.toLowerCase() !== 'whatsapp') {
      return {
        targetType: 'whatsapp_chat',
        targetValue: contact,
        appliesToAction: 'whatsapp_chat'
      };
    }
  }

  // 3. Direct app rule ("Antigravity app dhaan", "Antigravity", "Google Chrome")
  const appStripped = rawMeaning
    .replace(/\b(?:app|application|software|program|window|only|dhaan|than|da|bro|machan)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const aliasHit = resolveCanonicalAlias(appStripped || rawMeaning);
  if (aliasHit && aliasHit.score >= 0.78) {
    return {
      targetType: 'app',
      targetValue: aliasHit.entry.label,
      appliesToAction: 'app_control'
    };
  }
  if (/\b(?:app|application|software)\b/i.test(low) && appStripped) {
    return {
      targetType: 'app',
      targetValue: appStripped,
      appliesToAction: 'app_control'
    };
  }

  // 4. Explicit command rewrite ("open Antigravity", "close Antigravity", "Antigravity close pannu")
  const intent = extractLocalTanglishIntent(rawMeaning);
  if (intent.action === 'open' || intent.action === 'close') {
    return {
      targetType: 'command',
      targetValue: `${intent.action}:${intent.target || appStripped}`,
      appliesToAction: 'command'
    };
  }

  return {
    targetType: 'general',
    targetValue: appStripped || rawMeaning,
    appliesToAction: 'any'
  };
}

/**
 * Parse memory introspection or deletion requests:
 * - "Enna kathukitta?" / "What did you learn?" / "Show corrections"
 * - "Adha marandhudu" / "Forget Varun"
 */
export function parseLearningControlCommand(rawInput) {
  const input = String(rawInput || '').trim();
  if (!input) return null;

  if (
    /(?:enna|what|ethana|list|show|kaattu|sollu).*(?:kathukitta|kathukittinga|kathukita|learn\s*pann|learned|learning\s*memory|corrections?)/i.test(input) ||
    /^(?:learned|corrections?|learning)\s*(?:list|memory|status)?$/i.test(input) ||
    /என்ன\s*(?:கத்துக்கிட்ட|கற்றுக்கொண்ட)/iu.test(input)
  ) {
    return { kind: 'list_corrections' };
  }

  if (/^(?:clear|delete|remove|reset|marandhudu)\s+(?:all\s+)?(?:learned\s+)?corrections?$/i.test(input) || /ella(?:athaiyum|\s+corrections?-?um)\s+marandhudu/i.test(input)) {
    return { kind: 'clear_all' };
  }

  if (/^(?:adha|athai|adhu|last\s*(?:correction|rule|one)|அதை|அத)\s*(?:marandhudu|marandhuru|forget(?:\s+it)?|delete\s*(?:pannu)?|remove\s*(?:pannu)?|மறந்துடு|நீக்கு)$/iu.test(input)) {
    return { kind: 'forget_last' };
  }

  const mForget =
    input.match(/^(?:forget|delete\s+correction(?:\s+for)?|remove\s+correction(?:\s+for)?|marandhudu|marandhuru)\s+(?:about\s+)?(.+)$/i) ||
    input.match(/^(.+?)(?:-?a|-?va|\s+rule|\s+correction)?\s+(?:marandhudu|marandhuru|forget\s*pannu|மறந்துடு)$/iu);
  if (mForget && mForget[1]) {
    const q = mForget[1].replace(/^(?:the|that|about)\s+/i, '').trim();
    if (q && !/^(?:me|all|everything|unna|enna)$/i.test(q)) {
      return { kind: 'forget_query', query: q };
    }
  }

  return null;
}

/**
 * Detect whether user input is correcting Sigma or teaching an explicit rule/mapping.
 */
export function detectCorrectionInput(rawInput, lastTurn = null) {
  const input = String(rawInput || '').trim();
  if (!input || input.length < 4) return null;

  // Reject questions before matching "-na / is" definitions
  if (
    /[?]$/.test(input) &&
    !/^(?:illa|thappu|wrong|actually|not that)/i.test(input)
  ) {
    return null;
  }

  const wrongPrevAction = lastTurn?.action || '';
  const wrongPrevInput = lastTurn?.input || lastTurn?.userInput || '';
  const isIgnorePrev = !wrongPrevAction || /^(?:learning_|greeting$|awaiting_confirmation$)/.test(wrongPrevAction);
  const wrongSummary = !isIgnorePrev && wrongPrevInput
    ? `${wrongPrevInput} -> ${wrongPrevAction}`
    : !isIgnorePrev ? wrongPrevAction : '';

  // Negative / prohibition rule: "inime ipdi pannaadha" / "don't open Brave for that"
  if (
    /^(?:inime|eppovume|dont|don't|never)\b.*(?:pannaadha|pannadha|pannadhe|pannaadhe|do\s+(?:that|this|like\s+that)(?:\s+again)?|open\s+pannadha|மூடாத|பண்ணாத)/iu.test(input) ||
    /\b(?:inime\s+ipdi\s+pannaadha|never\s+do\s+that\s+again)\b/i.test(input)
  ) {
    const cleanedRule = input.replace(/^(?:illa\s*(?:machan|bro)?[,\s]*)/i, '').trim();
    const triggerFromPrev = wrongPrevInput
      ? normalizeAppQuery(wrongPrevInput).cleaned || wrongPrevInput
      : cleanedRule;
    const norm = normalizeCorrectionPhrase(triggerFromPrev);
    return {
      hasRejectionPrefix: true,
      isNegativeRule: true,
      triggerPhrase: triggerFromPrev.slice(0, 100),
      normalizedTrigger: norm.compact || norm.cleaned,
      wrongInterpretation: wrongSummary || 'previous_mistake',
      correctMeaning: cleanedRule,
      targetType: 'avoid',
      targetValue: wrongPrevAction || cleanedRule,
      appliesToAction: 'avoid',
      needsClarification: false
    };
  }

  // Strip explicit rejection prefix ("illa machan, adhu illa, ...", "thappu, ...", "wrong, ...")
  const rejectionPrefixRx = /^(?:(?:illa|illai|no|nope|thappu|thappa|wrong|not\s+that|adhu\s+illa|athu\s+illa|இல்ல|தப்பு)(?:\s+(?:machan|machi|bro|da|sigma))?(?:\s*,?\s*(?:adhu\s+illa|athu\s+illa|idhu\s+illa))?\s*[,:-]?\s*)+/iu;
  const rejMatch = input.match(rejectionPrefixRx);
  const hasRejectionPrefix = Boolean(rejMatch && rejMatch[0]);
  let body = hasRejectionPrefix ? input.slice(rejMatch[0].length).trim() : input;

  // Also strip "eppovume ipdi dhaan pannu:" or "inime ipdi pannu:"
  const alwaysRuleRx = /^(?:eppovume|always|inime)\s+(?:ipdi(?:\s+dhaan)?\s*(?:pannu|sey|sei)?|remember(?:\s+that)?)\s*[:,]?\s*/i;
  const hasAlwaysPrefix = alwaysRuleRx.test(body);
  if (hasAlwaysPrefix) {
    body = body.replace(alwaysRuleRx, '').trim();
  }

  // If user only said "illa machan, adhu illa" or "thappu" without the right meaning yet
  if (hasRejectionPrefix && !body) {
    return {
      hasRejectionPrefix: true,
      needsClarification: true,
      wrongInterpretation: wrongSummary,
      triggerPhrase: wrongPrevInput || 'previous_command',
      normalizedTrigger: '',
      correctMeaning: ''
    };
  }

  // Clean trailing confirmation/filler ("idhu dhaan", "adha pannu")
  const defPatterns = [
    /^(.{1,55}?)(?:-?na|-?nu|ன்னா|னு|\s+(?:na|nu|means|refers\s+to|stands\s+for|என்றால்|என்பது))\s+(.{2,160}?)(?:\s+(?:dhaan|than|da|bro|machan|தான்|டா))?[.!]*$/iu,
    /^(.{2,45}?)\s*=\s*(.{2,160}?)[.!]*$/
  ];

  for (const rx of defPatterns) {
    const m = body.match(rx);
    if (!m) continue;
    const rawLeft = m[1]
      .replace(/^(?:idhu\s+dhaan|athu\s+illa|actually|i\s+mean(?:t)?|meaning)\s+/i, '')
      .trim();
    const rawRight = m[2]
      .replace(/^(?:idhu\s+dhaan\s*[,:-]?\s*|means\s+)/i, '')
      .replace(/\s+(?:dhaan|than|தான்)[.!]*$/iu, '')
      .trim();

    if (!rawLeft || !rawRight) continue;
    // Skip accidental matching on Tamil quotative phrases ("naalaikku varen-nu sollu") or conversational questions
    if (/^(?:what|who|when|where|why|how|enna|yaaru|eppo|epdi|eng[ae]|which|time)\b/i.test(rawLeft)) {
      continue;
    }
    if (/^(?:sollu|sollunga|solli|reply(?:\s*pannu)?|type(?:\s*pannu)?|anuppu|anuppunga|ezhudhu|pannu|msg\s*anuppu|send(?:\s*pannu)?)$/i.test(rawRight)) {
      continue;
    }
    if (/,|\b(?:reply\s*pannu|open\s*panni|search\s*panni)\b/i.test(rawLeft)) {
      continue;
    }

    const norm = normalizeCorrectionPhrase(rawLeft);
    if (!norm.compact && !norm.cleaned) continue;

    const classified = classifyCorrectionMeaning(rawLeft, rawRight);
    return {
      hasRejectionPrefix,
      hasAlwaysPrefix,
      isNegativeRule: false,
      needsClarification: false,
      triggerPhrase: rawLeft,
      normalizedTrigger: norm.compact || norm.cleaned,
      wrongInterpretation: hasRejectionPrefix ? wrongSummary : '',
      correctMeaning: rawRight,
      targetType: classified.targetType,
      targetValue: classified.targetValue,
      appliesToAction: classified.appliesToAction
    };
  }

  // Handle "thappu, Antigravity close pannu" or "illa machan, adhu illa, Varun chat open pannu"
  if (hasRejectionPrefix || hasAlwaysPrefix) {
    const cleanBody = body
      .replace(/^(?:idhu\s+dhaan|athu\s+dhaan)\s*[,:-]?\s*/i, '')
      .replace(/\s+(?:dhaan|than)$/i, '')
      .trim();
    if (!cleanBody) {
      return {
        hasRejectionPrefix: true,
        needsClarification: true,
        wrongInterpretation: wrongSummary,
        triggerPhrase: wrongPrevInput || 'previous_command',
        normalizedTrigger: '',
        correctMeaning: ''
      };
    }

    // Derive trigger phrase from last wrong turn when possible (e.g. wrong "close anti gravity" -> correction "Antigravity close pannu")
    let triggerPhrase = '';
    if (wrongPrevInput) {
      const prevIntent = extractLocalTanglishIntent(wrongPrevInput);
      triggerPhrase = prevIntent.target || normalizeAppQuery(wrongPrevInput).cleaned || wrongPrevInput;
    } else {
      triggerPhrase = normalizeAppQuery(cleanBody).cleaned || cleanBody;
    }
    const norm = normalizeCorrectionPhrase(triggerPhrase);
    const classified = classifyCorrectionMeaning(triggerPhrase, cleanBody);
    const directCommand = extractLocalTanglishIntent(cleanBody);

    return {
      hasRejectionPrefix,
      hasAlwaysPrefix,
      isNegativeRule: false,
      needsClarification: false,
      triggerPhrase,
      normalizedTrigger: norm.compact || norm.cleaned,
      wrongInterpretation: wrongSummary,
      correctMeaning: cleanBody,
      targetType: classified.targetType,
      targetValue: classified.targetValue,
      appliesToAction: classified.appliesToAction,
      immediateCommand: directCommand.action !== 'chat' ? cleanBody : cleanBody
    };
  }

  return null;
}

/**
 * Save a correction permanently to SQLite (or boost existing if repeated mistake).
 */
export function saveLearnedCorrection(parsed, { permanent = true } = {}) {
  if (!parsed) return null;
  if (isSensitiveLearningContent(`${parsed.triggerPhrase} ${parsed.correctMeaning} ${parsed.targetValue}`)) {
    return { blockedSensitive: true };
  }

  if (!permanent) {
    const temp = {
      id: `temp-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      triggerPhrase: parsed.triggerPhrase,
      normalizedTrigger: parsed.normalizedTrigger,
      wrongInterpretation: parsed.wrongInterpretation || '',
      correctMeaning: parsed.correctMeaning,
      targetType: parsed.targetType || 'general',
      targetValue: parsed.targetValue || '',
      appliesToAction: parsed.appliesToAction || 'any',
      strength: 1,
      useCount: 0,
      isNegativeRule: Boolean(parsed.isNegativeRule),
      confirmed: false,
      temporary: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    temporaryCorrections.unshift(temp);
    if (temporaryCorrections.length > 25) temporaryCorrections.length = 25;
    lastTemporaryId = temp.id;
    lastCorrectionContextId = null;
    console.log(`[SIGMA LEARN] TEMP_SESSION rule="${temp.triggerPhrase} -> ${temp.correctMeaning}" (not persisted)`);
    return { saved: true, temporary: true, row: temp, repeatedMistake: false };
  }

  const res = upsertCorrectionRecord({
    triggerPhrase: parsed.triggerPhrase,
    normalizedTrigger: parsed.normalizedTrigger,
    wrongInterpretation: parsed.wrongInterpretation || '',
    correctMeaning: parsed.correctMeaning,
    targetType: parsed.targetType || 'general',
    targetValue: parsed.targetValue || '',
    appliesToAction: parsed.appliesToAction || 'any',
    isNegativeRule: Boolean(parsed.isNegativeRule),
    confirmed: true
  });
  if (!res) return null;
  lastCorrectionContextId = res.id;
  if (res.repeatedMistake) {
    console.log(
      `[SIGMA LEARN] STRENGTHENED id=${res.id} | prevWrong="${res.previousWrong || parsed.wrongInterpretation || 'none'}" | rule="${res.row.triggerPhrase} -> ${res.row.correctMeaning}" | strength=${res.strength}`
    );
  } else {
    console.log(
      `[SIGMA LEARN] SAVED id=${res.id} | trigger="${res.row.triggerPhrase}" (${res.row.normalizedTrigger}) | wrong="${res.row.wrongInterpretation || 'none'}" | right="${res.row.correctMeaning}" [${res.row.targetType}]`
    );
  }
  return {
    saved: true,
    temporary: false,
    blockedSensitive: false,
    id: res.id,
    repeatedMistake: res.repeatedMistake,
    previousWrong: res.previousWrong,
    strength: res.strength,
    row: res.row
  };
}

/**
 * Convert a permanent correction into a session-only temporary one (used when user says "illa, andha vaatti mattum").
 */
export function downgradeCorrectionToTemporary(id) {
  const row = getCorrectionRecordById(id);
  if (row) {
    deleteCorrectionRecord(id);
    return saveLearnedCorrection(row, { permanent: false });
  }
  return null;
}

export function deleteCorrectionByIdOrQuery(query = '') {
  const cleanQ = String(query || '').trim();
  if (!cleanQ) {
    if (lastTemporaryId) {
      const idx = temporaryCorrections.findIndex((t) => t.id === lastTemporaryId);
      if (idx !== -1) {
        const [removed] = temporaryCorrections.splice(idx, 1);
        lastTemporaryId = null;
        return { deletedCount: 1, items: [removed] };
      }
    }
    const all = listCorrectionRecords({ includeUnconfirmed: true, limit: 50 });
    const target = lastCorrectionContextId
      ? all.find((c) => c.id === lastCorrectionContextId) || all[0]
      : all.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (target && deleteCorrectionRecord(target.id)) {
      if (lastCorrectionContextId === target.id) lastCorrectionContextId = null;
      return { deletedCount: 1, items: [target] };
    }
    return { deletedCount: 0, items: [] };
  }

  const normQ = normalizeCorrectionPhrase(cleanQ);
  const all = listCorrectionRecords({ includeUnconfirmed: true, limit: 200 });
  const matches = all.filter((c) => {
    const tNorm = normalizeCorrectionPhrase(c.triggerPhrase);
    const mLow = c.correctMeaning.toLowerCase();
    return (
      c.normalizedTrigger === normQ.compact ||
      tNorm.cleaned === normQ.cleaned ||
      mLow.includes(cleanQ.toLowerCase()) ||
      scoreStringMatch(normQ.norm, c.triggerPhrase) >= 0.78 ||
      scoreStringMatch(normQ.norm, c.targetValue || c.correctMeaning) >= 0.8
    );
  });

  const deleted = [];
  for (const m of matches) {
    if (deleteCorrectionRecord(m.id)) deleted.push(m);
  }
  for (let i = temporaryCorrections.length - 1; i >= 0; i--) {
    const t = temporaryCorrections[i];
    if (
      t.normalizedTrigger === normQ.compact ||
      t.triggerPhrase.toLowerCase().includes(cleanQ.toLowerCase())
    ) {
      deleted.push(t);
      temporaryCorrections.splice(i, 1);
    }
  }
  return { deletedCount: deleted.length, items: deleted };
}

export function clearAllLearnedCorrections() {
  const n = clearCorrectionRecords();
  temporaryCorrections.length = 0;
  lastCorrectionContextId = null;
  lastTemporaryId = null;
  return n;
}

export function formatLearnedCorrectionsReply() {
  const saved = listCorrectionRecords({ confirmedOnly: true, limit: 50 });
  const total = saved.length + temporaryCorrections.length;
  if (!total) {
    return 'Innum edhuvum puthusa kathukala bro. Thappu nadandha "X-na Y dhaan" nu sollunga, odane kathukkiren.';
  }
  const lines = saved.map((c, idx) => {
    const uses = c.useCount > 0 ? ` (used ${c.useCount}x)` : '';
    const str = c.strength > 1 ? ` [strong x${c.strength}]` : '';
    return `${idx + 1}. "${c.triggerPhrase}" -> ${c.correctMeaning}${str}${uses}`;
  });
  temporaryCorrections.forEach((t, i) => {
    lines.push(`${saved.length + i + 1}. "${t.triggerPhrase}" -> ${t.correctMeaning} (temp only)`);
  });
  return `Idhuvarai ${total} vishayam kathukitten bro:\n${lines.join('\n')}`;
}

function extractCommandStructure(rawInput) {
  const input = String(rawInput || '').trim();
  const latinized = stripTamilTanglishVerbSuffix(input);
  const local = extractLocalTanglishIntent(input);

  // Detect chat intent ("Varun chat open pannu", "open Varun chat", "Varun message open pannu")
  const chatMatch =
    latinized.match(/^(?:open\s+)?([a-z0-9 ._'-]{2,50}?)\s+(?:chat|msg|message)(?:\s+(?:open(?:\s+pannu)?|thira|show))?$/i) ||
    latinized.match(/^(?:open|show)\s+([a-z0-9 ._'-]{2,50}?)\s+(?:chat|msg|message)$/i);
  if (chatMatch && chatMatch[1]) {
    return {
      mode: 'chat',
      rawTarget: chatMatch[1].replace(/^(?:the|my)\s+/i, '').trim()
    };
  }

  // Detect folder intent ("en folder open pannu", "open en folder", "en folder thira")
  const folderMatch =
    latinized.match(/^(?:open|thira|show)\s+(.+?\bfolder\b)$/i) ||
    latinized.match(/^(.+?\bfolder\b)\s+(?:open(?:\s*pannu)?|thira|show)$/i);
  if (folderMatch && folderMatch[1]) {
    return { mode: 'folder', rawTarget: folderMatch[1].trim() };
  }

  if (local.action === 'open' || local.action === 'close') {
    return { mode: local.action, rawTarget: local.target };
  }

  return { mode: 'any', rawTarget: normalizeAppQuery(input).cleaned || input };
}

function phraseBoundaryIncludes(haystackCompact, haystackSpaced, needleCompact, needleSpaced) {
  if (needleSpaced && haystackSpaced) {
    const escaped = needleSpaced.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`, 'i').test(haystackSpaced)) {
      return 0.94;
    }
  }
  if (needleCompact && haystackCompact && needleCompact.length >= 4) {
    if (haystackCompact === needleCompact) return 0.99;
    if (haystackCompact.includes(needleCompact) && needleCompact.length / haystackCompact.length >= 0.45) {
      return 0.88;
    }
  }
  return 0;
}

/**
 * Check learned SQLite corrections (plus session-temporary ones) BEFORE calling Gemini.
 * Handles English, Tanglish, and Tamil consistently.
 */
export function resolveCommandViaLearning(rawInput) {
  const input = String(rawInput || '').trim();
  if (!input) return null;

  const permanent = listCorrectionRecords({ confirmedOnly: true, limit: 150 });
  const allRules = [...temporaryCorrections, ...permanent];
  if (!allRules.length) return null;

  const cmd = extractCommandStructure(input);
  const cmdTargetNorm = normalizeCorrectionPhrase(cmd.rawTarget);
  const fullNorm = normalizeCorrectionPhrase(input);
  const cmdAlias = resolveCanonicalAlias(cmd.rawTarget);

  const scored = [];
  for (const rule of allRules) {
    const rNorm = normalizeCorrectionPhrase(rule.triggerPhrase);
    const rCompact = rule.normalizedTrigger || rNorm.compact;
    if (!rCompact) continue;

    // 1. Negative / Avoid rules match exact previous wrong action or input
    if (rule.isNegativeRule) {
      const avoidMatch =
        phraseBoundaryIncludes(fullNorm.compact, fullNorm.cleaned, rCompact, rNorm.cleaned) ||
        scoreStringMatch(fullNorm.norm, rule.triggerPhrase);
      if (avoidMatch >= 0.84) {
        scored.push({ rule, score: avoidMatch, effectiveScore: avoidMatch, exact: true });
      }
      continue;
    }

    // 2. Match against extracted command target, whole normalized phrase, AND canonical Tamil/Tanglish app aliases
    let matchScore = 0;
    if (cmdTargetNorm.compact === rCompact || cmdTargetNorm.cleaned === rNorm.cleaned) {
      matchScore = 1.0;
    } else {
      const sTarget = scoreStringMatch(cmdTargetNorm.norm, rule.triggerPhrase);
      const sBoundary = phraseBoundaryIncludes(fullNorm.compact, fullNorm.cleaned, rCompact, rNorm.cleaned);
      const sTargetBoundary = phraseBoundaryIncludes(cmdTargetNorm.compact, cmdTargetNorm.cleaned, rCompact, rNorm.cleaned);
      let sAlias = 0;
      if (cmdAlias && rule.targetType === 'app') {
        const ruleAlias = resolveCanonicalAlias(rule.targetValue || rule.triggerPhrase);
        if (
          (ruleAlias && ruleAlias.entry.appKey === cmdAlias.entry.appKey) ||
          compactAlnum(rule.targetValue) === compactAlnum(cmdAlias.entry.label)
        ) {
          sAlias = 0.97;
        }
      }
      matchScore = Math.max(sTarget, sBoundary, sTargetBoundary, sAlias);
    }

    if (matchScore < 0.62) continue;

    // Contextual boost if rule type aligns with user's phrased mode (chat/folder/open/close)
    let alignBoost = 0;
    if (cmd.mode === 'chat' && rule.targetType === 'whatsapp_chat') alignBoost = 0.04;
    if (cmd.mode === 'folder' && rule.targetType === 'folder') alignBoost = 0.04;
    if ((cmd.mode === 'open' || cmd.mode === 'close') && rule.targetType === 'app') alignBoost = 0.03;
    const strengthBoost = Math.min(0.04, (Number(rule.strength || 1) - 1) * 0.01);

    scored.push({
      rule,
      score: matchScore,
      effectiveScore: Math.min(1.05, matchScore + alignBoost + strengthBoost),
      mode: cmd.mode
    });
  }

  if (!scored.length) return null;

  scored.sort((a, b) => b.effectiveScore - a.effectiveScore);
  const top = scored[0];
  const second = scored[1];

  // Never silently guess if unsure or two competing learned rules conflict closely
  const closeTie =
    second &&
    second.rule.id !== top.rule.id &&
    second.rule.targetValue !== top.rule.targetValue &&
    top.effectiveScore - second.effectiveScore < 0.04;

  if (top.score < 0.84 || closeTie) {
    return {
      kind: 'ambiguous',
      rule: top.rule,
      mode: top.mode,
      targetType: top.rule.targetType,
      targetValue: top.rule.targetValue || top.rule.correctMeaning,
      prompt: `Machan, ${top.rule.triggerPhrase}-na ${top.rule.correctMeaning} dhaana?`
    };
  }

  if (!top.rule.temporary && top.rule.id) {
    markCorrectionUsed(top.rule.id);
  }
  const usesNext = Number(top.rule.useCount || 0) + 1;
  console.log(
    `[SIGMA LEARN] APPLIED id=${top.rule.id} | input="${input}" | wrongBefore="${top.rule.wrongInterpretation || 'none'}" | rule="${top.rule.triggerPhrase} -> ${top.rule.correctMeaning}" | type=${top.rule.targetType} | strength=${top.rule.strength} | uses=${usesNext}`
  );

  if (top.rule.isNegativeRule) {
    return {
      kind: 'avoid',
      rule: top.rule,
      reply: `Sorry machan, idha inime pannaadha-nu neenga solli irukkeenga ("${top.rule.correctMeaning}"). Sariya enna pannanum-nu sollunga.`
    };
  }

  return {
    kind: 'matched',
    rule: top.rule,
    mode: cmd.mode,
    targetType: top.rule.targetType,
    targetValue: top.rule.targetValue || top.rule.correctMeaning
  };
}

export function formatLearnedRulesForPrompt(query = '', limit = 6) {
  const permanent = listCorrectionRecords({ confirmedOnly: true, limit: 30 });
  const all = [...temporaryCorrections, ...permanent];
  if (!all.length) return '';

  const qNorm = normalizeCorrectionPhrase(query);
  const tokens = qNorm.cleaned.split(/\s+/).filter((t) => t.length >= 2);

  const ranked = all
    .map((r) => {
      let score = Number(r.strength || 1) * 0.5;
      const hay = `${r.triggerPhrase} ${r.correctMeaning} ${r.targetValue}`.toLowerCase();
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 3;
      }
      return { r, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return ranked
    .map(({ r }) =>
      r.isNegativeRule
        ? `- [AVOID rule x${r.strength}] "${r.triggerPhrase}": NEVER repeat wrong behavior (${r.correctMeaning})`
        : `- [Learned Correction x${r.strength}] "${r.triggerPhrase}" means "${r.correctMeaning}" (${r.targetType}: ${r.targetValue || r.correctMeaning})`
    )
    .join('\n');
}
