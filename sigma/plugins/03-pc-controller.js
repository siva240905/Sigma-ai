import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { closeAppByName, resolveAndOpenApp, sendMediaKey } from '../lib/actions.js';
import { formatTelemetrySummary, getTelemetry } from '../lib/telemetry.js';

const execFileAsync = promisify(execFile);

async function runPs(cmd) {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    { timeout: 10000, windowsHide: true }
  );
  return stdout.trim();
}

async function setBluetoothState(desiredState) {
  const script = [
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '$null = [Windows.Devices.Radios.Radio,Windows.System.Devices,ContentType=WindowsRuntime]',
    "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    '$op = [Windows.Devices.Radios.Radio]::GetRadiosAsync()',
    '$radios = $asTask.MakeGenericMethod([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]]).Invoke($null, @($op)).Result',
    "$bt = $radios | Where-Object { $_.Kind -eq 'Bluetooth' } | Select-Object -First 1",
    "if (-not $bt) { Write-Output 'NO_RADIO'; exit 0 }",
    desiredState === 'status'
      ? "Write-Output $bt.State"
      : `$st = [Windows.Devices.Radios.RadioState]::${desiredState === 'on' ? 'On' : 'Off'}; $op2 = $bt.SetStateAsync($st); $res = $asTask.MakeGenericMethod([Windows.Devices.Radios.RadioAccessStatus]).Invoke($null, @($op2)).Result; Write-Output "$res:$($bt.State)"`
  ].join('; ');
  return runPs(script);
}

export default {
  name: 'pc-controller',
  version: '1.0.0',
  description: 'Volume %, brightness, Bluetooth ON/OFF, running apps, performance monitoring, files & clipboard',
  commands: [
    'volume 50',
    'brightness 70',
    'bluetooth on / off / status',
    'pc performance',
    'running apps',
    'create file marks.xlsx'
  ],

  async match(input, { isMobile } = {}) {
    const clean = input.trim();
    const lower = clean.toLowerCase().replace(/[.!?]+$/, '');

    if (/^(?:pc|system)\s+(?:performance|monitor)|^performance\s+monitor$|^cpu\s+(?:and|&)\s+ram$/i.test(lower)) {
      const t = await getTelemetry(true);
      const top = (t.processes || [])
        .slice(0, 4)
        .map((p) => `${p.ProcessName} (${p.MemoryMB} MB)`)
        .join(', ');
      return {
        reply: `PC Performance: ${formatTelemetrySummary(t)}${top ? ` | Top Apps: ${top}` : ''}.`,
        action: 'plugin_pc_performance'
      };
    }

    if (/^(?:(?:enable|activate|turn\s+on|set|use)\s+)?(?:high|max|maximum|ultimate)\s+performance(?:\s+(?:mode|power\s+plan))?$/i.test(lower)) {
      try {
        await runPs("$schemes = powercfg /list; $hp = ($schemes | Select-String -Pattern '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c|e9a42b02-d5df-448d-aa00-03f14749eb61|High performance|Ultimate Performance' | Select-Object -First 1).Line; if ($hp -match '([0-9a-fA-F-]{36})') { powercfg /setactive $Matches[1] }");
        return { reply: 'Activated High Performance power mode on your PC.', action: 'plugin_power_high_performance', verified: true };
      } catch {
        return { reply: 'Could not switch Windows power plan automatically.', action: 'plugin_power_error', verified: false };
      }
    }

    if (isMobile) return null;

    const volSetMatch = lower.match(/^(?:set\s+)?volume\s+(?:to\s+)?(\d{1,3})%?$/);
    if (volSetMatch) {
      const target = Math.max(0, Math.min(100, Number(volSetMatch[1])));
      for (let i = 0; i < 50; i++) await sendMediaKey(174);
      const steps = Math.round(target / 2);
      for (let i = 0; i < steps; i++) await sendMediaKey(175);
      return { reply: `Set system volume to approximately ${steps * 2}%.`, action: 'plugin_volume_set' };
    }

    const brightSetMatch = lower.match(/^(?:set\s+)?brightness\s+(?:to\s+)?(\d{1,3})%?$/);
    if (brightSetMatch) {
      const level = Math.max(5, Math.min(100, Number(brightSetMatch[1])));
      try {
        await runPs(`(Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1, ${level})`);
        return { reply: `Set screen brightness to ${level}%.`, action: 'plugin_brightness' };
      } catch {
        return { reply: 'Could not adjust brightness on this display (external monitors often do not expose WMI brightness).', action: 'plugin_brightness_unsupported' };
      }
    }

    if (/^(?:increase|brightness)\s+(?:brightness|up)$/i.test(lower)) {
      try {
        await runPs('$cur = (Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightness).CurrentBrightness; $next = [Math]::Min(100, $cur + 15); (Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1, $next); Write-Output $next');
        return { reply: 'Increased screen brightness.', action: 'plugin_brightness_up' };
      } catch {
        return { reply: 'Brightness control is unsupported on this display.', action: 'plugin_brightness_unsupported' };
      }
    }

    if (/^(?:decrease|lower|dim|brightness)\s+(?:brightness|down)$/i.test(lower)) {
      try {
        await runPs('$cur = (Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightness).CurrentBrightness; $next = [Math]::Max(10, $cur - 15); (Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1, $next); Write-Output $next');
        return { reply: 'Decreased screen brightness.', action: 'plugin_brightness_down' };
      } catch {
        return { reply: 'Brightness control is unsupported on this display.', action: 'plugin_brightness_unsupported' };
      }
    }

    if (/^(?:turn\s+on|enable)\s+bluetooth$|^bluetooth\s+on$/i.test(lower)) {
      const res = await setBluetoothState('on').catch(() => 'ERR');
      if (res.startsWith('Allowed:')) return { reply: 'Bluetooth turned ON.', action: 'plugin_bluetooth_on' };
      await runPs("Start-Process 'ms-settings:bluetooth'");
      return { reply: `Opened Bluetooth settings (radio status: ${res}).`, action: 'plugin_bluetooth_settings' };
    }

    if (/^(?:turn\s+off|disable)\s+bluetooth$|^bluetooth\s+off$/i.test(lower)) {
      const res = await setBluetoothState('off').catch(() => 'ERR');
      if (res.startsWith('Allowed:')) return { reply: 'Bluetooth turned OFF.', action: 'plugin_bluetooth_off' };
      await runPs("Start-Process 'ms-settings:bluetooth'");
      return { reply: `Opened Bluetooth settings (radio status: ${res}).`, action: 'plugin_bluetooth_settings' };
    }

    if (/^bluetooth\s+status$/i.test(lower)) {
      const state = await setBluetoothState('status').catch(() => 'Unknown');
      return { reply: `Bluetooth radio is currently ${state}.`, action: 'plugin_bluetooth_status' };
    }

    if (/\b(?:open\s+)?bluetooth(?:\s+settings)?\b/.test(lower) && /\b(open|show|connect|settings)\b/.test(lower)) {
      await runPs("Start-Process 'ms-settings:bluetooth'");
      return { reply: 'Opened Windows Bluetooth settings.', action: 'plugin_bluetooth' };
    }

    if (/^(?:running\s+apps|list\s+running\s+apps|open\s+windows)$/i.test(lower)) {
      const out = await runPs(
        "Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object -ExpandProperty ProcessName -Unique | Select-Object -First 10 | ForEach-Object { $_ } | Out-String"
      );
      const apps = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      return {
        reply: apps.length ? `Running apps: ${apps.join(', ')}.` : 'No windowed apps detected.',
        action: 'plugin_running_apps'
      };
    }

    const restartAppMatch = clean.match(/^restart\s+(?:the\s+)?(.+?)(?:\s+app)?$/i);
    if (restartAppMatch && !/\b(pc|laptop|computer|system|sigma)\b/i.test(restartAppMatch[1])) {
      const appName = restartAppMatch[1].trim();
      await closeAppByName(appName);
      const launched = await resolveAndOpenApp(appName);
      if (launched) return { reply: `Restarted ${launched.label}.`, action: 'plugin_restart_app' };
    }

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
