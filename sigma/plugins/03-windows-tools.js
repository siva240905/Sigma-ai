import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runPs(cmd) {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    { timeout: 8000, windowsHide: true }
  );
  return stdout.trim();
}

export default {
  name: 'windows-tools',
  version: '1.0.0',
  description: 'Create Desktop files/folders (e.g. marks.xlsx), brightness control, Bluetooth settings, and clipboard',
  commands: ['create file marks.xlsx', 'create folder notes', 'brightness 60', 'open bluetooth', 'read clipboard'],

  async match(input, { isMobile } = {}) {
    const clean = input.trim();
    const lower = clean.toLowerCase().replace(/[.!?]+$/, '');

    if (isMobile) return null;

    const createFileMatch = clean.match(/^create\s+(?:a\s+)?file\s+(.+)$/i);
    if (createFileMatch) {
      const safeName = path.basename(createFileMatch[1].trim().replace(/[<>:"/\\|?*]/g, '_'));
      if (!safeName) return null;
      const target = path.join(os.homedir(), 'Desktop', safeName);
      if (!fs.existsSync(target)) fs.writeFileSync(target, '');
      return { reply: `Created "${safeName}" on your Desktop (${target}).`, action: 'plugin_create_file' };
    }

    const createFolderMatch = clean.match(/^create\s+(?:a\s+)?folder\s+(.+)$/i);
    if (createFolderMatch) {
      const safeName = path.basename(createFolderMatch[1].trim().replace(/[<>:"/\\|?*]/g, '_'));
      if (!safeName) return null;
      const target = path.join(os.homedir(), 'Desktop', safeName);
      fs.mkdirSync(target, { recursive: true });
      return { reply: `Created folder "${safeName}" on your Desktop (${target}).`, action: 'plugin_create_folder' };
    }

    const brightMatch = lower.match(/^(?:set\s+)?brightness\s+(?:to\s+)?(\d{1,3})%?$/);
    if (brightMatch) {
      const level = Math.max(5, Math.min(100, Number(brightMatch[1])));
      try {
        await runPs(`(Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1, ${level})`);
        return { reply: `Set screen brightness to ${level}%.`, action: 'plugin_brightness' };
      } catch {
        return { reply: 'Could not adjust brightness on this display (external monitors often do not expose WMI brightness).', action: 'plugin_brightness_unsupported' };
      }
    }

    if (/\b(?:open\s+)?bluetooth(?:\s+settings)?\b/.test(lower) && /\b(open|show|connect|turn|settings)\b/.test(lower)) {
      await runPs("Start-Process 'ms-settings:bluetooth'");
      return { reply: 'Opened Windows Bluetooth settings.', action: 'plugin_bluetooth' };
    }

    if (/^(?:read|what('?s| is) in)\s+(?:my\s+)?clipboard$/i.test(lower)) {
      const text = await runPs('Get-Clipboard -Raw');
      return { reply: text ? `Clipboard: ${text.slice(0, 260)}` : 'Your clipboard is empty.', action: 'plugin_clipboard_read' };
    }

    const copyMatch = clean.match(/^copy\s+(?:to\s+clipboard\s+)?(.+)$/i);
    if (copyMatch) {
      const val = copyMatch[1].trim();
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$input | Set-Clipboard'], {
        input: val,
        timeout: 5000,
        windowsHide: true
      });
      return { reply: `Copied "${val.slice(0, 80)}" to clipboard.`, action: 'plugin_clipboard_set' };
    }

    return null;
  }
};
