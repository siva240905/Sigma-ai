/**
 * Lightweight Universal Laptop -> Telegram File Finder & Sender (8GB RAM friendly).
 * Supports Resume/CV, Photo, PDF, Video, ZIP, and arbitrary filenames:
 * - Searches Desktop, Documents, Downloads, Sigma Files, Pictures, Videos, OneDrive
 * - 1 match -> sends directly; >1 matches -> shows filename + date list to pick; 0 matches -> asks folder name
 * - Sends via Telegram sendDocument with 1 auto-retry & exact caption ("Machan, un resume file.")
 * - Checks >50MB compress prompt, unauthorized user block, and Password/Bank file confirm gate
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, getSettings } from './storage.js';
import { createConfirmation } from './task-monitor.js';
import { toThanglish } from '../public/thanglish.js';

const execFileAsync = promisify(execFile);
const MAX_TELEGRAM_BYTES = 50 * 1024 * 1024;
const SENSITIVE_FILE_RX = /(?:^|[^a-z0-9])(?:password|passwords|passwd|passcode|passphrase|bank|account|statement|ifsc|upi|pin|otp|aadhaar|aadhar|pan[\s_-]*card|secret|credentials?|private[\s_-]*key|token)(?:$|[^a-z0-9])|\.(?:env|pem|key|pfx|p12)$/i;

const pendingFileChoices = new Map(); // chatKey -> { candidates, mediaType, queryLabel, chatId, replyToMessageId, expiresAt }
const pendingFolderPrompts = new Map(); // chatKey -> { mediaType, query, queryLabel, chatId, replyToMessageId, expiresAt }
const activeFileTaskContext = new Map(); // chatKey -> { lastSelectedFile, mediaType, queryLabel, chatId, expiresAt }

const MEDIA_EXTS = {
  resume: ['.pdf', '.docx', '.doc', '.txt', '.rtf'],
  photo: ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.bmp', '.gif'],
  pdf: ['.pdf'],
  video: ['.mp4', '.mkv', '.mov', '.avi', '.webm'],
  zip: ['.zip', '.rar', '.7z', '.tar', '.gz'],
  any: ['.pdf', '.docx', '.doc', '.txt', '.rtf', '.xlsx', '.csv', '.pptx', '.jpg', '.jpeg', '.png', '.webp', '.mp4', '.mkv', '.zip', '.rar', '.7z']
};

const deps = {
  sendDocument: null,
  isAuthorizedUser: null,
  extraDirs: []
};

export function configureTelegramFileDeps(patch = {}) {
  Object.assign(deps, patch);
}

function getChatKey(context = {}) {
  return String(context.chatId || context.source || 'default').trim();
}

export function clearPendingTelegramFileState(chatKey = '') {
  if (!chatKey) {
    pendingFileChoices.clear();
    pendingFolderPrompts.clear();
    activeFileTaskContext.clear();
    return;
  }
  pendingFileChoices.delete(String(chatKey));
  pendingFolderPrompts.delete(String(chatKey));
  activeFileTaskContext.delete(String(chatKey));
}

function formatDateDdMmYyyy(ms) {
  const d = new Date(ms);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isSensitiveFileMatch(nameOrQuery) {
  return SENSITIVE_FILE_RX.test(String(nameOrQuery || ''));
}

function detectMediaType(lowText) {
  if (/\b(?:resume|cv|biodata|bio\s*data)\b/i.test(lowText)) return 'resume';
  if (/\b(?:photo|photos|image|images|pic|pics|picture|pictures|selfie|screenshot)\b/i.test(lowText)) return 'photo';
  if (/\b(?:video|videos|clip|clips|movie|mp4|mkv|recording)\b/i.test(lowText)) return 'video';
  if (/\b(?:zip|archive|compressed|rar|7z)\b/i.test(lowText)) return 'zip';
  if (/\bpdf\b/i.test(lowText)) return 'pdf';
  return 'any';
}

export function normalizeTamilPhoneticFileText(rawInput) {
  return toThanglish(String(rawInput || ''))
    .replace(/\br[ie]s(?:i?y(?:oo|u)|u)m[ae]?\b/gi, 'resume')
    .replace(/\btel[ie]?g[ie]?ram\w*\b/gi, 'telegram')
    .replace(/\bp(?:h)?ot+o\w*\b/gi, 'photo')
    .replace(/\bv(?:ee|i)d[ie]yo\w*\b/gi, 'video')
    .replace(/\bp[ie]t[ie]y?ef\w*\b/gi, 'pdf')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseTelegramFileRequest(rawInput, { source = 'orb' } = {}) {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;
  const norm = normalizeTamilPhoneticFileText(raw);
  const low = norm.toLowerCase();

  // Never hijack multi-step browser/WhatsApp/learning commands
  if (/\b(?:leetcode|whatsapp|youtube)\b/i.test(low)) return null;
  if (/(?:-na|-nu|\bmeans\b|என்றால்|என்பது)\s+/iu.test(raw)) return null;

  const hasSendVerb = /\b(?:anuppu|anuppunga|anupu|anupunga|send|share|upload|kodu|kudunga|thaa|thaanga|forward)\b/i.test(low);
  if (!hasSendVerb) return null;

  const mentionsTg = /\b(?:telegram|tg)(?:-(?:la|ku|a))?\b/i.test(low);
  const mentionsFileOrMedia =
    /\b(?:file|files|fail|payil|resume|cv|biodata|pdf|docx|doc|document|documents|photo|photos|image|images|pic|pics|picture|video|videos|zip|rar|7z|notes|spreadsheet|excel|ppt)(?:-(?:a|ai|va|la|ku))?\b/i.test(
      low
    ) || /\.[a-z0-9]{2,5}\b/i.test(low);

  if (!mentionsFileOrMedia) return null;
  if (!mentionsTg && source !== 'telegram') return null;

  const mediaType = detectMediaType(low);

  // Optional folder mention ("Downloads-la irukkura resume anuppu", "Desktop folder-la ...")
  let requestedFolder = '';
  const winPath = raw.match(/([a-zA-Z]:\\[^\n"']+)/);
  if (winPath) {
    requestedFolder = winPath[1].trim();
  } else {
    const fMatch = low.match(/\b(desktop|downloads|documents|pictures|videos|sigma\s*files)\b(?:-?la|\s+folder|\s+irukkura)?/i);
    if (fMatch) requestedFolder = fMatch[1].replace(/\s+/g, ' ').trim();
  }

  let query = norm
    .replace(/[.!?,]+/g, ' ')
    .replace(/([a-zA-Z]:\\[^\n"']+)/g, ' ')
    .replace(/\b(?:en|ennoda|enakku|enaku|dhaan|than|my|the|a|an|that|this|indha|andha|please|pls|bro|macha|machan|machaa|machi|nanba|da|dei|boss|sir|thala)\b/gi, ' ')
    .replace(/(?:^|\s)(?:telegram|tg|file|files|document|documents|folder)(?:-[a-z]+)?(?=\s|$)/gi, ' ')
    .replace(/\b(?:irukkura|irukura|kandupudi|thedu|find|search|panni|send|anuppu|anuppunga|anupu|anupunga|share|upload|kodu|kudunga|thaa|thaanga|in|on|from|to|at)\b/gi, ' ')
    .replace(/-(?:a|ai|va|la|ku|oda)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (mediaType === 'resume' && !query) query = 'resume';

  return {
    mediaType,
    query,
    queryLabel: query || (mediaType === 'any' ? 'file' : mediaType),
    requestedFolder,
    isSensitive: isSensitiveFileMatch(`${raw} ${query}`)
  };
}

function resolveFolderPathFromHint(hint) {
  const clean = String(hint || '').trim().replace(/^["']|["']$/g, '');
  if (!clean) return '';
  if (/^[a-zA-Z]:\\/.test(clean) && fs.existsSync(clean)) return clean;

  const home = os.homedir();
  const map = {
    desktop: [path.join(home, 'Desktop'), path.join(home, 'OneDrive', 'Desktop')],
    downloads: [path.join(home, 'Downloads')],
    documents: [path.join(home, 'Documents'), path.join(home, 'OneDrive', 'Documents')],
    pictures: [path.join(home, 'Pictures'), path.join(home, 'OneDrive', 'Pictures')],
    videos: [path.join(home, 'Videos')],
    'sigma files': [
      path.join(home, 'Sigma Files'),
      path.join(home, 'Desktop', 'Sigma Files'),
      path.join(home, 'Documents', 'Sigma Files'),
      path.join(home, 'Downloads', 'Sigma Files'),
      path.join(DATA_DIR, 'files')
    ]
  };
  const low = toThanglish(clean).toLowerCase().replace(/\s*folder\s*/g, ' ').trim();
  for (const [k, dirs] of Object.entries(map)) {
    if (low.includes(k)) {
      const hit = dirs.find((d) => fs.existsSync(d));
      if (hit) return hit;
    }
  }
  return '';
}

export function searchLaptopFiles({ query = '', mediaType = 'any', customFolder = '', userName = '', extraDirs = [] } = {}) {
  const home = os.homedir();
  const resolvedCustom = resolveFolderPathFromHint(customFolder);

  const defaultRoots = [
    ...(Array.isArray(extraDirs) ? extraDirs : []),
    ...(Array.isArray(deps.extraDirs) ? deps.extraDirs : []),
    resolvedCustom,
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
    path.join(home, 'Downloads'),
    path.join(home, 'Sigma Files'),
    path.join(home, 'Desktop', 'Sigma Files'),
    path.join(home, 'Documents', 'Sigma Files'),
    path.join(home, 'Downloads', 'Sigma Files'),
    path.join(DATA_DIR, 'files'),
    path.join(home, 'OneDrive', 'Desktop'),
    path.join(home, 'OneDrive', 'Documents')
  ];
  if (mediaType === 'photo' || mediaType === 'any') {
    defaultRoots.push(path.join(home, 'Pictures'), path.join(home, 'OneDrive', 'Pictures'));
  }
  if (mediaType === 'video' || mediaType === 'any') {
    defaultRoots.push(path.join(home, 'Videos'));
  }

  const roots = [...new Set(defaultRoots.filter((d) => d && fs.existsSync(d)))];
  const allowedExts = MEDIA_EXTS[mediaType] || MEDIA_EXTS.any;

  const stopTokens = new Set(['photo', 'photos', 'image', 'images', 'pic', 'pics', 'picture', 'video', 'videos', 'zip', 'pdf', 'file', 'files']);
  const rawTokens = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  const specificTokens = rawTokens.filter((t) => !stopTokens.has(t));

  const ownerTokens = String(userName || getSettings().userName || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  if (ownerTokens.includes('shiva') && !ownerTokens.includes('siva')) ownerTokens.push('siva');
  if (ownerTokens.includes('sivakumar')) ownerTokens.push('siva');

  const extBonus = { '.pdf': 24, '.docx': 18, '.doc': 14, '.mp4': 16, '.zip': 16, '.jpg': 16, '.jpeg': 16, '.png': 16 };
  const found = [];
  const seen = new Set();

  for (const root of roots) {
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
        if (/^(?:node_modules|\.git|\$RECYCLE\.BIN|System Volume Information)$/i.test(ent.name) || ent.name.startsWith('~$')) {
          continue;
        }
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        const ext = path.extname(ent.name).toLowerCase();
        if (!allowedExts.includes(ext)) continue;

        let st;
        try {
          st = fs.statSync(full);
          if (!st.isFile() || st.size <= 0) continue;
        } catch {
          continue;
        }

        const dedupeKey = `${ent.name.toLowerCase()}::${st.size}`;
        if (seen.has(dedupeKey)) continue;

        const lowName = ent.name.toLowerCase();
        let score = 0;

        if (mediaType === 'resume') {
          if (!/(?:resume|cv|biodata)/i.test(lowName) && !specificTokens.some((t) => lowName.includes(t))) {
            continue;
          }
          score += /(?:resume|cv)/i.test(lowName) ? 45 : 30;
        } else if (specificTokens.length > 0) {
          let hits = 0;
          for (const tok of specificTokens) {
            if (lowName.includes(tok) || full.toLowerCase().includes(tok)) hits += 1;
          }
          if (!hits) continue;
          score += hits * 35;
        } else {
          // Pure type query like "photo anuppu", "video anuppu", "pdf anuppu", "zip anuppu"
          score += 20;
        }

        // Owner priority boost when searching generic resume/CV without another person's name
        const hasOtherPersonSpecific = specificTokens.some((t) => !/^(?:resume|cv|biodata)$/.test(t));
        const matchesOwner = ownerTokens.some((ot) => lowName.includes(ot));
        if (mediaType === 'resume' && !hasOtherPersonSpecific && matchesOwner) {
          score += 45;
        }

        if (resolvedCustom && full.toLowerCase().startsWith(resolvedCustom.toLowerCase())) {
          score += 20;
        }
        score += extBonus[ext] || 0;

        seen.add(dedupeKey);
        found.push({
          path: full,
          name: ent.name,
          folder: path.dirname(full),
          ext,
          size: st.size,
          mtimeMs: st.mtimeMs,
          dateLabel: formatDateDdMmYyyy(st.mtimeMs),
          sizeLabel: formatSize(st.size),
          matchesOwner,
          score
        });
      }
    }
    walk(root, 0);
  }

  let results = found;
  // If user asked for generic/own resume ("en resume") and owner files exist, filter out other people's resumes
  if (mediaType === 'resume' && !specificTokens.some((t) => !/^(?:resume|cv|biodata)$/.test(t))) {
    const ownerOnly = results.filter((r) => r.matchesOwner);
    if (ownerOnly.length > 0) {
      // Also collapse duplicate .docx when exact same basename .pdf exists in same folder
      const pdfStems = new Set(
        ownerOnly
          .filter((r) => r.ext === '.pdf')
          .map((r) => `${r.folder.toLowerCase()}::${path.basename(r.name, '.pdf').toLowerCase()}`)
      );
      results = ownerOnly.filter((r) => {
        if (r.ext === '.docx' || r.ext === '.doc') {
          const stem = `${r.folder.toLowerCase()}::${path.basename(r.name, r.ext).toLowerCase()}`;
          if (pdfStems.has(stem)) return false;
        }
        return true;
      });
    }
  }

  results.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
  return results;
}

async function compressFileToTempZip(filePath) {
  const tmpDir = path.join(DATA_DIR, 'tmp');
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
  const base = path.basename(filePath, path.extname(filePath)).replace(/[^a-zA-Z0-9._-]/g, '_');
  const zipPath = path.join(tmpDir, `${base}-${Date.now()}.zip`);
  await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Compress-Archive -LiteralPath '${filePath.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`
    ],
    { timeout: 45000, windowsHide: true }
  );
  if (!fs.existsSync(zipPath)) {
    throw new Error('Zip archive create aagala');
  }
  return zipPath;
}

export async function uploadFileToTelegramWithRetry({ chatId = '', filePath, caption, replyToMessageId = '' }) {
  if (typeof deps.sendDocument !== 'function') {
    throw new Error('Telegram document sender configured illa');
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const sent = await deps.sendDocument({
        chatId,
        filePath,
        caption,
        replyToMessageId
      });
      if (sent?.ok) return sent;
      lastErr = new Error('Telegram API ok:true varala');
    } catch (err) {
      lastErr = err;
      console.log(`[SIGMA TG FILE] sendDocument attempt ${attempt} failed: ${err.message}`);
      if (attempt === 1) await new Promise((r) => setTimeout(r, 700));
    }
  }
  throw lastErr || new Error('Telegram file upload failed');
}

function buildCaption(mediaType, fileName) {
  if (mediaType === 'resume') return 'Machan, un resume file.';
  if (mediaType === 'photo') return 'Machan, un photo file.';
  if (mediaType === 'video') return 'Machan, un video file.';
  if (mediaType === 'zip') return 'Machan, un zip file.';
  if (mediaType === 'pdf') return 'Machan, un PDF file.';
  return `Machan, un ${fileName} file.`;
}

export async function sendSelectedFileToTelegram(selected, { mediaType = 'any', chatId = '', replyToMessageId = '', taskId = '', bypassSensitive = false, compressIfLarge = false } = {}) {
  const settings = getSettings();

  // Safety 1: Password / Bank files always require explicit confirmation
  if (!bypassSensitive && isSensitiveFileMatch(selected.name)) {
    const prompt = `Warning machan: "${selected.name}" password / bank file madhiri irukku. Telegram-la anuppava? (aama / illa)`;
    const cfm = createConfirmation({
      taskId,
      kind: 'telegram_sensitive_file',
      prompt,
      execute: async () =>
        sendSelectedFileToTelegram(selected, {
          mediaType,
          chatId,
          replyToMessageId,
          taskId,
          bypassSensitive: true,
          compressIfLarge
        })
    });
    return {
      reply: prompt,
      action: 'awaiting_confirmation',
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind },
      verified: true
    };
  }

  // Size check: > 50 MB -> ask to compress before sending
  if (selected.size > MAX_TELEGRAM_BYTES && !compressIfLarge) {
    const prompt = `File perusu machan (${selected.name} • ${selected.sizeLabel}, 50 MB limit-ku mela). Compress panni anuppava? (aama / illa)`;
    const cfm = createConfirmation({
      taskId,
      kind: 'telegram_compress_file',
      prompt,
      execute: async () =>
        sendSelectedFileToTelegram(selected, {
          mediaType,
          chatId,
          replyToMessageId,
          taskId,
          bypassSensitive: true,
          compressIfLarge: true
        })
    });
    return {
      reply: prompt,
      action: 'awaiting_confirmation',
      pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind },
      verified: true
    };
  }

  let uploadPath = selected.path;
  let tempZip = '';
  try {
    if (selected.size > MAX_TELEGRAM_BYTES && compressIfLarge) {
      tempZip = await compressFileToTempZip(selected.path);
      const zStat = fs.statSync(tempZip);
      if (zStat.size > MAX_TELEGRAM_BYTES) {
        return {
          reply: `Compress panniyum ${formatSize(zStat.size)} irukku machan (50 MB-ku mela). Telegram-la anuppa mudiyadhu.`,
          action: 'telegram_file_too_big',
          verified: false
        };
      }
      uploadPath = tempZip;
    }

    const caption = buildCaption(mediaType, selected.name);
    const sent = await uploadFileToTelegramWithRetry({
      chatId: chatId || settings.telegramUserId,
      filePath: uploadPath,
      caption,
      replyToMessageId
    });
    const chatKey = String(chatId || settings.telegramUserId || 'default').trim();
    activeFileTaskContext.set(chatKey, {
      lastSelectedFile: selected,
      mediaType,
      queryLabel: selected.name,
      chatId: sent.chatId,
      expiresAt: Date.now() + 10 * 60 * 1000
    });
    console.log(`[SIGMA TG FILE] SENT "${sent.fileName}" -> chat=${sent.chatId}`);
    return {
      reply: `Anuppiten machan (${sent.fileName}).`,
      spokenReply: `Anuppiten machan.`,
      action: 'telegram_file_sent',
      sentFile: sent,
      alreadyDeliveredTelegramFile: true,
      verified: true
    };
  } catch (err) {
    const exactErr = err?.tgCode ? `Telegram error ${err.tgCode}: ${err.tgDescription}` : err.message;
    return {
      reply: `Machan, ${exactErr}`,
      action: 'telegram_file_error',
      errorCode: err?.tgCode || 0,
      errorDescription: err?.tgDescription || err.message,
      verified: false
    };
  } finally {
    if (tempZip && fs.existsSync(tempZip)) {
      try { fs.unlinkSync(tempZip); } catch {}
    }
  }
}

function extractOrdinalIndex(normText, maxLen) {
  const s = String(normText || '').toLowerCase().trim();
  const explicitNum = s.match(/(?:^|\s|#)(?:option\s+|number\s+)?(\d{1,2})(?:\b|$)/i);
  if (explicitNum) {
    const idx = Number(explicitNum[1]) - 1;
    if (idx >= 0 && idx < maxLen) return idx;
  }
  const ordinalPatterns = [
    [0, /\b(?:first|1st|farsd|farst|mudhal\w*|muthal\w*|modhal\w*|onnu|onnadhu)\b/i],
    [1, /\b(?:second\w*|2nd|segand\w*|sekand\w*|rend\w*|irand\w*)\b/i],
    [2, /\b(?:third\w*|3rd|thard|moon\w*|moondr\w*)\b/i],
    [3, /\b(?:fourth\w*|4th|naal\w*|naang\w*)\b/i],
    [4, /\b(?:fifth\w*|5th|aindh\w*|anj\w*)\b/i],
    [5, /\b(?:sixth\w*|6th|aar\w*)\b/i],
    [6, /\b(?:seventh\w*|7th|ezh\w*)\b/i],
    [7, /\b(?:eighth\w*|8th|ett\w*)\b/i]
  ];
  for (const [idx, rx] of ordinalPatterns) {
    if (idx < maxLen && rx.test(s)) return idx;
  }
  return -1;
}

function isSelfSendFollowUp(normText) {
  const s = String(normText || '').toLowerCase().trim();
  return (
    /\b(?:enakku|enaku|enakku\s*dhaan|enaku\s*than|enaku\s*dhaan|me|to\s+me|indha\s+chat|inga|here)\b/i.test(s) &&
    /\b(?:anuppu|anupu|anuppunga|send|share|kodu|thaa|dhaan|than|telegram|tg)\b/i.test(s) &&
    !/\b(?:email|mail|gmail|whatsapp)\b/i.test(s)
  );
}

/**
 * Resolve multi-choice selection ("1", "2", "செகண்டா இருக்கு பாரு", filename), self-chat resend, or folder answer.
 */
export async function handlePendingTelegramFileInteraction(rawInput, context = {}) {
  const input = String(rawInput || '').trim();
  if (!input) return null;
  const chatKey = getChatKey(context);
  const now = Date.now();
  const norm = toThanglish(input).toLowerCase().replace(/[.!?,]+/g, ' ').replace(/\s+/g, ' ').trim();

  // 1. Check pending multi-match file choice
  const choiceState = pendingFileChoices.get(chatKey);
  if (choiceState && choiceState.expiresAt > now) {
    if (/^(?:cancel|no|illa|vendam|stop)$/i.test(norm)) {
      pendingFileChoices.delete(chatKey);
      return { reply: 'Sari machan, cancel pannitten.', action: 'telegram_file_cancelled', verified: true };
    }
    let picked = null;
    const ordIdx = extractOrdinalIndex(norm, choiceState.candidates.length);
    if (ordIdx >= 0) {
      picked = choiceState.candidates[ordIdx];
    }
    if (!picked && norm.length >= 3) {
      picked = choiceState.candidates.find((c) => c.name.toLowerCase().includes(norm));
    }
    if (picked) {
      pendingFileChoices.delete(chatKey);
      activeFileTaskContext.set(chatKey, {
        lastSelectedFile: picked,
        mediaType: choiceState.mediaType,
        queryLabel: choiceState.queryLabel,
        chatId: context.chatId || choiceState.chatId,
        expiresAt: now + 10 * 60 * 1000
      });
      return sendSelectedFileToTelegram(picked, {
        mediaType: choiceState.mediaType,
        chatId: context.chatId || choiceState.chatId,
        replyToMessageId: context.replyToMessageId || '',
        taskId: context.taskId || ''
      });
    }
    // Keep choice context alive if user says "enakku dhaan anuppu" instead of dropping to email/Umesh!
    if (isSelfSendFollowUp(norm)) {
      if (choiceState.candidates.length === 1) {
        const only = choiceState.candidates[0];
        pendingFileChoices.delete(chatKey);
        return sendSelectedFileToTelegram(only, {
          mediaType: choiceState.mediaType,
          chatId: context.chatId || choiceState.chatId,
          replyToMessageId: context.replyToMessageId || '',
          taskId: context.taskId || ''
        });
      }
      return {
        reply: `Indha chat-la ungalukku dhaan anuppanum machan — endha number file venum-nu 1-${choiceState.candidates.length} sollunga.`,
        action: 'telegram_file_choose_number',
        verified: true
      };
    }
    // Clear choice state ONLY when user pivots to an unrelated explicit app/web/memory command
    if (/\b(?:open|close|chrome|youtube|leetcode|whatsapp|weather|time|email|mail|gmail|kathukitta|marandhudu|stop|task)\b/i.test(norm)) {
      pendingFileChoices.delete(chatKey);
    } else {
      return {
        reply: `Puriyala machan — 1-${choiceState.candidates.length} number sollunga (illana "first" / "second"), indha Telegram chat-laye anuppiduren.`,
        action: 'telegram_file_choose_number',
        verified: true
      };
    }
  } else if (choiceState) {
    pendingFileChoices.delete(chatKey);
  }

  // 2. Check active last-selected file continuation ("Enaku than telegram la Anupu")
  const prevTask = activeFileTaskContext.get(chatKey);
  if (prevTask && prevTask.expiresAt > now && prevTask.lastSelectedFile && isSelfSendFollowUp(norm)) {
    return sendSelectedFileToTelegram(prevTask.lastSelectedFile, {
      mediaType: prevTask.mediaType,
      chatId: context.chatId || prevTask.chatId,
      replyToMessageId: context.replyToMessageId || '',
      taskId: context.taskId || ''
    });
  }

  // 2. Check pending folder clarification ("machan, resume file kandupudikka mudiyala, endha folder-la irukku?")
  const folderState = pendingFolderPrompts.get(chatKey);
  if (folderState && folderState.expiresAt > now) {
    if (/^(?:cancel|no|illa|vendam|leave it)$/i.test(norm)) {
      pendingFolderPrompts.delete(chatKey);
      return { reply: 'Sari machan.', action: 'telegram_file_cancelled', verified: true };
    }
    const resolvedDir = resolveFolderPathFromHint(input);
    if (resolvedDir || /^[a-zA-Z]:\\/.test(input)) {
      pendingFolderPrompts.delete(chatKey);
      return executeTelegramFileSendRequest(
        {
          mediaType: folderState.mediaType,
          query: folderState.query,
          queryLabel: folderState.queryLabel,
          requestedFolder: resolvedDir || input.trim(),
          isSensitive: isSensitiveFileMatch(folderState.query)
        },
        context
      );
    }
    pendingFolderPrompts.delete(chatKey);
  } else if (folderState) {
    pendingFolderPrompts.delete(chatKey);
  }

  return null;
}

export async function executeTelegramFileSendRequest(reqInfo, context = {}) {
  const settings = getSettings();
  const chatId = String(context.chatId || settings.telegramUserId || '').trim();
  const chatKey = getChatKey(context);

  // Security Guard: If from Telegram, verify user ID matches configured owner ID
  if (context.source === 'telegram' && typeof deps.isAuthorizedUser === 'function') {
    if (!deps.isAuthorizedUser(context.fromId || chatId, settings.telegramUserId)) {
      return {
        reply: 'Unauthorized Telegram user — file send blocked.',
        action: 'telegram_file_unauthorized',
        verified: false
      };
    }
  }

  if (!String(settings.telegramBotToken || '').trim() || !chatId) {
    return {
      reply: 'Telegram Bot Token அல்லது User ID Settings-ல save பண்ணுங்க bro — appuram file அனுப்புறேன்.',
      action: 'telegram_file_unconfigured',
      verified: false
    };
  }

  const matches = searchLaptopFiles({
    query: reqInfo.query,
    mediaType: reqInfo.mediaType,
    customFolder: reqInfo.requestedFolder,
    userName: settings.userName
  });

  if (matches.length === 0) {
    pendingFolderPrompts.set(chatKey, {
      mediaType: reqInfo.mediaType,
      query: reqInfo.query,
      queryLabel: reqInfo.queryLabel,
      chatId,
      replyToMessageId: context.replyToMessageId || '',
      expiresAt: Date.now() + 5 * 60 * 1000
    });
    return {
      reply: `Machan, ${reqInfo.queryLabel} file kandupudikka mudiyala, endha folder-la irukku?`,
      action: 'telegram_file_not_found',
      verified: false
    };
  }

  if (matches.length === 1) {
    return sendSelectedFileToTelegram(matches[0], {
      mediaType: reqInfo.mediaType,
      chatId,
      replyToMessageId: context.replyToMessageId || '',
      taskId: context.taskId || ''
    });
  }

  // Multiple matches: filter if resume matches owner name + show name & date list to choose
  const topList = matches.slice(0, 8);
  pendingFileChoices.set(chatKey, {
    candidates: topList,
    mediaType: reqInfo.mediaType,
    queryLabel: reqInfo.queryLabel,
    chatId,
    replyToMessageId: context.replyToMessageId || '',
    expiresAt: Date.now() + 5 * 60 * 1000
  });

  const lines = topList.map((f, i) => `${i + 1}. ${f.name} (${f.dateLabel} • ${f.sizeLabel})`);
  return {
    reply: `Machan, neraya ${reqInfo.queryLabel} files irukku — edha anuppanum number sollunga:\n${lines.join('\n')}`,
    action: 'telegram_file_choose',
    candidates: topList,
    verified: true
  };
}
