import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, ROOT_DIR } from './storage.js';

const execFileAsync = promisify(execFile);
const INPUT_SCRIPT = path.join(ROOT_DIR, 'scripts', 'freefall_input.py');
const POINTER_SCRIPT = path.join(ROOT_DIR, 'scripts', 'sigma_pointer.py');
const SIRI_ORB_SCRIPT = path.join(ROOT_DIR, 'scripts', 'sigma_siri_orb.py');
const CAPTURE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'screen_capture.py');
const WORKFLOWS_FILE = path.join(DATA_DIR, 'workflows.json');

let rememberedFile = null;

function createPythonJsonDaemon(scriptArgs, timeoutErrMsg = 'Python worker timed out') {
  let proc = null;
  let queue = Promise.resolve();
  let resolvers = [];
  let stdoutBuf = '';

  const reset = (errMsg = 'Worker exited') => {
    const pending = resolvers.splice(0);
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(new Error(errMsg));
    }
    stdoutBuf = '';
    proc = null;
  };

  const stop = () => {
    if (!proc) return;
    const target = proc;
    reset('Worker stopped');
    try { target.kill(); } catch {}
  };

  const ensure = () => {
    if (proc && !proc.killed && proc.exitCode === null) return proc;
    const child = spawn('python', ['-u', ...scriptArgs], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    proc = child;
    stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const waiter = resolvers.shift();
        if (!waiter) continue;
        clearTimeout(waiter.timer);
        try {
          waiter.resolve(JSON.parse(line));
        } catch (err) {
          waiter.reject(err);
        }
      }
    });
    child.on('exit', () => {
      if (proc === child) reset('Worker closed');
    });
    child.on('error', (err) => {
      if (proc === child) reset(err.message);
    });
    return child;
  };

  const send = (payload) => {
    const runOnce = () =>
      new Promise((resolve, reject) => {
        const child = ensure();
        const timer = setTimeout(() => {
          const idx = resolvers.findIndex((x) => x.timer === timer);
          if (idx >= 0) resolvers.splice(idx, 1);
          stop();
          reject(new Error(timeoutErrMsg));
        }, 8000);
        resolvers.push({ resolve, reject, timer });
        try {
          child.stdin.write(`${JSON.stringify(payload)}\n`);
        } catch (err) {
          clearTimeout(timer);
          const idx = resolvers.findIndex((x) => x.timer === timer);
          if (idx >= 0) resolvers.splice(idx, 1);
          stop();
          reject(err);
        }
      });

    const next = queue.then(runOnce, runOnce);
    queue = next.catch(() => {});
    return next;
  };

  return { send, stop };
}

const freefallDaemon = createPythonJsonDaemon([INPUT_SCRIPT, '--daemon'], 'Freefall input timed out');
const sigmaPointerDaemon = createPythonJsonDaemon([POINTER_SCRIPT], 'SIGMA pointer overlay timed out');
const siriOrbDaemon = createPythonJsonDaemon([SIRI_ORB_SCRIPT], 'SIGMA Siri orb timed out');

export function stopSigmaPointerWorker() {
  sigmaPointerDaemon.stop();
}

export function stopSiriOrbWorker() {
  siriOrbDaemon.stop();
}

export function stopFreefallWorker() {
  freefallDaemon.stop();
  sigmaPointerDaemon.stop();
  siriOrbDaemon.stop();
}

export function runFreefallInput(payload) {
  return freefallDaemon.send(payload);
}

export function runSigmaPointer(payload) {
  return sigmaPointerDaemon.send(payload);
}

export function runSiriOrb(payload) {
  return siriOrbDaemon.send(payload);
}

export function getUserFolder(name) {
  const home = os.homedir();
  const map = {
    desktop: path.join(home, 'Desktop'),
    downloads: path.join(home, 'Downloads'),
    documents: path.join(home, 'Documents'),
    pictures: path.join(home, 'Pictures'),
    videos: path.join(home, 'Videos')
  };
  return map[String(name || '').toLowerCase()] || null;
}

export function translateMultilingualCommand(rawInput) {
  let s = String(rawInput || '').trim();
  if (!s) return s;

  const exact = {
    'neeche karo': 'scroll down',
    'neeche scroll karo': 'scroll down',
    'niche scroll karo': 'scroll down',
    'scroll down karo': 'scroll down',
    'upar karo': 'scroll up',
    'upar scroll karo': 'scroll up',
    'scroll up karo': 'scroll up',
    'नीचे करो': 'scroll down',
    'नीचे स्क्रॉल करो': 'scroll down',
    'ऊपर करो': 'scroll up',
    'ऊपर स्क्रॉल करो': 'scroll up',
    'keela scroll pannu': 'scroll down',
    'mela scroll pannu': 'scroll up',
    'agla tab': 'next tab',
    'pichla tab': 'previous tab',
    'naya tab': 'new tab',
    'new tab open pannu': 'new tab',
    'left click': 'click',
    'left click karo': 'click',
    'click karo': 'click',
    'right click karo': 'right click',
    'double click karo': 'double click',
    'desktop dikhao': 'show desktop',
    'desktop dikha do': 'show desktop',
    'desktop kaatu': 'show desktop',
    'windows d dabao': 'show desktop',
    'win d dabao': 'show desktop',
    'screenshot lo': 'take screenshot',
    'screenshot le lo': 'take screenshot',
    'screenshot edu': 'take screenshot',
    'स्क्रीनशॉट लो': 'take screenshot',
    'स्क्रीनशॉट ले लो': 'take screenshot'
  };

  const lowerClean = s.toLowerCase().replace(/[.!?।]+$/u, '').trim();
  if (exact[lowerClean]) return exact[lowerClean];

  // Hinglish / Thanglish window snap: "<app> ko left/right side mein laga do"
  const snapHi = s.match(
    /^(?:snap\s+|move\s+|put\s+)?([a-z0-9 ]+?)\s+(?:ko\s+|ki\s+window\s+ko\s+)?(?:(?:minimize|chhota)\s+(?:karke|kar\s+ke)\s+)?(?:to\s+|on\s+)?(?:the\s+)?(left|right)(?:\s+side|\s+half)?(?:\s+mein|\s+me|\s+par|\s+pe)?(?:\s+laga\s+do|\s+laga\s+de|\s+kar\s+do|\s+rakho)[.!?।]*$/i
  );
  if (snapHi) {
    return `snap ${snapHi[1].trim()} ${snapHi[2].toLowerCase()}`;
  }

  // Hinglish window state: "<app> ko minimize/maximize/restore/band kar do"
  const winHi = s.match(
    /^([a-z0-9 ]+?)\s+(?:ko\s+|को\s+)?(band|close|minimize|minimise|maximize|maximise|restore|बंद)(?:\s+kar\s+do|\s+kar\s+de|\s+karo|\s+कर\s+दो|\s+करो)?[.!?।]*$/i
  );
  if (winHi) {
    const verb = /^(band|बंद)$/i.test(winHi[2]) ? 'close' : winHi[2].toLowerCase().replace('ise', 'ize');
    return `${verb} ${winHi[1].trim()}`;
  }

  // Hinglish / Thanglish open & type
  s = s
    .replace(
      /^([a-z0-9 ]+?)\s+(?:ko\s+|को\s+)?(?:kholo|khol\s+lo|khol\s+do|open\s+karo|open\s+kar\s+do|open\s+pannu|खोलो|खोल\s+दो)(?=\s|$|[,.!?।])/i,
      'open $1'
    )
    .replace(/^(?:likho|लिखो|type\s+karo|type\s+pannu)\s+/i, 'type ')
    .replace(/^(?:youtube|you\s+tube)\s+(?:par|pe|mein|me|la)\s+(.+?)\s+(?:search\s+karo|search\s+kar\s+do|chalao|play\s+karo|thedu)[.!?।]*$/i, 'search youtube for $1')
    .replace(/^google\s+(?:par|pe|mein|me|la)\s+(.+?)\s+(?:search\s+karo|search\s+kar\s+do|thedu)[.!?।]*$/i, 'search $1')
    .replace(/^screenshot\s+(?:ko\s+|to\s+)?(desktop|downloads|pictures|documents)\s+(?:mein|me|pe|par)\s+save\s+(?:kar\s+do|karo|kar\s+de)[.!?।]*$/i, 'screenshot to $1');

  if (!/^(?:type|likho)\s+/i.test(s)) {
    s = s.replace(/\s+(?:pannu|podu|karo|kar\s+do|kar\s+de|kar\s+le)[.!?।]*$/i, '');
  }

  return s.trim();
}

const CHAIN_VERB_RE = /^(?:open|launch|start|type|click|double[\s-]click|right[\s-]click|scroll|snap|put|move|minimize|minimise|maximize|maximise|restore|close|search|play|take\s+(?:a\s+)?screenshot|save\s+(?:a\s+)?screenshot|screenshot|attach|select\s+file|choose\s+file|show\s+desktop|press|wait|new\s+tab|next\s+tab|previous\s+tab|close\s+tab|zoom\s+in|zoom\s+out|paste|copy|likho)\b/i;

export function splitChainedSteps(rawInput) {
  let clean = String(rawInput || '').trim();
  if (!clean) return [];
  // Normalize numbered steps like "1 open whatsapp 2 search varun 3 send"
  clean = clean.replace(/(?:^|\s)(?:step\s*)?\d+[.)]?\s+(?=(?:open|launch|start|search|type|click|send|scroll|snap|close|press|wait)\b)/gi, '; ').replace(/^;\s*/, '');
  clean = clean.replace(
    /^((?:take\s+(?:a\s+)?)?screenshot|show\s+(?:the\s+)?desktop)\s+(?=(?:open|launch|snap|type|scroll)\b)/i,
    '$1; '
  );
  // Split on explicit delimiters `;`, ` then `, ` aur `, ` phir `, or ` and ` when right side starts with a known command verb
  const tokens = clean.split(/\s*(?:;|\b(?:then|aur|phir)\b|\band\b)\s*/i);
  if (tokens.length <= 1) return [clean];

  const steps = [];
  let buf = tokens[0];
  for (let i = 1; i < tokens.length; i++) {
    const next = tokens[i].trim();
    if (!next) continue;
    if (CHAIN_VERB_RE.test(next)) {
      steps.push(buf.trim());
      buf = next;
    } else {
      buf = `${buf} and ${next}`;
    }
  }
  if (buf.trim()) steps.push(buf.trim());

  if (steps.length <= 1) return [clean];

  // Expand "open youtube and search lofi" or "open notepad and type hello"
  return steps.map((step) => {
    if (/^search\s+(?!youtube\b|google\b)(.+)$/i.test(step) && /\byoutube\b/i.test(steps[0])) {
      return `search youtube for ${step.replace(/^search\s+(?:for\s+)?/i, '').trim()}`;
    }
    return step;
  });
}

export async function saveScreenshotToDisk(folderName = '') {
  const folder = String(folderName || '').trim().toLowerCase();
  const baseDir = folder && getUserFolder(folder) ? getUserFolder(folder) : path.join(getUserFolder('pictures'), 'Sigma');
  fs.mkdirSync(baseDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outPath = path.join(baseDir, `Sigma-${stamp}.png`);

  await execFileAsync('python', [CAPTURE_SCRIPT, 'full', '1920', outPath], {
    timeout: 10000,
    windowsHide: true
  });

  if (!fs.existsSync(outPath)) {
    throw new Error('Screenshot file was not written.');
  }
  rememberedFile = { path: outPath, name: path.basename(outPath), savedAt: Date.now() };
  return rememberedFile;
}

export function getRememberedFile() {
  if (!rememberedFile || !fs.existsSync(rememberedFile.path)) return null;
  return rememberedFile;
}

export function clearRememberedFile() {
  rememberedFile = null;
}

export function selectTaskFileByName(nameQuery) {
  const q = String(nameQuery || '').trim();
  if (!q) return null;
  if (path.isAbsolute(q) && fs.existsSync(q) && fs.statSync(q).isFile()) {
    rememberedFile = { path: q, name: path.basename(q), savedAt: Date.now() };
    return rememberedFile;
  }
  for (const key of ['desktop', 'downloads', 'documents', 'pictures']) {
    const dir = getUserFolder(key);
    if (!dir || !fs.existsSync(dir)) continue;
    const exact = path.join(dir, q);
    if (fs.existsSync(exact) && fs.statSync(exact).isFile()) {
      rememberedFile = { path: exact, name: path.basename(exact), savedAt: Date.now() };
      return rememberedFile;
    }
    const entries = fs.readdirSync(dir);
    const partial = entries.find((f) => f.toLowerCase().includes(q.toLowerCase()) && fs.statSync(path.join(dir, f)).isFile());
    if (partial) {
      const full = path.join(dir, partial);
      rememberedFile = { path: full, name: partial, savedAt: Date.now() };
      return rememberedFile;
    }
  }
  return null;
}

export async function pickTaskFileDialog() {
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = New-Object System.Windows.Forms.OpenFileDialog',
    '$d.Title = "Select a file for Sigma"',
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }'
  ].join('; ');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], {
    timeout: 60000,
    windowsHide: true
  });
  const picked = String(stdout || '').trim();
  if (!picked || !fs.existsSync(picked)) return null;
  rememberedFile = { path: picked, name: path.basename(picked), savedAt: Date.now() };
  return rememberedFile;
}

export async function attachRememberedFileToDialog() {
  const f = getRememberedFile();
  if (!f) return { ok: false, error: 'No remembered file or screenshot yet. Say "take screenshot" or "select file <name>" first.' };
  return runFreefallInput({ action: 'attach_file', path: f.path });
}

export function parseWindowCommand(lower) {
  if (/^(?:show\s+(?:the\s+)?desktop|go\s+to\s+(?:the\s+)?desktop|minimize\s+(?:all|everything)(?:\s+windows)?)$/i.test(lower)) {
    return { op: 'show_desktop', app: '' };
  }
  if (/^switch\s+(?:apps?|windows?)$/i.test(lower)) {
    return { op: 'switch_apps', app: '' };
  }
  const snap =
    lower.match(/^(?:snap|move|put)\s+(.+?)\s+(?:to\s+|on\s+)?(?:the\s+)?(left|right)(?:\s+side|\s+half)?$/) ||
    lower.match(/^([a-z0-9 ]+?)\s+(?:to\s+|on\s+)?(?:the\s+)?(left|right)(?:\s+side|\s+half)?$/);
  if (snap) {
    return { op: snap[2] === 'left' ? 'snap_left' : 'snap_right', app: snap[1].replace(/^(?:the|my)\s+/, '').trim() };
  }
  const state = lower.match(/^(minimize|minimise|maximize|maximise|restore)\s+(?:the\s+)?(.+?)(?:\s+window)?$/);
  if (state) {
    const rawOp = state[1].replace('ise', 'ize');
    const target = state[2].replace(/^(?:the|my|this|current)\s+(?:window|app)$/, '').trim();
    return { op: rawOp, app: target };
  }
  const closeWin = lower.match(/^close\s+(?:the\s+)?(.+?)\s+window$/);
  if (closeWin) {
    return { op: 'close_window', app: closeWin[1].replace(/^(?:this|current|active)$/, '').trim() };
  }
  return null;
}

const CHORD_ALIAS = {
  control: 'ctrl',
  ctl: 'ctrl',
  windows: 'win',
  super: 'win',
  meta: 'win',
  primary: 'ctrl',
  command: 'ctrl',
  return: 'enter',
  escape: 'esc',
  delete: 'del',
  backspace: 'bs',
  equal: '=',
  equals: '=',
  plus: '=',
  minus: '-',
  dash: '-',
  pageup: 'pgup',
  pagedown: 'pgdn'
};

export function normalizeChord(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\s*\+\s*/g, '+')
    .replace(/\s+/g, '+')
    .split('+')
    .filter(Boolean)
    .map((p) => CHORD_ALIAS[p] || p)
    .join('+');
}

const STATIC_SHORTCUTS = {
  'reopen closed tab': 'ctrl+shift+t',
  'reopen last tab': 'ctrl+shift+t',
  'address bar': 'ctrl+l',
  'focus address bar': 'ctrl+l',
  'select address bar': 'ctrl+l',
  'find on page': 'ctrl+f',
  'find on this page': 'ctrl+f',
  'zoom out': 'ctrl+-',
  'reset zoom': 'ctrl+0',
  'actual size': 'ctrl+0',
  'scroll to top': 'ctrl+home',
  'scroll to the top': 'ctrl+home',
  'scroll to bottom': 'ctrl+end',
  'scroll to the bottom': 'ctrl+end',
  'select all': 'ctrl+a',
  'copy selection': 'ctrl+c',
  'copy selected text': 'ctrl+c',
  'paste': 'ctrl+v',
  'paste that': 'ctrl+v',
  'undo': 'ctrl+z',
  'redo': 'ctrl+y',
  'bold selection': 'ctrl+b',
  'bold the selection': 'ctrl+b',
  'italicize selection': 'ctrl+i',
  'underline selection': 'ctrl+u',
  'page down': 'pgdn',
  'page up': 'pgup'
};

export function parseExtendedShortcut(lower) {
  if (STATIC_SHORTCUTS[lower]) return STATIC_SHORTCUTS[lower];
  const tabNum = lower.match(/^(?:go to |switch to )?tab\s+([1-9])$/);
  if (tabNum) return `ctrl+${tabNum[1]}`;
  const arrow = lower.match(/^press\s+(?:the\s+)?(left|right|up|down)(?:\s+arrow)?(?:\s+key)?$/);
  if (arrow) return arrow[1];
  const press = lower.match(/^press\s+(.+)$/);
  if (press) {
    const chord = normalizeChord(press[1]);
    if (chord) return chord;
  }
  return null;
}

const DEFAULT_WORKFLOWS = {
  'leetcode solving': {
    name: 'leetcode solving',
    action: 'leetcode_solve_workflow',
    steps: [
      'open leetcode in chrome',
      'click daily question & find answer',
      'type the answer',
      'click submit button'
    ],
    fields: [],
    updatedAt: '2026-12-23T08:38:00.000Z'
  }
};

export function loadWorkflows() {
  try {
    if (!fs.existsSync(WORKFLOWS_FILE)) {
      writeWorkflows(DEFAULT_WORKFLOWS);
      return structuredClone(DEFAULT_WORKFLOWS);
    }
    const parsed = JSON.parse(fs.readFileSync(WORKFLOWS_FILE, 'utf8')) || {};
    if (Object.keys(parsed).length === 0) {
      writeWorkflows(DEFAULT_WORKFLOWS);
      return structuredClone(DEFAULT_WORKFLOWS);
    }
    return parsed;
  } catch {
    return structuredClone(DEFAULT_WORKFLOWS);
  }
}

function writeWorkflows(obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(WORKFLOWS_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

export function saveWorkflowDefinition(name, rawSteps) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) throw new Error('Provide a workflow name.');
  const steps = Array.isArray(rawSteps)
    ? rawSteps.map((s) => String(s).trim()).filter(Boolean)
    : String(rawSteps || '')
        .split(/\s*(?:\||;|->)\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
  if (!steps.length || steps.length > 8) {
    throw new Error('Provide 1 to 8 workflow steps separated by |.');
  }
  const fields = [];
  for (const st of steps) {
    const m = st.match(/\{\{([a-z0-9_]+)\}\}/gi) || [];
    for (const tok of m) {
      const fname = tok.slice(2, -2);
      if (!fields.includes(fname)) fields.push(fname);
    }
  }
  const all = loadWorkflows();
  all[key] = { name: name.trim(), steps, fields, updatedAt: new Date().toISOString() };
  writeWorkflows(all);
  return all[key];
}

export function deleteWorkflowDefinition(name) {
  const key = String(name || '').trim().toLowerCase();
  const all = loadWorkflows();
  if (!all[key]) return false;
  delete all[key];
  writeWorkflows(all);
  return true;
}

export function resolveWorkflowSteps(name, argValue = '') {
  const key = String(name || '').trim().toLowerCase();
  const all = loadWorkflows();
  const wf = all[key] || Object.values(all).find((w) => w.name.toLowerCase().includes(key));
  if (!wf) return null;
  const val = String(argValue || '').trim();
  const resolved = wf.steps.map((step) => {
    if (!wf.fields?.length) return step;
    if (wf.fields.length === 1) {
      if (!val) throw new Error(`Workflow "${wf.name}" expects ${wf.fields[0]} (e.g. "run workflow ${wf.name} <value>").`);
      return step.replace(new RegExp(`\\{\\{${wf.fields[0]}\\}\\}`, 'gi'), val);
    }
    return step;
  });
  return { ...wf, steps: resolved };
}
