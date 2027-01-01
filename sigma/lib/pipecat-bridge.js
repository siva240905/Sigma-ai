import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { getSettings, ROOT_DIR } from './storage.js';

const PIPECAT_VENV_PY = path.join(ROOT_DIR, '.venv-pipecat', 'Scripts', 'python.exe');
const PIPECAT_SCRIPT = path.join(ROOT_DIR, 'scripts', 'pipecat_voice_sidecar.py');

let activeProc = null;
let activePid = 0;
let activePort = 0;
let activeToken = '';
let startingPromise = null;
let eventCallback = null;

const metrics = {
  enabled: true,
  running: false,
  pid: 0,
  wsPort: 0,
  wsUrl: '',
  model: '',
  lastError: '',
  fallbackReason: '',
  sidecarStartMs: 0,
  ramBeforeMb: 0,
  sidecarRamMb: 0,
  ramDuringMb: 0,
  ramAfterMb: 0,
  lastFirstAudioMs: 0,
  lastCommandToToolStartMs: 0,
  startedAt: '',
  stoppedAt: ''
};

export function setPipecatEventCallback(cb) {
  eventCallback = typeof cb === 'function' ? cb : null;
}

export function isPipecatInstalled() {
  return fs.existsSync(PIPECAT_VENV_PY) && fs.existsSync(PIPECAT_SCRIPT);
}

export function verifyPipecatInternalToken(token) {
  if (!activeToken || !token) return false;
  return String(token) === activeToken;
}

function getNodeRssMb() {
  return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
}

function findFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 18765;
      srv.close(() => resolve(port));
    });
  });
}

function forceKillTreeWindows(pid) {
  if (!pid || process.platform !== 'win32') return;
  try {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } catch {}
}

export function getPipecatStatus() {
  const nodeRss = getNodeRssMb();
  return {
    ...metrics,
    installed: isPipecatInstalled(),
    nodeRssMb: nodeRss,
    running: Boolean(activeProc && activePid),
    pid: activePid || 0,
    wsPort: activePort || 0,
    wsUrl: activePort ? `ws://127.0.0.1:${activePort}` : ''
  };
}

export async function startPipecatSidecar({ port: sigmaPort = 4242, triggerSource = 'pill_click' } = {}) {
  const settings = getSettings();
  if (settings.usePipecatVoice === false) {
    return { ok: false, fallback: true, reason: 'Pipecat toggle is OFF' };
  }
  if (!settings.geminiApiKey) {
    return { ok: false, fallback: true, code: 'MISSING_GEMINI_KEY', reason: 'Gemini API key missing in Settings' };
  }
  if (!isPipecatInstalled()) {
    return { ok: false, fallback: true, reason: 'Pipecat venv not found (.venv-pipecat)' };
  }

  if (activeProc && activePid && activePort) {
    return {
      ok: true,
      alreadyRunning: true,
      wsUrl: `ws://127.0.0.1:${activePort}`,
      pid: activePid,
      metrics: getPipecatStatus()
    };
  }

  if (startingPromise) {
    return startingPromise;
  }

  startingPromise = (async () => {
    const startWall = Date.now();
    metrics.ramBeforeMb = getNodeRssMb();
    metrics.sidecarRamMb = 0;
    metrics.ramDuringMb = metrics.ramBeforeMb;
    metrics.lastError = '';
    metrics.fallbackReason = '';

    const wsPort = await findFreeLocalPort();
    const token = crypto.randomBytes(24).toString('hex');
    activeToken = token;

    console.log(
      `[SIGMA PIPECAT] starting sidecar (${triggerSource}) ws=127.0.0.1:${wsPort} ramBefore=${metrics.ramBeforeMb}MB`
    );

    const child = spawn(PIPECAT_VENV_PY, ['-u', PIPECAT_SCRIPT], {
      cwd: ROOT_DIR,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        SIGMA_PORT: String(sigmaPort),
        SIGMA_PIPECAT_WS_PORT: String(wsPort),
        SIGMA_INTERNAL_TOKEN: token,
        GEMINI_API_KEY: settings.geminiApiKey,
        SIGMA_PIPECAT_MODEL: settings.pipecatModel || 'models/gemini-live-1',
        SIGMA_PIPECAT_VOICE: settings.pipecatVoice || 'Charon',
        SIGMA_INACTIVITY_SEC: String(Math.max(15, Number(settings.inactivityTimeoutSec || 60))),
        SIGMA_USER_NAME: String(settings.userName || 'Siva')
      }
    });

    activeProc = child;
    activePid = child.pid || 0;
    activePort = wsPort;

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const errReason = 'Pipecat sidecar startup timeout (15s)';
        metrics.lastError = errReason;
        metrics.fallbackReason = errReason;
        stopPipecatSidecar('startup_timeout').catch(() => {});
        resolve({ ok: false, fallback: true, reason: errReason });
      }, 15000);

      const rlOut = readline.createInterface({ input: child.stdout });
      rlOut.on('line', (line) => {
        const idx = line.indexOf(' ');
        const tag = idx > 0 ? line.slice(0, idx).trim() : line.trim();
        let data = {};
        if (idx > 0) {
          try { data = JSON.parse(line.slice(idx + 1)); } catch {}
        }

        if (tag === 'READY') {
          const totalStartMs = Date.now() - startWall;
          metrics.running = true;
          metrics.pid = activePid;
          metrics.wsPort = wsPort;
          metrics.wsUrl = `ws://127.0.0.1:${wsPort}`;
          metrics.model = String(data.model || settings.pipecatModel || 'models/gemini-live-1');
          metrics.sidecarStartMs = totalStartMs;
          metrics.sidecarRamMb = Number(data.ramMb || 0);
          metrics.ramDuringMb = Math.round((getNodeRssMb() + metrics.sidecarRamMb) * 10) / 10;
          metrics.startedAt = new Date().toISOString();
          console.log(
            `[SIGMA PIPECAT] READY pid=${activePid} startMs=${totalStartMs}ms sidecarRam=${metrics.sidecarRamMb}MB totalDuring=${metrics.ramDuringMb}MB`
          );
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({
              ok: true,
              wsUrl: metrics.wsUrl,
              pid: activePid,
              metrics: getPipecatStatus()
            });
          }
          if (eventCallback) eventCallback({ type: 'ready', ...data, metrics: getPipecatStatus() });
        } else if (tag === 'METRICS') {
          if (typeof data.ramMb === 'number' && data.ramMb > 0) {
            metrics.sidecarRamMb = data.ramMb;
            metrics.ramDuringMb = Math.round((getNodeRssMb() + data.ramMb) * 10) / 10;
          }
          if (typeof data.firstAudioMs === 'number' && data.firstAudioMs > 0) {
            metrics.lastFirstAudioMs = data.firstAudioMs;
          }
          if (typeof data.commandToToolStartMs === 'number' && data.commandToToolStartMs >= 0) {
            metrics.lastCommandToToolStartMs = data.commandToToolStartMs;
          }
          console.log(`[SIGMA PIPECAT] METRICS ${JSON.stringify(data)} ramDuring=${metrics.ramDuringMb}MB`);
          if (eventCallback) eventCallback({ type: 'metrics', ...data, metrics: getPipecatStatus() });
        } else if (tag === 'FALLBACK') {
          const reason = String(data.reason || 'Gemini Live error');
          metrics.lastError = reason;
          metrics.fallbackReason = reason;
          console.warn(`[SIGMA PIPECAT] FALLBACK reason="${reason}"`);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ ok: false, fallback: true, reason });
          }
          if (eventCallback) eventCallback({ type: 'fallback', reason });
        } else if (tag === 'CONNECTED' || tag === 'DISCONNECTED' || tag === 'STOPPING') {
          if (eventCallback) eventCallback({ type: tag.toLowerCase(), ...data });
        }
      });

      const rlErr = readline.createInterface({ input: child.stderr });
      rlErr.on('line', (line) => {
        if (!line.trim()) return;
        // Safety scrub: never let any accidental key token appear
        const safeLine = settings.geminiApiKey ? line.split(settings.geminiApiKey).join('[REDACTED]') : line;
        console.log(`[PIPECAT PY] ${safeLine}`);
      });

      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        const oldPid = activePid;
        if (activeProc === child) {
          activeProc = null;
          activePid = 0;
          activePort = 0;
          activeToken = '';
        }
        metrics.running = false;
        metrics.pid = 0;
        metrics.wsPort = 0;
        metrics.wsUrl = '';
        metrics.sidecarRamMb = 0;
        metrics.ramAfterMb = getNodeRssMb();
        metrics.stoppedAt = new Date().toISOString();
        console.log(
          `[SIGMA PIPECAT] exited pid=${oldPid} code=${code} sig=${signal || 'none'} ramBefore=${metrics.ramBeforeMb}MB ramDuring=${metrics.ramDuringMb}MB ramAfter=${metrics.ramAfterMb}MB`
        );
        if (!settled) {
          settled = true;
          const reason = metrics.fallbackReason || `Pipecat sidecar exited early (code=${code})`;
          resolve({ ok: false, fallback: true, reason });
        }
        if (eventCallback) eventCallback({ type: 'exit', code, signal, metrics: getPipecatStatus() });
      });
    });
  })().finally(() => {
    startingPromise = null;
  });

  return startingPromise;
}

export async function stopPipecatSidecar(reason = 'user_off') {
  const proc = activeProc;
  const pid = activePid;
  activeToken = '';
  if (!proc && !pid) {
    metrics.running = false;
    metrics.sidecarRamMb = 0;
    metrics.ramAfterMb = getNodeRssMb();
    return { ok: true, alreadyStopped: true, metrics: getPipecatStatus() };
  }

  console.log(`[SIGMA PIPECAT] stopping sidecar pid=${pid} reason="${reason}"`);
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      metrics.running = false;
      metrics.sidecarRamMb = 0;
      metrics.ramAfterMb = getNodeRssMb();
      resolve();
    };

    const killTimer = setTimeout(() => {
      forceKillTreeWindows(pid);
      setTimeout(finish, 250);
    }, 650);

    try {
      proc?.once('exit', () => {
        clearTimeout(killTimer);
        finish();
      });
      proc?.kill('SIGTERM');
    } catch {
      clearTimeout(killTimer);
      forceKillTreeWindows(pid);
      finish();
    }
  });

  return { ok: true, metrics: getPipecatStatus() };
}
