import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openSafeUrl, runShellCommand } from '../lib/actions.js';
import { DATA_DIR } from '../lib/storage.js';
import { readDataJson, userNameOf, writeDataJson } from '../lib/ultron-utils.js';

const execFileAsync = promisify(execFile);
const IOT_FILE = 'iot_config.json';

function findAdbExecutable() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', 'adb.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'adb';
}

function scanSteamGames() {
  const roots = [
    'C:\\Program Files (x86)\\Steam\\steamapps',
    'C:\\Program Files\\Steam\\steamapps',
    'D:\\SteamLibrary\\steamapps',
    'S:\\SteamLibrary\\steamapps'
  ];
  const games = [];
  const seenIds = new Set();
  for (const dir of roots) {
    if (!fs.existsSync(dir)) continue;
    let ents = [];
    try { ents = fs.readdirSync(dir); } catch { continue; }
    for (const f of ents) {
      if (!/^appmanifest_\d+\.acf$/i.test(f)) continue;
      try {
        const raw = fs.readFileSync(path.join(dir, f), 'utf8');
        const id = raw.match(/"appid"\s+"(\d+)"/i)?.[1];
        const name = raw.match(/"name"\s+"([^"]+)"/i)?.[1];
        if (id && name && !seenIds.has(id) && !/Steamworks Common/i.test(name)) {
          seenIds.add(id);
          games.push({ appid: id, name });
        }
      } catch {}
    }
  }
  return games;
}

async function callHomeAssistant(cfg, service, payload = {}) {
  const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/api/services/${service}`, {
    method: 'POST',
    signal: AbortSignal.timeout(6000),
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`Home Assistant HTTP ${res.status}`);
  return true;
}

/**
 * Ultron Smart Room IoT, Process/Window Guardian, Clipboard Manager, Steam Scanner & ADB Bridge.
 */
export default {
  name: 'iot-android-bridge',
  version: '1.0.0',
  description: 'Ultron Home Assistant room themes, top RAM/CPU process guardian, window focus, clipboard manager, Steam library scanner, and ADB USB phone bridge.',
  commands: [
    'top processes',
    'kill process notepad',
    'focus window Chrome',
    'read clipboard',
    'copy to clipboard Hello Sigma',
    'clear clipboard',
    'list steam games',
    'launch steam game CS2',
    'adb devices',
    'adb battery',
    'setup home assistant http://homeassistant.local:8123 YOUR_TOKEN',
    'room theme cyberpunk'
  ],

  async match(input, context = {}) {
    const clean = String(input || '').trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);

    // 1. Process Guardian
    if (/^(?:top\s+processes|ram\s+hogs|memory\s+hogs|heavy\s+processes)$/i.test(lower)) {
      const ps = `Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 8 | ForEach-Object { "$($_.ProcessName) ($([math]::Round($_.WorkingSet64/1MB)) MB)" }`;
      const out = await runShellCommand(ps);
      const list = (out.stdout || '').split(/\r?\n/).filter(Boolean);
      return {
        reply: list.length ? `Top memory processes: ${list.join(', ')}.` : 'Could not enumerate processes.',
        action: 'top_processes',
        verified: list.length > 0
      };
    }

    const killMatch = clean.match(/^kill\s+process\s+([a-z0-9._ -]+)$/i);
    if (killMatch) {
      const target = killMatch[1].trim().replace(/\.exe$/i, '');
      const ps = `Stop-Process -Name '${target.replace(/'/g, "''")}' -Force -ErrorAction Stop`;
      try {
        await runShellCommand(ps);
        return { reply: `Terminated process "${target}", ${userName}.`, action: 'process_killed', verified: true };
      } catch (err) {
        return { reply: `Could not kill "${target}": ${err.message}`, action: 'error' };
      }
    }

    const focusMatch = clean.match(/^focus\s+window\s+(.+)$/i);
    if (focusMatch) {
      const title = focusMatch[1].trim().replace(/'/g, "''");
      const ps = `$p = Get-Process | Where-Object { $_.MainWindowTitle -like '*${title}*' } | Select-Object -First 1; if ($p) { (New-Object -ComObject WScript.Shell).AppActivate($p.Id) }`;
      const out = await runShellCommand(ps);
      return {
        reply: /true/i.test(out.stdout) ? `Focused window matching "${focusMatch[1].trim()}", ${userName}.` : `No window title matched "${focusMatch[1].trim()}".`,
        action: 'window_focused',
        verified: /true/i.test(out.stdout)
      };
    }

    // 2. Clipboard Manager
    if (/^(?:read\s+clipboard|what\s+is\s+in\s+(?:my\s+)?clipboard|show\s+clipboard)$/i.test(lower)) {
      const out = await runShellCommand('Get-Clipboard -Raw');
      return {
        reply: out.stdout ? `Clipboard text: ${out.stdout.slice(0, 600)}` : `Clipboard is empty, ${userName}.`,
        action: 'clipboard_read',
        verified: true
      };
    }

    const copyMatch = clean.match(/^(?:copy\s+to\s+clipboard|set\s+clipboard)[:\s]+(.+)$/i);
    if (copyMatch) {
      const text = copyMatch[1].replace(/'/g, "''");
      await runShellCommand(`Set-Clipboard -Value '${text}'`);
      return { reply: `Copied text to Windows clipboard, ${userName}.`, action: 'clipboard_set', verified: true };
    }

    if (/^clear\s+clipboard$/i.test(lower)) {
      await runShellCommand('Set-Clipboard -Value $null');
      return { reply: `Cleared clipboard, ${userName}.`, action: 'clipboard_cleared', verified: true };
    }

    // 3. Steam Game Scanner & Launcher
    if (/^(?:list|scan|show)\s+steam\s+games$/i.test(lower)) {
      const games = scanSteamGames();
      return {
        reply: games.length
          ? `Detected Steam library (${games.length}): ${games.slice(0, 15).map((g) => `${g.name} [${g.appid}]`).join(', ')}.`
          : `No local Steam game manifests found, ${userName}.`,
        action: 'steam_games_listed',
        verified: true
      };
    }

    const launchSteamMatch = clean.match(/^launch\s+steam\s+game\s+(.+)$/i);
    if (launchSteamMatch) {
      const query = launchSteamMatch[1].trim().toLowerCase();
      const games = scanSteamGames();
      const found = games.find((g) => g.name.toLowerCase().includes(query) || g.appid === query);
      if (!found) return { reply: `Steam game "${launchSteamMatch[1].trim()}" not found locally.`, action: 'error' };
      await openSafeUrl(`steam://rungameid/${found.appid}`);
      return { reply: `Launching ${found.name} (Steam ID ${found.appid}), ${userName}.`, action: 'steam_launched', verified: true };
    }

    // 4. ADB Android USB / Wireless Bridge
    const adbMatch = clean.match(/^adb\s+(devices|battery|screenshot)$/i);
    if (adbMatch) {
      const cmd = adbMatch[1].toLowerCase();
      const adbExe = findAdbExecutable();
      try {
        if (cmd === 'devices') {
          const { stdout } = await execFileAsync(adbExe, ['devices', '-l'], { timeout: 6000, windowsHide: true });
          return { reply: `ADB devices:\n${stdout.trim()}`, action: 'adb_devices', verified: true };
        }
        if (cmd === 'battery') {
          const { stdout } = await execFileAsync(adbExe, ['shell', 'dumpsys', 'battery'], { timeout: 6000, windowsHide: true });
          const level = stdout.match(/level:\s*(\d+)/i)?.[1];
          const status = stdout.match(/status:\s*(\d+)/i)?.[1];
          return {
            reply: level ? `ADB Phone Battery: ${level}% (status code ${status || 'N/A'}).` : 'Could not read ADB battery status.',
            action: 'adb_battery',
            verified: Boolean(level)
          };
        }
        if (cmd === 'screenshot') {
          const outPng = path.join(DATA_DIR, `adb_screen_${Date.now()}.png`);
          await execFileAsync(adbExe, ['exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 15 * 1024 * 1024, timeout: 10000, windowsHide: true })
            .then(({ stdout }) => fs.writeFileSync(outPng, stdout));
          return { reply: `Captured ADB phone screenshot to ${outPng}, ${userName}.`, action: 'adb_screenshot', verified: true };
        }
      } catch (err) {
        return { reply: `ADB error (ensure USB debugging is authorized): ${err.message}`, action: 'error' };
      }
    }

    // 5. Home Assistant Smart Room Themes
    const setupHaMatch = clean.match(/^setup\s+home\s+assistant\s+(https?:\/\/\S+)\s+(\S+)$/i);
    if (setupHaMatch) {
      writeDataJson(IOT_FILE, { url: setupHaMatch[1].trim(), token: setupHaMatch[2].trim(), updatedAt: new Date().toISOString() });
      return { reply: `Saved Home Assistant bridge URL and token, ${userName}.`, action: 'iot_configured', verified: true };
    }

    const themeMatch = clean.match(/^(?:room\s+theme\s+(cyberpunk|focus|night|day|off)|(?:turn\s+)?lights\s+(on|off))$/i);
    if (themeMatch) {
      const cfg = readDataJson(IOT_FILE, { url: '', token: '' });
      if (!cfg.url || !cfg.token) {
        return {
          reply: `Home Assistant is not configured yet, ${userName}. Configure it via: setup home assistant http://homeassistant.local:8123 YOUR_LONG_LIVED_TOKEN`,
          action: 'iot_unconfigured'
        };
      }
      const mode = (themeMatch[1] || themeMatch[2]).toLowerCase();
      try {
        if (mode === 'off') {
          await callHomeAssistant(cfg, 'light/turn_off', { entity_id: 'all' });
        } else {
          const rgbMap = { cyberpunk: [255, 0, 128], focus: [220, 235, 255], night: [255, 140, 60], day: [255, 250, 240], on: [255, 255, 255] };
          await callHomeAssistant(cfg, 'light/turn_on', { entity_id: 'all', rgb_color: rgbMap[mode] || [255, 255, 255] });
        }
        return { reply: `Applied smart room lighting theme "${mode}", ${userName}.`, action: 'iot_theme_applied', verified: true };
      } catch (err) {
        return { reply: `Home Assistant call failed: ${err.message}`, action: 'error' };
      }
    }

    return null;
  }
};
