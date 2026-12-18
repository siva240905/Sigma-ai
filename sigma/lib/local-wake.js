import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR } from './storage.js';

const WAKE_PS1 = path.join(ROOT_DIR, 'scripts', 'sigma-wake.ps1');

let wakeProc = null;
let lastHeardAt = 0;

export function isLocalWakeRunning() {
  return Boolean(wakeProc && !wakeProc.killed && wakeProc.exitCode === null);
}

export function stopLocalWakeEngine() {
  if (!wakeProc) return false;
  try {
    wakeProc.kill();
  } catch {}
  wakeProc = null;
  return true;
}

export function startLocalWakeEngine({ onWakePhrase } = {}) {
  if (isLocalWakeRunning()) return true;
  if (process.platform !== 'win32') return false;

  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WAKE_PS1],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  wakeProc = child;

  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('HEARD ')) continue;
      const now = Date.now();
      if (now - lastHeardAt < 1200) continue;
      lastHeardAt = now;
      const heard = line.slice(6).trim();
      if (heard && typeof onWakePhrase === 'function') {
        Promise.resolve(onWakePhrase(heard)).catch(() => {});
      }
    }
  });

  child.on('exit', () => {
    if (wakeProc === child) wakeProc = null;
  });

  return true;
}
