import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SLOW_CACHE_TTL_MS = 300_000; // 5 min; periodic polls stay 100% in-process (0 PowerShell RAM spikes)

let prevCpuInfo = os.cpus();
let slowCache = {
  updatedAt: 0,
  battery: null,
  processes: []
};
let slowInFlight = null;

function computeCpuPercent() {
  const current = os.cpus();
  let idleDiff = 0;
  let totalDiff = 0;

  for (let i = 0; i < current.length; i++) {
    const prevTimes = prevCpuInfo[i]?.times || current[i].times;
    const currTimes = current[i].times;

    const prevTotal =
      prevTimes.user + prevTimes.nice + prevTimes.sys + prevTimes.idle + prevTimes.irq;
    const currTotal =
      currTimes.user + currTimes.nice + currTimes.sys + currTimes.idle + currTimes.irq;

    idleDiff += Math.max(0, currTimes.idle - prevTimes.idle);
    totalDiff += Math.max(0, currTotal - prevTotal);
  }

  prevCpuInfo = current;
  if (totalDiff === 0) return 0;
  return Math.round(((totalDiff - idleDiff) / totalDiff) * 100);
}

function getDisksFast() {
  const disks = [];
  const letters = ['C', 'D', 'E', 'F', 'G', 'H', 'S'];
  for (const letter of letters) {
    const root = `${letter}:\\`;
    try {
      if (!fs.existsSync(root)) continue;
      const stat = fs.statfsSync(root);
      const totalBytes = stat.blocks * stat.bsize;
      const freeBytes = stat.bavail * stat.bsize;
      if (totalBytes > 0) {
        disks.push({
          DeviceID: `${letter}:`,
          VolumeName: '',
          TotalGB: Number((totalBytes / 1024 ** 3).toFixed(1)),
          FreeGB: Number((freeBytes / 1024 ** 3).toFixed(1))
        });
      }
    } catch {
      // Skip inaccessible drive
    }
  }
  return disks;
}

async function runPowerShellJson(script) {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 6000, windowsHide: true }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

async function refreshSlowMetricsIfNeeded(force = false) {
  const now = Date.now();
  if (!force && (slowCache.updatedAt === 0 || now - slowCache.updatedAt < SLOW_CACHE_TTL_MS)) {
    return slowCache;
  }
  if (slowInFlight) {
    return slowInFlight;
  }

  const psScript = `
    $bat = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1 EstimatedChargeRemaining, BatteryStatus
    $procs = Get-Process -ErrorAction SilentlyContinue | Sort-Object WorkingSet64 -Descending | Select-Object -First 6 ProcessName, Id, @{N='MemoryMB';E={[math]::Round($_.WorkingSet64/1MB,1)}}
    [PSCustomObject]@{
      battery = $bat
      processes = @($procs)
    } | ConvertTo-Json -Depth 3 -Compress
  `;

  slowInFlight = runPowerShellJson(psScript)
    .then((result) => {
      if (result) {
        const rawProcs = Array.isArray(result.processes)
          ? result.processes
          : result.processes
            ? [result.processes]
            : [];
        slowCache = {
          updatedAt: Date.now(),
          battery: result.battery || null,
          processes: rawProcs.filter((p) => p && p.ProcessName)
        };
      } else {
        slowCache.updatedAt = Date.now();
      }
      return slowCache;
    })
    .finally(() => {
      slowInFlight = null;
    });

  return slowInFlight;
}

export async function getTelemetry(forceSlow = false) {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const cpuPercent = computeCpuPercent();
  const disks = getDisksFast();
  const slow = await refreshSlowMetricsIfNeeded(forceSlow);

  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    uptimeSeconds: Math.floor(os.uptime()),
    cpu: {
      model: os.cpus()[0]?.model || 'Unknown CPU',
      cores: os.cpus().length,
      usagePercent: cpuPercent
    },
    memory: {
      totalGB: Number((totalMem / 1024 ** 3).toFixed(1)),
      usedGB: Number((usedMem / 1024 ** 3).toFixed(1)),
      freeGB: Number((freeMem / 1024 ** 3).toFixed(1)),
      usagePercent: Math.round((usedMem / totalMem) * 100)
    },
    disks,
    battery: slow.battery
      ? {
          percent: slow.battery.EstimatedChargeRemaining,
          charging: slow.battery.BatteryStatus === 2
        }
      : null,
    processes: slow.processes,
    timestamp: new Date().toISOString()
  };
}

export function formatTelemetrySummary(t) {
  const h = Math.floor(Number(t.uptimeSeconds || 0) / 3600);
  const m = Math.floor((Number(t.uptimeSeconds || 0) % 3600) / 60);
  const diskText = (t.disks || [])
    .filter((d) => d && d.DeviceID)
    .map((d) => `${d.DeviceID} ${d.FreeGB}GB free / ${d.TotalGB}GB`)
    .join(', ');
  const batText = t.battery
    ? ` | Battery: ${t.battery.percent}%${t.battery.charging ? ' (Charging)' : ''}`
    : '';
  return `CPU: ${t.cpu.usagePercent}% | RAM: ${t.memory.usedGB}/${t.memory.totalGB} GB (${t.memory.usagePercent}%) | Uptime: ${h}h ${m}m${batText}${diskText ? ` | Disks: ${diskText}` : ''}`;
}
