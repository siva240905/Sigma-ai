import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, ROOT_DIR } from './storage.js';

const execFileAsync = promisify(execFile);

let cachedPythonPath = null;

/**
 * Resolve a working Python executable path (prefer direct binary over Windows Store alias).
 */
export function resolvePythonExecutable() {
  if (cachedPythonPath && fs.existsSync(cachedPythonPath)) return cachedPythonPath;
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'Python', 'bin', 'python.exe'),
    path.join(localAppData, 'Python', 'pythoncore-3.14-64', 'python.exe'),
    path.join(localAppData, 'Python', 'pythoncore-3.13-64', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python314', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe')
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      cachedPythonPath = cand;
      return cand;
    }
  }
  return 'python';
}

/**
 * Run a Python script file and return { stdout, stderr, parsed? }.
 */
export async function runPythonScript(scriptPath, args = [], { timeout = 25000, parseJson = false } = {}) {
  const pythonExe = resolvePythonExecutable();
  const { stdout, stderr } = await execFileAsync(pythonExe, [scriptPath, ...args], {
    timeout,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024
  });
  const out = String(stdout || '').trim();
  const err = String(stderr || '').trim();
  if (parseJson) {
    try {
      const lines = out.split(/\r?\n/).filter(Boolean);
      const parsed = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
      return { stdout: out, stderr: err, parsed };
    } catch {
      return { stdout: out, stderr: err, parsed: null };
    }
  }
  return { stdout: out, stderr: err };
}

/**
 * Execute an inline Python snippet with arguments safely.
 */
export async function runPythonInline(code, args = [], { timeout = 20000 } = {}) {
  const pythonExe = resolvePythonExecutable();
  const { stdout, stderr } = await execFileAsync(pythonExe, ['-c', code, ...args], {
    timeout,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024
  });
  return { stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() };
}

/**
 * Spawn a background Python daemon and return its ChildProcess.
 */
export function spawnPythonDaemon(scriptPath, args = []) {
  const pythonExe = resolvePythonExecutable();
  return spawn(pythonExe, ['-u', scriptPath, ...args], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

/**
 * Read a JSON file inside DATA_DIR with safe fallback.
 */
export function readDataJson(filename, fallback) {
  const fullPath = path.join(DATA_DIR, filename);
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(fullPath)) return structuredClone(fallback);
    return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch {
    return structuredClone(fallback);
  }
}

/**
 * Write a JSON file inside DATA_DIR atomically enough for local state.
 */
export function writeDataJson(filename, data) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const fullPath = path.join(DATA_DIR, filename);
  fs.writeFileSync(fullPath, JSON.stringify(data, null, 2), 'utf8');
  return fullPath;
}

/**
 * Resolve well-known user folders or strip surrounding quotes from an explicit path.
 */
export function resolveKnownFolder(raw = '') {
  const clean = String(raw || '').trim().replace(/^["']|["']$/g, '');
  const lower = clean.toLowerCase().replace(/\s+folder$/i, '').trim();
  const home = os.homedir();
  const map = {
    desktop: path.join(home, 'Desktop'),
    downloads: path.join(home, 'Downloads'),
    download: path.join(home, 'Downloads'),
    documents: path.join(home, 'Documents'),
    docs: path.join(home, 'Documents'),
    pictures: path.join(home, 'Pictures'),
    music: path.join(home, 'Music'),
    videos: path.join(home, 'Videos'),
    temp: os.tmpdir(),
    sigma: ROOT_DIR,
    project: ROOT_DIR,
    home
  };
  if (map[lower]) return map[lower];
  const nestedInMatch = clean.match(/^(.+?)\s+(?:in|inside|of)\s+(?:my\s+)?(desktop|downloads?|documents?|docs|pictures|music|videos)$/i);
  if (nestedInMatch) {
    const parent = map[nestedInMatch[2].toLowerCase()];
    if (parent) return path.join(parent, nestedInMatch[1].trim());
  }
  const subPathMatch = lower.match(/^(desktop|downloads?|documents?|docs|pictures|music|videos|home|project|sigma)[\\\/\s]+(.+)$/i);
  if (subPathMatch) {
    const baseKey = subPathMatch[1].toLowerCase();
    const subRel = clean.slice(subPathMatch[1].length).replace(/^[\\\/\s]+/, '');
    if (map[baseKey] && subRel) return path.join(map[baseKey], subRel);
  }
  if (!clean) return path.join(home, 'Desktop');
  if (clean.startsWith('~')) return path.join(home, clean.slice(1));
  return path.resolve(clean);
}

/**
 * Format byte size cleanly (B / KB / MB / GB).
 */
export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 ** 3)).toFixed(2)} GB`;
}

/**
 * Call Gemini text generation if provided on plugin context.
 */
export async function askPluginGemini(context, prompt) {
  if (typeof context?.askGemini === 'function') {
    return (await context.askGemini(prompt)) || '';
  }
  return '';
}

/**
 * Extract the user's configured display name.
 */
export function userNameOf(context) {
  return context?.settings?.userName || 'Sir';
}
