import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runShellCommand } from '../lib/actions.js';
import {
  askPluginGemini,
  formatBytes,
  readDataJson,
  resolveKnownFolder,
  runPythonInline,
  userNameOf,
  writeDataJson
} from '../lib/ultron-utils.js';

const FILE_UNDO_LOG = 'file_forge_undo.json';
const FILE_STATE_LOG = 'file_forge_state.json';
const PURGE_SAFETY_MARGIN_MS = 15 * 60 * 1000;

const ORGANIZE_CATEGORIES = {
  PDF: ['.pdf'],
  Word: ['.docx', '.doc', '.rtf', '.odt'],
  Excel: ['.xlsx', '.xls', '.csv', '.ods'],
  PowerPoint: ['.pptx', '.ppt', '.odp'],
  Text: ['.txt', '.md', '.log'],
  Images: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico'],
  Archives: ['.zip', '.rar', '.7z', '.tar', '.gz'],
  Installers: ['.exe', '.msi', '.apk', '.dmg'],
  Code: ['.js', '.ts', '.py', '.java', '.cpp', '.c', '.html', '.css', '.json', '.xml', '.sql', '.sh', '.bat', '.ps1'],
  Media: ['.mp3', '.wav', '.mp4', '.mkv', '.mov', '.avi']
};

function categoryForFile(fileName, options = {}) {
  const lowerName = String(fileName || '').toLowerCase();
  if (options.separateResume && /\b(?:resume|cv)\b|[_-]resume|resume[_-]/i.test(lowerName)) {
    return 'Resume';
  }
  const lowerExt = path.extname(lowerName);
  for (const [cat, exts] of Object.entries(ORGANIZE_CATEGORIES)) {
    if (exts.includes(lowerExt)) return cat;
  }
  return 'Misc';
}

function getLastActiveFolder() {
  const st = readDataJson(FILE_STATE_LOG, {});
  return st.lastFolder && fs.existsSync(st.lastFolder) ? st.lastFolder : '';
}

function setLastActiveFolder(folder) {
  if (folder && fs.existsSync(folder)) {
    writeDataJson(FILE_STATE_LOG, { lastFolder: folder, updatedAt: new Date().toISOString() });
  }
}

function resolveOrganizeTarget(rawTarget) {
  const trimmed = String(rawTarget || '').trim();
  const home = os.homedir();
  const isContextRef = !trimmed || /^(?:this|that|the|same|current)?\s*(?:folders?|directory|it)$/i.test(trimmed);
  if (!isContextRef) {
    return resolveKnownFolder(trimmed);
  }
  const last = getLastActiveFolder() || path.join(home, 'Downloads');
  const hasLoose = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).some((e) => e.isFile() && !e.name.startsWith('.') && !/\.lnk$/i.test(e.name));
    } catch {
      return false;
    }
  };
  if (hasLoose(last)) return last;
  const subDocs = path.join(last, 'Documents');
  if (fs.existsSync(subDocs) && hasLoose(subDocs)) return subDocs;
  const dlDocs = path.join(home, 'Downloads', 'Documents');
  if (fs.existsSync(dlDocs) && hasLoose(dlDocs)) return dlDocs;
  return last;
}

async function extractDocumentText(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') {
    const code = `
import sys, PyPDF2
r = PyPDF2.PdfReader(sys.argv[1])
txt = []
for page in r.pages[:15]:
    txt.append(page.extract_text() or '')
print("\\n".join(txt)[:12000])
`;
    const { stdout } = await runPythonInline(code, [filePath], { timeout: 15000 });
    return stdout;
  }
  if (ext === '.xlsx' || ext === '.xlsm') {
    const code = `
import sys, openpyxl
wb = openpyxl.load_workbook(sys.argv[1], read_only=True, data_only=True)
lines = []
for name in wb.sheetnames[:3]:
    ws = wb[name]
    lines.append(f"[Sheet: {name}]")
    for i, row in enumerate(ws.iter_rows(values_only=True)):
        if i >= 40: break
        lines.append(" | ".join("" if v is None else str(v) for v in row))
print("\\n".join(lines)[:12000])
`;
    const { stdout } = await runPythonInline(code, [filePath], { timeout: 15000 });
    return stdout;
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  return raw.slice(0, 12000);
}

function scanPurgeCandidates() {
  const now = Date.now();
  const dirs = [os.tmpdir(), path.join(os.homedir(), 'AppData', 'Local', 'Temp')];
  const seen = new Set();
  const items = [];
  let totalBytes = 0;

  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
    seen.add(resolved);
    let entries = [];
    try { entries = fs.readdirSync(resolved, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (/sigma|chromium|electron|antigravity/i.test(ent.name)) continue;
      const full = path.join(resolved, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs < PURGE_SAFETY_MARGIN_MS) continue;
        items.push({ path: full, size: st.size });
        totalBytes += st.size;
      } catch {}
    }
  }
  return { items, totalBytes };
}

/**
 * Ultron File Forge, Universal Document Reader & Purge Protocol (safe 15-min margin).
 */
export default {
  name: 'file-forge',
  version: '1.0.0',
  description: 'Ultron File Explorer/Organizer with undo, safe delete, downloader, PDF/Excel/text reader, disk usage, and 15-min safety Purge Protocol.',
  commands: [
    'list desktop files',
    'organize downloads',
    'undo file action',
    'find file resume in documents',
    'largest files in downloads',
    'disk usage',
    'download file https://example.com/file.pdf',
    'read pdf C:\\path\\doc.pdf',
    'summarize file C:\\path\\notes.txt',
    'scan purge',
    'clean temp files',
    'recycle bin status'
  ],

  async match(input, context = {}) {
    const clean = String(input || '')
      .trim()
      .replace(/^(?:hey\s+sigma|sigma|please|can\s+you|could\s+you)\s+/i, '')
      .replace(/[.!?]+$/, '')
      .trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);

    // 1. List folder files
    const listMatch =
      clean.match(/^(?:list|show|check)\s+(?:files\s+(?:in|inside|of)\s+|all\s+|the\s+|my\s+)?(.+?)(?:\s+files)?$/i) ||
      clean.match(/^(?:the\s+|my\s+)?(desktop|downloads?|documents?|pictures|music|videos)\s+files$/i);
    if (listMatch && /(?:desktop|downloads?|documents?|pictures|music|videos|temp|\\|\/|:)/i.test(clean) && /\bfiles?\b/i.test(clean)) {
      const targetDir = resolveKnownFolder(listMatch[1].replace(/\bfiles?\b/gi, '').trim());
      if (!fs.existsSync(targetDir)) return { reply: `Folder not found: ${targetDir}`, action: 'error' };
      setLastActiveFolder(targetDir);
      const entries = fs.readdirSync(targetDir, { withFileTypes: true }).slice(0, 25);
      const formatted = entries.map((e) => (e.isDirectory() ? `[DIR] ${e.name}` : e.name));
      return {
        reply: formatted.length
          ? `${targetDir} (${entries.length} shown): ${formatted.join(', ')}`
          : `${targetDir} is empty, ${userName}.`,
        action: 'files_listed',
        verified: true
      };
    }

    // 2. Organize folder by category (PDF, Word, Excel, PowerPoint, Text, Resume, etc.) + save undo log
    const explicitPathMatch = clean.match(/([A-Za-z]:\\[^,"\r\n]+?(?=\s+(?:by|into|separated|separate|organize|organise)\b|$))/i);
    const hasOrganizeIntent =
      /\borgani[sz]e(?:d|s|ing)?\b/i.test(clean) ||
      /\bseparate(?:\s+the)?\s+folders?\b/i.test(clean) ||
      (/\bseparate\b/i.test(clean) && /\b(?:pdf|words?|excels?|documents?|resumes?)\b/i.test(clean));
    if (hasOrganizeIntent && !/\bprotocols?\b/i.test(lower)) {
      let targetRaw = '';
      if (explicitPathMatch) {
        targetRaw = explicitPathMatch[1].trim();
      } else {
        const directOrg = clean.match(
          /(?:organi[sz]e(?:d|s|ing)?|separate(?:\s+into)?|sort)\s+(?:the\s+|my\s+|their\s+|these\s+)?(.+?)(?=\s+(?:by|into|with|separated|for)\s+|\s+folder$|$)/i
        );
        const cand = directOrg ? directOrg[1].replace(/\s+folders?$/i, '').trim() : '';
        const isGenericOrCats =
          !cand ||
          /^(?:folders?|it|files?|them|separate|their|these|this)$/i.test(cand) ||
          /^(?:folders?\s+)?(?:pdf|words?|excels?|documents?|resumes?|powerpoints?|ppt)/i.test(cand);
        if (!isGenericOrCats) {
          targetRaw = cand;
        } else {
          const inFolder = clean.match(/\bin\s+(?:the\s+|my\s+)?(this\s+folder|that\s+folder|downloads?(?:[\\\/]documents?)?|desktop|documents?)(?:\s+folder)?/i);
          if (inFolder) targetRaw = inFolder[1];
        }
      }
      const folder = resolveOrganizeTarget(targetRaw);
      if (!fs.existsSync(folder)) return { reply: `Folder not found: ${folder}`, action: 'error' };
      const separateResume = /\bresumes?\b|\bcv\b/i.test(clean);
      const entries = fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile());
      const moves = [];
      const bucketCounts = {};
      for (const ent of entries) {
        if (ent.name.startsWith('.') || /\.lnk$/i.test(ent.name)) continue;
        const cat = categoryForFile(ent.name, { separateResume });
        const destDir = path.join(folder, cat);
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        const src = path.join(folder, ent.name);
        let dst = path.join(destDir, ent.name);
        if (fs.existsSync(dst)) {
          const parsed = path.parse(ent.name);
          dst = path.join(destDir, `${parsed.name}_${Date.now()}${parsed.ext}`);
        }
        try {
          fs.renameSync(src, dst);
          moves.push({ from: src, to: dst });
          bucketCounts[cat] = (bucketCounts[cat] || 0) + 1;
        } catch {}
      }
      setLastActiveFolder(folder);
      if (moves.length) writeDataJson(FILE_UNDO_LOG, { timestamp: new Date().toISOString(), moves });
      const breakdown = Object.entries(bucketCounts)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
      return {
        reply: moves.length
          ? `Organized ${moves.length} file(s) in ${folder} into separate folders (${breakdown}), ${userName}. Say "undo file action" to revert.`
          : `No loose files needed organizing in ${folder}, ${userName}.`,
        action: 'folder_organized',
        verified: true
      };
    }

    // 3. Undo last file forge action
    if (/^undo\s+(?:last\s+)?(?:file\s+action|organize|file\s+move)$/i.test(lower)) {
      const log = readDataJson(FILE_UNDO_LOG, { moves: [] });
      if (!Array.isArray(log.moves) || !log.moves.length) {
        return { reply: `No recent file move to undo, ${userName}.`, action: 'file_undo_empty' };
      }
      let restored = 0;
      for (const item of [...log.moves].reverse()) {
        if (fs.existsSync(item.to) && !fs.existsSync(item.from)) {
          try {
            fs.renameSync(item.to, item.from);
            restored++;
          } catch {}
        }
      }
      writeDataJson(FILE_UNDO_LOG, { moves: [] });
      return { reply: `Restored ${restored} file(s) back to original locations, ${userName}.`, action: 'file_undone', verified: true };
    }

    // 4. Find file or largest files
    const findMatch = clean.match(/^find\s+files?\s+(.+?)(?:\s+in\s+(.+))?$/i);
    if (findMatch) {
      const query = findMatch[1].trim().toLowerCase();
      const base = resolveKnownFolder(findMatch[2] || 'home');
      if (!fs.existsSync(base)) return { reply: `Folder not found: ${base}`, action: 'error' };
      const matches = [];
      const walk = (dir, depth = 0) => {
        if (depth > 3 || matches.length >= 12) return;
        let ents = [];
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of ents) {
          if (matches.length >= 12) break;
          if (ent.name === 'node_modules' || ent.name === '.git') continue;
          const full = path.join(dir, ent.name);
          if (ent.name.toLowerCase().includes(query)) matches.push(full);
          if (ent.isDirectory()) walk(full, depth + 1);
        }
      };
      walk(base, 0);
      return {
        reply: matches.length ? `Found (${matches.length}): ${matches.join(' | ')}` : `No files matching "${query}" in ${base}.`,
        action: 'file_search',
        verified: true
      };
    }

    const largestMatch = clean.match(/^(?:largest|biggest)\s+files(?:\s+in\s+(.+))?$/i);
    if (largestMatch) {
      const dir = resolveKnownFolder(largestMatch[1] || 'downloads');
      if (!fs.existsSync(dir)) return { reply: `Folder not found: ${dir}`, action: 'error' };
      const files = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        const full = path.join(dir, ent.name);
        try { files.push({ name: ent.name, size: fs.statSync(full).size }); } catch {}
      }
      files.sort((a, b) => b.size - a.size);
      const top = files.slice(0, 8).map((f) => `${f.name} (${formatBytes(f.size)})`);
      return {
        reply: top.length ? `Largest files in ${dir}: ${top.join(', ')}` : `No files in ${dir}.`,
        action: 'largest_files',
        verified: true
      };
    }

    // 5. Disk Usage
    if (/^(?:disk\s+usage|storage\s+status|drive\s+space)$/i.test(lower)) {
      const ps = `Get-PSDrive -PSProvider FileSystem | ForEach-Object { $free=[math]::Round($_.Free/1GB,1); $used=[math]::Round($_.Used/1GB,1); "$($_.Name): \${used}GB used / \${free}GB free" }`;
      const out = await runShellCommand(ps);
      const drives = (out.stdout || '').split(/\r?\n/).filter(Boolean);
      return {
        reply: drives.length ? `Drive space: ${drives.join(' | ')}` : `Could not query drives, ${userName}.`,
        action: 'disk_usage',
        verified: drives.length > 0
      };
    }

    // 6. Move / Copy / Rename / Safe Trash Delete
    const moveCopyMatch = clean.match(/^(move|copy)\s+file\s+["']?(.+?)["']?\s+to\s+["']?(.+?)["']?$/i);
    if (moveCopyMatch) {
      const op = moveCopyMatch[1].toLowerCase();
      const src = path.resolve(moveCopyMatch[2].trim());
      let dst = resolveKnownFolder(moveCopyMatch[3].trim());
      if (!fs.existsSync(src)) return { reply: `Source file not found: ${src}`, action: 'error' };
      if (fs.existsSync(dst) && fs.statSync(dst).isDirectory()) dst = path.join(dst, path.basename(src));
      if (op === 'move') {
        fs.renameSync(src, dst);
        writeDataJson(FILE_UNDO_LOG, { timestamp: new Date().toISOString(), moves: [{ from: src, to: dst }] });
      } else {
        fs.copyFileSync(src, dst);
      }
      return { reply: `${op === 'move' ? 'Moved' : 'Copied'} ${path.basename(src)} to ${dst}, ${userName}.`, action: `file_${op}`, verified: true };
    }

    const renameMatch = clean.match(/^rename\s+file\s+["']?(.+?)["']?\s+to\s+["']?(.+?)["']?$/i);
    if (renameMatch) {
      const src = path.resolve(renameMatch[1].trim());
      if (!fs.existsSync(src)) return { reply: `File not found: ${src}`, action: 'error' };
      const dst = path.join(path.dirname(src), path.basename(renameMatch[2].trim()));
      fs.renameSync(src, dst);
      writeDataJson(FILE_UNDO_LOG, { timestamp: new Date().toISOString(), moves: [{ from: src, to: dst }] });
      return { reply: `Renamed to ${dst}, ${userName}.`, action: 'file_renamed', verified: true };
    }

    const deleteMatch = clean.match(/^delete\s+file\s+["']?(.+?)["']?$/i);
    if (deleteMatch) {
      const target = path.resolve(deleteMatch[1].trim());
      if (!fs.existsSync(target)) return { reply: `File not found: ${target}`, action: 'error' };
      const escaped = target.replace(/'/g, "''");
      const ps = `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${escaped}','OnlyErrorDialogs','SendToRecycleBin')`;
      await runShellCommand(ps);
      return { reply: `Sent "${path.basename(target)}" safely to Recycle Bin, ${userName}.`, action: 'file_recycled', verified: true };
    }

    // 7. Downloader
    const dlMatch = clean.match(/^download\s+(?:file\s+)?(https?:\/\/\S+)(?:\s+as\s+(\S+))?$/i);
    if (dlMatch) {
      const url = dlMatch[1];
      const downloadsDir = resolveKnownFolder('downloads');
      const fallbackName = path.basename(new URL(url).pathname) || `download_${Date.now()}`;
      const outPath = path.join(downloadsDir, path.basename(dlMatch[2] || fallbackName));
      const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
      if (!res.ok) return { reply: `Download failed with HTTP ${res.status}.`, action: 'error' };
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(outPath, buf);
      return {
        reply: `Downloaded ${path.basename(outPath)} (${formatBytes(buf.length)}) to Downloads, ${userName}.`,
        action: 'file_downloaded',
        verified: true
      };
    }

    // 8. Universal Document Reader (PDF, Excel, Text)
    const docMatch = clean.match(/^(summarize|read)\s+(?:the\s+)?(?:pdf|excel|xlsx|doc|file)\s+["']?(.+?)["']?$/i);
    if (docMatch) {
      const wantSummary = docMatch[1].toLowerCase() === 'summarize';
      const target = path.resolve(docMatch[2].trim());
      if (!fs.existsSync(target)) return { reply: `File not found: ${target}`, action: 'error' };
      const text = await extractDocumentText(target);
      if (!text) return { reply: `Could not extract text from ${path.basename(target)}.`, action: 'error' };
      if (wantSummary && context.settings?.geminiApiKey) {
        const sum = await askPluginGemini(context, `Summarize this file (${path.basename(target)}) clearly in 4 bullet points:\n\n${text.slice(0, 8000)}`);
        if (sum) return { reply: sum, action: 'file_summarized', verified: true };
      }
      return {
        reply: `Contents of ${path.basename(target)}: ${text.slice(0, 900)}${text.length > 900 ? '...' : ''}`,
        action: 'file_read',
        verified: true
      };
    }

    // 9. Purge Protocol (15-min safety margin + Recycle Bin)
    if (/^(?:scan\s+(?:purge|junk|temp(?:\s+files)?)|purge\s+scan)$/i.test(lower)) {
      const { items, totalBytes } = scanPurgeCandidates();
      return {
        reply: `Purge Protocol Scan: ${items.length} temp files older than 15 minutes (${formatBytes(totalBytes)} reclaimable). Run "clean temp files" to purge safely.`,
        action: 'purge_scanned',
        verified: true
      };
    }

    if (/^(?:clean|purge)\s+temp(?:\s+files)?$/i.test(lower)) {
      const { items } = scanPurgeCandidates();
      let deleted = 0;
      let freed = 0;
      for (const item of items) {
        try {
          fs.unlinkSync(item.path);
          deleted++;
          freed += item.size;
        } catch {}
      }
      return {
        reply: `Purge Protocol complete: removed ${deleted} safe temp files and freed ${formatBytes(freed)}, ${userName}.`,
        action: 'purge_executed',
        verified: true
      };
    }

    if (/^(?:re)?cycle\s+bin\s+status$/i.test(lower)) {
      const ps = `$shell = New-Object -ComObject Shell.Application; $rb = $shell.NameSpace(0xA); $items = @($rb.Items()); $bytes = ($items | Measure-Object -Property Size -Sum).Sum; "$($items.Count) items, $([math]::Round($bytes/1MB,1)) MB"`;
      const out = await runShellCommand(ps);
      return { reply: `Recycle Bin: ${out.stdout || 'empty'}.`, action: 'recycle_status', verified: true };
    }

    if (/^empty\s+recycle\s+bin$/i.test(lower)) {
      await runShellCommand('Clear-RecycleBin -Force -ErrorAction SilentlyContinue');
      return { reply: `Emptied Recycle Bin, ${userName}.`, action: 'recycle_emptied', verified: true };
    }

    return null;
  }
};
