import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT_DIR } from './storage.js';
import { resolvePythonExecutable } from './ultron-utils.js';

const execFileAsync = promisify(execFile);
const PY_CAPTURE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'screen_capture.py');
const OCR_SCRIPT = path.join(ROOT_DIR, 'scripts', 'win-ocr.ps1');

export async function runWinOcr(imagePath) {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', OCR_SCRIPT, '-ImagePath', imagePath],
      { timeout: 10000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }
    );
    return String(stdout || '').trim().slice(0, 4000);
  } catch {
    return '';
  }
}

export async function captureScreenContext({ scope = 'full', includeOcr = true, maxWidth = 1280 } = {}) {
  const safeScope = scope === 'active' ? 'active' : 'full';
  const tmpOcrPath = includeOcr ? path.join(os.tmpdir(), `sigma-ocr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`) : '';

  try {
    const pythonExe = resolvePythonExecutable();
    const { stdout } = await execFileAsync(
      pythonExe,
      [PY_CAPTURE_SCRIPT, safeScope, String(maxWidth), tmpOcrPath],
      { timeout: 12000, windowsHide: true, maxBuffer: 12 * 1024 * 1024 }
    );
    const parsed = JSON.parse(String(stdout || '').trim());
    if (!parsed?.ok || !parsed?.imageBase64) {
      throw new Error('Screen capture returned no image data.');
    }
    const ocrText = includeOcr && tmpOcrPath && fs.existsSync(tmpOcrPath) ? await runWinOcr(tmpOcrPath) : '';
    return { ...parsed, ocrText };
  } finally {
    if (tmpOcrPath) {
      try { fs.unlinkSync(tmpOcrPath); } catch {}
    }
  }
}
